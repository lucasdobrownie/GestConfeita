/**
 * Repositório de configurações e metas de relatórios (Fase 8,
 * etapas 1–2; plano fase8 §3.8, §4.1, §4.4).
 *
 * - Empresa sempre do contexto do servidor; RLS vale em toda
 *   consulta (db.asUser) e o papel é conferido aqui também.
 * - Leitura de configurações não escreve: sem linha gravada, valem
 *   os padrões restritivos do domínio (member sem comercial/
 *   financeiro, viewer só operacional resumido).
 * - Escrita de configurações e metas é só owner/admin, auditada em
 *   audit_logs (só chaves/valores de configuração e da meta, nenhum
 *   dado de cliente).
 * - Listagem de metas respeita a sensibilidade da métrica: meta de
 *   faturamento/lucro/margem/caixa não vaza para quem não pode ver
 *   o bloco correspondente, nem o alvo nem a existência na lista.
 * - Meta ativa é única por empresa/métrica/período/vigência (índice
 *   parcial da migração 028) e vigências ativas sobrepostas da
 *   mesma métrica são recusadas aqui. Desativar é soft: o histórico
 *   da meta permanece.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  DEFAULT_ANALYTICS_SETTINGS, GOAL_METRICS, analyticsPermissions,
  goalMetricDefinition, isGoalMetricKey, validateAnalyticsSettings,
  validateGoalTarget,
  type AnalyticsPermissions, type AnalyticsSettings,
  type GoalMetricKey, type GoalPeriodKind,
} from "@/lib/domain/analytics";
import { ApiError } from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";

const iso = (v: unknown): string | null => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const dateOnly = (v: unknown): string | null => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10));

// ------------------------------------------------------- configurações

export type AnalyticsSettingsShape = AnalyticsSettings & {
  updatedAt: string | null;
  updatedBy: string | null;
};

function shapeSettings(r: any): AnalyticsSettingsShape {
  return {
    recurrenceWindowDays: Number(r.recurrence_window_days),
    inactivityWindowDays: Number(r.inactivity_window_days),
    staleStockWindowDays: Number(r.stale_stock_window_days),
    birthdayNoticeDays: Number(r.birthday_notice_days),
    memberCommercial: r.member_commercial,
    memberFinancial: r.member_financial,
    viewerOperational: r.viewer_operational,
    updatedAt: iso(r.updated_at),
    updatedBy: r.updated_by ?? null,
  };
}

async function settingsRowTx(tx: Tx, ctx: Ctx) {
  return (await tx.query(
    `select * from public.analytics_settings where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
}

/** Configurações vigentes (padrões se nunca gravadas) + permissão. */
export async function getAnalyticsSettings(db: Database, ctx: Ctx) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const row = await settingsRowTx(tx, ctx);
    const settings: AnalyticsSettingsShape = row
      ? shapeSettings(row)
      : { ...DEFAULT_ANALYTICS_SETTINGS, updatedAt: null,
          updatedBy: null };
    return {
      settings,
      isDefault: !row,
      role,
      permissions: analyticsPermissions(role, settings),
    };
  });
}

/**
 * Atualiza configurações (owner/admin). Aceita objeto completo ou
 * parcial: campos ausentes mantêm o valor vigente (ou o padrão).
 */
