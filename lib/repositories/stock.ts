/**
 * Repositório de estoque (Fase 4 etapa 1, plano §2–3).
 *
 * Postagem única: toda entrada/saída/ajuste/perda/vencimento/estorno
 * passa por postStockOperation()/reverseStockOperation() numa transação
 * só — trava advisory por item em ordem determinística, idempotência
 * (chave + hash), origem externa única, FEFO, custo médio ponderado,
 * bloqueio de negativo (exceção: política + owner/admin + motivo) e
 * escrita apenas pela função security definer app.post_stock_operation()
 * (insert direto em operação/linha/saldo é revogado no banco).
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import { convertQtyDec } from "@/lib/domain/recipe-cost";
import {
  allocateFefo, applyMovementToBalance, dateOf, effectiveLotStatus,
  stableStringify, stockAlertsForItem,
  type AllocationMode, type ItemBalanceState, type LotState,
  type StockAlert,
} from "@/lib/domain/stock";
import type { UnitCode } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  integrateStockOperationReversalTx, integrateStockOperationTx,
} from "@/lib/repositories/finance-integrations";

export type StockOperationKind =
  | "abertura" | "recebimento_compra" | "entrada_manual" | "saida_manual"
  | "ajuste_inventario" | "perda" | "vencimento" | "consumo_producao"
  | "saida_producao" | "venda_revenda" | "devolucao_cliente"
  | "devolucao_fornecedor" | "estorno" | "transferencia";

const ENTRY_KINDS = new Set<StockOperationKind>([
  "abertura", "recebimento_compra", "entrada_manual", "saida_producao",
  "devolucao_cliente",
]);
const EXIT_KINDS = new Set<StockOperationKind>([
  "saida_manual", "perda", "vencimento", "consumo_producao",
  "venda_revenda", "devolucao_fornecedor",
]);
const ADMIN_KINDS = new Set<StockOperationKind>([
  "ajuste_inventario", "perda", "vencimento", "estorno", "abertura",
]);

export interface PostLineInput {
  stockItemId: string;
  // Número da interface ou string decimal exata (recebimento de compra
  // posta quantidade/custo convertidos sem passar por ponto flutuante).
  qty?: number | string;
  qtyDelta?: number | string;
  unitCode?: UnitCode;
  unitCost?: number | string | null;
  lotId?: string | null;
  lotCode?: string | null;
  expiresAt?: string | null;
  manufacturedAt?: string | null;
  supplierId?: string | null;
  locationId?: string | null;
}
export interface PostOperationInput {
  operationKind: StockOperationKind;
  idempotencyKey: string;
  sourceType?: string | null;
  sourceId?: string | null;
  sourceKind?: string | null;
  reasonCode?: string | null;
  reasonNotes?: string | null;
  occurredAt?: string;
  authorizeNegative?: boolean;
  lines: PostLineInput[];
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
/** PGlite devolve `date` como Date; normaliza para AAAA-MM-DD. */
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);
const dec = (v: unknown) => Dec.from(String(v ?? 0));
const qty6 = (v: Dec) => v.format(6);
const cost10 = (v: Dec) => v.format(10);
export const fmtQty = (v: number | string | null) =>
  v === null ? "—" : Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 6 });
export const fmtBrl = (v: number | string | null) =>
  v === null ? "—" : Number(v).toLocaleString("pt-BR",
    { style: "currency", currency: "BRL" });
export const fmtUnitCost = (v: number | string | null) =>
  v === null ? "—" : Number(v).toLocaleString("pt-BR",
    { style: "currency", currency: "BRL",
      minimumFractionDigits: 2, maximumFractionDigits: 6 });

function hashPayload(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function mapStockDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/periodo_fechado/.test(msg)) throw new ApiError(409,
    "periodo_fechado",
    "Período financeiro fechado para esta data: corrija com "
    + "estorno no período aberto.");
  if (/idempotencia_conflito/.test(msg)) throw new ApiError(409,
    "idempotencia_conflito",
    "Esta chave de idempotência já foi usada com outro conteúdo. Recarregue e tente de novo.");
  if (/origem_ja_postada/.test(msg)) throw new ApiError(409,
    "origem_ja_postada",
    "Esta origem já gerou uma operação de estoque com outro conteúdo.");
  if (/estorno_invalido/.test(msg)) throw new ApiError(409,
    "estorno_invalido",
    "Operação não pode ser estornada (já estornada ou é um estorno).");
  if (/saldo_negativo_nao_autorizado/.test(msg)) throw new ApiError(409,
    "saldo_negativo_nao_autorizado", "Saldo negativo não autorizado.");
  if (/saldo_inconsistente|custo_saida_invalido|operacao_sem_linhas/.test(msg))
    throw new ApiError(409, "postagem_inconsistente",
      "Postagem inconsistente com o saldo atual. Recarregue e tente de novo.");
  if (/requer_administrador/.test(msg)) throw new ApiError(403,
    "requer_administrador", "Esta ação exige owner/admin.");
  if (/somente_leitura/.test(msg)) throw new ApiError(403,
    "somente_leitura", "Seu papel é somente leitura.");
  if (/sem_acesso_a_empresa/.test(msg)) throw new ApiError(403,
    "sem_acesso_a_empresa", "Sem acesso a esta empresa.");
  if (/nao_encontrado/.test(msg)) throw new ApiError(404, "nao_encontrado");
  if (/motivo_obrigatorio/.test(msg)) throw new ApiError(400,
    "motivo_obrigatorio", "Informe o motivo.");
  if (/status_lote_invalido/.test(msg)) throw new ApiError(400,
    "status_lote_invalido", "Status de lote inválido.");
  if (/unidade_base_em_uso/.test(msg)) throw new ApiError(409,
    "unidade_base_em_uso",
    "Unidade base/tipo não muda depois de movimentação de estoque postada.");
  if (/produto_tipo_em_uso/.test(msg)) throw new ApiError(409,
    "produto_tipo_em_uso",
    "Tipo do produto não muda depois de movimentação de estoque das variações.");
  if (/item_estoque_incompativel/.test(msg)) throw new ApiError(400,
    "item_estoque_incompativel",
    "Item de estoque incompatível com o cadastro de origem.");
  mapDbError(e);
}

// ------------------------------------------------------------- leituras
const itemAggSelect = `
  with lot_state as (
    select l.*, coalesce(b.qty_on_hand, 0) as lot_qty,
      coalesce(b.qty_reserved, 0) as lot_reserved_balance,
      coalesce(r.reserved, 0) as lot_reserved
    from public.stock_lots_operational l
    left join public.stock_lot_balances b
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
  ),
  agg as (
    select ls.stock_item_id,
      coalesce(sum(ls.lot_qty), 0) as physical_qty,
      coalesce(sum(ls.lot_reserved), 0) as reserved_qty,
      coalesce(sum(case
        when ls.status = 'ativo' and ls.lot_qty > 0
         and (ls.expires_at is null or ls.expires_at >= current_date)
        then greatest(ls.lot_qty - ls.lot_reserved, 0) else 0 end), 0)
        as available_qty,
      coalesce(sum(case
        when ls.lot_qty > 0 and ls.expires_at is not null
         and ls.expires_at < current_date
        then ls.lot_qty else 0 end), 0) as expired_qty,
      coalesce(sum(case when ls.status = 'quarentena' and ls.lot_qty > 0
        and (ls.expires_at is null or ls.expires_at >= current_date)
        then ls.lot_qty else 0 end), 0) as quarantine_qty,
      coalesce(sum(case when ls.status = 'bloqueado' and ls.lot_qty > 0
        and (ls.expires_at is null or ls.expires_at >= current_date)
        then ls.lot_qty else 0 end), 0) as blocked_qty,
      min(case when ls.status = 'ativo' and ls.lot_qty > 0
        and ls.expires_at is not null and ls.expires_at >= current_date
        then ls.expires_at end) as next_expiry,
      count(*) filter (where ls.lot_qty <> 0) as lot_count
    from lot_state ls
    group by ls.stock_item_id
  ),
  bal as (
    select stock_item_id, sum(total_value) as total_value,
           max(average_unit_cost) as average_unit_cost,
           max(last_movement_at) as last_movement_at
    from public.stock_item_balances_operational group by stock_item_id
  )
  select s.*, i.name as ingredient_name, i.density_g_per_ml,
    i.category_id as ingredient_category_id,
    v.name as variant_name, v.sku as variant_sku,
    p.name as product_name, p.product_type,
    coalesce(a.physical_qty, 0) as physical_qty,
    coalesce(a.reserved_qty, 0) as reserved_qty,
    coalesce(a.available_qty, 0) as available_qty,
    coalesce(a.expired_qty, 0) as expired_qty,
    coalesce(a.quarantine_qty, 0) as quarantine_qty,
    coalesce(a.blocked_qty, 0) as blocked_qty,
    a.next_expiry, coalesce(a.lot_count, 0) as lot_count,
    coalesce(b.total_value, 0) as total_value,
    coalesce(b.average_unit_cost, 0) as average_unit_cost,
    b.last_movement_at,
    ph.unit_cost_base as replacement_unit_cost,
    pref.supplier_id as preferred_supplier_id,
    sup.name as preferred_supplier_name
  from public.stock_items s
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  left join agg a on a.stock_item_id = s.id
  left join bal b on b.stock_item_id = s.id
  left join lateral (
    select h.unit_cost_base from public.ingredient_price_history h
    where h.company_id = s.company_id and h.ingredient_id = s.ingredient_id
      and h.deleted_at is null and h.valid_from <= now()
      and (h.valid_to is null or h.valid_to > now())
    order by h.valid_from desc, h.created_at desc limit 1
  ) ph on true
  left join lateral (
    select si.supplier_id from public.supplier_items si
    where si.company_id = s.company_id and si.stock_item_id = s.id
      and si.is_preferred and si.deleted_at is null limit 1
  ) pref on true
  left join public.suppliers_operational sup
    on sup.company_id = s.company_id and sup.id = pref.supplier_id`;

