/**
 * Materiais, compras, baixa e saída da produção (Fase 6, etapas 3–4;
 * plano §2.2, §2.4, §3.4, §3.7, §4 etapa 3).
 *
 * - Necessidade por ordem a partir da ficha CONGELADA explodida em
 *   folhas (mesma explosão da reserva da encomenda), mostrando
 *   necessário/reservado (encomenda × reserva própria)/pendente/
 *   consumido. A visão é calculada ao vivo das fontes (ficha,
 *   requisito/reserva da encomenda, consumos) e persistida como
 *   snapshot operacional nas escritas.
 * - Concluir (parcial ou final) consome a parcela correspondente
 *   da reserva EXISTENTE de cada encomenda, por lote FEFO, sem
 *   segunda reserva; o `pronto` depois só baixa o restante ainda
 *   reservado, sem repetir o já consumido. Excedente e fornada
 *   complementar de perda consomem estoque livre identificado;
 *   produção manual consome a reserva própria.
 * - Falta de material não some: sem ciência registrada bloqueia;
 *   com ciência (owner/admin conforme configuração) consome o que
 *   existe e a pendência fica registrada no requisito/evento.
 * - Lista de compras da falta real: pendência não reservada −
 *   disponível livre − compras em aberto utilizáveis (chegada até
 *   a data necessária), sem contar reserva duas vezes; converter
 *   gera rascunhos de compra da Fase 4, nunca envia ao fornecedor.
 * - Excedente destinado ao estoque e produção manual entram como
 *   produto acabado na conclusão (custo = materiais consumidos +
 *   custos diretos da ficha, sem indiretos); item da variação sem
 *   controle de saldo fica pendente explícito, postável depois.
 * - Estorno de consumo/saída é operação inversa auditável
 *   (owner/admin), devolvendo a parcela à reserva quando aplicável.
 * Etapa 4: material extra de ordem filha é identificado como
 * retrabalho; complementar de perda continua extra_perda.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  materialConsumptionTarget, materialPendingQty,
  productionShoppingShortage,
} from "@/lib/domain/production";
import {
  convertQtyDec, expandRecipeLeaves,
} from "@/lib/domain/recipe-cost";
import { roundToPackage } from "@/lib/domain/replenishment";
import {
  dateOf, lotFreeQty, stableStringify, type LotState,
} from "@/lib/domain/stock";
import type { UnitCode } from "@/lib/domain/units";
import {
  ApiError, type ProductionCompleteReservationInput,
  type ProductionMaterialsQuery,
  type ProductionPostOutputInput,
  type ProductionReverseMaterialInput,
  type ProductionShoppingListActionInput,
  type ProductionShoppingListCreateInput,
  type ProductionShoppingListsQuery,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  lockBaseRowTx, markInternal,
} from "@/lib/repositories/permissions";
import {
  companyTimezoneTx, insertProductionOrderEventTx,
  mapProductionDbError,
  syncProductionDemandsTx, type ProductionOpts,
} from "@/lib/repositories/production";
import { loadVersionNode } from "@/lib/repositories/recipes";
import { savePurchaseOrder } from "@/lib/repositories/purchases";
import {
  currentRequirementsTx, reserveOrderStockTx,
} from "@/lib/repositories/sales-stock";
import { fmtBrl, fmtQty } from "@/lib/repositories/stock";
import {
  consumeReservationPartialTx, deductStockTx,
  postFinishedGoodsEntryTx, releaseStockReservationTx,
  reserveStockTx, restoreReservationConsumptionTx,
  reverseStockContractOperationTx,
} from "@/lib/repositories/stock-contract";
import { integrateProductionLossesTx }
  from "@/lib/repositories/finance-integrations";

const nowOf = (opts?: ProductionOpts) => opts?.now ?? new Date();
const dec = (v: unknown) => Dec.from(String(v ?? 0));
const qty6 = (v: Dec) => v.format(6);
const num = (v: unknown) =>
  v === null || v === undefined ? null : Number(v);
const iso = (v: any) => (v === null || v === undefined
  ? null : v instanceof Date ? v.toISOString() : String(v));
const dateOnly = (v: any) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const hashPayload = (value: unknown) => createHash("sha256")
  .update(stableStringify(value)).digest("hex");
const shortKey = (prefix: string, value: unknown) =>
  `${prefix}:${hashPayload(value).slice(0, 48)}`;

function operationCost(operation: any): Dec {
  return (operation?.lines ?? []).reduce(
    (sum: Dec, line: any) =>
      sum.add(dec(line.totalCost).mul(
        dec(line.qtyDelta).isPositive() ? 1 : -1)),
    Dec.zero());
}

function itemNameOf(r: any): string {
  if (r.ingredient_name) return r.ingredient_name;
  return r.variant_name && r.variant_name !== "Padrão"
    ? `${r.product_name} — ${r.variant_name}`
    : (r.product_name ?? "Item de estoque");
}

export interface ExplodedMaterial {
  stockItemId: string;
  itemName: string;
  baseUnitCode: string;
  requirementKind: string;
  qty: Dec;
  trackStock: boolean;
  isActive: boolean;
}

/**
 * Explode a versão congelada da ficha em folhas na unidade base
 * do item de estoque (conversão com densidade, como a reserva da
 * encomenda). Folha sem item/conversão vira alerta, nunca some.
 */
export async function explodeOrderRecipeTx(
  tx: Tx, ctx: Ctx, recipeVersionId: string, batches: Dec,
): Promise<{ items: Map<string, ExplodedMaterial>;
  warnings: string[] }> {
  const items = new Map<string, ExplodedMaterial>();
  const warnings: string[] = [];
  if (!batches.isPositive()) return { items, warnings };
  const node = await loadVersionNode(tx, ctx, recipeVersionId);
  let leaves;
  try {
    leaves = expandRecipeLeaves(node, batches);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ApiError(400, "explosao_invalida",
      `Não foi possível explodir a ficha congelada: ${msg}.`);
  }
  const ingredientIds = leaves.map((l) => l.ingredientId);
  const stockRows = ingredientIds.length === 0 ? []
    : (await tx.query(
      `select s.*, i.name as ingredient_name, i.kind as ingredient_kind,
              i.density_g_per_ml, p.name as product_name,
              v.name as variant_name
       from public.stock_items s
       left join public.ingredients i
         on i.company_id = s.company_id and i.id = s.ingredient_id
       left join public.product_variants_operational v
         on v.company_id = s.company_id
        and v.id = s.product_variant_id
       left join public.products p
         on p.company_id = v.company_id and p.id = v.product_id
       where s.company_id = $1 and s.ingredient_id = any($2::uuid[])
         and s.deleted_at is null`,
      [ctx.companyId, ingredientIds])).rows as any[];
  const byIngredient = new Map(
    stockRows.map((r) => [r.ingredient_id, r]));
  for (const leaf of leaves) {
    const stock = byIngredient.get(leaf.ingredientId);
    if (!stock) {
      warnings.push(`Ingrediente-folha sem item de estoque: `
        + `${leaf.name ?? leaf.ingredientId}.`);
      continue;
    }
    let qtyBase: Dec;
    try {
      qtyBase = convertQtyDec(leaf.qty, leaf.unit,
        stock.base_unit_code as UnitCode,
        stock.density_g_per_ml === null
          ? null : String(stock.density_g_per_ml));
    } catch {
      warnings.push(`Conversão inválida para ${itemNameOf(stock)}: `
        + `${leaf.unit} -> ${stock.base_unit_code} exige densidade `
        + "no cadastro.");
      continue;
    }
    if (!qtyBase.isPositive()) continue;
    const kind = stock.item_kind === "embalagem"
      ? "embalagem" : "insumo";
    const current = items.get(stock.id);
    if (current) current.qty = current.qty.add(qtyBase);
    else {
      items.set(stock.id, {
        stockItemId: stock.id, itemName: itemNameOf(stock),
        baseUnitCode: stock.base_unit_code, requirementKind: kind,
        qty: qtyBase, trackStock: !!stock.track_stock,
        isActive: !!stock.is_active,
      });
    }
    if (!stock.track_stock || !stock.is_active) {
      warnings.push(`Item ${stock.is_active
        ? "sem controle de estoque" : "inativo"}: `
        + `${itemNameOf(stock)} (não reserva nem baixa).`);
    }
  }
  return { items, warnings: [...new Set(warnings)] };
}

/** Disponível livre FEFO por item (vencido/quarentena/reservado fora). */
export async function availableFreeTx(
  tx: Tx, ctx: Ctx, itemIds: string[],
): Promise<Map<string, Dec>> {
  const result = new Map<string, Dec>(
    itemIds.map((id) => [id, Dec.zero()]));
  if (itemIds.length === 0) return result;
  const rows = (await tx.query(
    `select l.*, coalesce(b.qty_on_hand, 0) as qty_on_hand,
            coalesce(r.reserved, 0) as qty_reserved
     from public.stock_lots_operational l
     left join public.stock_lot_balances_operational b
       on b.company_id = l.company_id and b.lot_id = l.id
     left join (
       select rl.company_id, rl.lot_id,
              sum(rl.qty_reserved - rl.qty_consumed) as reserved
       from public.stock_reservation_lines rl
       join public.stock_reservations r
         on r.company_id = rl.company_id and r.id = rl.reservation_id
       where r.status = 'ativa'
         and (r.expires_at is null or r.expires_at > now())
       group by rl.company_id, rl.lot_id
     ) r on r.company_id = l.company_id and r.lot_id = l.id
     where l.company_id = $1 and l.stock_item_id = any($2::uuid[])`,
    [ctx.companyId, itemIds])).rows as any[];
  const today = dateOf(new Date());
  for (const lot of rows) {
    const state: LotState = {
      id: lot.id, lotCode: lot.lot_code, status: lot.status,
      expiresAt: dateOnly(lot.expires_at),
      receivedAt: new Date(lot.received_at).toISOString(),
      qtyOnHand: String(lot.qty_on_hand ?? 0),
      qtyReserved: String(lot.qty_reserved ?? 0),
    };
    result.set(lot.stock_item_id,
      (result.get(lot.stock_item_id) ?? Dec.zero())
        .add(lotFreeQty(state, today, "consumo")));
  }
  return result;
}

interface OnOrderLine {
  qty: Dec;
  expectedDate: string | null;
  purchaseOrderId: string;
  status: string;
}

/** Compras em aberto (enviado/confirmado/parcial) por item, base. */
async function onOrderLinesTx(
  tx: Tx, ctx: Ctx, itemIds: string[],
): Promise<Map<string, OnOrderLine[]>> {
  const result = new Map<string, OnOrderLine[]>();
  if (itemIds.length === 0) return result;
  const rows = (await tx.query(
    `select oi.stock_item_id, oi.ordered_qty, oi.received_qty,
            oi.cancelled_qty, oi.purchase_unit_code,
            o.id as purchase_order_id, o.status,
            o.expected_delivery_date, s.base_unit_code,
            i.density_g_per_ml
     from public.purchase_order_items_operational oi
     join public.purchase_orders_operational o
       on o.company_id = oi.company_id and o.id = oi.purchase_order_id
     join public.stock_items s
       on s.company_id = oi.company_id and s.id = oi.stock_item_id
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     where oi.company_id = $1 and oi.stock_item_id = any($2::uuid[])
       and o.status in ('enviado','confirmado','parcialmente_recebido')`,
    [ctx.companyId, itemIds])).rows as any[];
  for (const row of rows) {
    const remaining = dec(row.ordered_qty)
      .sub(String(row.received_qty)).sub(String(row.cancelled_qty));
    if (!remaining.isPositive()) continue;
    let baseQty: Dec;
    try {
      baseQty = convertQtyDec(remaining,
        row.purchase_unit_code as UnitCode,
        row.base_unit_code as UnitCode,
        row.density_g_per_ml === null
          ? null : String(row.density_g_per_ml));
    } catch { continue; }
    const list = result.get(row.stock_item_id) ?? [];
    list.push({
      qty: baseQty,
      expectedDate: dateOnly(row.expected_delivery_date),
      purchaseOrderId: row.purchase_order_id, status: row.status,
    });
    result.set(row.stock_item_id, list);
  }
  return result;
}

function splitOnOrder(
  lines: OnOrderLine[] | undefined, neededDate: string | null,
): { usable: Dec; uncertain: Dec } {
  let usable = Dec.zero();
  let uncertain = Dec.zero();
  for (const line of lines ?? []) {
    // Só abate a falta se a chegada prevista cabe na data
    // necessária; sem uma das datas, é chegada incerta.
    if (line.expectedDate && neededDate
      && line.expectedDate <= neededDate) {
      usable = usable.add(line.qty);
    } else {
      uncertain = uncertain.add(line.qty);
    }
  }
  return { usable, uncertain };
}

