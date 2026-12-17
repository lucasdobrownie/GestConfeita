/**
 * Repositório de produção (Fase 6, etapas 1–4; plano §2.2, §2.4,
 * §3.1–§3.7, §4 etapas 1–3, §4.3).
 *
 * - Configurações, calendário/capacidade e modelos de checklist:
 *   leitura de qualquer membro, escrita owner/admin.
 * - Demandas nascem da confirmação da encomenda, na mesma transação
 *   da reserva (integração em sales.ts/sales-payments.ts), uma única
 *   vez por item/revisão. A sincronização é reconciliadora e
 *   idempotente: retry de confirmação/pagamento/edição e backfill
 *   repetido não duplicam; conteúdo alterado substitui a revisão,
 *   data alterada reagenda, item removido/cancelamento cancela —
 *   sempre com evento imutável e histórico preservado.
 * - A reserva continua da encomenda, sem segunda reserva; demanda
 *   manual não inventa ingredientes.
 * - Etapa 2 (ordens/alocações/etapas/agenda) vive em
 *   production-orders.ts e a etapa 3 (materiais/compras/baixa/
 *   saída) em production-materials.ts; aqui ficam a reconciliação
 *   das alocações quando a demanda muda/cancela e o gate do
 *   `pronto` (que baixa só o restante ainda reservado).
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  DEFAULT_PRODUCTION_SETTINGS, PRODUCTION_WARNING_LABEL,
  classifyDemandMode, demandDueAt, demandGroupingKey,
  demandPriorityScore, demandRecipeMath, demandStatusForOrderStatus,
  demandWarnings, isDemandOverdue, isWorkingDateKey,
  plannedDateForDemand, productionBatchPlan, readyGateBlockers,
  validateProductionSettings,
  type CapacityDayLike, type ProductionDemandMode,
  type ProductionSettings,
} from "@/lib/domain/production";
import {
  addDaysToDateKey, dateKeyInTimezone, diffDateKeys,
  documentNumberLabel,
} from "@/lib/domain/sales";
import {
  ApiError, type ProductionCapacityDayInput,
  type ProductionCapacityQuery,
  type ProductionChecklistTemplateInput,
  type ProductionDemandPatchInput, type ProductionDemandsQuery,
  type ProductionMemberCapacityInput,
  type ProductionSettingsInput,
} from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import { readSource }
  from "@/lib/repositories/permissions";

export interface ProductionOpts { now?: Date }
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

export function mapProductionDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/versao_desatualizada/.test(msg)) {
    throw new ApiError(409, "versao_desatualizada",
      "O registro mudou desde a leitura. Recarregue e tente de novo.");
  }
  if (/demanda_encerrada|demanda_identidade_imutavel/.test(msg)) {
    throw new ApiError(409, "demanda_encerrada",
      "Demanda encerrada/substituída não é reescrita; o histórico "
      + "fica preservado.");
  }
  if (/transicao_invalida/.test(msg)) {
    throw new ApiError(409, "transicao_invalida",
      "Transição de status da demanda não permitida.");
  }
  if (/production_checklist_templates_name_uq/.test(msg)) {
    throw new ApiError(409, "registro_duplicado",
      "Já existe modelo de checklist com este nome nesta empresa.");
  }
  if (/ordem_encerrada|ordem_identidade_imutavel/.test(msg)) {
    throw new ApiError(409, "ordem_encerrada",
      "Ordem concluída/cancelada não é reescrita; o histórico "
      + "fica preservado.");
  }
  if (/alocacao_excede_demanda|demanda_nao_alocavel/.test(msg)) {
    throw new ApiError(409, "alocacao_excede_demanda",
      "Alocação passa da quantidade ainda não alocada da demanda.");
  }
  if (/alocacao_encerrada|alocacao_identidade_imutavel/.test(msg)) {
    throw new ApiError(409, "alocacao_encerrada",
      "Alocação encerrada não é reescrita.");
  }
  if (/etapa_encerrada|etapa_identidade_imutavel/.test(msg)) {
    throw new ApiError(409, "etapa_encerrada",
      "Etapa concluída/ignorada não é reescrita.");
  }
  if (/production_orders_company_id_idempotency_key_key/.test(msg)) {
    throw new ApiError(409, "chave_idempotencia_reutilizada",
      "Chave de idempotência já usada em outra criação de ordem.");
  }
  if (/production_capacity_days_company_id_capacity_date_key/.test(msg)) {
    throw new ApiError(409, "registro_duplicado",
      "Já existe exceção de calendário nesta data.");
  }
  mapDbError(e);
}

// -------------------------------------------------------- configurações
function shapeSettings(row: any): ProductionSettings & {
  updatedAt: string | null; updatedBy: string | null;
} {
  return {
    workingDays: (row.working_days ?? []).map(Number),
    dailyCapacityMinutes: num(row.daily_capacity_minutes),
    defaultStartTime: timeOnly(row.default_start_time),
    defaultEndTime: timeOnly(row.default_end_time),
    leadTimeHours: Number(row.lead_time_hours),
    generationHorizonDays: Number(row.generation_horizon_days),
    groupingWindowDays: Number(row.grouping_window_days),
    groupingMode: row.grouping_mode,
    batchIncrement: row.batch_increment,
    surplusDestination: row.surplus_destination,
    deliveryBufferMinutes: Number(row.delivery_buffer_minutes),
    requireChecklist: row.require_checklist,
    shortageCompletionAdminOnly:
      row.shortage_completion_admin_only,
    updatedAt: iso(row.updated_at),
    updatedBy: row.updated_by ?? null,
  };
}

export async function productionSettingsTx(
  tx: Tx, ctx: Ctx,
): Promise<ProductionSettings> {
  const row = (await tx.query(
    `select * from public.company_production_settings
     where company_id=$1`, [ctx.companyId])).rows[0] as any;
  if (!row) return { ...DEFAULT_PRODUCTION_SETTINGS };
  const { updatedAt: _u, updatedBy: _b, ...settings } =
    shapeSettings(row);
  return settings;
}

/** Fuso único da empresa: o das configurações de venda (plano §2.2). */
export async function companyTimezoneTx(
  tx: Tx, ctx: Ctx,
): Promise<string> {
  const row = (await tx.query(
    `select timezone from ${readSource(ctx, "company_sales_settings")}
     where company_id=$1`, [ctx.companyId])).rows[0] as any;
  return row?.timezone ?? "America/Sao_Paulo";
}

export async function getProductionSettings(
  db: Database, ctx: Ctx,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const row = (await tx.query(
      `select * from public.company_production_settings
       where company_id=$1`, [ctx.companyId])).rows[0] as any;
    const timezone = await companyTimezoneTx(tx, ctx);
    if (!row) {
      // Leitura não escreve: sem linha, valem os padrões editáveis
      // e a capacidade continua não configurada.
      return {
        settings: { ...DEFAULT_PRODUCTION_SETTINGS,
          updatedAt: null, updatedBy: null },
        isDefault: true, capacityConfigured: false, timezone, role,
      };
    }
    const settings = shapeSettings(row);
    return {
      settings, isDefault: false,
      capacityConfigured: settings.dailyCapacityMinutes !== null,
      timezone, role,
    };
  });
}

export async function saveProductionSettings(
  db: Database, ctx: Ctx, input: ProductionSettingsInput,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const settings: ProductionSettings = {
        workingDays: [...input.workingDays].sort((a, b) => a - b),
        dailyCapacityMinutes: input.dailyCapacityMinutes ?? null,
        defaultStartTime: input.defaultStartTime ?? null,
        defaultEndTime: input.defaultEndTime ?? null,
        leadTimeHours: input.leadTimeHours,
        generationHorizonDays: input.generationHorizonDays,
        groupingWindowDays: input.groupingWindowDays,
        groupingMode: input.groupingMode,
        batchIncrement: input.batchIncrement,
        surplusDestination: input.surplusDestination,
        deliveryBufferMinutes: input.deliveryBufferMinutes,
        requireChecklist: input.requireChecklist,
        shortageCompletionAdminOnly:
          input.shortageCompletionAdminOnly,
      };
      const error = validateProductionSettings(settings);
      if (error) {
        throw new ApiError(400, "configuracao_invalida", error);
      }
      const row = (await tx.query(
        `insert into public.company_production_settings(
           company_id, working_days, daily_capacity_minutes,
           default_start_time, default_end_time, lead_time_hours,
           generation_horizon_days, grouping_window_days,
           grouping_mode, batch_increment, surplus_destination,
           delivery_buffer_minutes, require_checklist,
           shortage_completion_admin_only, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         on conflict (company_id) do update set
           working_days=excluded.working_days,
           daily_capacity_minutes=excluded.daily_capacity_minutes,
           default_start_time=excluded.default_start_time,
           default_end_time=excluded.default_end_time,
           lead_time_hours=excluded.lead_time_hours,
           generation_horizon_days=excluded.generation_horizon_days,
           grouping_window_days=excluded.grouping_window_days,
           grouping_mode=excluded.grouping_mode,
           batch_increment=excluded.batch_increment,
           surplus_destination=excluded.surplus_destination,
           delivery_buffer_minutes=excluded.delivery_buffer_minutes,
           require_checklist=excluded.require_checklist,
           shortage_completion_admin_only=
             excluded.shortage_completion_admin_only,
           updated_by=excluded.updated_by
         returning *`,
        [ctx.companyId, settings.workingDays,
          settings.dailyCapacityMinutes, settings.defaultStartTime,
          settings.defaultEndTime, settings.leadTimeHours,
          settings.generationHorizonDays,
          settings.groupingWindowDays, settings.groupingMode,
          settings.batchIncrement, settings.surplusDestination,
          settings.deliveryBufferMinutes, settings.requireChecklist,
          settings.shortageCompletionAdminOnly, ctx.userId],
      )).rows[0] as any;
      await audit(tx, ctx, "update", "company_production_settings",
        ctx.companyId, { ...settings });
      // Antecedência/folga/dias mudam prazo e data planejada das
      // demandas vigentes (sem gerar demanda nova de backfill aqui).
      const sync = await syncProductionDemandsTx(tx, ctx, {
        now, source: "configuracao",
        onlyOrdersWithCurrentDemands: true,
      });
      return {
        settings: shapeSettings(row), isDefault: false,
        capacityConfigured: settings.dailyCapacityMinutes !== null,
        timezone: await companyTimezoneTx(tx, ctx), role, sync,
      };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------------- calendário/capacidade
function shapeCapacityDay(r: any) {
  return {
    id: r.id, capacityDate: dateOnly(r.capacity_date),
    isOpen: r.is_open, capacityMinutes: num(r.capacity_minutes),
    startTime: timeOnly(r.start_time), endTime: timeOnly(r.end_time),
    reason: r.reason ?? null, updatedAt: iso(r.updated_at),
    updatedBy: r.updated_by ?? null,
  };
}

export async function capacityDaysMapTx(
  tx: Tx, ctx: Ctx,
): Promise<Map<string, CapacityDayLike>> {
  // Loja não lê a base (046): capacidade por função escopada.
  const rows = (await tx.query(
    ctx.actorKind === "loja"
      ? `select capacity_date, is_open, capacity_minutes
           from app.storefront_capacity_days($1)`
      : `select capacity_date, is_open, capacity_minutes
           from public.production_capacity_days where company_id=$1`,
    [ctx.companyId])).rows as any[];
  return new Map(rows.map((r) => [dateOnly(r.capacity_date)!, {
    dateKey: dateOnly(r.capacity_date)!,
    isOpen: r.is_open,
    capacityMinutes: num(r.capacity_minutes),
  }]));
}

export async function listProductionCapacityDays(
  db: Database, ctx: Ctx,
  query: { from?: string; to?: string } = {},
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId];
    let where = "company_id=$1";
    if (query.from) {
      params.push(query.from);
      where += ` and capacity_date >= $${params.length}`;
    }
    if (query.to) {
      params.push(query.to);
      where += ` and capacity_date <= $${params.length}`;
    }
    const rows = (await tx.query(
      `select * from public.production_capacity_days
       where ${where} order by capacity_date`, params)).rows as any[];
    return { items: rows.map(shapeCapacityDay), role };
  });
}

