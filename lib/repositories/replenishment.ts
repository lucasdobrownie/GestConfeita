/**
 * Reposição (Fase 4 etapa 3, plano §2.8, §3.7) — leitura/cálculo +
 * rascunhos de compra, sem tabela nova e sem envio automático.
 *
 * sugerido = max(0, alvo + consumo_previsto − disponível − já_pedido)
 * Consumo previsto vem da simulação informada (fichas explodidas em
 * folhas, variações planejadas ou item direto) — nada é presumido.
 * Arredonda para a embalagem/mínimo do fornecedor preferido, agrupa
 * por fornecedor, estima o valor e gera rascunhos separados por
 * fornecedor (nunca enviados automaticamente). Lote vencido/bloqueado
 * fora do disponível; alerta de vencimento acompanha a sugestão.
 */
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import { convertQtyDec } from "@/lib/domain/recipe-cost";
import {
  replenishmentNeed, roundToPackage,
} from "@/lib/domain/replenishment";
import { dateOf, daysUntilExpiry } from "@/lib/domain/stock";
import type { UnitCode } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";
import { requireWrite, roleOf, type Ctx } from "@/lib/repositories";
import { capsOf } from "@/lib/repositories/permissions";
import { scrubShape } from "@/lib/domain/permissions";
import { savePurchaseOrder } from "@/lib/repositories/purchases";
import { explodeRecipeTx } from "@/lib/repositories/stock-contract";
import {
  fmtBrl, fmtQty, listStockItems,
} from "@/lib/repositories/stock";

const dec = (v: unknown) => Dec.from(String(v ?? 0));
const num = (v: unknown) =>
  v === null || v === undefined ? null : Number(v);
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

export interface SimulationEntry {
  recipeVersionId?: string | null;
  variantId?: string | null;
  stockItemId?: string | null;
  qty: number;
}

/**
 * Consumo previsto por item de estoque (unidade base) a partir da
 * simulação informada. Variação com ficha: unidades planejadas viram
 * escala da ficha principal publicada; variação de revenda consome o
 * próprio item; ficha: lotes × explosão em folhas.
 */