function itemName(r: any): string {
  if (r.ingredient_name) return r.ingredient_name;
  return r.variant_name && r.variant_name !== "Padrão"
    ? `${r.product_name} — ${r.variant_name}`
    : (r.product_name ?? "Item");
}

function shapeStockItem(r: any, today: string) {
  const physical = dec(r.physical_qty);
  const available = dec(r.available_qty);
  const totalValue = dec(r.total_value);
  const average = physical.isPositive()
    ? totalValue.div(physical) : dec(r.average_unit_cost);
  const replacement = r.replacement_unit_cost === null
    ? null : dec(r.replacement_unit_cost);
  const divergencePct = replacement && replacement.isPositive()
    && average.isPositive()
    ? average.sub(replacement).div(replacement).mul(100) : null;
  const alertKinds: string[] = [];
  if (r.track_stock) {
    if (physical.isNegative()) alertKinds.push("negativo");
    else if (!available.isPositive()) alertKinds.push("esgotado");
    else if (r.min_qty !== null && available.cmp(r.min_qty) < 0)
      alertKinds.push("abaixo_minimo");
    if (dec(r.expired_qty).isPositive()) alertKinds.push("vencido");
    if (dec(r.quarantine_qty).isPositive()) alertKinds.push("quarentena");
    if (dec(r.blocked_qty).isPositive()) alertKinds.push("bloqueado");
    if (r.next_expiry) {
      const days = Math.round(
        (Date.parse(`${dateOnlyStr(r.next_expiry)}T00:00:00Z`)
          - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
      if (days <= Number(r.expiry_alert_days)) alertKinds.push("vencendo");
    }
  }
  return {
    id: r.id,
    ingredientId: r.ingredient_id,
    productVariantId: r.product_variant_id,
    itemKind: r.item_kind,
    name: itemName(r),
    productName: r.product_name ?? null,
    variantName: r.variant_name ?? null,
    sku: r.variant_sku ?? null,
    baseUnitCode: r.base_unit_code,
    densityGPerMl: num(r.density_g_per_ml),
    trackStock: r.track_stock,
    lotTracking: r.lot_tracking,
    allowNegative: r.allow_negative,
    minQty: num(r.min_qty),
    targetQty: num(r.target_qty),
    maxQty: num(r.max_qty),
    reorderLeadDays: r.reorder_lead_days,
    expiryAlertDays: r.expiry_alert_days,
    isActive: r.is_active,
    qtyOnHand: physical.toNumber(),
    qtyReserved: num(r.reserved_qty),
    qtyAvailable: available.toNumber(),
    expiredQty: num(r.expired_qty),
    quarantineQty: num(r.quarantine_qty),
    blockedQty: num(r.blocked_qty),
    averageUnitCost: average.toNumber(),
    totalValue: totalValue.toNumber(),
    replacementUnitCost: replacement?.toNumber() ?? null,
    costDivergencePct: divergencePct?.toNumber() ?? null,
    nextExpiry: r.next_expiry ? dateOnlyStr(r.next_expiry) : null,
    lotCount: Number(r.lot_count),
    lastMovementAt: r.last_movement_at,
    preferredSupplierId: r.preferred_supplier_id ?? null,
    preferredSupplierName: r.preferred_supplier_name ?? null,
    alertKinds,
    qtyOnHandFormatted: fmtQty(physical.toString()),
    qtyAvailableFormatted: fmtQty(available.toString()),
    averageUnitCostFormatted: fmtUnitCost(average.toString()),
    totalValueFormatted: fmtBrl(totalValue.toString()),
    replacementUnitCostFormatted: replacement
      ? fmtUnitCost(replacement.toString()) : null,
  };
}
export type StockItemView = ReturnType<typeof shapeStockItem>;

export async function listStockItems(
  db: Database, ctx: Ctx,
  o: { q: string; page: number; pageSize: number; kind?: string;
       onlyAlerts?: boolean; trackStock?: boolean },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const today = dateOf(new Date());
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `s.company_id = $1 and s.deleted_at is null
      and (coalesce(i.name, '') ilike $2 or coalesce(p.name, '') ilike $2
           or coalesce(v.name, '') ilike $2 or coalesce(v.sku, '') ilike $2)`;
    if (o.kind) { params.push(o.kind); where += ` and s.item_kind = $${params.length}`; }
    if (o.trackStock !== undefined) {
      params.push(o.trackStock); where += ` and s.track_stock = $${params.length}`;
    }
    if (o.onlyAlerts) {
      where += ` and s.track_stock and (
        coalesce(a.physical_qty, 0) < 0
        or coalesce(a.available_qty, 0) <= 0
        or (s.min_qty is not null and coalesce(a.available_qty, 0) < s.min_qty)
        or coalesce(a.expired_qty, 0) > 0
        or coalesce(a.quarantine_qty, 0) > 0
        or coalesce(a.blocked_qty, 0) > 0
        or (a.next_expiry is not null
            and a.next_expiry <= current_date + s.expiry_alert_days))`;
    }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from (${itemAggSelect} where ${where}) x`,
      params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `${itemAggSelect} where ${where}
       order by s.track_stock desc,
         coalesce(i.name, p.name), coalesce(v.name, '')
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    return {
      items: rows.map((r) => shapeStockItem(r, today)),
      total, page: o.page, pageSize: o.pageSize,
      pages: Math.max(1, Math.ceil(total / o.pageSize)), role,
    };
  });
}

const lotSelect = `
  select l.*, coalesce(b.qty_on_hand, 0) as qty_on_hand,
    coalesce(r.reserved, 0) as qty_reserved,
    loc.name as location_name, sup.name as supplier_name,
    i.name as ingredient_name, p.name as product_name,
    v.name as variant_name, s.item_kind, s.base_unit_code
  from public.stock_lots_operational l
  join public.stock_items s
    on s.company_id = l.company_id and s.id = l.stock_item_id
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  left join public.stock_lot_balances b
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
  left join public.stock_locations loc
    on loc.company_id = l.company_id and loc.id = l.location_id
  left join public.suppliers_operational sup
    on sup.company_id = l.company_id and sup.id = l.supplier_id`;

function toLotState(r: any): LotState {
  return {
    id: r.id,
    lotCode: r.lot_code,
    status: r.status,
    expiresAt: dateOnlyStr(r.expires_at),
    receivedAt: new Date(r.received_at).toISOString(),
    qtyOnHand: String(r.qty_on_hand ?? 0),
    qtyReserved: String(r.qty_reserved ?? 0),
  };
}

