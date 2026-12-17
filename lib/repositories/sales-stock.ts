/**
 * Estoque transacional da encomenda (Fase 5, etapa 4; plano §2.5,
 * §3.5, §3.6, §4 etapa 4).
 *
 * - Confirmar congela a necessidade (explosão da ficha em folhas +
 *   revenda/produto acabado) em sales_order_stock_requirements e
 *   reserva FEFO pelo contrato da Fase 4, na MESMA transação da
 *   confirmação — duas reservas: `insumos` e `produtos`.
 * - Falta é explícita: detalhe por item, stock_status
 *   pendente/parcial e notificação estoque_insuficiente. Reserva
 *   parcial só com allowPartial autorizado pelo chamador
 *   (owner/admin, registrado em evento); sem isso, nada é reservado
 *   pela metade em silêncio. "Completar reserva" tenta de novo sem
 *   duplicar a parte já reservada.
 * - Cancelar libera as reservas ativas (insumo já baixado não volta
 *   automaticamente). Pronto baixa os insumos reservados; entregue
 *   baixa revenda/produto acabado reservado — uma única vez, pela
 *   origem única do livro-razão, retry sem duplicar. Falta na baixa
 *   bloqueia, salvo override de owner/admin com motivo (baixa o
 *   reservado/disponível e a pendência fica registrada).
 * - Encomenda migrada com stock_status legado_baixado nunca baixa
 *   de novo.
 */
import type { Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  convertQtyDec, expandRecipeLeaves,
} from "@/lib/domain/recipe-cost";
import {
  batchesForItem, deriveStockStatus, groupOfKind,
  type RequirementQty, type StockGroup,
} from "@/lib/domain/sales-stock";
import { documentNumberLabel } from "@/lib/domain/sales";
import type { UnitCode } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";
import { audit, type Ctx } from "@/lib/repositories";
import { readSource }
  from "@/lib/repositories/permissions";
import {
  resolveOrderNotificationsTx, upsertNotificationTx,
} from "@/lib/repositories/notifications-core";
import { loadVersionNode } from "@/lib/repositories/recipes";
import { fmtQty } from "@/lib/repositories/stock";
import {
  deductStockTx, releaseStockReservationTx, stockAvailabilityTx,
  reserveStockTx, type Shortage,
} from "@/lib/repositories/stock-contract";

const dec = (v: unknown) => Dec.from(String(v ?? 0));
const qty6 = (v: Dec) => v.format(6);

export interface StockShortageDetail {
  stockItemId: string;
  itemName: string;
  baseUnitCode: string;
  requirementKind: string;
  required: string;
  reserved: string;
  consumed: string;
  pending: string;
  available: string;
  shortage: string;
}

export interface StockOutcome {
  stockStatus: string;
  shortages: StockShortageDetail[];
  warnings: string[];
  requirements: ReturnType<typeof shapeRequirement>[];
  operationIds: string[];
  changed: boolean;
}

export function shapeRequirement(r: any) {
  const num = (v: any) => Number(v ?? 0);
  return {
    id: r.id,
    salesOrderItemId: r.sales_order_item_id ?? null,
    stockItemId: r.stock_item_id,
    itemName: r.item_name_snapshot ?? "Item de estoque",
    baseUnitCode: r.base_unit_code ?? "un",
    requirementKind: r.requirement_kind,
    group: groupOfKind(r.requirement_kind),
    qtyRequired: num(r.qty_required),
    qtyReserved: num(r.qty_reserved),
    qtyConsumed: num(r.qty_consumed),
    qtyPending: num(r.qty_pending),
    qtyRequiredFormatted: fmtQty(String(r.qty_required)),
    qtyReservedFormatted: fmtQty(String(r.qty_reserved)),
    qtyConsumedFormatted: fmtQty(String(r.qty_consumed)),
    qtyPendingFormatted: fmtQty(String(r.qty_pending)),
    releaseStatus: r.release_status,
    reservationId: r.reservation_id ?? null,
    consumptionOperationId: r.consumption_operation_id ?? null,
    revision: r.revision,
  };
}

function reqQty(r: any): RequirementQty {
  return {
    qtyRequired: dec(r.qty_required),
    qtyReserved: dec(r.qty_reserved),
    qtyConsumed: dec(r.qty_consumed),
    qtyPending: dec(r.qty_pending),
    releaseStatus: r.release_status,
  };
}

export async function currentRequirementsTx(
  tx: Tx, ctx: Ctx, orderId: string,
) {
  return (await tx.query(
    `select * from public.sales_order_stock_requirements
     where company_id=$1 and sales_order_id=$2 and is_current
     order by requirement_kind, item_name_snapshot, created_at`,
    [ctx.companyId, orderId])).rows as any[];
}

function orderLabel(order: any): string {
  return documentNumberLabel("encomenda", order.order_year ?? null,
    order.order_number ?? null)
    ?? documentNumberLabel("orcamento", order.quote_year ?? null,
      order.quote_number ?? null)
    ?? "documento";
}