export async function saveProductionCapacityDay(
  db: Database, ctx: Ctx, input: ProductionCapacityDayInput,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const row = (await tx.query(
        `insert into public.production_capacity_days(
           company_id, capacity_date, is_open, capacity_minutes,
           start_time, end_time, reason, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (company_id, capacity_date) do update set
           is_open=excluded.is_open,
           capacity_minutes=excluded.capacity_minutes,
           start_time=excluded.start_time,
           end_time=excluded.end_time,
           reason=excluded.reason,
           updated_by=excluded.updated_by
         returning *`,
        [ctx.companyId, input.capacityDate, input.isOpen,
          input.isOpen ? (input.capacityMinutes ?? null) : null,
          input.startTime ?? null, input.endTime ?? null,
          input.reason?.trim() || null, ctx.userId],
      )).rows[0] as any;
      await audit(tx, ctx, "upsert", "production_capacity_days",
        row.id, shapeCapacityDay(row));
      const sync = await syncProductionDemandsTx(tx, ctx, {
        now, source: "calendario",
        onlyOrdersWithCurrentDemands: true,
      });
      return { item: shapeCapacityDay(row), role, sync };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function deleteProductionCapacityDay(
  db: Database, ctx: Ctx, id: string, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const row = (await tx.query(
        `delete from public.production_capacity_days
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, id])).rows[0] as any;
      if (!row) throw new ApiError(404, "nao_encontrado");
      await audit(tx, ctx, "delete", "production_capacity_days",
        id, shapeCapacityDay(row));
      const sync = await syncProductionDemandsTx(tx, ctx, {
        now, source: "calendario",
        onlyOrdersWithCurrentDemands: true,
      });
      return { ok: true, role, sync };
    });
  } catch (e) { mapProductionDbError(e); }
}

function shapeMemberCapacity(r: any) {
  return {
    userId: r.user_id,
    displayName: r.display_name ?? null,
    role: r.member_role ?? null,
    dailyCapacityMinutes: num(r.daily_capacity_minutes),
    workingDays: r.working_days
      ? (r.working_days as any[]).map(Number) : null,
    isActive: r.is_active, notes: r.notes ?? null,
    updatedAt: iso(r.updated_at),
  };
}

export async function listProductionMemberCapacity(
  db: Database, ctx: Ctx,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const rows = (await tx.query(
      `select c.*, p.display_name, m.role as member_role
       from public.production_member_capacity c
       join public.company_members m
         on m.company_id=c.company_id and m.user_id=c.user_id
       left join public.profiles p on p.id=c.user_id
       where c.company_id=$1
       order by p.display_name, c.user_id`,
      [ctx.companyId])).rows as any[];
    // Membros sem capacidade individual usam a geral da empresa.
    const members = (await tx.query(
      `select m.user_id, m.role as member_role, p.display_name
       from public.company_members m
       left join public.profiles p on p.id=m.user_id
       where m.company_id=$1 order by p.display_name, m.user_id`,
      [ctx.companyId])).rows as any[];
    return {
      items: rows.map(shapeMemberCapacity),
      members: members.map((m) => ({
        userId: m.user_id, displayName: m.display_name ?? null,
        role: m.member_role,
      })),
      role,
    };
  });
}

export async function saveProductionMemberCapacity(
  db: Database, ctx: Ctx, input: ProductionMemberCapacityInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const member = (await tx.query(
        `select user_id from public.company_members
         where company_id=$1 and user_id=$2`,
        [ctx.companyId, input.userId])).rows[0] as any;
      if (!member) {
        throw new ApiError(400, "membro_invalido",
          "Capacidade individual exige membro desta empresa.");
      }
      const row = (await tx.query(
        `insert into public.production_member_capacity(
           company_id, user_id, daily_capacity_minutes, working_days,
           is_active, notes, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (company_id, user_id) do update set
           daily_capacity_minutes=excluded.daily_capacity_minutes,
           working_days=excluded.working_days,
           is_active=excluded.is_active, notes=excluded.notes,
           updated_by=excluded.updated_by
         returning *`,
        [ctx.companyId, input.userId,
          input.dailyCapacityMinutes ?? null,
          input.workingDays
            ? [...input.workingDays].sort((a, b) => a - b) : null,
          input.isActive, input.notes?.trim() || null, ctx.userId],
      )).rows[0] as any;
      await audit(tx, ctx, "upsert", "production_member_capacity",
        input.userId, {
          dailyCapacityMinutes: input.dailyCapacityMinutes ?? null,
          workingDays: input.workingDays ?? null,
          isActive: input.isActive,
        });
      const shaped = (await tx.query(
        `select c.*, p.display_name, m.role as member_role
         from public.production_member_capacity c
         join public.company_members m
           on m.company_id=c.company_id and m.user_id=c.user_id
         left join public.profiles p on p.id=c.user_id
         where c.company_id=$1 and c.user_id=$2`,
        [ctx.companyId, input.userId])).rows[0] as any;
      void row;
      return { item: shapeMemberCapacity(shaped), role };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function deleteProductionMemberCapacity(
  db: Database, ctx: Ctx, userId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const row = (await tx.query(
        `delete from public.production_member_capacity
         where company_id=$1 and user_id=$2 returning user_id`,
        [ctx.companyId, userId])).rows[0] as any;
      if (!row) throw new ApiError(404, "nao_encontrado");
      await audit(tx, ctx, "delete", "production_member_capacity",
        userId, {});
      return { ok: true, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

/**
 * Carga × capacidade por dia (estimativa rotulada): minutos
 * ativos estimados das ordens abertas do dia mais a parcela ainda
 * não alocada das demandas, sem dupla contagem. Sem capacidade
 * configurada, carga aparece sem percentual inventado.
 */
export async function getProductionCapacityOverview(
  db: Database, ctx: Ctx, query: ProductionCapacityQuery,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    if (diffDateKeys(query.from, query.to) > 61) {
      throw new ApiError(400, "periodo_longo",
        "Período de capacidade deve ter no máximo 62 dias.");
    }
    const settings = await productionSettingsTx(tx, ctx);
    const exceptions = await capacityDaysMapTx(tx, ctx);
    // Etapa 2: carga = ordens abertas do dia + parcela ainda não
    // alocada das demandas (proporcional), sem contar duas vezes a
    // demanda que já virou ordem.
    const orderLoadRows = (await tx.query(
      `select planned_date, count(*)::int as order_count,
         coalesce(sum(estimated_active_minutes),0)::int
           as load_minutes,
         count(*) filter (where estimated_active_minutes is null)::int
           as unknown_load_count
       from public.production_orders
       where company_id=$1
         and status in ('planejada','aguardando_material',
           'pronta_para_iniciar','em_andamento','pausada','bloqueada')
         and planned_date between $2 and $3
       group by planned_date`,
      [ctx.companyId, query.from, query.to])).rows as any[];
    const demandLoadRows = (await tx.query(
      `select planned_date, count(*)::int as demand_count,
         coalesce(sum(ceil(estimated_active_minutes
           * (qty_required - qty_allocated) / qty_required)),0)::int
           as load_minutes,
         count(*) filter (where estimated_active_minutes is null)::int
           as unknown_load_count
       from public.production_demands
       where company_id=$1 and is_current
         and status in ('pendente','planejada','em_producao',
           'parcialmente_concluida','bloqueada')
         and qty_allocated < qty_required
         and planned_date between $2 and $3
       group by planned_date`,
      [ctx.companyId, query.from, query.to])).rows as any[];
    const loadByDate = new Map<string, any>();
    for (const r of orderLoadRows) {
      loadByDate.set(dateOnly(r.planned_date)!, {
        loadMinutes: Number(r.load_minutes),
        unknownLoadCount: Number(r.unknown_load_count),
        orderCount: Number(r.order_count), demandCount: 0,
      });
    }
    for (const r of demandLoadRows) {
      const key = dateOnly(r.planned_date)!;
      const current = loadByDate.get(key) ?? {
        loadMinutes: 0, unknownLoadCount: 0, orderCount: 0,
        demandCount: 0,
      };
      current.loadMinutes += Number(r.load_minutes);
      current.unknownLoadCount += Number(r.unknown_load_count);
      current.demandCount += Number(r.demand_count);
      loadByDate.set(key, current);
    }
    const days = [];
    for (let key = query.from;
      diffDateKeys(key, query.to) >= 0;
      key = addDaysToDateKey(key, 1)) {
      const exception = exceptions.get(key);
      const working = isWorkingDateKey(key, settings, exceptions);
      const capacityMinutes = exception
        ? (exception.isOpen
          ? (exception.capacityMinutes
            ?? settings.dailyCapacityMinutes)
          : 0)
        : working ? settings.dailyCapacityMinutes : 0;
      const load = loadByDate.get(key);
      const loadMinutes = Number(load?.loadMinutes ?? 0);
      days.push({
        date: key, isWorkingDay: working,
        isException: !!exception,
        isOpen: exception ? exception.isOpen : working,
        capacityMinutes,
        capacityConfigured: capacityMinutes !== null,
        loadMinutes,
        unknownLoadCount: Number(load?.unknownLoadCount ?? 0),
        demandCount: Number(load?.demandCount ?? 0),
        orderCount: Number(load?.orderCount ?? 0),
        unallocatedDemandCount: Number(load?.demandCount ?? 0),
        overCapacity: capacityMinutes !== null
          && loadMinutes > capacityMinutes,
        utilizationPct: capacityMinutes
          ? Math.round((loadMinutes / capacityMinutes) * 1000) / 10
          : null,
      });
    }
    return {
      from: query.from, to: query.to, days,
      capacityConfigured: settings.dailyCapacityMinutes !== null,
      timezone: await companyTimezoneTx(tx, ctx), role,
    };
  });
}

// --------------------------------------------- modelos de checklist
function shapeTemplate(r: any, steps: any[] = []) {
  return {
    id: r.id, name: r.name,
    productCategoryId: r.product_category_id ?? null,
    productCategoryName: r.category_name ?? null,
    recipeId: r.recipe_id ?? null,
    recipeName: r.recipe_name ?? null,
    isActive: r.is_active, sortOrder: r.sort_order,
    steps: steps.map((s) => ({
      id: s.id, title: s.title, instruction: s.instruction ?? null,
      stepKind: s.step_kind, isRequired: s.is_required,
      estimatedActiveMinutes: Number(s.estimated_active_minutes),
      estimatedPassiveMinutes: Number(s.estimated_passive_minutes),
      sortOrder: s.sort_order,
    })),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

async function templateRowTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `select t.*, c.name as category_name, r.name as recipe_name
     from public.production_checklist_templates t
     left join public.categories c
       on c.company_id=t.company_id and c.id=t.product_category_id
     left join public.recipes r
       on r.company_id=t.company_id and r.id=t.recipe_id
     where t.company_id=$1 and t.id=$2 and t.deleted_at is null`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  const steps = (await tx.query(
    `select * from public.production_checklist_template_steps
     where company_id=$1 and template_id=$2 order by sort_order`,
    [ctx.companyId, id])).rows as any[];
  return shapeTemplate(row, steps);
}

export async function listProductionChecklistTemplates(
  db: Database, ctx: Ctx,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const rows = (await tx.query(
      `select t.*, c.name as category_name, r.name as recipe_name,
         (select count(*)::int
          from public.production_checklist_template_steps s
          where s.company_id=t.company_id and s.template_id=t.id)
           as step_count
       from public.production_checklist_templates t
       left join public.categories c
         on c.company_id=t.company_id and c.id=t.product_category_id
       left join public.recipes r
         on r.company_id=t.company_id and r.id=t.recipe_id
       where t.company_id=$1 and t.deleted_at is null
       order by t.sort_order, t.name`, [ctx.companyId])).rows as any[];
    return {
      items: rows.map((r) => ({
        ...shapeTemplate(r), stepCount: Number(r.step_count),
      })),
      role,
    };
  });
}

export async function getProductionChecklistTemplate(
  db: Database, ctx: Ctx, id: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    return { item: await templateRowTx(tx, ctx, id), role };
  });
}

export async function saveProductionChecklistTemplate(
  db: Database, ctx: Ctx,
  input: ProductionChecklistTemplateInput, id?: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      if (input.productCategoryId) {
        const category = (await tx.query(
          `select id from public.categories
           where company_id=$1 and id=$2 and scope='produto'
             and deleted_at is null`,
          [ctx.companyId, input.productCategoryId])).rows[0] as any;
        if (!category) {
          throw new ApiError(400, "categoria_invalida",
            "Categoria do modelo deve ser categoria de produto "
            + "desta empresa.");
        }
      }
      if (input.recipeId) {
        const recipe = (await tx.query(
          `select id from public.recipes
           where company_id=$1 and id=$2 and deleted_at is null`,
          [ctx.companyId, input.recipeId])).rows[0] as any;
        if (!recipe) {
          throw new ApiError(400, "receita_invalida",
            "Receita do modelo não encontrada nesta empresa.");
        }
      }
      let row: any;
      if (id) {
        await templateRowTx(tx, ctx, id);
        row = (await tx.query(
          `update public.production_checklist_templates
           set name=$3, product_category_id=$4, recipe_id=$5,
               is_active=$6, sort_order=$7
           where company_id=$1 and id=$2 and deleted_at is null
           returning *`,
          [ctx.companyId, id, input.name.trim(),
            input.productCategoryId ?? null, input.recipeId ?? null,
            input.isActive, input.sortOrder])).rows[0] as any;
      } else {
        row = (await tx.query(
          `insert into public.production_checklist_templates(
             company_id, name, product_category_id, recipe_id,
             is_active, sort_order)
           values ($1,$2,$3,$4,$5,$6) returning *`,
          [ctx.companyId, input.name.trim(),
            input.productCategoryId ?? null, input.recipeId ?? null,
            input.isActive, input.sortOrder])).rows[0] as any;
      }
      if (input.steps !== undefined) {
        await tx.query(
          `delete from public.production_checklist_template_steps
           where company_id=$1 and template_id=$2`,
          [ctx.companyId, row.id]);
        for (const [index, step] of input.steps.entries()) {
          await tx.query(
            `insert into public.production_checklist_template_steps(
               company_id, template_id, title, instruction, step_kind,
               is_required, estimated_active_minutes,
               estimated_passive_minutes, sort_order)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [ctx.companyId, row.id, step.title.trim(),
              step.instruction?.trim() || null, step.stepKind,
              step.isRequired, step.estimatedActiveMinutes,
              step.estimatedPassiveMinutes, index]);
        }
      }
      await audit(tx, ctx, id ? "update" : "create",
        "production_checklist_templates", row.id,
        { name: input.name, steps: input.steps?.length ?? null });
      return { item: await templateRowTx(tx, ctx, row.id), role };
    });
  } catch (e) { mapProductionDbError(e); }
}