async function plannedConsumptionTx(
  tx: Tx, ctx: Ctx, simulation: SimulationEntry[],
): Promise<Map<string, Dec>> {
  const planned = new Map<string, Dec>();
  const add = (itemId: string, qty: Dec) => {
    if (qty.isPositive()) {
      planned.set(itemId, (planned.get(itemId) ?? Dec.zero()).add(qty));
    }
  };
  for (const entry of simulation) {
    const qty = Dec.from(entry.qty);
    if (!qty.isPositive()) throw new ApiError(400, "dados_invalidos",
      "Quantidade da simulação precisa ser positiva.");
    if (entry.recipeVersionId) {
      const exploded = await explodeRecipeTx(tx, ctx, {
        recipeVersionId: entry.recipeVersionId, batches: qty.toString(),
      });
      for (const item of exploded.items) {
        add(item.stockItemId, dec(item.qty));
      }
    } else if (entry.stockItemId) {
      const item = (await tx.query(
        `select id from public.stock_items
         where company_id = $1 and id = $2 and deleted_at is null`,
        [ctx.companyId, entry.stockItemId])).rows[0] as any;
      if (!item) throw new ApiError(404, "item_nao_encontrado",
        "Item da simulação não encontrado nesta empresa.");
      add(entry.stockItemId, qty);
    } else if (entry.variantId) {
      const variant = (await tx.query(
        `select v.id, v.yield_qty, p.product_type,
                s.id as stock_item_id
         from public.product_variants_operational v
         join public.products p
           on p.company_id = v.company_id and p.id = v.product_id
         left join public.stock_items s
           on s.company_id = v.company_id
          and s.product_variant_id = v.id and s.deleted_at is null
         where v.company_id = $1 and v.id = $2 and v.deleted_at is null`,
        [ctx.companyId, entry.variantId])).rows[0] as any;
      if (!variant) throw new ApiError(404, "variacao_nao_encontrada",
        "Variação da simulação não encontrada nesta empresa.");
      if (variant.product_type === "revenda") {
        if (!variant.stock_item_id) throw new ApiError(409,
          "item_sem_controle_estoque",
          "Variação de revenda sem item de estoque.");
        add(variant.stock_item_id, qty);
        continue;
      }
      const link = (await tx.query(
        `select l.scale_factor, l.recipe_version_id, l.recipe_id
         from public.product_variant_recipes l
         where l.company_id = $1 and l.product_variant_id = $2
           and l.is_primary and l.deleted_at is null
         order by l.created_at limit 1`,
        [ctx.companyId, entry.variantId])).rows[0] as any;
      if (!link) throw new ApiError(409, "sem_ficha",
        "Variação sem ficha principal: consumo previsto não pode ser explodido.");
      let versionId = link.recipe_version_id as string | null;
      if (!versionId) {
        const published = (await tx.query(
          `select id from public.recipe_versions_operational
           where company_id = $1 and recipe_id = $2
             and status = 'publicada'
           order by version_number desc limit 1`,
          [ctx.companyId, link.recipe_id])).rows[0] as any;
        versionId = published?.id ?? null;
      }
      if (!versionId) throw new ApiError(409, "sem_ficha_publicada",
        "Variação sem ficha publicada resolvida para simular consumo.");
      const version = (await tx.query(
        `select yield_qty from public.recipe_versions_operational
         where company_id = $1 and id = $2`,
        [ctx.companyId, versionId])).rows[0] as any;
      const scaleFactor = dec(link.scale_factor ?? 1);
      const variantYield = variant.yield_qty === null
        ? dec(version.yield_qty).mul(scaleFactor)
        : dec(variant.yield_qty);
      if (!variantYield.isPositive()) throw new ApiError(409,
        "rendimento_invalido", "Rendimento da variação inválido.");
      const batches = qty.div(variantYield).mul(scaleFactor);
      const exploded = await explodeRecipeTx(tx, ctx, {
        recipeVersionId: versionId, batches: batches.toString(),
      });
      for (const item of exploded.items) {
        add(item.stockItemId, dec(item.qty));
      }
    }
  }
  return planned;
}

/** Já pedido e não recebido (enviado/confirmado/parcial), base. */
async function onOrderTx(
  tx: Tx, ctx: Ctx,
): Promise<Map<string, Dec>> {
  const rows = (await tx.query(
    `select oi.stock_item_id, oi.ordered_qty, oi.received_qty,
            oi.cancelled_qty, oi.purchase_unit_code,
            s.base_unit_code, i.density_g_per_ml
     from public.purchase_order_items_operational oi
     join public.purchase_orders_operational o
       on o.company_id = oi.company_id and o.id = oi.purchase_order_id
     join public.stock_items s
       on s.company_id = oi.company_id and s.id = oi.stock_item_id
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     where oi.company_id = $1
       and o.status in ('enviado','confirmado','parcialmente_recebido')`,
    [ctx.companyId])).rows as any[];
  const map = new Map<string, Dec>();
  for (const row of rows) {
    const remaining = dec(row.ordered_qty)
      .sub(row.received_qty).sub(row.cancelled_qty);
    if (!remaining.isPositive()) continue;
    let baseQty: Dec;
    try {
      baseQty = convertQtyDec(remaining,
        row.purchase_unit_code as UnitCode,
        row.base_unit_code as UnitCode,
        row.density_g_per_ml === null
          ? null : String(row.density_g_per_ml));
    } catch {
      continue; // conversão já foi validada na criação do pedido
    }
    map.set(row.stock_item_id,
      (map.get(row.stock_item_id) ?? Dec.zero()).add(baseQty));
  }
  return map;
}

