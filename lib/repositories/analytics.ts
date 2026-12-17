/**
 * Relatórios e indicadores (Fase 8) — orquestrador.
 *
 * Junta comercial/clientes e operações/financeiro sobre o mesmo
 * período/fuso/permissões, sem criar segunda verdade: faturamento,
 * caixa, lucro e margem vêm da Fase 7 pelos repositórios de
 * analytics. Permissão sensível é resolvida no servidor a partir do
 * papel + analytics_settings e aplicada antes de consultar valor
 * monetário (decisão do usuário: restrito a owner/admin por padrão,
 * liberação opcional para member; viewer só operacional resumido).
 * CSV é gerado da mesma estrutura da tela, com as mesmas permissões.
 */
import type { Database } from "@/lib/db/client";
import { roleOf, type Ctx } from "@/lib/repositories";
import {
  AnalyticsError, GOAL_METRICS, analyticsPermissions,
  goalProgress, isGoalMetricKey, resolveAnalyticsPeriod,
  type AnalyticsPeriodKey,
} from "@/lib/domain/analytics";
import { dateInTimezone } from "@/lib/domain/finance-reports";
import { ApiError } from "@/lib/validation";
import { commercialAnalytics }
  from "@/lib/repositories/analytics-commercial";
import { operationsAnalytics }
  from "@/lib/repositories/analytics-operations";
import {
  createAnalyticsGoal as createGoalRaw,
  deactivateAnalyticsGoal as deactivateGoalRaw,
  getAnalyticsSettings as getSettingsRaw,
  listAnalyticsGoals as listGoalsRaw,
  updateAnalyticsGoal as updateGoalRaw,
  updateAnalyticsSettings as updateSettingsRaw,
} from "@/lib/repositories/analytics-settings";

export interface AnalyticsOpts { now?: Date }

const SECTIONS = [
  "visao-geral", "vendas", "produtos", "clientes", "producao",
  "estoque", "compras", "financeiro", "metas",
] as const;
type Section = (typeof SECTIONS)[number];

const SECTION_TITLE: Record<Section, string> = {
  "visao-geral": "Visão geral",
  vendas: "Vendas e encomendas",
  produtos: "Produtos e categorias",
  clientes: "Clientes",
  producao: "Produção",
  estoque: "Estoque",
  compras: "Compras e fornecedores",
  financeiro: "Financeiro resumido",
  metas: "Metas e alertas",
};

/** Chaves de card/tabela/série por seção (prefixos e exatas). */
const SECTION_KEYS: Record<Exclude<Section, "visao-geral" | "metas">,
  string[]> = {
  vendas: [
    "faturamento_entregue", "ticket_medio_entregue",
    "encomendas_entregues", "encomendas_confirmadas",
    "valor_confirmado", "ticket_medio_confirmado",
    "orcamentos_emitidos", "conversao_orcamentos",
    "cancelamentos", "pontualidade", "atraso_mediano",
    "desconto_concedido", "pedidos_loja_", "faturamento_loja",
    "status_agora", "vendas_origem", "orcamentos_coorte",
    "entregas_periodo",
  ],
  produtos: [
    "produtos_quantidade", "categorias", "produtos_sem_venda",
    "revisoes_preco",
  ],
  clientes: [
    "clientes_novos", "clientes_primeira_compra", "clientes_ativos",
    "clientes_recorrentes", "clientes_inativos",
    "aniversarios_proximos", "clientes_origem", "clientes_valor",
  ],
  producao: ["producao_"],
  estoque: ["estoque_"],
  compras: ["compras_"],
  financeiro: ["fin_"],
};

function inSection(section: Section, key: string): boolean {
  if (section === "visao-geral" || section === "metas") return true;
  return SECTION_KEYS[section].some((k) =>
    k.endsWith("_") ? key.startsWith(k) : key.startsWith(k));
}

function normalizePeriodKey(raw?: string): AnalyticsPeriodKey
  | undefined {
  if (!raw) return undefined;
  const key = raw.replace("-", "_");
  if (["hoje", "7dias", "mes", "mes_anterior", "personalizado"]
    .includes(key)) return key as AnalyticsPeriodKey;
  throw new ApiError(400, "periodo_invalido",
    `Período desconhecido: ${raw}.`);
}

async function contextOf(db: Database, ctx: Ctx, now: Date) {
  const base = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const row = (await tx.query(
      `select app.company_timezone($1) as timezone`,
      [ctx.companyId])).rows[0] as any;
    return { role, timezone: String(row?.timezone
      ?? "America/Recife") };
  });
  const { settings } = await getSettingsRaw(db, ctx);
  const permissions = analyticsPermissions(base.role, settings);
  const today = dateInTimezone(now, base.timezone);
  return { ...base, settings, permissions, today };
}