export async function deleteProductionChecklistTemplate(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const row = (await tx.query(
        `update public.production_checklist_templates
         set deleted_at=now(), is_active=false
         where company_id=$1 and id=$2 and deleted_at is null
         returning id, name`, [ctx.companyId, id])).rows[0] as any;
      if (!row) throw new ApiError(404, "nao_encontrado");
      await audit(tx, ctx, "delete",
        "production_checklist_templates", id, { name: row.name });
      return { ok: true, role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ---------------------------------------------------------- demandas
export function shapeDemand(r: any, now: Date, timezone: string) {
  const warnings: string[] = r.warnings ?? [];
  // Prioridade é derivada da folga atual: a leitura recalcula sem
  // escrever (viewer não dispara sincronização); o valor gravado
  // é o snapshot da última sincronização.
  const priorityScore = ["concluida", "cancelada", "substituida"]
    .includes(r.status)
    ? r.priority_score
    : demandPriorityScore({
      dueAt: r.due_at ? new Date(r.due_at) : null, now,
      orderStatus: r.order_status ?? r.status,
    });
  return {
    id: r.id, origin: r.origin,
    salesOrderId: r.sales_order_id ?? null,
    salesOrderItemId: r.sales_order_item_id ?? null,
    parentSalesOrderItemId: r.parent_sales_order_item_id ?? null,
    orderLabel: r.order_number != null
      ? documentNumberLabel("encomenda", r.order_year, r.order_number)
      : null,
    orderStatus: r.order_status ?? null,
    customerName: r.customer_snapshot?.name
      ?? r.live_customer_name ?? null,
    scheduledStartAt: iso(r.scheduled_start_at),
    demandRevision: r.demand_revision,
    generationKey: r.generation_key,
    isCurrent: r.is_current,
    supersededById: r.superseded_by_id ?? null,
    itemKind: r.item_kind ?? null, mode: r.mode, status: r.status,
    productId: r.product_id ?? null,
    productVariantId: r.product_variant_id ?? null,
    flavorId: r.flavor_id ?? null,
    recipeId: r.recipe_id ?? null,
    recipeVersionId: r.recipe_version_id ?? null,
    name: r.name_snapshot,
    variantName: r.variant_name_snapshot ?? null,
    flavorName: r.flavor_name_snapshot ?? null,
    sizeLabel: r.size_label_snapshot ?? null,
    description: r.description_snapshot ?? null,
    customization: r.customization_snapshot ?? null,
    notes: r.notes_snapshot ?? null,
    commercialUnit: r.commercial_unit,
    qtyRequired: Number(r.qty_required),
    qtyAllocated: Number(r.qty_allocated),
    qtyCompletedGood: Number(r.qty_completed_good),
    qtyLost: Number(r.qty_lost),
    qtyCancelled: Number(r.qty_cancelled),
    qtyRemainingToAllocate: Math.max(
      Number(r.qty_required) - Number(r.qty_allocated), 0),
    qtyRemainingGood: Math.max(
      Number(r.qty_required) - Number(r.qty_completed_good), 0),
    recipeScaleFactor: num(r.recipe_scale_factor),
    recipeYieldQty: num(r.recipe_yield_qty),
    variantYieldQty: num(r.variant_yield_qty),
    recipeBatches: num(r.recipe_batches),
    estimatedActiveMinutes: num(r.estimated_active_minutes),
    estimatedPassiveMinutes: num(r.estimated_passive_minutes),
    groupingKey: r.grouping_key ?? null,
    dueAt: iso(r.due_at), plannedDate: dateOnly(r.planned_date),
    priorityScore,
    manualPriorityAdjustment: r.manual_priority_adjustment,
    priorityEffective: priorityScore
      + r.manual_priority_adjustment,
    warnings,
    warningLabels: warnings.map(
      (w) => PRODUCTION_WARNING_LABEL[w] ?? w),
    isOverdue: isDemandOverdue({
      status: r.status, plannedDate: dateOnly(r.planned_date),
      dueAt: r.due_at, now, timezone,
    }),
    blockReason: r.block_reason ?? null,
    cancelReason: r.cancel_reason ?? null,
    startedAt: iso(r.started_at),
    startedUnknown: r.started_unknown,
    completedAt: iso(r.completed_at),
    cancelledAt: iso(r.cancelled_at),
    version: r.version,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

export const DEMAND_SELECT = `
  select d.*, o.order_number, o.order_year, o.status as order_status,
    o.scheduled_start_at, o.customer_snapshot,
    c.name as live_customer_name
  from public.production_demands d
  left join public.sales_orders_operational o
    on o.company_id=d.company_id and o.id=d.sales_order_id
  left join public.customers_operational c
    on c.company_id=o.company_id and c.id=o.customer_id`;

export async function listProductionDemands(
  db: Database, ctx: Ctx, query: ProductionDemandsQuery,
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const timezone = await companyTimezoneTx(tx, ctx);
    const params: unknown[] = [ctx.companyId];
    let where = "d.company_id=$1";
    const add = (fragment: string, value: unknown) => {
      params.push(value);
      where += ` and ${fragment.replace("?", `$${params.length}`)}`;
    };
    if (query.onlyCurrent) where += " and d.is_current";
    if (query.onlyOpen) {
      where += ` and d.status in ('pendente','planejada',
        'em_producao','parcialmente_concluida','bloqueada')`;
    }
    if (query.status) add("d.status=?", query.status);
    if (query.mode) add("d.mode=?", query.mode);
    if (query.salesOrderId) {
      add("d.sales_order_id=?", query.salesOrderId);
    }
    if (query.plannedFrom) {
      add("d.planned_date >= ?", query.plannedFrom);
    }
    if (query.plannedTo) add("d.planned_date <= ?", query.plannedTo);
    if (query.q) {
      params.push(`%${query.q}%`);
      where += ` and (d.name_snapshot ilike $${params.length}`
        + ` or coalesce(d.customization_snapshot,'')`
        + ` ilike $${params.length})`;
    }
    const total = Number((await tx.query(
      `select count(*)::int as total
       from public.production_demands d where ${where}`,
      params)).rows[0]?.total ?? 0);
    // Ordenação pela prioridade recalculada da folga atual
    // (mesma fórmula do domínio) + ajuste manual.
    const nowParam = params.length + 1;
    const priorityExpr = `(case
      when d.status in ('concluida','cancelada','substituida')
        then d.priority_score
      when o.status in ('pronto','entregue') then 0
      when d.due_at is null then 10
      when d.due_at <= $${nowParam}::timestamptz then 100
      when d.due_at <= $${nowParam}::timestamptz
        + interval '24 hours' then 90
      when d.due_at <= $${nowParam}::timestamptz
        + interval '48 hours' then 80
      when d.due_at <= $${nowParam}::timestamptz
        + interval '72 hours' then 70
      when d.due_at <= $${nowParam}::timestamptz
        + interval '7 days' then 50
      when d.due_at <= $${nowParam}::timestamptz
        + interval '14 days' then 30
      else 20 end
      + case when o.status='em_producao'
          and d.status not in ('concluida','cancelada',
            'substituida') then 5 else 0 end
      + d.manual_priority_adjustment)`;
    const rows = (await tx.query(
      `${DEMAND_SELECT} where ${where}
       order by ${priorityExpr} desc,
         d.planned_date asc nulls last, d.due_at asc nulls last,
         d.created_at asc
       limit $${params.length + 2} offset $${params.length + 3}`,
      [...params, now.toISOString(), query.pageSize,
        (query.page - 1) * query.pageSize])).rows as any[];
    const todayKey = dateKeyInTimezone(now, timezone);
    const summaryRow = (await tx.query(
      `select
         count(*) filter (where status in ('pendente','planejada',
           'em_producao','parcialmente_concluida','bloqueada'))::int
           as open_count,
         count(*) filter (where status in ('pendente','planejada',
           'em_producao','parcialmente_concluida','bloqueada')
           and planned_date is null)::int as without_date,
         count(*) filter (where status in ('pendente','planejada',
           'em_producao','parcialmente_concluida','bloqueada')
           and (planned_date < $2 or due_at < $3))::int as overdue,
         count(*) filter (where status in ('pendente','planejada',
           'em_producao','parcialmente_concluida','bloqueada')
           and 'sem_ficha' = any(warnings))::int as without_recipe,
         count(*) filter (where status in ('pendente','planejada',
           'em_producao','parcialmente_concluida','bloqueada')
           and 'falta_estoque' = any(warnings))::int as stock_shortage
       from public.production_demands
       where company_id=$1 and is_current`,
      [ctx.companyId, todayKey, now.toISOString()])).rows[0] as any;
    return {
      items: rows.map((r) => shapeDemand(r, now, timezone)),
      total, page: query.page, pageSize: query.pageSize,
      pages: Math.max(1, Math.ceil(total / query.pageSize)),
      summary: {
        open: Number(summaryRow.open_count),
        withoutDate: Number(summaryRow.without_date),
        overdue: Number(summaryRow.overdue),
        withoutRecipe: Number(summaryRow.without_recipe),
        stockShortage: Number(summaryRow.stock_shortage),
      },
      timezone, role,
    };
  });
}

export async function getProductionDemand(
  db: Database, ctx: Ctx, id: string, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const timezone = await companyTimezoneTx(tx, ctx);
    const row = (await tx.query(
      `${DEMAND_SELECT} where d.company_id=$1 and d.id=$2`,
      [ctx.companyId, id])).rows[0] as any;
    if (!row) throw new ApiError(404, "nao_encontrado");
    const events = (await tx.query(
      `select * from public.production_events
       where company_id=$1 and demand_id=$2
       order by created_at, id`, [ctx.companyId, id])).rows as any[];
    return {
      item: shapeDemand(row, now, timezone),
      events: events.map((e) => ({
        id: e.id, eventType: e.event_type,
        fromStatus: e.from_status ?? null,
        toStatus: e.to_status ?? null,
        actorUserId: e.actor_user_id ?? null,
        reason: e.reason ?? null, summary: e.summary ?? {},
        createdAt: iso(e.created_at),
      })),
      timezone, role,
    };
  });
}

