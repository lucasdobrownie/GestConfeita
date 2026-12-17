/**
 * Perdas, retrabalho, disposição de WIP, notificações internas e
 * relatórios operacionais da produção (Fase 6, etapa 4; plano
 * §2.2, §2.4, §3.8, §3.9, §3.10, §4 etapa 4).
 *
 * - Ocorrência é registro próprio e imutável: perda de material/
 *   produto, retrabalho, falta, equipamento, atraso, outro e
 *   disposição de WIP, com motivo, autor, quantidade e ordem gerada.
 * - Perda de produto pode gerar fornada complementar e retrabalho
 *   gera ordem filha ligada à original (refazer com ficha/material
 *   extra rastreável, ou corrigir como tarefa manual sem inventar
 *   ingredientes). A demanda só fecha com quantidade boa suficiente.
 * - Mudança/cancelamento depois do início: libera só o não
 *   consumido; WIP, material consumido e produto aproveitável têm
 *   disposição explícita de owner/admin (perda, estoque, retrabalho
 *   ou outra demanda), parcial ou completa, sem apagar histórico.
 * - Notificações internas deduplicadas por condição (atraso,
 *   bloqueio, falta de material, sem responsável, capacidade
 *   excedida, disposição pendente e produção de hoje); condição
 *   resolvida fecha, condição que volta reabre. Nenhum envio
 *   externo é fingido.
 * - Relatórios são operacionais (hoje, atrasadas, bloqueadas,
 *   concluídas, perdas, carga/capacidade): não são os relatórios
 *   gerenciais da Fase 8 nem lançamento financeiro da Fase 7.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  PRODUCTION_DISPOSITION_LABEL,
  PRODUCTION_DISPOSITION_STATUS_LABEL,
  PRODUCTION_INCIDENT_KIND_LABEL, PRODUCTION_NOTIFICATION_LABEL,
  PRODUCTION_NOTIFICATION_TYPES, capacityLoad,
  isProductionOrderOverdue, productionLossPct,
} from "@/lib/domain/production";
import {
  addDaysToDateKey, dateKeyInTimezone, diffDateKeys,
  documentNumberLabel, yearInTimezone,
} from "@/lib/domain/sales";
import { stableStringify } from "@/lib/domain/stock";
import {
  ApiError, type ProductionDispositionInput,
  type ProductionIncidentCreateInput,
  type ProductionIncidentResolveInput,
  type ProductionIncidentsQuery,
  type ProductionReportsQuery,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  capacityDaysMapTx, companyTimezoneTx,
  insertProductionEventTx, insertProductionOrderEventTx,
  mapProductionDbError, productionSettingsTx,
  type ProductionOpts,
} from "@/lib/repositories/production";
import {
  refreshProductionMaterialRequirementsTx,
  topUpOwnReservationTx,
} from "@/lib/repositories/production-materials";
import { upsertNotificationTx }
  from "@/lib/repositories/notifications-core";
import {
  deductStockTx, postFinishedGoodsEntryTx,
} from "@/lib/repositories/stock-contract";
import { integrateProductionLossesTx }
  from "@/lib/repositories/finance-integrations";

const nowOf = (opts?: ProductionOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : String(v));
const dateOnly = (v: any) => (v === null || v === undefined
  ? null : v instanceof Date
    ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const num = (v: any) => (v === null || v === undefined
  ? null : Number(v));
const dec = (v: unknown) => Dec.from(String(v ?? 0));
const qty6 = (v: Dec) => v.format(6);
const EPS = Dec.from("0.000001");
const hashPayload = (value: unknown) => createHash("sha256")
  .update(stableStringify(value)).digest("hex");
const shortKey = (prefix: string, value: unknown) =>
  `${prefix}:${hashPayload(value).slice(0, 48)}`;
const OPEN_STATUSES = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
  "em_andamento", "pausada", "bloqueada",
];
const NOT_STARTED = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
];
const orderLabel = (r: any) => `PRO-${r.order_year}-`
  + String(r.order_number).padStart(4, "0");

// ------------------------------------------------------------- shapes
export function shapeProductionIncident(r: any) {
  return {
    id: r.id,
    productionOrderId: r.production_order_id,
    productionOrderLabel: r.order_number != null
      ? orderLabel(r) : null,
    allocationId: r.allocation_id ?? null,
    demandId: r.demand_id ?? null,
    salesOrderId: r.sales_order_id ?? null,
    salesOrderLabel: r.sales_order_number != null
      ? documentNumberLabel("encomenda", r.sales_order_year,
        r.sales_order_number) : null,
    kind: r.kind,
    kindLabel: PRODUCTION_INCIDENT_KIND_LABEL[
      r.kind as keyof typeof PRODUCTION_INCIDENT_KIND_LABEL]
      ?? r.kind,
    status: r.status,
    qty: num(r.qty), unitCode: r.unit_code ?? null,
    reason: r.reason, notes: r.notes ?? null,
    disposition: r.disposition ?? null,
    dispositionLabel: r.disposition
      ? PRODUCTION_DISPOSITION_LABEL[r.disposition]
        ?? r.disposition : null,
    qtyToStock: Number(r.qty_to_stock ?? 0),
    qtyLost: Number(r.qty_lost ?? 0),
    qtyRework: Number(r.qty_rework ?? 0),
    qtyOtherDemand: Number(r.qty_other_demand ?? 0),
    materialConsumedQty: num(r.material_consumed_qty),
    generatedOrderId: r.generated_order_id ?? null,
    generatedOrderLabel: r.generated_order_number != null
      ? `PRO-${r.generated_order_year}-`
        + String(r.generated_order_number).padStart(4, "0") : null,
    generatedDemandId: r.generated_demand_id ?? null,
    targetDemandId: r.target_demand_id ?? null,
    stockOperationId: r.stock_operation_id ?? null,
    summary: r.summary ?? {},
    createdBy: r.created_by,
    actorName: r.actor_name ?? null,
    resolvedAt: iso(r.resolved_at),
    resolvedBy: r.resolved_by ?? null,
    resolutionReason: r.resolution_reason ?? null,
    version: r.version,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const INCIDENT_SELECT = `
  select i.*, o.order_number, o.order_year,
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
  left join public.profiles p on p.id=i.created_by`;

async function incidentRowTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `${INCIDENT_SELECT} where i.company_id=$1 and i.id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado",
    "Ocorrência não encontrada nesta empresa.");
  return row;
}

async function orderRowTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `select * from public.production_orders
     where company_id=$1 and id=$2`, [ctx.companyId, id]))
    .rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado",
    "Ordem de produção não encontrada nesta empresa.");
  return row;
}

async function allocationsTx(tx: Tx, ctx: Ctx, orderId: string) {
  return (await tx.query(
    `select a.*, d.status as demand_status, d.origin as demand_origin,
       d.qty_required as demand_qty_required,
       d.qty_allocated as demand_qty_allocated,
       d.qty_completed_good as demand_qty_good,
       d.name_snapshot as demand_name,
       so.status as sales_order_status
     from public.production_order_allocations a
     join public.production_demands d
       on d.company_id=a.company_id and d.id=a.demand_id
     left join public.sales_orders_operational so
       on so.company_id=a.company_id and so.id=a.sales_order_id
     where a.company_id=$1 and a.production_order_id=$2
     order by a.created_at`, [ctx.companyId, orderId])).rows as any[];
}

async function assertAssigneeTx(
  tx: Tx, ctx: Ctx, userId: string | null | undefined,
) {
  if (!userId) return;
  const member = (await tx.query(
    `select user_id from public.company_members
     where company_id=$1 and user_id=$2`,
    [ctx.companyId, userId])).rows[0] as any;
  if (!member) {
    throw new ApiError(400, "responsavel_invalido",
      "Responsável precisa ser membro desta empresa.");
  }
}

/** Marco no histórico da encomenda, sem duplicar o detalhe. */
async function salesEventTx(
  tx: Tx, ctx: Ctx, salesOrderId: string | null,
  eventType: string, summary: unknown, reason?: string | null,
) {
  if (!salesOrderId) return;
  const order = (await tx.query(
    `select status from public.sales_orders_operational
     where company_id=$1 and id=$2`, [ctx.companyId, salesOrderId]))
    .rows[0] as any;
  if (!order) return;
  await tx.query(
    `insert into public.sales_order_events(
       company_id, sales_order_id, event_type, from_status,
       to_status, actor_user_id, reason, summary)
     values ($1,$2,$3,$4,$4,$5,$6,$7::jsonb)`,
    [ctx.companyId, salesOrderId, eventType, order.status,
      ctx.userId, reason ?? null, JSON.stringify(summary ?? {})]);
}