export async function updateAnalyticsSettings(
  db: Database, ctx: Ctx, input: Partial<AnalyticsSettings>,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const before = await settingsRowTx(tx, ctx);
      const current: AnalyticsSettings = before
        ? shapeSettings(before)
        : { ...DEFAULT_ANALYTICS_SETTINGS };
      const settings: AnalyticsSettings = {
        recurrenceWindowDays: input.recurrenceWindowDays
          ?? current.recurrenceWindowDays,
        inactivityWindowDays: input.inactivityWindowDays
          ?? current.inactivityWindowDays,
        staleStockWindowDays: input.staleStockWindowDays
          ?? current.staleStockWindowDays,
        birthdayNoticeDays: input.birthdayNoticeDays
          ?? current.birthdayNoticeDays,
        memberCommercial: input.memberCommercial
          ?? current.memberCommercial,
        memberFinancial: input.memberFinancial
          ?? current.memberFinancial,
        viewerOperational: input.viewerOperational
          ?? current.viewerOperational,
      };
      const error = validateAnalyticsSettings(settings);
      if (error) throw new ApiError(400, "configuracao_invalida", error);
      const row = (await tx.query(
        `insert into public.analytics_settings(
           company_id, recurrence_window_days, inactivity_window_days,
           stale_stock_window_days, birthday_notice_days,
           member_commercial, member_financial, viewer_operational,
           updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         on conflict (company_id) do update set
           recurrence_window_days=excluded.recurrence_window_days,
           inactivity_window_days=excluded.inactivity_window_days,
           stale_stock_window_days=excluded.stale_stock_window_days,
           birthday_notice_days=excluded.birthday_notice_days,
           member_commercial=excluded.member_commercial,
           member_financial=excluded.member_financial,
           viewer_operational=excluded.viewer_operational,
           updated_by=excluded.updated_by
         returning *`,
        [ctx.companyId, settings.recurrenceWindowDays,
          settings.inactivityWindowDays, settings.staleStockWindowDays,
          settings.birthdayNoticeDays, settings.memberCommercial,
          settings.memberFinancial, settings.viewerOperational,
          ctx.userId],
      )).rows[0] as any;
      const changed = (Object.keys(settings) as (keyof AnalyticsSettings)[])
        .filter((k) => settings[k] !== current[k]);
      await audit(tx, ctx, before ? "update" : "create",
        "analytics_settings", null, { changed, settings });
      return {
        settings: shapeSettings(row),
        isDefault: false,
        role,
        permissions: analyticsPermissions(role, settings),
      };
    });
  } catch (e) { mapAnalyticsDbError(e); }
}

// ---------------------------------------------------------------- metas

export interface AnalyticsGoalInput {
  metricKey: GoalMetricKey;
  targetValue: number;
  /** Padrão: o período de apuração da métrica. */
  periodKind?: GoalPeriodKind;
  startsOn?: string | null;
  endsOn?: string | null;
  isActive?: boolean;
}

export interface AnalyticsGoalUpdateInput {
  targetValue?: number;
  periodKind?: GoalPeriodKind;
  startsOn?: string | null;
  endsOn?: string | null;
  isActive?: boolean;
}