export async function patchProductionDemandPriority(
  db: Database, ctx: Ctx, id: string,
  input: ProductionDemandPatchInput, opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const before = (await tx.query(
        `select * from public.production_demands
         where company_id=$1 and id=$2`,
        [ctx.companyId, id])).rows[0] as any;
      if (!before) throw new ApiError(404, "nao_encontrado");
      if (!before.is_current
        || ["concluida", "cancelada", "substituida"]
          .includes(before.status)) {
        throw new ApiError(409, "demanda_encerrada",
          "Prioridade manual só muda em demanda vigente aberta.");
      }
      if (input.expectedVersion !== undefined
        && input.expectedVersion !== before.version) {
        throw new ApiError(409, "versao_desatualizada",
          "A demanda mudou desde a leitura. Recarregue.");
      }
      if (input.manualPriorityAdjustment
        === before.manual_priority_adjustment) {
        const timezone = await companyTimezoneTx(tx, ctx);
        const row = (await tx.query(
          `${DEMAND_SELECT} where d.company_id=$1 and d.id=$2`,
          [ctx.companyId, id])).rows[0] as any;
        return { item: shapeDemand(row, now, timezone), role,
          replayed: true };
      }
      await tx.query(
        `update public.production_demands
         set manual_priority_adjustment=$3, version=version+1,
             updated_by=$4
         where company_id=$1 and id=$2 and version=$5`,
        [ctx.companyId, id, input.manualPriorityAdjustment,
          ctx.userId, before.version]);
      await insertProductionEventTx(tx, ctx, id,
        "prioridade_alterada", before.status, before.status, {
          reason: input.reason?.trim() || null,
          summary: {
            before: before.manual_priority_adjustment,
            after: input.manualPriorityAdjustment,
          },
        });
      await audit(tx, ctx, "update", "production_demands", id, {
        manualPriorityAdjustment: input.manualPriorityAdjustment,
      });
      const timezone = await companyTimezoneTx(tx, ctx);
      const row = (await tx.query(
        `${DEMAND_SELECT} where d.company_id=$1 and d.id=$2`,
        [ctx.companyId, id])).rows[0] as any;
      return { item: shapeDemand(row, now, timezone), role };
    });
  } catch (e) { mapProductionDbError(e); }
}

// ------------------------------------------------- sincronização
export interface ProductionSyncWarning {
  salesOrderId: string;
  salesOrderItemId: string | null;
  code: string;
  message: string;
}

export interface ProductionSyncResult {
  ordersProcessed: number;
  created: number;
  updated: number;
  superseded: number;
  cancelled: number;
  unchanged: number;
  skippedNonProducible: number;
  conflicts: number;
  warnings: ProductionSyncWarning[];
  demandIds: string[];
}

const emptySync = (): ProductionSyncResult => ({
  ordersProcessed: 0, created: 0, updated: 0, superseded: 0,
  cancelled: 0, unchanged: 0, skippedNonProducible: 0,
  conflicts: 0, warnings: [], demandIds: [],
});

export async function insertProductionEventTx(
  tx: Tx, ctx: Ctx, demandId: string | null, eventType: string,
  fromStatus: string | null, toStatus: string | null,
  opts: { reason?: string | null; summary?: unknown;
    idempotencyKey?: string | null;
    productionOrderId?: string | null;
    productionStepId?: string | null } = {},
) {
  await tx.query(
    `insert into public.production_events(
       company_id, demand_id, production_order_id,
       production_step_id, event_type, from_status, to_status,
       actor_user_id, reason, summary, idempotency_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     on conflict (company_id, demand_id, idempotency_key)
       where idempotency_key is not null do nothing`,
    [ctx.companyId, demandId, opts.productionOrderId ?? null,
      opts.productionStepId ?? null, eventType, fromStatus, toStatus,
      ctx.userId, opts.reason ?? null,
      JSON.stringify(opts.summary ?? {}),
      opts.idempotencyKey ?? null]);
}

/**
 * Evento de ordem: uma linha por alocação (histórico da demanda e
 * da ordem completos); a chave de idempotência vai só na primeira
 * para não colidir no índice único por ordem.
 */
