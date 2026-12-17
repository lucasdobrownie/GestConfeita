/**
 * Ordens de produção (Fase 6, etapas 2–4; plano §2.1, §2.2,
 * §2.4, §3.2–§3.7, §4 etapas 2–3, §4.1).
 *
 * - Ordem/fornada executável a partir de demandas vigentes:
 *   individual, agrupada só entre itens realmente iguais (mesma
 *   grouping_key estrita, sem personalização, janela compatível)
 *   ou dividida em fornadas. Lote exato por padrão; arredondar
 *   para o incremento gera excedente explícito com destino.
 * - Checklist copiado como snapshot do modelo aplicável ou das
 *   seções da ficha congelada; personalizado/sem ficha vira tarefa
 *   manual com checklist genérico, sem ingredientes inventados.
 * - Iniciar ordem/etapa move a encomenda para em_producao;
 *   concluir registra quantidade boa/perdida por alocação e fecha
 *   a demanda quando a boa atinge o necessário. O `pronto` da
 *   encomenda é ação separada atrás do gate (production.ts).
 * - Etapa 3 (production-materials.ts): concluir consome a parcela
 *   da reserva existente de cada encomenda (sem segunda reserva;
 *   o `pronto` baixa só o restante), excedente/manual entram como
 *   produto acabado e a produção manual para estoque tem reserva
 *   própria. Etapa 4 (production-incidents.ts): perda na conclusão
 *   vira ocorrência, cancelar iniciada exige/registra disposição
 *   do WIP e a sincronização reconcilia as notificações internas.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  CHECKLIST_STEP_KIND_LABEL, PRODUCTION_ORDER_STATUS_LABEL,
  PRODUCTION_STEP_STATUS_LABEL, PRODUCTION_SURPLUS_STATUS_LABEL,
  PRODUCTION_WARNING_LABEL, demandRecipeMath,
  RECIPE_SECTION_STEP_KIND, capacityLoad, elapsedSeconds,
  groupingCompatibility, isProductionOrderOverdue,
  orderEstimatedMinutes, productionBatchPlan,
  splitQuantityIntoBatches,
} from "@/lib/domain/production";
import {
  addDaysToDateKey, dateKeyInTimezone, diffDateKeys,
  documentNumberLabel, yearInTimezone,
} from "@/lib/domain/sales";
import {
  ApiError, type ProductionAgendaQuery,
  type ProductionManualOrderInput,
  type ProductionOrderActionInput,
  type ProductionOrderCreateInput,
  type ProductionOrderPatchInput,
  type ProductionOrdersQuery, type ProductionStepActionInput,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  capacityDaysMapTx, companyTimezoneTx,
  insertProductionEventTx, insertProductionOrderEventTx,
  mapProductionDbError, productionSettingsTx,
  recalculateProductionOrderTx, shapeDemand, syncProductionDemands,
  type ProductionOpts,
} from "@/lib/repositories/production";
import {
  computeOrderMaterialsTx, consumeProductionConclusionTx,
  orderMaterialsDetailTx, ownReservationTx,
  refreshProductionMaterialRequirementsTx, topUpOwnReservationTx,
} from "@/lib/repositories/production-materials";
import { releaseStockReservationTx }
  from "@/lib/repositories/stock-contract";
import {
  dispositionContextTx, dispositionProductionOrderTx,
  shapeProductionIncident, syncProductionNotificationsTx,
} from "@/lib/repositories/production-incidents";
import {
  PRODUCTION_DISPOSITION_STATUS_LABEL,
} from "@/lib/domain/production";
import { integrateProductionLossesTx }
  from "@/lib/repositories/finance-integrations";

const nowOf = (opts?: ProductionOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : String(v));
const dateOnly = (v: any) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const timeOnly = (v: any) => (v === null || v === undefined
  ? null : String(v).slice(0, 5));
const num = (v: any) => (v === null || v === undefined
  ? null : Number(v));
const dec = (v: any) => Dec.from(String(v ?? 0));
const EPS = Dec.from("0.000001");
const OPEN_ORDER_STATUSES = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
  "em_andamento", "pausada", "bloqueada",
];
const NOT_STARTED = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
];

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) =>
    `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
const payloadHash = (value: unknown) => createHash("sha256")
  .update(stableStringify(value)).digest("hex");

// ------------------------------------------------------------ shapes
export function shapeProductionOrder(
  r: any, now: Date, timezone: string,
) {
  const warnings: string[] = [...(r.warnings ?? [])];
  if (!r.assignee_user_id && OPEN_ORDER_STATUSES.includes(r.status)
    && !warnings.includes("sem_responsavel")) {
    warnings.push("sem_responsavel");
  }
  return {
    id: r.id,
    orderNumber: r.order_number, orderYear: r.order_year,
    label: `PRO-${r.order_year}-`
      + String(r.order_number).padStart(4, "0"),
    kind: r.kind, mode: r.mode, status: r.status,
    statusLabel: PRODUCTION_ORDER_STATUS_LABEL[
      r.status as keyof typeof PRODUCTION_ORDER_STATUS_LABEL]
      ?? r.status,
    name: r.name_snapshot,
    variantName: r.variant_name_snapshot ?? null,
    flavorName: r.flavor_name_snapshot ?? null,
    sizeLabel: r.size_label_snapshot ?? null,
    description: r.description_snapshot ?? null,
    customization: r.customization_snapshot ?? null,
    notes: r.notes_snapshot ?? null,
    productId: r.product_id ?? null,
    productVariantId: r.product_variant_id ?? null,
    flavorId: r.flavor_id ?? null,
    recipeId: r.recipe_id ?? null,
    recipeVersionId: r.recipe_version_id ?? null,
    groupingKey: r.grouping_key ?? null,
    commercialUnit: r.commercial_unit,
    qtyAllocatedTotal: Number(r.qty_allocated_total),
    qtyPlanned: Number(r.qty_planned),
    surplusQty: Number(r.surplus_qty),
    surplusDestination: r.surplus_destination,
    surplusStatus: r.surplus_status,
    surplusStatusLabel: PRODUCTION_SURPLUS_STATUS_LABEL[
      r.surplus_status] ?? r.surplus_status,
    ownReservationId: r.own_reservation_id ?? null,
    parentOrderId: r.parent_order_id ?? null,
    dispositionStatus: r.disposition_status ?? "nenhuma",
    dispositionStatusLabel:
      PRODUCTION_DISPOSITION_STATUS_LABEL[
        r.disposition_status ?? "nenhuma"]
      ?? r.disposition_status,
    dispositionAt: iso(r.disposition_at),
    dispositionBy: r.disposition_by ?? null,
    qtyCompletedGood: Number(r.qty_completed_good),
    surplusQtyGood: Number(r.surplus_qty_good),
    qtyLost: Number(r.qty_lost),
    exactRecipeBatches: num(r.exact_recipe_batches),
    plannedRecipeBatches: num(r.planned_recipe_batches),
    batchIncrement: r.batch_increment,
    batchIndex: r.batch_index, batchTotal: r.batch_total,
    plannedDate: dateOnly(r.planned_date),
    plannedStartTime: timeOnly(r.planned_start_time),
    plannedEndTime: timeOnly(r.planned_end_time),
    dueAt: iso(r.due_at),
    priorityScore: r.priority_score,
    manualPriorityAdjustment: r.manual_priority_adjustment,
    priorityEffective: r.priority_score
      + r.manual_priority_adjustment,
    assigneeUserId: r.assignee_user_id ?? null,
    assigneeName: r.assignee_name ?? null,
    checklistTemplateId: r.checklist_template_id ?? null,
    checklistTemplateName: r.checklist_template_name ?? null,
    checklistSource: r.checklist_source,
    requireChecklist: r.require_checklist,
    estimatedActiveMinutes: num(r.estimated_active_minutes),
    estimatedPassiveMinutes: num(r.estimated_passive_minutes),
    warnings,
    warningLabels: warnings.map(
      (w) => PRODUCTION_WARNING_LABEL[w] ?? w),
    isOverdue: isProductionOrderOverdue({
      status: r.status, plannedDate: dateOnly(r.planned_date),
      dueAt: r.due_at, now, timezone,
    }),
    blockReason: r.block_reason ?? null,
    cancelReason: r.cancel_reason ?? null,
    startedAt: iso(r.started_at),
    startedUnknown: r.started_unknown,
    pausedAt: iso(r.paused_at),
    pausedSeconds: r.paused_seconds,
    completedAt: iso(r.completed_at),
    completedBy: r.completed_by ?? null,
    cancelledAt: iso(r.cancelled_at),
    durationSeconds: num(r.duration_seconds),
    allocationCount: Number(r.allocation_count ?? 0),
    salesOrderCount: Number(r.sales_order_count ?? 0),
    stepCount: Number(r.step_count ?? 0),
    stepDoneCount: Number(r.step_done_count ?? 0),
    requiredStepPendingCount:
      Number(r.required_step_pending_count ?? 0),
    checklistProgressPct: Number(r.step_count ?? 0) > 0
      ? Math.round(Number(r.step_done_count ?? 0)
        / Number(r.step_count) * 100)
      : null,
    version: r.version,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const ORDER_SELECT = `
  select o.*, p.display_name as assignee_name,
    t.name as checklist_template_name,
    (select count(*)::int from public.production_order_allocations a
      where a.company_id=o.company_id
        and a.production_order_id=o.id
        and a.status in ('planejada','em_producao','concluida'))
      as allocation_count,
    (select count(distinct a.sales_order_id)::int
      from public.production_order_allocations a
      where a.company_id=o.company_id
        and a.production_order_id=o.id
        and a.status in ('planejada','em_producao','concluida'))
      as sales_order_count,
    (select count(*)::int from public.production_steps s
      where s.company_id=o.company_id
        and s.production_order_id=o.id) as step_count,
    (select count(*)::int from public.production_steps s
      where s.company_id=o.company_id
        and s.production_order_id=o.id
        and s.status in ('concluida','ignorada')) as step_done_count,
    (select count(*)::int from public.production_steps s
      where s.company_id=o.company_id
        and s.production_order_id=o.id and s.is_required
        and s.status not in ('concluida','ignorada'))
      as required_step_pending_count
  from public.production_orders o
  left join public.profiles p on p.id=o.assignee_user_id
  left join public.production_checklist_templates t
    on t.company_id=o.company_id and t.id=o.checklist_template_id`;

async function orderRowTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `${ORDER_SELECT} where o.company_id=$1 and o.id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  return row;
}

function shapeAllocation(r: any, now: Date, timezone: string) {
  return {
    id: r.id, productionOrderId: r.production_order_id,
    demandId: r.demand_id,
    salesOrderId: r.sales_order_id ?? null,
    salesOrderItemId: r.sales_order_item_id ?? null,
    salesOrderLabel: r.order_number != null
      ? documentNumberLabel("encomenda", r.order_year, r.order_number)
      : null,
    salesOrderStatus: r.sales_order_status ?? null,
    customerName: r.customer_snapshot?.name
      ?? r.live_customer_name ?? null,
    scheduledStartAt: iso(r.scheduled_start_at),
    qtyAllocated: Number(r.qty_allocated),
    recipeBatchesAllocated: num(r.recipe_batches_allocated),
    qtyCompletedGood: Number(r.qty_completed_good),
    qtyLost: Number(r.qty_lost),
    qtyRemaining: Math.max(Number(r.qty_allocated)
      - Number(r.qty_completed_good) - Number(r.qty_lost), 0),
    status: r.status, cancelReason: r.cancel_reason ?? null,
    demand: null as any,
    version: r.version,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const ALLOCATION_SELECT = `
  select a.*, d.origin, d.parent_sales_order_item_id,
    d.demand_revision, d.generation_key, d.is_current,
    d.superseded_by_id, d.item_kind, d.mode, d.status as demand_status,
    d.product_id, d.product_variant_id, d.flavor_id, d.recipe_id,
    d.recipe_version_id, d.name_snapshot, d.variant_name_snapshot,
    d.flavor_name_snapshot, d.size_label_snapshot,
    d.description_snapshot, d.customization_snapshot,
    d.notes_snapshot, d.commercial_unit, d.qty_required,
    d.qty_allocated as demand_qty_allocated,
    d.qty_completed_good as demand_qty_completed_good,
    d.qty_lost as demand_qty_lost, d.qty_cancelled,
    d.recipe_scale_factor, d.recipe_yield_qty, d.variant_yield_qty,
    d.recipe_batches, d.estimated_active_minutes,
    d.estimated_passive_minutes, d.grouping_key, d.due_at,
    d.planned_date, d.priority_score, d.manual_priority_adjustment,
    d.warnings, d.block_reason, d.cancel_reason as demand_cancel_reason,
    d.started_at, d.started_unknown, d.completed_at, d.cancelled_at,
    d.version as demand_version, d.created_at as demand_created_at,
    d.updated_at as demand_updated_at,
    o.order_number, o.order_year, o.status as sales_order_status,
    o.scheduled_start_at, o.customer_snapshot,
    c.name as live_customer_name
  from public.production_order_allocations a
  join public.production_demands d
    on d.company_id=a.company_id and d.id=a.demand_id
  left join public.sales_orders_operational o
    on o.company_id=a.company_id and o.id=a.sales_order_id
  left join public.customers_operational c
    on c.company_id=o.company_id and c.id=o.customer_id`;

function shapeAllocationRow(r: any, now: Date, timezone: string) {
  return shapeAllocation(r, now, timezone);
}

function shapeStep(r: any, orderAssignee: any) {
  return {
    id: r.id, productionOrderId: r.production_order_id,
    templateStepId: r.template_step_id ?? null,
    recipeSectionId: r.recipe_section_id ?? null,
    title: r.title, instruction: r.instruction ?? null,
    stepKind: r.step_kind,
    stepKindLabel: CHECKLIST_STEP_KIND_LABEL[r.step_kind]
      ?? r.step_kind,
    isRequired: r.is_required, sortOrder: r.sort_order,
    assigneeUserId: r.assignee_user_id ?? null,
    assigneeName: r.assignee_name ?? null,
    effectiveAssigneeUserId: r.assignee_user_id
      ?? orderAssignee?.userId ?? null,
    effectiveAssigneeName: r.assignee_name
      ?? orderAssignee?.name ?? null,
    status: r.status,
    statusLabel: PRODUCTION_STEP_STATUS_LABEL[
      r.status as keyof typeof PRODUCTION_STEP_STATUS_LABEL]
      ?? r.status,
    estimatedActiveMinutes: num(r.estimated_active_minutes),
    estimatedPassiveMinutes: num(r.estimated_passive_minutes),
    startedAt: iso(r.started_at), pausedAt: iso(r.paused_at),
    pausedSeconds: r.paused_seconds,
    completedAt: iso(r.completed_at),
    completedBy: r.completed_by ?? null,
    completedByName: r.completed_by_name ?? null,
    ignoredBy: r.ignored_by ?? null,
    ignoreReason: r.ignore_reason ?? null,
    blockReason: r.block_reason ?? null,
    notes: r.notes ?? null,
    durationSeconds: num(r.duration_seconds),
    version: r.version,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const STEP_SELECT = `
  select s.*, p.display_name as assignee_name,
    cp.display_name as completed_by_name
  from public.production_steps s
  left join public.profiles p on p.id=s.assignee_user_id
  left join public.profiles cp on cp.id=s.completed_by`;

async function orderDetailTx(
  tx: Tx, ctx: Ctx, id: string, now: Date, timezone: string,
) {
  const row = await orderRowTx(tx, ctx, id);
  const allocationRows = (await tx.query(
    `${ALLOCATION_SELECT}
     where a.company_id=$1 and a.production_order_id=$2
     order by a.created_at`, [ctx.companyId, id])).rows as any[];
  const stepRows = (await tx.query(
    `${STEP_SELECT}
     where s.company_id=$1 and s.production_order_id=$2
     order by s.sort_order`, [ctx.companyId, id])).rows as any[];
  const events = (await tx.query(
    `select e.*, p.display_name as actor_name
     from public.production_events e
     left join public.profiles p on p.id=e.actor_user_id
     where e.company_id=$1 and e.production_order_id=$2
     order by e.created_at, e.id`, [ctx.companyId, id])).rows as any[];
  let recipe: any = null;
  if (row.recipe_id && row.recipe_version_id) {
    const version = (await tx.query(
      `select rv.*, r.name as recipe_name
       from public.recipe_versions_operational rv
       join public.recipes r
         on r.company_id=rv.company_id and r.id=rv.recipe_id
       where rv.company_id=$1 and rv.recipe_id=$2 and rv.id=$3`,
      [ctx.companyId, row.recipe_id, row.recipe_version_id]))
      .rows[0] as any;
    const sections = (await tx.query(
      `select * from public.recipe_sections
       where company_id=$1 and recipe_version_id=$2
       order by sort_order`, [ctx.companyId, row.recipe_version_id]))
      .rows as any[];
    if (version) {
      recipe = {
        id: version.recipe_id, versionId: version.id,
        name: version.recipe_name,
        versionNumber: version.version_number,
        yieldQty: Number(version.yield_qty),
        yieldUnitCode: version.yield_unit_code,
        yieldLabel: version.yield_label ?? null,
        prepMinutes: num(version.prep_minutes),
        ovenMinutes: num(version.oven_minutes),
        restMinutes: num(version.rest_minutes),
        instructions: version.instructions ?? null,
        notes: version.notes ?? null,
        sections: sections.map((s) => ({
          id: s.id, kind: s.kind, title: s.title,
          instructions: s.instructions ?? null,
          sortOrder: s.sort_order,
        })),
      };
    }
  }
  const orderAssignee = row.assignee_user_id
    ? { userId: row.assignee_user_id, name: row.assignee_name }
    : null;
  const materials = await orderMaterialsDetailTx(tx, ctx, id);
  const incidentRows = (await tx.query(
    `select i.*, o.order_number, o.order_year,
       g.order_number as generated_order_number,
       g.order_year as generated_order_year,
       so.order_number as sales_order_number,
       so.order_year as sales_order_year,
       p.display_name as actor_name
     from public.production_incidents i
     join public.production_orders o
       on o.company_id=i.company_id and o.id=i.production_order_id
     left join public.production_orders g
       on g.company_id=i.company_id and g.id=i.generated_order_id
     left join public.sales_orders_operational so
       on so.company_id=i.company_id and so.id=i.sales_order_id
     left join public.profiles p on p.id=i.created_by
     where i.company_id=$1 and i.production_order_id=$2
     order by i.created_at desc, i.id desc`,
    [ctx.companyId, id])).rows as any[];
  const disposition = await dispositionContextTx(tx, ctx, row);
  const childRows = (await tx.query(
    `${ORDER_SELECT}
     where o.company_id=$1 and o.parent_order_id=$2
     order by o.created_at`, [ctx.companyId, id])).rows as any[];
  const parentRow = row.parent_order_id
    ? (await tx.query(
      `${ORDER_SELECT} where o.company_id=$1 and o.id=$2`,
      [ctx.companyId, row.parent_order_id])).rows[0] as any
    : null;
  return {
    incidents: incidentRows.map(shapeProductionIncident),
    disposition,
    childOrders: childRows.map(
      (r) => shapeProductionOrder(r, now, timezone)),
    parentOrder: parentRow
      ? shapeProductionOrder(parentRow, now, timezone) : null,
    materials,
    materialConsumptions: materials.consumptions,
    outputs: materials.outputs,
    item: shapeProductionOrder(row, now, timezone),
    allocations: allocationRows.map((r) => {
      const shaped = shapeAllocationRow(r, now, timezone);
      // Demanda embutida com os valores dela (não os da alocação).
      shaped.demand = shapeDemand({
        id: r.demand_id, origin: r.origin,
        sales_order_id: r.sales_order_id,
        sales_order_item_id: r.sales_order_item_id,
        parent_sales_order_item_id: r.parent_sales_order_item_id,
        order_number: r.order_number, order_year: r.order_year,
        order_status: r.sales_order_status,
        scheduled_start_at: r.scheduled_start_at,
        customer_snapshot: r.customer_snapshot,
        live_customer_name: r.live_customer_name,
        demand_revision: r.demand_revision,
        generation_key: r.generation_key, is_current: r.is_current,
        superseded_by_id: r.superseded_by_id,
        item_kind: r.item_kind, mode: r.mode,
        status: r.demand_status, product_id: r.product_id,
        product_variant_id: r.product_variant_id,
        flavor_id: r.flavor_id, recipe_id: r.recipe_id,
        recipe_version_id: r.recipe_version_id,
        name_snapshot: r.name_snapshot,
        variant_name_snapshot: r.variant_name_snapshot,
        flavor_name_snapshot: r.flavor_name_snapshot,
        size_label_snapshot: r.size_label_snapshot,
        description_snapshot: r.description_snapshot,
        customization_snapshot: r.customization_snapshot,
        notes_snapshot: r.notes_snapshot,
        commercial_unit: r.commercial_unit,
        qty_required: r.qty_required,
        qty_allocated: r.demand_qty_allocated,
        qty_completed_good: r.demand_qty_completed_good,
        qty_lost: r.demand_qty_lost, qty_cancelled: r.qty_cancelled,
        recipe_scale_factor: r.recipe_scale_factor,
        recipe_yield_qty: r.recipe_yield_qty,
        variant_yield_qty: r.variant_yield_qty,
        recipe_batches: r.recipe_batches,
        estimated_active_minutes: r.estimated_active_minutes,
        estimated_passive_minutes: r.estimated_passive_minutes,
        grouping_key: r.grouping_key, due_at: r.due_at,
        planned_date: r.planned_date,
        priority_score: r.priority_score,
        manual_priority_adjustment: r.manual_priority_adjustment,
        warnings: r.warnings, block_reason: r.block_reason,
        cancel_reason: r.demand_cancel_reason,
        started_at: r.started_at,
        started_unknown: r.started_unknown,
        completed_at: r.completed_at, cancelled_at: r.cancelled_at,
        version: r.demand_version, created_at: r.demand_created_at,
        updated_at: r.demand_updated_at,
      }, now, timezone);
      return shaped;
    }),
    steps: stepRows.map((r) => shapeStep(r, orderAssignee)),
    events: events.map((e) => ({
      id: e.id, demandId: e.demand_id ?? null,
      productionStepId: e.production_step_id ?? null,
      eventType: e.event_type,
      fromStatus: e.from_status ?? null,
      toStatus: e.to_status ?? null,
      actorUserId: e.actor_user_id ?? null,
      actorName: e.actor_name ?? null,
      reason: e.reason ?? null, summary: e.summary ?? {},
      createdAt: iso(e.created_at),
    })),
    recipe,
  };
}

export async function listProductionOrders(
  db: Database, ctx: Ctx, query: ProductionOrdersQuery,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const timezone = await companyTimezoneTx(tx, ctx);
    const params: unknown[] = [ctx.companyId];
    let where = "o.company_id=$1";
    const add = (fragment: string, value: unknown) => {
      params.push(value);
      where += ` and ${fragment.replace("?", `$${params.length}`)}`;
    };
    if (query.onlyOpen) {
      where += ` and o.status in ('planejada','aguardando_material',
        'pronta_para_iniciar','em_andamento','pausada','bloqueada')`;
    }
    if (query.onlyUnassigned) where += " and o.assignee_user_id is null";
    if (query.status) add("o.status=?", query.status);
    if (query.assigneeUserId) {
      add("o.assignee_user_id=?", query.assigneeUserId);
    }
    if (query.plannedFrom) add("o.planned_date >= ?", query.plannedFrom);
    if (query.plannedTo) add("o.planned_date <= ?", query.plannedTo);
    if (query.q) {
      params.push(`%${query.q}%`);
      where += ` and (o.name_snapshot ilike $${params.length}`
        + ` or coalesce(o.customization_snapshot,'')`
        + ` ilike $${params.length})`;
    }
    const total = Number((await tx.query(
      `select count(*)::int as total from public.production_orders o
       where ${where}`, params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `${ORDER_SELECT} where ${where}
       order by o.planned_date asc nulls last,
         (o.priority_score + o.manual_priority_adjustment) desc,
         o.due_at asc nulls last, o.created_at asc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, query.pageSize,
        (query.page - 1) * query.pageSize])).rows as any[];
    return {
      items: rows.map((r) => shapeProductionOrder(r, now, timezone)),
      total, page: query.page, pageSize: query.pageSize,
      pages: Math.max(1, Math.ceil(total / query.pageSize)),
      timezone, role,
    };
  });
}

export async function getProductionOrder(
  db: Database, ctx: Ctx, id: string, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const timezone = await companyTimezoneTx(tx, ctx);
    const detail = await orderDetailTx(tx, ctx, id, now, timezone);
    return { ...detail, timezone, role };
  });
}

// ---------------------------------------------------------- criação
async function assertAssigneeTx(
  tx: Tx, ctx: Ctx, userId: string | null | undefined,
) {
  if (!userId) return null;
  const member = (await tx.query(
    `select m.user_id, m.role, p.display_name
     from public.company_members m
     left join public.profiles p on p.id=m.user_id
     where m.company_id=$1 and m.user_id=$2`,
    [ctx.companyId, userId])).rows[0] as any;
  if (!member) {
    throw new ApiError(400, "responsavel_invalido",
      "Responsável precisa ser membro desta empresa.");
  }
  return member;
}

interface StepInput {
  title: string; instruction: string | null; stepKind: string;
  isRequired: boolean;
  estimatedActiveMinutes: number | null;
  estimatedPassiveMinutes: number | null;
  templateStepId: string | null; recipeSectionId: string | null;
}

/**
 * Checklist snapshot da ordem: modelo explícito ou aplicável
 * (receita > categoria do produto > genérico) copiado; sem modelo,
 * seções da ficha congelada; sem ficha, tarefa manual genérica com
 * descrição/personalização — nunca ingredientes inventados.
 */