export function stockShortageBody(
  label: string, customerName: string,
  shortages: { itemName: string; pending: string;
    baseUnitCode: string }[],
): string {
  const detail = shortages.map((s) =>
    `${s.itemName}: faltam ${fmtQty(s.pending)} ${s.baseUnitCode}`)
    .join("; ");
  return `${customerName}: estoque insuficiente para ${label} — `
    + `${detail}. Complete a reserva quando o item chegar.`;
}

/** Itens sem controle geram alerta explícito, nunca necessidade inventada. */
export function stockWarningsForItems(items: any[]): string[] {
  return items
    .filter((i) => i.stock_consumption_mode === "sem_controle")
    .map((i) => `Item sem controle de estoque: ${i.name_snapshot}`
      + (i.variant_name_snapshot
        ? ` — ${i.variant_name_snapshot}` : "")
      + " (não reserva nem baixa).");
}

interface AggregatedRequirement {
  kind: string;
  stockItemId: string;
  /** Unidade da quantidade agregada (folha da ficha ou base). */
  unit: string | null;
  qty: Dec;
  itemIds: string[];
  recipeId: string | null;
  recipeVersionId: string | null;
  origins: any[];
}

/**
 * Congela a necessidade de estoque dos itens atuais (se ainda não
 * houver necessidade vigente). Insumos explodem a versão da ficha
 * congelada no item; revenda/produto acabado exigem a própria
 * variação. Folha sem item de estoque, item sem controle/inativo e
 * item personalizado viram alerta — nunca somem em silêncio.
 */