export async function insertProductionOrderEventTx(
  tx: Tx, ctx: Ctx, orderId: string, eventType: string,
  fromStatus: string | null, toStatus: string | null,
  opts: { reason?: string | null; summary?: unknown;
    idempotencyKey?: string | null;
    productionStepId?: string | null;
    demandIds?: string[] } = {},
) {
  const demandIds = opts.demandIds ?? (await tx.query(
    `select distinct demand_id from public.production_order_allocations
     where company_id=$1 and production_order_id=$2`,
    [ctx.companyId, orderId])).rows.map((r: any) => r.demand_id);
  if (demandIds.length === 0) {
    await insertProductionEventTx(tx, ctx, null, eventType,
      fromStatus, toStatus, {
        reason: opts.reason, summary: opts.summary,
        idempotencyKey: opts.idempotencyKey,
        productionOrderId: orderId,
        productionStepId: opts.productionStepId,
      });
    return;
  }
  for (const [index, demandId] of demandIds.entries()) {
    await insertProductionEventTx(tx, ctx, demandId, eventType,
      fromStatus, toStatus, {
        reason: opts.reason, summary: opts.summary,
        idempotencyKey: index === 0 ? opts.idempotencyKey : null,
        productionOrderId: orderId,
        productionStepId: opts.productionStepId,
      });
  }
}

const OPEN_ORDER_STATUSES_SQL = `('planejada','aguardando_material',
  'pronta_para_iniciar','em_andamento','pausada','bloqueada')`;
const NOT_STARTED_ORDER_STATUSES = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
];

/**
 * Recalcula a ordem não iniciada a partir das alocações vigentes
 * (desagrupar, demanda substituída/cancelada, reagendamento):
 * quantidades, lotes exatos/planejados, excedente explícito,
 * prazo/prioridade/alertas e status derivado. Ordem que ficou sem
 * alocação é cancelada com motivo; ordem iniciada não é
 * reescrita aqui (bloqueio/disposição são do chamador).
 */
export async function recalculateProductionOrderTx(
  tx: Tx, ctx: Ctx, orderId: string,
  opts: { now: Date; timezone: string; reason?: string | null;
    source: string; plannedDate?: string | null;
    forcePlannedDate?: boolean },
): Promise<any | null> {
  const order = (await tx.query(
    `select * from public.production_orders
     where company_id=$1 and id=$2`, [ctx.companyId, orderId]))
    .rows[0] as any;
  if (!order || ["concluida", "cancelada"].includes(order.status)) {
    return order ?? null;
  }
  const allocations = (await tx.query(
    `select a.*, d.planned_date as demand_planned_date,
       d.due_at as demand_due_at, d.priority_score as demand_priority,
       d.manual_priority_adjustment as demand_manual_priority,
       d.warnings as demand_warnings,
       d.estimated_active_minutes as demand_active,
       d.estimated_passive_minutes as demand_passive,
       d.qty_required as demand_qty_required
     from public.production_order_allocations a
     join public.production_demands d
       on d.company_id=a.company_id and d.id=a.demand_id
     where a.company_id=$1 and a.production_order_id=$2
       and a.status in ('planejada','em_producao','concluida')
     order by a.created_at`,
    [ctx.companyId, orderId])).rows as any[];
  if (allocations.length === 0) {
    if (!NOT_STARTED_ORDER_STATUSES.includes(order.status)) {
      // Iniciada sem alocação vigente: bloqueia para disposição
      // explícita (etapa 4), sem apagar o que já foi produzido.
      if (order.status !== "bloqueada") {
        const row = (await tx.query(
          `update public.production_orders
           set status='bloqueada', block_reason=$3,
               disposition_status=case
                 when disposition_status='registrada'
                   then disposition_status else 'pendente' end,
               warnings=array(select distinct unnest(
                 warnings || array['disposicao_pendente'])),
               version=version+1, updated_by=$4
           where company_id=$1 and id=$2 and version=$5 returning *`,
          [ctx.companyId, orderId,
            opts.reason ?? "Alocações canceladas após o início.",
            ctx.userId, order.version])).rows[0] as any;
        await insertProductionOrderEventTx(tx, ctx, orderId,
          "bloqueada", order.status, "bloqueada", {
            reason: opts.reason ?? null,
            summary: { source: opts.source,
              dispositionPending: true },
          });
        return row;
      }
      return order;
    }
    if (order.own_reservation_id) {
      await tx.query(
        `select app.transition_stock_reservation($1, $2, 'liberada')
         where exists (
           select 1 from public.stock_reservations
           where company_id=$1 and id=$2 and status='ativa')`,
        [ctx.companyId, order.own_reservation_id]);
    }
    const row = (await tx.query(
      `update public.production_orders
       set status='cancelada', cancelled_at=$3, cancel_reason=$4,
           version=version+1, updated_by=$5
       where company_id=$1 and id=$2 and version=$6 returning *`,
      [ctx.companyId, orderId, opts.now.toISOString(),
        opts.reason ?? "Ordem ficou sem alocações.",
        ctx.userId, order.version])).rows[0] as any;
    await insertProductionOrderEventTx(tx, ctx, orderId,
      "cancelada", order.status, "cancelada", {
        reason: opts.reason ?? null,
        summary: { source: opts.source, emptyAfterReconcile: true },
      });
    return row;
  }
  if (!NOT_STARTED_ORDER_STATUSES.includes(order.status)) {
    return order;
  }
  const qtyAllocated = allocations.reduce(
    (sum, a) => sum.add(String(a.qty_allocated)), Dec.zero());
  const exactBatches = allocations.some(
    (a) => a.recipe_batches_allocated === null)
    ? null
    : allocations.reduce(
      (sum, a) => sum.add(String(a.recipe_batches_allocated)),
      Dec.zero());
  // Destino "não gerar" nunca vira excedente inventado no recálculo:
  // volta ao lote exato e o alerta registra a escolha.
  const destination = order.surplus_destination as string;
  const plan = productionBatchPlan({
    qtyAllocated: qtyAllocated.format(6),
    exactBatches: exactBatches?.format(6) ?? null,
    batchIncrement: destination === "nao_gerar"
      ? "exato" : order.batch_increment,
  });
  const surplus = Dec.from(plan.surplusQty);
  const warnings = new Set<string>();
  for (const a of allocations) {
    for (const w of a.demand_warnings ?? []) warnings.add(w);
  }
  if (surplus.isPositive() && destination === "estoque") {
    warnings.add("excedente_para_estoque");
  }
  if ((order.warnings ?? []).includes("falta_material")) {
    warnings.add("falta_material");
  }
  const plannedDate = opts.forcePlannedDate
    ? (opts.plannedDate ?? null)
    : dateOnly(order.planned_date);
  if (!plannedDate) warnings.add("sem_data");
  else warnings.delete("sem_data");
  const dueAt = allocations
    .map((a) => a.demand_due_at)
    .filter(Boolean)
    .sort()[0] ?? null;
  const priorityScore = Math.max(...allocations.map(
    (a) => Number(a.demand_priority)
      + Number(a.demand_manual_priority)));
  const estimated = (field: string) => allocations.some(
    (a) => a[field] === null)
    ? null
    : Math.ceil(allocations.reduce((sum, a) => sum
      + Number(a[field]) * Number(a.qty_allocated)
        / Number(a.demand_qty_required), 0));
  const todayKey = dateKeyInTimezone(opts.now, opts.timezone);
  const nextStatus = warnings.has("falta_estoque")
    ? "aguardando_material"
    : plannedDate && diffDateKeys(todayKey, plannedDate) > 0
      ? "planejada" : "pronta_para_iniciar";
  const row = (await tx.query(
    `update public.production_orders
     set status=$3, qty_allocated_total=$4, qty_planned=$5,
         surplus_qty=$6,
         surplus_destination=$7, surplus_status=$8,
         exact_recipe_batches=$9, planned_recipe_batches=$10,
         planned_date=$11, due_at=$12, priority_score=$13,
         estimated_active_minutes=$14,
         estimated_passive_minutes=$15, warnings=$16,
         kind=$17, version=version+1, updated_by=$18
     where company_id=$1 and id=$2 and version=$19 returning *`,
    [ctx.companyId, orderId, nextStatus, plan.qtyAllocated,
      plan.qtyPlanned, plan.surplusQty,
      surplus.isPositive() ? destination : "nao_gerar",
      !surplus.isPositive() ? "nenhum"
        : destination === "estoque" ? "pendente_estoque"
        : "perda_planejada_registrada",
      plan.exactBatches, plan.plannedBatches, plannedDate,
      dueAt ? iso(dueAt) : null, priorityScore,
      estimated("demand_active"), estimated("demand_passive"),
      [...warnings].sort(),
      order.kind === "manual_estoque" ? "manual_estoque"
        : allocations.length > 1 ? "agrupada" : "encomenda",
      ctx.userId, order.version])).rows[0] as any;
  return row;
}

/**
 * Demanda substituída/cancelada: cancela as alocações vigentes e
 * recalcula/cancela as ordens não iniciadas; ordem iniciada fica
 * bloqueada para disposição explícita, sem reescrever produção.
 * Não mexe em qty_allocated da demanda (o chamador define o valor
 * final da demanda encerrada).
 */
export async function cancelAllocationsForDemandTx(
  tx: Tx, ctx: Ctx, demandId: string,
  opts: { now: Date; timezone: string; reason: string;
    source: string; allocationStatus?: "cancelada" | "substituida" },
) {
  const allocations = (await tx.query(
    `select a.*, o.status as order_status
     from public.production_order_allocations a
     join public.production_orders o
       on o.company_id=a.company_id and o.id=a.production_order_id
     where a.company_id=$1 and a.demand_id=$2
       and a.status in ('planejada','em_producao')`,
    [ctx.companyId, demandId])).rows as any[];
  const orderIds = new Set<string>();
  for (const allocation of allocations) {
    const nextStatus = allocation.status === "planejada"
      ? (opts.allocationStatus ?? "cancelada") : "cancelada";
    await tx.query(
      `update public.production_order_allocations
       set status=$3, cancel_reason=$4, version=version+1,
           updated_by=$5
       where company_id=$1 and id=$2 and version=$6`,
      [ctx.companyId, allocation.id, nextStatus, opts.reason,
        ctx.userId, allocation.version]);
    orderIds.add(allocation.production_order_id);
    await insertProductionEventTx(tx, ctx, demandId, "desagrupada",
      allocation.status, nextStatus, {
        reason: opts.reason,
        productionOrderId: allocation.production_order_id,
        summary: { source: opts.source,
          allocationId: allocation.id,
          qtyAllocated: Number(allocation.qty_allocated) },
      });
  }
  for (const orderId of orderIds) {
    const order = (await tx.query(
      `select * from public.production_orders
       where company_id=$1 and id=$2`, [ctx.companyId, orderId]))
      .rows[0] as any;
    if (!order || ["concluida", "cancelada"].includes(order.status)) {
      continue;
    }
    if (NOT_STARTED_ORDER_STATUSES.includes(order.status)) {
      await recalculateProductionOrderTx(tx, ctx, orderId, {
        now: opts.now, timezone: opts.timezone,
        reason: opts.reason, source: opts.source,
      });
    } else if (order.status !== "bloqueada") {
      await tx.query(
        `update public.production_orders
         set status='bloqueada', block_reason=$3,
             disposition_status=case
               when disposition_status='registrada'
                 then disposition_status else 'pendente' end,
             warnings=array(select distinct unnest(
               warnings || array['disposicao_pendente'])),
             paused_at = case when status='pausada'
               then paused_at else paused_at end,
             version=version+1, updated_by=$4
         where company_id=$1 and id=$2 and version=$5`,
        [ctx.companyId, orderId, opts.reason, ctx.userId,
          order.version]);
      await insertProductionOrderEventTx(tx, ctx, orderId,
        "bloqueada", order.status, "bloqueada", {
          reason: opts.reason,
          summary: { source: opts.source,
            dispositionPending: true },
        });
    }
  }
  return [...orderIds];
}