async function getReplenishmentRaw(
  db: Database, ctx: Ctx,
  input: { simulation?: SimulationEntry[]; onlySuggested?: boolean } = {},
) {
  const simulation = input.simulation ?? [];
  const onlySuggested = input.onlySuggested ?? true;
  const { planned, onOrder, preferred, expiryLots, role, caps } =
    await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const caps = capsOf(tx);
      const planned = await plannedConsumptionTx(tx, ctx, simulation);
      const onOrder = await onOrderTx(tx, ctx);
      const preferredRows = (await tx.query(
        `select si.*, sup.name as supplier_name,
                sup.is_active as supplier_active
         from public.supplier_items si
         join public.suppliers_operational sup
           on sup.company_id = si.company_id and sup.id = si.supplier_id
          and sup.deleted_at is null
         where si.company_id = $1 and si.is_preferred
           and si.deleted_at is null`,
        [ctx.companyId])).rows as any[];
      const preferred = new Map(
        preferredRows.map((r) => [r.stock_item_id, r]));
      const expiryRows = (await tx.query(
        `select l.stock_item_id, l.lot_code, l.expires_at,
                coalesce(b.qty_on_hand, 0) as qty
         from public.stock_lots_operational l
         left join public.stock_lot_balances_operational b
           on b.company_id = l.company_id and b.lot_id = l.id
         where l.company_id = $1 and l.expires_at is not null
           and coalesce(b.qty_on_hand, 0) > 0
         order by l.expires_at`,
        [ctx.companyId])).rows as any[];
      const expiryLots = new Map<string, any[]>();
      for (const row of expiryRows) {
        const list = expiryLots.get(row.stock_item_id) ?? [];
        list.push(row);
        expiryLots.set(row.stock_item_id, list);
      }
      return { planned, onOrder, preferred, expiryLots, role, caps };
    });

  const stock = await listStockItems(db, ctx, {
    q: "", page: 1, pageSize: 100, trackStock: true,
  });
  // listStockItems pagina; para reposição precisamos de todos os itens.
  let allItems = stock.items;
  for (let page = 2; page <= stock.pages; page++) {
    const next = await listStockItems(db, ctx, {
      q: "", page, pageSize: 100, trackStock: true,
    });
    allItems = allItems.concat(next.items);
  }

  const today = dateOf(new Date());
  const suggestions = [];
  for (const item of allItems) {
    if (!item.isActive) continue;
    const plannedQty = planned.get(item.id) ?? Dec.zero();
    const onOrderQty = onOrder.get(item.id) ?? Dec.zero();
    const need = replenishmentNeed({
      minQty: item.minQty,
      targetQty: item.targetQty,
      availableQty: String(item.qtyAvailable),
      onOrderQty,
      plannedConsumptionQty: plannedQty,
    });
    if (onlySuggested && !need.include) continue;

    const pref = preferred.get(item.id);
    let packages: Dec | null = null;
    let purchaseQty: Dec | null = null;
    let purchaseUnitCode: string | null = null;
    let estimatedValue: Dec | null = null;
    let supplierItemId: string | null = null;
    let unitPrice: Dec | null = null;
    if (pref && pref.supplier_active) {
      supplierItemId = pref.id;
      purchaseUnitCode = pref.purchase_unit_code;
      const neededPurchase = (() => {
        try {
          return convertQtyDec(need.neededQty,
            item.baseUnitCode as UnitCode,
            pref.purchase_unit_code as UnitCode,
            item.densityGPerMl === null
              ? null : String(item.densityGPerMl));
        } catch {
          return null;
        }
      })();
      if (neededPurchase !== null) {
        const rounded = roundToPackage({
          neededPurchaseQty: neededPurchase,
          packageQty: String(pref.purchase_qty),
          packagePrice: String(pref.purchase_price),
          minPurchaseQty: pref.min_purchase_qty === null
            ? null : String(pref.min_purchase_qty),
          forceAtLeastOne: need.belowMinimum,
        });
        packages = rounded.packages;
        purchaseQty = rounded.purchaseQty;
        estimatedValue = rounded.estimatedValue;
        unitPrice = dec(pref.purchase_qty).isPositive()
          ? dec(pref.purchase_price).div(pref.purchase_qty) : null;
      }
    }
    if (estimatedValue === null && need.neededQty.isPositive()) {
      const reference = item.replacementUnitCost
        ?? item.averageUnitCost;
      estimatedValue = need.neededQty.mul(String(reference ?? 0));
    }

    const expiryAlerts = (expiryLots.get(item.id) ?? [])
      .map((lot) => {
        const expiresAt = dateOnlyStr(lot.expires_at) as string;
        return {
          lotCode: lot.lot_code,
          expiresAt,
          qty: Number(lot.qty),
          daysToExpiry: daysUntilExpiry(expiresAt, today),
        };
      })
      .filter((a) => a.daysToExpiry <= item.expiryAlertDays);

    suggestions.push({
      stockItemId: item.id,
      itemName: item.name,
      itemKind: item.itemKind,
      baseUnitCode: item.baseUnitCode,
      qtyOnHand: item.qtyOnHand,
      qtyReserved: item.qtyReserved,
      qtyAvailable: item.qtyAvailable,
      expiredQty: item.expiredQty,
      quarantineQty: item.quarantineQty,
      blockedQty: item.blockedQty,
      minQty: item.minQty,
      targetQty: item.targetQty,
      plannedConsumptionQty: plannedQty.toNumber(),
      onOrderQty: onOrderQty.toNumber(),
      neededQty: need.neededQty.toNumber(),
      belowMinimum: need.belowMinimum,
      include: need.include,
      supplierId: pref?.supplier_active ? pref.supplier_id : null,
      supplierName: pref?.supplier_active ? pref.supplier_name : null,
      supplierItemId,
      supplierSku: pref?.supplier_sku ?? null,
      packageQty: pref ? num(pref.purchase_qty) : null,
      packageUnitCode: purchaseUnitCode,
      packagePrice: pref ? num(pref.purchase_price) : null,
      minPurchaseQty: pref ? num(pref.min_purchase_qty) : null,
      packages: packages?.toNumber() ?? null,
      purchaseQty: purchaseQty?.toNumber() ?? null,
      purchaseUnitCode,
      unitPrice: unitPrice?.toNumber() ?? null,
      estimatedValue: estimatedValue?.toNumber() ?? null,
      expiryAlerts,
      alertKinds: item.alertKinds,
      neededQtyFormatted: fmtQty(need.neededQty.toString()),
      qtyAvailableFormatted: item.qtyAvailableFormatted,
      estimatedValueFormatted: estimatedValue
        ? fmtBrl(estimatedValue.toString()) : null,
      purchaseQtyFormatted: purchaseQty
        ? fmtQty(purchaseQty.toString()) : null,
    });
  }

  const groups = new Map<string, any>();
  for (const suggestion of suggestions) {
    if (!suggestion.include) continue;
    const key = suggestion.supplierId ?? "sem_fornecedor";
    const group = groups.get(key) ?? {
      supplierId: suggestion.supplierId,
      supplierName: suggestion.supplierName ?? "Sem fornecedor preferido",
      items: [] as any[],
      estimatedValue: 0,
    };
    group.items.push(suggestion);
    group.estimatedValue += suggestion.estimatedValue ?? 0;
    groups.set(key, group);
  }
  const groupList = [...groups.values()].map((g) => ({
    ...g,
    estimatedValueFormatted: fmtBrl(String(g.estimatedValue)),
  }));
  const totalEstimated = groupList.reduce(
    (sum, g) => sum + g.estimatedValue, 0);
  return {
    role,
    simulation,
    suggestions,
    groups: groupList,
    summary: {
      suggestedItems: suggestions.filter((s) => s.include).length,
      belowMinimum: suggestions.filter((s) => s.belowMinimum).length,
      suppliers: groupList.filter((g) => g.supplierId).length,
      withoutSupplier: suggestions.filter(
        (s) => s.include && !s.supplierId).length,
      totalEstimatedValue: totalEstimated,
      totalEstimatedValueFormatted: fmtBrl(String(totalEstimated)),
    },
    caps,
  };
}