export async function ensureRequirementsTx(
  tx: Tx, ctx: Ctx, order: any,
): Promise<{ requirements: any[]; warnings: string[];
  created: boolean }> {
  const existing = await currentRequirementsTx(tx, ctx, order.id);
  if (existing.length > 0) {
    return { requirements: existing, warnings: [], created: false };
  }
  const items = (await tx.query(
    `select * from ${readSource(ctx, "sales_order_items")}
     where company_id=$1 and sales_order_id=$2 and deleted_at is null
     order by sort_order, created_at`,
    [ctx.companyId, order.id])).rows as any[];
  const warnings = stockWarningsForItems(items);
  const aggregated = new Map<string, AggregatedRequirement>();
  const add = (
    kind: string, stockItemId: string, qty: Dec, origin: any,
    itemId: string, recipeId: string | null,
    recipeVersionId: string | null, unit: string | null = null,
  ) => {
    if (!qty.isPositive()) return;
    const key = `${kind}:${stockItemId}:${unit ?? ""}`;
    const current = aggregated.get(key);
    if (current) {
      current.qty = current.qty.add(qty);
      if (!current.itemIds.includes(itemId)) {
        current.itemIds.push(itemId);
      }
      if (current.recipeVersionId !== recipeVersionId) {
        current.recipeId = null;
        current.recipeVersionId = null;
      }
      current.origins.push(origin);
    } else {
      aggregated.set(key, {
        kind, stockItemId, unit, qty, itemIds: [itemId],
        recipeId, recipeVersionId, origins: [origin],
      });
    }
  };

  for (const item of items) {
    const mode = item.stock_consumption_mode;
    if (mode === "insumos") {
      if (!item.recipe_version_id) {
        warnings.push(`Item com ficha sem versão publicada: `
          + `${item.name_snapshot} (não reserva insumos).`);
        continue;
      }
      let batches: Dec;
      try {
        batches = batchesForItem({
          quantity: String(item.quantity),
          recipeScaleFactor: item.recipe_scale_factor === null
            ? null : String(item.recipe_scale_factor),
          recipeYieldQty: item.recipe_yield_qty === null
            ? null : String(item.recipe_yield_qty),
          variantYieldQty: item.variant_yield_qty === null
            ? null : String(item.variant_yield_qty),
        });
      } catch {
        warnings.push(`Rendimento inválido para explodir a ficha de `
          + `${item.name_snapshot} (não reserva insumos).`);
        continue;
      }
      const node = await loadVersionNode(tx, ctx,
        item.recipe_version_id);
      let leaves;
      try {
        leaves = expandRecipeLeaves(node, batches);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new ApiError(400, "explosao_invalida",
          `Não foi possível explodir a ficha de `
          + `${item.name_snapshot}: ${msg}.`);
      }
      const ingredientIds = leaves.map((l) => l.ingredientId);
      const stockItems = ingredientIds.length === 0 ? []
        : (await tx.query(
          `select id, ingredient_id from public.stock_items
           where company_id=$1 and ingredient_id = any($2::uuid[])
             and deleted_at is null`,
          [ctx.companyId, ingredientIds])).rows as any[];
      const byIngredient = new Map(
        stockItems.map((s) => [s.ingredient_id, s.id]));
      for (const leaf of leaves) {
        const stockItemId = byIngredient.get(leaf.ingredientId);
        if (!stockItemId) {
          warnings.push(`Ingrediente-folha sem item de estoque: `
            + `${leaf.name ?? leaf.ingredientId} `
            + `(ficha de ${item.name_snapshot}).`);
          continue;
        }
        add("insumo", stockItemId, leaf.qty, {
          salesOrderItemId: item.id, itemName: item.name_snapshot,
          quantity: Number(item.quantity),
          batches: batches.toString(),
          leaf: { ingredientId: leaf.ingredientId,
            name: leaf.name ?? null, qty: leaf.qty.toString(),
            unit: leaf.unit },
        }, item.id, item.recipe_id ?? null, item.recipe_version_id,
          leaf.unit);
      }
    } else if (mode === "revenda" || mode === "produto_acabado") {
      if (!item.stock_item_id) {
        warnings.push(`Item de ${mode === "revenda"
          ? "revenda" : "produto acabado"} sem item de estoque: `
          + `${item.name_snapshot} (não reserva).`);
        continue;
      }
      // Adicional da loja vinculado a variação: a quantidade
      // comercial é a do item pai; o estoque baixa
      // quantidade × unidades por item (snapshot congelado).
      const perUnit = item.addon_snapshot?.stockQtyPerUnit;
      const stockQty = perUnit
        ? dec(item.quantity).mul(dec(perUnit))
        : dec(item.quantity);
      add(mode, item.stock_item_id, stockQty, {
        salesOrderItemId: item.id, itemName: item.name_snapshot,
        quantity: Number(item.quantity),
      }, item.id, null, null);
    }
  }

  if (aggregated.size === 0) {
    return { requirements: [], warnings, created: false };
  }

  // Nome/unidade/controle do item de estoque no snapshot; item sem
  // controle ou inativo não reserva (alerta), como no contrato.
  const stockItemIds = [...new Set(
    [...aggregated.values()].map((a) => a.stockItemId))];
  const stockRows = (await tx.query(
    `select s.id, s.base_unit_code, s.track_stock, s.is_active,
            i.name as ingredient_name, p.name as product_name,
            v.name as variant_name
     from public.stock_items s
     left join public.ingredients i
       on i.company_id=s.company_id and i.id=s.ingredient_id
     left join ${readSource(ctx, "product_variants")} v
       on v.company_id=s.company_id and v.id=s.product_variant_id
     left join public.products p
       on p.company_id=v.company_id and p.id=v.product_id
     where s.company_id=$1 and s.id = any($2::uuid[])
       and s.deleted_at is null`,
    [ctx.companyId, stockItemIds])).rows as any[];
  const stockById = new Map(stockRows.map((r) => [r.id, r]));
  const nameOf = (r: any) => r.ingredient_name
    ?? (r.variant_name && r.variant_name !== "Padrão"
      ? `${r.product_name} — ${r.variant_name}`
      : (r.product_name ?? "Item de estoque"));

  const revision = Number((await tx.query(
    `select coalesce(max(revision), 0) + 1 as revision
     from public.sales_order_stock_requirements
     where company_id=$1 and sales_order_id=$2`,
    [ctx.companyId, order.id])).rows[0]?.revision ?? 1);

  // Converte cada agregado p/ unidade base e funde kind+item
  // (folhas do mesmo insumo podem vir em unidades diferentes).
  const merged = new Map<string, AggregatedRequirement & {
    qtyRequired: Dec; itemName: string; baseUnitCode: string;
  }>();
  for (const agg of aggregated.values()) {
    const stock = stockById.get(agg.stockItemId);
    if (!stock) {
      warnings.push("Item de estoque da necessidade não encontrado "
        + "nesta empresa (não reserva).");
      continue;
    }
    if (!stock.track_stock || !stock.is_active) {
      warnings.push(`Item ${stock.is_active
        ? "sem controle de estoque" : "inativo"}: ${nameOf(stock)} `
        + "(não reserva nem baixa).");
      continue;
    }
    // Insumo pode nascer em unidade diferente da base (ficha em kg,
    // base em g): converte com a densidade do cadastro, como o
    // contrato. Revenda/acabado já é quantidade comercial = base.
    let qtyRequired = agg.qty;
    const originUnit = (agg.unit ?? undefined) as
      UnitCode | undefined;
    if (agg.kind === "insumo" && originUnit
      && originUnit !== stock.base_unit_code) {
      const density = (await tx.query(
        `select i.density_g_per_ml from public.stock_items s
         left join public.ingredients i
           on i.company_id=s.company_id and i.id=s.ingredient_id
         where s.company_id=$1 and s.id=$2`,
        [ctx.companyId, agg.stockItemId])).rows[0] as any;
      try {
        qtyRequired = convertQtyDec(agg.qty, originUnit,
          stock.base_unit_code as UnitCode,
          density?.density_g_per_ml === null
            || density?.density_g_per_ml === undefined
            ? null : String(density.density_g_per_ml));
      } catch {
        warnings.push(`Conversão inválida para ${nameOf(stock)}: `
          + `${originUnit} -> ${stock.base_unit_code} exige `
          + "densidade no cadastro (não reserva).");
        continue;
      }
    }
    const mergeKey = `${agg.kind}:${agg.stockItemId}`;
    const prior = merged.get(mergeKey);
    if (prior) {
      prior.qtyRequired = prior.qtyRequired.add(qtyRequired);
      prior.origins.push(...agg.origins);
      for (const id of agg.itemIds) {
        if (!prior.itemIds.includes(id)) prior.itemIds.push(id);
      }
      if (prior.recipeVersionId !== agg.recipeVersionId) {
        prior.recipeId = null;
        prior.recipeVersionId = null;
      }
      continue;
    }
    merged.set(mergeKey, { ...agg, qtyRequired,
      itemName: nameOf(stock), baseUnitCode: stock.base_unit_code });
  }
  const requirements: any[] = [];
  for (const agg of merged.values()) {
    const qtyRequired = agg.qtyRequired;
    const row = (await tx.query(
      `insert into public.sales_order_stock_requirements(
         company_id, sales_order_id, sales_order_item_id,
         stock_item_id, requirement_kind, qty_required, qty_reserved,
         qty_consumed, qty_pending, recipe_id, recipe_version_id,
         explosion_snapshot, item_name_snapshot, base_unit_code,
         release_status, revision, is_current)
       values ($1,$2,$3,$4,$5,$6,0,0,$6,$7,$8,$9::jsonb,$10,$11,
         'pendente',$12,true)
       returning *`,
      [ctx.companyId, order.id,
        agg.itemIds.length === 1 ? agg.itemIds[0] : null,
        agg.stockItemId, agg.kind, qty6(qtyRequired),
        agg.recipeId, agg.recipeVersionId,
        JSON.stringify({ origins: agg.origins }),
        agg.itemName, agg.baseUnitCode, revision],
    )).rows[0] as any;
    requirements.push(row);
  }
  return { requirements, warnings, created: requirements.length > 0 };
}