/**
 * Reflete na ordem o que a sincronização fez com a demanda:
 * reagendar (ordem não iniciada acompanha a data), iniciar pelo
 * marco da encomenda (ordem/alocação entram em produção) e
 * concluir fora da ordem (legado: ordem aberta bloqueia para
 * disposição, sem checklist fingido).
 */
export async function reconcileOrdersForDemandTx(
  tx: Tx, ctx: Ctx, demandId: string,
  opts: { now: Date; timezone: string; source: string;
    reason?: string | null;
    mode: "reschedule" | "start" | "complete" },
) {
  const allocations = (await tx.query(
    `select a.*, o.status as order_status, o.version as order_version,
       o.started_at as order_started_at
     from public.production_order_allocations a
     join public.production_orders o
       on o.company_id=a.company_id and o.id=a.production_order_id
     where a.company_id=$1 and a.demand_id=$2
       and a.status in ('planejada','em_producao')`,
    [ctx.companyId, demandId])).rows as any[];
  for (const allocation of allocations) {
    const orderId = allocation.production_order_id;
    if (opts.mode === "start") {
      if (allocation.status === "planejada") {
        await tx.query(
          `update public.production_order_allocations
           set status='em_producao', version=version+1, updated_by=$3
           where company_id=$1 and id=$2 and version=$4`,
          [ctx.companyId, allocation.id, ctx.userId,
            allocation.version]);
      }
      if (NOT_STARTED_ORDER_STATUSES
        .includes(allocation.order_status)) {
        const known = opts.source === "iniciar_producao";
        await tx.query(
          `update public.production_orders
           set status='em_andamento',
               started_at = case when $3 then $4::timestamptz
                 else started_at end,
               started_unknown = case when $3 then false
                 else true end,
               version=version+1, updated_by=$5
           where company_id=$1 and id=$2 and version=$6`,
          [ctx.companyId, orderId, known, opts.now.toISOString(),
            ctx.userId, allocation.order_version]);
        await insertProductionOrderEventTx(tx, ctx, orderId,
          "iniciada", allocation.order_status, "em_andamento", {
            reason: opts.reason ?? null,
            summary: { source: opts.source, startedUnknown: !known },
          });
      }
    } else if (opts.mode === "complete") {
      if (!["concluida", "cancelada", "bloqueada"]
        .includes(allocation.order_status)) {
        await tx.query(
          `update public.production_orders
           set status='bloqueada', block_reason=$3,
               version=version+1, updated_by=$4
           where company_id=$1 and id=$2 and version=$5`,
          [ctx.companyId, orderId,
            "Demanda concluída fora da ordem (histórico/legado); "
            + "conclua ou cancele a ordem com disposição.",
            ctx.userId, allocation.order_version]);
        await insertProductionOrderEventTx(tx, ctx, orderId,
          "bloqueada", allocation.order_status, "bloqueada", {
            reason: opts.reason ?? null,
            summary: { source: opts.source },
          });
      }
    } else if (NOT_STARTED_ORDER_STATUSES
      .includes(allocation.order_status)) {
      const plannedRows = (await tx.query(
        `select d.planned_date from public.production_order_allocations a
         join public.production_demands d
           on d.company_id=a.company_id and d.id=a.demand_id
         where a.company_id=$1 and a.production_order_id=$2
           and a.status in ('planejada','em_producao','concluida')`,
        [ctx.companyId, orderId])).rows as any[];
      const dates = plannedRows.map((r) => dateOnly(r.planned_date));
      const plannedDate = dates.some((d) => d === null)
        ? null : dates.sort()[0] ?? null;
      await recalculateProductionOrderTx(tx, ctx, orderId, {
        now: opts.now, timezone: opts.timezone,
        reason: opts.reason, source: opts.source,
        plannedDate, forcePlannedDate: true,
      });
    }
  }
}

/**
 * Gate do `pronto` (etapa 2, plano §3.5.4): substitui o marco
 * manual da etapa 1. Toda demanda obrigatória vigente precisa
 * estar concluída com quantidade boa suficiente; item produzível
 * sem demanda gerada (encomenda anterior à Fase 6 ainda não
 * sincronizada) também bloqueia — abrir Produção sincroniza.
 * Sem item produzível (só revenda/acabado), não há gate.
 */
export async function assertProductionReadyGateTx(
  tx: Tx, ctx: Ctx, salesOrderId: string,
) {
  const demands = (await tx.query(
    `select * from public.production_demands
     where company_id=$1 and sales_order_id=$2 and is_current
     order by created_at`, [ctx.companyId, salesOrderId]))
    .rows as any[];
  const blockers = readyGateBlockers(demands.map((d) => ({
    name: d.name_snapshot, status: d.status,
    qtyRequired: d.qty_required,
    qtyCompletedGood: d.qty_completed_good,
  })));
  const demandItemIds = new Set(
    demands.map((d) => d.sales_order_item_id));
  const items = (await tx.query(
    `select * from public.sales_order_items_operational
     where company_id=$1 and sales_order_id=$2
       and deleted_at is null order by sort_order, created_at`,
    [ctx.companyId, salesOrderId])).rows as any[];
  for (const item of items) {
    if (demandItemIds.has(item.id)) continue;
    const mode = classifyDemandMode({
      itemKind: item.item_kind,
      productVariantId: item.product_variant_id ?? null,
      recipeId: item.recipe_id ?? null,
      recipeVersionId: item.recipe_version_id ?? null,
      stockConsumptionMode: item.stock_consumption_mode,
      customization: item.customization ?? null,
    });
    if (mode) {
      blockers.push({
        name: item.name_snapshot,
        missingQty: Dec.from(String(item.quantity)).format(6),
      });
    }
  }
  if (blockers.length > 0) {
    const detail = blockers.map((b) =>
      `${b.name}: faltam ${Number(b.missingQty)}`).join("; ");
    throw new ApiError(409, "producao_incompleta",
      `Encomenda só fica pronta com a produção concluída: `
      + `${detail}. Conclua as ordens em Produção antes do pronto.`,
      { blockers });
  }
}

const decKey = (v: any) => (v === null || v === undefined
  ? null : Dec.from(String(v)).toString());

function itemFingerprint(item: any, mode: ProductionDemandMode) {
  const content = {
    itemKind: item.item_kind, mode,
    productId: item.product_id ?? null,
    productVariantId: item.product_variant_id ?? null,
    flavorId: item.flavor_id ?? null,
    recipeId: item.recipe_id ?? null,
    recipeVersionId: item.recipe_version_id ?? null,
    parentItemId: item.parent_item_id ?? null,
    name: item.name_snapshot,
    variantName: item.variant_name_snapshot ?? null,
    flavorName: item.flavor_name_snapshot ?? null,
    sizeLabel: item.size_label_snapshot ?? null,
    description: item.description_snapshot ?? null,
    customization: item.customization ?? null,
    commercialUnit: item.commercial_unit,
    quantity: decKey(item.quantity),
    recipeScaleFactor: decKey(item.recipe_scale_factor),
    recipeYieldQty: decKey(item.recipe_yield_qty),
    variantYieldQty: decKey(item.variant_yield_qty),
    stockConsumptionMode: item.stock_consumption_mode,
  };
  return createHash("sha256")
    .update(JSON.stringify(content)).digest("hex");
}

interface DesiredDemand {
  item: any;
  mode: ProductionDemandMode;
  fingerprint: string;
  status: string;
  dueAt: Date | null;
  plannedDate: string | null;
  priorityScore: number;
  warnings: string[];
  recipeBatches: string | null;
  estimatedActiveMinutes: number | null;
  estimatedPassiveMinutes: number | null;
  groupingKey: string | null;
}

function desiredForItem(
  order: any, item: any, settings: ProductionSettings,
  timezone: string, capacityDays: Map<string, CapacityDayLike>,
  now: Date,
): DesiredDemand | null {
  const mode = classifyDemandMode({
    itemKind: item.item_kind,
    productVariantId: item.product_variant_id ?? null,
    recipeId: item.recipe_id ?? null,
    recipeVersionId: item.recipe_version_id ?? null,
    stockConsumptionMode: item.stock_consumption_mode,
    customization: item.customization ?? null,
  });
  if (!mode) return null;
  const dueAt = demandDueAt(order.scheduled_start_at, settings);
  const targetStatus = demandStatusForOrderStatus(
    order.status, dueAt ? "x" : null);
  if (!targetStatus) return null;
  const warnings = demandWarnings({
    mode, scheduledStartAt: order.scheduled_start_at,
    stockStatus: order.stock_status,
  });
  let plannedDate: string | null;
  if (targetStatus === "concluida") {
    // Histórico (pronto/entregue): data do prazo, sem planejar
    // para hoje nem movimentar estoque (plano §4.3).
    plannedDate = dueAt ? dateKeyInTimezone(dueAt, timezone) : null;
  } else {
    const planned = plannedDateForDemand({
      dueAt, now, timezone, settings, capacityDays,
    });
    plannedDate = planned.plannedDate;
    warnings.push(...planned.warnings);
  }
  const status = order.status === "confirmado"
    ? (plannedDate ? "planejada" : "pendente")
    : targetStatus;
  const math = demandRecipeMath({
    mode, quantity: String(item.quantity),
    recipeScaleFactor: item.recipe_scale_factor,
    recipeYieldQty: item.recipe_yield_qty,
    variantYieldQty: item.variant_yield_qty,
    prepMinutes: num(item.prep_minutes),
    ovenMinutes: num(item.oven_minutes),
    restMinutes: num(item.rest_minutes),
    laborMinutes: num(item.labor_minutes),
  });
  return {
    item, mode, fingerprint: itemFingerprint(item, mode), status,
    dueAt, plannedDate,
    priorityScore: demandPriorityScore({
      dueAt, now, orderStatus: order.status,
    }),
    warnings: [...new Set(warnings)],
    recipeBatches: math.recipeBatches,
    estimatedActiveMinutes: math.estimatedActiveMinutes,
    estimatedPassiveMinutes: math.estimatedPassiveMinutes,
    groupingKey: demandGroupingKey({
      mode, recipeVersionId: item.recipe_version_id ?? null,
      productVariantId: item.product_variant_id ?? null,
      flavorId: item.flavor_id ?? null,
      commercialUnit: item.commercial_unit,
      customization: item.customization ?? null,
    }),
  };
}