function shapeGoal(r: any) {
  const def = GOAL_METRICS[r.metric_key as GoalMetricKey];
  return {
    id: r.id,
    metricKey: r.metric_key as GoalMetricKey,
    label: def?.label ?? r.metric_key,
    direction: def?.direction ?? null,
    unit: def?.unit ?? null,
    sensitivity: def?.sensitivity ?? null,
    targetValue: Number(r.target_value),
    periodKind: r.period_kind as GoalPeriodKind,
    startsOn: dateOnly(r.starts_on),
    endsOn: dateOnly(r.ends_on),
    isActive: r.is_active,
    createdBy: r.created_by ?? null,
    updatedBy: r.updated_by ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}
export type AnalyticsGoalShape = ReturnType<typeof shapeGoal>;

function canSeeGoal(
  permissions: AnalyticsPermissions, metricKey: string,
): boolean {
  if (!isGoalMetricKey(metricKey)) return false;
  return permissions[GOAL_METRICS[metricKey].sensitivity];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateGoalInput(input: {
  metricKey: string;
  targetValue: number;
  periodKind: string;
  startsOn: string | null;
  endsOn: string | null;
}) {
  const def = (() => {
    try { return goalMetricDefinition(input.metricKey); }
    catch {
      throw new ApiError(400, "meta_metrica_invalida",
        `Métrica de meta desconhecida: ${input.metricKey}.`);
    }
  })();
  const targetError = validateGoalTarget(def.key, input.targetValue);
  if (targetError) throw new ApiError(400, "meta_alvo_invalido", targetError);
  // numeric(14,2) no banco: mais de 2 casas seria arredondado em
  // silêncio, então recusa aqui.
  if (Math.abs(input.targetValue * 100
      - Math.round(input.targetValue * 100)) > 1e-9) {
    throw new ApiError(400, "meta_alvo_invalido",
      "O valor-alvo da meta deve ter no máximo 2 casas decimais.");
  }
  if (!def.periodKinds.includes(input.periodKind as GoalPeriodKind)) {
    throw new ApiError(400, "meta_periodo_invalido",
      `A meta “${def.label}” é apurada por `
      + `${def.periodKinds.join(" ou ")}, não por ${input.periodKind}.`);
  }
  if ((input.startsOn === null) !== (input.endsOn === null)) {
    throw new ApiError(400, "meta_vigencia_invalida",
      "Vigência da meta exige data inicial e final, ou nenhuma.");
  }
  for (const [value, label] of [[input.startsOn, "inicial"],
    [input.endsOn, "final"]] as const) {
    if (value !== null && !DATE_RE.test(value)) {
      throw new ApiError(400, "meta_vigencia_invalida",
        `Data ${label} da vigência deve ser AAAA-MM-DD.`);
    }
  }
  if (input.startsOn && input.endsOn && input.endsOn < input.startsOn) {
    throw new ApiError(400, "meta_vigencia_invalida",
      "Data final da vigência não pode ser antes da inicial.");
  }
  return def;
}

/**
 * Recusa duas metas ativas da mesma métrica/período com vigências
 * sobrepostas (sem vigência = vale sempre, sobrepõe qualquer uma).
 * A unicidade da mesma vigência também é garantida pelo índice.
 */
async function assertNoOverlappingGoalTx(
  tx: Tx, ctx: Ctx,
  goal: { metricKey: string; periodKind: string;
    startsOn: string | null; endsOn: string | null },
  excludeId: string | null,
) {
  const clash = (await tx.query(
    `select id from public.analytics_goals
     where company_id=$1 and metric_key=$2 and period_kind=$3
       and is_active
       and ($4::uuid is null or id <> $4)
       and coalesce(starts_on, '-infinity'::date)
             <= coalesce($6::date, 'infinity'::date)
       and coalesce(ends_on, 'infinity'::date)
             >= coalesce($5::date, '-infinity'::date)
     limit 1`,
    [ctx.companyId, goal.metricKey, goal.periodKind, excludeId,
      goal.startsOn, goal.endsOn])).rows[0];
  if (clash) {
    throw new ApiError(409, "meta_duplicada",
      "Já existe meta ativa desta métrica com vigência sobreposta; "
      + "edite ou desative a existente.");
  }
}

/**
 * Metas visíveis ao papel (sensibilidade da métrica). Por padrão só
 * as ativas; `includeInactive` traz também as desativadas (tela de
 * configuração de owner/admin).
 */
export async function listAnalyticsGoals(
  db: Database, ctx: Ctx,
  opts: { includeInactive?: boolean } = {},
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const row = await settingsRowTx(tx, ctx);
    const settings = row ? shapeSettings(row)
      : DEFAULT_ANALYTICS_SETTINGS;
    const permissions = analyticsPermissions(role, settings);
    const rows = (await tx.query(
      `select * from public.analytics_goals
       where company_id=$1 ${opts.includeInactive ? "" : "and is_active"}
       order by metric_key, starts_on nulls first, created_at`,
      [ctx.companyId])).rows as any[];
    return {
      items: rows
        .filter((r) => canSeeGoal(permissions, r.metric_key))
        .map(shapeGoal),
      role,
      permissions,
    };
  });
}