async function insertStockEventTx(
  tx: Tx, ctx: Ctx, order: any, eventType: string,
  summary: any, opts: { reason?: string | null;
    idempotencyKey?: string | null } = {},
) {
  await tx.query(
    `insert into public.sales_order_events(
       company_id, sales_order_id, event_type, from_status, to_status,
       actor_user_id, reason, summary, idempotency_key)
     values ($1,$2,$3,$4,$4,$5,$6,$7::jsonb,$8)`,
    [ctx.companyId, order.id, eventType, order.status, ctx.userId,
      opts.reason ?? null, JSON.stringify(summary ?? {}),
      opts.idempotencyKey ?? null]);
}

async function applyStockStatusTx(
  tx: Tx, ctx: Ctx, order: any, requirements: any[],
): Promise<string> {
  const next = deriveStockStatus(
    requirements.map(reqQty), order.status, order.stock_status);
  if (next !== order.stock_status) {
    const row = (await tx.query(
      `update public.sales_orders
       set stock_status=$3, version=version+1, updated_by=$4
       where company_id=$1 and id=$2 returning version`,
      [ctx.companyId, order.id, next, ctx.userId])).rows[0] as any;
    order.stock_status = next;
    if (row) order.version = row.version;
  }
  return next;
}

async function syncStockNotificationTx(
  tx: Tx, ctx: Ctx, order: any, shortages: StockShortageDetail[],
) {
  const active = ["aguardando_sinal", "confirmado", "em_producao",
    "pronto"].includes(order.status);
  if (active && shortages.length > 0) {
    const label = orderLabel(order);
    await upsertNotificationTx(tx, ctx, {
      type: "estoque_insuficiente",
      dedupKey: `estoque_insuficiente:${order.id}`,
      title: `Estoque insuficiente · ${label}`,
      body: stockShortageBody(label,
        order.customer_snapshot?.name
          ?? order.live_customer_name ?? "Cliente", shortages),
      salesOrderId: order.id, customerId: order.customer_id,
      dueAt: order.scheduled_start_at
        ? new Date(order.scheduled_start_at).toISOString() : null,
    });
  } else {
    await resolveOrderNotificationsTx(tx, ctx, order.id,
      ["estoque_insuficiente"]);
  }
}

function shortagesFromRequirements(
  requirements: any[],
  availability: Map<string, Shortage>,
): StockShortageDetail[] {
  return requirements
    .filter((r) => dec(r.qty_pending).isPositive())
    .map((r) => {
      const found = availability.get(r.stock_item_id);
      return {
        stockItemId: r.stock_item_id,
        itemName: r.item_name_snapshot ?? "Item de estoque",
        baseUnitCode: r.base_unit_code ?? "un",
        requirementKind: r.requirement_kind,
        required: dec(r.qty_required).toString(),
        reserved: dec(r.qty_reserved).toString(),
        consumed: dec(r.qty_consumed).toString(),
        pending: dec(r.qty_pending).toString(),
        available: found?.available ?? "0",
        shortage: dec(r.qty_pending).toString(),
      };
    });
}