async function insertDemandTx(
  tx: Tx, ctx: Ctx, order: any, desired: DesiredDemand,
  revision: number, opts: {
    now: Date; source: string; isCurrent: boolean;
    manualPriorityAdjustment: number;
  },
) {
  const item = desired.item;
  const completed = desired.status === "concluida";
  const started = desired.status === "em_producao";
  const startedKnown = started
    && opts.source === "iniciar_producao";
  const row = (await tx.query(
    `insert into public.production_demands(
       company_id, origin, sales_order_id, sales_order_item_id,
       parent_sales_order_item_id, demand_revision, generation_key,
       source_fingerprint, is_current, item_kind, mode, status,
       product_id, product_variant_id, flavor_id, recipe_id,
       recipe_version_id, name_snapshot, variant_name_snapshot,
       flavor_name_snapshot, size_label_snapshot,
       description_snapshot, customization_snapshot, notes_snapshot,
       commercial_unit, qty_required, qty_completed_good,
       recipe_scale_factor, recipe_yield_qty, variant_yield_qty,
       recipe_batches, estimated_active_minutes,
       estimated_passive_minutes, grouping_key, due_at,
       planned_date, priority_score, manual_priority_adjustment,
       warnings, started_at, started_unknown, completed_at,
       created_by, updated_by)
     values ($1,'encomenda',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
       $14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,
       $29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$42)
     returning *`,
    [ctx.companyId, order.id, item.id, item.parent_item_id ?? null,
      revision, `encomenda:${item.id}:r${revision}`,
      desired.fingerprint, opts.isCurrent, item.item_kind,
      desired.mode, desired.status, item.product_id ?? null,
      item.product_variant_id ?? null, item.flavor_id ?? null,
      item.recipe_id ?? null, item.recipe_version_id ?? null,
      item.name_snapshot, item.variant_name_snapshot ?? null,
      item.flavor_name_snapshot ?? null,
      item.size_label_snapshot ?? null,
      item.description_snapshot ?? null, item.customization ?? null,
      item.notes ?? null, item.commercial_unit,
      String(item.quantity),
      completed ? String(item.quantity) : "0",
      item.recipe_scale_factor, item.recipe_yield_qty,
      item.variant_yield_qty, desired.recipeBatches,
      desired.estimatedActiveMinutes,
      desired.estimatedPassiveMinutes, desired.groupingKey,
      desired.dueAt?.toISOString() ?? null, desired.plannedDate,
      desired.priorityScore, opts.manualPriorityAdjustment,
      desired.warnings,
      startedKnown ? opts.now.toISOString() : null,
      started && !startedKnown,
      completed
        ? (order.delivered_at
          ? iso(order.delivered_at) : opts.now.toISOString())
        : null,
      ctx.userId])).rows[0] as any;
  await insertProductionEventTx(tx, ctx, row.id, "gerada",
    null, desired.status, {
      summary: {
        source: opts.source, revision, mode: desired.mode,
        qtyRequired: Number(item.quantity),
        commercialUnit: item.commercial_unit,
        recipeBatches: desired.recipeBatches,
        plannedDate: desired.plannedDate,
        dueAt: desired.dueAt?.toISOString() ?? null,
        warnings: desired.warnings,
        startedUnknown: started && !startedKnown,
        historical: completed && opts.source === "sincronizacao",
      },
    });
  return row;
}

const OPEN_DEMAND_STATUSES = [
  "pendente", "planejada", "em_producao",
  "parcialmente_concluida", "bloqueada",
];

/**
 * Reconcilia as demandas de uma encomenda (ou de todas as
 * confirmadas/em produção/prontas/entregues + as que têm demanda
 * vigente para cancelar resíduo). Idempotente e sem efeito em
 * estoque. Chamado na mesma transação de confirmar/pagar/editar/
 * cancelar e pela sincronização/backfill explícita.
 */