function shapeLot(r: any, today: string) {
  const state = toLotState(r);
  const effective = effectiveLotStatus(state, today);
  const onHand = dec(r.qty_on_hand);
  const reserved = dec(r.qty_reserved);
  const available = effective === "ativo"
    ? Dec.from(onHand.sub(reserved).isPositive()
        ? onHand.sub(reserved) : 0)
    : Dec.zero();
  return {
    id: r.id,
    stockItemId: r.stock_item_id,
    itemName: itemName(r),
    itemKind: r.item_kind,
    baseUnitCode: r.base_unit_code,
    locationId: r.location_id,
    locationName: r.location_name,
    lotCode: r.lot_code,
    isImplicitDefault: r.is_implicit_default,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name ?? null,
    receivedAt: r.received_at,
    manufacturedAt: dateOnlyStr(r.manufactured_at),
    expiresAt: state.expiresAt,
    initialQty: num(r.initial_qty),
    acquisitionUnitCost: num(r.acquisition_unit_cost),
    status: r.status,
    effectiveStatus: effective,
    statusReason: r.status_reason,
    qtyOnHand: onHand.toNumber(),
    qtyReserved: reserved.toNumber(),
    qtyAvailable: available.toNumber(),
    qtyOnHandFormatted: fmtQty(onHand.toString()),
    acquisitionUnitCostFormatted: fmtUnitCost(
      String(r.acquisition_unit_cost)),
  };
}

export async function listStockLots(
  db: Database, ctx: Ctx,
  o: { q: string; page: number; pageSize: number;
       itemId?: string; status?: string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const today = dateOf(new Date());
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `l.company_id = $1 and (coalesce(l.lot_code, '') ilike $2
      or coalesce(i.name, '') ilike $2 or coalesce(p.name, '') ilike $2)`;
    if (o.itemId) { params.push(o.itemId); where += ` and l.stock_item_id = $${params.length}`; }
    const rows = (await tx.query(
      `${lotSelect} where ${where}
       order by l.expires_at nulls last, l.received_at, l.lot_code nulls last`,
      params)).rows as any[];
    let shaped = rows.map((r) => shapeLot(r, today));
    if (o.status) shaped = shaped.filter((l) => l.effectiveStatus === o.status);
    const total = shaped.length;
    const items = shaped.slice(
      (o.page - 1) * o.pageSize, o.page * o.pageSize);
    return { items, total, page: o.page, pageSize: o.pageSize,
             pages: Math.max(1, Math.ceil(total / o.pageSize)) };
  });
}

const movementSelect = `
  select l.*, o.operation_kind, o.status as operation_status,
    o.reason_code, o.reason_notes, o.negative_authorized, o.occurred_at,
    o.reversal_of_id, o.source_type, o.source_id, o.created_by,
    lot.lot_code, i.name as ingredient_name, p.name as product_name,
    v.name as variant_name, s.item_kind, s.base_unit_code
  from public.stock_movement_lines_operational l
  join public.stock_operations_operational o
    on o.company_id = l.company_id and o.id = l.operation_id
  join public.stock_items s
    on s.company_id = l.company_id and s.id = l.stock_item_id
  join public.stock_lots_operational lot
    on lot.company_id = l.company_id and lot.id = l.lot_id
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id`;

function shapeMovement(r: any) {
  return {
    id: r.id,
    operationId: r.operation_id,
    operationKind: r.operation_kind,
    operationStatus: r.operation_status,
    stockItemId: r.stock_item_id,
    itemName: itemName(r),
    itemKind: r.item_kind,
    baseUnitCode: r.base_unit_code,
    lotId: r.lot_id,
    lotCode: r.lot_code,
    locationId: r.location_id,
    qtyDelta: num(r.qty_delta),
    unitCost: num(r.unit_cost),
    totalCost: num(r.total_cost),
    balanceQtyAfter: num(r.balance_qty_after),
    lotBalanceQtyAfter: num(r.lot_balance_qty_after),
    averageCostBefore: num(r.average_cost_before),
    averageCostAfter: num(r.average_cost_after),
    reasonCode: r.reason_code,
    reasonNotes: r.reason_notes,
    negativeAuthorized: r.negative_authorized,
    reversalOfId: r.reversal_of_id,
    sourceType: r.source_type,
    sourceId: r.source_id,
    occurredAt: r.occurred_at,
    createdAt: r.created_at,
    qtyDeltaFormatted: fmtQty(String(r.qty_delta)),
    totalCostFormatted: fmtBrl(String(r.total_cost)),
    unitCostFormatted: fmtUnitCost(String(r.unit_cost)),
  };
}

export async function listStockMovements(
  db: Database, ctx: Ctx,
  o: { page: number; pageSize: number; itemId?: string;
       operationId?: string; kind?: string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId];
    let where = `l.company_id = $1`;
    if (o.itemId) { params.push(o.itemId); where += ` and l.stock_item_id = $${params.length}`; }
    if (o.operationId) { params.push(o.operationId); where += ` and l.operation_id = $${params.length}`; }
    if (o.kind) { params.push(o.kind); where += ` and o.operation_kind = $${params.length}`; }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from (${movementSelect} where ${where}) x`,
      params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `${movementSelect} where ${where}
       order by l.created_at desc, l.id desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    return { items: rows.map(shapeMovement), total, page: o.page,
             pageSize: o.pageSize,
             pages: Math.max(1, Math.ceil(total / o.pageSize)) };
  });
}

export async function operationDetailTx(tx: Tx, ctx: Ctx, operationId: string) {
  const op = (await tx.query(
    `select * from public.stock_operations_operational
     where company_id = $1 and id = $2`,
    [ctx.companyId, operationId])).rows[0] as any;
  if (!op) return null;
  const lines = (await tx.query(
    `${movementSelect} where l.company_id = $1 and l.operation_id = $2
     order by l.line_number, l.created_at, l.id`,
    [ctx.companyId, operationId])).rows as any[];
  const reversedBy = (await tx.query(
    `select id from public.stock_operations_operational
     where company_id = $1 and reversal_of_id = $2`,
    [ctx.companyId, operationId])).rows[0] as any;
  return {
    id: op.id,
    operationKind: op.operation_kind,
    status: op.status,
    sourceType: op.source_type,
    sourceId: op.source_id,
    sourceKind: op.source_kind,
    reversalOfId: op.reversal_of_id,
    reversedById: reversedBy?.id ?? null,
    reasonCode: op.reason_code,
    reasonNotes: op.reason_notes,
    negativeAuthorized: op.negative_authorized,
    occurredAt: op.occurred_at,
    createdBy: op.created_by,
    createdAt: op.created_at,
    lines: lines.map(shapeMovement),
  };
}

export async function getStockOperation(
  db: Database, ctx: Ctx, operationId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const detail = await operationDetailTx(tx, ctx, operationId);
    if (!detail) throw new ApiError(404, "nao_encontrado");
    return detail;
  });
}

export async function getStockItemDetail(
  db: Database, ctx: Ctx, itemId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const today = dateOf(new Date());
    const row = (await tx.query(
      `${itemAggSelect} where s.company_id = $1 and s.id = $2
         and s.deleted_at is null`,
      [ctx.companyId, itemId])).rows[0] as any;
    if (!row) throw new ApiError(404, "nao_encontrado");
    const lots = (await tx.query(
      `${lotSelect} where l.company_id = $1 and l.stock_item_id = $2
       order by l.expires_at nulls last, l.received_at`,
      [ctx.companyId, itemId])).rows as any[];
    const movements = (await tx.query(
      `${movementSelect} where l.company_id = $1 and l.stock_item_id = $2
       order by l.created_at desc, l.id desc limit 50`,
      [ctx.companyId, itemId])).rows as any[];
    const item = shapeStockItem(row, today);
    return {
      item, role,
      lots: lots.map((r) => shapeLot(r, today)),
      movements: movements.map(shapeMovement),
      alerts: stockAlertsForItem(
        { id: item.id, name: item.name, baseUnitCode: item.baseUnitCode,
          minQty: row.min_qty, expiryAlertDays: row.expiry_alert_days,
          trackStock: row.track_stock },
        lots.map(toLotState), today),
    };
  });
}

export async function listStockLocations(db: Database, ctx: Ctx) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const rows = (await tx.query(
      `select id, name, is_default, is_active, created_at
       from public.stock_locations
       where company_id = $1 and deleted_at is null
       order by is_default desc, name`,
      [ctx.companyId])).rows as any[];
    return { items: rows.map((r) => ({
      id: r.id, name: r.name, isDefault: r.is_default,
      isActive: r.is_active, createdAt: r.created_at })) };
  });
}