async function activeReservationTx(
  tx: Tx, ctx: Ctx, orderId: string, group: StockGroup,
) {
  return (await tx.query(
    `select * from public.stock_reservations
     where company_id=$1 and source_type='encomenda' and source_id=$2
       and source_kind=$3 and status='ativa'
     order by created_at desc limit 1`,
    [ctx.companyId, orderId, group])).rows[0] as any;
}

/**
 * Adoção da espera da loja (Fase 9, etapa 2): a reserva criada no
 * checkout (source_type='loja', com prazo do sinal) vira a reserva
 * da encomenda (encomenda/produtos, sem prazo) e credita a
 * necessidade vigente — confirmar NÃO reserva de novo nem vende a
 * mesma unidade duas vezes. Espera vencida não é adotada (expira
 * pelo contrato e a falta aparece detalhada).
 */
async function adoptStorefrontHoldTx(
  tx: Tx, ctx: Ctx, order: any, requirements: any[],
): Promise<{ requirements: any[]; adopted: boolean }> {
  const result = (await tx.query(
    `select app.adopt_storefront_stock_hold($1, $2) as result`,
    [ctx.companyId, order.id])).rows[0]?.result as any;
  if (!result?.adopted)
    return { requirements, adopted: false };
  const heldByItem = new Map<string, Dec>();
  const locationByItem = new Map<string, string>();
  for (const r of result.held ?? []) {
    heldByItem.set(r.stockItemId,
      (heldByItem.get(r.stockItemId) ?? Dec.zero())
        .add(dec(r.held)));
    if (!locationByItem.has(r.stockItemId))
      locationByItem.set(r.stockItemId, r.locationId);
  }
  for (const r of requirements) {
    if (groupOfKind(r.requirement_kind) !== "produtos") continue;
    const held = heldByItem.get(r.stock_item_id);
    if (!held || !held.isPositive()) continue;
    const cap = dec(r.qty_required).sub(dec(r.qty_consumed));
    const credit = held.cmp(cap) <= 0 ? held : cap;
    const reserved = dec(r.qty_reserved).cmp(credit) >= 0
      ? dec(r.qty_reserved) : credit;
    const pending = cap.sub(reserved);
    await tx.query(
      `update public.sales_order_stock_requirements
       set qty_reserved=$3, qty_pending=$4, reservation_id=$5,
           release_status=$6,
           stock_location_id=coalesce(stock_location_id, $7)
       where company_id=$1 and id=$2`,
      [ctx.companyId, r.id, qty6(reserved), qty6(pending),
        result.reservationId,
        pending.isPositive()
          ? (reserved.isPositive() ? "parcial" : "pendente")
          : "reservado",
        locationByItem.get(r.stock_item_id) ?? null]);
  }
  return { requirements: await currentRequirementsTx(tx, ctx, order.id),
    adopted: true };
}

/**
 * Reserva (ou completa) a necessidade vigente. Sem allowPartial,
 * falta em qualquer item do grupo mantém a reserva atual daquele
 * grupo e devolve a falta detalhada — nunca parcial silenciosa.
 * Com allowPartial autorizado, reserva o disponível explicitamente.
 */