export async function syncProductionDemandsTx(
  tx: Tx, ctx: Ctx,
  opts: {
    now: Date; source: string; salesOrderId?: string | null;
    onlyOrdersWithCurrentDemands?: boolean;
    reason?: string | null;
  },
): Promise<ProductionSyncResult> {
  const result = emptySync();
  const settings = await productionSettingsTx(tx, ctx);
  const timezone = await companyTimezoneTx(tx, ctx);
  const capacityDays = await capacityDaysMapTx(tx, ctx);

  let orders: any[];
  if (opts.salesOrderId) {
    orders = (await tx.query(
      `select * from ${readSource(ctx, "sales_orders")}
       where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, opts.salesOrderId])).rows as any[];
  } else if (opts.onlyOrdersWithCurrentDemands) {
    orders = (await tx.query(
      `select o.* from ${readSource(ctx, "sales_orders")} o
       where o.company_id=$1 and o.deleted_at is null
         and exists (select 1 from public.production_demands d
           where d.company_id=o.company_id
             and d.sales_order_id=o.id and d.is_current)
       order by o.scheduled_start_at nulls last, o.created_at`,
      [ctx.companyId])).rows as any[];
  } else {
    orders = (await tx.query(
      `select o.* from ${readSource(ctx, "sales_orders")} o
       where o.company_id=$1 and o.deleted_at is null
         and o.document_kind='encomenda'
         and (o.status in ('confirmado','em_producao','pronto',
                'entregue')
           or exists (select 1 from public.production_demands d
             where d.company_id=o.company_id
               and d.sales_order_id=o.id and d.is_current))
       order by o.scheduled_start_at nulls last, o.created_at`,
      [ctx.companyId])).rows as any[];
  }

  for (const order of orders) {
    result.ordersProcessed++;
    const items = (await tx.query(
      `select i.*, p.product_type,
         rv.prep_minutes, rv.oven_minutes, rv.rest_minutes,
         rv.labor_minutes
       from ${readSource(ctx, "sales_order_items")} i
       left join public.products p
         on p.company_id=i.company_id and p.id=i.product_id
       left join public.recipe_versions_operational rv
         on rv.company_id=i.company_id and rv.recipe_id=i.recipe_id
           and rv.id=i.recipe_version_id
       where i.company_id=$1 and i.sales_order_id=$2
         and i.deleted_at is null
       order by i.sort_order, i.created_at`,
      [ctx.companyId, order.id])).rows as any[];
    const currentRows = (await tx.query(
      `select * from public.production_demands
       where company_id=$1 and sales_order_id=$2 and is_current`,
      [ctx.companyId, order.id])).rows as any[];
    const currentByItem = new Map(
      currentRows.map((d) => [d.sales_order_item_id, d]));
    const eligible = demandStatusForOrderStatus(
      order.status, "x") !== null;
    const desiredByItem = new Map<string, DesiredDemand>();

    if (eligible) {
      for (const item of items) {
        const desired = desiredForItem(order, item, settings,
          timezone, capacityDays, opts.now);
        if (!desired) {
          result.skippedNonProducible++;
          continue;
        }
        desiredByItem.set(item.id, desired);
        for (const code of desired.warnings) {
          result.warnings.push({
            salesOrderId: order.id, salesOrderItemId: item.id,
            code,
            message: PRODUCTION_WARNING_LABEL[code] ?? code,
          });
        }
      }
    }

    for (const [itemId, desired] of desiredByItem) {
      const existing = currentByItem.get(itemId);
      if (!existing) {
        const maxRevision = Number((await tx.query(
          `select coalesce(max(demand_revision),0)::int as max_rev
           from public.production_demands
           where company_id=$1 and sales_order_item_id=$2`,
          [ctx.companyId, itemId])).rows[0]?.max_rev ?? 0);
        const created = await insertDemandTx(tx, ctx, order,
          desired, maxRevision + 1, {
            now: opts.now, source: opts.source, isCurrent: true,
            manualPriorityAdjustment: 0,
          });
        result.created++;
        result.demandIds.push(created.id);
        currentByItem.set(itemId, created);
        continue;
      }
      result.demandIds.push(existing.id);

      if (existing.source_fingerprint !== desired.fingerprint) {
        if (["pendente", "planejada", "bloqueada"]
          .includes(existing.status)) {
          // Conteúdo mudou antes do início: revisão nova substitui
          // a vigente, histórico preservado (plano §3.8).
          const created = await insertDemandTx(tx, ctx, order,
            desired, existing.demand_revision + 1, {
              now: opts.now, source: opts.source, isCurrent: false,
              manualPriorityAdjustment:
                existing.manual_priority_adjustment,
            });
          await cancelAllocationsForDemandTx(tx, ctx, existing.id, {
            now: opts.now, timezone,
            reason: "Demanda substituída por revisão nova.",
            source: opts.source, allocationStatus: "substituida",
          });
          await tx.query(
            `update public.production_demands
             set status='substituida', is_current=false,
                 qty_allocated=qty_completed_good,
                 superseded_by_id=$3, version=version+1,
                 updated_by=$4
             where company_id=$1 and id=$2 and version=$5`,
            [ctx.companyId, existing.id, created.id, ctx.userId,
              existing.version]);
          await insertProductionEventTx(tx, ctx, existing.id,
            "substituida", existing.status, "substituida", {
              reason: opts.reason ?? null,
              summary: { source: opts.source,
                supersededById: created.id,
                revision: created.demand_revision },
            });
          await tx.query(
            `update public.production_demands
             set is_current=true, version=version+1, updated_by=$3
             where company_id=$1 and id=$2 and version=$4`,
            [ctx.companyId, created.id, ctx.userId,
              created.version]);
          result.created++;
          result.superseded++;
          result.demandIds.push(created.id);
          currentByItem.set(itemId, created);
          continue;
        }
        // Iniciada/concluída não é reescrita: divergência visível.
        result.conflicts++;
        result.warnings.push({
          salesOrderId: order.id, salesOrderItemId: itemId,
          code: "divergencia_apos_inicio",
          message: PRODUCTION_WARNING_LABEL
            .divergencia_apos_inicio,
        });
        if (OPEN_DEMAND_STATUSES.includes(existing.status)
          && !(existing.warnings ?? [])
            .includes("divergencia_apos_inicio")) {
          await tx.query(
            `update public.production_demands
             set warnings=array_append(warnings,
                   'divergencia_apos_inicio'),
                 version=version+1, updated_by=$3
             where company_id=$1 and id=$2 and version=$4`,
            [ctx.companyId, existing.id, ctx.userId,
              existing.version]);
          await insertProductionEventTx(tx, ctx, existing.id,
            "sincronizada", existing.status, existing.status, {
              summary: { source: opts.source,
                warning: "divergencia_apos_inicio" },
            });
          result.updated++;
        } else {
          result.unchanged++;
        }
        continue;
      }

      // Demanda concluída é histórico imutável: mudar configuração/
      // calendário não reagenda o que já foi produzido.
      if (existing.status === "concluida") {
        result.unchanged++;
        continue;
      }
      // Mesmo conteúdo: reagenda/reprioriza/reflete o estado da
      // encomenda sem duplicar (retry cai aqui e não muda nada).
      const started = ["em_producao", "parcialmente_concluida"]
        .includes(existing.status);
      let nextStatus = existing.status as string;
      if (desired.status === "concluida"
        && OPEN_DEMAND_STATUSES.includes(existing.status)) {
        nextStatus = "concluida";
      } else if (desired.status === "em_producao"
        && ["pendente", "planejada", "bloqueada"]
          .includes(existing.status)) {
        nextStatus = "em_producao";
      } else if (order.status === "confirmado"
        && ["pendente", "planejada"].includes(existing.status)) {
        nextStatus = desired.status;
      }
      const warnings = [...desired.warnings];
      let dueAt = desired.dueAt;
      let plannedDate = desired.plannedDate;
      if (started && nextStatus !== "concluida"
        && iso(existing.due_at)
          !== (desired.dueAt?.toISOString() ?? null)) {
        // Data mudou depois do início: não move sozinho (§3.8).
        dueAt = existing.due_at ? new Date(existing.due_at) : null;
        plannedDate = dateOnly(existing.planned_date);
        warnings.push("data_alterada_apos_inicio");
        result.warnings.push({
          salesOrderId: order.id, salesOrderItemId: itemId,
          code: "data_alterada_apos_inicio",
          message: PRODUCTION_WARNING_LABEL
            .data_alterada_apos_inicio,
        });
      }
      if ((existing.warnings ?? [])
        .includes("divergencia_apos_inicio")) {
        warnings.push("divergencia_apos_inicio");
      }
      const uniqueWarnings = [...new Set(warnings)].sort();
      const existingWarnings = [...(existing.warnings ?? [])].sort();
      const completing = nextStatus === "concluida"
        && existing.status !== "concluida";
      const starting = nextStatus === "em_producao"
        && existing.status !== "em_producao";
      const changed = nextStatus !== existing.status
        || iso(existing.due_at) !== (dueAt?.toISOString() ?? null)
        || dateOnly(existing.planned_date) !== plannedDate
        || existing.priority_score !== desired.priorityScore
        || JSON.stringify(existingWarnings)
          !== JSON.stringify(uniqueWarnings)
        || (existing.notes_snapshot ?? null)
          !== (desired.item.notes ?? null);
      if (!changed) {
        result.unchanged++;
        continue;
      }
      const startedKnown = starting
        && opts.source === "iniciar_producao";
      await tx.query(
        `update public.production_demands
         set status=$3, due_at=$4, planned_date=$5,
             priority_score=$6, warnings=$7, notes_snapshot=$8,
             estimated_active_minutes=$9,
             estimated_passive_minutes=$10,
             qty_completed_good = case when $11
               then qty_required else qty_completed_good end,
             qty_allocated = case when $11
               then qty_required else qty_allocated end,
             started_at = case when $12 then $13::timestamptz
               else started_at end,
             started_unknown = case
               when $12 then false
               when $14 then true
               else started_unknown end,
             completed_at = case when $11
               then coalesce(completed_at, $15::timestamptz)
               else completed_at end,
             version=version+1, updated_by=$16
         where company_id=$1 and id=$2 and version=$17`,
        [ctx.companyId, existing.id, nextStatus,
          dueAt?.toISOString() ?? null, plannedDate,
          desired.priorityScore, uniqueWarnings,
          desired.item.notes ?? null,
          desired.estimatedActiveMinutes,
          desired.estimatedPassiveMinutes, completing,
          startedKnown, opts.now.toISOString(),
          starting && !startedKnown,
          order.delivered_at
            ? iso(order.delivered_at) : opts.now.toISOString(),
          ctx.userId, existing.version]);
      const eventType = completing ? "concluida"
        : starting ? "iniciada"
        : dateOnly(existing.planned_date) !== plannedDate
          || iso(existing.due_at) !== (dueAt?.toISOString() ?? null)
          ? "reagendada" : "sincronizada";
      await insertProductionEventTx(tx, ctx, existing.id, eventType,
        existing.status, nextStatus, {
          reason: opts.reason ?? null,
          summary: {
            source: opts.source,
            plannedDate, dueAt: dueAt?.toISOString() ?? null,
            priorityScore: desired.priorityScore,
            warnings: uniqueWarnings,
            startedUnknown: starting && !startedKnown,
          },
        });
      await reconcileOrdersForDemandTx(tx, ctx, existing.id, {
        now: opts.now, timezone, source: opts.source,
        reason: opts.reason ?? null,
        mode: completing ? "complete"
          : starting ? "start" : "reschedule",
      });
      result.updated++;
    }

    // Demanda vigente sem item desejado: item removido, virou
    // revenda/acabado, ou encomenda voltou a aguardar sinal/
    // cancelou. Concluída fica como histórico; iniciada só cancela
    // com a encomenda cancelada (decisão já tomada nela).
    for (const existing of currentRows) {
      if (desiredByItem.has(existing.sales_order_item_id)) continue;
      if (existing.status === "concluida") {
        if (order.status === "cancelado") {
          // Cancelar depois de pronta: insumos não voltam e o
          // produto acabado precisa de disposição explícita.
          const marked = (await tx.query(
            `update public.production_orders o
             set disposition_status='pendente',
                 warnings=array(select distinct unnest(
                   o.warnings || array['disposicao_pendente'])),
                 version=o.version+1, updated_by=$3
             where o.company_id=$1
               and o.disposition_status='nenhuma'
               and exists (
                 select 1
                 from public.production_order_allocations a
                 where a.company_id=o.company_id
                   and a.production_order_id=o.id
                   and a.demand_id=$2)
             returning o.id`,
            [ctx.companyId, existing.id, ctx.userId])).rows as any[];
          for (const row of marked) {
            await insertProductionOrderEventTx(tx, ctx, row.id,
              "disposicao_pendente", "concluida", "concluida", {
                reason: opts.reason
                  ?? "Encomenda cancelada depois de pronta.",
                summary: { source: opts.source,
                  dispositionPending: true },
                demandIds: [existing.id],
              });
          }
          if (marked.length > 0) result.updated++;
          else result.unchanged++;
        } else {
          result.unchanged++;
        }
        continue;
      }
      const started = ["em_producao", "parcialmente_concluida"]
        .includes(existing.status);
      if (started && order.status !== "cancelado") {
        result.conflicts++;
        result.warnings.push({
          salesOrderId: order.id,
          salesOrderItemId: existing.sales_order_item_id,
          code: "divergencia_apos_inicio",
          message: PRODUCTION_WARNING_LABEL
            .divergencia_apos_inicio,
        });
        continue;
      }
      const reason = opts.reason
        ?? (order.status === "cancelado"
          ? "Encomenda cancelada."
          : order.status === "aguardando_sinal"
            ? "Encomenda voltou a aguardar sinal."
            : "Item removido ou não mais produzível.");
      await cancelAllocationsForDemandTx(tx, ctx, existing.id, {
        now: opts.now, timezone, reason, source: opts.source,
      });
      await tx.query(
        `update public.production_demands
         set status='cancelada', is_current=false,
             qty_allocated=qty_completed_good,
             qty_cancelled = qty_required - qty_completed_good,
             cancel_reason=$3, cancelled_at=$4,
             version=version+1, updated_by=$5
         where company_id=$1 and id=$2 and version=$6`,
        [ctx.companyId, existing.id, reason,
          opts.now.toISOString(), ctx.userId, existing.version]);
      await insertProductionEventTx(tx, ctx, existing.id,
        "cancelada", existing.status, "cancelada", {
          reason,
          summary: { source: opts.source,
            orderStatus: order.status },
        });
      result.cancelled++;
    }
  }

  if (result.created + result.updated + result.superseded
    + result.cancelled > 0) {
    await audit(tx, ctx, "sync", "production_demands", null, {
      source: opts.source,
      ordersProcessed: result.ordersProcessed,
      created: result.created, updated: result.updated,
      superseded: result.superseded, cancelled: result.cancelled,
      conflicts: result.conflicts,
    });
  }
  return result;
}

/** Sincronização/backfill explícita (member+; viewer não dispara). */
export async function syncProductionDemands(
  db: Database, ctx: Ctx,
  input: { salesOrderId?: string | null } = {},
  opts?: ProductionOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      if (input.salesOrderId) {
        const order = (await tx.query(
          `select id from public.sales_orders_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          [ctx.companyId, input.salesOrderId])).rows[0] as any;
        if (!order) throw new ApiError(404, "nao_encontrado");
      }
      const sync = await syncProductionDemandsTx(tx, ctx, {
        now, source: "sincronizacao",
        salesOrderId: input.salesOrderId ?? null,
      });
      return { sync, role };
    });
  } catch (e) { mapProductionDbError(e); }
}