/**
 * Shape exposto da reposição: matriz aplicada (preço estimado e
 * custo só com liberação financeira; quantidades operacionais
 * visíveis). O cálculo interno de rascunhos usa a versão crua.
 */
export async function getReplenishment(
  db: Database, ctx: Ctx,
  input: { simulation?: SimulationEntry[]; onlySuggested?: boolean } = {},
) {
  const { caps, ...result } = await getReplenishmentRaw(db, ctx, input);
  return caps ? scrubShape(caps, result) : result;
}

/**
 * Gera rascunhos de pedido por fornecedor a partir da sugestão.
 * Nunca envia: o pedido nasce `rascunho` para revisão humana.
 * Idempotente por chave estruturada no pedido (origem reposicao);
 * a lista de compras da produção tem fórmula própria e não soma
 * esta simulação por cima da pendência já reservada.
 */
export async function createReplenishmentDrafts(
  db: Database, ctx: Ctx,
  input: {
    simulation?: SimulationEntry[];
    supplierIds?: string[];
    idempotencyKey?: string;
  } = {},
) {
  const caps = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    return capsOf(tx);
  });
  const replenishment = await getReplenishmentRaw(db, ctx, {
    simulation: input.simulation ?? [],
    onlySuggested: true,
  });
  const groups = replenishment.groups.filter((g) =>
    g.supplierId
    && (!input.supplierIds?.length
      || input.supplierIds.includes(g.supplierId)));
  const drafts = [];
  for (const group of groups) {
    const marker = input.idempotencyKey
      ? `Reposição (rascunho) chave:${input.idempotencyKey} fornecedor:${group.supplierId}`
      : "Reposição (rascunho gerado da sugestão)";
    if (input.idempotencyKey) {
      const existing = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
        const row = (await tx.query(
          `select id, order_number, status, total_amount
           from public.purchase_orders_operational
           where company_id = $1 and supplier_id = $2
             and (idempotency_key = $3 or notes = $4)
           order by created_at limit 1`,
          [ctx.companyId, group.supplierId,
            `reposicao:${input.idempotencyKey}:${group.supplierId}`,
            marker])).rows[0] as any;
        return row ?? null;
      });
      if (existing) {
        drafts.push({
          supplierId: group.supplierId,
          supplierName: group.supplierName,
          orderId: existing.id,
          orderNumber: existing.order_number,
          status: existing.status,
          totalAmount: Number(existing.total_amount),
          deduplicated: true,
        });
        continue;
      }
    }
    const items = group.items
      .filter((i: any) => (i.purchaseQty ?? 0) > 0)
      .map((i: any) => ({
        stockItemId: i.stockItemId,
        supplierItemId: i.supplierItemId,
        orderedQty: i.purchaseQty,
        purchaseUnitCode: i.purchaseUnitCode,
        unitPrice: i.unitPrice ?? 0,
        notes: `Sugerido: necessidade ${i.neededQtyFormatted} ${i.baseUnitCode}`
          + (i.belowMinimum ? " (abaixo do mínimo)" : ""),
      }));
    if (items.length === 0) continue;
    const order = await savePurchaseOrder(db, ctx, {
      supplierId: group.supplierId,
      notes: marker,
      // Origem estruturada + idempotência própria (etapa 3 da
      // Fase 6); o marcador em notes fica como leitura humana.
      originType: "reposicao",
      idempotencyKey: input.idempotencyKey
        ? `reposicao:${input.idempotencyKey}:${group.supplierId}`
        : undefined,
      items,
    });
    drafts.push({
      supplierId: group.supplierId,
      supplierName: group.supplierName,
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      totalAmount: order.totalAmount,
      totalFormatted: order.totalFormatted,
      deduplicated: false,
      order,
    });
  }
  const result = {
    drafts,
    withoutSupplier: replenishment.suggestions.filter(
      (s) => s.include && !s.supplierId),
    summary: replenishment.summary,
  };
  return caps ? scrubShape(caps, result) : result;
}