export async function createAnalyticsGoal(
  db: Database, ctx: Ctx, input: AnalyticsGoalInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const def = (() => {
        try { return goalMetricDefinition(input.metricKey); }
        catch {
          throw new ApiError(400, "meta_metrica_invalida",
            `Métrica de meta desconhecida: ${String(input.metricKey)}.`);
        }
      })();
      const goal = {
        metricKey: def.key,
        targetValue: input.targetValue,
        periodKind: input.periodKind ?? def.periodKinds[0],
        startsOn: input.startsOn ?? null,
        endsOn: input.endsOn ?? null,
        isActive: input.isActive ?? true,
      };
      validateGoalInput(goal);
      if (goal.isActive) {
        await assertNoOverlappingGoalTx(tx, ctx, goal, null);
      }
      const row = (await tx.query(
        `insert into public.analytics_goals(
           company_id, metric_key, target_value, period_kind,
           starts_on, ends_on, is_active, created_by, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$8) returning *`,
        [ctx.companyId, goal.metricKey, goal.targetValue,
          goal.periodKind, goal.startsOn, goal.endsOn, goal.isActive,
          ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "create", "analytics_goals", row.id, {
        metricKey: goal.metricKey, targetValue: goal.targetValue,
        periodKind: goal.periodKind, startsOn: goal.startsOn,
        endsOn: goal.endsOn, isActive: goal.isActive,
      });
      return shapeGoal(row);
    });
  } catch (e) { mapAnalyticsDbError(e); }
}

/**
 * Edita alvo/período/vigência/ativo de uma meta (owner/admin). A
 * métrica é imutável: trocar de métrica é desativar e criar outra,
 * para o histórico não mudar de significado.
 */
export async function updateAnalyticsGoal(
  db: Database, ctx: Ctx, id: string,
  input: AnalyticsGoalUpdateInput & { metricKey?: string },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const existing = (await tx.query(
        `select * from public.analytics_goals
         where company_id=$1 and id=$2`,
        [ctx.companyId, id])).rows[0] as any;
      if (!existing) throw new ApiError(404, "nao_encontrado");
      if (input.metricKey !== undefined
        && input.metricKey !== existing.metric_key) {
        throw new ApiError(400, "meta_metrica_imutavel",
          "A métrica da meta não muda; desative esta e crie outra.");
      }
      const goal = {
        metricKey: existing.metric_key as GoalMetricKey,
        targetValue: input.targetValue ?? Number(existing.target_value),
        periodKind: input.periodKind ?? existing.period_kind,
        startsOn: input.startsOn !== undefined
          ? input.startsOn : dateOnly(existing.starts_on),
        endsOn: input.endsOn !== undefined
          ? input.endsOn : dateOnly(existing.ends_on),
        isActive: input.isActive ?? existing.is_active,
      };
      validateGoalInput(goal);
      if (goal.isActive) {
        await assertNoOverlappingGoalTx(tx, ctx, goal, id);
      }
      const row = (await tx.query(
        `update public.analytics_goals
         set target_value=$3, period_kind=$4, starts_on=$5,
             ends_on=$6, is_active=$7, updated_by=$8
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, id, goal.targetValue, goal.periodKind,
          goal.startsOn, goal.endsOn, goal.isActive, ctx.userId],
      )).rows[0] as any;
      await audit(tx, ctx, "update", "analytics_goals", id, {
        metricKey: goal.metricKey, targetValue: goal.targetValue,
        periodKind: goal.periodKind, startsOn: goal.startsOn,
        endsOn: goal.endsOn, isActive: goal.isActive,
      });
      return shapeGoal(row);
    });
  } catch (e) { mapAnalyticsDbError(e); }
}

/** Desativa a meta (soft, owner/admin, auditado). Idempotente. */
export async function deactivateAnalyticsGoal(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const existing = (await tx.query(
        `select * from public.analytics_goals
         where company_id=$1 and id=$2`,
        [ctx.companyId, id])).rows[0] as any;
      if (!existing) throw new ApiError(404, "nao_encontrado");
      if (!existing.is_active) return shapeGoal(existing);
      const row = (await tx.query(
        `update public.analytics_goals
         set is_active=false, updated_by=$3
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, id, ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "deactivate", "analytics_goals", id, {
        metricKey: existing.metric_key,
        targetValue: Number(existing.target_value),
      });
      return shapeGoal(row);
    });
  } catch (e) { mapAnalyticsDbError(e); }
}

function mapAnalyticsDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/analytics_goals_active_uq/.test(msg)) {
    throw new ApiError(409, "meta_duplicada",
      "Já existe meta ativa desta métrica com a mesma vigência.");
  }
  mapDbError(e);
}