async function buildChecklistTx(
  tx: Tx, ctx: Ctx, demand: any,
  explicitTemplateId: string | null | undefined,
): Promise<{ source: string; templateId: string | null;
  steps: StepInput[] }> {
  let template: any = null;
  if (ctx.actorKind === "loja") {
    // Loja não lê templates base (046): resolução por função
    // escopada; categoria do produto ela lê do catálogo.
    let categoryId: string | null = null;
    if (!explicitTemplateId && demand.product_id) {
      const product = (await tx.query(
        `select category_id from public.products
         where company_id=$1 and id=$2`,
        [ctx.companyId, demand.product_id])).rows[0] as any;
      categoryId = product?.category_id ?? null;
    }
    template = (await tx.query(
      `select id from app.resolve_checklist_template($1,$2,$3,$4)`,
      [ctx.companyId, explicitTemplateId ?? null,
       demand.recipe_id ?? null, categoryId])).rows[0] as any;
    if (explicitTemplateId && !template) {
      throw new ApiError(400, "modelo_checklist_invalido",
        "Modelo de checklist não encontrado ou inativo nesta empresa.");
    }
  } else if (explicitTemplateId) {
    template = (await tx.query(
      `select * from public.production_checklist_templates
       where company_id=$1 and id=$2 and deleted_at is null
         and is_active`, [ctx.companyId, explicitTemplateId]))
      .rows[0] as any;
    if (!template) {
      throw new ApiError(400, "modelo_checklist_invalido",
        "Modelo de checklist não encontrado ou inativo nesta empresa.");
    }
  } else {
    let categoryId: string | null = null;
    if (demand.product_id) {
      const product = (await tx.query(
        `select category_id from public.products
         where company_id=$1 and id=$2`,
        [ctx.companyId, demand.product_id])).rows[0] as any;
      categoryId = product?.category_id ?? null;
    }
    template = (await tx.query(
      `select * from public.production_checklist_templates
       where company_id=$1 and deleted_at is null and is_active
         and ((recipe_id is not null and recipe_id=$2)
           or (recipe_id is null and product_category_id is not null
             and product_category_id=$3)
           or (recipe_id is null and product_category_id is null))
       order by case
           when recipe_id is not null then 0
           when product_category_id is not null then 1
           else 2 end,
         sort_order, name
       limit 1`,
      [ctx.companyId, demand.recipe_id ?? null, categoryId]))
      .rows[0] as any;
  }
  if (template) {
    const steps = (await tx.query(
      ctx.actorKind === "loja"
        ? `select * from app.checklist_template_steps($1,$2)`
        : `select * from public.production_checklist_template_steps
             where company_id=$1 and template_id=$2
             order by sort_order`,
      [ctx.companyId, template.id])).rows as any[];
    if (steps.length > 0) {
      return {
        source: "modelo", templateId: template.id,
        steps: steps.map((s) => ({
          title: s.title, instruction: s.instruction ?? null,
          stepKind: s.step_kind, isRequired: s.is_required,
          estimatedActiveMinutes: Number(s.estimated_active_minutes),
          estimatedPassiveMinutes:
            Number(s.estimated_passive_minutes),
          templateStepId: s.id, recipeSectionId: null,
        })),
      };
    }
    // Modelo sem etapas não finge checklist: cai para ficha/manual.
  }
  if (demand.mode === "insumos" && demand.recipe_version_id) {
    const sections = (await tx.query(
      `select * from public.recipe_sections
       where company_id=$1 and recipe_version_id=$2
       order by sort_order`, [ctx.companyId, demand.recipe_version_id]))
      .rows as any[];
    const version = (await tx.query(
      `select instructions from public.recipe_versions_operational
       where company_id=$1 and id=$2`,
      [ctx.companyId, demand.recipe_version_id])).rows[0] as any;
    const steps: StepInput[] = [{
      title: "Separar ingredientes",
      instruction: "Separar os ingredientes da ficha congelada "
        + "antes de começar, conforme os materiais da ordem "
        + "(necessário/reservado/pendente). A reserva continua "
        + "sendo a da encomenda; concluir baixa a parcela dela.",
      stepKind: "separacao", isRequired: true,
      estimatedActiveMinutes: null, estimatedPassiveMinutes: null,
      templateStepId: null, recipeSectionId: null,
    }];
    for (const section of sections) {
      steps.push({
        title: section.title?.trim()
          || `Seção ${section.kind}`,
        instruction: section.instructions ?? null,
        stepKind: RECIPE_SECTION_STEP_KIND[section.kind] ?? "outro",
        isRequired: true,
        estimatedActiveMinutes: null, estimatedPassiveMinutes: null,
        templateStepId: null, recipeSectionId: section.id,
      });
    }
    if (sections.length === 0) {
      steps.push({
        title: "Preparar conforme a ficha",
        instruction: version?.instructions ?? null,
        stepKind: "preparo", isRequired: true,
        estimatedActiveMinutes: null, estimatedPassiveMinutes: null,
        templateStepId: null, recipeSectionId: null,
      });
    }
    steps.push({
      title: "Conferir e separar para entrega",
      instruction: version?.instructions
        ? `Instruções da ficha: ${version.instructions}` : null,
      stepKind: "conferencia", isRequired: true,
      estimatedActiveMinutes: null, estimatedPassiveMinutes: null,
      templateStepId: null, recipeSectionId: null,
    });
    return { source: "secoes_ficha", templateId: null, steps };
  }
  // Personalizado/sem ficha: tarefa manual. A descrição e a
  // personalização da encomenda são a instrução; nenhum
  // ingrediente é inventado.
  const detail = [demand.description_snapshot,
    demand.customization_snapshot, demand.notes_snapshot]
    .filter(Boolean).join(" · ");
  const manual = (title: string, stepKind: string,
    instruction: string | null): StepInput => ({
    title, instruction, stepKind, isRequired: true,
    estimatedActiveMinutes: null, estimatedPassiveMinutes: null,
    templateStepId: null, recipeSectionId: null,
  });
  return {
    source: "manual_generico", templateId: null,
    steps: [
      manual("Separar o necessário", "separacao",
        detail || "Conferir a descrição da encomenda antes de começar."),
      manual("Preparar conforme a encomenda", "preparo",
        detail || demand.name_snapshot),
      manual("Finalizar", "finalizacao", null),
      manual("Conferir e separar para entrega", "conferencia",
        demand.customization_snapshot
          ? `Personalização: ${demand.customization_snapshot}`
          : null),
    ],
  };
}