function goalActual(
  metricKey: string, cards: any[], tables: any[],
): { actual: number | null; note?: string } {
  const card = (key: string) =>
    cards.find((c) => c.key === key)?.value ?? null;
  switch (metricKey) {
    case "faturamento_mensal": {
      const v = card("faturamento_entregue");
      return { actual: v === null ? null : v / 100 };
    }
    case "encomendas_entregues_mes":
      return { actual: card("encomendas_entregues") };
    case "ticket_medio_mensal": {
      const v = card("ticket_medio_entregue");
      return { actual: v === null ? null : v / 100 };
    }
    case "margem_contribuicao_pct":
      // Margem de lucro do período (Fase 7) como realizado rotulado;
      // contribuição por encomenda fica no relatório financeiro.
      return { actual: card("fin_margem_lucro"),
        note: "Realizado pela margem de lucro do período (Fase 7)." };
    case "lucro_mensal": {
      const v = card("fin_lucro");
      return { actual: v === null ? null : v / 100 };
    }
    case "perda_producao_pct_max": {
      const table = tables.find((t) =>
        t.key === "producao_boa_perdida_unidade");
      const rows = table?.rows ?? [];
      if (rows.length !== 1) {
        return { actual: null, note: rows.length === 0
          ? "Sem produção concluída no período."
          : "Perda em mais de uma unidade: veja o detalhe por "
            + "unidade, sem somar unidades diferentes." };
      }
      const boa = Number(rows[0].boa ?? 0);
      const perdida = Number(rows[0].perdida ?? 0);
      return { actual: boa + perdida > 0
        ? (perdida / (boa + perdida)) * 100 : null };
    }
    case "rupturas_max":
      return { actual: card("estoque_ruptura") };
    case "caixa_minimo": {
      const v = card("fin_saldo_atual");
      return { actual: v === null ? null : v / 100 };
    }
    case "clientes_recorrentes_90d":
      return { actual: card("clientes_recorrentes") };
    default:
      return { actual: null };
  }
}