export async function reserveOrderStockTx(
  tx: Tx, ctx: Ctx, order: any,
  opts: {
    allowPartial?: boolean;
    reason?: string | null;
    idempotencyKey?: string | null;
    /** Completar sem mudança não grava evento de novo. */
    eventOnlyIfChanged?: boolean;
    eventTypeOverride?: string;
    /** Limita a reserva a um grupo (baixa do pronto/entrega). */
    groups?: StockGroup[];
  } = {},
): Promise<StockOutcome> {
  if (order.stock_status === "legado_baixado") {
    return { stockStatus: order.stock_status, shortages: [],
      warnings: [], requirements: [], operationIds: [],
      changed: false };
  }
  const ensured = await ensureRequirementsTx(tx, ctx, order);
  const warnings = ensured.warnings;
  let requirements = ensured.requirements;
  const adoption = await adoptStorefrontHoldTx(
    tx, ctx, order, requirements);
  requirements = adoption.requirements;
  const availability = new Map<string, Shortage>();
  let changed = ensured.created || adoption.adopted;

  for (const group of opts.groups
    ?? (["insumos", "produtos"] as StockGroup[])) {
    const groupReqs = requirements.filter(
      (r) => groupOfKind(r.requirement_kind) === group);
    const remaining = groupReqs.filter(
      (r) => dec(r.qty_pending).isPositive());
    if (remaining.length === 0) continue;
    const check = await stockAvailabilityTx(tx, ctx,
      remaining.map((r) => ({
        stockItemId: r.stock_item_id, qty: String(r.qty_pending),
        locationId: r.stock_location_id ?? null,
      })));
    for (const s of check.shortages) {
      availability.set(s.stockItemId, s);
    }
    const availableByItem = new Map(check.available.map(
      (a) => [a.stockItemId, dec(a.available)]));
    const targets = new Map<string, Dec>();
    for (const r of groupReqs) {
      const reserved = dec(r.qty_reserved);
      const pending = dec(r.qty_pending);
      const available = availableByItem.get(r.stock_item_id)
        ?? Dec.zero();
      let target = reserved;
      if (pending.isPositive()) {
        if (available.cmp(pending) >= 0) {
          target = reserved.add(pending);
        } else if (opts.allowPartial) {
          target = reserved.add(available);
        }
      }
      targets.set(r.id, target);
    }
    const groupChanged = groupReqs.some(
      (r) => !targets.get(r.id)!.equals(dec(r.qty_reserved)));
    if (!groupChanged) continue;
    changed = true;

    const existing = await activeReservationTx(tx, ctx, order.id,
      group);
    if (existing) {
      await releaseStockReservationTx(tx, ctx, existing.id);
    }
    const targetItems = groupReqs
      .map((r) => ({ r, target: targets.get(r.id)! }))
      .filter(({ target }) => target.isPositive());
    let reservationId: string | null = null;
    if (targetItems.length > 0) {
      const attempt = Number((await tx.query(
        `select count(*) as total from public.stock_reservations
         where company_id=$1 and source_type='encomenda'
           and source_id=$2 and source_kind=$3`,
        [ctx.companyId, order.id, group])).rows[0]?.total ?? 0) + 1;
      const reservation = await reserveStockTx(tx, ctx, {
        sourceType: "encomenda", sourceId: order.id,
        sourceKind: group,
        idempotencyKey:
          `enc-reserva:${order.id}:${group}:${attempt}`,
        items: targetItems.map(({ r, target }) => ({
          stockItemId: r.stock_item_id, qty: target.toString(),
          locationId: r.stock_location_id ?? null,
        })),
      });
      reservationId = reservation.id;
    }
    for (const r of groupReqs) {
      const target = targets.get(r.id)!;
      const pending = dec(r.qty_required)
        .sub(dec(r.qty_consumed)).sub(target);
      const releaseStatus = pending.isPositive()
        ? (target.isPositive() || dec(r.qty_consumed).isPositive()
          ? "parcial" : "pendente")
        : "reservado";
      await tx.query(
        `update public.sales_order_stock_requirements
         set qty_reserved=$3, qty_pending=$4, reservation_id=$5,
             release_status=$6
         where company_id=$1 and id=$2`,
        [ctx.companyId, r.id, qty6(target), qty6(pending),
          target.isPositive() ? reservationId : r.reservation_id,
          releaseStatus]);
    }
    requirements = await currentRequirementsTx(tx, ctx, order.id);
  }

  const shortages = shortagesFromRequirements(requirements,
    availability);
  const stockStatus = await applyStockStatusTx(tx, ctx, order,
    requirements);
  await syncStockNotificationTx(tx, ctx, order, shortages);
  if (requirements.length > 0
    && (!opts.eventOnlyIfChanged || changed)) {
    const eventType = opts.eventTypeOverride
      ?? (shortages.length > 0
        ? (stockStatus === "parcial"
          ? "estoque_parcial" : "estoque_pendente")
        : "estoque_reservado");
    const summary = {
      stockStatus, allowPartial: !!opts.allowPartial,
      shortages, warnings,
      requirements: requirements.map(shapeRequirement),
    };
    await insertStockEventTx(tx, ctx, order, eventType, summary, {
      reason: opts.reason ?? null,
      idempotencyKey: opts.idempotencyKey ?? null,
    });
    await audit(tx, ctx, "sales_stock_reserve", "sales_orders",
      order.id, { stockStatus, shortages: shortages.length,
        allowPartial: !!opts.allowPartial });
  }
  return {
    stockStatus, shortages, warnings,
    requirements: requirements.map(shapeRequirement),
    operationIds: [], changed,
  };
}

/** Libera reservas ativas (cancelamento); consumido não volta. */
export async function releaseOrderStockTx(
  tx: Tx, ctx: Ctx, order: any,
  opts: { reason?: string | null } = {},
): Promise<StockOutcome> {
  if (order.stock_status === "legado_baixado") {
    return { stockStatus: order.stock_status, shortages: [],
      warnings: [], requirements: [], operationIds: [],
      changed: false };
  }
  let requirements = await currentRequirementsTx(tx, ctx, order.id);
  let released = 0;
  for (const group of ["insumos", "produtos"] as StockGroup[]) {
    const existing = await activeReservationTx(tx, ctx, order.id,
      group);
    if (existing) {
      await releaseStockReservationTx(tx, ctx, existing.id);
      released++;
    }
  }
  // Espera da loja ainda não adotada também libera no cancelamento.
  const holds = (await tx.query(
    `select id from public.stock_reservations
     where company_id=$1 and source_type='loja' and source_id=$2
       and status='ativa'`,
    [ctx.companyId, order.id])).rows as any[];
  for (const hold of holds) {
    await releaseStockReservationTx(tx, ctx, hold.id);
    released++;
  }
  if (requirements.length > 0) {
    await tx.query(
      `update public.sales_order_stock_requirements
       set qty_pending = qty_required - qty_consumed,
           qty_reserved = 0,
           release_status = case
             when qty_consumed >= qty_required then 'consumido'
             else 'liberado' end
       where company_id=$1 and sales_order_id=$2 and is_current`,
      [ctx.companyId, order.id]);
    requirements = await currentRequirementsTx(tx, ctx, order.id);
  }
  const stockStatus = await applyStockStatusTx(tx, ctx, order,
    requirements);
  await resolveOrderNotificationsTx(tx, ctx, order.id,
    ["estoque_insuficiente"]);
  if (released > 0 || requirements.length > 0) {
    const summary = {
      stockStatus, releasedReservations: released,
      requirements: requirements.map(shapeRequirement),
    };
    await insertStockEventTx(tx, ctx, order, "estoque_liberado",
      summary, { reason: opts.reason ?? null });
    await audit(tx, ctx, "sales_stock_release", "sales_orders",
      order.id, { stockStatus, releasedReservations: released });
  }
  return {
    stockStatus, shortages: [], warnings: [],
    requirements: requirements.map(shapeRequirement),
    operationIds: [], changed: released > 0,
  };
}