async function nextOrderNumberTx(
  tx: Tx, ctx: Ctx, year: number,
): Promise<number> {
  // Numeração pela função definer (Etapa 1).
  const row = (await tx.query(
    `select app.next_production_order_number($1, $2) as number`,
    [ctx.companyId, year])).rows[0] as any;
  return Number(row.number);
}

export async function createProductionOrdersTx(
  tx: Tx, ctx: Ctx, input: ProductionOrderCreateInput,
  opts: { now: Date; role: string },
) {
  const settings = await productionSettingsTx(tx, ctx);
  const timezone = await companyTimezoneTx(tx, ctx);
  const hash = payloadHash({
    allocations: [...input.allocations]
      .sort((a, b) => a.demandId.localeCompare(b.demandId))
      .map((a) => ({ demandId: a.demandId, qty: a.qty ?? null })),
    splitInto: input.splitInto,
    plannedDate: input.plannedDate ?? null,
    plannedStartTime: input.plannedStartTime ?? null,
    plannedEndTime: input.plannedEndTime ?? null,
    assigneeUserId: input.assigneeUserId ?? null,
    checklistTemplateId: input.checklistTemplateId ?? null,
    batchIncrement: input.batchIncrement ?? null,
    surplusDestination: input.surplusDestination ?? null,
    manualPriorityAdjustment: input.manualPriorityAdjustment,
    notes: input.notes ?? null,
  });
  const existing = (await tx.query(
    `select * from public.production_orders
     where company_id=$1 and creation_key=$2
     order by batch_index`, [ctx.companyId, input.idempotencyKey]))
    .rows as any[];
  if (existing.length > 0) {
    if (existing.some((o) => o.payload_hash !== hash)) {
      throw new ApiError(409, "chave_idempotencia_reutilizada",
        "Chave de idempotência já usada com outro conteúdo.");
    }
    const details = [];
    for (const order of existing) {
      details.push(await orderDetailTx(
        tx, ctx, order.id, opts.now, timezone));
    }
    return { items: details, replayed: true, timezone };
  }

  await assertAssigneeTx(tx, ctx, input.assigneeUserId);
  const demandIds = input.allocations.map((a) => a.demandId);
  const demandRows = (await tx.query(
    `select d.*, o.status as sales_order_status
     from public.production_demands d
     left join public.sales_orders_operational o
       on o.company_id=d.company_id and o.id=d.sales_order_id
     where d.company_id=$1 and d.id = any($2::uuid[])
     for update of d`, [ctx.companyId, demandIds])).rows as any[];
  const demandById = new Map(demandRows.map((d) => [d.id, d]));
  const allocations = input.allocations.map((allocation) => {
    const demand = demandById.get(allocation.demandId);
    if (!demand) throw new ApiError(404, "nao_encontrado",
      "Demanda não encontrada nesta empresa.");
    if (!demand.is_current
      || ["concluida", "cancelada", "substituida"]
        .includes(demand.status)) {
      throw new ApiError(409, "demanda_encerrada",
        `Demanda de ${demand.name_snapshot} já está encerrada.`);
    }
    if (demand.origin !== "encomenda") {
      throw new ApiError(409, "demanda_nao_suportada",
        "Produção manual para estoque/retrabalho é das etapas 3–4.");
    }
    if (!["confirmado", "em_producao"]
      .includes(demand.sales_order_status)) {
      throw new ApiError(409, "encomenda_nao_confirmada",
        "Ordem só nasce de encomenda confirmada/em produção.");
    }
    const remaining = dec(demand.qty_required)
      .sub(String(demand.qty_allocated));
    const qty = allocation.qty !== undefined
      ? dec(allocation.qty) : remaining;
    if (!qty.isPositive() || qty.cmp(remaining.add(EPS)) > 0) {
      throw new ApiError(409, "alocacao_excede_demanda",
        `${demand.name_snapshot}: restam ${remaining.format(6)} `
        + `${demand.commercial_unit} não alocados; alocação de `
        + `${qty.format(6)} não cabe.`);
    }
    const exactBatches = demand.recipe_batches === null
      ? null
      : dec(demand.recipe_batches).mul(qty)
        .div(String(demand.qty_required));
    return { demand, qty, exactBatches };
  });

  if (allocations.length > 1) {
    const compatibility = groupingCompatibility(
      allocations.map(({ demand }) => ({
        mode: demand.mode, groupingKey: demand.grouping_key,
        customization: demand.customization_snapshot,
        commercialUnit: demand.commercial_unit,
        plannedDate: dateOnly(demand.planned_date),
        name: demand.name_snapshot,
      })), settings.groupingWindowDays);
    if (!compatibility.ok) {
      throw new ApiError(409, "agrupamento_incompativel",
        compatibility.reason);
    }
  }

  const increment = input.batchIncrement ?? settings.batchIncrement;
  const destination = input.surplusDestination
    ?? settings.surplusDestination;
  const totalQty = allocations.reduce(
    (sum, a) => sum.add(a.qty), Dec.zero());
  const totalExactBatches = allocations.some(
    (a) => a.exactBatches === null)
    ? null
    : allocations.reduce(
      (sum, a) => sum.add(a.exactBatches!), Dec.zero());
  const totalPlan = productionBatchPlan({
    qtyAllocated: totalQty.format(6),
    exactBatches: totalExactBatches?.format(6) ?? null,
    batchIncrement: increment,
  });
  if (dec(totalPlan.surplusQty).isPositive()
    && destination === "nao_gerar") {
    throw new ApiError(409, "excedente_sem_destino",
      `Arredondar a fornada gera excedente de `
      + `${Number(totalPlan.surplusQty)} `
      + `${allocations[0].demand.commercial_unit}. Escolha o `
      + `destino (estoque ou perda planejada) ou use lote exato.`);
  }

  const representative = allocations[0].demand;
  const plannedDate = input.plannedDate !== undefined
    ? input.plannedDate
    : allocations.some((a) => !a.demand.planned_date)
      ? null
      : allocations.map((a) => dateOnly(a.demand.planned_date)!)
        .sort()[0];
  const checklist = await buildChecklistTx(
    tx, ctx, representative, input.checklistTemplateId);
  const recipeTimes = representative.recipe_version_id
    ? (await tx.query(
      `select prep_minutes, oven_minutes, rest_minutes, labor_minutes
       from public.recipe_versions_operational where company_id=$1 and id=$2`,
      [ctx.companyId, representative.recipe_version_id]))
      .rows[0] as any
    : null;
  const todayKey = dateKeyInTimezone(opts.now, timezone);
  const year = yearInTimezone(opts.now, timezone);
  const allStarted = allocations.every((a) =>
    ["em_producao", "parcialmente_concluida"]
      .includes(a.demand.status));
  const warningsBase = new Set<string>();
  for (const { demand } of allocations) {
    for (const w of demand.warnings ?? []) warningsBase.add(w);
  }
  if (!plannedDate) warningsBase.add("sem_data");
  else warningsBase.delete("sem_data");
  if (!input.assigneeUserId) warningsBase.add("sem_responsavel");
  const dueAt = allocations.map((a) => a.demand.due_at)
    .filter(Boolean).sort()[0] ?? null;
  const priorityScore = Math.max(...allocations.map((a) =>
    Number(a.demand.priority_score)
    + Number(a.demand.manual_priority_adjustment)));

  // Divisão em fornadas: cada alocação é repartida igualmente e a
  // última fornada recebe o resíduo, sem perder quantidade.
  const splitByAllocation = allocations.map((a) => ({
    ...a,
    parts: splitQuantityIntoBatches(a.qty.format(6), input.splitInto),
  }));
  const created: any[] = [];
  for (let index = 0; index < input.splitInto; index++) {
    const parts = splitByAllocation.map((a) => {
      const qty = dec(a.parts[index]);
      const exactBatches = a.exactBatches === null
        ? null
        : a.exactBatches.mul(qty).div(a.qty);
      return { demand: a.demand, qty, exactBatches };
    }).filter((part) => part.qty.isPositive());
    if (parts.length === 0) continue;
    const qtyAllocated = parts.reduce(
      (sum, part) => sum.add(part.qty), Dec.zero());
    const exactBatches = parts.some((part) => part.exactBatches === null)
      ? null
      : parts.reduce(
        (sum, part) => sum.add(part.exactBatches!), Dec.zero());
    const plan = productionBatchPlan({
      qtyAllocated: qtyAllocated.format(6),
      exactBatches: exactBatches?.format(6) ?? null,
      batchIncrement: increment,
    });
    const surplus = dec(plan.surplusQty);
    const warnings = new Set(warningsBase);
    if (surplus.isPositive() && destination === "estoque") {
      warnings.add("excedente_para_estoque");
    }
    const status = allStarted
      ? "em_andamento"
      : warnings.has("falta_estoque")
        ? "aguardando_material"
        : plannedDate && diffDateKeys(todayKey, plannedDate) > 0
          ? "planejada" : "pronta_para_iniciar";
    const startedKnown = allStarted && allocations.every(
      (a) => a.demand.started_at);
    const estimated = recipeTimes
      ? orderEstimatedMinutes({
        plannedBatches: plan.plannedBatches,
        prepMinutes: num(recipeTimes.prep_minutes),
        ovenMinutes: num(recipeTimes.oven_minutes),
        restMinutes: num(recipeTimes.rest_minutes),
        laborMinutes: num(recipeTimes.labor_minutes),
      })
      : {
        active: checklist.steps.some(
          (s) => s.estimatedActiveMinutes === null)
          ? null
          : checklist.steps.reduce(
            (sum, s) => sum + (s.estimatedActiveMinutes ?? 0), 0),
        passive: checklist.steps.some(
          (s) => s.estimatedPassiveMinutes === null)
          ? null
          : checklist.steps.reduce(
            (sum, s) => sum + (s.estimatedPassiveMinutes ?? 0), 0),
      };
    const orderNumber = await nextOrderNumberTx(tx, ctx, year);
    const order = (await tx.query(
      `insert into public.production_orders(
         company_id, order_number, order_year, kind, mode, status,
         name_snapshot, variant_name_snapshot, flavor_name_snapshot,
         size_label_snapshot, description_snapshot,
         customization_snapshot, notes_snapshot, product_id,
         product_variant_id, flavor_id, recipe_id, recipe_version_id,
         grouping_key, commercial_unit, qty_allocated_total,
         qty_planned, surplus_qty, surplus_destination,
         surplus_status, exact_recipe_batches,
         planned_recipe_batches, batch_increment, batch_index,
         batch_total, planned_date, planned_start_time,
         planned_end_time, due_at, priority_score,
         manual_priority_adjustment, assignee_user_id,
         checklist_template_id, checklist_source, require_checklist,
         estimated_active_minutes, estimated_passive_minutes,
         warnings, started_at, started_unknown, creation_key,
         idempotency_key, payload_hash, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
         $16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,
         $30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,
         $44,$45,$46,$47,$48,$49,$49)
       returning *`,
      [ctx.companyId, orderNumber, year,
        parts.length > 1 ? "agrupada" : "encomenda",
        representative.mode, status, representative.name_snapshot,
        representative.variant_name_snapshot,
        representative.flavor_name_snapshot,
        representative.size_label_snapshot,
        representative.description_snapshot,
        representative.customization_snapshot,
        input.notes?.trim() || representative.notes_snapshot,
        representative.product_id, representative.product_variant_id,
        representative.flavor_id, representative.recipe_id,
        representative.recipe_version_id,
        representative.grouping_key, representative.commercial_unit,
        plan.qtyAllocated, plan.qtyPlanned, plan.surplusQty,
        surplus.isPositive() ? destination : "nao_gerar",
        !surplus.isPositive() ? "nenhum"
          : destination === "estoque" ? "pendente_estoque"
          : "perda_planejada_registrada",
        plan.exactBatches, plan.plannedBatches, increment,
        index + 1, input.splitInto, plannedDate,
        input.plannedStartTime ?? settings.defaultStartTime,
        input.plannedEndTime ?? settings.defaultEndTime,
        dueAt ? iso(dueAt) : null, priorityScore,
        input.manualPriorityAdjustment,
        input.assigneeUserId ?? null, checklist.templateId,
        checklist.source, settings.requireChecklist,
        estimated.active, estimated.passive, [...warnings].sort(),
        startedKnown
          ? iso(allocations.map((a) => a.demand.started_at)
            .sort()[0])
          : null,
        allStarted && !startedKnown,
        input.idempotencyKey,
        input.splitInto > 1
          ? `${input.idempotencyKey}:fornada:${index + 1}`
          : input.idempotencyKey,
        hash, ctx.userId])).rows[0] as any;

    for (const part of parts) {
      await tx.query(
        `insert into public.production_order_allocations(
           company_id, production_order_id, demand_id, sales_order_id,
           sales_order_item_id, qty_allocated,
           recipe_batches_allocated, status, created_by, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
        [ctx.companyId, order.id, part.demand.id,
          part.demand.sales_order_id,
          part.demand.sales_order_item_id, part.qty.format(6),
          part.exactBatches?.format(6) ?? null,
          status === "em_andamento" ? "em_producao" : "planejada",
          ctx.userId]);
      await tx.query(
        `update public.production_demands
         set qty_allocated = qty_allocated + $3,
             status = case
               when $4 and status in ('pendente','planejada',
                 'bloqueada') then 'em_producao'
               when status='pendente' and planned_date is not null
                 then 'planejada'
               else status end,
             version=version+1, updated_by=$5
         where company_id=$1 and id=$2`,
        [ctx.companyId, part.demand.id, part.qty.format(6),
          status === "em_andamento", ctx.userId]);
    }
    for (const [stepIndex, step] of checklist.steps.entries()) {
      await tx.query(
        `insert into public.production_steps(
           company_id, production_order_id, template_step_id,
           recipe_section_id, title, instruction, step_kind,
           is_required, sort_order, estimated_active_minutes,
           estimated_passive_minutes, created_by, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
        [ctx.companyId, order.id, step.templateStepId,
          step.recipeSectionId, step.title, step.instruction,
          step.stepKind, step.isRequired, stepIndex,
          step.estimatedActiveMinutes, step.estimatedPassiveMinutes,
          ctx.userId]);
    }
    await insertProductionOrderEventTx(tx, ctx, order.id,
      parts.length > 1 ? "agrupada" : "gerada", null, status, {
        summary: {
          action: "criar_ordem",
          qtyAllocated: Number(plan.qtyAllocated),
          qtyPlanned: Number(plan.qtyPlanned),
          exactRecipeBatches: num(plan.exactBatches),
          plannedRecipeBatches: num(plan.plannedBatches),
          batchIncrement: increment,
          surplusQty: Number(plan.surplusQty),
          surplusDestination: surplus.isPositive()
            ? destination : "nao_gerar",
          batchIndex: index + 1, batchTotal: input.splitInto,
          plannedDate, checklistSource: checklist.source,
          allocations: parts.map((part) => ({
            demandId: part.demand.id,
            salesOrderId: part.demand.sales_order_id,
            qty: Number(part.qty.format(6)),
          })),
        },
      });
    await audit(tx, ctx, "create", "production_orders", order.id, {
      label: `PRO-${year}-${String(orderNumber).padStart(4, "0")}`,
      kind: parts.length > 1 ? "agrupada" : "encomenda",
      qtyPlanned: Number(plan.qtyPlanned),
      surplusQty: Number(plan.surplusQty),
      batchIndex: index + 1, batchTotal: input.splitInto,
    });
    // Snapshot de materiais da etapa 3 + falta real (inclui o
    // material do excedente, que a reserva da encomenda não cobre).
    const materials = await refreshProductionMaterialRequirementsTx(
      tx, ctx, order.id);
    const shortage = materials.items.some(
      (i) => i.qtyShortage.isPositive());
    if (shortage && status !== "em_andamento") {
      const nextWarnings = [...new Set([
        ...warnings, "falta_material",
      ])].sort();
      await tx.query(
        `update public.production_orders
         set status='aguardando_material', warnings=$3,
             version=version+1, updated_by=$4
         where company_id=$1 and id=$2`,
        [ctx.companyId, order.id, nextWarnings, ctx.userId]);
    }
    created.push(order);
  }
  const details = [];
  for (const order of created) {
    details.push(await orderDetailTx(
      tx, ctx, order.id, opts.now, timezone));
  }
  return { items: details, replayed: false, timezone };
}

export async function createProductionOrders(
  db: Database, ctx: Ctx, input: ProductionOrderCreateInput,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const result = await createProductionOrdersTx(tx, ctx, input, {
        now, role,
      });
      return { ...result, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------- reagendar / responsável
export async function patchProductionOrder(
  db: Database, ctx: Ctx, id: string,
  input: ProductionOrderPatchInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const timezone = await companyTimezoneTx(tx, ctx);
      const before = await orderRowTx(tx, ctx, id);
      if (["concluida", "cancelada"].includes(before.status)) {
        throw new ApiError(409, "ordem_encerrada",
          "Ordem concluída/cancelada não é alterada.");
      }
      if (input.expectedVersion !== undefined
        && input.expectedVersion !== before.version) {
        throw new ApiError(409, "versao_desatualizada",
          "A ordem mudou desde a leitura. Recarregue.");
      }
      if (input.assigneeUserId !== undefined) {
        await assertAssigneeTx(tx, ctx, input.assigneeUserId);
      }
      const plannedDate = input.plannedDate !== undefined
        ? input.plannedDate : dateOnly(before.planned_date);
      const dateChanged = plannedDate !== dateOnly(before.planned_date);
      const started = !NOT_STARTED.includes(before.status);
      if (dateChanged && started && !input.reason?.trim()) {
        throw new ApiError(400, "reagendamento_sem_motivo",
          "Reagendar ordem iniciada exige motivo e não apaga o "
          + "plano original do histórico.");
      }
      const assignee = input.assigneeUserId !== undefined
        ? input.assigneeUserId : before.assignee_user_id;
      const warnings = new Set<string>(before.warnings ?? []);
      if (assignee) warnings.delete("sem_responsavel");
      else warnings.add("sem_responsavel");
      if (plannedDate) warnings.delete("sem_data");
      else warnings.add("sem_data");
      const todayKey = dateKeyInTimezone(now, timezone);
      const nextStatus = started || before.status === "bloqueada"
        ? before.status
        : warnings.has("falta_estoque")
          ? "aguardando_material"
          : plannedDate && diffDateKeys(todayKey, plannedDate) > 0
            ? "planejada" : "pronta_para_iniciar";
      await tx.query(
        `update public.production_orders
         set status=$3, planned_date=$4, planned_start_time=$5,
             planned_end_time=$6, assignee_user_id=$7,
             manual_priority_adjustment=$8, notes_snapshot=$9,
             warnings=$10, version=version+1, updated_by=$11
         where company_id=$1 and id=$2 and version=$12`,
        [ctx.companyId, id, nextStatus, plannedDate,
          input.plannedStartTime !== undefined
            ? input.plannedStartTime
            : timeOnly(before.planned_start_time),
          input.plannedEndTime !== undefined
            ? input.plannedEndTime
            : timeOnly(before.planned_end_time),
          assignee,
          input.manualPriorityAdjustment
            ?? before.manual_priority_adjustment,
          input.notes !== undefined
            ? (input.notes?.trim() || null) : before.notes_snapshot,
          [...warnings].sort(), ctx.userId, before.version]);
      if (dateChanged) {
        await insertProductionOrderEventTx(tx, ctx, id,
          "reagendada", before.status, nextStatus, {
            reason: input.reason?.trim() || null,
            summary: { action: "reagendar",
              before: dateOnly(before.planned_date),
              after: plannedDate },
          });
      }
      if (input.assigneeUserId !== undefined
        && input.assigneeUserId !== before.assignee_user_id) {
        await insertProductionOrderEventTx(tx, ctx, id,
          "responsavel_alterado", before.status, nextStatus, {
            reason: input.reason?.trim() || null,
            summary: { action: "atribuir_responsavel",
              before: before.assignee_user_id ?? null,
              after: input.assigneeUserId },
          });
      }
      if (input.manualPriorityAdjustment !== undefined
        && input.manualPriorityAdjustment
          !== before.manual_priority_adjustment) {
        await insertProductionOrderEventTx(tx, ctx, id,
          "prioridade_alterada", before.status, nextStatus, {
            reason: input.reason?.trim() || null,
            summary: { action: "prioridade",
              before: before.manual_priority_adjustment,
              after: input.manualPriorityAdjustment },
          });
      }
      await audit(tx, ctx, "update", "production_orders", id, {
        plannedDate, assigneeUserId: assignee,
        manualPriorityAdjustment: input.manualPriorityAdjustment
          ?? before.manual_priority_adjustment,
      });
      const detail = await orderDetailTx(tx, ctx, id, now, timezone);
      return { ...detail, timezone, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------------------------ ações
async function startOrderTx(
  tx: Tx, ctx: Ctx, order: any,
  opts: { now: Date; acknowledgeShortage: boolean;
    reason?: string | null; source: string;
    idempotencyKey?: string | null },
) {
  if (order.status === "em_andamento") return order;
  if (!NOT_STARTED.includes(order.status)
    && order.status !== "pausada") {
    throw new ApiError(409, "transicao_invalida",
      `Ordem em ${order.status} não pode ser iniciada.`);
  }
  if ((order.warnings ?? []).includes("falta_estoque")
    && !opts.acknowledgeShortage) {
    throw new ApiError(409, "falta_material_ciencia",
      "Há falta de material na reserva da encomenda. Iniciar "
      + "exige ciência registrada (acknowledgeShortage).");
  }
  const resuming = order.status === "pausada";
  const pausedSeconds = Number(order.paused_seconds)
    + (resuming && order.paused_at
      ? Math.max(0, Math.floor((opts.now.getTime()
        - new Date(order.paused_at).getTime()) / 1000))
      : 0);
  const row = (await tx.query(
    `update public.production_orders
     set status='em_andamento',
         started_at=coalesce(started_at, $3::timestamptz),
         started_unknown=case when started_at is null
           and not started_unknown then false
           else started_unknown end,
         paused_at=null, paused_seconds=$4,
         version=version+1, updated_by=$5
     where company_id=$1 and id=$2 and version=$6 returning *`,
    [ctx.companyId, order.id, opts.now.toISOString(), pausedSeconds,
      ctx.userId, order.version])).rows[0] as any;
  const allocations = (await tx.query(
    `select * from public.production_order_allocations
     where company_id=$1 and production_order_id=$2
       and status in ('planejada','em_producao')`,
    [ctx.companyId, order.id])).rows as any[];
  for (const allocation of allocations) {
    if (allocation.status === "planejada") {
      await tx.query(
        `update public.production_order_allocations
         set status='em_producao', version=version+1, updated_by=$3
         where company_id=$1 and id=$2 and version=$4`,
        [ctx.companyId, allocation.id, ctx.userId,
          allocation.version]);
    }
    await tx.query(
      `update public.production_demands
       set status='em_producao',
           started_at=coalesce(started_at, $3::timestamptz),
           started_unknown=case when started_at is null
             then false else started_unknown end,
           version=version+1, updated_by=$4
       where company_id=$1 and id=$2
         and status in ('pendente','planejada','bloqueada')`,
      [ctx.companyId, allocation.demand_id, opts.now.toISOString(),
        ctx.userId]);
    if (allocation.sales_order_id) {
      const sales = (await tx.query(
        `update public.sales_orders
         set status='em_producao', version=version+1, updated_by=$3
         where company_id=$1 and id=$2 and status='confirmado'
         returning status, version`,
        [ctx.companyId, allocation.sales_order_id, ctx.userId]))
        .rows[0] as any;
      if (sales) {
        await tx.query(
          `insert into public.sales_order_events(
             company_id, sales_order_id, event_type, from_status,
             to_status, actor_user_id, reason, summary)
           values ($1,$2,'em_producao','confirmado','em_producao',
             $3,$4,$5::jsonb)`,
          [ctx.companyId, allocation.sales_order_id, ctx.userId,
            opts.reason ?? null,
            JSON.stringify({ source: "producao",
              productionOrderId: order.id })]);
      }
    }
  }
  await insertProductionOrderEventTx(tx, ctx, order.id,
    resuming ? "retomada" : "iniciada", order.status,
    "em_andamento", {
      reason: opts.reason ?? null,
      idempotencyKey: opts.idempotencyKey ?? null,
      summary: { action: resuming ? "retomar" : "iniciar",
        source: opts.source,
        shortageAcknowledged: opts.acknowledgeShortage
          && (order.warnings ?? []).includes("falta_estoque") },
    });
  return row;
}

async function pauseStepsTx(
  tx: Tx, ctx: Ctx, orderId: string, now: Date,
): Promise<string[]> {
  const steps = (await tx.query(
    `select * from public.production_steps
     where company_id=$1 and production_order_id=$2
       and status='em_andamento'`, [ctx.companyId, orderId]))
    .rows as any[];
  for (const step of steps) {
    await tx.query(
      `update public.production_steps
       set status='pausada', paused_at=$3, version=version+1,
           updated_by=$4
       where company_id=$1 and id=$2 and version=$5`,
      [ctx.companyId, step.id, now.toISOString(), ctx.userId,
        step.version]);
  }
  return steps.map((s) => s.id);
}

async function resumeStepsTx(
  tx: Tx, ctx: Ctx, stepIds: string[], now: Date,
) {
  for (const stepId of stepIds) {
    const step = (await tx.query(
      `select * from public.production_steps
       where company_id=$1 and id=$2 and status='pausada'`,
      [ctx.companyId, stepId])).rows[0] as any;
    if (!step) continue;
    const pausedSeconds = Number(step.paused_seconds)
      + (step.paused_at
        ? Math.max(0, Math.floor((now.getTime()
          - new Date(step.paused_at).getTime()) / 1000))
        : 0);
    await tx.query(
      `update public.production_steps
       set status='em_andamento', paused_at=null,
           paused_seconds=$3, version=version+1, updated_by=$4
       where company_id=$1 and id=$2 and version=$5`,
      [ctx.companyId, stepId, pausedSeconds, ctx.userId,
        step.version]);
  }
}

export async function actionProductionOrder(
  db: Database, ctx: Ctx, id: string,
  input: ProductionOrderActionInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const timezone = await companyTimezoneTx(tx, ctx);
      const settings = await productionSettingsTx(tx, ctx);
      let order = await orderRowTx(tx, ctx, id);
      if (input.idempotencyKey) {
        const prior = (await tx.query(
          `select summary from public.production_events
           where company_id=$1 and production_order_id=$2
             and idempotency_key=$3`,
          [ctx.companyId, id, input.idempotencyKey])).rows[0] as any;
        if (prior) {
          if (prior.summary?.action
            && prior.summary.action !== input.action) {
            throw new ApiError(409,
              "chave_idempotencia_reutilizada",
              "Chave de idempotência já usada em outra ação.");
          }
          if (["concluir", "concluir_parcial", "cancelar"]
            .includes(input.action)) {
            await integrateProductionLossesTx(tx, ctx, id, now);
          }
          const detail = await orderDetailTx(
            tx, ctx, id, now, timezone);
          return { ...detail, timezone, role, replayed: true };
        }
      }
      if (input.expectedVersion !== undefined
        && input.expectedVersion !== order.version) {
        throw new ApiError(409, "versao_desatualizada",
          "A ordem mudou desde a leitura. Recarregue.");
      }
      const reason = input.reason?.trim() || null;
      const event = async (type: string, from: string,
        to: string, summary: any = {}) => {
        await insertProductionOrderEventTx(tx, ctx, id, type, from,
          to, {
            reason, idempotencyKey: input.idempotencyKey ?? null,
            summary: { action: input.action, ...summary },
          });
      };

      if (input.action === "iniciar" || input.action === "retomar") {
        if (input.action === "retomar"
          && order.status !== "pausada") {
          throw new ApiError(409, "transicao_invalida",
            "Só ordem pausada pode ser retomada.");
        }
        const pausedStepIds = order.status === "pausada"
          ? (((await tx.query(
            `select summary from public.production_events
             where company_id=$1 and production_order_id=$2
               and event_type='pausada'
             order by created_at desc, id desc limit 1`,
            [ctx.companyId, id])).rows[0] as any)?.summary
            ?.pausedStepIds ?? [])
          : [];
        order = await startOrderTx(tx, ctx, order, {
          now, acknowledgeShortage: input.acknowledgeShortage,
          reason, source: "ordem",
          idempotencyKey: input.idempotencyKey ?? null,
        });
        if (pausedStepIds.length > 0) {
          await resumeStepsTx(tx, ctx, pausedStepIds, now);
        }
      } else if (input.action === "pausar") {
        if (order.status !== "em_andamento") {
          throw new ApiError(409, "transicao_invalida",
            "Só ordem em andamento pode ser pausada.");
        }
        const pausedStepIds = await pauseStepsTx(tx, ctx, id, now);
        await tx.query(
          `update public.production_orders
           set status='pausada', paused_at=$3, version=version+1,
               updated_by=$4
           where company_id=$1 and id=$2 and version=$5`,
          [ctx.companyId, id, now.toISOString(), ctx.userId,
            order.version]);
        await event("pausada", order.status, "pausada",
          { pausedStepIds });
      } else if (input.action === "bloquear") {
        if (!OPEN_ORDER_STATUSES.includes(order.status)
          || order.status === "bloqueada") {
          throw new ApiError(409, "transicao_invalida",
            "Ordem não pode ser bloqueada neste estado.");
        }
        if (!reason) {
          throw new ApiError(400, "bloqueio_sem_motivo",
            "Bloquear a ordem exige motivo.");
        }
        const pausedStepIds = order.status === "em_andamento"
          ? await pauseStepsTx(tx, ctx, id, now) : [];
        await tx.query(
          `update public.production_orders
           set status='bloqueada', block_reason=$3,
               paused_at=coalesce(paused_at,
                 case when status='em_andamento'
                   then $4::timestamptz else paused_at end),
               version=version+1, updated_by=$5
           where company_id=$1 and id=$2 and version=$6`,
          [ctx.companyId, id, reason, now.toISOString(), ctx.userId,
            order.version]);
        await event("bloqueada", order.status, "bloqueada",
          { blockedFrom: order.status, pausedStepIds });
      } else if (input.action === "desbloquear") {
        if (order.status !== "bloqueada") {
          throw new ApiError(409, "transicao_invalida",
            "Só ordem bloqueada pode ser desbloqueada.");
        }
        const lastBlock = (await tx.query(
          `select summary from public.production_events
           where company_id=$1 and production_order_id=$2
             and event_type='bloqueada'
           order by created_at desc, id desc limit 1`,
          [ctx.companyId, id])).rows[0] as any;
        const blockedFrom = lastBlock?.summary?.blockedFrom
          ?? (order.started_at || order.started_unknown
            ? "em_andamento" : "planejada");
        let nextStatus: string;
        let pausedSeconds = Number(order.paused_seconds);
        let pausedAt: string | null = iso(order.paused_at);
        if (blockedFrom === "em_andamento") {
          nextStatus = "em_andamento";
          if (order.paused_at) {
            pausedSeconds += Math.max(0, Math.floor(
              (now.getTime()
                - new Date(order.paused_at).getTime()) / 1000));
          }
          pausedAt = null;
        } else if (blockedFrom === "pausada") {
          nextStatus = "pausada";
        } else {
          const todayKey = dateKeyInTimezone(now, timezone);
          nextStatus = (order.warnings ?? [])
            .includes("falta_estoque")
            ? "aguardando_material"
            : order.planned_date
              && diffDateKeys(todayKey,
                dateOnly(order.planned_date)!) > 0
              ? "planejada" : "pronta_para_iniciar";
          pausedAt = null;
        }
        await tx.query(
          `update public.production_orders
           set status=$3, block_reason=null, paused_at=$4,
               paused_seconds=$5, version=version+1, updated_by=$6
           where company_id=$1 and id=$2 and version=$7`,
          [ctx.companyId, id, nextStatus, pausedAt, pausedSeconds,
            ctx.userId, order.version]);
        if (nextStatus === "em_andamento"
          && lastBlock?.summary?.pausedStepIds?.length) {
          await resumeStepsTx(
            tx, ctx, lastBlock.summary.pausedStepIds, now);
        }
        await event("desbloqueada", "bloqueada", nextStatus,
          { blockedFrom });
      } else if (input.action === "cancelar") {
        if (!OPEN_ORDER_STATUSES.includes(order.status)) {
          throw new ApiError(409, "ordem_encerrada",
            "Ordem concluída/cancelada não é cancelada de novo.");
        }
        if (!reason) {
          throw new ApiError(400, "cancelamento_sem_motivo",
            "Cancelar a ordem exige motivo.");
        }
        const started = !NOT_STARTED.includes(order.status);
        if (started) requireAdmin(role);
        // Etapa 3: cancelar libera só a reserva própria manual;
        // a reserva da encomenda segue a regra da encomenda e o
        // material já consumido não volta automaticamente.
        const consumedBefore = (await tx.query(
          `select coalesce(sum(case
             when consumption_kind='estorno' then -qty else qty end),
             0) as qty
           from public.production_material_consumptions
           where company_id=$1 and production_order_id=$2`,
          [ctx.companyId, id])).rows[0] as any;
        if (order.kind === "manual_estoque") {
          const own = await ownReservationTx(tx, ctx, id);
          if (own) await releaseStockReservationTx(tx, ctx, own.id);
        }
        const allocations = (await tx.query(
          `select * from public.production_order_allocations
           where company_id=$1 and production_order_id=$2
             and status in ('planejada','em_producao')`,
          [ctx.companyId, id])).rows as any[];
        for (const allocation of allocations) {
          await tx.query(
            `update public.production_order_allocations
             set status='cancelada', cancel_reason=$3,
                 version=version+1, updated_by=$4
             where company_id=$1 and id=$2 and version=$5`,
            [ctx.companyId, allocation.id, reason, ctx.userId,
              allocation.version]);
          const release = dec(allocation.qty_allocated)
            .sub(String(allocation.qty_completed_good))
            .sub(String(allocation.qty_lost));
          if (order.kind === "manual_estoque") {
            await tx.query(
              `update public.production_demands
               set qty_allocated = qty_completed_good,
                   is_current = case
                     when status='concluida' then is_current
                     else false end,
                   status = case
                     when status='concluida' then status
                     else 'cancelada' end,
                   cancelled_at = case
                     when status='concluida' then cancelled_at
                     else $3::timestamptz end,
                   cancel_reason = case
                     when status='concluida' then cancel_reason
                     else $4 end,
                   version=version+1, updated_by=$5
               where company_id=$1 and id=$2 and is_current`,
              [ctx.companyId, allocation.demand_id,
                now.toISOString(), reason, ctx.userId]);
          } else {
            await tx.query(
              `update public.production_demands
               set qty_allocated = greatest(
                     qty_allocated - $3, qty_completed_good),
                   status = case
                     when status='concluida' then status
                     when qty_completed_good > 0
                       then 'parcialmente_concluida'
                     when status='em_producao' then 'bloqueada'
                     when planned_date is not null then 'planejada'
                     else 'pendente' end,
                   block_reason = case
                     when status='em_producao'
                       and qty_completed_good = 0
                       then 'Ordem iniciada cancelada; replante a demanda.'
                     else block_reason end,
                   version=version+1, updated_by=$4
               where company_id=$1 and id=$2 and is_current`,
              [ctx.companyId, allocation.demand_id,
                release.format(6), ctx.userId]);
          }
        }
        const needsDisposition = started
          && (Number(consumedBefore?.qty ?? 0) > 0
            || dec(order.qty_completed_good).isPositive()
            || allocations.some((a) => dec(a.qty_allocated)
              .sub(String(a.qty_completed_good))
              .sub(String(a.qty_lost)).isPositive()));
        await tx.query(
          `update public.production_orders
           set status='cancelada', cancelled_at=$3,
               cancel_reason=$4, paused_at=null,
               disposition_status=case when $7
                 and disposition_status <> 'registrada'
                 then 'pendente' else disposition_status end,
               warnings=case when $7 then array(
                 select distinct unnest(
                   warnings || array['disposicao_pendente']))
                 else warnings end,
               version=version+1, updated_by=$5
           where company_id=$1 and id=$2 and version=$6`,
          [ctx.companyId, id, now.toISOString(), reason, ctx.userId,
            order.version, needsDisposition]);
        await refreshProductionMaterialRequirementsTx(tx, ctx, id);
        await event("cancelada", order.status, "cancelada", {
          started,
          materialConsumedQty: Number(consumedBefore?.qty ?? 0),
          materialConsumedReturned: false,
          dispositionPending: needsDisposition,
        });
        if (needsDisposition) {
          await insertProductionOrderEventTx(tx, ctx, id,
            "disposicao_pendente", order.status, "cancelada", {
              reason,
              summary: { action: "cancelar",
                dispositionPending: true,
                materialConsumedQty:
                  Number(consumedBefore?.qty ?? 0) },
            });
          // Disposição na mesma ação, se informada; sem ela, fica
          // pendente e notificada para owner/admin dispor depois.
          if (input.disposition
            && input.disposition !== "pendente") {
            const freshOrder = await orderRowTx(tx, ctx, id);
            const context = await dispositionContextTx(
              tx, ctx, freshOrder);
            const remaining = context.remainingToDispose;
            const specified = input.dispositionQtyToStock
              + input.dispositionQtyLost
              + input.dispositionQtyRework
              + input.dispositionQtyOtherDemand;
            const fill = specified > 0 ? 0 : remaining;
            await dispositionProductionOrderTx(tx, ctx, id, {
              idempotencyKey: input.idempotencyKey
                ? `${input.idempotencyKey}:disposicao`
                : `disposicao-cancelar-${id}-${order.version}`,
              reason,
              qtyToStock: input.dispositionQtyToStock
                + (input.disposition === "estoque" ? fill : 0),
              qtyLost: input.dispositionQtyLost
                + (input.disposition === "perda" ? fill : 0),
              qtyRework: input.dispositionQtyRework
                + (input.disposition === "retrabalho" ? fill : 0),
              qtyOtherDemand: input.dispositionQtyOtherDemand
                + (input.disposition === "outra_demanda"
                  ? fill : 0),
              targetDemandId: input.dispositionTargetDemandId,
              outputLotCode: input.outputLotCode ?? null,
              outputExpiresAt: input.outputExpiresAt ?? null,
            } as any, { now, role, timezone });
          }
        }
      } else if (input.action === "desagrupar") {
        if (order.kind === "manual_estoque") {
          throw new ApiError(409, "ordem_manual",
            "Produção manual não desagrupa: cancele a ordem para "
            + "liberar a reserva própria.");
        }
        if (!NOT_STARTED.includes(order.status)) {
          throw new ApiError(409, "ordem_iniciada",
            "Desagrupar só é permitido antes do início.");
        }
        if (!input.allocationId) {
          throw new ApiError(400, "alocacao_obrigatoria",
            "Informe a alocação que sai da ordem.");
        }
        const allocation = (await tx.query(
          `select * from public.production_order_allocations
           where company_id=$1 and production_order_id=$2 and id=$3
             and status='planejada'`,
          [ctx.companyId, id, input.allocationId])).rows[0] as any;
        if (!allocation) {
          throw new ApiError(404, "nao_encontrado",
            "Alocação vigente não encontrada nesta ordem.");
        }
        await tx.query(
          `update public.production_order_allocations
           set status='cancelada', cancel_reason=$3,
               version=version+1, updated_by=$4
           where company_id=$1 and id=$2 and version=$5`,
          [ctx.companyId, allocation.id,
            reason ?? "Desagrupado antes do início.", ctx.userId,
            allocation.version]);
        await tx.query(
          `update public.production_demands
           set qty_allocated = greatest(
                 qty_allocated - $3, qty_completed_good),
               version=version+1, updated_by=$4
           where company_id=$1 and id=$2 and is_current`,
          [ctx.companyId, allocation.demand_id,
            String(allocation.qty_allocated), ctx.userId]);
        await insertProductionEventTx(
          tx, ctx, allocation.demand_id, "desagrupada",
          "planejada", "cancelada", {
            reason: reason ?? "Desagrupado antes do início.",
            productionOrderId: id,
            idempotencyKey: input.idempotencyKey ?? null,
            summary: { action: "desagrupar",
              allocationId: allocation.id },
          });
        await recalculateProductionOrderTx(tx, ctx, id, {
          now, timezone, reason, source: "desagrupar",
        });
        await refreshProductionMaterialRequirementsTx(tx, ctx, id);
      } else if (input.action === "concluir"
        || input.action === "concluir_parcial") {
        const partial = input.action === "concluir_parcial";
        if (!["em_andamento", "pausada"].includes(order.status)) {
          throw new ApiError(409, "ordem_nao_iniciada",
            "Concluir exige ordem iniciada (em andamento ou pausada).");
        }
        // Falta real é calculada nos materiais (etapa 3) dentro
        // do consumo: sem ciência bloqueia; com ciência, respeita
        // shortageCompletionAdminOnly. Warning antigo não bloqueia
        // quando o material já chegou e a reserva completou.
        if (!partial && order.require_checklist) {
          const pending = (await tx.query(
            `select id, title, status from public.production_steps
             where company_id=$1 and production_order_id=$2
               and is_required
               and status not in ('concluida','ignorada')
             order by sort_order`, [ctx.companyId, id]))
            .rows as any[];
          if (pending.length > 0) {
            throw new ApiError(409, "checklist_incompleto",
              "Checklist obrigatório incompleto: "
              + pending.map((s) => s.title).join("; ")
              + ". Conclua ou dispense com owner/admin e motivo.",
              { pendingSteps: pending });
          }
        }
        const allocations = (await tx.query(
          `select a.*, d.qty_required as demand_qty_required
           from public.production_order_allocations a
           join public.production_demands d
             on d.company_id=a.company_id and d.id=a.demand_id
           where a.company_id=$1 and a.production_order_id=$2
           order by a.created_at`, [ctx.companyId, id]))
          .rows as any[];
        const active = allocations.filter((a) =>
          ["planejada", "em_producao"].includes(a.status));
        const inputByAllocation = new Map(
          (input.allocations ?? []).map((a) => [a.allocationId, a]));
        for (const allocationId of inputByAllocation.keys()) {
          if (!active.some((a) => a.id === allocationId)) {
            throw new ApiError(400, "alocacao_invalida",
              "Alocação informada não está vigente nesta ordem.");
          }
        }
        let incrementGood = dec(input.surplusQtyGood);
        let incrementLost = dec(input.surplusQtyLost);
        const updates: any[] = [];
        for (const allocation of active) {
          const entry = inputByAllocation.get(allocation.id);
          const good = dec(entry?.qtyGood ?? 0);
          const lost = dec(entry?.qtyLost ?? 0);
          const remaining = dec(allocation.qty_allocated)
            .sub(String(allocation.qty_completed_good))
            .sub(String(allocation.qty_lost));
          if (good.add(lost).cmp(remaining.add(EPS)) > 0) {
            throw new ApiError(409, "quantidade_excede_alocacao",
              `Boa + perdida passa do restante alocado `
              + `(${remaining.format(6)}).`);
          }
          incrementGood = incrementGood.add(good);
          incrementLost = incrementLost.add(lost);
          updates.push({ allocation, good, lost, remaining });
        }
        const surplusAccountedBefore = dec(order.surplus_qty_good)
          .add(dec(order.qty_lost).sub(allocations.reduce(
            (sum, a) => sum.add(String(a.qty_lost)), Dec.zero())));
        if (dec(input.surplusQtyGood).add(input.surplusQtyLost)
          .cmp(dec(order.surplus_qty)
            .sub(surplusAccountedBefore).add(EPS)) > 0) {
          throw new ApiError(409, "excedente_excede_planejado",
            "Excedente bom/perdido passa do excedente planejado.");
        }
        if (partial && incrementGood.add(incrementLost).isZero()) {
          throw new ApiError(400, "conclusao_parcial_vazia",
            "Conclusão parcial exige quantidade boa ou perdida.");
        }
        if (!partial) {
          const accountedAfter = dec(order.qty_completed_good)
            .add(String(order.qty_lost))
            .add(incrementGood).add(incrementLost);
          const cancelledRemaining = allocations
            .filter((a) => a.status === "cancelada")
            .reduce((sum, a) => sum.add(dec(a.qty_allocated)
              .sub(String(a.qty_completed_good))
              .sub(String(a.qty_lost))), Dec.zero());
          const missing = dec(order.qty_planned)
            .sub(accountedAfter).sub(cancelledRemaining);
          if (missing.cmp(EPS) > 0) {
            throw new ApiError(409, "conclusao_incompleta",
              `Faltam contabilizar ${missing.format(6)} `
              + `${order.commercial_unit} (boa, perdida ou `
              + `excedente). Use conclusão parcial ou registre a `
              + `perda; nada some em silêncio.`);
          }
        }
        const materialResult = await consumeProductionConclusionTx(
          tx, ctx, {
            order,
            updates: updates.map(({ allocation, good, lost }) =>
              ({ allocation, good, lost })),
            surplusGood: dec(input.surplusQtyGood),
            surplusLost: dec(input.surplusQtyLost),
            partial,
            acknowledgeShortage: input.acknowledgeShortage,
            role, reason,
            idempotencyKey: input.idempotencyKey ?? undefined,
            outputLotCode: input.outputLotCode ?? null,
            outputExpiresAt: input.outputExpiresAt ?? null,
            shortageAdminOnly: settings.shortageCompletionAdminOnly,
            now,
          });
        const nextWarnings = new Set<string>(order.warnings ?? []);
        nextWarnings.delete("excedente_pendente_etapa3");
        if (!partial) nextWarnings.delete("excedente_para_estoque");
        if (materialResult.shortages.length > 0) {
          nextWarnings.add("falta_material");
        } else {
          nextWarnings.delete("falta_material");
          nextWarnings.delete("falta_estoque");
        }
        if (materialResult.finishedPending > 0) {
          nextWarnings.add("produto_acabado_pendente");
        }
        for (const { allocation, good, lost } of updates) {
          if (good.isZero() && lost.isZero() && partial) continue;
          const newGood = dec(allocation.qty_completed_good).add(good);
          const newLost = dec(allocation.qty_lost).add(lost);
          const allocationDone = newGood.add(newLost)
            .cmp(dec(allocation.qty_allocated).sub(EPS)) >= 0;
          await tx.query(
            `update public.production_order_allocations
             set qty_completed_good=$3, qty_lost=$4, status=$5,
                 version=version+1, updated_by=$6
             where company_id=$1 and id=$2 and version=$7`,
            [ctx.companyId, allocation.id, newGood.format(6),
              newLost.format(6),
              allocationDone ? "concluida" : "em_producao",
              ctx.userId, allocation.version]);
          const demand = (await tx.query(
            `select * from public.production_demands
             where company_id=$1 and id=$2`,
            [ctx.companyId, allocation.demand_id])).rows[0] as any;
          const demandGood = dec(demand.qty_completed_good).add(good);
          const demandDone = demandGood
            .cmp(dec(demand.qty_required).sub(EPS)) >= 0;
          await tx.query(
            `update public.production_demands
             set qty_completed_good=$3,
                 qty_lost=qty_lost + $4,
                 qty_allocated=greatest(qty_allocated - $4,
                   $3::numeric),
                 status=$5,
                 completed_at=case when $6
                   then coalesce(completed_at, $7::timestamptz)
                   else completed_at end,
                 version=version+1, updated_by=$8
             where company_id=$1 and id=$2`,
            [ctx.companyId, allocation.demand_id,
              demandGood.format(6), lost.format(6),
              demandDone ? "concluida"
                : demandGood.isPositive()
                  ? "parcialmente_concluida" : "em_producao",
              demandDone, now.toISOString(), ctx.userId]);
        }
        // Perda da conclusão vira ocorrência própria (etapa 4),
        // sem duplicar a contabilização já feita na alocação/saída.
        for (const { allocation, lost } of updates) {
          if (!lost.isPositive()) continue;
          const incidentKey = input.idempotencyKey
            ? `${input.idempotencyKey}:perda:${allocation.id}`
            : `perda-conclusao-${id}-${order.version}-`
              + allocation.id;
          await tx.query(
            `insert into public.production_incidents(
               company_id, production_order_id, allocation_id,
               demand_id, sales_order_id, kind, status, qty,
               unit_code, reason, disposition, qty_lost, summary,
               idempotency_key, payload_hash, created_by, created_at)
             values ($1,$2,$3,$4,$5,'perda_produto','registrada',
               $6,$7,$8,'perda',$6,$9::jsonb,$10,$11,$12,$13)
             on conflict (company_id, idempotency_key) do nothing`,
            [ctx.companyId, id, allocation.id,
              allocation.demand_id,
              allocation.sales_order_id ?? null,
              lost.format(6), order.commercial_unit,
              reason ?? "Perda registrada na conclusão da ordem.",
              JSON.stringify({ accounted: true, partial,
                source: "conclusao" }),
              incidentKey.slice(0, 220),
              payloadHash({ incidentKey, qty: lost.toString() }),
              ctx.userId, now.toISOString()]);
          if (allocation.sales_order_id) {
            const salesRow = (await tx.query(
              `select status from public.sales_orders_operational
               where company_id=$1 and id=$2`,
              [ctx.companyId, allocation.sales_order_id]))
              .rows[0] as any;
            if (salesRow) {
              await tx.query(
                `insert into public.sales_order_events(
                   company_id, sales_order_id, event_type,
                   from_status, to_status, actor_user_id, reason,
                   summary)
                 values ($1,$2,'producao_perda',$3,$3,$4,$5,
                   $6::jsonb)`,
                [ctx.companyId, allocation.sales_order_id,
                  salesRow.status, ctx.userId, reason,
                  JSON.stringify({ productionOrderId: id,
                    qtyLost: Number(lost.toString()),
                    partial })]);
            }
          }
        }
        if (dec(input.surplusQtyLost).isPositive()) {
          const incidentKey = input.idempotencyKey
            ? `${input.idempotencyKey}:perda-excedente`
            : `perda-excedente-${id}-${order.version}`;
          await tx.query(
            `insert into public.production_incidents(
               company_id, production_order_id, kind, status, qty,
               unit_code, reason, disposition, qty_lost, summary,
               idempotency_key, payload_hash, created_by, created_at)
             values ($1,$2,'perda_produto','registrada',$3,$4,$5,
               'perda',$3,$6::jsonb,$7,$8,$9,$10)
             on conflict (company_id, idempotency_key) do nothing`,
            [ctx.companyId, id,
              dec(input.surplusQtyLost).format(6),
              order.commercial_unit,
              reason ?? "Perda de excedente na conclusão.",
              JSON.stringify({ accounted: true, surplus: true,
                partial }),
              incidentKey.slice(0, 220),
              payloadHash({ incidentKey,
                qty: input.surplusQtyLost }),
              ctx.userId, now.toISOString()]);
        }
        const newOrderGood = dec(order.qty_completed_good)
          .add(incrementGood);
        const newOrderLost = dec(order.qty_lost).add(incrementLost);
        if (partial) {
          await tx.query(
            `update public.production_orders
             set qty_completed_good=$3,
                 surplus_qty_good=surplus_qty_good + $4,
                 qty_lost=$5, surplus_status=$6,
                 own_reservation_id=coalesce($7, own_reservation_id),
                 warnings=$8, version=version+1, updated_by=$9
             where company_id=$1 and id=$2 and version=$10`,
            [ctx.companyId, id, newOrderGood.format(6),
              dec(input.surplusQtyGood).format(6),
              newOrderLost.format(6), materialResult.surplusStatus,
              materialResult.ownReservationId,
              [...nextWarnings].sort(), ctx.userId, order.version]);
          await event("conclusao_parcial", order.status,
            order.status, {
              qtyGood: Number(incrementGood.format(6)),
              qtyLost: Number(incrementLost.format(6)),
              surplusQtyGood: input.surplusQtyGood,
              surplusQtyLost: input.surplusQtyLost,
              shortageAcknowledged: input.acknowledgeShortage
                && materialResult.shortages.length > 0,
              materialConsumption: materialResult,
            });
        } else {
          // Etapas opcionais pendentes são dispensadas explicitamente
          // na conclusão, com registro — não somem.
          await tx.query(
            `update public.production_steps
             set status='ignorada', ignored_by=$3,
                 ignore_reason='Etapa opcional não executada na '
                   || 'conclusão da ordem.',
                 version=version+1, updated_by=$3
             where company_id=$1 and production_order_id=$2
               and not is_required
               and status in ('pendente','em_andamento','pausada',
                 'bloqueada')`,
            [ctx.companyId, id, ctx.userId]);
          const duration = order.started_unknown
            ? null
            : elapsedSeconds({
              startedAt: order.started_at, endedAt: now,
              pausedSeconds: Number(order.paused_seconds),
              pausedAt: order.status === "pausada"
                ? order.paused_at : null,
            });
          await tx.query(
            `update public.production_orders
             set status='concluida', qty_completed_good=$3,
                 surplus_qty_good=surplus_qty_good + $4,
                 qty_lost=$5, completed_at=$6, completed_by=$7,
                 paused_at=null, duration_seconds=$8,
                 surplus_status=$9,
                 own_reservation_id=coalesce($10, own_reservation_id),
                 warnings=$11, version=version+1, updated_by=$7
             where company_id=$1 and id=$2 and version=$12`,
            [ctx.companyId, id, newOrderGood.format(6),
              dec(input.surplusQtyGood).format(6),
              newOrderLost.format(6), now.toISOString(), ctx.userId,
              duration, materialResult.surplusStatus,
              materialResult.ownReservationId,
              [...nextWarnings].sort(), order.version]);
          await event("concluida", order.status, "concluida", {
            qtyGood: Number(incrementGood.format(6)),
            qtyLost: Number(incrementLost.format(6)),
            qtyCompletedGoodTotal: Number(newOrderGood.format(6)),
            surplusQtyGood: input.surplusQtyGood,
            surplusQtyLost: input.surplusQtyLost,
            surplusDestination: order.surplus_destination,
            surplusStatus: materialResult.surplusStatus,
            durationSeconds: duration,
            shortageAcknowledged: input.acknowledgeShortage
              && materialResult.shortages.length > 0,
            materialConsumption: materialResult,
          });
        }
      }
      if (["concluir", "concluir_parcial", "cancelar"]
        .includes(input.action)) {
        // Financeiro (Fase 7 etapa 2): perda de produção pelo custo
        // material realmente baixado, reconciliada por alvo acumulado.
        await integrateProductionLossesTx(tx, ctx, id, now);
      }
      await audit(tx, ctx, input.action, "production_orders", id, {
        fromStatus: order.status, reason,
      });
      await syncProductionNotificationsTx(tx, ctx, now);
      const detail = await orderDetailTx(tx, ctx, id, now, timezone);
      return { ...detail, timezone, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------------------------- etapas
export async function actionProductionStep(
  db: Database, ctx: Ctx, orderId: string, stepId: string,
  input: ProductionStepActionInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const timezone = await companyTimezoneTx(tx, ctx);
      const order = await orderRowTx(tx, ctx, orderId);
      const step = (await tx.query(
        `${STEP_SELECT}
         where s.company_id=$1 and s.production_order_id=$2
           and s.id=$3`, [ctx.companyId, orderId, stepId]))
        .rows[0] as any;
      if (!step) throw new ApiError(404, "nao_encontrado");
      if (input.idempotencyKey) {
        const prior = (await tx.query(
          `select summary from public.production_events
           where company_id=$1 and production_order_id=$2
             and production_step_id=$3 and idempotency_key=$4`,
          [ctx.companyId, orderId, stepId, input.idempotencyKey]))
          .rows[0] as any;
        if (prior) {
          if (prior.summary?.action
            && prior.summary.action !== input.action) {
            throw new ApiError(409,
              "chave_idempotencia_reutilizada",
              "Chave de idempotência já usada em outra ação.");
          }
          const detail = await orderDetailTx(
            tx, ctx, orderId, now, timezone);
          return { ...detail, timezone, role, replayed: true };
        }
      }
      if (input.expectedVersion !== undefined
        && input.expectedVersion !== step.version) {
        throw new ApiError(409, "versao_desatualizada",
          "A etapa mudou desde a leitura. Recarregue.");
      }
      if (["concluida", "cancelada"].includes(order.status)) {
        throw new ApiError(409, "ordem_encerrada",
          "Ordem concluída/cancelada não executa checklist.");
      }
      const reason = input.reason?.trim() || null;
      const event = async (type: string, from: string, to: string,
        summary: any = {}) => {
        await insertProductionOrderEventTx(tx, ctx, orderId, type,
          from, to, {
            reason, productionStepId: stepId,
            idempotencyKey: input.idempotencyKey ?? null,
            summary: { action: input.action, stepId,
              stepTitle: step.title, ...summary },
          });
      };
      const updateStep = async (sets: string, params: unknown[]) => {
        await tx.query(
          `update public.production_steps set ${sets},
             version=version+1, updated_by=$${params.length + 3}
           where company_id=$1 and id=$2 and version=$${params.length + 4}`,
          [ctx.companyId, stepId, ...params, ctx.userId,
            step.version]);
      };

      if (input.action === "atribuir") {
        if (["concluida", "ignorada"].includes(step.status)) {
          throw new ApiError(409, "etapa_encerrada",
            "Etapa encerrada não muda de responsável.");
        }
        await assertAssigneeTx(tx, ctx, input.assigneeUserId);
        await updateStep("assignee_user_id=$3",
          [input.assigneeUserId ?? null]);
        await event("responsavel_alterado", step.status, step.status,
          { before: step.assignee_user_id ?? null,
            after: input.assigneeUserId ?? null });
      } else if (input.action === "iniciar"
        || input.action === "retomar") {
        if (step.status === "em_andamento") {
          const detail = await orderDetailTx(
            tx, ctx, orderId, now, timezone);
          return { ...detail, timezone, role, replayed: true };
        }
        if (!["pendente", "pausada"].includes(step.status)) {
          throw new ApiError(409, "transicao_invalida",
            `Etapa em ${step.status} não pode ser iniciada.`);
        }
        if (order.status === "bloqueada") {
          throw new ApiError(409, "ordem_bloqueada",
            "Desbloqueie a ordem antes de executar o checklist.");
        }
        // Primeira etapa (ou retomada) move ordem e encomenda.
        await startOrderTx(tx, ctx, order, {
          now, acknowledgeShortage: input.acknowledgeShortage,
          reason, source: "etapa",
        });
        const pausedSeconds = Number(step.paused_seconds)
          + (step.status === "pausada" && step.paused_at
            ? Math.max(0, Math.floor((now.getTime()
              - new Date(step.paused_at).getTime()) / 1000))
            : 0);
        await updateStep(
          `status='em_andamento',
           started_at=coalesce(started_at, $3::timestamptz),
           paused_at=null, paused_seconds=$4`,
          [now.toISOString(), pausedSeconds]);
        await event("etapa_iniciada", step.status, "em_andamento");
      } else if (input.action === "pausar") {
        if (step.status !== "em_andamento") {
          throw new ApiError(409, "transicao_invalida",
            "Só etapa em andamento pode ser pausada.");
        }
        await updateStep("status='pausada', paused_at=$3",
          [now.toISOString()]);
        await event("etapa_pausada", step.status, "pausada");
      } else if (input.action === "concluir") {
        if (!["pendente", "em_andamento", "pausada"]
          .includes(step.status)) {
          throw new ApiError(409, "transicao_invalida",
            `Etapa em ${step.status} não pode ser concluída.`);
        }
        if (order.status === "bloqueada") {
          throw new ApiError(409, "ordem_bloqueada",
            "Desbloqueie a ordem antes de executar o checklist.");
        }
        if (NOT_STARTED.includes(order.status)
          || order.status === "pausada") {
          await startOrderTx(tx, ctx, order, {
            now, acknowledgeShortage: input.acknowledgeShortage,
            reason, source: "etapa",
          });
        }
        const duration = step.started_at
          ? elapsedSeconds({
            startedAt: step.started_at, endedAt: now,
            pausedSeconds: Number(step.paused_seconds),
            pausedAt: step.status === "pausada"
              ? step.paused_at : null,
          })
          : null;
        await updateStep(
          `status='concluida', completed_at=$3, completed_by=$4,
           paused_at=null, duration_seconds=$5,
           notes=coalesce($6, notes)`,
          [now.toISOString(), ctx.userId, duration,
            input.notes?.trim() || null]);
        await event("etapa_concluida", step.status, "concluida",
          { durationSeconds: duration,
            startedBeforeCompletion: !!step.started_at });
      } else if (input.action === "ignorar") {
        if (["concluida", "ignorada"].includes(step.status)) {
          throw new ApiError(409, "etapa_encerrada",
            "Etapa encerrada não é ignorada de novo.");
        }
        if (!reason) {
          throw new ApiError(400, "dispensa_sem_motivo",
            "Ignorar etapa exige motivo.");
        }
        if (step.is_required) requireAdmin(role);
        await updateStep(
          `status='ignorada', ignored_by=$3, ignore_reason=$4,
           paused_at=null`,
          [ctx.userId, reason]);
        await event("etapa_ignorada", step.status, "ignorada",
          { isRequired: step.is_required });
      } else if (input.action === "bloquear") {
        if (!["pendente", "em_andamento", "pausada"]
          .includes(step.status)) {
          throw new ApiError(409, "transicao_invalida",
            `Etapa em ${step.status} não pode ser bloqueada.`);
        }
        if (!reason) {
          throw new ApiError(400, "bloqueio_sem_motivo",
            "Bloquear a etapa exige motivo.");
        }
        await updateStep(
          `status='bloqueada', block_reason=$3,
           paused_at=case when status='em_andamento'
             then $4::timestamptz else paused_at end`,
          [reason, now.toISOString()]);
        await event("etapa_bloqueada", step.status, "bloqueada");
      } else if (input.action === "desbloquear") {
        if (step.status !== "bloqueada") {
          throw new ApiError(409, "transicao_invalida",
            "Só etapa bloqueada pode ser desbloqueada.");
        }
        const nextStatus = step.paused_at
          ? "pausada"
          : step.started_at ? "em_andamento" : "pendente";
        await updateStep("status=$3, block_reason=null",
          [nextStatus]);
        await event("etapa_desbloqueada", "bloqueada", nextStatus);
      }
      await audit(tx, ctx, `etapa_${input.action}`,
        "production_steps", stepId, { orderId, reason });
      const detail = await orderDetailTx(tx, ctx, orderId, now, timezone);
      return { ...detail, timezone, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------- sugestões e agenda
async function unallocatedDemandsTx(
  tx: Tx, ctx: Ctx, now: Date, timezone: string,
) {
  const rows = (await tx.query(
    `select d.*, o.order_number, o.order_year,
       o.status as order_status, o.scheduled_start_at,
       o.customer_snapshot, c.name as live_customer_name
     from public.production_demands d
     left join public.sales_orders_operational o
       on o.company_id=d.company_id and o.id=d.sales_order_id
     left join public.customers_operational c
       on c.company_id=o.company_id and c.id=o.customer_id
     where d.company_id=$1 and d.is_current
       and d.status in ('pendente','planejada','em_producao',
         'parcialmente_concluida','bloqueada')
       and d.qty_allocated < d.qty_required
     order by (d.priority_score + d.manual_priority_adjustment) desc,
       d.planned_date asc nulls last, d.due_at asc nulls last,
       d.created_at asc
     limit 200`, [ctx.companyId])).rows as any[];
  return rows.map((r) => shapeDemand(r, now, timezone));
}

export function groupingSuggestionsFromDemands(
  demands: ReturnType<typeof shapeDemand>[],
) {
  const groups = new Map<string, typeof demands>();
  for (const demand of demands) {
    if (!demand.groupingKey || demand.mode !== "insumos"
      || demand.customization) continue;
    const key = `${demand.groupingKey}|${demand.plannedDate ?? "-"}`;
    const group = groups.get(key) ?? [];
    group.push(demand);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.length >= 2)
    .map(([key, group]) => ({
      key,
      groupingKey: group[0].groupingKey,
      name: group[0].name,
      variantName: group[0].variantName,
      flavorName: group[0].flavorName,
      sizeLabel: group[0].sizeLabel,
      commercialUnit: group[0].commercialUnit,
      plannedDate: group[0].plannedDate,
      demandCount: group.length,
      salesOrderCount: new Set(
        group.map((d) => d.salesOrderId)).size,
      qtyRemainingTotal: group.reduce(
        (sum, d) => sum + d.qtyRemainingToAllocate, 0),
      estimatedActiveMinutes: group.some(
        (d) => d.estimatedActiveMinutes === null)
        ? null
        : group.reduce((sum, d) => sum
          + Math.ceil((d.estimatedActiveMinutes ?? 0)
            * d.qtyRemainingToAllocate / d.qtyRequired), 0),
      demands: group.map((d) => ({
        demandId: d.id, salesOrderId: d.salesOrderId,
        orderLabel: d.orderLabel, customerName: d.customerName,
        qtyRemainingToAllocate: d.qtyRemainingToAllocate,
        plannedDate: d.plannedDate, dueAt: d.dueAt,
      })),
    }))
    .sort((a, b) => (a.plannedDate ?? "9999")
      .localeCompare(b.plannedDate ?? "9999")
      || b.qtyRemainingTotal - a.qtyRemainingTotal);
}

export async function getProductionGroupingSuggestions(
  db: Database, ctx: Ctx, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const timezone = await companyTimezoneTx(tx, ctx);
    const settings = await productionSettingsTx(tx, ctx);
    const unallocated = await unallocatedDemandsTx(
      tx, ctx, now, timezone);
    return {
      items: groupingSuggestionsFromDemands(unallocated),
      unallocatedDemands: unallocated,
      groupingMode: settings.groupingMode,
      groupingWindowDays: settings.groupingWindowDays,
      timezone, role,
    };
  });
}

/**
 * Agrupamento automático só quando a empresa configurou
 * grouping_mode='automatico' (padrão é sugestão confirmada).
 * Roda na sincronização explícita/agenda, é idempotente pela
 * chave determinística do grupo e nunca agrupa item diferente,
 * personalizado ou fora da janela. Grupo que geraria excedente
 * sem destino é pulado com aviso, não forçado.
 */
export async function autoGroupProductionDemandsTx(
  tx: Tx, ctx: Ctx, opts: { now: Date; role: string },
) {
  const settings = await productionSettingsTx(tx, ctx);
  if (settings.groupingMode !== "automatico") {
    return { created: 0, skipped: [] as string[], orderIds: [] };
  }
  const timezone = await companyTimezoneTx(tx, ctx);
  const unallocated = await unallocatedDemandsTx(
    tx, ctx, opts.now, timezone);
  const suggestions = groupingSuggestionsFromDemands(unallocated);
  let created = 0;
  const skipped: string[] = [];
  const orderIds: string[] = [];
  for (const suggestion of suggestions) {
    const fingerprint = payloadHash({
      demands: suggestion.demands.map((d) => ({
        demandId: d.demandId, qty: d.qtyRemainingToAllocate,
      })).sort((a, b) => a.demandId.localeCompare(b.demandId)),
      plannedDate: suggestion.plannedDate,
    }).slice(0, 32);
    try {
      const result = await createProductionOrdersTx(tx, ctx, {
        idempotencyKey: `auto-agrupar:${fingerprint}`,
        allocations: suggestion.demands.map((d) => ({
          demandId: d.demandId, qty: d.qtyRemainingToAllocate,
        })),
        splitInto: 1,
        plannedDate: suggestion.plannedDate,
        manualPriorityAdjustment: 0,
      } as ProductionOrderCreateInput, opts);
      if (!result.replayed) created += result.items.length;
      for (const item of result.items) {
        orderIds.push(item.item.id);
      }
    } catch (e) {
      if (e instanceof ApiError
        && e.code === "excedente_sem_destino") {
        skipped.push(
          `${suggestion.name}: excedente sem destino configurado`);
        continue;
      }
      throw e;
    }
  }
  return { created, skipped, orderIds };
}

/**
 * Sincronização/backfill explícita + agrupamento automático
 * configurado. É o que a tela /producao dispara uma vez ao abrir
 * (member+; viewer só lê a agenda, sem disparar sincronização).
 */
export async function syncProduction(
  db: Database, ctx: Ctx,
  input: { salesOrderId?: string | null } = {},
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  const base = await syncProductionDemands(db, ctx, input, { now });
  try {
    const { autoGroup, notifications } = await db.asUser(
      ctx.userId, async (tx) => {
        const role = await roleOf(tx, ctx);
        requireWrite(role);
        const grouped = await autoGroupProductionDemandsTx(
          tx, ctx, { now, role });
        const notified = await syncProductionNotificationsTx(
          tx, ctx, now);
        return { autoGroup: grouped, notifications: notified };
      });
    return { ...base, autoGroup, notifications };
  } catch (e) { mapProductionDbError(e); }
}

export async function getProductionAgenda(
  db: Database, ctx: Ctx, query: ProductionAgendaQuery,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const timezone = await companyTimezoneTx(tx, ctx);
    const settings = await productionSettingsTx(tx, ctx);
    const todayKey = dateKeyInTimezone(now, timezone);
    const date = query.date ?? todayKey;
    const rangeEnd = query.view === "semana"
      ? addDaysToDateKey(date, 6) : date;
    const exceptions = await capacityDaysMapTx(tx, ctx);

    const orderParams: unknown[] = [ctx.companyId];
    let orderWhere = `o.company_id=$1 and o.status in
      ('planejada','aguardando_material','pronta_para_iniciar',
       'em_andamento','pausada','bloqueada')`;
    if (query.status) {
      orderParams.push(query.status);
      orderWhere += ` and o.status=$${orderParams.length}`;
    }
    if (query.assigneeUserId) {
      orderParams.push(query.assigneeUserId);
      orderWhere += ` and o.assignee_user_id=$${orderParams.length}`;
    }
    const orderRows = (await tx.query(
      `${ORDER_SELECT} where ${orderWhere}
       order by o.planned_date asc nulls last,
         (o.priority_score + o.manual_priority_adjustment) desc,
         o.due_at asc nulls last, o.created_at asc`,
      orderParams)).rows as any[];
    const shaped = orderRows.map(
      (r) => shapeProductionOrder(r, now, timezone));
    const inRange = shaped.filter((o) => o.plannedDate
      && o.plannedDate >= date && o.plannedDate <= rangeEnd);
    const overdue = shaped.filter((o) => o.isOverdue
      && !(o.plannedDate && o.plannedDate >= date
        && o.plannedDate <= rangeEnd));
    const withoutDate = shaped.filter((o) => !o.plannedDate);
    const upcoming = shaped.filter((o) => o.plannedDate
      && o.plannedDate > rangeEnd);

    const unallocated = await unallocatedDemandsTx(
      tx, ctx, now, timezone);
    const suggestions = groupingSuggestionsFromDemands(unallocated);

    // Carga/capacidade por dia do período (ordens + demanda não
    // alocada proporcional, sem dupla contagem).
    const days = [];
    for (let key = date; diffDateKeys(key, rangeEnd) >= 0;
      key = addDaysToDateKey(key, 1)) {
      const exception = exceptions.get(key);
      const working = exception
        ? exception.isOpen
        : settings.workingDays.includes(
          ((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7) + 1);
      const capacityMinutes = exception
        ? (exception.isOpen
          ? (exception.capacityMinutes
            ?? settings.dailyCapacityMinutes)
          : 0)
        : working ? settings.dailyCapacityMinutes : 0;
      const dayOrders = shaped.filter((o) => o.plannedDate === key);
      const dayDemands = unallocated.filter(
        (d) => d.plannedDate === key);
      const loadMinutes = dayOrders.reduce(
        (sum, o) => sum + (o.estimatedActiveMinutes ?? 0), 0)
        + dayDemands.reduce((sum, d) => sum
          + Math.ceil((d.estimatedActiveMinutes ?? 0)
            * d.qtyRemainingToAllocate / d.qtyRequired), 0);
      const unknownLoadCount = dayOrders.filter(
        (o) => o.estimatedActiveMinutes === null).length
        + dayDemands.filter(
          (d) => d.estimatedActiveMinutes === null).length;
      days.push({
        date: key, isToday: key === todayKey,
        isWorkingDay: working, isOpen: exception
          ? exception.isOpen : working,
        isException: !!exception,
        orderCount: dayOrders.length,
        unallocatedDemandCount: dayDemands.length,
        ...capacityLoad({
          loadMinutes, unknownLoadCount, capacityMinutes,
        }),
      });
    }

    // Responsáveis: membros da empresa, capacidade individual ou
    // geral, carga das ordens do dia selecionado.
    const memberRows = (await tx.query(
      `select m.user_id, m.role as member_role, p.display_name,
         c.daily_capacity_minutes, c.working_days, c.is_active
       from public.company_members m
       left join public.profiles p on p.id=m.user_id
       left join public.production_member_capacity c
         on c.company_id=m.company_id and c.user_id=m.user_id
       where m.company_id=$1
       order by p.display_name, m.user_id`,
      [ctx.companyId])).rows as any[];
    const members = memberRows.map((m) => {
      const memberOrders = shaped.filter(
        (o) => o.assigneeUserId === m.user_id
          && o.plannedDate === date);
      const loadMinutes = memberOrders.reduce(
        (sum, o) => sum + (o.estimatedActiveMinutes ?? 0), 0);
      const capacityMinutes = m.is_active === false
        ? 0
        : (num(m.daily_capacity_minutes)
          ?? settings.dailyCapacityMinutes);
      return {
        userId: m.user_id, displayName: m.display_name ?? null,
        role: m.member_role,
        dailyCapacityMinutes: num(m.daily_capacity_minutes),
        workingDays: m.working_days
          ? (m.working_days as any[]).map(Number) : null,
        isActive: m.is_active ?? true,
        orderCount: memberOrders.length,
        ...capacityLoad({
          loadMinutes,
          unknownLoadCount: memberOrders.filter(
            (o) => o.estimatedActiveMinutes === null).length,
          capacityMinutes,
        }),
      };
    });

    // Materiais do recorte (etapa 3): pendência somada por item,
    // disponível/compras descontados uma única vez.
    const materialByItem = new Map<string, any>();
    for (const order of [...inRange, ...overdue]) {
      const computed = await computeOrderMaterialsTx(
        tx, ctx, order.id);
      for (const line of computed.items) {
        const current = materialByItem.get(line.stockItemId) ?? {
          stockItemId: line.stockItemId, itemName: line.itemName,
          baseUnitCode: line.baseUnitCode, qtyPending: Dec.zero(),
          qtyAvailableFree: line.qtyAvailableFree,
          qtyOnOrderUsable: line.qtyOnOrderUsable,
          qtyOnOrderUncertain: line.qtyOnOrderUncertain,
        };
        current.qtyPending = current.qtyPending.add(line.qtyPending);
        materialByItem.set(line.stockItemId, current);
      }
    }
    const materialItems = [...materialByItem.values()].map((line) => {
      const shortage = line.qtyPending
        .sub(line.qtyAvailableFree).sub(line.qtyOnOrderUsable);
      return {
        stockItemId: line.stockItemId, itemName: line.itemName,
        baseUnitCode: line.baseUnitCode,
        qtyPending: Number(line.qtyPending.toString()),
        qtyAvailableFree: Number(line.qtyAvailableFree.toString()),
        qtyOnOrderUsable: Number(line.qtyOnOrderUsable.toString()),
        qtyOnOrderUncertain: Number(
          line.qtyOnOrderUncertain.toString()),
        qtyShortage: Number(
          (shortage.isPositive() ? shortage : Dec.zero())
            .toString()),
      };
    }).filter((i) => i.qtyPending > 0)
      .sort((a, b) => b.qtyShortage - a.qtyShortage
        || a.itemName.localeCompare(b.itemName));

    const selectedDay = days[0];
    return {
      materialsSummary: {
        pendingItems: materialItems.length,
        shortageItems: materialItems
          .filter((i) => i.qtyShortage > 0).length,
        items: materialItems.slice(0, 20),
      },
      date, view: query.view, rangeEnd, today: todayKey,
      timezone, role,
      settings: {
        groupingMode: settings.groupingMode,
        groupingWindowDays: settings.groupingWindowDays,
        batchIncrement: settings.batchIncrement,
        surplusDestination: settings.surplusDestination,
        requireChecklist: settings.requireChecklist,
        dailyCapacityMinutes: settings.dailyCapacityMinutes,
        capacityConfigured:
          settings.dailyCapacityMinutes !== null,
      },
      summary: {
        ordersInRange: inRange.length,
        overdue: overdue.length,
        blocked: shaped.filter((o) => o.status === "bloqueada")
          .length,
        awaitingMaterial: shaped.filter(
          (o) => o.status === "aguardando_material").length,
        unassigned: shaped.filter((o) => !o.assigneeUserId).length,
        withoutDate: withoutDate.length,
        unallocatedDemands: unallocated.length,
        groupingSuggestions: suggestions.length,
        loadMinutes: selectedDay?.loadMinutes ?? 0,
        capacityMinutes: selectedDay?.capacityMinutes ?? null,
        capacityConfigured: selectedDay?.capacityConfigured ?? false,
        overCapacity: selectedDay?.overCapacity ?? false,
        utilizationPct: selectedDay?.utilizationPct ?? null,
        unknownLoadCount: selectedDay?.unknownLoadCount ?? 0,
      },
      days,
      orders: inRange,
      overdueOrders: overdue,
      withoutDateOrders: withoutDate,
      upcomingOrders: upcoming.slice(0, 50),
      unallocatedDemands: unallocated,
      groupingSuggestions: suggestions,
      members,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Produção manual para estoque (Fase 6, etapa 3)                     */
/* ------------------------------------------------------------------ */

const MANUAL_OPTION_SELECT = `
  select v.id as variant_id, v.name as variant_name,
    v.size_label, v.yield_qty as variant_yield_qty,
    v.flavor_id, f.name as flavor_name,
    p.id as product_id, p.name as product_name,
    p.description as product_description, p.category_id,
    link.recipe_id, link.scale_factor,
    r.name as recipe_name,
    rv.id as recipe_version_id, rv.version_number,
    rv.yield_qty as recipe_yield_qty,
    rv.yield_unit_code as recipe_yield_unit_code,
    rv.prep_minutes, rv.oven_minutes, rv.rest_minutes,
    rv.labor_minutes,
    s.id as stock_item_id, s.base_unit_code,
    s.track_stock, s.is_active as stock_is_active,
    s.lot_tracking
  from public.product_variants_operational v
  join public.products p
    on p.company_id=v.company_id and p.id=v.product_id
  left join public.flavors f
    on f.company_id=v.company_id and f.id=v.flavor_id
  join public.product_variant_recipes link
    on link.company_id=v.company_id
   and link.product_variant_id=v.id
   and link.is_primary and link.deleted_at is null
  join public.recipes r
    on r.company_id=link.company_id and r.id=link.recipe_id
   and r.deleted_at is null and r.status='ativa'
  join lateral (
    select rv2.* from public.recipe_versions_operational rv2
    where rv2.company_id=link.company_id
      and rv2.recipe_id=link.recipe_id
      and rv2.status='publicada'
    order by (rv2.id = link.recipe_version_id) desc,
      rv2.version_number desc
    limit 1
  ) rv on true
  left join public.stock_items s
    on s.company_id=v.company_id and s.product_variant_id=v.id
   and s.deleted_at is null
  where v.company_id=$1 and v.deleted_at is null and v.is_active
    and p.deleted_at is null and p.status='ativo'
    and p.product_type='produzido'`;

/** Variações produzidas com ficha principal publicada (manual). */
export async function getProductionManualOptions(
  db: Database, ctx: Ctx,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const rows = (await tx.query(
        `${MANUAL_OPTION_SELECT}
         order by p.name, v.sort_order, v.name`,
        [ctx.companyId])).rows as any[];
      return {
        role,
        items: rows.map((r) => ({
          productVariantId: r.variant_id,
          productId: r.product_id, productName: r.product_name,
          variantName: r.variant_name, flavorName: r.flavor_name,
          sizeLabel: r.size_label ?? null,
          recipeId: r.recipe_id, recipeName: r.recipe_name,
          recipeVersionId: r.recipe_version_id,
          recipeVersionNumber: r.version_number,
          recipeYieldQty: Number(r.recipe_yield_qty),
          recipeYieldUnitCode: r.recipe_yield_unit_code,
          variantYieldQty: num(r.variant_yield_qty),
          scaleFactor: Number(r.scale_factor),
          stockItemId: r.stock_item_id ?? null,
          baseUnitCode: r.base_unit_code ?? null,
          trackStock: !!r.track_stock && !!r.stock_is_active,
          lotTracking: r.lot_tracking ?? null,
          eligible: !!r.stock_item_id && !!r.track_stock
            && !!r.stock_is_active,
          ineligibleReason: !r.stock_item_id
            ? "Variação sem item de estoque cadastrado."
            : !r.track_stock || !r.stock_is_active
              ? "Item da variação sem controle de saldo ativo; "
                + "ative a política do item (owner/admin)."
              : null,
        })),
      };
    });
  } catch (e) { mapProductionDbError(e); }
}

/**
 * Produção manual para estoque: demanda/ordem/alocação/checklist
 * próprios, reserva própria dos insumos (parcial explícita se
 * faltar) e entrada do produto acabado na conclusão. Exige ficha
 * principal publicada e item da variação controlando saldo —
 * sem inventar material, custo ou política de estoque.
 */
export async function createProductionManualOrder(
  db: Database, ctx: Ctx, input: ProductionManualOrderInput,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  const hash = payloadHash({
    productVariantId: input.productVariantId, qty: input.qty,
    plannedDate: input.plannedDate ?? null,
    plannedStartTime: input.plannedStartTime ?? null,
    plannedEndTime: input.plannedEndTime ?? null,
    assigneeUserId: input.assigneeUserId ?? null,
    checklistTemplateId: input.checklistTemplateId ?? null,
    batchIncrement: input.batchIncrement ?? null,
    manualPriorityAdjustment: input.manualPriorityAdjustment,
    notes: input.notes ?? null,
  });
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const timezone = await companyTimezoneTx(tx, ctx);
      const settings = await productionSettingsTx(tx, ctx);
      const existing = (await tx.query(
        `select * from public.production_orders
         where company_id=$1 and creation_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash
          || existing.kind !== "manual_estoque") {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        const detail = await orderDetailTx(
          tx, ctx, existing.id, now, timezone);
        return { ...detail, timezone, role, replayed: true };
      }
      await assertAssigneeTx(tx, ctx, input.assigneeUserId);
      const option = (await tx.query(
        `${MANUAL_OPTION_SELECT} and v.id=$2`,
        [ctx.companyId, input.productVariantId])).rows[0] as any;
      if (!option) {
        throw new ApiError(400, "variacao_sem_ficha",
          "Variação produzida com ficha principal publicada não "
          + "encontrada; produção manual não inventa ingredientes.");
      }
      if (!option.stock_item_id || !option.track_stock
        || !option.stock_is_active) {
        throw new ApiError(400, "item_sem_controle_saldo",
          "O item da variação não controla saldo ativo: ative a "
          + "política do item (owner/admin) antes de produzir "
          + "para estoque.");
      }
      const qty = dec(input.qty);
      const math = demandRecipeMath({
        mode: "insumos", quantity: input.qty,
        recipeScaleFactor: option.scale_factor,
        recipeYieldQty: option.recipe_yield_qty,
        variantYieldQty: option.variant_yield_qty,
        prepMinutes: num(option.prep_minutes),
        ovenMinutes: num(option.oven_minutes),
        restMinutes: num(option.rest_minutes),
        laborMinutes: num(option.labor_minutes),
      });
      const increment = input.batchIncrement
        ?? settings.batchIncrement;
      const plan = productionBatchPlan({
        qtyAllocated: qty.format(6),
        exactBatches: math.recipeBatches,
        batchIncrement: increment,
      });
      const surplus = dec(plan.surplusQty);
      const plannedDate = input.plannedDate
        ?? dateKeyInTimezone(now, timezone);
      const warnings = new Set<string>();
      if (!input.assigneeUserId) warnings.add("sem_responsavel");
      if (surplus.isPositive()) warnings.add("excedente_para_estoque");
      const demand = (await tx.query(
        `insert into public.production_demands(
           company_id, origin, demand_revision, generation_key,
           source_fingerprint, is_current, item_kind, mode, status,
           product_id, product_variant_id, flavor_id, recipe_id,
           recipe_version_id, name_snapshot, variant_name_snapshot,
           flavor_name_snapshot, size_label_snapshot,
           description_snapshot, notes_snapshot, commercial_unit,
           qty_required, qty_allocated, recipe_scale_factor,
           recipe_yield_qty, variant_yield_qty, recipe_batches,
           estimated_active_minutes, estimated_passive_minutes,
           planned_date, priority_score, manual_priority_adjustment,
           warnings, created_by, updated_by)
         values ($1,'manual_estoque',1,$2,$3,true,'catalogo',
           'insumos','planejada',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
           $14,$15,$16,$16,$17,$18,$19,$20,$21,$22,$23,10,$24,$25,
           $26,$26)
         returning *`,
        [ctx.companyId,
          `manual:${hash.slice(0, 40)}`, hash,
          option.product_id, option.variant_id, option.flavor_id,
          option.recipe_id, option.recipe_version_id,
          option.product_name, option.variant_name,
          option.flavor_name, option.size_label,
          option.product_description, input.notes ?? null,
          option.base_unit_code, qty.format(6),
          option.scale_factor, option.recipe_yield_qty,
          option.variant_yield_qty, math.recipeBatches,
          math.estimatedActiveMinutes, math.estimatedPassiveMinutes,
          plannedDate, input.manualPriorityAdjustment,
          [...warnings].sort(), ctx.userId])).rows[0] as any;
      const checklist = await buildChecklistTx(
        tx, ctx, demand, input.checklistTemplateId);
      const estimated = orderEstimatedMinutes({
        plannedBatches: plan.plannedBatches,
        prepMinutes: num(option.prep_minutes),
        ovenMinutes: num(option.oven_minutes),
        restMinutes: num(option.rest_minutes),
        laborMinutes: num(option.labor_minutes),
      });
      const year = yearInTimezone(now, timezone);
      const orderNumber = await nextOrderNumberTx(tx, ctx, year);
      const todayKey = dateKeyInTimezone(now, timezone);
      const initialStatus = diffDateKeys(todayKey, plannedDate) > 0
        ? "planejada" : "pronta_para_iniciar";
      const order = (await tx.query(
        `insert into public.production_orders(
           company_id, order_number, order_year, kind, mode, status,
           name_snapshot, variant_name_snapshot, flavor_name_snapshot,
           size_label_snapshot, description_snapshot, notes_snapshot,
           product_id, product_variant_id, flavor_id, recipe_id,
           recipe_version_id, commercial_unit, qty_allocated_total,
           qty_planned, surplus_qty, surplus_destination,
           surplus_status, exact_recipe_batches,
           planned_recipe_batches, batch_increment, batch_index,
           batch_total, planned_date, planned_start_time,
           planned_end_time, priority_score,
           manual_priority_adjustment, assignee_user_id,
           checklist_template_id, checklist_source, require_checklist,
           estimated_active_minutes, estimated_passive_minutes,
           warnings, creation_key, idempotency_key, payload_hash,
           created_by, updated_by)
         values ($1,$2,$3,'manual_estoque','insumos',$4,$5,$6,$7,$8,
           $9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
           $23,$24,1,1,$25,$26,$27,10,$28,$29,$30,$31,$32,$33,$34,
           $35,$36,$37,$38,$39,$39)
         returning *`,
        [ctx.companyId, orderNumber, year, initialStatus,
          option.product_name, option.variant_name,
          option.flavor_name, option.size_label,
          option.product_description, input.notes ?? null,
          option.product_id, option.variant_id, option.flavor_id,
          option.recipe_id, option.recipe_version_id,
          option.base_unit_code, plan.qtyAllocated, plan.qtyPlanned,
          plan.surplusQty,
          surplus.isPositive() ? "estoque" : "nao_gerar",
          surplus.isPositive() ? "pendente_estoque" : "nenhum",
          plan.exactBatches, plan.plannedBatches, increment,
          plannedDate,
          input.plannedStartTime ?? settings.defaultStartTime,
          input.plannedEndTime ?? settings.defaultEndTime,
          input.manualPriorityAdjustment,
          input.assigneeUserId ?? null, checklist.templateId,
          checklist.source, settings.requireChecklist,
          estimated.active, estimated.passive,
          [...warnings].sort(), input.idempotencyKey,
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      await tx.query(
        `insert into public.production_order_allocations(
           company_id, production_order_id, demand_id, qty_allocated,
           recipe_batches_allocated, status, created_by, updated_by)
         values ($1,$2,$3,$4,$5,'planejada',$6,$6)`,
        [ctx.companyId, order.id, demand.id, qty.format(6),
          math.recipeBatches, ctx.userId]);
      for (const [stepIndex, step] of checklist.steps.entries()) {
        await tx.query(
          `insert into public.production_steps(
             company_id, production_order_id, template_step_id,
             recipe_section_id, title, instruction, step_kind,
             is_required, sort_order, estimated_active_minutes,
             estimated_passive_minutes, created_by, updated_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
          [ctx.companyId, order.id, step.templateStepId,
            step.recipeSectionId, step.title, step.instruction,
            step.stepKind, step.isRequired, stepIndex,
            step.estimatedActiveMinutes,
            step.estimatedPassiveMinutes, ctx.userId]);
      }
      // Reserva própria: integral se couber, parcial explícita do
      // que existe se faltar (pendência registrada, sem inventar).
      const top = await topUpOwnReservationTx(tx, ctx, order, {
        allowPartial: true, now,
      });
      const materials = await refreshProductionMaterialRequirementsTx(
        tx, ctx, order.id);
      const shortage = materials.items.some(
        (i) => i.qtyShortage.isPositive());
      if (shortage) warnings.add("falta_material");
      await tx.query(
        `update public.production_orders
         set own_reservation_id=$3,
             status=$4, warnings=$5, version=version+1,
             updated_by=$6
         where company_id=$1 and id=$2`,
        [ctx.companyId, order.id, top.reservationId,
          shortage ? "aguardando_material" : initialStatus,
          [...warnings].sort(), ctx.userId]);
      await insertProductionOrderEventTx(tx, ctx, order.id,
        "gerada", null,
        shortage ? "aguardando_material" : initialStatus, {
          summary: {
            action: "criar_manual_estoque",
            qty: Number(qty.format(6)),
            qtyPlanned: Number(plan.qtyPlanned),
            surplusQty: Number(plan.surplusQty),
            ownReservationId: top.reservationId,
            shortage,
            pending: materials.items
              .filter((i) => i.qtyPending.isPositive())
              .map((i) => ({
                stockItemId: i.stockItemId, itemName: i.itemName,
                qtyPending: i.qtyPending.toString(),
                baseUnitCode: i.baseUnitCode,
              })),
          },
        });
      await audit(tx, ctx, "create", "production_orders", order.id, {
        label: `PRO-${year}-${String(orderNumber).padStart(4, "0")}`,
        kind: "manual_estoque", qtyPlanned: Number(plan.qtyPlanned),
      });
      const detail = await orderDetailTx(
        tx, ctx, order.id, now, timezone);
      return { ...detail, timezone, role, replayed: false };
    });
  } catch (e) { mapProductionDbError(e); }
}