async function build(
  db: Database, ctx: Ctx,
  query: Record<string, string>, opts: AnalyticsOpts | undefined,
  dashboard: boolean,
) {
  const now = opts?.now ?? new Date();
  const sectionRaw = query.section ?? "visao-geral";
  if (!(SECTIONS as readonly string[]).includes(sectionRaw)) {
    throw new ApiError(400, "secao_invalida",
      `Seção desconhecida: ${sectionRaw}.`);
  }
  const section = sectionRaw as Section;
  const { role, timezone, settings, permissions, today } =
    await contextOf(db, ctx, now);
  let period;
  try {
    period = resolveAnalyticsPeriod({
      period: normalizePeriodKey(query.period),
      from: query.from ?? null,
      to: query.to ?? null,
      compare: query.compare === undefined
        ? true : !["0", "false"].includes(query.compare),
    }, today);
  } catch (e) {
    if (e instanceof AnalyticsError) {
      throw new ApiError(e.status, e.code, e.message);
    }
    throw e;
  }
  const range = { from: period.from, to: period.to };
  const comparison = period.comparison
    ? { from: period.comparison.from, to: period.comparison.to }
    : null;
  const warnings: string[] = [];
  let cards: any[] = [];
  let tables: any[] = [];
  let series: any[] = [];
  let attention: any[] = [];

  if (!permissions.operational) {
    warnings.push("Painel operacional desativado para o seu papel "
      + "nas configurações de relatórios.");
  } else {
    const [commercial, operations] = await Promise.all([
      commercialAnalytics(db, ctx, {
        range, comparison, timezone, now,
        permissions: {
          commercial: permissions.commercial,
          financial: permissions.financial,
          customerNames: permissions.customerNames,
        },
        filters: {
          categoryId: query.categoryId || undefined,
          productId: query.productId || undefined,
          customerId: query.customerId || undefined,
          status: query.status || undefined,
        },
        settings: {
          recurrenceDays: settings.recurrenceWindowDays,
          inactiveDays: settings.inactivityWindowDays,
          birthdayDays: settings.birthdayNoticeDays,
        },
      }),
      operationsAnalytics(db, ctx, {
        range, comparison, timezone, now,
        permissions: {
          commercial: permissions.commercial,
          financial: permissions.financial,
          customerNames: permissions.customerNames,
        },
        filters: { supplierId: query.supplierId || undefined },
        settings: { staleDays: settings.staleStockWindowDays },
      }),
    ]);
    cards = [...commercial.cards, ...operations.cards];
    tables = [...commercial.tables, ...operations.tables];
    series = [...commercial.series, ...operations.series];
    attention = [...commercial.attention, ...operations.attention];
    warnings.push(...commercial.warnings, ...operations.warnings);
  }

  // Metas com realizado da mesma fonte dos indicadores.
  const { items: goalItems } = await listGoalsRaw(db, ctx);
  const elapsed = (() => {
    const fromMs = Date.parse(`${period.from}T00:00:00Z`);
    const toMs = Date.parse(`${period.to}T00:00:00Z`);
    const todayMs = Date.parse(`${today}T00:00:00Z`);
    if (toMs <= fromMs) return 1;
    return Math.min(1, Math.max(0,
      (todayMs - fromMs) / (toMs - fromMs)));
  })();
  const goals = goalItems.map((g: any) => {
    const def = isGoalMetricKey(g.metricKey)
      ? GOAL_METRICS[g.metricKey as keyof typeof GOAL_METRICS] : null;
    const { actual, note } = goalActual(g.metricKey, cards, tables);
    const progress = def
      ? goalProgress(g.metricKey, g.targetValue, actual, elapsed)
      : { progress: null, state: "sem_base", paceTarget: null,
          remaining: null };
    const money = def?.unit === "reais";
    return {
      id: g.id, metricKey: g.metricKey, label: g.label,
      // UI trabalha money em centavos; domínio guarda reais.
      targetValue: money ? Math.round(g.targetValue * 100)
        : g.targetValue,
      actualValue: actual === null ? null
        : money ? Math.round(actual * 100) : actual,
      progress: progress.progress, state: progress.state,
      detail: note ?? (actual === null
        ? "Realizado ainda sem base no período." : undefined),
    };
  });

  const alerts = attention
    .filter((a) => a.count > 0)
    .map((a) => ({
      key: a.key, label: a.label, detail: a.detail,
      href: a.href, severity: a.severity,
    }));

  if (!dashboard && section !== "visao-geral") {
    if (section === "metas") {
      cards = []; tables = []; series = [];
    } else {
      cards = cards.filter((c) => inSection(section, c.key));
      tables = tables.filter((t) => inSection(section, t.key));
      series = series.filter((s) => inSection(section, s.key));
    }
  }
  if (dashboard) {
    // Painel: cartões principais + atenção + metas; tabelas top
    // ficam nos relatórios detalhados.
    const main = [
      "faturamento_entregue", "encomendas_entregues",
      "pedidos_loja_entregues", "faturamento_loja",
      "ticket_medio_entregue", "valor_confirmado",
      "conversao_orcamentos", "fin_lucro", "fin_saldo_atual",
      "producao_concluidas_periodo", "estoque_ruptura",
      "estoque_abaixo_minimo", "clientes_recorrentes",
    ];
    const picked = cards.filter((c) => main.includes(c.key));
    cards = picked.length ? picked : cards.slice(0, 8);
    tables = tables.filter((t) =>
      ["produtos_quantidade", "status_agora",
        "producao_status_agora"].includes(t.key)).slice(0, 3);
  }

  return {
    meta: {
      title: dashboard ? "Painel" : SECTION_TITLE[section],
      section,
      periodLabel: period.label,
      comparisonLabel: period.comparison?.label ?? null,
      period: range,
      comparison,
      timezone,
      asOf: now.toISOString(),
      role,
      permissions,
      filters: {
        period: query.period ?? "mes",
        from: query.from ?? null, to: query.to ?? null,
        compare: query.compare ?? "1",
        categoryId: query.categoryId ?? null,
        productId: query.productId ?? null,
        customerId: query.customerId ?? null,
        supplierId: query.supplierId ?? null,
        status: query.status ?? null,
      },
      warnings: [...new Set(warnings)],
    },
    attention, cards, series, tables, goals, alerts,
  };
}

export async function getAnalyticsDashboard(
  db: Database, ctx: Ctx, query: Record<string, string> = {},
  opts?: AnalyticsOpts,
) {
  return build(db, ctx, { ...query, section: "visao-geral" },
    opts, true);
}

export async function getAnalyticsReport(
  db: Database, ctx: Ctx, query: Record<string, string> = {},
  opts?: AnalyticsOpts,
) {
  return build(db, ctx, query, opts, false);
}

// ------------------------------------------------------------- CSV
const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const fmtValue = (value: any, format?: string) => {
  if (value === null || value === undefined) return "";
  if (format === "money") {
    return (Number(value) / 100).toFixed(2).replace(".", ",");
  }
  if (format === "percent" || format === "number") {
    return String(value).replace(".", ",");
  }
  return String(value);
};