/**
 * Baixa única do grupo: insumos ao ficar pronto, produtos na
 * entrega. Tenta completar a reserva antes; falta bloqueia salvo
 * override de owner/admin com motivo (baixa o reservado e registra
 * a pendência). Retry/repetição não baixa de novo (origem única).
 */
export async function consumeOrderStockTx(
  tx: Tx, ctx: Ctx, order: any, group: StockGroup,
  opts: { overrideReason?: string | null; role: string },
): Promise<StockOutcome> {
  if (order.stock_status === "legado_baixado") {
    return { stockStatus: order.stock_status, shortages: [],
      warnings: ["Baixa já registrada no sistema anterior "
        + "(migração): nada foi baixado de novo."],
      requirements: [], operationIds: [], changed: false };
  }
  // Completa a reserva do grupo com o que chegou (sem parcial
  // silencioso: a falta continua detalhada abaixo).
  const reservedOutcome = await reserveOrderStockTx(tx, ctx, order, {
    eventOnlyIfChanged: true, groups: [group],
  });
  let requirements = await currentRequirementsTx(tx, ctx, order.id);
  const groupReqs = requirements.filter(
    (r) => groupOfKind(r.requirement_kind) === group);
  if (groupReqs.length === 0) {
    return { ...reservedOutcome, requirements:
      requirements.map(shapeRequirement) };
  }
  const pendingReqs = groupReqs.filter(
    (r) => dec(r.qty_pending).isPositive());
  const shortages = shortagesFromRequirements(pendingReqs,
    new Map());
  const override = opts.overrideReason?.trim() || null;
  if (shortages.length > 0 && !override) {
    const detail = shortages.map((s) =>
      `${s.itemName}: faltam ${fmtQty(s.pending)} `
      + `${s.baseUnitCode}`).join("; ");
    throw new ApiError(409, "estoque_insuficiente",
      `Estoque insuficiente para baixar ${group === "insumos"
        ? "os insumos" : "revenda/produto acabado"}: ${detail}. `
      + "Complete a reserva quando o item chegar ou baixe com "
      + "override de owner/admin e motivo.",
      { shortages });
  }
  if (shortages.length > 0 && override) {
    if (!["owner", "admin"].includes(opts.role)) {
      throw new ApiError(403, "requer_administrador",
        "Baixar com falta de estoque exige owner/admin.");
    }
    // Parcial explícito autorizado: reserva o disponível antes de
    // baixar, para a baixa sair dos lotes FEFO certos.
    await reserveOrderStockTx(tx, ctx, order, {
      allowPartial: true, reason: override,
      eventOnlyIfChanged: true, groups: [group],
    });
    requirements = await currentRequirementsTx(tx, ctx, order.id);
  }

  const freshGroupReqs = requirements.filter(
    (r) => groupOfKind(r.requirement_kind) === group);
  const toConsume = freshGroupReqs.filter(
    (r) => dec(r.qty_reserved).isPositive());
  const operationIds: string[] = [];
  let changed = false;
  if (toConsume.length > 0) {
    const reservation = await activeReservationTx(tx, ctx, order.id,
      group);
    const revision = Math.max(
      ...freshGroupReqs.map((r) => Number(r.revision)));
    const result = await deductStockTx(tx, ctx, {
      operationKind: group === "insumos"
        ? "consumo_producao" : "venda_revenda",
      sourceType: "encomenda", sourceId: order.id,
      sourceKind: group === "insumos"
        ? "baixa_insumos" : "baixa_produtos",
      idempotencyKey: `enc-baixa:${order.id}:${group}:${revision}`,
      reasonCode: group === "insumos"
        ? "encomenda_pronta" : "encomenda_entregue",
      reasonNotes: override
        ? `Baixa com falta autorizada: ${override}`
        : `Baixa de ${group} da encomenda ${orderLabel(order)}.`,
      ...(reservation
        ? { reservationId: reservation.id }
        : { items: toConsume.map((r) => ({
            stockItemId: r.stock_item_id,
            qty: String(r.qty_reserved),
          })) }),
    });
    operationIds.push(result.operation.id);
    changed = true;
    for (const r of freshGroupReqs) {
      const consumed = dec(r.qty_consumed).add(dec(r.qty_reserved));
      const pending = dec(r.qty_required).sub(consumed);
      await tx.query(
        `update public.sales_order_stock_requirements
         set qty_consumed=$3, qty_reserved=0, qty_pending=$4,
             consumption_operation_id=$5,
             release_status=$6
         where company_id=$1 and id=$2`,
        [ctx.companyId, r.id, qty6(consumed), qty6(pending),
          dec(r.qty_reserved).isPositive()
            ? result.operation.id : r.consumption_operation_id,
          pending.isPositive()
            ? (consumed.isPositive() ? "parcial" : "pendente")
            : "consumido"]);
    }
    requirements = await currentRequirementsTx(tx, ctx, order.id);
  }
  const finalShortages = shortagesFromRequirements(
    requirements.filter(
      (r) => groupOfKind(r.requirement_kind) === group
        && dec(r.qty_pending).isPositive()),
    new Map());
  const stockStatus = await applyStockStatusTx(tx, ctx, order,
    requirements);
  await syncStockNotificationTx(tx, ctx, order,
    shortagesFromRequirements(requirements, new Map()));
  if (changed || finalShortages.length > 0) {
    const summary = {
      stockStatus, group, operationIds,
      shortages: finalShortages,
      overrideReason: override,
      requirements: requirements.map(shapeRequirement),
    };
    await insertStockEventTx(tx, ctx, order, "estoque_baixado",
      summary, { reason: override });
    await audit(tx, ctx, "sales_stock_deduct", "sales_orders",
      order.id, { stockStatus, group, operationIds,
        shortages: finalShortages.length });
  }
  return {
    stockStatus, shortages: finalShortages,
    warnings: reservedOutcome.warnings,
    requirements: requirements.map(shapeRequirement),
    operationIds, changed,
  };
}