/** Material consumido líquido da ordem (evidência da disposição). */
export async function materialConsumedNetTx(
  tx: Tx, ctx: Ctx, orderId: string,
): Promise<Dec> {
  const row = (await tx.query(
    `select coalesce(sum(case
       when consumption_kind='estorno' then -qty else qty end),0)
       as qty
     from public.production_material_consumptions
     where company_id=$1 and production_order_id=$2`,
    [ctx.companyId, orderId])).rows[0] as any;
  const qty = dec(row?.qty ?? 0);
  return qty.isPositive() ? qty : Dec.zero();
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

/**
 * Ordem filha de retrabalho / fornada complementar / aproveitamento
 * em outra demanda: copia snapshots da demanda destino, checklist
 * da ordem mãe (pendente de novo) e aloca a quantidade exata.
 * Refazer usa a ficha congelada (material extra rastreável na
 * conclusão); corrigir é tarefa manual sem ingredientes inventados.
 */
export async function createChildProductionOrderTx(
  tx: Tx, ctx: Ctx, input: {
    parentOrder: any;
    demand: any;
    qty: Dec;
    kind: "retrabalho" | "encomenda" | "manual_estoque";
    mode: "insumos" | "manual_sem_ficha" | "sem_controle";
    plannedDate: string | null;
    assigneeUserId: string | null;
    reason: string;
    idempotencyKey: string;
    now: Date;
    timezone: string;
    notes?: string | null;
  },
) {
  const { parentOrder, demand, qty } = input;
  const settings = await productionSettingsTx(tx, ctx);
  const exactBatches = input.mode === "insumos"
    && demand.recipe_batches !== null
    && dec(demand.qty_required).isPositive()
    ? dec(demand.recipe_batches).mul(qty)
      .div(String(demand.qty_required))
    : null;
  if (input.mode === "insumos"
    && (!demand.recipe_id || !demand.recipe_version_id
      || !exactBatches)) {
    throw new ApiError(409, "sem_ficha_para_refazer",
      "Refazer exige ficha congelada na demanda; use corrigir "
      + "(tarefa manual) ou registre a perda sem ordem filha.");
  }
  const warnings = new Set<string>();
  if (!input.assigneeUserId) warnings.add("sem_responsavel");
  if (!input.plannedDate) warnings.add("sem_data");
  for (const w of demand.warnings ?? []) {
    if (["falta_estoque", "sem_ficha", "sem_controle"].includes(w)) {
      warnings.add(w);
    }
  }
  const todayKey = dateKeyInTimezone(input.now, input.timezone);
  const initialStatus = warnings.has("falta_estoque")
    ? "aguardando_material"
    : input.plannedDate
      && diffDateKeys(todayKey, input.plannedDate) > 0
      ? "planejada" : "pronta_para_iniciar";
  const estimatedActive = demand.estimated_active_minutes === null
    || demand.estimated_active_minutes === undefined
    ? parentOrder.estimated_active_minutes
    : Math.ceil(Number(demand.estimated_active_minutes)
      * Number(qty.toString())
      / Number(demand.qty_required));
  const estimatedPassive = demand.estimated_passive_minutes === null
    || demand.estimated_passive_minutes === undefined
    ? parentOrder.estimated_passive_minutes
    : Math.ceil(Number(demand.estimated_passive_minutes)
      * Number(qty.toString())
      / Number(demand.qty_required));
  const year = yearInTimezone(input.now, input.timezone);
  const orderNumber = await nextOrderNumberTx(tx, ctx, year);
  const hash = hashPayload({
    parentOrderId: parentOrder.id, demandId: demand.id,
    qty: qty.toString(), kind: input.kind, mode: input.mode,
    plannedDate: input.plannedDate,
    assigneeUserId: input.assigneeUserId,
  });
  const order = (await tx.query(
    `insert into public.production_orders(
       company_id, order_number, order_year, kind, mode, status,
       name_snapshot, variant_name_snapshot, flavor_name_snapshot,
       size_label_snapshot, description_snapshot,
       customization_snapshot, notes_snapshot, product_id,
       product_variant_id, flavor_id, recipe_id, recipe_version_id,
       grouping_key, commercial_unit, qty_allocated_total,
       qty_planned, surplus_qty, surplus_destination,
       surplus_status, exact_recipe_batches, planned_recipe_batches,
       batch_increment, batch_index, batch_total, planned_date,
       planned_start_time, planned_end_time, due_at, priority_score,
       manual_priority_adjustment, assignee_user_id,
       checklist_template_id, checklist_source, require_checklist,
       estimated_active_minutes, estimated_passive_minutes,
       warnings, parent_order_id, creation_key, idempotency_key,
       payload_hash, created_by, updated_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
       $16,$17,$18,$19,$20,$21,$21,0,'nao_gerar','nenhum',$22,$22,
       'exato',1,1,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,
       $35,$36,$37,$37,$38,$39,$39)
     returning *`,
    [ctx.companyId, orderNumber, year, input.kind, input.mode,
      initialStatus, demand.name_snapshot,
      demand.variant_name_snapshot, demand.flavor_name_snapshot,
      demand.size_label_snapshot, demand.description_snapshot,
      demand.customization_snapshot,
      input.notes ?? input.reason, demand.product_id,
      demand.product_variant_id, demand.flavor_id,
      input.mode === "insumos" ? demand.recipe_id : null,
      input.mode === "insumos" ? demand.recipe_version_id : null,
      input.mode === "insumos" ? demand.grouping_key : null,
      demand.commercial_unit, qty6(qty),
      exactBatches ? qty6(exactBatches) : null,
      input.plannedDate, settings.defaultStartTime,
      settings.defaultEndTime,
      demand.due_at ? iso(demand.due_at) : null,
      demand.priority_score ?? parentOrder.priority_score,
      demand.manual_priority_adjustment ?? 0,
      input.assigneeUserId, parentOrder.checklist_template_id,
      parentOrder.checklist_source, settings.requireChecklist,
      estimatedActive, estimatedPassive,
      [...warnings].sort(), parentOrder.id,
      input.idempotencyKey, hash, ctx.userId])).rows[0] as any;

  const allocation = (await tx.query(
    `insert into public.production_order_allocations(
       company_id, production_order_id, demand_id, sales_order_id,
       sales_order_item_id, qty_allocated, recipe_batches_allocated,
       status, created_by, updated_by)
     values ($1,$2,$3,$4,$5,$6,$7,'planejada',$8,$8)
     returning *`,
    [ctx.companyId, order.id, demand.id,
      demand.sales_order_id ?? null,
      demand.sales_order_item_id ?? null, qty6(qty),
      exactBatches ? qty6(exactBatches) : null, ctx.userId]))
    .rows[0] as any;
  await tx.query(
    `update public.production_demands
     set qty_allocated = qty_allocated + $3,
         status = case
           when status in ('pendente','bloqueada')
             and planned_date is not null then 'planejada'
           else status end,
         version=version+1, updated_by=$4
     where company_id=$1 and id=$2 and is_current`,
    [ctx.companyId, demand.id, qty6(qty), ctx.userId]);

  // Checklist copiado da ordem mãe como snapshot pendente; sem
  // etapas na mãe, tarefa manual genérica de conferência.
  const parentSteps = (await tx.query(
    `select * from public.production_steps
     where company_id=$1 and production_order_id=$2
     order by sort_order`, [ctx.companyId, parentOrder.id]))
    .rows as any[];
  const steps = parentSteps.length > 0 ? parentSteps : [{
    title: input.kind === "retrabalho"
      ? "Corrigir e conferir" : "Conferir e separar",
    instruction: input.reason, step_kind: "conferencia",
    is_required: true, estimated_active_minutes: null,
    estimated_passive_minutes: null, template_step_id: null,
    recipe_section_id: null,
  }];
  for (const [index, step] of steps.entries()) {
    await tx.query(
      `insert into public.production_steps(
         company_id, production_order_id, template_step_id,
         recipe_section_id, title, instruction, step_kind,
         is_required, sort_order, estimated_active_minutes,
         estimated_passive_minutes, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
      [ctx.companyId, order.id, step.template_step_id ?? null,
        step.recipe_section_id ?? null, step.title,
        step.instruction ?? null, step.step_kind,
        step.is_required, index,
        step.estimated_active_minutes ?? null,
        step.estimated_passive_minutes ?? null, ctx.userId]);
  }

  // Demanda sem encomenda (manual/retrabalho para estoque) com
  // ficha tem reserva própria; encomenda usa a reserva dela, sem
  // segunda reserva (material extra sai do livre identificado).
  let ownReservationId: string | null = null;
  if (!demand.sales_order_id && input.mode === "insumos") {
    const top = await topUpOwnReservationTx(tx, ctx, order, {
      allowPartial: true, now: input.now,
    });
    ownReservationId = top.reservationId;
  }
  const materials = await refreshProductionMaterialRequirementsTx(
    tx, ctx, order.id);
  const shortage = materials.items.some(
    (i) => i.qtyShortage.isPositive());
  if (shortage) warnings.add("falta_material");
  if (ownReservationId || shortage) {
    await tx.query(
      `update public.production_orders
       set own_reservation_id=coalesce($3, own_reservation_id),
           status=$4, warnings=$5, version=version+1,
           updated_by=$6
       where company_id=$1 and id=$2`,
      [ctx.companyId, order.id, ownReservationId,
        shortage && initialStatus !== "planejada"
          ? "aguardando_material" : initialStatus,
        [...warnings].sort(), ctx.userId]);
    order.status = shortage && initialStatus !== "planejada"
      ? "aguardando_material" : initialStatus;
    order.own_reservation_id = ownReservationId;
  }
  await insertProductionOrderEventTx(tx, ctx, order.id,
    input.kind === "retrabalho" ? "retrabalho_criado"
      : "complementar_criada", null, order.status, {
      reason: input.reason,
      summary: {
        parentOrderId: parentOrder.id,
        parentOrderLabel: orderLabel(parentOrder),
        demandId: demand.id, qty: Number(qty.toString()),
        mode: input.mode, plannedDate: input.plannedDate,
        shortage,
      },
    });
  await audit(tx, ctx, "create", "production_orders", order.id, {
    label: orderLabel(order), kind: input.kind,
    parentOrderId: parentOrder.id, qty: Number(qty.toString()),
  });
  return { order, allocation, shortage };
}

/**
 * Contabiliza perda/retrabalho numa alocação aberta: libera a
 * parcela da demanda para a ordem complementar/filha, registra a
 * saída e mantém boa+perdida fechando com o alocado. O material da
 * parcela é consumido na conclusão da mãe pelo alvo acumulado
 * (boa+perdida), sem baixa dupla aqui.
 */
async function accountAllocationLossTx(
  tx: Tx, ctx: Ctx, input: {
    order: any; allocation: any; qty: Dec; reason: string;
    destination: "perda" | "retrabalho";
    idempotencyKey: string; now: Date;
  },
) {
  const { order, allocation, qty } = input;
  const newGood = dec(allocation.qty_completed_good);
  const newLost = dec(allocation.qty_lost).add(qty);
  const done = newGood.add(newLost)
    .cmp(dec(allocation.qty_allocated).sub(EPS)) >= 0;
  await tx.query(
    `update public.production_order_allocations
     set qty_lost=$3, status=$4, version=version+1, updated_by=$5
     where company_id=$1 and id=$2 and version=$6`,
    [ctx.companyId, allocation.id, qty6(newLost),
      done ? "concluida" : allocation.status, ctx.userId,
      allocation.version]);
  const demand = (await tx.query(
    `select * from public.production_demands
     where company_id=$1 and id=$2`,
    [ctx.companyId, allocation.demand_id])).rows[0] as any;
  await tx.query(
    `update public.production_demands
     set qty_lost=qty_lost + $3,
         qty_allocated=greatest(qty_allocated - $3,
           qty_completed_good),
         status=case
           when status='concluida' then status
           when qty_completed_good > 0
             then 'parcialmente_concluida'
           else status end,
         version=version+1, updated_by=$4
     where company_id=$1 and id=$2`,
    [ctx.companyId, allocation.demand_id, qty6(qty), ctx.userId]);
  await tx.query(
    `update public.production_orders
     set qty_lost=qty_lost + $3, version=version+1, updated_by=$4
     where company_id=$1 and id=$2`,
    [ctx.companyId, order.id, qty6(qty), ctx.userId]);
  await tx.query(
    `insert into public.production_outputs(
       company_id, production_order_id, allocation_id, demand_id,
       sales_order_id, destination, is_surplus, qty_good, qty_lost,
       commercial_unit, manufactured_at, status, idempotency_key,
       payload_hash, reason, created_by, created_at)
     values ($1,$2,$3,$4,$5,$6,false,0,$7,$8,$9,'registrada',
       $10,$11,$12,$13,$14)`,
    [ctx.companyId, order.id, allocation.id, allocation.demand_id,
      allocation.sales_order_id ?? null, input.destination,
      qty6(qty), order.commercial_unit,
      input.now.toISOString().slice(0, 10),
      shortKey("prod-output-incidente", input.idempotencyKey),
      hashPayload([order.id, allocation.id, input.destination,
        qty.toString()]),
      input.reason, ctx.userId, input.now.toISOString()]);
  return demand;
}

// ------------------------------------------------------- ocorrências
export async function listProductionIncidents(
  db: Database, ctx: Ctx, query: ProductionIncidentsQuery,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const timezone = await companyTimezoneTx(tx, ctx);
      const params: unknown[] = [ctx.companyId];
      let where = "i.company_id=$1";
      const add = (fragment: string, value: unknown) => {
        params.push(value);
        where += ` and ${fragment.replace("?", `$${params.length}`)}`;
      };
      if (query.kind) add("i.kind=?", query.kind);
      if (query.status) add("i.status=?", query.status);
      if (query.productionOrderId) {
        add("i.production_order_id=?", query.productionOrderId);
      }
      if (query.from) {
        add("(i.created_at at time zone ?)::date >= ?",
          timezone);
        // O segundo ? acima já consumiu o fuso; ajusta a data.
        params.push(query.from);
        where = where.replace(/>= \$\d+$/,
          `>= $${params.length}::date`);
      }
      if (query.to) {
        params.push(timezone, query.to);
        where += ` and (i.created_at at time zone `
          + `$${params.length - 1})::date <= $${params.length}::date`;
      }
      const total = Number((await tx.query(
        `select count(*)::int as total
         from public.production_incidents i where ${where}`,
        params)).rows[0]?.total ?? 0);
      const rows = (await tx.query(
        `${INCIDENT_SELECT} where ${where}
         order by i.created_at desc, i.id desc
         limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, query.pageSize,
          (query.page - 1) * query.pageSize])).rows as any[];
      return {
        items: rows.map(shapeProductionIncident),
        total, page: query.page, pageSize: query.pageSize,
        pages: Math.max(1, Math.ceil(total / query.pageSize)),
        timezone, role, now: now.toISOString(),
      };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function createProductionIncident(
  db: Database, ctx: Ctx, orderId: string,
  input: ProductionIncidentCreateInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  const hash = hashPayload({
    orderId, kind: input.kind, qty: input.qty ?? null,
    unitCode: input.unitCode ?? null,
    allocationId: input.allocationId ?? null,
    reason: input.reason, notes: input.notes ?? null,
    createOrder: input.createOrder,
    reworkMode: input.reworkMode ?? null,
    plannedDate: input.plannedDate ?? null,
    assigneeUserId: input.assigneeUserId ?? null,
    blockOrder: input.blockOrder,
    consumeExtraMaterial: input.consumeExtraMaterial,
    extraMaterials: input.extraMaterials ?? null,
  });
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const timezone = await companyTimezoneTx(tx, ctx);
      const existing = (await tx.query(
        `${INCIDENT_SELECT}
         where i.company_id=$1 and i.idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return {
          item: shapeProductionIncident(existing),
          generatedOrder: existing.generated_order_id ? {
            id: existing.generated_order_id,
            label: existing.generated_order_number != null
              ? `PRO-${existing.generated_order_year}-`
                + String(existing.generated_order_number)
                  .padStart(4, "0") : null,
          } : null,
          role, timezone, replayed: true,
        };
      }
      const order = await orderRowTx(tx, ctx, orderId);
      await assertAssigneeTx(tx, ctx, input.assigneeUserId);
      const allocations = await allocationsTx(tx, ctx, orderId);
      let allocation: any = null;
      if (input.allocationId) {
        allocation = allocations.find(
          (a) => a.id === input.allocationId) ?? null;
        if (!allocation) {
          throw new ApiError(404, "nao_encontrado",
            "Alocação não encontrada nesta ordem.");
        }
      } else if (allocations.length === 1) {
        allocation = allocations[0];
      } else if (["perda_produto", "retrabalho"]
        .includes(input.kind)) {
        throw new ApiError(400, "alocacao_obrigatoria",
          "Ordem agrupada: informe a alocação/encomenda da "
          + "perda ou do retrabalho.");
      }
      const demand = allocation
        ? (await tx.query(
          `select * from public.production_demands
           where company_id=$1 and id=$2`,
          [ctx.companyId, allocation.demand_id])).rows[0] as any
        : null;
      const qty = input.qty !== undefined ? dec(input.qty) : null;
      const summary: any = {
        createOrder: input.createOrder,
        blockOrder: input.blockOrder,
        consumeExtraMaterial: input.consumeExtraMaterial,
      };
      let generatedOrder: any = null;
      let stockOperationId: string | null = null;
      let accounted = false;

      // Autorizações da matriz §2.4: perda comum é member+;
      // retrabalho com ordem filha/material extra é owner/admin.
      if (input.kind === "retrabalho"
        && (input.createOrder || input.consumeExtraMaterial)) {
        requireAdmin(role);
      }
      if (input.consumeExtraMaterial) requireAdmin(role);

      if (["perda_produto", "retrabalho"].includes(input.kind)) {
        if (!qty || !allocation || !demand) {
          throw new ApiError(400, "quantidade_obrigatoria",
            "Perda de produto/retrabalho exige quantidade e alocação.");
        }
        const remaining = dec(allocation.qty_allocated)
          .sub(String(allocation.qty_completed_good))
          .sub(String(allocation.qty_lost));
        const demandShortfall = dec(demand.qty_required)
          .sub(String(demand.qty_allocated));
        if (input.createOrder) {
          if (demand.sales_order_id
            && !["confirmado", "em_producao"]
              .includes(allocation.sales_order_status)) {
            throw new ApiError(409, "encomenda_nao_confirmada",
              "Ordem complementar/filha só completa demanda de "
              + "encomenda confirmada/em produção; encomenda "
              + "cancelada exige disposição de WIP.");
          }
          if (!demand.is_current
            || ["concluida", "cancelada", "substituida"]
              .includes(demand.status)) {
            throw new ApiError(409, "demanda_encerrada",
              "Demanda encerrada não gera complementar/filha.");
          }
          if (OPEN_STATUSES.includes(order.status)
            && ["planejada", "em_producao"].includes(allocation.status)) {
            // Contabiliza a perda/retrabalho na mãe e libera a
            // parcela da demanda para a ordem gerada.
            if (qty.cmp(remaining.add(EPS)) > 0) {
              throw new ApiError(409, "quantidade_excede_alocacao",
                `Quantidade passa do restante da alocação `
                + `(${remaining.format(6)} ${order.commercial_unit}).`);
            }
            await accountAllocationLossTx(tx, ctx, {
              order, allocation, qty, reason: input.reason,
              destination: input.kind === "retrabalho"
                ? "retrabalho" : "perda",
              idempotencyKey: input.idempotencyKey, now,
            });
            accounted = true;
          } else if (order.status === "concluida") {
            // Perda já contabilizada na conclusão: a complementar
            // usa a falta ainda não alocada da demanda.
            if (qty.cmp(demandShortfall.add(EPS)) > 0) {
              throw new ApiError(409, "sem_falta_na_demanda",
                `Demanda só tem ${demandShortfall.format(6)} `
                + `${order.commercial_unit} ainda não alocados; `
                + `complementar maior duplicaria a produção.`);
            }
            accounted = true;
            summary.alreadyAccountedInConclusion = true;
          } else {
            throw new ApiError(409, "ordem_encerrada",
              "Ordem cancelada não gera complementar/filha; "
              + "registre a disposição do WIP.");
          }
          const freshDemand = (await tx.query(
            `select * from public.production_demands
             where company_id=$1 and id=$2`,
            [ctx.companyId, demand.id])).rows[0] as any;
          const reworkMode = input.reworkMode
            ?? (freshDemand.mode === "insumos"
              ? "refazer" : "corrigir");
          const childMode = input.kind === "retrabalho"
            && reworkMode === "corrigir"
            ? "manual_sem_ficha"
            : freshDemand.mode === "insumos"
              ? "insumos" : freshDemand.mode;
          const child = await createChildProductionOrderTx(
            tx, ctx, {
              parentOrder: order, demand: freshDemand, qty,
              kind: input.kind === "retrabalho"
                ? "retrabalho" : "encomenda",
              mode: childMode,
              plannedDate: input.plannedDate !== undefined
                ? input.plannedDate
                : dateOnly(freshDemand.planned_date)
                  ?? dateOnly(order.planned_date),
              assigneeUserId: input.assigneeUserId !== undefined
                ? input.assigneeUserId : order.assignee_user_id,
              reason: input.reason,
              idempotencyKey: shortKey("ordem-gerada-ocorrencia",
                input.idempotencyKey),
              now, timezone,
              notes: input.kind === "retrabalho"
                ? `Retrabalho de ${orderLabel(order)}: ${input.reason}`
                : `Complementar de ${orderLabel(order)}: `
                  + input.reason,
            });
          generatedOrder = child.order;
          summary.generatedOrderId = child.order.id;
          summary.generatedOrderLabel = orderLabel(child.order);
          summary.reworkMode = input.kind === "retrabalho"
            ? reworkMode : null;
          summary.materialShortage = child.shortage;
        } else if (OPEN_STATUSES.includes(order.status)
          && qty.cmp(remaining.add(EPS)) > 0
          && order.status !== "concluida") {
          throw new ApiError(409, "quantidade_excede_alocacao",
            `Quantidade passa do restante da alocação `
            + `(${remaining.format(6)} ${order.commercial_unit}); `
            + `sem ordem gerada, a contabilização é na conclusão.`);
        }
      }

      // Consumo extra de material realmente usado (perda de
      // material/retrabalho): estoque livre identificado, vínculo
      // imutável por item; falta bloqueia sem inventar saldo.
      const extraConsumptions: any[] = [];
      if (input.consumeExtraMaterial
        && input.extraMaterials?.length) {
        const items = [];
        for (const extra of input.extraMaterials) {
          const item = (await tx.query(
            `select s.*, i.name as ingredient_name,
               p.name as product_name, v.name as variant_name
             from public.stock_items s
             left join public.ingredients i
               on i.company_id=s.company_id and i.id=s.ingredient_id
             left join public.product_variants_operational v
               on v.company_id=s.company_id
               and v.id=s.product_variant_id
             left join public.products p
               on p.company_id=v.company_id and p.id=v.product_id
             where s.company_id=$1 and s.id=$2
               and s.deleted_at is null`,
            [ctx.companyId, extra.stockItemId])).rows[0] as any;
          if (!item) {
            throw new ApiError(404, "nao_encontrado",
              "Item de material extra não encontrado nesta empresa.");
          }
          if (!item.track_stock || !item.is_active) {
            throw new ApiError(409, "item_sem_controle",
              "Material extra de item sem controle de saldo não "
              + "baixa estoque; registre só a ocorrência.");
          }
          items.push({ extra, item });
        }
        const posted = await deductStockTx(tx, ctx, {
          operationKind: "consumo_producao",
          sourceType: "producao", sourceId: order.id,
          sourceKind: shortKey("consumo-extra-ocorrencia",
            input.idempotencyKey),
          idempotencyKey: shortKey("prod-consumo-extra",
            input.idempotencyKey),
          reasonCode: "producao",
          reasonNotes: input.kind === "retrabalho"
            ? `Material extra de retrabalho: ${input.reason}`
            : `Material extra de perda: ${input.reason}`,
          items: items.map(({ extra }) => ({
            stockItemId: extra.stockItemId,
            qty: String(extra.qty),
          })),
        });
        stockOperationId = posted.operation.id;
        for (const { extra, item } of items) {
          await tx.query(
            `insert into public.production_material_consumptions(
               company_id, production_order_id, allocation_id,
               demand_id, sales_order_id, stock_item_id,
               stock_operation_id, consumption_kind, source, qty,
               base_unit_code, idempotency_key, payload_hash,
               reason, created_by)
             values ($1,$2,$3,$4,$5,$6,$7,$8,'estoque_livre',$9,
               $10,$11,$12,$13,$14)`,
            [ctx.companyId, order.id, allocation?.id ?? null,
              demand?.id ?? null,
              allocation?.sales_order_id ?? null,
              extra.stockItemId, stockOperationId,
              input.kind === "retrabalho"
                ? "retrabalho" : "extra_perda",
              qty6(dec(extra.qty)), item.base_unit_code,
              shortKey("prod-vinculo-extra",
                [input.idempotencyKey, extra.stockItemId]),
              hashPayload([order.id, extra.stockItemId,
                String(extra.qty), input.kind]),
              input.reason, ctx.userId]);
          extraConsumptions.push({
            stockItemId: extra.stockItemId,
            itemName: item.ingredient_name ?? item.product_name
              ?? "Item de estoque",
            qty: extra.qty, baseUnitCode: item.base_unit_code,
          });
        }
        summary.extraMaterials = extraConsumptions;
        await refreshProductionMaterialRequirementsTx(
          tx, ctx, order.id);
      }

      const status = ["falta_material", "equipamento", "atraso",
        "outro"].includes(input.kind) ? "aberta" : "registrada";
      const incident = (await tx.query(
        `insert into public.production_incidents(
           company_id, production_order_id, allocation_id, demand_id,
           sales_order_id, kind, status, qty, unit_code, reason,
           notes, disposition, qty_lost, qty_rework,
           generated_order_id, stock_operation_id, summary,
           idempotency_key, payload_hash, created_by, created_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
           $15,$16,$17::jsonb,$18,$19,$20,$21)
         returning *`,
        [ctx.companyId, order.id, allocation?.id ?? null,
          demand?.id ?? null, allocation?.sales_order_id ?? null,
          input.kind, status, qty ? qty6(qty) : null,
          input.unitCode ?? (qty ? order.commercial_unit : null),
          input.reason, input.notes ?? null,
          input.kind === "perda_produto" ? "perda"
            : input.kind === "retrabalho" ? "retrabalho" : null,
          input.kind === "perda_produto" && qty ? qty6(qty) : "0",
          input.kind === "retrabalho" && qty ? qty6(qty) : "0",
          generatedOrder?.id ?? null, stockOperationId,
          JSON.stringify({ ...summary, accounted }),
          input.idempotencyKey, hash, ctx.userId,
          now.toISOString()])).rows[0] as any;

      if (input.blockOrder && OPEN_STATUSES.includes(order.status)
        && order.status !== "bloqueada") {
        const fresh = await orderRowTx(tx, ctx, order.id);
        await tx.query(
          `update public.production_orders
           set status='bloqueada', block_reason=$3,
               paused_at=coalesce(paused_at,
                 case when status='em_andamento'
                   then $4::timestamptz else paused_at end),
               version=version+1, updated_by=$5
           where company_id=$1 and id=$2 and version=$6`,
          [ctx.companyId, order.id, input.reason,
            now.toISOString(), ctx.userId, fresh.version]);
        await insertProductionOrderEventTx(tx, ctx, order.id,
          "bloqueada", fresh.status, "bloqueada", {
            reason: input.reason,
            summary: { incidentId: incident.id, kind: input.kind,
              blockedFrom: fresh.status },
          });
      }

      const eventType = input.kind === "perda_material"
        || input.kind === "perda_produto"
        ? "perda_registrada"
        : input.kind === "retrabalho" && generatedOrder
          ? "retrabalho_criado" : "ocorrencia_registrada";
      await insertProductionOrderEventTx(tx, ctx, order.id,
        eventType, order.status, order.status, {
          reason: input.reason,
          summary: {
            incidentId: incident.id, kind: input.kind,
            qty: qty ? Number(qty.toString()) : null,
            unitCode: input.unitCode ?? order.commercial_unit,
            allocationId: allocation?.id ?? null,
            generatedOrderId: generatedOrder?.id ?? null,
            extraMaterials: extraConsumptions, accounted,
          },
          demandIds: demand ? [demand.id] : undefined,
        });
      await salesEventTx(tx, ctx,
        allocation?.sales_order_id ?? null,
        input.kind === "retrabalho"
          ? "producao_retrabalho" : "producao_perda", {
          incidentId: incident.id, kind: input.kind,
          productionOrderId: order.id,
          productionOrderLabel: orderLabel(order),
          generatedOrderId: generatedOrder?.id ?? null,
          qty: qty ? Number(qty.toString()) : null,
        }, input.reason);
      await integrateProductionLossesTx(tx, ctx, order.id, now);
      await audit(tx, ctx, "create", "production_incidents",
        incident.id, {
          kind: input.kind, productionOrderId: order.id,
          qty: qty ? Number(qty.toString()) : null,
          generatedOrderId: generatedOrder?.id ?? null,
        });
      await syncProductionNotificationsTx(tx, ctx, now);
      const row = await incidentRowTx(tx, ctx, incident.id);
      return {
        item: shapeProductionIncident(row),
        generatedOrder: generatedOrder ? {
          id: generatedOrder.id, label: orderLabel(generatedOrder),
          kind: generatedOrder.kind, status: generatedOrder.status,
        } : null,
        role, timezone, replayed: false,
      };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function resolveProductionIncident(
  db: Database, ctx: Ctx, incidentId: string,
  input: ProductionIncidentResolveInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const before = await incidentRowTx(tx, ctx, incidentId);
      if (before.status !== "aberta") {
        throw new ApiError(409, "ocorrencia_encerrada",
          "Só ocorrência aberta pode ser resolvida; perda/"
          + "disposição registrada é histórico imutável.");
      }
      if (input.expectedVersion !== undefined
        && input.expectedVersion !== before.version) {
        throw new ApiError(409, "versao_desatualizada",
          "A ocorrência mudou desde a leitura. Recarregue.");
      }
      await tx.query(
        `update public.production_incidents
         set status='resolvida', resolved_at=$3, resolved_by=$4,
             resolution_reason=$5, version=version+1
         where company_id=$1 and id=$2 and version=$6`,
        [ctx.companyId, incidentId, now.toISOString(), ctx.userId,
          input.reason, before.version]);
      await insertProductionOrderEventTx(
        tx, ctx, before.production_order_id,
        "ocorrencia_resolvida", "aberta", "resolvida", {
          reason: input.reason,
          summary: { incidentId, kind: before.kind },
          demandIds: before.demand_id
            ? [before.demand_id] : undefined,
        });
      await audit(tx, ctx, "resolve", "production_incidents",
        incidentId, { kind: before.kind });
      await syncProductionNotificationsTx(tx, ctx, now);
      const row = await incidentRowTx(tx, ctx, incidentId);
      return { item: shapeProductionIncident(row), role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------------------- disposição
export interface DispositionContext {
  dispositionStatus: string;
  dispositionStatusLabel: string;
  totalToDispose: number;
  alreadyDisposed: number;
  remainingToDispose: number;
  qtyGoodAlready: number;
  qtyWip: number;
  qtyLostAlready: number;
  materialConsumedQty: number;
  relevantAllocationIds: string[];
  salesOrderIds: string[];
  pending: boolean;
}

/**
 * Quanto ainda precisa de disposição: alocações canceladas depois
 * do início (boa já produzida + WIP, sem a perda já contabilizada)
 * ou, sem alocação cancelada, o alocado ainda não perdido de ordem
 * com disposição pendente/concluída de encomenda cancelada. O já
 * disposto sai das ocorrências de disposição anteriores.
 */
export async function dispositionContextTx(
  tx: Tx, ctx: Ctx, order: any,
): Promise<DispositionContext> {
  const allocations = await allocationsTx(tx, ctx, order.id);
  const cancelled = allocations.filter(
    (a) => a.status === "cancelada");
  const salesCancelled = allocations.some(
    (a) => a.sales_order_status === "cancelado");
  const relevant = cancelled.length > 0 ? cancelled
    : (order.disposition_status !== "nenhuma"
      || (order.status === "concluida" && salesCancelled))
      ? allocations.filter((a) => a.status !== "substituida")
      : [];
  let total = Dec.zero();
  let good = Dec.zero();
  let wip = Dec.zero();
  let lost = Dec.zero();
  for (const a of relevant) {
    total = total.add(dec(a.qty_allocated)
      .sub(String(a.qty_lost)));
    good = good.add(String(a.qty_completed_good));
    wip = wip.add(dec(a.qty_allocated)
      .sub(String(a.qty_completed_good))
      .sub(String(a.qty_lost)));
    lost = lost.add(String(a.qty_lost));
  }
  if (total.cmp(Dec.zero()) < 0) total = Dec.zero();
  const disposedRow = (await tx.query(
    `select coalesce(sum(qty_to_stock + qty_lost + qty_rework
       + qty_other_demand),0) as qty
     from public.production_incidents
     where company_id=$1 and production_order_id=$2
       and kind='disposicao_wip'`,
    [ctx.companyId, order.id])).rows[0] as any;
  const disposed = dec(disposedRow?.qty ?? 0);
  const remaining = total.sub(disposed);
  const material = await materialConsumedNetTx(tx, ctx, order.id);
  const status = remaining.cmp(EPS) > 0
    ? (disposed.isPositive() ? "parcial" : "pendente")
    : total.isPositive() || disposed.isPositive()
      ? "registrada" : order.disposition_status ?? "nenhuma";
  return {
    dispositionStatus: status,
    dispositionStatusLabel:
      PRODUCTION_DISPOSITION_STATUS_LABEL[status] ?? status,
    totalToDispose: Number(total.toString()),
    alreadyDisposed: Number(disposed.toString()),
    remainingToDispose: Number(
      (remaining.isPositive() ? remaining : Dec.zero()).toString()),
    qtyGoodAlready: Number(good.toString()),
    qtyWip: Number((wip.isPositive() ? wip : Dec.zero()).toString()),
    qtyLostAlready: Number(lost.toString()),
    materialConsumedQty: Number(material.toString()),
    relevantAllocationIds: relevant.map((a) => a.id),
    salesOrderIds: [...new Set(relevant
      .map((a) => a.sales_order_id).filter(Boolean))],
    pending: remaining.cmp(EPS) > 0,
  };
}

/** Marca disposição pendente quando alocação iniciada é cancelada. */
export async function markDispositionPendingTx(
  tx: Tx, ctx: Ctx, orderId: string, reason: string,
  now: Date,
) {
  const order = await orderRowTx(tx, ctx, orderId);
  if (order.disposition_status === "registrada") return order;
  const warnings = [...new Set([
    ...(order.warnings ?? []), "disposicao_pendente",
  ])].sort();
  const row = (await tx.query(
    `update public.production_orders
     set disposition_status='pendente', warnings=$3,
         version=version+1, updated_by=$4
     where company_id=$1 and id=$2 and version=$5 returning *`,
    [ctx.companyId, orderId, warnings, ctx.userId, order.version]))
    .rows[0] as any;
  await insertProductionOrderEventTx(tx, ctx, orderId,
    "disposicao_pendente", order.status, order.status, {
      reason,
      summary: { dispositionStatus: "pendente",
        markedAt: now.toISOString() },
    });
  return row;
}

async function variantStockItemTx(
  tx: Tx, ctx: Ctx, variantId: string | null,
) {
  if (!variantId) return null;
  return (await tx.query(
    `select * from public.stock_items
     where company_id=$1 and product_variant_id=$2
       and deleted_at is null`,
    [ctx.companyId, variantId])).rows[0] as any ?? null;
}

export async function dispositionProductionOrderTx(
  tx: Tx, ctx: Ctx, orderId: string,
  input: ProductionDispositionInput,
  opts: { now: Date; role: string; timezone: string },
) {
  requireAdmin(opts.role);
  const hash = hashPayload({
    orderId, reason: input.reason,
    qtyToStock: input.qtyToStock, qtyLost: input.qtyLost,
    qtyRework: input.qtyRework,
    qtyOtherDemand: input.qtyOtherDemand,
    targetDemandId: input.targetDemandId ?? null,
    plannedDate: input.plannedDate ?? null,
    assigneeUserId: input.assigneeUserId ?? null,
    reworkMode: input.reworkMode ?? null,
    outputLotCode: input.outputLotCode ?? null,
    outputExpiresAt: input.outputExpiresAt ?? null,
  });
  const existing = (await tx.query(
    `${INCIDENT_SELECT}
     where i.company_id=$1 and i.idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) {
    if (existing.payload_hash !== hash) {
      throw new ApiError(409, "chave_idempotencia_reutilizada",
        "Chave de idempotência já usada com outro conteúdo.");
    }
    return {
      incident: shapeProductionIncident(existing),
      replayed: true,
      context: await dispositionContextTx(
        tx, ctx, await orderRowTx(tx, ctx, orderId)),
      generatedOrders: [] as any[],
    };
  }
  const order = await orderRowTx(tx, ctx, orderId);
  if (input.expectedVersion !== undefined
    && input.expectedVersion !== order.version) {
    throw new ApiError(409, "versao_desatualizada",
      "A ordem mudou desde a leitura. Recarregue.");
  }
  await assertAssigneeTx(tx, ctx, input.assigneeUserId);
  const context = await dispositionContextTx(tx, ctx, order);
  const qtyToStock = dec(input.qtyToStock);
  const qtyLost = dec(input.qtyLost);
  const qtyRework = dec(input.qtyRework);
  const qtyOther = dec(input.qtyOtherDemand);
  const totalInput = qtyToStock.add(qtyLost).add(qtyRework)
    .add(qtyOther);
  if (!totalInput.isPositive()) {
    throw new ApiError(400, "disposicao_vazia",
      "Disposição exige quantidade em algum destino.");
  }
  if (context.remainingToDispose <= 0) {
    throw new ApiError(409, "sem_disposicao_pendente",
      "Não há WIP/produto pendente de disposição nesta ordem "
      + "(já disposto ou nada foi produzido/consumido).");
  }
  if (totalInput.cmp(dec(context.remainingToDispose).add(EPS)) > 0) {
    throw new ApiError(409, "disposicao_excede_wip",
      `Disposição de ${totalInput.format(6)} `
      + `${order.commercial_unit} passa do pendente `
      + `(${context.remainingToDispose} ${order.commercial_unit}: `
      + `boa já produzida ${context.qtyGoodAlready} + WIP `
      + `${context.qtyWip}, material consumido `
      + `${context.materialConsumedQty}).`);
  }
  const allocations = await allocationsTx(tx, ctx, orderId);
  const relevant = allocations.filter((a) =>
    context.relevantAllocationIds.includes(a.id));
  const firstAllocation = relevant[0] ?? allocations[0] ?? null;
  const generatedOrders: any[] = [];
  let generatedDemandId: string | null = null;
  let stockOperationId: string | null = null;
  const summary: any = {
    totalToDispose: context.totalToDispose,
    remainingBefore: context.remainingToDispose,
    qtyGoodAlready: context.qtyGoodAlready,
    qtyWip: context.qtyWip,
    materialConsumedQty: context.materialConsumedQty,
    materialReturnedToStock: false,
  };

  const insertDispositionOutput = async (data: {
    destination: string; qtyGood: Dec; qtyLost: Dec;
    status?: string; stockItemId?: string | null;
    operationId?: string | null; lotCode?: string | null;
    expiresAt?: string | null; unitCost?: string | null;
    pendingReason?: string | null;
  }) => {
    if (!data.qtyGood.add(data.qtyLost).isPositive()) return;
    await tx.query(
      `insert into public.production_outputs(
         company_id, production_order_id, allocation_id, demand_id,
         sales_order_id, destination, is_surplus, qty_good,
         qty_lost, commercial_unit, stock_item_id,
         stock_operation_id, lot_code, expires_at, manufactured_at,
         unit_cost, status, pending_reason, idempotency_key,
         payload_hash, reason, created_by, created_at)
       values ($1,$2,$3,$4,$5,$6,false,$7,$8,$9,$10,$11,$12,$13,
         $14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [ctx.companyId, order.id, firstAllocation?.id ?? null,
        firstAllocation?.demand_id ?? null,
        firstAllocation?.sales_order_id ?? null,
        data.destination, qty6(data.qtyGood), qty6(data.qtyLost),
        order.commercial_unit, data.stockItemId ?? null,
        data.operationId ?? null, data.lotCode ?? null,
        data.expiresAt ?? null,
        opts.now.toISOString().slice(0, 10),
        data.unitCost ?? null, data.status ?? "registrada",
        data.pendingReason ?? null,
        shortKey("prod-output-disposicao",
          [input.idempotencyKey, data.destination]),
        hashPayload([order.id, data.destination,
          data.qtyGood.toString(), data.qtyLost.toString()]),
        input.reason, ctx.userId, opts.now.toISOString()]);
  };

  if (qtyToStock.isPositive()) {
    const variantItem = await variantStockItemTx(
      tx, ctx, order.product_variant_id);
    const trackable = !!variantItem?.track_stock
      && !!variantItem?.is_active;
    if (trackable && variantItem.lot_tracking === "obrigatorio"
      && (!input.outputLotCode?.trim() || !input.outputExpiresAt)) {
      throw new ApiError(400, "lote_validade_obrigatorios",
        "Produto aproveitável para estoque exige lote e validade "
        + "neste item.");
    }
    // Custo unitário estimado do material já consumido na ordem,
    // rotulado como disposição; sem consumo, custo zero explícito,
    // nunca custo inventado de ficha não executada.
    const costRow = (await tx.query(
      `select coalesce(sum(abs(l.total_cost)),0) as cost
       from public.production_material_consumptions c
       join public.stock_movement_lines_operational l
         on l.company_id=c.company_id
         and l.operation_id=c.stock_operation_id
       where c.company_id=$1 and c.production_order_id=$2
         and c.consumption_kind <> 'estorno'`,
      [ctx.companyId, order.id])).rows[0] as any;
    const unitCost = dec(order.qty_planned).isPositive()
      ? dec(costRow?.cost ?? 0).div(String(order.qty_planned))
      : Dec.zero();
    summary.unitCostBasis = "material consumido da ordem "
      + "÷ quantidade planejada";
    summary.unitCost = unitCost.format(4);
    let status = "pendente_estoque";
    let pendingReason: string | null = !variantItem
      ? "Variação sem item de estoque cadastrado."
      : "Item da variação sem controle de saldo ativo; ative a "
        + "política do item e poste a entrada nesta saída.";
    const lotCode = variantItem?.lot_tracking === "nenhum"
      ? null : (input.outputLotCode?.trim()
        || `PRO-${order.order_year}-`
          + String(order.order_number).padStart(4, "0"));
    if (trackable) {
      const posted = await postFinishedGoodsEntryTx(tx, ctx, {
        items: [{
          stockItemId: variantItem.id,
          qty: qtyToStock.toString(),
          unitCost: unitCost.format(4),
          lotCode, expiresAt: input.outputExpiresAt ?? null,
          manufacturedAt: opts.now.toISOString().slice(0, 10),
        }],
        sourceType: "producao", sourceId: order.id,
        sourceKind: shortKey("disposicao-estoque",
          input.idempotencyKey),
        idempotencyKey: shortKey("prod-disposicao-saida",
          input.idempotencyKey),
        reasonNotes: `Produto aproveitável da disposição de `
          + `${orderLabel(order)}: ${input.reason}`,
      });
      stockOperationId = posted.operation.id;
      status = "em_estoque";
      pendingReason = null;
    }
    await insertDispositionOutput({
      destination: "estoque", qtyGood: qtyToStock,
      qtyLost: Dec.zero(), status,
      stockItemId: variantItem?.id ?? null,
      operationId: stockOperationId, lotCode,
      expiresAt: input.outputExpiresAt ?? null,
      unitCost: unitCost.format(4), pendingReason,
    });
    summary.toStockStatus = status;
  }
  if (qtyLost.isPositive()) {
    await insertDispositionOutput({
      destination: "perda", qtyGood: Dec.zero(), qtyLost,
    });
  }
  if (qtyRework.isPositive()) {
    const reworkMode = input.reworkMode
      ?? (order.mode === "insumos" ? "refazer" : "corrigir");
    const mode = reworkMode === "corrigir"
      ? "manual_sem_ficha" : order.mode;
    const exactBatches = mode === "insumos"
      && order.planned_recipe_batches
      && dec(order.qty_planned).isPositive()
      ? dec(order.planned_recipe_batches).mul(qtyRework)
        .div(String(order.qty_planned))
      : null;
    const childDemand = (await tx.query(
      `insert into public.production_demands(
         company_id, origin, demand_revision, generation_key,
         source_fingerprint, is_current, item_kind, mode, status,
         product_id, product_variant_id, flavor_id, recipe_id,
         recipe_version_id, name_snapshot, variant_name_snapshot,
         flavor_name_snapshot, size_label_snapshot,
         description_snapshot, customization_snapshot,
         notes_snapshot, commercial_unit, qty_required,
         recipe_batches, estimated_active_minutes,
         estimated_passive_minutes, grouping_key, due_at,
         planned_date, priority_score, warnings, created_by,
         updated_by)
       values ($1,'retrabalho',1,$2,$3,true,'catalogo',$4,$5,$6,
         $7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
         $21,$22,$23,$24,$25,$26,$27,$28,$28)
       returning *`,
      [ctx.companyId,
        shortKey("demanda-retrabalho", input.idempotencyKey),
        hash, mode,
        input.plannedDate ? "planejada" : "pendente",
        order.product_id, order.product_variant_id,
        order.flavor_id,
        mode === "insumos" ? order.recipe_id : null,
        mode === "insumos" ? order.recipe_version_id : null,
        order.name_snapshot, order.variant_name_snapshot,
        order.flavor_name_snapshot, order.size_label_snapshot,
        order.description_snapshot, order.customization_snapshot,
        `Retrabalho da disposição de ${orderLabel(order)}: `
          + input.reason,
        order.commercial_unit, qty6(qtyRework),
        exactBatches ? qty6(exactBatches) : null,
        order.estimated_active_minutes,
        order.estimated_passive_minutes,
        mode === "insumos" ? order.grouping_key : null,
        order.due_at ? iso(order.due_at) : null,
        input.plannedDate ?? dateOnly(order.planned_date),
        order.priority_score,
        input.assigneeUserId ? [] : ["sem_responsavel"],
        ctx.userId])).rows[0] as any;
    generatedDemandId = childDemand.id;
    await insertProductionEventTx(tx, ctx, childDemand.id,
      "retrabalho_criado", null, childDemand.status, {
        reason: input.reason,
        productionOrderId: order.id,
        summary: { disposition: true, qty: Number(qtyRework.toString()),
          parentOrderId: order.id },
      });
    const child = await createChildProductionOrderTx(tx, ctx, {
      parentOrder: order, demand: childDemand, qty: qtyRework,
      kind: "retrabalho", mode,
      plannedDate: input.plannedDate !== undefined
        ? input.plannedDate : dateOnly(order.planned_date),
      assigneeUserId: input.assigneeUserId !== undefined
        ? input.assigneeUserId : order.assignee_user_id,
      reason: input.reason,
      idempotencyKey: shortKey("ordem-disposicao-retrabalho",
        input.idempotencyKey),
      now: opts.now, timezone: opts.timezone,
      notes: `Retrabalho da disposição de ${orderLabel(order)}`,
    });
    generatedOrders.push(child.order);
    await insertDispositionOutput({
      destination: "retrabalho", qtyGood: qtyRework,
      qtyLost: Dec.zero(),
    });
    summary.reworkMode = reworkMode;
    summary.generatedDemandId = generatedDemandId;
  }
  if (qtyOther.isPositive()) {
    if (!input.targetDemandId) {
      throw new ApiError(400, "demanda_destino_obrigatoria",
        "Aproveitar em outra demanda exige a demanda destino.");
    }
    const target = (await tx.query(
      `select d.*, so.status as sales_order_status
       from public.production_demands d
       left join public.sales_orders_operational so
         on so.company_id=d.company_id and so.id=d.sales_order_id
       where d.company_id=$1 and d.id=$2`,
      [ctx.companyId, input.targetDemandId])).rows[0] as any;
    if (!target) {
      throw new ApiError(404, "nao_encontrado",
        "Demanda destino não encontrada nesta empresa.");
    }
    if (!target.is_current
      || ["concluida", "cancelada", "substituida"]
        .includes(target.status)
      || (target.sales_order_id
        && !["confirmado", "em_producao"]
          .includes(target.sales_order_status))) {
      throw new ApiError(409, "demanda_destino_encerrada",
        "Demanda destino precisa estar vigente e aberta.");
    }
    if (target.commercial_unit !== order.commercial_unit) {
      throw new ApiError(409, "unidade_incompativel",
        "Produto aproveitável só entra em demanda da mesma "
        + "unidade comercial.");
    }
    const targetRemaining = dec(target.qty_required)
      .sub(String(target.qty_allocated));
    if (qtyOther.cmp(targetRemaining.add(EPS)) > 0) {
      throw new ApiError(409, "excede_demanda_destino",
        `Demanda destino só tem ${targetRemaining.format(6)} `
        + `${target.commercial_unit} ainda não alocados.`);
    }
    const child = await createChildProductionOrderTx(tx, ctx, {
      parentOrder: order, demand: target, qty: qtyOther,
      kind: "encomenda", mode: "manual_sem_ficha",
      plannedDate: input.plannedDate !== undefined
        ? input.plannedDate : dateOnly(target.planned_date),
      assigneeUserId: input.assigneeUserId !== undefined
        ? input.assigneeUserId : order.assignee_user_id,
      reason: input.reason,
      idempotencyKey: shortKey("ordem-disposicao-outra-demanda",
        input.idempotencyKey),
      now: opts.now, timezone: opts.timezone,
      notes: `Aproveitamento de ${orderLabel(order)}: `
        + input.reason,
    });
    generatedOrders.push(child.order);
    await insertDispositionOutput({
      destination: "outra_demanda", qtyGood: qtyOther,
      qtyLost: Dec.zero(),
    });
  }

  const destinations = [
    qtyToStock.isPositive() ? "estoque" : null,
    qtyLost.isPositive() ? "perda" : null,
    qtyRework.isPositive() ? "retrabalho" : null,
    qtyOther.isPositive() ? "outra_demanda" : null,
  ].filter(Boolean) as string[];
  const disposition = destinations.length > 1
    ? "mista" : destinations[0];
  const remainingAfter = dec(context.remainingToDispose)
    .sub(totalInput);
  const full = remainingAfter.cmp(EPS) <= 0;
  summary.remainingAfter = Number(
    (remainingAfter.isPositive() ? remainingAfter : Dec.zero())
      .toString());
  summary.generatedOrderIds = generatedOrders.map((o) => o.id);

  const incident = (await tx.query(
    `insert into public.production_incidents(
       company_id, production_order_id, allocation_id, demand_id,
       sales_order_id, kind, status, qty, unit_code, reason,
       disposition, qty_to_stock, qty_lost, qty_rework,
       qty_other_demand, material_consumed_qty,
       generated_order_id, generated_demand_id, target_demand_id,
       stock_operation_id, summary, idempotency_key, payload_hash,
       created_by, created_at)
     values ($1,$2,$3,$4,$5,'disposicao_wip','registrada',$6,$7,
       $8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,
       $21,$22,$23)
     returning *`,
    [ctx.companyId, order.id, firstAllocation?.id ?? null,
      firstAllocation?.demand_id ?? null,
      firstAllocation?.sales_order_id ?? null,
      qty6(totalInput), order.commercial_unit, input.reason,
      disposition, qty6(qtyToStock), qty6(qtyLost),
      qty6(qtyRework), qty6(qtyOther),
      context.materialConsumedQty,
      generatedOrders[0]?.id ?? null, generatedDemandId,
      input.targetDemandId ?? null, stockOperationId,
      JSON.stringify(summary), input.idempotencyKey, hash,
      ctx.userId, opts.now.toISOString()])).rows[0] as any;

  const fresh = await orderRowTx(tx, ctx, order.id);
  const activeAllocations = allocations.filter((a) =>
    ["planejada", "em_producao"].includes(a.status));
  const warnings = new Set<string>(fresh.warnings ?? []);
  if (full) warnings.delete("disposicao_pendente");
  else warnings.add("disposicao_pendente");
  let nextStatus = fresh.status as string;
  let cancelReason = fresh.cancel_reason;
  let cancelledAt = fresh.cancelled_at ? iso(fresh.cancelled_at)
    : null;
  let blockReason = fresh.block_reason;
  if (OPEN_STATUSES.includes(fresh.status)) {
    if (!full) {
      nextStatus = "bloqueada";
      blockReason = `Disposição parcial: restam `
        + `${summary.remainingAfter} ${order.commercial_unit} `
        + `para dispor.`;
    } else if (activeAllocations.length > 0) {
      nextStatus = fresh.started_at || fresh.started_unknown
        ? "em_andamento" : "pronta_para_iniciar";
      blockReason = null;
    } else {
      nextStatus = "cancelada";
      cancelReason = cancelReason ?? input.reason;
      cancelledAt = opts.now.toISOString();
      blockReason = null;
    }
  }
  await tx.query(
    `update public.production_orders
     set status=$3, disposition_status=$4, disposition_at=$5,
         disposition_by=$6, warnings=$7, block_reason=$8,
         cancel_reason=$9, cancelled_at=$10,
         paused_at=case when $3='cancelada' then null
           else paused_at end,
         version=version+1, updated_by=$6
     where company_id=$1 and id=$2 and version=$11`,
    [ctx.companyId, order.id, nextStatus,
      full ? "registrada" : "parcial", opts.now.toISOString(),
      ctx.userId, [...warnings].sort(), blockReason,
      cancelReason, cancelledAt, fresh.version]);
  await insertProductionOrderEventTx(tx, ctx, order.id,
    "disposicao_registrada", fresh.status, nextStatus, {
      reason: input.reason,
      summary: {
        incidentId: incident.id, disposition,
        qtyToStock: Number(qtyToStock.toString()),
        qtyLost: Number(qtyLost.toString()),
        qtyRework: Number(qtyRework.toString()),
        qtyOtherDemand: Number(qtyOther.toString()),
        remainingAfter: summary.remainingAfter,
        materialConsumedQty: context.materialConsumedQty,
        generatedOrderIds: summary.generatedOrderIds,
      },
    });
  for (const salesOrderId of context.salesOrderIds) {
    await salesEventTx(tx, ctx, salesOrderId,
      "producao_disposicao", {
        incidentId: incident.id, disposition,
        productionOrderId: order.id,
        productionOrderLabel: orderLabel(order),
        remainingAfter: summary.remainingAfter,
      }, input.reason);
  }
  await integrateProductionLossesTx(tx, ctx, order.id, opts.now);
  await audit(tx, ctx, "disposition", "production_orders",
    order.id, {
      incidentId: incident.id, disposition,
      remainingAfter: summary.remainingAfter,
    });
  const row = await incidentRowTx(tx, ctx, incident.id);
  return {
    incident: shapeProductionIncident(row),
    replayed: false,
    context: await dispositionContextTx(
      tx, ctx, await orderRowTx(tx, ctx, order.id)),
    generatedOrders: generatedOrders.map((o) => ({
      id: o.id, label: orderLabel(o), kind: o.kind,
      status: o.status,
    })),
  };
}

export async function dispositionProductionOrder(
  db: Database, ctx: Ctx, orderId: string,
  input: ProductionDispositionInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const timezone = await companyTimezoneTx(tx, ctx);
      const result = await dispositionProductionOrderTx(
        tx, ctx, orderId, input, { now, role, timezone });
      await syncProductionNotificationsTx(tx, ctx, now);
      return { ...result, role, timezone };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ----------------------------------------------------- notificações
/**
 * Reconcilia as notificações internas de produção: uma viva por
 * condição/ordem (capacidade: por data), resolvida quando a
 * condição some e reaberta se voltar. Quem chama é escrita
 * explícita (sincronização, ocorrência, disposição, leitura de
 * notificações por quem pode escrever) — viewer nunca dispara.
 */
export async function syncProductionNotificationsTx(
  tx: Tx, ctx: Ctx, now: Date,
): Promise<{ active: number; byType: Record<string, number> }> {
  const timezone = await companyTimezoneTx(tx, ctx);
  const settings = await productionSettingsTx(tx, ctx);
  const todayKey = dateKeyInTimezone(now, timezone);
  const orders = (await tx.query(
    `select o.*,
       (select count(*)::int
          from public.production_material_requirements r
          where r.company_id=o.company_id
            and r.production_order_id=o.id
            and r.qty_pending > 0) as pending_material_items,
       (select a.sales_order_id
          from public.production_order_allocations a
          where a.company_id=o.company_id
            and a.production_order_id=o.id
            and a.sales_order_id is not null
          order by a.created_at limit 1) as first_sales_order_id,
       (select a.demand_id
          from public.production_order_allocations a
          where a.company_id=o.company_id
            and a.production_order_id=o.id
          order by a.created_at limit 1) as first_demand_id
     from public.production_orders o
     where o.company_id=$1
       and (o.status in ('planejada','aguardando_material',
              'pronta_para_iniciar','em_andamento','pausada',
              'bloqueada')
         or o.disposition_status in ('pendente','parcial'))
     order by o.planned_date nulls last, o.created_at`,
    [ctx.companyId])).rows as any[];
  const desired: Array<{
    type: string; dedupKey: string; title: string; body: string;
    salesOrderId?: string | null;
    productionOrderId?: string | null;
    productionDemandId?: string | null;
    dueAt?: string | null;
  }> = [];
  const fmtDay = (key: string | null) => key
    ? key.split("-").reverse().join("/") : "sem data";
  for (const order of orders) {
    const label = orderLabel(order);
    const base = {
      salesOrderId: order.first_sales_order_id ?? null,
      productionOrderId: order.id,
      productionDemandId: order.first_demand_id ?? null,
      dueAt: order.due_at ? iso(order.due_at) : null,
    };
    const open = OPEN_STATUSES.includes(order.status);
    if (open && isProductionOrderOverdue({
      status: order.status,
      plannedDate: dateOnly(order.planned_date),
      dueAt: order.due_at, now, timezone,
    })) {
      desired.push({
        ...base, type: "producao_atrasada",
        dedupKey: `producao_atrasada:${order.id}`,
        title: `Produção atrasada · ${label}`,
        body: `${order.name_snapshot}: planejada para `
          + `${fmtDay(dateOnly(order.planned_date))} e ainda `
          + `não concluída.`,
      });
    }
    if (order.status === "bloqueada") {
      desired.push({
        ...base, type: "producao_bloqueada",
        dedupKey: `producao_bloqueada:${order.id}`,
        title: `Produção bloqueada · ${label}`,
        body: `${order.name_snapshot}: `
          + `${order.block_reason ?? "bloqueio registrado."}`,
      });
    }
    if (open && !order.assignee_user_id) {
      desired.push({
        ...base, type: "producao_sem_responsavel",
        dedupKey: `producao_sem_responsavel:${order.id}`,
        title: `Produção sem responsável · ${label}`,
        body: `${order.name_snapshot} (${fmtDay(
          dateOnly(order.planned_date))}) está sem responsável.`,
      });
    }
    const shortage = order.status === "aguardando_material"
      || (order.warnings ?? []).includes("falta_material")
      || (order.warnings ?? []).includes("falta_estoque")
      || Number(order.pending_material_items ?? 0) > 0;
    if (open && shortage) {
      desired.push({
        ...base, type: "producao_falta_material",
        dedupKey: `producao_falta_material:${order.id}`,
        title: `Falta de material · ${label}`,
        body: `${order.name_snapshot}: material pendente de `
          + `reserva/compra para concluir a ordem.`,
      });
    }
    if (["pendente", "parcial"]
      .includes(order.disposition_status)) {
      desired.push({
        ...base, type: "producao_disposicao_pendente",
        dedupKey: `producao_disposicao_pendente:${order.id}`,
        title: `Disposição pendente · ${label}`,
        body: `${order.name_snapshot}: há WIP/produto aguardando `
          + `disposição explícita de owner/admin.`,
      });
    }
    if (open && dateOnly(order.planned_date) === todayKey
      && NOT_STARTED.includes(order.status)) {
      desired.push({
        ...base, type: "producao_hoje",
        dedupKey: `producao_hoje:${order.id}:${todayKey}`,
        title: `Produção de hoje · ${label}`,
        body: `${order.name_snapshot} está planejada para hoje `
          + `e ainda não começou.`,
      });
    }
  }

  // Capacidade excedida por data (hoje + próximos 14 dias com
  // ordem aberta ou demanda não alocada), só com capacidade
  // configurada — sem capacidade, nenhum percentual inventado.
  const exceptions = await capacityDaysMapTx(tx, ctx);
  const horizonEnd = addDaysToDateKey(todayKey, 14);
  const loadByDate = new Map<string, {
    load: number; unknown: number;
  }>();
  for (const order of orders) {
    const key = dateOnly(order.planned_date);
    if (!key || key < todayKey || key > horizonEnd
      || !OPEN_STATUSES.includes(order.status)) continue;
    const entry = loadByDate.get(key) ?? { load: 0, unknown: 0 };
    entry.load += order.estimated_active_minutes ?? 0;
    if (order.estimated_active_minutes === null) entry.unknown++;
    loadByDate.set(key, entry);
  }
  const unallocated = (await tx.query(
    `select planned_date, estimated_active_minutes,
       qty_required, qty_allocated, qty_completed_good
     from public.production_demands
     where company_id=$1 and is_current
       and status in ('pendente','planejada','bloqueada')
       and planned_date between $2::date and $3::date`,
    [ctx.companyId, todayKey, horizonEnd])).rows as any[];
  for (const demand of unallocated) {
    const remaining = dec(demand.qty_required)
      .sub(String(demand.qty_allocated));
    if (!remaining.isPositive()) continue;
    const key = dateOnly(demand.planned_date)!;
    const entry = loadByDate.get(key) ?? { load: 0, unknown: 0 };
    if (demand.estimated_active_minutes === null) entry.unknown++;
    else {
      entry.load += Math.ceil(
        Number(demand.estimated_active_minutes)
        * Number(remaining.toString())
        / Number(demand.qty_required));
    }
    loadByDate.set(key, entry);
  }
  for (const [key, entry] of loadByDate) {
    const exception = exceptions.get(key);
    const working = exception ? exception.isOpen
      : settings.workingDays.includes(
        ((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7) + 1);
    const capacity = exception
      ? (exception.isOpen
        ? (exception.capacityMinutes
          ?? settings.dailyCapacityMinutes) : 0)
      : working ? settings.dailyCapacityMinutes : 0;
    const load = capacityLoad({
      loadMinutes: entry.load, unknownLoadCount: entry.unknown,
      capacityMinutes: capacity,
    });
    if (load.overCapacity) {
      desired.push({
        type: "producao_capacidade_excedida",
        dedupKey: `producao_capacidade_excedida:${key}`,
        title: `Capacidade excedida · ${fmtDay(key)}`,
        body: `Carga estimada de ${entry.load} min acima da `
          + `capacidade de ${capacity} min em ${fmtDay(key)}`
          + (entry.unknown > 0
            ? ` (${entry.unknown} item(ns) sem tempo conhecido).`
            : "."),
        dueAt: null,
      });
    }
  }

  for (const n of desired) await upsertNotificationTx(tx, ctx, n);
  await tx.query(
    `update public.internal_notifications
     set resolved_at=now()
     where company_id=$1 and resolved_at is null
       and type = any($2)
       and not (dedup_key = any($3))`,
    [ctx.companyId, [...PRODUCTION_NOTIFICATION_TYPES],
      desired.map((n) => n.dedupKey)]);
  const byType: Record<string, number> = {};
  for (const n of desired) byType[n.type] = (byType[n.type] ?? 0) + 1;
  return { active: desired.length, byType };
}

export async function syncProductionNotifications(
  db: Database, ctx: Ctx, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const result = await syncProductionNotificationsTx(
        tx, ctx, now);
      return { ...result, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// --------------------------------------------------------- relatórios
/**
 * Relatório operacional da produção (plano §4 etapa 4): hoje,
 * atrasadas, bloqueadas, concluídas e perdas no período, carga ×
 * capacidade por dia e por responsável. Sem valores financeiros e
 * sem indicadores gerenciais históricos (Fases 7–8).
 */
export async function getProductionReports(
  db: Database, ctx: Ctx, query: ProductionReportsQuery,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const timezone = await companyTimezoneTx(tx, ctx);
      const settings = await productionSettingsTx(tx, ctx);
      const todayKey = dateKeyInTimezone(now, timezone);
      const to = query.to ?? todayKey;
      const from = query.from ?? addDaysToDateKey(to, -6);
      if (diffDateKeys(from, to) < 0
        || diffDateKeys(from, to) > 61) {
        throw new ApiError(400, "periodo_invalido",
          "Período do relatório deve ser de até 62 dias.");
      }
      const orders = (await tx.query(
        `select o.*, p.display_name as assignee_name
         from public.production_orders o
         left join public.profiles p on p.id=o.assignee_user_id
         where o.company_id=$1
         order by o.planned_date nulls last,
           (o.priority_score + o.manual_priority_adjustment) desc,
           o.created_at`,
        [ctx.companyId])).rows as any[];
      const shape = (o: any) => ({
        id: o.id, label: orderLabel(o), kind: o.kind,
        mode: o.mode, status: o.status, name: o.name_snapshot,
        plannedDate: dateOnly(o.planned_date),
        dueAt: iso(o.due_at),
        assigneeUserId: o.assignee_user_id ?? null,
        assigneeName: o.assignee_name ?? null,
        qtyPlanned: Number(o.qty_planned),
        qtyCompletedGood: Number(o.qty_completed_good),
        qtyLost: Number(o.qty_lost),
        commercialUnit: o.commercial_unit,
        estimatedActiveMinutes: num(o.estimated_active_minutes),
        isOverdue: isProductionOrderOverdue({
          status: o.status,
          plannedDate: dateOnly(o.planned_date),
          dueAt: o.due_at, now, timezone,
        }),
        blockReason: o.block_reason ?? null,
        dispositionStatus: o.disposition_status,
        completedAt: iso(o.completed_at),
        parentOrderId: o.parent_order_id ?? null,
      });
      const open = orders.filter(
        (o) => OPEN_STATUSES.includes(o.status));
      const inPeriod = (key: string | null) =>
        key !== null && key >= from && key <= to;
      const completed = orders.filter((o) =>
        o.status === "concluida" && o.completed_at
        && inPeriod(dateKeyInTimezone(
          new Date(o.completed_at), timezone)));
      const cancelled = orders.filter((o) =>
        o.status === "cancelada" && o.cancelled_at
        && inPeriod(dateKeyInTimezone(
          new Date(o.cancelled_at), timezone)));
      const today = open.filter(
        (o) => dateOnly(o.planned_date) === todayKey);
      const overdue = open.filter((o) => shape(o).isOverdue);
      const blocked = open.filter((o) => o.status === "bloqueada");

      const outputs = (await tx.query(
        `select destination,
           coalesce(sum(qty_good),0) as qty_good,
           coalesce(sum(qty_lost),0) as qty_lost,
           count(*)::int as total
         from public.production_outputs_operational
         where company_id=$1 and status <> 'estornada'
           and (created_at at time zone $2)::date
             between $3::date and $4::date
         group by destination`,
        [ctx.companyId, timezone, from, to])).rows as any[];
      const outputByDestination = Object.fromEntries(
        outputs.map((r) => [r.destination, {
          qtyGood: Number(r.qty_good), qtyLost: Number(r.qty_lost),
          total: Number(r.total),
        }]));
      const qtyGood = outputs.reduce(
        (s, r) => s + Number(r.qty_good), 0);
      const qtyLost = outputs.reduce(
        (s, r) => s + Number(r.qty_lost), 0);

      const incidents = (await tx.query(
        `${INCIDENT_SELECT}
         where i.company_id=$1
           and (i.created_at at time zone $2)::date
             between $3::date and $4::date
         order by i.created_at desc limit 100`,
        [ctx.companyId, timezone, from, to])).rows as any[];
      const incidentsByKind: Record<string, {
        total: number; qty: number; open: number;
      }> = {};
      for (const incident of incidents) {
        const entry = incidentsByKind[incident.kind]
          ?? { total: 0, qty: 0, open: 0 };
        entry.total++;
        entry.qty += Number(incident.qty ?? 0);
        if (incident.status === "aberta") entry.open++;
        incidentsByKind[incident.kind] = entry;
      }

      const exceptions = await capacityDaysMapTx(tx, ctx);
      const days = [];
      for (let key = from; diffDateKeys(key, to) >= 0;
        key = addDaysToDateKey(key, 1)) {
        const dayOrders = open.filter(
          (o) => dateOnly(o.planned_date) === key);
        const loadMinutes = dayOrders.reduce(
          (s, o) => s + (o.estimated_active_minutes ?? 0), 0);
        const exception = exceptions.get(key);
        const working = exception ? exception.isOpen
          : settings.workingDays.includes(
            ((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7)
            + 1);
        const capacityMinutes = exception
          ? (exception.isOpen
            ? (exception.capacityMinutes
              ?? settings.dailyCapacityMinutes) : 0)
          : working ? settings.dailyCapacityMinutes : 0;
        days.push({
          date: key, isToday: key === todayKey,
          plannedOrders: orders.filter(
            (o) => dateOnly(o.planned_date) === key).length,
          openOrders: dayOrders.length,
          completedOrders: completed.filter((o) =>
            dateKeyInTimezone(new Date(o.completed_at), timezone)
            === key).length,
          qtyLost: Number(orders
            .filter((o) => dateOnly(o.planned_date) === key)
            .reduce((s, o) => s + Number(o.qty_lost), 0)
            .toFixed(6)),
          ...capacityLoad({
            loadMinutes,
            unknownLoadCount: dayOrders.filter(
              (o) => o.estimated_active_minutes === null).length,
            capacityMinutes,
          }),
        });
      }

      const byAssigneeMap = new Map<string, any>();
      for (const order of orders) {
        const key = order.assignee_user_id ?? "sem_responsavel";
        const entry = byAssigneeMap.get(key) ?? {
          assigneeUserId: order.assignee_user_id ?? null,
          assigneeName: order.assignee_name ?? "Sem responsável",
          openOrders: 0, overdueOrders: 0, completedOrders: 0,
          loadMinutesToday: 0, qtyLost: 0,
        };
        if (OPEN_STATUSES.includes(order.status)) {
          entry.openOrders++;
          if (shape(order).isOverdue) entry.overdueOrders++;
          if (dateOnly(order.planned_date) === todayKey) {
            entry.loadMinutesToday
              += order.estimated_active_minutes ?? 0;
          }
        }
        if (completed.includes(order)) entry.completedOrders++;
        if (inPeriod(dateOnly(order.planned_date))) {
          entry.qtyLost += Number(order.qty_lost);
        }
        byAssigneeMap.set(key, entry);
      }

      const notificationRows = (await tx.query(
        `select type, count(*)::int as total
         from public.internal_notifications
         where company_id=$1 and resolved_at is null
           and type = any($2)
         group by type`,
        [ctx.companyId, [...PRODUCTION_NOTIFICATION_TYPES]]))
        .rows as any[];
      const dispositionPending = orders.filter((o) =>
        ["pendente", "parcial"].includes(o.disposition_status));

      return {
        period: { from, to, today: todayKey },
        timezone, role,
        summary: {
          todayOrders: today.length,
          overdueOrders: overdue.length,
          blockedOrders: blocked.length,
          awaitingMaterialOrders: open.filter(
            (o) => o.status === "aguardando_material").length,
          unassignedOrders: open.filter(
            (o) => !o.assignee_user_id).length,
          completedOrders: completed.length,
          cancelledOrders: cancelled.length,
          reworkOrders: orders.filter((o) =>
            o.kind === "retrabalho"
            && inPeriod(dateKeyInTimezone(
              new Date(o.created_at), timezone))).length,
          dispositionPendingOrders: dispositionPending.length,
          qtyGood: Number(qtyGood.toFixed(6)),
          qtyLost: Number(qtyLost.toFixed(6)),
          lossPct: productionLossPct({ qtyGood, qtyLost }),
          incidents: incidents.length,
          openIncidents: incidents.filter(
            (i) => i.status === "aberta").length,
        },
        today: today.map(shape),
        overdue: overdue.map(shape),
        blocked: blocked.map(shape),
        completed: completed.map(shape),
        losses: incidents
          .filter((i) => ["perda_material", "perda_produto",
            "retrabalho", "disposicao_wip"].includes(i.kind))
          .map(shapeProductionIncident),
        incidentsByKind,
        outputByDestination,
        days,
        byAssignee: [...byAssigneeMap.values()]
          .sort((a, b) => b.openOrders - a.openOrders),
        notificationsByType: Object.fromEntries(
          notificationRows.map((r) => [r.type, {
            label: PRODUCTION_NOTIFICATION_LABEL[r.type]
              ?? r.type,
            total: Number(r.total),
          }])),
      };
    });
  } catch (e) { mapProductionDbError(e); }
}