export async function getAnalyticsCsv(
  db: Database, ctx: Ctx, query: Record<string, string> = {},
  opts?: AnalyticsOpts,
) {
  const report = await getAnalyticsReport(db, ctx, query, opts);
  const lines: string[] = [];
  const push = (row: unknown[]) =>
    lines.push(row.map(csvCell).join(";"));
  push(["Relatório", report.meta.title]);
  push(["Período", report.meta.periodLabel]);
  push(["Comparação", report.meta.comparisonLabel ?? "sem comparação"]);
  push(["Fuso", report.meta.timezone]);
  push(["Gerado em", report.meta.asOf]);
  push(["Papel", report.meta.role]);
  for (const w of report.meta.warnings) push(["Aviso", w]);
  push([]);
  push(["Indicador", "Valor", "Comparação (diferença)",
    "Comparação (%)", "Detalhe", "Como é calculado", "Fonte",
    "Cobertura"]);
  for (const c of report.cards) {
    push([c.label, fmtValue(c.value, c.format),
      c.comparison ? fmtValue(c.comparison.delta, c.format) : "",
      c.comparison?.percent ?? "",
      c.detail ?? "", c.formula ?? "", c.source ?? "",
      c.coverage ?? ""]);
  }
  for (const t of report.tables) {
    push([]);
    push([t.title]);
    if (t.note) push(["Nota", t.note]);
    push(t.columns.map((c: any) => c.label));
    for (const row of t.rows.slice(0, 10000)) {
      push(t.columns.map((c: any) =>
        fmtValue(row[c.key], c.format)));
    }
    if (t.rows.length > 10000) {
      push(["Aviso", "Exportação limitada a 10.000 linhas; "
        + "reduza o período ou o filtro."]);
    }
  }
  if (report.goals.length) {
    push([]);
    push(["Meta", "Alvo", "Realizado", "Estado"]);
    for (const g of report.goals) {
      push([g.label, g.targetValue, g.actualValue ?? "", g.state]);
    }
  }
  return {
    csv: "﻿" + lines.join("\r\n") + "\r\n",
    fileName: `relatorio-${report.meta.section}-`
      + `${report.meta.period.from}-a-${report.meta.period.to}.csv`,
    report,
  };
}

// ------------------------------------------- settings/goals (UI shape)
// UI usa staleItemWindowDays/birthdayLeadDays e alvo money em
// centavos; domínio guarda staleStockWindowDays/birthdayNoticeDays
// e alvo em reais. Conversão só nesta borda.
function settingsToUi(s: any) {
  return {
    ...s,
    staleItemWindowDays: s.staleStockWindowDays,
    birthdayLeadDays: s.birthdayNoticeDays,
  };
}
export async function getAnalyticsSettings(db: Database, ctx: Ctx) {
  const r = await getSettingsRaw(db, ctx);
  return { ...r, settings: settingsToUi(r.settings) };
}
export async function updateAnalyticsSettings(
  db: Database, ctx: Ctx, input: any,
) {
  const mapped = {
    ...input,
    staleStockWindowDays: input?.staleStockWindowDays
      ?? input?.staleItemWindowDays,
    birthdayNoticeDays: input?.birthdayNoticeDays
      ?? input?.birthdayLeadDays,
  };
  delete mapped.staleItemWindowDays;
  delete mapped.birthdayLeadDays;
  const r = await updateSettingsRaw(db, ctx, mapped);
  return { ...r, settings: settingsToUi(r.settings) };
}
function goalToUi(g: any) {
  const def = isGoalMetricKey(g.metricKey)
    ? GOAL_METRICS[g.metricKey as keyof typeof GOAL_METRICS] : null;
  return def?.unit === "reais"
    ? { ...g, targetValue: Math.round(g.targetValue * 100) }
    : g;
}
function goalFromUi(input: any) {
  const def = input && isGoalMetricKey(input.metricKey)
    ? GOAL_METRICS[input.metricKey as keyof typeof GOAL_METRICS] : null;
  if (def?.unit === "reais"
    && typeof input.targetValue === "number") {
    return { ...input, targetValue: input.targetValue / 100 };
  }
  return input;
}
export async function listAnalyticsGoals(db: Database, ctx: Ctx) {
  const r = await listGoalsRaw(db, ctx);
  return { ...r, items: r.items.map(goalToUi) };
}
export async function createAnalyticsGoal(
  db: Database, ctx: Ctx, input: any,
) {
  return goalToUi(await createGoalRaw(db, ctx, goalFromUi(input)));
}
export async function updateAnalyticsGoal(
  db: Database, ctx: Ctx, id: string, input: any,
) {
  // Update pode não trazer metricKey: busca a métrica vigente.
  let mapped = input;
  if (input && typeof input.targetValue === "number"
    && !input.metricKey) {
    const { items } = await listGoalsRaw(db, ctx,
      { includeInactive: true });
    const current = items.find((g: any) => g.id === id);
    if (current) mapped = goalFromUi(
      { ...input, metricKey: current.metricKey });
  } else {
    mapped = goalFromUi(input);
  }
  return goalToUi(await updateGoalRaw(db, ctx, id, mapped));
}
export async function deactivateAnalyticsGoal(
  db: Database, ctx: Ctx, id: string,
) {
  return goalToUi(await deactivateGoalRaw(db, ctx, id));
}