/**
 * Alteração de encomenda confirmada: libera a reserva, aposenta a
 * necessidade vigente (histórico preservado) e recalcula a partir
 * dos itens novos. Insumo já baixado não é desfeito por edição.
 */
export async function supersedeRequirementsTx(
  tx: Tx, ctx: Ctx, order: any,
): Promise<boolean> {
  const requirements = await currentRequirementsTx(tx, ctx, order.id);
  if (requirements.length === 0) return false;
  if (requirements.some((r) => dec(r.qty_consumed).isPositive())) {
    throw new ApiError(409, "estoque_ja_baixado",
      "Parte do estoque desta encomenda já foi baixada; itens não "
      + "podem ser alterados sem tratar a baixa (estorno de estoque "
      + "é owner/admin com motivo, fora da edição comum).");
  }
  for (const group of ["insumos", "produtos"] as StockGroup[]) {
    const existing = await activeReservationTx(tx, ctx, order.id,
      group);
    if (existing) {
      await releaseStockReservationTx(tx, ctx, existing.id);
    }
  }
  await tx.query(
    `update public.sales_order_stock_requirements
     set is_current=false,
         qty_pending = qty_required - qty_consumed,
         qty_reserved = 0, release_status='liberado'
     where company_id=$1 and sales_order_id=$2 and is_current`,
    [ctx.companyId, order.id]);
  return true;
}

/**
 * Prévia da falta para a confirmação manual decidir com ciência:
 * congela a necessidade e mede a disponibilidade FEFO sem reservar.
 * Se a confirmação for recusada, a transação inteira desfaz.
 */
export async function previewOrderStockShortagesTx(
  tx: Tx, ctx: Ctx, order: any,
): Promise<{ shortages: StockShortageDetail[]; warnings: string[] }> {
  if (order.stock_status === "legado_baixado") {
    return { shortages: [], warnings: [] };
  }
  const ensured = await ensureRequirementsTx(tx, ctx, order);
  // Espera da loja adotada não é falta: é o próprio pedido segurando.
  const adoption = await adoptStorefrontHoldTx(
    tx, ctx, order, ensured.requirements);
  const pending = adoption.requirements.filter(
    (r) => dec(r.qty_pending).isPositive());
  if (pending.length === 0) {
    return { shortages: [], warnings: ensured.warnings };
  }
  const check = await stockAvailabilityTx(tx, ctx,
    pending.map((r) => ({
      stockItemId: r.stock_item_id, qty: String(r.qty_pending),
      locationId: r.stock_location_id ?? null,
    })));
  const availability = new Map(check.shortages.map(
    (s) => [s.stockItemId, s]));
  return {
    shortages: shortagesFromRequirements(
      pending.filter((r) => availability.has(r.stock_item_id)),
      availability),
    warnings: ensured.warnings,
  };
}