/** Política do item: só owner/admin (matriz §2.10), com auditoria. */
export async function updateStockPolicy(
  db: Database, ctx: Ctx, itemId: string, data: any,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const current = (await tx.query(
        `select * from public.stock_items
         where company_id = $1 and id = $2 and deleted_at is null`,
        [ctx.companyId, itemId])).rows[0] as any;
      if (!current) throw new ApiError(404, "nao_encontrado");
      const merged = {
        trackStock: data.trackStock ?? current.track_stock,
        lotTracking: data.lotTracking ?? current.lot_tracking,
        allowNegative: data.allowNegative ?? current.allow_negative,
        minQty: data.minQty === undefined ? num(current.min_qty) : data.minQty,
        targetQty: data.targetQty === undefined
          ? num(current.target_qty) : data.targetQty,
        maxQty: data.maxQty === undefined ? num(current.max_qty) : data.maxQty,
        reorderLeadDays: data.reorderLeadDays === undefined
          ? current.reorder_lead_days : data.reorderLeadDays,
        expiryAlertDays: data.expiryAlertDays ?? current.expiry_alert_days,
        isActive: data.isActive ?? current.is_active,
      };
      if (merged.minQty !== null && merged.targetQty !== null
        && merged.targetQty < merged.minQty)
        throw new ApiError(400, "politica_invalida",
          "Estoque alvo não pode ser menor que o mínimo.");
      if (merged.targetQty !== null && merged.maxQty !== null
        && merged.maxQty < merged.targetQty)
        throw new ApiError(400, "politica_invalida",
          "Estoque máximo não pode ser menor que o alvo.");
      if (current.track_stock && !merged.trackStock) {
        const balance = (await tx.query(
          `select coalesce(sum(qty_on_hand), 0) as qty
           from public.stock_item_balances_operational
           where company_id = $1 and stock_item_id = $2`,
          [ctx.companyId, itemId])).rows[0] as any;
        if (!dec(balance.qty).isZero())
          throw new ApiError(409, "item_com_saldo",
            "Item com saldo não desliga o controle: zere o saldo com saída/ajuste antes.");
      }
      await tx.query(
        `update public.stock_items set track_stock = $3, lot_tracking = $4,
           allow_negative = $5, min_qty = $6, target_qty = $7, max_qty = $8,
           reorder_lead_days = $9, expiry_alert_days = $10, is_active = $11
         where company_id = $1 and id = $2`,
        [ctx.companyId, itemId, merged.trackStock, merged.lotTracking,
         merged.allowNegative, merged.minQty, merged.targetQty,
         merged.maxQty, merged.reorderLeadDays, merged.expiryAlertDays,
         merged.isActive]);
      await audit(tx, ctx, "update_stock_policy", "stock_items", itemId,
        merged);
      const row = (await tx.query(
        `${itemAggSelect} where s.company_id = $1 and s.id = $2`,
        [ctx.companyId, itemId])).rows[0] as any;
      return shapeStockItem(row, dateOf(new Date()));
    });
  } catch (e) { mapStockDbError(e); }
}

/** Quarentena/bloqueio/desbloqueio de lote (member+, motivo, auditoria). */
export async function setStockLotStatus(
  db: Database, ctx: Ctx, lotId: string,
  data: { status: string; reason?: string | null },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      if (role === "viewer")
        throw new ApiError(403, "somente_leitura", "Seu papel é somente leitura.");
      const result = (await tx.query<{ result: any }>(
        `select app.set_stock_lot_status($1, $2, $3, $4) as result`,
        [ctx.companyId, lotId, data.status, data.reason ?? null],
      )).rows[0].result;
      const row = (await tx.query(
        `${lotSelect} where l.company_id = $1 and l.id = $2`,
        [ctx.companyId, lotId])).rows[0] as any;
      return { ...shapeLot(row, dateOf(new Date())), result };
    });
  } catch (e) { mapStockDbError(e); }
}

export async function listStockAlerts(db: Database, ctx: Ctx) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const today = dateOf(new Date());
    const items = (await tx.query(
      `select s.id, s.min_qty, s.expiry_alert_days, s.track_stock,
              s.base_unit_code, i.name as ingredient_name,
              p.name as product_name, v.name as variant_name
       from public.stock_items s
       left join public.ingredients i
         on i.company_id = s.company_id and i.id = s.ingredient_id
       left join public.product_variants_operational v
         on v.company_id = s.company_id and v.id = s.product_variant_id
       left join public.products p
         on p.company_id = v.company_id and p.id = v.product_id
       where s.company_id = $1 and s.deleted_at is null
         and s.track_stock and s.is_active`,
      [ctx.companyId])).rows as any[];
    const lots = (await tx.query(
      `${lotSelect} where l.company_id = $1`,
      [ctx.companyId])).rows as any[];
    const lotsByItem = new Map<string, LotState[]>();
    for (const lot of lots) {
      const list = lotsByItem.get(lot.stock_item_id) ?? [];
      list.push(toLotState(lot));
      lotsByItem.set(lot.stock_item_id, list);
    }
    const alerts: StockAlert[] = [];
    for (const item of items) {
      alerts.push(...stockAlertsForItem(
        { id: item.id, name: itemName(item),
          baseUnitCode: item.base_unit_code, minQty: item.min_qty,
          expiryAlertDays: item.expiry_alert_days,
          trackStock: item.track_stock },
        lotsByItem.get(item.id) ?? [], today));
    }
    alerts.sort((a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "critico" ? -1 : 1)
      || a.itemName.localeCompare(b.itemName));
    return { items: alerts, total: alerts.length,
             critical: alerts.filter((a) => a.severity === "critico").length };
  });
}

/** Confere saldos materializados contra o livro-razão (reconstrução). */
export async function verifyStockBalances(db: Database, ctx: Ctx) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const itemRows = (await tx.query(
      `select b.stock_item_id, b.location_id, b.qty_on_hand, b.total_value,
              coalesce(a.qty, 0) as ledger_qty,
              coalesce(a.total, 0) as ledger_total
       from public.stock_item_balances_operational b
       left join (
         select stock_item_id, location_id, sum(qty_delta) as qty,
                sum(total_cost) as total
         from public.stock_movement_lines_operational where company_id = $1
         group by stock_item_id, location_id
       ) a on a.stock_item_id = b.stock_item_id
          and a.location_id = b.location_id
       where b.company_id = $1
       union all
       select a.stock_item_id, a.location_id, 0, 0, a.qty, a.total
       from (
         select stock_item_id, location_id, sum(qty_delta) as qty,
                sum(total_cost) as total
         from public.stock_movement_lines_operational where company_id = $1
         group by stock_item_id, location_id
       ) a
       where not exists (
         select 1 from public.stock_item_balances_operational b
         where b.company_id = $1 and b.stock_item_id = a.stock_item_id
           and b.location_id = a.location_id)`,
      [ctx.companyId])).rows as any[];
    const lotRows = (await tx.query(
      `select b.lot_id, b.qty_on_hand, coalesce(a.qty, 0) as ledger_qty
       from public.stock_lot_balances b
       left join (
         select lot_id, sum(qty_delta) as qty
         from public.stock_movement_lines_operational where company_id = $1
         group by lot_id
       ) a on a.lot_id = b.lot_id
       where b.company_id = $1
       union all
       select a.lot_id, 0, a.qty
       from (
         select lot_id, sum(qty_delta) as qty
         from public.stock_movement_lines_operational where company_id = $1
         group by lot_id
       ) a
       where not exists (
         select 1 from public.stock_lot_balances b
         where b.company_id = $1 and b.lot_id = a.lot_id)`,
      [ctx.companyId])).rows as any[];
    // 2.8: reservado conferido contra reservas ativas não
    // vencidas (item e lote), incluindo saldo ausente.
    const reservedRows = (await tx.query(
      `select 'item' as scope, rl.stock_item_id, rl.location_id,
              null::uuid as lot_id,
              sum(rl.qty_reserved - rl.qty_consumed) as expected,
              coalesce(b.qty_reserved, 0) as actual,
              (b.stock_item_id is not null) as balance_exists
       from public.stock_reservation_lines rl
       join public.stock_reservations r
         on r.company_id = rl.company_id and r.id = rl.reservation_id
       left join public.stock_item_balances_operational b
         on b.company_id = rl.company_id
        and b.stock_item_id = rl.stock_item_id
        and b.location_id = rl.location_id
       where rl.company_id = $1 and r.status = 'ativa'
         and (r.expires_at is null or r.expires_at > now())
       group by rl.stock_item_id, rl.location_id,
                b.qty_reserved, b.stock_item_id
       union all
       select 'lote', rl.stock_item_id, rl.location_id, rl.lot_id,
              sum(rl.qty_reserved - rl.qty_consumed),
              coalesce(b.qty_reserved, 0),
              (b.lot_id is not null)
       from public.stock_reservation_lines rl
       join public.stock_reservations r
         on r.company_id = rl.company_id and r.id = rl.reservation_id
       left join public.stock_lot_balances b
         on b.company_id = rl.company_id and b.lot_id = rl.lot_id
       where rl.company_id = $1 and r.status = 'ativa'
         and (r.expires_at is null or r.expires_at > now())
       group by rl.stock_item_id, rl.location_id, rl.lot_id,
                b.qty_reserved, b.lot_id
       union all
       select 'item', b.stock_item_id, b.location_id, null,
              0, b.qty_reserved, true
       from public.stock_item_balances_operational b
       where b.company_id = $1 and b.qty_reserved <> 0
         and not exists (
           select 1 from public.stock_reservation_lines rl
           join public.stock_reservations r
             on r.company_id = rl.company_id
            and r.id = rl.reservation_id
           where rl.company_id = b.company_id
             and rl.stock_item_id = b.stock_item_id
             and rl.location_id = b.location_id
             and r.status = 'ativa'
             and (r.expires_at is null or r.expires_at > now()))
       union all
       select 'lote', b.stock_item_id, b.location_id, b.lot_id,
              0, b.qty_reserved, true
       from public.stock_lot_balances b
       where b.company_id = $1 and b.qty_reserved <> 0
         and not exists (
           select 1 from public.stock_reservation_lines rl
           join public.stock_reservations r
             on r.company_id = rl.company_id
            and r.id = rl.reservation_id
           where rl.company_id = b.company_id
             and rl.lot_id = b.lot_id
             and r.status = 'ativa'
             and (r.expires_at is null or r.expires_at > now()))`,
      [ctx.companyId])).rows as any[];
    const mismatches: any[] = [];
    for (const r of itemRows) {
      if (dec(r.qty_on_hand).cmp(r.ledger_qty) !== 0
        || dec(r.total_value).sub(r.ledger_total).abs().cmp("0.000001") > 0) {
        mismatches.push({ scope: "item", stockItemId: r.stock_item_id,
          locationId: r.location_id, qtyOnHand: num(r.qty_on_hand),
          ledgerQty: num(r.ledger_qty), totalValue: num(r.total_value),
          ledgerTotal: num(r.ledger_total) });
      }
    }
    for (const r of lotRows) {
      if (dec(r.qty_on_hand).cmp(r.ledger_qty) !== 0) {
        mismatches.push({ scope: "lote", lotId: r.lot_id,
          qtyOnHand: num(r.qty_on_hand), ledgerQty: num(r.ledger_qty) });
      }
    }
    for (const r of reservedRows) {
      if (dec(r.actual).cmp(r.expected) !== 0
          || (!r.balance_exists && dec(r.expected).isPositive())) {
        mismatches.push({ scope: r.scope, kind: "reservado",
          stockItemId: r.stock_item_id, locationId: r.location_id,
          lotId: r.lot_id, qtyReserved: num(r.actual),
          expectedReserved: num(r.expected),
          balanceExists: r.balance_exists });
      }
    }
    return { ok: mismatches.length === 0, mismatches,
             itemsChecked: itemRows.length, lotsChecked: lotRows.length };
  });
}