async function orderRowTx(tx: Tx, ctx: Ctx, orderId: string) {
  const row = (await tx.query(
    `select * from public.production_orders
     where company_id = $1 and id = $2`,
    [ctx.companyId, orderId])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  return row;
}

async function allocationsTx(tx: Tx, ctx: Ctx, orderId: string) {
  return (await tx.query(
    `select a.*, d.qty_required as demand_qty_required,
            d.status as demand_status, d.origin as demand_origin,
            d.planned_date as demand_planned_date,
            o.status as sales_order_status
     from public.production_order_allocations a
     join public.production_demands d
       on d.company_id = a.company_id and d.id = a.demand_id
     left join public.sales_orders_operational o
       on o.company_id = a.company_id and o.id = a.sales_order_id
     where a.company_id = $1 and a.production_order_id = $2
     order by a.created_at`, [ctx.companyId, orderId])).rows as any[];
}

interface ConsumptionNet {
  rows: any[];
  reversedIds: Set<string>;
  byItem: Map<string, Dec>;
  extraByItem: Map<string, Dec>;
  byAllocationItem: Map<string, Dec>;
  surplusByItem: Map<string, Dec>;
}

async function consumptionNetTx(
  tx: Tx, ctx: Ctx, orderId: string,
): Promise<ConsumptionNet> {
  const rows = (await tx.query(
    `select c.*, s.base_unit_code as stock_base_unit_code,
            i.name as ingredient_name, p.name as product_name,
            v.name as variant_name, op.operation_kind,
            op.status as operation_status, pr.display_name as actor_name
     from public.production_material_consumptions c
     join public.stock_items s
       on s.company_id = c.company_id and s.id = c.stock_item_id
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join public.product_variants_operational v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     join public.stock_operations_operational op
       on op.company_id = c.company_id and op.id = c.stock_operation_id
     left join public.profiles pr on pr.id = c.created_by
     where c.company_id = $1 and c.production_order_id = $2
     order by c.created_at, c.id`,
    [ctx.companyId, orderId])).rows as any[];
  const reversedIds = new Set<string>(
    rows.filter((r) => r.consumption_kind === "estorno")
      .map((r) => r.reverses_consumption_id));
  const byItem = new Map<string, Dec>();
  const extraByItem = new Map<string, Dec>();
  const byAllocationItem = new Map<string, Dec>();
  const surplusByItem = new Map<string, Dec>();
  const add = (map: Map<string, Dec>, key: string, qty: Dec) =>
    map.set(key, (map.get(key) ?? Dec.zero()).add(qty));
  for (const row of rows) {
    const sign = row.consumption_kind === "estorno" ? -1 : 1;
    const qty = dec(row.qty).mul(sign);
    add(byItem, row.stock_item_id, qty);
    if (["extra_perda", "retrabalho", "ajuste_autorizado"]
      .includes(row.consumption_kind)
      || (row.consumption_kind === "estorno"
        && rows.find((r) => r.id === row.reverses_consumption_id)
          && ["extra_perda", "retrabalho", "ajuste_autorizado"]
            .includes(rows.find(
              (r) => r.id === row.reverses_consumption_id)
              .consumption_kind))) {
      add(extraByItem, row.stock_item_id, qty);
    }
    if (row.allocation_id) {
      add(byAllocationItem,
        `${row.allocation_id}:${row.stock_item_id}`, qty);
    } else {
      add(surplusByItem, row.stock_item_id, qty);
    }
  }
  return { rows, reversedIds, byItem, extraByItem,
    byAllocationItem, surplusByItem };
}

export interface MaterialLine {
  stockItemId: string;
  itemName: string;
  baseUnitCode: string;
  requirementKind: string;
  qtyRequired: Dec;
  qtyReservedOrders: Dec;
  qtyReservedOwn: Dec;
  qtyPending: Dec;
  qtyConsumed: Dec;
  qtyExtraConsumed: Dec;
  qtyAvailableFree: Dec;
  qtyOnOrderUsable: Dec;
  qtyOnOrderUncertain: Dec;
  qtyShortage: Dec;
  trackStock: boolean;
  isActive: boolean;
  origins: any[];
}

/**
 * Materiais da ordem calculados das fontes: necessário da ficha
 * congelada (lotes planejados, incluindo excedente), reservado
 * atribuído das encomendas (proporcional ao restante de cada
 * alocação, sem contar a mesma reserva em duas ordens), reserva
 * própria manual, consumido líquido de estornos e pendente.
 */
export async function computeOrderMaterialsTx(
  tx: Tx, ctx: Ctx, orderId: string,
): Promise<{
  order: any; allocations: any[]; items: MaterialLine[];
  warnings: string[]; neededDate: string | null;
  allocationNeeded: Map<string, Map<string, ExplodedMaterial>>;
  surplusNeeded: Map<string, Dec>;
  consumption: ConsumptionNet;
}> {
  const order = await orderRowTx(tx, ctx, orderId);
  const allocations = await allocationsTx(tx, ctx, orderId);
  const consumption = await consumptionNetTx(tx, ctx, orderId);
  const warnings: string[] = [];
  const activeAllocations = allocations.filter((a) =>
    ["planejada", "em_producao", "concluida"].includes(a.status));

  const allocationNeeded = new Map<
    string, Map<string, ExplodedMaterial>>();
  let totalNeeded = new Map<string, ExplodedMaterial>();
  if (order.mode === "insumos" && order.recipe_version_id
    && order.planned_recipe_batches) {
    const exploded = await explodeOrderRecipeTx(tx, ctx,
      order.recipe_version_id, dec(order.planned_recipe_batches));
    totalNeeded = exploded.items;
    warnings.push(...exploded.warnings);
    for (const allocation of activeAllocations) {
      const batches = allocation.recipe_batches_allocated === null
        ? dec(order.planned_recipe_batches)
            .mul(String(allocation.qty_allocated))
            .div(String(order.qty_planned))
        : dec(allocation.recipe_batches_allocated);
      const part = await explodeOrderRecipeTx(tx, ctx,
        order.recipe_version_id, batches);
      allocationNeeded.set(allocation.id, part.items);
    }
  }
  const surplusNeeded = new Map<string, Dec>();
  for (const [itemId, total] of totalNeeded) {
    let allocatedSum = Dec.zero();
    for (const needed of allocationNeeded.values()) {
      allocatedSum = allocatedSum.add(
        needed.get(itemId)?.qty ?? Dec.zero());
    }
    const surplus = total.qty.sub(allocatedSum);
    surplusNeeded.set(itemId,
      surplus.isPositive() ? surplus : Dec.zero());
  }

  // Reservado atribuído por alocação: parcela proporcional do
  // reservado do requisito da encomenda sobre o restante ainda
  // necessário daquele requisito — a soma das ordens nunca passa
  // do reservado real.
  const reservedOrdersByItem = new Map<string, Dec>();
  const requirementCache = new Map<string, any[]>();
  for (const allocation of activeAllocations) {
    if (!allocation.sales_order_id) continue;
    let requirements = requirementCache.get(allocation.sales_order_id);
    if (!requirements) {
      requirements = await currentRequirementsTx(
        tx, ctx, allocation.sales_order_id);
      requirementCache.set(allocation.sales_order_id, requirements);
    }
    const needed = allocationNeeded.get(allocation.id);
    if (!needed) continue;
    for (const [itemId, material] of needed) {
      const requirement = requirements.find((r) =>
        r.stock_item_id === itemId
        && r.requirement_kind === "insumo");
      if (!requirement) continue;
      const consumedAlloc = consumption.byAllocationItem.get(
        `${allocation.id}:${itemId}`) ?? Dec.zero();
      const remainingAlloc = material.qty.sub(consumedAlloc);
      if (!remainingAlloc.isPositive()) continue;
      const remainingRequirement = dec(requirement.qty_required)
        .sub(String(requirement.qty_consumed));
      if (!remainingRequirement.isPositive()) continue;
      let share = dec(requirement.qty_reserved)
        .mul(remainingAlloc).div(remainingRequirement);
      if (share.cmp(remainingAlloc) > 0) share = remainingAlloc;
      if (share.isPositive()) {
        reservedOrdersByItem.set(itemId,
          (reservedOrdersByItem.get(itemId) ?? Dec.zero()).add(share));
      }
    }
  }

  // Reserva própria (manual): linhas restantes da reserva ativa
  // da ordem, sem depender só do ponteiro na ordem.
  const reservedOwnByItem = new Map<string, Dec>();
  const ownLines = (await tx.query(
    `select rl.stock_item_id,
            sum(rl.qty_reserved - rl.qty_consumed) as remaining
     from public.stock_reservation_lines rl
     join public.stock_reservations r
       on r.company_id = rl.company_id and r.id = rl.reservation_id
     where rl.company_id = $1 and r.status = 'ativa'
       and ((r.source_type = 'producao' and r.source_id = $2)
         or r.id = $3)
     group by rl.stock_item_id`,
    [ctx.companyId, orderId, order.own_reservation_id ?? null]))
    .rows as any[];
  for (const line of ownLines) {
    if (dec(line.remaining).isPositive()) {
      reservedOwnByItem.set(line.stock_item_id, dec(line.remaining));
    }
  }

  const itemIds = [...new Set([
    ...totalNeeded.keys(), ...consumption.byItem.keys(),
    ...reservedOrdersByItem.keys(), ...reservedOwnByItem.keys(),
  ])];
  const free = await availableFreeTx(tx, ctx, itemIds);
  const onOrder = await onOrderLinesTx(tx, ctx, itemIds);
  const neededDate = dateOnly(order.planned_date)
    ?? activeAllocations.map(
      (a) => dateOnly(a.demand_planned_date)).filter(Boolean)
      .sort()[0] ?? null;
  const cancelled = order.status === "cancelada";

  const items: MaterialLine[] = [];
  for (const itemId of itemIds) {
    const total = totalNeeded.get(itemId);
    const consumed = consumption.byItem.get(itemId) ?? Dec.zero();
    const required = total?.qty ?? consumed;
    const reservedOrders = cancelled ? Dec.zero()
      : (reservedOrdersByItem.get(itemId) ?? Dec.zero());
    const reservedOwn = cancelled ? Dec.zero()
      : (reservedOwnByItem.get(itemId) ?? Dec.zero());
    const pending = cancelled ? Dec.zero()
      : materialPendingQty({
        qtyRequired: required.toString(),
        qtyConsumed: consumed.toString(),
        qtyReservedOrders: reservedOrders.toString(),
        qtyReservedOwn: reservedOwn.toString(),
      });
    const split = splitOnOrder(onOrder.get(itemId), neededDate);
    const availableFree = free.get(itemId) ?? Dec.zero();
    const origins: any[] = [];
    for (const allocation of activeAllocations) {
      const part = allocationNeeded.get(allocation.id)?.get(itemId);
      if (part) {
        origins.push({
          allocationId: allocation.id,
          demandId: allocation.demand_id,
          salesOrderId: allocation.sales_order_id ?? null,
          qty: part.qty.toString(),
        });
      }
    }
    const surplus = surplusNeeded.get(itemId) ?? Dec.zero();
    if (surplus.isPositive()) {
      origins.push({ surplus: true, qty: surplus.toString() });
    }
    items.push({
      stockItemId: itemId,
      itemName: total?.itemName
        ?? (consumption.rows.find(
          (r) => r.stock_item_id === itemId)
          ? itemNameOf(consumption.rows.find(
            (r) => r.stock_item_id === itemId))
          : "Item de estoque"),
      baseUnitCode: total?.baseUnitCode ?? "un",
      requirementKind: total?.requirementKind ?? "insumo",
      qtyRequired: required,
      qtyReservedOrders: reservedOrders,
      qtyReservedOwn: reservedOwn,
      qtyPending: pending,
      qtyConsumed: consumed,
      qtyExtraConsumed: consumption.extraByItem.get(itemId)
        ?? Dec.zero(),
      qtyAvailableFree: availableFree,
      qtyOnOrderUsable: split.usable,
      qtyOnOrderUncertain: split.uncertain,
      // Indicativo por ordem: disponível/compras são compartilhados
      // entre ordens; a falta consolidada é a da lista de compras.
      qtyShortage: productionShoppingShortage({
        qtyPendingUnreserved: pending.toString(),
        qtyAvailableFree: availableFree.toString(),
        qtyOnOrderUsable: split.usable.toString(),
      }),
      trackStock: total?.trackStock ?? true,
      isActive: total?.isActive ?? true,
      origins,
    });
  }
  items.sort((a, b) => a.itemName.localeCompare(b.itemName));
  return { order, allocations, items,
    warnings: [...new Set(warnings)], neededDate,
    allocationNeeded, surplusNeeded, consumption };
}

export function shapeMaterialLine(line: MaterialLine) {
  const f = (v: Dec) => fmtQty(v.toString());
  return {
    stockItemId: line.stockItemId,
    itemName: line.itemName,
    baseUnitCode: line.baseUnitCode,
    requirementKind: line.requirementKind,
    qtyRequired: Number(line.qtyRequired.toString()),
    qtyReservedOrders: Number(line.qtyReservedOrders.toString()),
    qtyReservedOwn: Number(line.qtyReservedOwn.toString()),
    qtyReservedTotal: Number(line.qtyReservedOrders
      .add(line.qtyReservedOwn).toString()),
    qtyPending: Number(line.qtyPending.toString()),
    qtyConsumed: Number(line.qtyConsumed.toString()),
    qtyExtraConsumed: Number(line.qtyExtraConsumed.toString()),
    qtyAvailableFree: Number(line.qtyAvailableFree.toString()),
    qtyOnOrderUsable: Number(line.qtyOnOrderUsable.toString()),
    qtyOnOrderUncertain: Number(line.qtyOnOrderUncertain.toString()),
    qtyShortage: Number(line.qtyShortage.toString()),
    trackStock: line.trackStock, isActive: line.isActive,
    origins: line.origins,
    qtyRequiredFormatted: f(line.qtyRequired),
    qtyPendingFormatted: f(line.qtyPending),
    qtyConsumedFormatted: f(line.qtyConsumed),
    qtyShortageFormatted: f(line.qtyShortage),
  };
}

function shapeConsumption(row: any, reversedIds: Set<string>) {
  return {
    id: row.id, productionOrderId: row.production_order_id,
    allocationId: row.allocation_id ?? null,
    demandId: row.demand_id ?? null,
    salesOrderId: row.sales_order_id ?? null,
    stockItemId: row.stock_item_id,
    itemName: itemNameOf(row),
    reservationId: row.reservation_id ?? null,
    stockOperationId: row.stock_operation_id,
    operationKind: row.operation_kind,
    operationStatus: row.operation_status,
    consumptionKind: row.consumption_kind,
    source: row.source,
    qty: Number(row.qty), baseUnitCode: row.base_unit_code,
    qtyFormatted: fmtQty(String(row.qty)),
    reversesConsumptionId: row.reverses_consumption_id ?? null,
    reversed: reversedIds.has(row.id),
    reason: row.reason ?? null,
    createdBy: row.created_by ?? null,
    actorName: row.actor_name ?? null,
    createdAt: iso(row.created_at),
  };
}

async function outputsTx(tx: Tx, ctx: Ctx, orderId: string) {
  return (await tx.query(
    `select o.*, s.base_unit_code as stock_base_unit_code,
            i.name as ingredient_name, p.name as product_name,
            v.name as variant_name, pr.display_name as actor_name
     from public.production_outputs_operational o
     left join public.stock_items s
       on s.company_id = o.company_id and s.id = o.stock_item_id
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join public.product_variants_operational v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     left join public.profiles pr on pr.id = o.created_by
     where o.company_id = $1 and o.production_order_id = $2
     order by o.created_at, o.id`,
    [ctx.companyId, orderId])).rows as any[];
}

function shapeOutput(row: any) {
  return {
    id: row.id, productionOrderId: row.production_order_id,
    allocationId: row.allocation_id ?? null,
    demandId: row.demand_id ?? null,
    salesOrderId: row.sales_order_id ?? null,
    destination: row.destination, isSurplus: row.is_surplus,
    qtyGood: Number(row.qty_good), qtyLost: Number(row.qty_lost),
    commercialUnit: row.commercial_unit,
    stockItemId: row.stock_item_id ?? null,
    itemName: row.stock_item_id ? itemNameOf(row) : null,
    stockOperationId: row.stock_operation_id ?? null,
    lotCode: row.lot_code ?? null,
    expiresAt: dateOnly(row.expires_at),
    unitCost: num(row.unit_cost),
    unitCostFormatted: row.unit_cost === null
      ? null : fmtBrl(String(row.unit_cost)),
    status: row.status,
    pendingReason: row.pending_reason ?? null,
    reversedByOperationId: row.reversed_by_operation_id ?? null,
    reversedAt: iso(row.reversed_at),
    reverseReason: row.reverse_reason ?? null,
    reason: row.reason ?? null,
    actorName: row.actor_name ?? null,
    createdAt: iso(row.created_at),
  };
}

/** Materiais + consumos + saídas da ordem (leitura, sem escrita). */
export async function orderMaterialsDetailTx(
  tx: Tx, ctx: Ctx, orderId: string,
) {
  const computed = await computeOrderMaterialsTx(tx, ctx, orderId);
  const outputs = await outputsTx(tx, ctx, orderId);
  const items = computed.items.map(shapeMaterialLine);
  return {
    productionOrderId: orderId,
    mode: computed.order.mode, kind: computed.order.kind,
    neededDate: computed.neededDate,
    items, warnings: computed.warnings,
    summary: {
      itemCount: items.length,
      pendingItems: items.filter((i) => i.qtyPending > 0).length,
      shortageItems: items.filter((i) => i.qtyShortage > 0).length,
      consumedItems: items.filter((i) => i.qtyConsumed > 0).length,
    },
    consumptions: computed.consumption.rows.map(
      (r) => shapeConsumption(r, computed.consumption.reversedIds)),
    outputs: outputs.map(shapeOutput),
  };
}

export async function getProductionOrderMaterials(
  db: Database, ctx: Ctx, orderId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
      return { ...detail, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

/**
 * Persiste o snapshot operacional da necessidade da ordem
 * (escritas: criação, desagrupar/recalcular, concluir, completar
 * reserva, cancelar, estornar). A leitura continua calculando ao
 * vivo das fontes, então snapshot nunca vira verdade velha.
 */
export async function refreshProductionMaterialRequirementsTx(
  tx: Tx, ctx: Ctx, orderId: string,
) {
  const computed = await computeOrderMaterialsTx(tx, ctx, orderId);
  const keep = new Set<string>();
  for (const line of computed.items) {
    if (!line.qtyRequired.isPositive()
      && !line.qtyConsumed.isPositive()) continue;
    keep.add(line.stockItemId);
    await tx.query(
      `insert into public.production_material_requirements(
         company_id, production_order_id, stock_item_id,
         requirement_kind, item_name_snapshot, base_unit_code,
         qty_required, qty_reserved_orders, qty_reserved_own,
         qty_pending, qty_consumed, qty_extra_consumed, origins,
         created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,
         $14,$14)
       on conflict (company_id, production_order_id, stock_item_id)
       do update set requirement_kind = excluded.requirement_kind,
         item_name_snapshot = excluded.item_name_snapshot,
         base_unit_code = excluded.base_unit_code,
         qty_required = excluded.qty_required,
         qty_reserved_orders = excluded.qty_reserved_orders,
         qty_reserved_own = excluded.qty_reserved_own,
         qty_pending = excluded.qty_pending,
         qty_consumed = excluded.qty_consumed,
         qty_extra_consumed = excluded.qty_extra_consumed,
         origins = excluded.origins,
         version = public.production_material_requirements.version + 1,
         updated_by = excluded.updated_by`,
      [ctx.companyId, orderId, line.stockItemId,
        line.requirementKind, line.itemName, line.baseUnitCode,
        qty6(line.qtyRequired), qty6(line.qtyReservedOrders),
        qty6(line.qtyReservedOwn), qty6(line.qtyPending),
        qty6(line.qtyConsumed), qty6(line.qtyExtraConsumed),
        JSON.stringify(line.origins), ctx.userId]);
  }
  const existing = (await tx.query(
    `select stock_item_id from public.production_material_requirements
     where company_id = $1 and production_order_id = $2`,
    [ctx.companyId, orderId])).rows as any[];
  for (const row of existing) {
    if (!keep.has(row.stock_item_id)) {
      await tx.query(
        `delete from public.production_material_requirements
         where company_id = $1 and production_order_id = $2
           and stock_item_id = $3`,
        [ctx.companyId, orderId, row.stock_item_id]);
    }
  }
  return computed;
}

/** Reserva própria ativa da ordem manual, se houver. */
export async function ownReservationTx(
  tx: Tx, ctx: Ctx, orderId: string,
) {
  return (await tx.query(
    `select r.* from public.stock_reservations r
     join public.production_orders o
       on o.company_id = r.company_id and o.id = $2
     where r.company_id = $1 and r.status = 'ativa'
       and ((r.source_type = 'producao' and r.source_id = $2)
         or r.id = o.own_reservation_id)
     order by r.created_at desc limit 1`,
    [ctx.companyId, orderId])).rows[0] as any ?? null;
}

/**
 * Reserva própria da produção manual (criação/completar): alvo por
 * item = necessidade − consumido. Integral se couber no livre +
 * já reservado próprio; parcial explícito reserva o que cabe;
 * sem parcial e sem caber, mantém a reserva atual (sem segunda
 * reserva: libera a ativa e recria no alvo, mesma origem).
 */
export async function topUpOwnReservationTx(
  tx: Tx, ctx: Ctx, order: any,
  opts: { allowPartial?: boolean; now?: Date } = {},
): Promise<{ reservationId: string | null; changed: boolean;
  pendingItems: number }> {
  const computed = await computeOrderMaterialsTx(tx, ctx, order.id);
  const targets = new Map<string, Dec>();
  let canFull = true;
  for (const line of computed.items) {
    if (!line.trackStock || !line.isActive) {
      if (line.qtyRequired.sub(line.qtyConsumed).isPositive()) {
        canFull = false;
      }
      continue;
    }
    const remaining = line.qtyRequired.sub(line.qtyConsumed);
    if (!remaining.isPositive()) continue;
    const capacity = line.qtyReservedOwn.add(line.qtyAvailableFree);
    if (capacity.cmp(remaining) < 0) {
      canFull = false;
      if (opts.allowPartial && capacity.isPositive()) {
        targets.set(line.stockItemId, capacity);
      }
    } else {
      targets.set(line.stockItemId, remaining);
    }
  }
  const current = await ownReservationTx(tx, ctx, order.id);
  const pendingItems = computed.items
    .filter((i) => i.qtyPending.isPositive()).length;
  if (!canFull && !opts.allowPartial) {
    return { reservationId: current?.id ?? null, changed: false,
      pendingItems };
  }
  const currentByItem = new Map<string, Dec>();
  for (const line of computed.items) {
    if (line.qtyReservedOwn.isPositive()) {
      currentByItem.set(line.stockItemId, line.qtyReservedOwn);
    }
  }
  const same = targets.size === currentByItem.size
    && [...targets].every(([id, qty]) =>
      currentByItem.get(id)?.cmp(qty) === 0);
  if (same) {
    return { reservationId: current?.id ?? null, changed: false,
      pendingItems: canFull ? 0 : pendingItems };
  }
  if (current) {
    await releaseStockReservationTx(tx, ctx, current.id);
  }
  if (targets.size === 0) {
    return { reservationId: null, changed: true,
      pendingItems };
  }
  const reserved = await reserveStockTx(tx, ctx, {
    sourceType: "producao", sourceId: order.id,
    sourceKind: "manual_estoque",
    idempotencyKey: shortKey("reserva-producao",
      [order.id, [...targets].map(([id, q]) => [id, q.toString()]),
        randomUUID()]),
    items: [...targets].map(([stockItemId, qty]) => ({
      stockItemId, qty: qty.toString(),
    })),
  });
  return { reservationId: reserved.id, changed: true,
    pendingItems: canFull ? 0 : pendingItems };
}

/**
 * Completa a reserva dos materiais da ordem: encomendas pela
 * reserva existente (sem segunda reserva), manual pela própria.
 * Parcial explícito exige owner/admin com motivo.
 */
export async function completeProductionReservation(
  db: Database, ctx: Ctx, orderId: string,
  input: ProductionCompleteReservationInput,
  opts: ProductionOpts = {},
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      if (input.allowPartial) {
        requireAdmin(role);
        if (!input.reason?.trim()) {
          throw new ApiError(400, "motivo_obrigatorio",
            "Reserva parcial exige motivo registrado.");
        }
      }
      const order = await orderRowTx(tx, ctx, orderId);
      if (["concluida", "cancelada"].includes(order.status)) {
        throw new ApiError(400, "ordem_encerrada",
          "Ordem concluída/cancelada não completa reserva.");
      }
      const allocations = await allocationsTx(tx, ctx, orderId);
      const salesOrderIds = [...new Set(allocations
        .map((a) => a.sales_order_id).filter(Boolean))];
      for (const salesOrderId of salesOrderIds) {
        const salesOrder = (await tx.query(
          `select * from public.sales_orders_operational
           where company_id = $1 and id = $2`,
          [ctx.companyId, salesOrderId])).rows[0] as any;
        if (salesOrder
          && ["confirmado", "em_producao"].includes(salesOrder.status)) {
          await reserveOrderStockTx(tx, ctx, salesOrder, {
            allowPartial: input.allowPartial,
            reason: input.reason ?? undefined,
            groups: ["insumos"],
          });
          await syncProductionDemandsTx(tx, ctx, {
            now, source: "reserva_completada", salesOrderId,
          });
        }
      }
      let ownReservationId: string | null = null;
      if (order.kind === "manual_estoque") {
        const top = await topUpOwnReservationTx(tx, ctx, order, {
          allowPartial: input.allowPartial, now,
        });
        ownReservationId = top.reservationId;
        if (ownReservationId !== (order.own_reservation_id ?? null)) {
          await tx.query(
            `update public.production_orders
             set own_reservation_id = $3, version = version + 1,
                 updated_by = $4
             where company_id = $1 and id = $2`,
            [ctx.companyId, orderId, ownReservationId, ctx.userId]);
        }
      }
      const computed = await refreshProductionMaterialRequirementsTx(
        tx, ctx, orderId);
      await insertProductionOrderEventTx(tx, ctx, orderId,
        "reserva_completada", order.status, order.status, {
        reason: input.allowPartial
          ? `Reserva parcial autorizada: ${input.reason}` : null,
        summary: {
          allowPartial: input.allowPartial,
          salesOrderIds, ownReservationId,
          pending: computed.items
            .filter((i) => i.qtyPending.isPositive())
            .map((i) => ({
              stockItemId: i.stockItemId, itemName: i.itemName,
              qtyPending: i.qtyPending.toString(),
              baseUnitCode: i.baseUnitCode,
            })),
        },
        idempotencyKey: input.idempotencyKey
          ? shortKey("reserva-completada", input.idempotencyKey)
          : null,
      });
      await audit(tx, ctx, "production.reservation_completed",
        "production_order", orderId,
        { allowPartial: input.allowPartial });
      const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
      return { ...detail, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

interface PlannedPortion {
  allocation: any | null;
  stockItemId: string;
  itemName: string;
  baseUnitCode: string;
  qty: Dec;
  source: "reserva_encomenda" | "reserva_producao" | "estoque_livre";
  kind: "planejado" | "extra_perda" | "retrabalho"
    | "ajuste_autorizado";
  salesOrderId: string | null;
  requirementId: string | null;
  reservationId: string | null;
}

async function variantStockItemTx(
  tx: Tx, ctx: Ctx, variantId: string | null,
) {
  if (!variantId) return null;
  return (await tx.query(
    `select s.*, p.name as product_name, v.name as variant_name,
            null as ingredient_name
     from public.stock_items s
     join public.product_variants_operational v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     where s.company_id = $1 and s.product_variant_id = $2
       and s.deleted_at is null`,
    [ctx.companyId, variantId])).rows[0] as any ?? null;
}

async function surplusStatusTx(tx: Tx, ctx: Ctx, order: any) {
  if (!dec(order.surplus_qty).isPositive()
    || order.surplus_destination !== "estoque") {
    return order.surplus_destination === "perda_planejada"
      && dec(order.surplus_qty_good).isPositive()
      ? "perda_planejada_registrada" : "nenhum";
  }
  const rows = (await tx.query(
    `select status, sum(qty_good) as qty
     from public.production_outputs_operational
     where company_id = $1 and production_order_id = $2
       and is_surplus and destination = 'estoque'
       and status <> 'estornada'
     group by status`, [ctx.companyId, order.id])).rows as any[];
  let inStock = Dec.zero();
  let pending = Dec.zero();
  for (const row of rows) {
    if (row.status === "em_estoque") inStock = dec(row.qty);
    if (row.status === "pendente_estoque") pending = dec(row.qty);
  }
  const goodTotal = dec(order.surplus_qty_good);
  if (pending.isPositive() && inStock.isPositive()) {
    return "parcialmente_em_estoque";
  }
  if (pending.isPositive()) return "pendente_estoque";
  if (inStock.isPositive() && inStock.cmp(goodTotal) >= 0) {
    return "em_estoque";
  }
  if (inStock.isPositive()) return "parcialmente_em_estoque";
  return "pendente_estoque";
}

/**
 * Consumo + saída de uma conclusão (parcial/final), na transação
 * da ação da ordem. Alvo acumulado proporcional ao contabilizado
 * (boa + perdida): parcial consome a parcela, restante consome o
 * resto, sem repetir. Retorna resumo para o evento da conclusão.
 */
export async function consumeProductionConclusionTx(
  tx: Tx, ctx: Ctx, input: {
    order: any;
    updates: Array<{ allocation: any; good: Dec; lost: Dec }>;
    surplusGood: Dec;
    surplusLost: Dec;
    partial: boolean;
    acknowledgeShortage: boolean;
    role: string;
    reason?: string | null;
    idempotencyKey?: string;
    outputLotCode?: string | null;
    outputExpiresAt?: string | null;
    shortageAdminOnly: boolean;
    now: Date;
  },
) {
  const { order } = input;
  const conclusionKey = input.idempotencyKey ?? randomUUID();
  const accounted = input.updates.reduce(
    (sum, u) => sum.add(u.good).add(u.lost),
    input.surplusGood.add(input.surplusLost));
  const empty = {
    consumptions: 0, outputs: 0, materialCost: "0",
    unitCost: null as string | null, shortages: [] as any[],
    surplusStatus: order.surplus_status as string,
    ownReservationId: order.own_reservation_id ?? null,
    finishedEntries: 0, finishedPending: 0,
  };
  if (!accounted.isPositive()) return empty;

  // Produto acabado: lote/validade obrigatórios bloqueiam ANTES
  // de qualquer baixa, com instrução clara.
  const manualGood = input.updates
    .filter((u) => !u.allocation.sales_order_id)
    .reduce((s, u) => s.add(u.good), Dec.zero());
  const surplusStockGood = order.surplus_destination === "estoque"
    ? input.surplusGood : Dec.zero();
  const entryQty = manualGood.add(surplusStockGood);
  const variantItem = entryQty.isPositive()
    ? await variantStockItemTx(tx, ctx,
      order.product_variant_id)
    : null;
  const entryTrackable = !!variantItem?.track_stock
    && !!variantItem?.is_active;
  if (entryQty.isPositive() && entryTrackable
    && variantItem.lot_tracking === "obrigatorio") {
    if (!input.outputLotCode?.trim() || !input.outputExpiresAt) {
      throw new ApiError(400, "lote_validade_obrigatorios",
        "O item do produto acabado exige lote e validade: "
        + "informe lote e validade da saída para concluir.");
    }
  }

  // Completa reservas com o que chegou depois da confirmação
  // (integral; parcial só com ciência, mais abaixo).
  const salesOrderIds = [...new Set(input.updates
    .map((u) => u.allocation.sales_order_id).filter(Boolean))];
  for (const salesOrderId of salesOrderIds) {
    const salesOrder = (await tx.query(
      `select * from public.sales_orders_operational
       where company_id = $1 and id = $2`,
      [ctx.companyId, salesOrderId])).rows[0] as any;
    if (salesOrder
      && ["confirmado", "em_producao"].includes(salesOrder.status)) {
      await reserveOrderStockTx(tx, ctx, salesOrder, {
        groups: ["insumos"], eventOnlyIfChanged: true,
      });
    }
  }
  let ownReservationId: string | null =
    order.own_reservation_id ?? null;
  if (order.kind === "manual_estoque") {
    const top = await topUpOwnReservationTx(tx, ctx, order,
      { now: input.now });
    ownReservationId = top.reservationId;
  }

  const plan = async (allowPartialReserve: boolean) => {
    if (allowPartialReserve) {
      for (const salesOrderId of salesOrderIds) {
        const salesOrder = (await tx.query(
          `select * from public.sales_orders_operational
           where company_id = $1 and id = $2`,
          [ctx.companyId, salesOrderId])).rows[0] as any;
        if (salesOrder) {
          await reserveOrderStockTx(tx, ctx, salesOrder, {
            allowPartial: true, groups: ["insumos"],
            reason: input.reason ?? "Ciência de falta na conclusão.",
          });
        }
      }
      if (order.kind === "manual_estoque") {
        const top = await topUpOwnReservationTx(tx, ctx, order,
          { allowPartial: true, now: input.now });
        ownReservationId = top.reservationId;
      }
    }
    const computed = await computeOrderMaterialsTx(tx, ctx, order.id);
    const portions: PlannedPortion[] = [];
    const shortages: any[] = [];
    const freeLeft = new Map<string, Dec>(
      computed.items.map((i) => [i.stockItemId, i.qtyAvailableFree]));
    const reservedSalesLeft = new Map<string, Dec>();
    const requirementLeft = new Map<string, Dec>();
    const ownLeft = new Map<string, Dec>(
      computed.items.map((i) => [i.stockItemId, i.qtyReservedOwn]));
    const ownReservation = order.kind === "manual_estoque"
      ? await ownReservationTx(tx, ctx, order.id) : null;
    if (ownReservation) ownReservationId = ownReservation.id;

    const takeFree = (itemId: string, qty: Dec) => {
      const free = freeLeft.get(itemId) ?? Dec.zero();
      const take = qty.cmp(free) <= 0 ? qty : free;
      if (take.isPositive()) {
        freeLeft.set(itemId, free.sub(take));
      }
      return take;
    };

    for (const update of input.updates) {
      const { allocation } = update;
      const accountedIncrement = update.good.add(update.lost);
      if (!input.partial || accountedIncrement.isPositive()) {
        const needed = computed.allocationNeeded.get(allocation.id);
        if (!needed) continue;
        const accountedAfter = dec(allocation.qty_completed_good)
          .add(String(allocation.qty_lost))
          .add(accountedIncrement);
        const requirements = allocation.sales_order_id
          ? await currentRequirementsTx(
            tx, ctx, allocation.sales_order_id)
          : [];
        const salesReservation = allocation.sales_order_id
          ? (await tx.query(
            `select * from public.stock_reservations
             where company_id = $1 and source_type = 'encomenda'
               and source_id = $2 and source_kind = 'insumos'
               and status = 'ativa'
             order by created_at desc limit 1`,
            [ctx.companyId, allocation.sales_order_id])).rows[0] as any
          : null;
        for (const [itemId, material] of needed) {
          if (!material.trackStock || !material.isActive) {
            const targetAll = materialConsumptionTarget({
              qtyNeeded: (material.qty).toString(),
              qtyAllocated: (dec(allocation.qty_allocated)).toString(),
              qtyAccountedAfter: (accountedAfter).toString(),
            });
            const already = computed.consumption.byAllocationItem
              .get(`${allocation.id}:${itemId}`) ?? Dec.zero();
            const increment = targetAll.sub(already);
            if (increment.isPositive()) {
              shortages.push({
                stockItemId: itemId, itemName: material.itemName,
                baseUnitCode: material.baseUnitCode,
                qty: increment.toString(),
                reason: "item sem controle de estoque ou inativo",
              });
            }
            continue;
          }
          const targetAll = materialConsumptionTarget({
              qtyNeeded: (material.qty).toString(),
              qtyAllocated: (dec(allocation.qty_allocated)).toString(),
              qtyAccountedAfter: (accountedAfter).toString(),
          });
          const already = computed.consumption.byAllocationItem
            .get(`${allocation.id}:${itemId}`) ?? Dec.zero();
          let increment = targetAll.sub(already);
          if (!increment.isPositive()) continue;
          if (allocation.sales_order_id) {
            const requirement = requirements.find((r) =>
              r.stock_item_id === itemId
              && r.requirement_kind === "insumo");
            const reqKey = `${allocation.sales_order_id}:${itemId}`;
            if (!reservedSalesLeft.has(reqKey)) {
              reservedSalesLeft.set(reqKey,
                dec(requirement?.qty_reserved ?? 0));
              requirementLeft.set(reqKey, requirement
                ? dec(requirement.qty_required)
                  .sub(String(requirement.qty_consumed))
                : Dec.zero());
            }
            const reservedLeft = reservedSalesLeft.get(reqKey)!;
            const fromReservation = increment.cmp(reservedLeft) <= 0
              ? increment : reservedLeft;
            if (fromReservation.isPositive() && salesReservation
              && requirement) {
              portions.push({
                allocation, stockItemId: itemId,
                itemName: material.itemName,
                baseUnitCode: material.baseUnitCode,
                qty: fromReservation, source: "reserva_encomenda",
                kind: "planejado",
                salesOrderId: allocation.sales_order_id,
                requirementId: requirement.id,
                reservationId: salesReservation.id,
              });
              reservedSalesLeft.set(reqKey,
                reservedLeft.sub(fromReservation));
              requirementLeft.set(reqKey,
                requirementLeft.get(reqKey)!.sub(fromReservation));
              increment = increment.sub(fromReservation);
            }
            if (increment.isPositive()) {
              // Requisito já totalmente consumido = fornada
              // complementar de perda: estoque livre identificado.
              const requirementRemaining = requirementLeft.get(reqKey)!;
              if (!requirementRemaining.isPositive()) {
                const fromFree = takeFree(itemId, increment);
                if (fromFree.isPositive()) {
                  portions.push({
                    allocation, stockItemId: itemId,
                    itemName: material.itemName,
                    baseUnitCode: material.baseUnitCode,
                    qty: fromFree, source: "estoque_livre",
                    kind: order.kind === "retrabalho"
                      ? "retrabalho" : "extra_perda",
                    salesOrderId: allocation.sales_order_id,
                    requirementId: requirement?.id ?? null,
                    reservationId: null,
                  });
                  increment = increment.sub(fromFree);
                }
              }
            }
          } else {
            const own = ownLeft.get(itemId) ?? Dec.zero();
            const fromOwn = increment.cmp(own) <= 0 ? increment : own;
            if (fromOwn.isPositive() && ownReservation) {
              portions.push({
                allocation, stockItemId: itemId,
                itemName: material.itemName,
                baseUnitCode: material.baseUnitCode,
                qty: fromOwn, source: "reserva_producao",
                kind: "planejado", salesOrderId: null,
                requirementId: null,
                reservationId: ownReservation.id,
              });
              ownLeft.set(itemId, own.sub(fromOwn));
              increment = increment.sub(fromOwn);
            }
            if (increment.isPositive()) {
              const fromFree = takeFree(itemId, increment);
              if (fromFree.isPositive()) {
                portions.push({
                  allocation, stockItemId: itemId,
                  itemName: material.itemName,
                  baseUnitCode: material.baseUnitCode,
                  qty: fromFree, source: "estoque_livre",
                  kind: order.kind === "retrabalho"
                    ? "retrabalho" : "ajuste_autorizado",
                  salesOrderId: null,
                  requirementId: null, reservationId: null,
                });
                increment = increment.sub(fromFree);
              }
            }
          }
          if (increment.isPositive()) {
            shortages.push({
              stockItemId: itemId, itemName: material.itemName,
              baseUnitCode: material.baseUnitCode,
              qty: increment.toString(),
              allocationId: allocation.id,
              salesOrderId: allocation.sales_order_id ?? null,
            });
          }
        }
      }
    }

    // Excedente: material do incremento de lote, estoque livre.
    const surplusLostBefore = dec(order.qty_lost).sub(
      input.updates.reduce(
        (sum, u) => sum.add(String(u.allocation.qty_lost)),
        Dec.zero()));
    const surplusAccountedAfter = dec(order.surplus_qty_good)
      .add(surplusLostBefore.isPositive()
        ? surplusLostBefore : Dec.zero())
      .add(input.surplusGood).add(input.surplusLost);
    if (dec(order.surplus_qty).isPositive()
      && (!input.partial
        || input.surplusGood.add(input.surplusLost).isPositive())) {
      const total = computed.items;
      for (const line of total) {
        const neededSurplus = computed.surplusNeeded
          .get(line.stockItemId) ?? Dec.zero();
        if (!neededSurplus.isPositive()) continue;
        const targetAll = materialConsumptionTarget({
              qtyNeeded: (neededSurplus).toString(),
              qtyAllocated: (dec(order.surplus_qty)).toString(),
              qtyAccountedAfter: (surplusAccountedAfter).toString(),
        });
        const already = computed.consumption.surplusByItem
          .get(line.stockItemId) ?? Dec.zero();
        let increment = targetAll.sub(already);
        if (!increment.isPositive()) continue;
        if (!line.trackStock || !line.isActive) {
          shortages.push({
            stockItemId: line.stockItemId, itemName: line.itemName,
            baseUnitCode: line.baseUnitCode,
            qty: increment.toString(), surplus: true,
            reason: "item sem controle de estoque ou inativo",
          });
          continue;
        }
        if (order.kind === "manual_estoque" && ownReservation) {
          const own = ownLeft.get(line.stockItemId) ?? Dec.zero();
          const fromOwn = increment.cmp(own) <= 0 ? increment : own;
          if (fromOwn.isPositive()) {
            portions.push({
              allocation: null, stockItemId: line.stockItemId,
              itemName: line.itemName,
              baseUnitCode: line.baseUnitCode, qty: fromOwn,
              source: "reserva_producao", kind: "planejado",
              salesOrderId: null, requirementId: null,
              reservationId: ownReservation.id,
            });
            ownLeft.set(line.stockItemId, own.sub(fromOwn));
            increment = increment.sub(fromOwn);
          }
        }
        const fromFree = takeFree(line.stockItemId, increment);
        if (fromFree.isPositive()) {
          portions.push({
            allocation: null, stockItemId: line.stockItemId,
            itemName: line.itemName,
            baseUnitCode: line.baseUnitCode, qty: fromFree,
            source: "estoque_livre", kind: "planejado",
            salesOrderId: null, requirementId: null,
            reservationId: null,
          });
          increment = increment.sub(fromFree);
        }
        if (increment.isPositive()) {
          shortages.push({
            stockItemId: line.stockItemId, itemName: line.itemName,
            baseUnitCode: line.baseUnitCode,
            qty: increment.toString(), surplus: true,
          });
        }
      }
    }
    return { portions, shortages, computed };
  };

  let planned = await plan(false);
  if (planned.shortages.length > 0) {
    if (!input.acknowledgeShortage) {
      const detail = planned.shortages.map((s) =>
        `${s.itemName}: faltam ${fmtQty(s.qty)} ${s.baseUnitCode}`)
        .join("; ");
      throw new ApiError(400, "falta_material",
        `Falta material para concluir: ${detail}. Complete a `
        + "reserva/lista de compras ou registre ciência da falta "
        + "para concluir consumindo o que existe.");
    }
    if (input.shortageAdminOnly
      && !["owner", "admin"].includes(input.role)) {
      requireAdmin(input.role);
    }
    // Com ciência: reserva parcial do que existe e replano.
    planned = await plan(true);
  }

  // Posta por alocação/fonte (estorno rastreável sem reverter
  // outras alocações) e registra os vínculos imutáveis.
  let materialCost = Dec.zero();
  let consumptionCount = 0;
  const groups = new Map<string, PlannedPortion[]>();
  for (const portion of planned.portions) {
    const key = `${portion.allocation?.id ?? "excedente"}`
      + `:${portion.source}:${portion.kind}`
      + `:${portion.reservationId ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), portion]);
  }
  for (const [key, portions] of groups) {
    const first = portions[0];
    const items = portions.map((p) => ({
      stockItemId: p.stockItemId, qty: p.qty.toString(),
    }));
    let operationId: string;
    let consumedLines: Array<{ stockItemId: string;
      reservationLineId: string; qty: Dec }> = [];
    if (first.source === "estoque_livre") {
      const posted = await deductStockTx(tx, ctx, {
        operationKind: "consumo_producao",
        sourceType: "producao", sourceId: order.id,
        sourceKind: shortKey("consumo-livre", [conclusionKey, key]),
        idempotencyKey: shortKey("prod-consumo",
          [conclusionKey, key]),
        reasonCode: "producao",
        reasonNotes: first.kind === "extra_perda"
          ? "Material extra da fornada complementar de perda."
          : first.allocation
            ? "Material da produção manual (estoque livre)."
            : "Material do excedente de lote (estoque livre).",
        items,
      });
      operationId = posted.operation.id;
      materialCost = materialCost.add(operationCost(posted.operation));
    } else {
      const posted = await consumeReservationPartialTx(tx, ctx, {
        reservationId: first.reservationId!,
        operationKind: "consumo_producao",
        sourceType: "producao", sourceId: order.id,
        sourceKind: shortKey("consumo-reserva",
          [conclusionKey, key]),
        idempotencyKey: shortKey("prod-consumo",
          [conclusionKey, key]),
        reasonCode: "producao",
        reasonNotes: first.source === "reserva_encomenda"
          ? "Baixa parcial da reserva da encomenda na produção."
          : "Baixa da reserva própria da produção manual.",
        items,
      });
      operationId = posted.operation.id;
      materialCost = materialCost.add(operationCost(posted.operation));
      consumedLines = posted.consumedLines.map((l) => ({
        stockItemId: l.stockItemId,
        reservationLineId: l.reservationLineId,
        qty: dec(l.qty),
      }));
    }
    for (const portion of portions) {
      // Uma linha de vínculo por linha da reserva consumida
      // (lote), para o estorno devolver exatamente os mesmos.
      const lines = portion.source === "estoque_livre"
        ? [{ stockItemId: portion.stockItemId,
          reservationLineId: null as string | null,
          qty: portion.qty }]
        : consumedLines.filter(
          (l) => l.stockItemId === portion.stockItemId)
          .map((l) => ({ ...l,
            reservationLineId: l.reservationLineId as string | null }));
      for (const line of lines) {
        await tx.query(
          `insert into public.production_material_consumptions(
             company_id, production_order_id, allocation_id,
             demand_id, sales_order_id, sales_requirement_id,
             stock_item_id, reservation_id, reservation_line_id,
             stock_operation_id, consumption_kind, source, qty,
             base_unit_code, idempotency_key, payload_hash, reason,
             created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
             $15,$16,$17,$18)`,
          [ctx.companyId, order.id,
            portion.allocation?.id ?? null,
            portion.allocation?.demand_id ?? null,
            portion.salesOrderId, portion.requirementId,
            portion.stockItemId, portion.reservationId,
            line.reservationLineId, operationId, portion.kind,
            portion.source, qty6(line.qty), portion.baseUnitCode,
            shortKey("prod-vinculo",
              [conclusionKey, key, portion.stockItemId,
                line.reservationLineId ?? "livre"]),
            hashPayload([order.id, portion.allocation?.id ?? null,
              portion.stockItemId, line.qty.toString(),
              portion.kind, portion.source]),
            input.reason ?? null, ctx.userId]);
        consumptionCount += 1;
      }
      if (portion.source === "reserva_encomenda"
        && portion.requirementId) {
        await tx.query(
          `update public.sales_order_stock_requirements
           set qty_consumed = qty_consumed + $3,
               qty_reserved = qty_reserved - $3,
               consumption_operation_id = $4,
               release_status = case
                 when qty_pending > 0 then 'parcial'
                 when qty_consumed + $3 >= qty_required
                   then 'consumido'
                 else 'reservado' end,
               updated_at = now()
           where company_id = $1 and id = $2`,
          [ctx.companyId, portion.requirementId,
            qty6(portion.qty), operationId]);
      }
    }
  }

  // Custo do produto acabado: materiais consumidos neste
  // incremento + custos diretos da ficha proporcionais; sem
  // indiretos/impostos/taxas/lucro da precificação.
  let directCost = Dec.zero();
  if (order.recipe_version_id && dec(order.qty_planned).isPositive()) {
    // GestConfeita 2.7: custo direto por lote (embalagem +
    // gás + energia + mão de obra) vem da função definer da
    // 045 — na view operacional esses custos vêm mascarados
    // para member sem liberação financeira, mas a conclusão
    // da produção precisa do valor real para custear a saída
    // sem expor o custo no shape.
    const version = (await tx.query(
      `select app.production_batch_direct_cost($1, $2)
         as direct_cost`,
      [ctx.companyId, order.recipe_version_id])).rows[0] as any;
    if (version && version.direct_cost !== null
        && version.direct_cost !== undefined) {
      const perBatch = dec(version.direct_cost);
      const batchesAccounted = dec(order.planned_recipe_batches ?? 0)
        .mul(accounted).div(String(order.qty_planned));
      directCost = perBatch.mul(batchesAccounted);
    }
  }
  const totalCost = materialCost.add(directCost);
  const unitCost = accounted.isPositive()
    ? totalCost.div(accounted) : Dec.zero();

  // Saídas por alocação/destino + entrada do produto acabado.
  let outputCount = 0;
  let finishedEntries = 0;
  let finishedPending = 0;
  const insertOutput = async (data: {
    allocation: any | null; destination: string;
    isSurplus: boolean; qtyGood: Dec; qtyLost: Dec;
    toStock: boolean;
  }) => {
    if (!data.qtyGood.add(data.qtyLost).isPositive()) return;
    let status = "registrada";
    let pendingReason: string | null = null;
    let stockOperationId: string | null = null;
    let lotCode: string | null = null;
    let expiresAt: string | null = null;
    if (data.toStock && data.qtyGood.isPositive()) {
      lotCode = variantItem?.lot_tracking === "nenhum" ? null
        : (input.outputLotCode?.trim()
          || `PRO-${input.now.getUTCFullYear()}-`
            + `${String(order.order_number).padStart(4, "0")}`);
      expiresAt = input.outputExpiresAt ?? null;
      if (!variantItem) {
        status = "pendente_estoque";
        pendingReason = "Variação sem item de estoque cadastrado.";
      } else if (!variantItem.track_stock || !variantItem.is_active) {
        status = "pendente_estoque";
        pendingReason = "Item da variação sem controle de saldo "
          + "ativo; ative a política do item (owner/admin) e poste "
          + "a entrada nesta saída.";
      } else {
        const posted = await postFinishedGoodsEntryTx(tx, ctx, {
          items: [{
            stockItemId: variantItem.id,
            qty: data.qtyGood.toString(),
            unitCost: unitCost.format(4),
            lotCode, expiresAt,
            manufacturedAt: input.now.toISOString().slice(0, 10),
          }],
          sourceType: "producao", sourceId: order.id,
          sourceKind: shortKey("saida-estoque",
            [conclusionKey, data.allocation?.id ?? "excedente",
              data.destination]),
          idempotencyKey: shortKey("prod-saida",
            [conclusionKey, data.allocation?.id ?? "excedente",
              data.destination]),
          reasonNotes: unitCost.isPositive()
            ? "Produto acabado da produção (custo de materiais "
              + "consumidos + custos diretos da ficha)."
            : "Produto acabado da produção; custo não apurado "
              + "nesta conclusão (sem consumo registrado), entrada "
              + "sem custo inventado.",
        });
        stockOperationId = posted.operation.id;
        status = "em_estoque";
        finishedEntries += 1;
      }
      if (status === "pendente_estoque") finishedPending += 1;
    }
    await tx.query(
      `insert into public.production_outputs(
         company_id, production_order_id, allocation_id, demand_id,
         sales_order_id, destination, is_surplus, qty_good, qty_lost,
         commercial_unit, stock_item_id, stock_operation_id,
         lot_code, expires_at, manufactured_at, unit_cost, status,
         pending_reason, idempotency_key, payload_hash, reason,
         created_by, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
         $16,$17,$18,$19,$20,$21,$22,$23)`,
      [ctx.companyId, order.id, data.allocation?.id ?? null,
        data.allocation?.demand_id ?? null,
        data.allocation?.sales_order_id ?? null,
        data.destination, data.isSurplus, qty6(data.qtyGood),
        qty6(data.qtyLost), order.commercial_unit,
        data.toStock ? (variantItem?.id ?? null) : null,
        stockOperationId, lotCode, expiresAt,
        input.now.toISOString().slice(0, 10),
        data.toStock ? unitCost.format(4) : null,
        status, pendingReason,
        shortKey("prod-output",
          [conclusionKey, data.allocation?.id ?? "excedente",
            data.destination]),
        hashPayload([order.id, data.allocation?.id ?? null,
          data.destination, data.qtyGood.toString(),
          data.qtyLost.toString()]),
        input.reason ?? null, ctx.userId,
        input.now.toISOString()]);
    outputCount += 1;
  };

  for (const update of input.updates) {
    const manual = !update.allocation.sales_order_id;
    await insertOutput({
      allocation: update.allocation,
      destination: manual ? "estoque" : "encomenda",
      isSurplus: false, qtyGood: update.good, qtyLost: Dec.zero(),
      toStock: manual,
    });
    await insertOutput({
      allocation: update.allocation, destination: "perda",
      isSurplus: false, qtyGood: Dec.zero(), qtyLost: update.lost,
      toStock: false,
    });
  }
  await insertOutput({
    allocation: null,
    destination: order.surplus_destination === "perda_planejada"
      ? "perda_planejada" : "estoque",
    isSurplus: true, qtyGood: input.surplusGood,
    qtyLost: Dec.zero(),
    toStock: order.surplus_destination === "estoque",
  });
  await insertOutput({
    allocation: null, destination: "perda", isSurplus: true,
    qtyGood: Dec.zero(), qtyLost: input.surplusLost,
    toStock: false,
  });

  // Status do excedente após as saídas (ordem ainda não atualizada
  // pela ação: soma o incremento nos totais para o cálculo).
  const orderAfter = {
    ...order,
    qty_surplus_good: dec(order.surplus_qty_good)
      .add(input.surplusGood).toString(),
    qty_surplus_lost: dec(order.surplus_qty_lost)
      .add(input.surplusLost).toString(),
  };
  const surplusStatus = await surplusStatusTx(tx, ctx, orderAfter);

  if (consumptionCount > 0 || planned.shortages.length > 0) {
    await insertProductionOrderEventTx(tx, ctx, order.id,
      "material_consumido", order.status, order.status, {
      reason: input.reason ?? null,
      summary: {
        partial: input.partial,
        portions: planned.portions.map((p) => ({
          stockItemId: p.stockItemId, itemName: p.itemName,
          qty: p.qty.toString(), baseUnitCode: p.baseUnitCode,
          source: p.source, kind: p.kind,
          allocationId: p.allocation?.id ?? null,
          salesOrderId: p.salesOrderId,
        })),
        shortages: planned.shortages,
        materialCost: materialCost.format(4),
      },
      idempotencyKey: input.idempotencyKey
        ? shortKey("material-consumido", input.idempotencyKey)
        : null,
    });
  }
  if (finishedEntries > 0 || finishedPending > 0) {
    await insertProductionOrderEventTx(tx, ctx, order.id,
      "produto_acabado_entrada", order.status, order.status, {
      summary: {
        entries: finishedEntries, pending: finishedPending,
        qty: entryQty.toString(), unitCost: unitCost.format(4),
      },
      idempotencyKey: input.idempotencyKey
        ? shortKey("produto-entrada", input.idempotencyKey)
        : null,
    });
  }
  await refreshProductionMaterialRequirementsTx(tx, ctx, order.id);
  return {
    consumptions: consumptionCount, outputs: outputCount,
    materialCost: materialCost.format(4),
    unitCost: entryQty.isPositive() ? unitCost.format(4) : null,
    shortages: planned.shortages, surplusStatus,
    ownReservationId, finishedEntries, finishedPending,
  };
}

/**
 * Estorno de consumo de material (owner/admin, motivo, idempotente):
 * reverte o grupo da mesma operação do livro-razão, devolve a
 * parcela à reserva (encomenda/própria) e reconcilia o requisito,
 * para o `pronto` futuro baixar sem duplicar. Não reabre
 * quantidades boas/demanda: é correção da baixa de material.
 */
export async function reverseProductionConsumption(
  db: Database, ctx: Ctx, orderId: string, consumptionId: string,
  input: ProductionReverseMaterialInput,
  opts: ProductionOpts = {},
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      await orderRowTx(tx, ctx, orderId);
      const target = (await tx.query(
        `select * from public.production_material_consumptions
         where company_id = $1 and production_order_id = $2
           and id = $3`, [ctx.companyId, orderId, consumptionId]))
        .rows[0] as any;
      if (!target) throw new ApiError(404, "nao_encontrado");
      if (target.consumption_kind === "estorno") {
        throw new ApiError(400, "estorno_de_estorno",
          "Um estorno não pode ser estornado; registre novo consumo "
          + "concluindo a ordem ou ajuste auditado de estoque.");
      }
      const group = (await tx.query(
        `select * from public.production_material_consumptions
         where company_id = $1 and production_order_id = $2
           and stock_operation_id = $3
           and consumption_kind <> 'estorno'
         order by created_at, id`,
        [ctx.companyId, orderId, target.stock_operation_id]))
        .rows as any[];
      const reversalKey = (id: string) =>
        shortKey("prod-estorno-vinculo",
          [input.idempotencyKey, id]);
      const existingReversals = (await tx.query(
        `select * from public.production_material_consumptions
         where company_id = $1
           and reverses_consumption_id = any($2::uuid[])`,
        [ctx.companyId, group.map((g) => g.id)])).rows as any[];
      if (existingReversals.length > 0) {
        const sameKey = existingReversals.every((r) =>
          r.idempotency_key === reversalKey(r.reverses_consumption_id));
        if (sameKey
          && existingReversals.length === group.length) {
          await integrateProductionLossesTx(tx, ctx, orderId, now);
          const detail = await orderMaterialsDetailTx(
            tx, ctx, orderId);
          return { ...detail, role, deduplicated: true };
        }
        throw new ApiError(400, "consumo_ja_estornado",
          "Este consumo já foi estornado.");
      }
      // Reserva de encomenda já baixada no pronto/entregue ou
      // cancelada não pode renascer órfã.
      const salesOrderIds = [...new Set(group
        .filter((g) => g.source === "reserva_encomenda")
        .map((g) => g.sales_order_id).filter(Boolean))];
      for (const salesOrderId of salesOrderIds) {
        const salesOrder = (await tx.query(
          `select status from public.sales_orders_operational
           where company_id = $1 and id = $2`,
          [ctx.companyId, salesOrderId])).rows[0] as any;
        if (salesOrder && ["pronto", "entregue", "cancelado"]
          .includes(salesOrder.status)) {
          throw new ApiError(400, "encomenda_encerrada",
            "A encomenda já foi baixada no pronto/entregue ou "
            + "cancelada: corrigir o material agora exige ajuste "
            + "auditado de estoque, não estorno da reserva.");
        }
      }
      for (const row of group) {
        if (row.source === "reserva_encomenda" && row.reservation_id) {
          const reservation = (await tx.query(
            `select status from public.stock_reservations
             where company_id = $1 and id = $2`,
            [ctx.companyId, row.reservation_id])).rows[0] as any;
          if (reservation && !["ativa", "consumida"]
            .includes(reservation.status)) {
            throw new ApiError(400, "reserva_recomposta",
              "A reserva desta encomenda foi recomposta depois do "
              + "consumo; estornar agora dessincronizaria o "
              + "requisito. Corrija com ajuste auditado de estoque.");
          }
        }
      }
      for (const row of group) {
        if (row.source === "reserva_encomenda" && row.reservation_id) {
          const reservation = (await tx.query(
            `select status from public.stock_reservations
             where company_id = $1 and id = $2`,
            [ctx.companyId, row.reservation_id])).rows[0] as any;
          if (reservation && !["ativa", "consumida"]
            .includes(reservation.status)) {
            throw new ApiError(400, "reserva_recomposta",
              "A reserva desta encomenda foi recomposta depois do "
              + "consumo; estornar agora dessincronizaria o "
              + "requisito. Corrija com ajuste auditado de estoque.");
          }
        }
      }
      const reversal = await reverseStockContractOperationTx(
        tx, ctx, target.stock_operation_id, {
          idempotencyKey: shortKey("prod-estorno-operacao",
            [input.idempotencyKey, target.stock_operation_id]),
          reasonCode: "estorno_producao",
          reasonNotes: `Estorno de consumo de produção: ${input.reason}`,
        });
      // Devolve a parcela às reservas (linhas originais).
      const byReservation = new Map<string, any[]>();
      for (const row of group) {
        if (row.reservation_id && row.reservation_line_id) {
          byReservation.set(row.reservation_id, [
            ...(byReservation.get(row.reservation_id) ?? []), row,
          ]);
        }
      }
      for (const [reservationId, rows] of byReservation) {
        const reservation = (await tx.query(
          `select status from public.stock_reservations
           where company_id = $1 and id = $2`,
          [ctx.companyId, reservationId])).rows[0] as any;
        if (reservation
          && ["ativa", "consumida"].includes(reservation.status)) {
          await restoreReservationConsumptionTx(tx, ctx, {
            reservationId,
            lines: rows.map((r) => ({
              reservationLineId: r.reservation_line_id,
              qty: String(r.qty),
            })),
            auditSummary: {
              reason: `Estorno de consumo de produção: ${input.reason}`,
            },
          });
        }
        // Reserva liberada (ordem manual cancelada): o material
        // volta livre pela operação inversa, sem recriar reserva.
      }
      for (const row of group) {
        await tx.query(
          `insert into public.production_material_consumptions(
             company_id, production_order_id, allocation_id,
             demand_id, sales_order_id, sales_requirement_id,
             stock_item_id, reservation_id, reservation_line_id,
             stock_operation_id, consumption_kind, source, qty,
             base_unit_code, reverses_consumption_id,
             idempotency_key, payload_hash, reason, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'estorno',$11,
             $12,$13,$14,$15,$16,$17,$18)`,
          [ctx.companyId, orderId, row.allocation_id,
            row.demand_id, row.sales_order_id,
            row.sales_requirement_id, row.stock_item_id,
            row.reservation_id, row.reservation_line_id,
            reversal.id, row.source, qty6(dec(row.qty)),
            row.base_unit_code, row.id, reversalKey(row.id),
            hashPayload([row.id, input.reason]), input.reason,
            ctx.userId]);
        if (row.source === "reserva_encomenda"
          && row.sales_requirement_id) {
          await tx.query(
            `update public.sales_order_stock_requirements
             set qty_consumed = qty_consumed - $3,
                 qty_reserved = qty_reserved + $3,
                 release_status = case
                   when qty_pending > 0 then 'parcial'
                   else 'reservado' end,
                 updated_at = now()
             where company_id = $1 and id = $2`,
            [ctx.companyId, row.sales_requirement_id,
              qty6(dec(row.qty))]);
        }
      }
      await insertProductionOrderEventTx(tx, ctx, orderId,
        "material_estornado", null, null, {
        reason: input.reason,
        summary: {
          consumptionIds: group.map((g) => g.id),
          reversalOperationId: reversal.id,
        },
        idempotencyKey: shortKey("material-estornado",
          input.idempotencyKey),
      });
      await integrateProductionLossesTx(tx, ctx, orderId, now);
      await audit(tx, ctx, "production.material_reversed",
        "production_order", orderId,
        { consumptionId, reason: input.reason });
      await refreshProductionMaterialRequirementsTx(tx, ctx, orderId);
      const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
      return { ...detail, role, deduplicated: false };
    });
  } catch (e) { mapProductionDbError(e); }
}

/** Posta entrada pendente do produto acabado após ativação. */
export async function postProductionOutputToStock(
  db: Database, ctx: Ctx, orderId: string, outputId: string,
  input: ProductionPostOutputInput, opts: ProductionOpts = {},
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const order = await orderRowTx(tx, ctx, orderId);
      const output = (await tx.query(
        `select * from public.production_outputs_operational
         where company_id = $1 and production_order_id = $2
           and id = $3`, [ctx.companyId, orderId, outputId]))
        .rows[0] as any;
      if (!output) throw new ApiError(404, "nao_encontrado");
      if (output.status === "em_estoque") {
        await integrateProductionLossesTx(tx, ctx, orderId, now);
        const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
        return { ...detail, role, deduplicated: true };
      }
      if (output.status !== "pendente_estoque") {
        throw new ApiError(400, "saida_sem_pendencia",
          "Esta saída não está pendente de entrada em estoque.");
      }
      const variantItem = await variantStockItemTx(tx, ctx,
        order.product_variant_id);
      const stockItemId = output.stock_item_id ?? variantItem?.id;
      if (!stockItemId || !variantItem?.track_stock
        || !variantItem?.is_active) {
        throw new ApiError(400, "item_sem_controle_saldo",
          "O item da variação ainda não controla saldo ativo: "
          + "ative a política do item (owner/admin) antes de postar "
          + "a entrada.");
      }
      const lotCode = variantItem.lot_tracking === "nenhum" ? null
        : (input.lotCode?.trim() || output.lot_code);
      const expiresAt = input.expiresAt ?? dateOnly(output.expires_at);
      if (variantItem.lot_tracking === "obrigatorio"
        && (!lotCode || !expiresAt)) {
        throw new ApiError(400, "lote_validade_obrigatorios",
          "Informe lote e validade para postar a entrada.");
      }
      const posted = await postFinishedGoodsEntryTx(tx, ctx, {
        items: [{
          stockItemId, qty: String(output.qty_good),
          unitCost: output.unit_cost === null
            ? "0" : String(output.unit_cost),
          lotCode, expiresAt,
          manufacturedAt: dateOnly(output.manufactured_at)
            ?? now.toISOString().slice(0, 10),
        }],
        sourceType: "producao", sourceId: orderId,
        sourceKind: shortKey("saida-pendente", outputId),
        idempotencyKey: shortKey("prod-saida-pendente",
          [input.idempotencyKey, outputId]),
        reasonNotes: "Entrada pendente do produto acabado "
          + "da produção.",
      });
      await tx.query(
        `update public.production_outputs
         set status = 'em_estoque', stock_item_id = $3,
             stock_operation_id = $4, lot_code = $5,
             expires_at = $6, pending_reason = null,
             version = version + 1
         where company_id = $1 and id = $2`,
        [ctx.companyId, outputId, stockItemId, posted.operation.id,
          lotCode, expiresAt]);
      const surplusStatus = await surplusStatusTx(tx, ctx, order);
      if (surplusStatus !== order.surplus_status) {
        await tx.query(
          `update public.production_orders
           set surplus_status = $3, version = version + 1,
               updated_by = $4
           where company_id = $1 and id = $2`,
          [ctx.companyId, orderId, surplusStatus, ctx.userId]);
      }
      await insertProductionOrderEventTx(tx, ctx, orderId,
        "produto_acabado_entrada", order.status, order.status, {
        summary: { outputId, operationId: posted.operation.id,
          pendingPosted: true },
        idempotencyKey: shortKey("produto-entrada-pendente",
          input.idempotencyKey),
      });
      await integrateProductionLossesTx(tx, ctx, orderId, now);
      const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
      return { ...detail, role, deduplicated: false };
    });
  } catch (e) { mapProductionDbError(e); }
}

/** Estorno da entrada de produto acabado (owner/admin). */
export async function reverseProductionOutput(
  db: Database, ctx: Ctx, orderId: string, outputId: string,
  input: ProductionReverseMaterialInput,
  opts: ProductionOpts = {},
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const order = await orderRowTx(tx, ctx, orderId);
      const output = (await tx.query(
        `select * from public.production_outputs_operational
         where company_id = $1 and production_order_id = $2
           and id = $3`, [ctx.companyId, orderId, outputId]))
        .rows[0] as any;
      if (!output) throw new ApiError(404, "nao_encontrado");
      if (output.status === "estornada") {
        await integrateProductionLossesTx(tx, ctx, orderId, now);
        const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
        return { ...detail, role, deduplicated: true };
      }
      let reversalOperationId: string | null = null;
      if (output.stock_operation_id) {
        const reversal = await reverseStockContractOperationTx(
          tx, ctx, output.stock_operation_id, {
            idempotencyKey: shortKey("prod-saida-estorno",
              [input.idempotencyKey, outputId]),
            reasonCode: "estorno_producao",
            reasonNotes: `Estorno de saída de produção: ${input.reason}`,
          });
        reversalOperationId = reversal.id;
      }
      await tx.query(
        `update public.production_outputs
         set status = 'estornada',
             reversed_by_operation_id = $3, reversed_at = $4,
             reversed_by = $5, reverse_reason = $6,
             version = version + 1
         where company_id = $1 and id = $2`,
        [ctx.companyId, outputId, reversalOperationId,
          now.toISOString(), ctx.userId, input.reason]);
      const surplusStatus = await surplusStatusTx(tx, ctx, order);
      if (surplusStatus !== order.surplus_status) {
        await tx.query(
          `update public.production_orders
           set surplus_status = $3, version = version + 1,
               updated_by = $4
           where company_id = $1 and id = $2`,
          [ctx.companyId, orderId, surplusStatus, ctx.userId]);
      }
      await insertProductionOrderEventTx(tx, ctx, orderId,
        "produto_acabado_estornado", order.status, order.status, {
        reason: input.reason,
        summary: { outputId, reversalOperationId },
        idempotencyKey: shortKey("produto-estornado",
          input.idempotencyKey),
      });
      await integrateProductionLossesTx(tx, ctx, orderId, now);
      await audit(tx, ctx, "production.output_reversed",
        "production_order", orderId,
        { outputId, reason: input.reason });
      const detail = await orderMaterialsDetailTx(tx, ctx, orderId);
      return { ...detail, role, deduplicated: false };
    });
  } catch (e) { mapProductionDbError(e); }
}

/**
 * Materiais consolidados das ordens abertas do recorte (dia ou
 * período): pendência somada uma vez por item, disponível livre e
 * compras em aberto descontados uma única vez.
 */
export async function getProductionMaterials(
  db: Database, ctx: Ctx, query: ProductionMaterialsQuery,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await roleOf(tx, ctx);
      const timezone = await companyTimezoneTx(tx, ctx);
      const from = query.date ?? query.from ?? null;
      const to = query.date ?? query.to ?? query.from ?? null;
      const orders = (await tx.query(
        `select id from public.production_orders
         where company_id = $1
           and status in ('planejada','aguardando_material',
             'pronta_para_iniciar','em_andamento','pausada',
             'bloqueada')
           and ($2::date is null or planned_date >= $2)
           and ($3::date is null or planned_date <= $3)
         order by planned_date nulls last, created_at`,
        [ctx.companyId, from, to])).rows as any[];
      const byItem = new Map<string, any>();
      for (const row of orders) {
        const computed = await computeOrderMaterialsTx(
          tx, ctx, row.id);
        for (const line of computed.items) {
          const current = byItem.get(line.stockItemId) ?? {
            stockItemId: line.stockItemId, itemName: line.itemName,
            baseUnitCode: line.baseUnitCode,
            requirementKind: line.requirementKind,
            qtyRequired: Dec.zero(), qtyReservedOrders: Dec.zero(),
            qtyReservedOwn: Dec.zero(), qtyPending: Dec.zero(),
            qtyConsumed: Dec.zero(),
            qtyAvailableFree: line.qtyAvailableFree,
            qtyOnOrderUsable: line.qtyOnOrderUsable,
            qtyOnOrderUncertain: line.qtyOnOrderUncertain,
            neededDate: computed.neededDate,
            orderIds: [] as string[],
          };
          current.qtyRequired = current.qtyRequired
            .add(line.qtyRequired);
          current.qtyReservedOrders = current.qtyReservedOrders
            .add(line.qtyReservedOrders);
          current.qtyReservedOwn = current.qtyReservedOwn
            .add(line.qtyReservedOwn);
          current.qtyPending = current.qtyPending.add(line.qtyPending);
          current.qtyConsumed = current.qtyConsumed
            .add(line.qtyConsumed);
          if (computed.neededDate && (!current.neededDate
            || computed.neededDate < current.neededDate)) {
            current.neededDate = computed.neededDate;
          }
          current.orderIds.push(row.id);
          byItem.set(line.stockItemId, current);
        }
      }
      const items = [...byItem.values()].map((line) => {
        const shortage = productionShoppingShortage({
          qtyPendingUnreserved: line.qtyPending.toString(),
          qtyAvailableFree: line.qtyAvailableFree.toString(),
          qtyOnOrderUsable: line.qtyOnOrderUsable.toString(),
        });
        return {
          stockItemId: line.stockItemId, itemName: line.itemName,
          baseUnitCode: line.baseUnitCode,
          requirementKind: line.requirementKind,
          neededDate: line.neededDate, orderIds: line.orderIds,
          qtyRequired: Number(line.qtyRequired.toString()),
          qtyReservedOrders: Number(
            line.qtyReservedOrders.toString()),
          qtyReservedOwn: Number(line.qtyReservedOwn.toString()),
          qtyPending: Number(line.qtyPending.toString()),
          qtyConsumed: Number(line.qtyConsumed.toString()),
          qtyAvailableFree: Number(line.qtyAvailableFree.toString()),
          qtyOnOrderUsable: Number(line.qtyOnOrderUsable.toString()),
          qtyOnOrderUncertain: Number(
            line.qtyOnOrderUncertain.toString()),
          qtyShortage: Number(shortage.toString()),
          qtyPendingFormatted: fmtQty(line.qtyPending.toString()),
          qtyShortageFormatted: fmtQty(shortage.toString()),
        };
      }).sort((a, b) => a.itemName.localeCompare(b.itemName));
      return {
        timezone, from, to, orderCount: orders.length, items,
        summary: {
          pendingItems: items.filter((i) => i.qtyPending > 0).length,
          shortageItems: items.filter((i) => i.qtyShortage > 0).length,
        },
      };
    });
  } catch (e) { mapProductionDbError(e); }
}

/* ------------------------------------------------------------------ */
/* Lista de compras da falta real (plano §3.7)                        */
/* ------------------------------------------------------------------ */

interface ShoppingScopeItem {
  stockItemId: string;
  itemName: string;
  baseUnitCode: string;
  qtyPendingUnreserved: Dec;
  neededDate: string | null;
  origins: any[];
}

/**
 * Pendência não reservada do escopo: ordens abertas selecionadas/
 * do período + parcela não alocada das demandas abertas do período
 * (proporcional ao restante não alocado, sem somar a mesma
 * necessidade duas vezes via demanda e alocação).
 */
async function shoppingScopeTx(
  tx: Tx, ctx: Ctx,
  input: ProductionShoppingListCreateInput,
): Promise<{ items: ShoppingScopeItem[]; orderIds: string[];
  demandIds: string[] }> {
  const explicitOrders = input.orderIds?.length
    ? input.orderIds : null;
  const orders = (await tx.query(
    `select id, status from public.production_orders
     where company_id = $1
       and ($2::uuid[] is not null and id = any($2::uuid[])
         or ($2::uuid[] is null
           and status in ('planejada','aguardando_material',
             'pronta_para_iniciar','em_andamento','pausada',
             'bloqueada')
           and ($3::date is null or planned_date >= $3)
           and ($4::date is null or planned_date <= $4)))
     order by planned_date nulls last, created_at`,
    [ctx.companyId, explicitOrders,
      input.periodFrom ?? null, input.periodTo ?? null])).rows as any[];
  if (explicitOrders && orders.length !== explicitOrders.length) {
    throw new ApiError(400, "ordem_invalida",
      "Alguma ordem da lista não existe nesta empresa.");
  }
  const byItem = new Map<string, ShoppingScopeItem>();
  const addPending = (data: {
    stockItemId: string; itemName: string; baseUnitCode: string;
    qty: Dec; neededDate: string | null; origin: any;
  }) => {
    if (!data.qty.isPositive()) return;
    const current = byItem.get(data.stockItemId) ?? {
      stockItemId: data.stockItemId, itemName: data.itemName,
      baseUnitCode: data.baseUnitCode,
      qtyPendingUnreserved: Dec.zero(), neededDate: data.neededDate,
      origins: [],
    };
    current.qtyPendingUnreserved = current.qtyPendingUnreserved
      .add(data.qty);
    if (data.neededDate && (!current.neededDate
      || data.neededDate < current.neededDate)) {
      current.neededDate = data.neededDate;
    }
    current.origins.push(data.origin);
    byItem.set(data.stockItemId, current);
  };
  for (const order of orders) {
    if (["concluida", "cancelada"].includes(order.status)
      && !explicitOrders) continue;
    const computed = await computeOrderMaterialsTx(tx, ctx, order.id);
    for (const line of computed.items) {
      addPending({
        stockItemId: line.stockItemId, itemName: line.itemName,
        baseUnitCode: line.baseUnitCode, qty: line.qtyPending,
        neededDate: computed.neededDate,
        origin: { productionOrderId: order.id,
          qty: line.qtyPending.toString() },
      });
    }
  }

  const demandIds: string[] = [];
  if (!explicitOrders && input.includeUnallocatedDemands !== false) {
    const demands = (await tx.query(
      `select d.*,
              coalesce(sum(a.qty_allocated) filter (
                where a.status in ('planejada','em_producao',
                  'concluida')), 0) as qty_allocated_total
       from public.production_demands d
       left join public.production_order_allocations a
         on a.company_id = d.company_id and a.demand_id = d.id
       where d.company_id = $1 and d.mode = 'insumos'
         and d.is_current
         and d.status in ('pendente','planejada','em_producao',
           'parcialmente_concluida','bloqueada')
         and ($2::date is null or d.planned_date >= $2)
         and ($3::date is null or d.planned_date <= $3)
       group by d.id
       order by d.planned_date nulls last, d.created_at`,
      [ctx.companyId, input.periodFrom ?? null,
        input.periodTo ?? null])).rows as any[];
    for (const demand of demands) {
      const remainingQty = dec(demand.qty_required)
        .sub(String(demand.qty_allocated_total))
        .sub(String(demand.qty_completed_good));
      if (!remainingQty.isPositive()
        || !demand.recipe_version_id
        || !demand.recipe_batches) continue;
      const remainingBatches = dec(demand.recipe_batches)
        .mul(remainingQty).div(String(demand.qty_required));
      const exploded = await explodeOrderRecipeTx(tx, ctx,
        demand.recipe_version_id, remainingBatches);
      // Desconta o já reservado/consumido do requisito da
      // encomenda na mesma proporção do restante não alocado.
      const requirements = demand.sales_order_id
        ? await currentRequirementsTx(tx, ctx, demand.sales_order_id)
        : [];
      let contributed = false;
      for (const [itemId, material] of exploded.items) {
        if (!material.trackStock || !material.isActive) continue;
        const requirement = requirements.find((r) =>
          r.stock_item_id === itemId
          && r.requirement_kind === "insumo");
        let pending = material.qty;
        if (requirement
          && dec(requirement.qty_required).isPositive()) {
          const coveredShare = dec(requirement.qty_reserved)
            .add(String(requirement.qty_consumed))
            .mul(material.qty)
            .div(String(requirement.qty_required));
          pending = material.qty.sub(coveredShare);
        }
        if (pending.isPositive()) {
          contributed = true;
          addPending({
            stockItemId: itemId, itemName: material.itemName,
            baseUnitCode: material.baseUnitCode, qty: pending,
            neededDate: dateOnly(demand.planned_date),
            origin: { demandId: demand.id,
              salesOrderId: demand.sales_order_id ?? null,
              qty: pending.toString(), unallocated: true },
          });
        }
      }
      if (contributed) demandIds.push(demand.id);
    }
  }
  return { items: [...byItem.values()],
    orderIds: orders.map((o) => o.id), demandIds };
}

async function preferredSupplierTx(
  tx: Tx, ctx: Ctx, itemIds: string[],
) {
  if (itemIds.length === 0) return new Map<string, any>();
  const rows = (await tx.query(
    `select distinct on (si.stock_item_id)
            si.*, sup.name as supplier_name
     from public.supplier_items si
     join public.suppliers_operational sup
       on sup.company_id = si.company_id and sup.id = si.supplier_id
     where si.company_id = $1 and si.stock_item_id = any($2::uuid[])
       and si.deleted_at is null and sup.is_active
       and sup.deleted_at is null
     order by si.stock_item_id, si.is_preferred desc,
              (si.purchase_price / si.purchase_qty) asc,
              si.created_at`,
    [ctx.companyId, itemIds])).rows as any[];
  return new Map(rows.map((r) => [r.stock_item_id, r]));
}

function shapeShoppingList(row: any, items: any[]) {
  return {
    id: row.id, status: row.status,
    periodFrom: dateOnly(row.period_from),
    periodTo: dateOnly(row.period_to),
    scope: row.scope ?? {},
    notes: row.notes ?? null,
    version: row.version,
    convertedAt: iso(row.converted_at),
    createdBy: row.created_by ?? null,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    items: items.map((item) => ({
      id: item.id, stockItemId: item.stock_item_id,
      itemName: item.item_name_snapshot,
      baseUnitCode: item.base_unit_code,
      neededDate: dateOnly(item.needed_date),
      qtyPendingUnreserved: Number(item.qty_pending_unreserved),
      qtyAvailableFree: Number(item.qty_available_free),
      qtyOnOrderUsable: Number(item.qty_on_order_usable),
      qtyOnOrderUncertain: Number(item.qty_on_order_uncertain),
      qtyShortage: Number(item.qty_shortage),
      qtyPendingFormatted: fmtQty(
        String(item.qty_pending_unreserved)),
      qtyShortageFormatted: fmtQty(String(item.qty_shortage)),
      supplierId: item.supplier_id ?? null,
      supplierName: item.supplier_name_snapshot ?? null,
      supplierItemId: item.supplier_item_id ?? null,
      packageQty: num(item.package_qty),
      packageUnitCode: item.package_unit_code ?? null,
      packagePrice: num(item.package_price),
      packages: num(item.packages),
      purchaseQty: num(item.purchase_qty),
      purchaseUnitCode: item.purchase_unit_code ?? null,
      unitPrice: num(item.unit_price),
      estimatedAmount: num(item.estimated_amount),
      estimatedAmountFormatted: item.estimated_amount === null
        ? null : fmtBrl(String(item.estimated_amount)),
      purchaseOrderId: item.purchase_order_id ?? null,
      origins: item.origins ?? [],
    })),
    summary: {
      itemCount: items.length,
      shortageItems: items.filter(
        (i) => dec(i.qty_shortage).isPositive()).length,
      withoutSupplier: items.filter(
        (i) => dec(i.qty_shortage).isPositive() && !i.supplier_id)
        .length,
      estimatedTotal: Number(items.reduce(
        (sum, i) => sum.add(String(i.estimated_amount ?? 0)),
        Dec.zero()).toString()),
    },
  };
}

async function shoppingListDetailTx(tx: Tx, ctx: Ctx, listId: string) {
  const row = (await tx.query(
    `select * from public.production_shopping_lists_operational
     where company_id = $1 and id = $2`,
    [ctx.companyId, listId])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  const items = (await tx.query(
    `select * from public.production_shopping_list_items_operational
     where company_id = $1 and shopping_list_id = $2
     order by supplier_name_snapshot nulls last, item_name_snapshot`,
    [ctx.companyId, listId])).rows as any[];
  return shapeShoppingList(row, items);
}

/**
 * Gera a lista de compras da falta real (snapshot com a fórmula
 * completa). Idempotente por chave; mesma chave com outro escopo
 * é conflito. Não envia nada a fornecedor.
 */
export async function createProductionShoppingList(
  db: Database, ctx: Ctx,
  input: ProductionShoppingListCreateInput,
  opts: ProductionOpts = {},
) {
  const payloadHash = hashPayload({
    periodFrom: input.periodFrom ?? null,
    periodTo: input.periodTo ?? null,
    orderIds: input.orderIds ?? null,
    includeUnallocatedDemands:
      input.includeUnallocatedDemands ?? true,
    notes: input.notes ?? null,
  });
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const prior = (await tx.query(
        `select * from public.production_shopping_lists_operational
         where company_id = $1 and idempotency_key = $2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (prior) {
        if (prior.payload_hash !== payloadHash) {
          throw new ApiError(400, "chave_idempotencia_conflito",
            "Esta chave já gerou outra lista de compras.");
        }
        const detail = await shoppingListDetailTx(tx, ctx, prior.id);
        return { ...detail, role, deduplicated: true };
      }
      const scope = await shoppingScopeTx(tx, ctx, input);
      const itemIds = scope.items.map((i) => i.stockItemId);
      const free = await availableFreeTx(tx, ctx, itemIds);
      const onOrder = await onOrderLinesTx(tx, ctx, itemIds);
      const suppliers = await preferredSupplierTx(tx, ctx, itemIds);
      const list = (await tx.query(
        `insert into public.production_shopping_lists(
           company_id, period_from, period_to, scope, notes,
           idempotency_key, payload_hash, created_by, updated_by)
         values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$8) returning id`,
        [ctx.companyId, input.periodFrom ?? null,
          input.periodTo ?? null,
          JSON.stringify({
            orderIds: scope.orderIds, demandIds: scope.demandIds,
            explicitOrders: !!input.orderIds?.length,
            includeUnallocatedDemands:
              input.includeUnallocatedDemands ?? true,
          }),
          input.notes ?? null, input.idempotencyKey, payloadHash,
          ctx.userId])).rows[0] as any;
      for (const item of scope.items) {
        const availableFree = free.get(item.stockItemId) ?? Dec.zero();
        const split = splitOnOrder(
          onOrder.get(item.stockItemId), item.neededDate);
        const shortage = productionShoppingShortage({
          qtyPendingUnreserved: item.qtyPendingUnreserved.toString(),
          qtyAvailableFree: availableFree.toString(),
          qtyOnOrderUsable: split.usable.toString(),
        });
        const supplier = shortage.isPositive()
          ? suppliers.get(item.stockItemId) : null;
        let packages: Dec | null = null;
        let purchaseQty: Dec | null = null;
        let estimated: Dec | null = null;
        if (supplier && shortage.isPositive()) {
          // Embalagem/mínimo do fornecedor preferido (Fase 4):
          // converte a falta para a unidade de compra.
          const density = (await tx.query(
            `select i.density_g_per_ml from public.stock_items s
             left join public.ingredients i
               on i.company_id = s.company_id
              and i.id = s.ingredient_id
             where s.company_id = $1 and s.id = $2`,
            [ctx.companyId, item.stockItemId])).rows[0] as any;
          const densityValue = density?.density_g_per_ml === null
            || density?.density_g_per_ml === undefined
            ? null : String(density.density_g_per_ml);
          const shortagePurchase = convertQtyDec(shortage,
            item.baseUnitCode as UnitCode,
            supplier.purchase_unit_code as UnitCode, densityValue);
          const rounded = roundToPackage({
            neededPurchaseQty: shortagePurchase,
            packageQty: String(supplier.purchase_qty),
            packagePrice: String(supplier.purchase_price),
            minPurchaseQty: supplier.min_purchase_qty === null
              ? null : String(supplier.min_purchase_qty),
          });
          purchaseQty = rounded.purchaseQty;
          packages = rounded.packages;
          estimated = rounded.estimatedValue;
        }
        await tx.query(
          `insert into public.production_shopping_list_items(
             company_id, shopping_list_id, stock_item_id,
             item_name_snapshot, base_unit_code, needed_date,
             qty_pending_unreserved, qty_available_free,
             qty_on_order_usable, qty_on_order_uncertain,
             qty_shortage, supplier_id, supplier_name_snapshot,
             supplier_item_id, package_qty, package_unit_code,
             package_price, packages, purchase_qty,
             purchase_unit_code, unit_price, estimated_amount, origins)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
             $15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb)`,
          [ctx.companyId, list.id, item.stockItemId, item.itemName,
            item.baseUnitCode, item.neededDate,
            qty6(item.qtyPendingUnreserved), qty6(availableFree),
            qty6(split.usable), qty6(split.uncertain),
            qty6(shortage), supplier?.supplier_id ?? null,
            supplier?.supplier_name ?? null, supplier?.id ?? null,
            supplier?.purchase_qty ?? null,
            supplier ? supplier.purchase_unit_code : null,
            supplier?.purchase_price ?? null,
            packages?.toString() ?? null,
            purchaseQty?.toString() ?? null,
            supplier?.purchase_unit_code ?? null,
            supplier ? dec(supplier.purchase_price)
              .div(String(supplier.purchase_qty)).format(6) : null,
            estimated?.format(2) ?? null,
            JSON.stringify(item.origins)]);
      }
      await audit(tx, ctx, "production.shopping_list_created",
        "production_shopping_list", list.id,
        { items: scope.items.length });
      const detail = await shoppingListDetailTx(tx, ctx, list.id);
      return { ...detail, role, deduplicated: false };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function listProductionShoppingLists(
  db: Database, ctx: Ctx, query: ProductionShoppingListsQuery,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const offset = (query.page - 1) * query.pageSize;
      const rows = (await tx.query(
        `select l.*,
                count(i.id)::int as item_count,
                coalesce(sum(i.estimated_amount), 0) as estimated_total,
                count(i.id) filter (where i.qty_shortage > 0)::int
                  as shortage_items
         from public.production_shopping_lists_operational l
         left join public.production_shopping_list_items_operational i
           on i.company_id = l.company_id
          and i.shopping_list_id = l.id
         where l.company_id = $1
           and ($2::text is null or l.status = $2)
         group by l.id
         order by l.created_at desc limit $3 offset $4`,
        [ctx.companyId, query.status ?? null,
          query.pageSize, offset])).rows as any[];
      const total = (await tx.query(
        `select count(*)::int as total
         from public.production_shopping_lists_operational
         where company_id = $1 and ($2::text is null or status = $2)`,
        [ctx.companyId, query.status ?? null])).rows[0] as any;
      return {
        role, page: query.page, pageSize: query.pageSize,
        total: total.total,
        items: rows.map((row) => ({
          id: row.id, status: row.status,
          periodFrom: dateOnly(row.period_from),
          periodTo: dateOnly(row.period_to),
          scope: row.scope ?? {}, version: row.version,
          itemCount: row.item_count,
          shortageItems: row.shortage_items,
          estimatedTotal: Number(row.estimated_total),
          createdAt: iso(row.created_at),
          convertedAt: iso(row.converted_at),
        })),
      };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function getProductionShoppingList(
  db: Database, ctx: Ctx, listId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const detail = await shoppingListDetailTx(tx, ctx, listId);
      return { ...detail, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

/**
 * Revisar/descartar/converter a lista. Converter cria rascunhos
 * de compra por fornecedor (Fase 4, origem estruturada, nunca
 * enviados); repetir devolve os mesmos rascunhos. Itens sem
 * fornecedor preferido continuam pendentes na lista.
 */
export async function actionProductionShoppingList(
  db: Database, ctx: Ctx, listId: string,
  input: ProductionShoppingListActionInput,
  opts: ProductionOpts = {},
) {
  const now = nowOf(opts);
  try {
    const prepared = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      // 2.7: trava por id na base e relê pela view.
      await lockBaseRowTx(
        tx, ctx, "production_shopping_lists", listId);
      const list = (await tx.query(
        `select * from public.production_shopping_lists_operational
         where company_id = $1 and id = $2`,
        [ctx.companyId, listId])).rows[0] as any;
      if (!list) throw new ApiError(404, "nao_encontrado");
      if (input.expectedVersion
        && input.expectedVersion !== list.version) {
        throw new ApiError(409, "versao_desatualizada",
          "A lista mudou desde a leitura; recarregue.");
      }
      if (input.action === "revisar") {
        if (list.status === "revisada") {
          return { done: true as const, role };
        }
        if (list.status !== "rascunho") {
          throw new ApiError(400, "lista_encerrada",
            "Lista convertida/descartada não volta para revisão.");
        }
        await tx.query(
          `update public.production_shopping_lists
           set status = 'revisada', version = version + 1,
               updated_by = $3
           where company_id = $1 and id = $2`,
          [ctx.companyId, listId, ctx.userId]);
        return { done: true as const, role };
      }
      if (input.action === "descartar") {
        if (list.status === "descartada") {
          return { done: true as const, role };
        }
        if (list.status === "convertida") {
          throw new ApiError(400, "lista_convertida",
            "Lista já convertida em rascunhos de compra não pode "
            + "ser descartada; cancele os rascunhos em Compras.");
        }
        await tx.query(
          `update public.production_shopping_lists
           set status = 'descartada', version = version + 1,
               updated_by = $3
           where company_id = $1 and id = $2`,
          [ctx.companyId, listId, ctx.userId]);
        await audit(tx, ctx, "production.shopping_list_discarded",
          "production_shopping_list", listId,
          { reason: input.reason ?? null });
        return { done: true as const, role };
      }
      // converter
      if (list.status === "descartada") {
        throw new ApiError(400, "lista_descartada",
          "Lista descartada não pode ser convertida.");
      }
      const items = (await tx.query(
        `select i.*,
           coalesce(i.unit_price,
             si.purchase_price / nullif(si.purchase_qty, 0))
             as effective_unit_price
         from public.production_shopping_list_items_operational i
         left join public.supplier_items si
           on si.company_id = i.company_id
          and si.id = i.supplier_item_id
         where i.company_id = $1 and i.shopping_list_id = $2
           and i.qty_shortage > 0 and i.supplier_id is not null
           and i.purchase_qty is not null and i.purchase_qty > 0
           and ($3::uuid[] is null
             or i.supplier_id = any($3::uuid[]))
         order by i.supplier_name_snapshot,
           i.item_name_snapshot`,
        [ctx.companyId, listId,
          input.supplierIds?.length ? input.supplierIds : null]))
        .rows as any[];
      // 2.7: unit_price mascarado na view (sem liberação
      // financeira) não pode virar rascunho a preço zero; o
      // preço vigente do item do fornecedor é a fonte.
      for (const item of items) {
        if (item.unit_price === null
            || item.unit_price === undefined)
          item.unit_price = item.effective_unit_price;
      }
      if (items.length === 0 && list.status !== "convertida") {
        throw new ApiError(400, "lista_sem_itens_compraveis",
          "Nenhum item com falta e fornecedor preferido para "
          + "converter; cadastre o fornecedor do item ou revise "
          + "a lista.");
      }
      // Uso interno: preço do item alimenta o rascunho de
      // compra; o shape exposto da lista segue a matriz.
      return markInternal({ done: false as const, role, items,
        alreadyConverted: list.status === "convertida" });
    });
    if (prepared.done) {
      const detail = await getProductionShoppingList(db, ctx, listId);
      return { ...detail, purchaseOrders: [] };
    }
    const bySupplier = new Map<string, any[]>();
    for (const item of prepared.items) {
      bySupplier.set(item.supplier_id, [
        ...(bySupplier.get(item.supplier_id) ?? []), item,
      ]);
    }
    const purchaseOrders: any[] = [];
    for (const [supplierId, items] of bySupplier) {
      const order = await savePurchaseOrder(db, ctx, {
        supplierId,
        expectedDeliveryDate: items
          .map((i) => dateOnly(i.needed_date)).filter(Boolean)
          .sort()[0] ?? undefined,
        notes: `Lista de compras da produção ${listId.slice(0, 8)}`
          + " — rascunho para revisão, não enviado ao fornecedor.",
        originType: "producao_lista_compras",
        originId: listId,
        idempotencyKey: `prod-lista:${listId}:${supplierId}`,
        payloadHash: hashPayload(items.map((i) => [
          i.stock_item_id, String(i.purchase_qty),
          i.purchase_unit_code, String(i.unit_price),
        ])),
        items: items.map((i) => ({
          stockItemId: i.stock_item_id,
          supplierItemId: i.supplier_item_id ?? undefined,
          orderedQty: Number(i.purchase_qty),
          purchaseUnitCode: i.purchase_unit_code,
          unitPrice: Number(i.unit_price ?? 0),
          notes: `Falta da produção: ${fmtQty(String(i.qty_shortage))}`
            + ` ${i.base_unit_code}`
            + (i.needed_date
              ? ` até ${dateOnly(i.needed_date)}` : ""),
        })),
      });
      purchaseOrders.push({
        id: order.id, orderNumber: order.orderNumber,
        status: order.status, supplierId,
        supplierName: items[0].supplier_name_snapshot,
        totalAmount: order.totalAmount,
        deduplicated: !!(order as any).deduplicated,
      });
      await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
        await tx.query(
          `update public.production_shopping_list_items
           set purchase_order_id = $3
           where company_id = $1 and shopping_list_id = $2
             and supplier_id = $4`,
          [ctx.companyId, listId, order.id, supplierId]);
      });
    }
    await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await tx.query(
        `update public.production_shopping_lists
         set status = 'convertida',
             converted_at = coalesce(converted_at, $3),
             version = version + 1,
             updated_by = $4
         where company_id = $1 and id = $2
           and status <> 'convertida'`,
        [ctx.companyId, listId, now.toISOString(), ctx.userId]);
      await audit(tx, ctx, "production.shopping_list_converted",
        "production_shopping_list", listId,
        { purchaseOrders: purchaseOrders.map((o) => o.id) });
    });
    const detail = await getProductionShoppingList(db, ctx, listId);
    return { ...detail, purchaseOrders };
  } catch (e) { mapProductionDbError(e); }
}