export async function rebuildStockBalances(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const result = (await tx.query<{ result: any }>(
        `select app.rebuild_stock_balances($1) as result`,
        [ctx.companyId])).rows[0].result;
      return { ok: true, ...result };
    });
  } catch (e) { mapStockDbError(e); }
}

// ------------------------------------------------------------ postagem
interface PreparedLine {
  stockItemId: string;
  lotId: string | null;
  lotTempKey: string | null;
  locationId: string;
  qtyDelta: Dec;
  unitCost: Dec;
  totalCost: Dec;
  balanceQtyAfter: Dec;
  lotBalanceQtyAfter: Dec;
  averageBefore: Dec;
  averageAfter: Dec;
}
interface PlannedLot {
  tempKey: string;
  stockItemId: string;
  locationId: string;
  lotCode: string | null;
  isImplicitDefault: boolean;
  supplierId: string | null;
  receivedAt: string;
  manufacturedAt: string | null;
  expiresAt: string | null;
  initialQty: Dec;
  acquisitionUnitCost: Dec;
}

async function advisoryLock(tx: Tx, key: string) {
  await tx.query(
    `select pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
}

async function existingOperation(
  tx: Tx, ctx: Ctx, idempotencyKey: string, hash: string,
  source?: { type?: string | null; id?: string | null; kind?: string | null },
) {
  const byKey = (await tx.query(
    `select id, payload_hash from public.stock_operations_operational
     where company_id = $1 and idempotency_key = $2`,
    [ctx.companyId, idempotencyKey])).rows[0] as any;
  if (byKey) {
    if (byKey.payload_hash !== hash) throw new ApiError(409,
      "idempotencia_conflito",
      "Esta chave de idempotência já foi usada com outro conteúdo. Recarregue e tente de novo.");
    return byKey.id as string;
  }
  if (source?.type && source?.id) {
    const bySource = (await tx.query(
      `select id, payload_hash from public.stock_operations_operational
       where company_id = $1 and source_type = $2 and source_id = $3
         and source_kind = $4`,
      [ctx.companyId, source.type, source.id, source.kind ?? null],
    )).rows[0] as any;
    if (bySource) {
      if (bySource.payload_hash !== hash) throw new ApiError(409,
        "origem_ja_postada",
        "Esta origem já gerou uma operação de estoque com outro conteúdo.");
      return bySource.id as string;
    }
  }
  return null;
}

interface PostingContext {
  locationId: string;
  items: Map<string, any>;
  balances: Map<string, ItemBalanceState & { qtyReservedBalance: Dec }>;
  lotsByItem: Map<string, any[]>;
  lotQty: Map<string, Dec>;
  lotReservedActive: Map<string, Dec>;
  lotReservedBalance: Map<string, Dec>;
}

async function loadPostingContext(
  tx: Tx, ctx: Ctx, itemIds: string[],
): Promise<PostingContext> {
  const location = (await tx.query(
    `select id from public.stock_locations
     where company_id = $1 and is_default and deleted_at is null`,
    [ctx.companyId])).rows[0] as any;
  if (!location) throw new ApiError(409, "local_padrao_ausente",
    "Empresa sem local de estoque padrão.");
  const itemRows = (await tx.query(
    `select s.*, i.name as ingredient_name, i.density_g_per_ml,
            v.name as variant_name, p.name as product_name,
            ph.unit_cost_base as replacement_unit_cost
     from public.stock_items s
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join public.product_variants_operational v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     left join lateral (
       select h.unit_cost_base from public.ingredient_price_history h
       where h.company_id = s.company_id
         and h.ingredient_id = s.ingredient_id
         and h.deleted_at is null and h.valid_from <= now()
         and (h.valid_to is null or h.valid_to > now())
       order by h.valid_from desc, h.created_at desc limit 1
     ) ph on true
     where s.company_id = $1 and s.id = any($2::uuid[])
       and s.deleted_at is null`,
    [ctx.companyId, itemIds])).rows as any[];
  const items = new Map(itemRows.map((r) => [r.id, r]));
  for (const id of itemIds) {
    if (!items.has(id)) throw new ApiError(404, "item_nao_encontrado",
      "Item de estoque não encontrado nesta empresa.");
  }
  const balanceRows = (await tx.query(
    `select * from public.stock_item_balances_operational
     where company_id = $1 and stock_item_id = any($2::uuid[])
       and location_id = $3`,
    [ctx.companyId, itemIds, location.id])).rows as any[];
  const balances = new Map<string, ItemBalanceState
    & { qtyReservedBalance: Dec }>();
  for (const id of itemIds) {
    const row = balanceRows.find((b) => b.stock_item_id === id);
    balances.set(id, {
      qtyOnHand: dec(row?.qty_on_hand),
      totalValue: dec(row?.total_value),
      averageUnitCost: dec(row?.average_unit_cost),
      qtyReservedBalance: dec(row?.qty_reserved),
    });
  }
  const lotRows = (await tx.query(
    `select l.*, coalesce(b.qty_on_hand, 0) as qty_on_hand,
            coalesce(b.qty_reserved, 0) as qty_reserved_balance,
            coalesce(r.reserved, 0) as qty_reserved
     from public.stock_lots_operational l
     left join public.stock_lot_balances b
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
     where l.company_id = $1 and l.stock_item_id = any($2::uuid[])
       and l.location_id = $3`,
    [ctx.companyId, itemIds, location.id])).rows as any[];
  const lotsByItem = new Map<string, any[]>();
  const lotQty = new Map<string, Dec>();
  const lotReservedActive = new Map<string, Dec>();
  const lotReservedBalance = new Map<string, Dec>();
  for (const lot of lotRows) {
    const list = lotsByItem.get(lot.stock_item_id) ?? [];
    list.push(lot);
    lotsByItem.set(lot.stock_item_id, list);
    lotQty.set(lot.id, dec(lot.qty_on_hand));
    lotReservedActive.set(lot.id, dec(lot.qty_reserved));
    lotReservedBalance.set(lot.id, dec(lot.qty_reserved_balance));
  }
  return { locationId: location.id, items, balances, lotsByItem,
           lotQty, lotReservedActive, lotReservedBalance };
}

async function persistPrepared(
  tx: Tx, ctx: Ctx,
  base: {
    operationKind: StockOperationKind;
    idempotencyKey: string;
    payloadHash: string;
    sourceType?: string | null;
    sourceId?: string | null;
    sourceKind?: string | null;
    reversalOfId?: string | null;
    reasonCode?: string | null;
    reasonNotes?: string | null;
    negativeAuthorized: boolean;
    occurredAt: string;
  },
  prepared: PreparedLine[],
  plannedLots: PlannedLot[],
  pc: PostingContext,
) {
  const touchedItems = [...new Set(prepared.map((l) => l.stockItemId))];
  const lotBalanceKeys = [...new Set(prepared.map(
    (l) => l.lotId ?? l.lotTempKey as string))];
  const payload = {
    companyId: ctx.companyId,
    operationKind: base.operationKind,
    idempotencyKey: base.idempotencyKey,
    payloadHash: base.payloadHash,
    sourceType: base.sourceType ?? null,
    sourceId: base.sourceId ?? null,
    sourceKind: base.sourceKind ?? null,
    reversalOfId: base.reversalOfId ?? null,
    reasonCode: base.reasonCode ?? null,
    reasonNotes: base.reasonNotes ?? null,
    negativeAuthorized: base.negativeAuthorized,
    occurredAt: base.occurredAt,
    lots: plannedLots.map((lot) => ({
      tempKey: lot.tempKey,
      stockItemId: lot.stockItemId,
      locationId: lot.locationId,
      lotCode: lot.lotCode,
      isImplicitDefault: lot.isImplicitDefault,
      supplierId: lot.supplierId,
      receivedAt: lot.receivedAt,
      manufacturedAt: lot.manufacturedAt,
      expiresAt: lot.expiresAt,
      initialQty: qty6(lot.initialQty),
      acquisitionUnitCost: cost10(lot.acquisitionUnitCost),
      status: "ativo",
    })),
    lines: prepared.map((l, index) => ({
      lineNumber: index + 1,
      stockItemId: l.stockItemId,
      lotId: l.lotId,
      lotTempKey: l.lotTempKey,
      locationId: l.locationId,
      qtyDelta: qty6(l.qtyDelta),
      unitCost: cost10(l.unitCost),
      totalCost: qty6(l.totalCost),
      balanceQtyAfter: qty6(l.balanceQtyAfter),
      lotBalanceQtyAfter: qty6(l.lotBalanceQtyAfter),
      averageCostBefore: cost10(l.averageBefore),
      averageCostAfter: cost10(l.averageAfter),
    })),
    lotBalances: lotBalanceKeys.map((key) => {
      const line = prepared.find(
        (l) => (l.lotId ?? l.lotTempKey) === key) as PreparedLine;
      return {
        lotId: line.lotId,
        lotTempKey: line.lotTempKey,
        stockItemId: line.stockItemId,
        locationId: line.locationId,
        qtyOnHand: qty6(pc.lotQty.get(key) ?? Dec.zero()),
        qtyReserved: qty6(pc.lotReservedBalance.get(key) ?? Dec.zero()),
      };
    }),
    itemBalances: touchedItems.map((itemId) => {
      const balance = pc.balances.get(itemId) as ItemBalanceState
        & { qtyReservedBalance: Dec };
      return {
        stockItemId: itemId,
        locationId: pc.locationId,
        qtyOnHand: qty6(balance.qtyOnHand),
        qtyReserved: qty6(balance.qtyReservedBalance),
        averageUnitCost: cost10(balance.averageUnitCost),
        totalValue: qty6(balance.totalValue),
      };
    }),
    auditSummary: {
      operationKind: base.operationKind,
      reasonCode: base.reasonCode ?? null,
      negativeAuthorized: base.negativeAuthorized,
      lines: prepared.map((l, index) => ({
      lineNumber: index + 1,
        stockItemId: l.stockItemId,
        qtyDelta: qty6(l.qtyDelta),
        unitCost: cost10(l.unitCost),
        totalCost: qty6(l.totalCost),
      })),
    },
  };
  const result = (await tx.query<{ result: any }>(
    `select app.post_stock_operation($1::jsonb) as result`,
    [JSON.stringify(payload)])).rows[0].result;
  return result as { operationId: string; deduplicated: boolean };
}

/** Aplica uma sub-linha ao estado em memória e devolve a linha pronta. */
function applySubLine(
  pc: PostingContext, stockItemId: string, lotKey: string,
  qtyDelta: Dec, unitCost: Dec,
): PreparedLine {
  const balance = pc.balances.get(stockItemId) as ItemBalanceState
    & { qtyReservedBalance: Dec };
  const valuation = applyMovementToBalance(balance, qtyDelta, unitCost);
  balance.qtyOnHand = valuation.balance.qtyOnHand;
  balance.totalValue = valuation.balance.totalValue;
  balance.averageUnitCost = valuation.balance.averageUnitCost;
  const lotAfter = (pc.lotQty.get(lotKey) ?? Dec.zero()).add(qtyDelta);
  pc.lotQty.set(lotKey, lotAfter);
  const isTemp = lotKey.startsWith("tmp:");
  return {
    stockItemId,
    lotId: isTemp ? null : lotKey,
    lotTempKey: isTemp ? lotKey : null,
    locationId: pc.locationId,
    qtyDelta, unitCost,
    totalCost: valuation.totalCost,
    balanceQtyAfter: balance.qtyOnHand,
    lotBalanceQtyAfter: lotAfter,
    averageBefore: valuation.averageBefore,
    averageAfter: valuation.averageAfter,
  };
}

/**
 * Posta uma operação de estoque (função única do servidor).
 * Tipos manuais da etapa 1 e tipos internos futuros (consumo, venda,
 * recebimento) usam o mesmo caminho; a API restringe os manuais.
 */
export async function postStockOperation(
  db: Database, ctx: Ctx, input: PostOperationInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId,
      (tx) => postStockOperationTx(tx, ctx, input));
  } catch (e) { mapStockDbError(e); }
}

/**
 * Núcleo transacional da postagem: o chamador já está numa transação
 * (recebimento de compra posta entrada + pedido + histórico juntos).
 */
export async function postStockOperationTx(
  tx: Tx, ctx: Ctx, input: PostOperationInput,
) {
  {
    if (input.operationKind === "estorno"
      || input.operationKind === "transferencia") {
      throw new ApiError(400, "tipo_operacao_invalido",
        input.operationKind === "estorno"
          ? "Estorno usa o fluxo próprio de estorno."
          : "Transferência entre locais está fora do escopo desta fase.");
    }
    if (!input.lines?.length)
      throw new ApiError(400, "operacao_sem_linhas",
        "Informe ao menos um item.");
    const needsReason = ADMIN_KINDS.has(input.operationKind)
      || input.operationKind === "entrada_manual"
      || input.operationKind === "saida_manual";
    if (needsReason && !input.reasonCode?.trim())
      throw new ApiError(400, "motivo_obrigatorio",
        "Informe o motivo codificado da movimentação.");
    if (input.authorizeNegative && !input.reasonNotes?.trim())
      throw new ApiError(400, "motivo_obrigatorio",
        "Saldo negativo autorizado exige motivo detalhado.");
    const occurredAt = input.occurredAt
      ? new Date(input.occurredAt) : new Date();
    if (Number.isNaN(occurredAt.getTime())
      || occurredAt.getTime() > Date.now() + 86_400_000)
      throw new ApiError(400, "data_invalida",
        "Data da movimentação inválida ou futura.");
    const today = dateOf(occurredAt);
    const hash = hashPayload({
      operationKind: input.operationKind,
      reasonCode: input.reasonCode ?? null,
      reasonNotes: input.reasonNotes ?? null,
      sourceType: input.sourceType ?? null,
      sourceId: input.sourceId ?? null,
      sourceKind: input.sourceKind ?? null,
      occurredAt: input.occurredAt ?? null,
      authorizeNegative: !!input.authorizeNegative,
      lines: input.lines.map((l) => ({
        stockItemId: l.stockItemId, qty: l.qty ?? null,
        qtyDelta: l.qtyDelta ?? null, unitCode: l.unitCode ?? null,
        unitCost: l.unitCost ?? null, lotId: l.lotId ?? null,
        lotCode: l.lotCode ?? null, expiresAt: l.expiresAt ?? null,
        manufacturedAt: l.manufacturedAt ?? null,
        supplierId: l.supplierId ?? null,
      })),
    });

    return await (async () => {
      const role = await roleOf(tx, ctx);
      if (ADMIN_KINDS.has(input.operationKind)
        || input.authorizeNegative) requireAdmin(role);
      else if (role === "viewer")
        throw new ApiError(403, "somente_leitura",
          "Seu papel é somente leitura.");

      await advisoryLock(tx,
        `stock-op:${ctx.companyId}:${input.idempotencyKey}`);
      const existingId = await existingOperation(
        tx, ctx, input.idempotencyKey, hash,
        { type: input.sourceType, id: input.sourceId,
          kind: input.sourceKind });
      if (existingId) {
        if (["perda", "vencimento", "ajuste_inventario"]
          .includes(input.operationKind)) {
          await integrateStockOperationTx(tx, ctx, existingId,
            { now: occurredAt });
        }
        const existing = await operationDetailTx(tx, ctx, existingId);
        if (!existing) throw new ApiError(404, "nao_encontrado");
        return { ...existing, deduplicated: true };
      }

      const itemIds = [...new Set(input.lines.map((l) => l.stockItemId))]
        .sort();
      for (const id of itemIds)
        await advisoryLock(tx, `stock-item:${ctx.companyId}:${id}`);
      const pc = await loadPostingContext(tx, ctx, itemIds);

      const prepared: PreparedLine[] = [];
      const plannedLots: PlannedLot[] = [];
      let tempSeq = 0;
      let negativeAuthorized = false;

      const lotStatesOf = (itemId: string): LotState[] => {
        const states: LotState[] = (pc.lotsByItem.get(itemId) ?? [])
          .map((lot) => ({
            id: lot.id, lotCode: lot.lot_code, status: lot.status,
            expiresAt: dateOnlyStr(lot.expires_at),
            receivedAt: new Date(lot.received_at).toISOString(),
            qtyOnHand: (pc.lotQty.get(lot.id) ?? Dec.zero()).toString(),
            qtyReserved: (pc.lotReservedActive.get(lot.id)
              ?? Dec.zero()).toString(),
          }));
        for (const planned of plannedLots) {
          if (planned.stockItemId !== itemId) continue;
          states.push({
            id: planned.tempKey, lotCode: planned.lotCode,
            status: "ativo", expiresAt: planned.expiresAt,
            receivedAt: planned.receivedAt,
            qtyOnHand: (pc.lotQty.get(planned.tempKey)
              ?? Dec.zero()).toString(),
            qtyReserved: "0",
          });
        }
        return states;
      };

      const implicitLotKey = (
        itemId: string, initialQty: Dec, unitCost: Dec,
      ): string => {
        const existing = (pc.lotsByItem.get(itemId) ?? [])
          .find((l) => l.is_implicit_default);
        if (existing) return existing.id;
        const planned = plannedLots.find(
          (l) => l.stockItemId === itemId && l.isImplicitDefault);
        if (planned) return planned.tempKey;
        const tempKey = `tmp:${++tempSeq}`;
        plannedLots.push({
          tempKey, stockItemId: itemId, locationId: pc.locationId,
          lotCode: null, isImplicitDefault: true, supplierId: null,
          receivedAt: occurredAt.toISOString(), manufacturedAt: null,
          expiresAt: null, initialQty, acquisitionUnitCost: unitCost,
        });
        pc.lotQty.set(tempKey, Dec.zero());
        return tempKey;
      };

      // Ordem determinística de processamento (trava e saldos).
      const orderedLines = [...input.lines].sort((a, b) =>
        a.stockItemId < b.stockItemId ? -1
          : a.stockItemId > b.stockItemId ? 1 : 0);

      for (const line of orderedLines) {
        const item = pc.items.get(line.stockItemId);
        const name = itemName(item);
        if (!item.is_active)
          throw new ApiError(409, "item_inativo",
            `Item inativo não movimenta estoque: ${name}.`);
        if (!item.track_stock)
          throw new ApiError(409, "item_sem_controle_estoque",
            `Item sem controle de estoque ativado: ${name}. Ative na política do item (owner/admin).`);
        const unitCode = (line.unitCode
          ?? item.base_unit_code) as UnitCode;
        const density = item.density_g_per_ml === null
          ? null : String(item.density_g_per_ml);
        const convert = (qty: number | string | Dec) => {
          try {
            return convertQtyDec(qty, unitCode,
              item.base_unit_code as UnitCode, density);
          } catch {
            throw new ApiError(400, "conversao_invalida",
              `Conversão inválida para ${name}: entre massa e volume, informe a densidade (g/ml) no cadastro.`);
          }
        };

        const isAdjustment = input.operationKind === "ajuste_inventario";
        let delta: Dec;
        let informedQty: Dec;
        if (isAdjustment) {
          if (line.qtyDelta === undefined
            || Dec.from(line.qtyDelta).isZero())
            throw new ApiError(400, "dados_invalidos",
              "Ajuste exige qtyDelta com sinal (positivo entra, negativo sai).");
          informedQty = Dec.from(line.qtyDelta).abs();
          const magnitude = convert(informedQty);
          delta = Dec.from(line.qtyDelta).isPositive()
            ? magnitude : magnitude.neg();
        } else {
          if (line.qty === undefined
            || !Dec.from(line.qty).isPositive())
            throw new ApiError(400, "dados_invalidos",
              "Informe a quantidade positiva da movimentação.");
          informedQty = Dec.from(line.qty);
          const magnitude = convert(informedQty);
          delta = ENTRY_KINDS.has(input.operationKind)
            ? magnitude : magnitude.neg();
        }
        if (delta.isZero())
          throw new ApiError(400, "quantidade_invalida",
            "Quantidade convertida zerou na unidade base.");

        if (delta.isPositive()) {
          // ---- entrada / ajuste para mais
          const balance = pc.balances.get(line.stockItemId) as
            ItemBalanceState & { qtyReservedBalance: Dec };
          let unitCostBase: Dec;
          if (isAdjustment && balance.qtyOnHand.isPositive()) {
            unitCostBase = balance.averageUnitCost;
          } else if (line.unitCost !== null
            && line.unitCost !== undefined) {
            unitCostBase = Dec.from(line.unitCost)
              .mul(informedQty).div(delta);
          } else if (isAdjustment) {
            unitCostBase = balance.averageUnitCost;
          } else if (item.replacement_unit_cost !== null) {
            unitCostBase = dec(item.replacement_unit_cost);
          } else {
            unitCostBase = balance.averageUnitCost;
          }
          if (unitCostBase.isZero() && !isAdjustment
            && !input.reasonNotes?.trim())
            throw new ApiError(400, "custo_zero_exige_motivo",
              `Entrada com custo zero (${name}) exige motivo detalhado (doação/amostra).`);

          let lotKey: string;
          if (line.lotId) {
            const lot = (pc.lotsByItem.get(line.stockItemId) ?? [])
              .find((l) => l.id === line.lotId);
            if (!lot) throw new ApiError(404, "lote_nao_encontrado",
              `Lote não encontrado para ${name} nesta empresa.`);
            lotKey = lot.id;
          } else if (line.lotCode || line.expiresAt
            || item.lot_tracking === "obrigatorio") {
            if (item.lot_tracking === "nenhum")
              throw new ApiError(400, "politica_lote",
                `${name} não controla lote: não informe código/validade.`);
            if (item.lot_tracking === "obrigatorio"
              && (!line.lotCode || !line.expiresAt))
              throw new ApiError(400, "lote_obrigatorio",
                `${name} exige código do lote e validade na entrada.`);
            const existing = line.lotCode
              ? (pc.lotsByItem.get(line.stockItemId) ?? [])
                  .find((l) => l.lot_code === line.lotCode)
              : undefined;
            const planned = line.lotCode
              ? plannedLots.find((l) => l.stockItemId === line.stockItemId
                  && l.lotCode === line.lotCode)
              : undefined;
            if (existing) {
              const existingExpiry = dateOnlyStr(existing.expires_at);
              if (line.expiresAt && existingExpiry
                && line.expiresAt !== existingExpiry)
                throw new ApiError(409, "lote_divergente",
                  `Lote ${line.lotCode} já existe com validade ${existingExpiry}.`);
              if (line.supplierId && existing.supplier_id
                && line.supplierId !== existing.supplier_id)
                throw new ApiError(409, "lote_divergente",
                  `Lote ${line.lotCode} já existe de outro fornecedor.`);
              lotKey = existing.id;
            } else if (planned) {
              lotKey = planned.tempKey;
            } else {
              const tempKey = `tmp:${++tempSeq}`;
              plannedLots.push({
                tempKey, stockItemId: line.stockItemId,
                locationId: pc.locationId,
                lotCode: line.lotCode ?? null, isImplicitDefault: false,
                supplierId: line.supplierId ?? null,
                receivedAt: occurredAt.toISOString(),
                manufacturedAt: line.manufacturedAt ?? null,
                expiresAt: line.expiresAt ?? null,
                initialQty: delta, acquisitionUnitCost: unitCostBase,
              });
              pc.lotQty.set(tempKey, Dec.zero());
              lotKey = tempKey;
            }
          } else {
            lotKey = implicitLotKey(line.stockItemId, delta, unitCostBase);
          }
          prepared.push(applySubLine(
            pc, line.stockItemId, lotKey, delta, unitCostBase));
        } else {
          // ---- saída / perda / vencimento / ajuste para menos
          const mode: AllocationMode =
            input.operationKind === "vencimento" ? "vencimento"
            : input.operationKind === "perda" || isAdjustment
              ? "descarte" : "consumo";
          const states = lotStatesOf(line.stockItemId);
          if (line.lotId
            && !states.some((s) => s.id === line.lotId))
            throw new ApiError(404, "lote_nao_encontrado",
              `Lote não encontrado para ${name} nesta empresa.`);
          const needed = delta.neg();
          const { allocations, shortage } = allocateFefo(
            states, needed,
            { today, mode, manualLotId: line.lotId ?? null });
          const balance = pc.balances.get(line.stockItemId) as
            ItemBalanceState & { qtyReservedBalance: Dec };
          const unitCost = balance.averageUnitCost;
          for (const allocation of allocations) {
            prepared.push(applySubLine(pc, line.stockItemId,
              allocation.lotId, allocation.qty.neg(), unitCost));
          }
          if (shortage.isPositive()) {
            if (!input.authorizeNegative) {
              const available = needed.sub(shortage);
              throw new ApiError(409, "saldo_insuficiente",
                `Saldo disponível insuficiente de ${name}: necessário ${needed} ${item.base_unit_code}, disponível ${available} ${item.base_unit_code} (lote vencido/quarentena/reservado não conta).`,
                { stockItemId: line.stockItemId, itemName: name,
                  needed: needed.toString(),
                  available: available.toString(),
                  shortage: shortage.toString(),
                  baseUnitCode: item.base_unit_code });
            }
            if (!item.allow_negative)
              throw new ApiError(409, "negativo_nao_permitido_politica",
                `Política de ${name} não permite saldo negativo. Ative na política do item (owner/admin) ou reduza a quantidade.`);
            negativeAuthorized = true;
            const remainderLot = line.lotId
              ?? allocations[allocations.length - 1]?.lotId
              ?? implicitLotKey(line.stockItemId, Dec.zero(), unitCost);
            prepared.push(applySubLine(pc, line.stockItemId,
              remainderLot, shortage.neg(), unitCost));
          }
        }
      }

      const result = await persistPrepared(tx, ctx, {
        operationKind: input.operationKind,
        idempotencyKey: input.idempotencyKey,
        payloadHash: hash,
        sourceType: input.sourceType ?? null,
        sourceId: input.sourceId ?? null,
        sourceKind: input.sourceKind ?? null,
        reasonCode: input.reasonCode ?? null,
        reasonNotes: input.reasonNotes ?? null,
        negativeAuthorized,
        occurredAt: occurredAt.toISOString(),
      }, prepared, plannedLots, pc);
      if (["perda", "vencimento", "ajuste_inventario"]
        .includes(input.operationKind)) {
        await integrateStockOperationTx(
          tx, ctx, result.operationId, { now: occurredAt });
      }
      const detail = await operationDetailTx(tx, ctx, result.operationId);
      if (!detail) throw new ApiError(500, "postagem_sem_retorno");
      return { ...detail, deduplicated: result.deduplicated };
    })();
  }
}

/**
 * Estorno auditável: operação inversa nos mesmos lotes/custos, motivo
 * obrigatório, só owner/admin, uma única vez. Estorno de entrada já
 * consumida é bloqueado com explicação (nunca negativo escondido).
 */
export async function reverseStockOperation(
  db: Database, ctx: Ctx, operationId: string,
  input: { idempotencyKey: string; reasonCode: string;
           reasonNotes?: string | null },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId,
      (tx) => reverseStockOperationTx(tx, ctx, operationId, input));
  } catch (e) { mapStockDbError(e); }
}

/** Núcleo transacional do estorno (estorno de recebimento). */
export async function reverseStockOperationTx(
  tx: Tx, ctx: Ctx, operationId: string,
  input: { idempotencyKey: string; reasonCode: string;
           reasonNotes?: string | null },
) {
  {
    if (!input.reasonCode?.trim())
      throw new ApiError(400, "motivo_obrigatorio",
        "Estorno exige motivo codificado.");
    const hash = hashPayload({
      reversalOfId: operationId,
      reasonCode: input.reasonCode,
      reasonNotes: input.reasonNotes ?? null,
    });
    return await (async () => {
      requireAdmin(await roleOf(tx, ctx));
      await advisoryLock(tx,
        `stock-op:${ctx.companyId}:${input.idempotencyKey}`);
      const existingId = await existingOperation(
        tx, ctx, input.idempotencyKey, hash);
      if (existingId) {
        await integrateStockOperationReversalTx(tx, ctx, existingId);
        const existing = await operationDetailTx(tx, ctx, existingId);
        if (!existing) throw new ApiError(404, "nao_encontrado");
        return { ...existing, deduplicated: true };
      }
      const original = (await tx.query(
        `select * from public.stock_operations_operational
         where company_id = $1 and id = $2`,
        [ctx.companyId, operationId])).rows[0] as any;
      if (!original) throw new ApiError(404, "nao_encontrado");
      if (original.operation_kind === "estorno")
        throw new ApiError(409, "estorno_invalido",
          "Estorno não se estorna: corrija com uma nova operação.");
      if (original.status !== "postada")
        throw new ApiError(409, "estorno_invalido",
          "Operação já estornada.");
      const originalLines = (await tx.query(
        `select * from public.stock_movement_lines_operational
         where company_id = $1 and operation_id = $2
         order by stock_item_id, created_at, id`,
        [ctx.companyId, operationId])).rows as any[];
      const itemIds = [...new Set(
        originalLines.map((l) => l.stock_item_id))].sort();
      for (const id of itemIds)
        await advisoryLock(tx, `stock-item:${ctx.companyId}:${id}`);
      const pc = await loadPostingContext(tx, ctx, itemIds);

      const prepared: PreparedLine[] = [];
      for (const line of originalLines) {
        const delta = dec(line.qty_delta).neg();
        if (delta.isNegative()) {
          const lotQty = pc.lotQty.get(line.lot_id) ?? Dec.zero();
          const reserved = pc.lotReservedActive.get(line.lot_id)
            ?? Dec.zero();
          if (lotQty.add(delta).isNegative()
            || lotQty.add(delta).cmp(reserved) < 0) {
            const item = pc.items.get(line.stock_item_id);
            throw new ApiError(409, "estorno_sem_saldo",
              `Estorno bloqueado: o lote de ${itemName(item)} já foi consumido/reservado (saldo do lote ${lotQty} ${item.base_unit_code}, estorno removeria ${delta.neg()}). Faça ajuste auditado do restante, se for o caso.`,
              { stockItemId: line.stock_item_id, lotId: line.lot_id,
                lotQty: lotQty.toString(),
                reversalQty: delta.neg().toString() });
          }
        }
        prepared.push(applySubLine(pc, line.stock_item_id, line.lot_id,
          delta, dec(line.unit_cost)));
      }
      const result = await persistPrepared(tx, ctx, {
        operationKind: "estorno",
        idempotencyKey: input.idempotencyKey,
        payloadHash: hash,
        reversalOfId: operationId,
        reasonCode: input.reasonCode,
        reasonNotes: input.reasonNotes ?? null,
        negativeAuthorized: false,
        occurredAt: new Date().toISOString(),
      }, prepared, [], pc);
      await integrateStockOperationReversalTx(
        tx, ctx, result.operationId);
      const detail = await operationDetailTx(tx, ctx, result.operationId);
      if (!detail) throw new ApiError(500, "postagem_sem_retorno");
      return { ...detail, deduplicated: result.deduplicated };
    })();
  }
}
