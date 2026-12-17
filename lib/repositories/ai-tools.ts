/**
 * Ferramentas de consulta do assistente (Fase 10, etapa 2;
 * plano fase10 §2.2, §3.1, §3.3, §3.4).
 *
 * Catálogo fechado sobre os repositórios existentes, somente
 * leitura de verdade: variantes/flags readOnly não expiram
 * orçamento, não geram recorrência, não criam categoria e não
 * sincronizam notificação. Sem SQL livre (as consultas fechadas
 * daqui são fixas e parametrizadas), sem caminho administrativo
 * (tudo sob RLS via db.asUser) e sem identidade vinda do modelo.
 *
 * Permissão é resolvida no servidor a cada chamada, antes da
 * consulta: ferramenta fora da permissão é recusada sem revelar
 * valor nem existência, e campo acima do papel nem é consultado
 * para o envelope (inferência indireta é vazamento). Dinheiro
 * sai normalizado em centavos inteiros; texto livre de dado sai
 * delimitado/rotulado por origem, com teto.
 */
import type { Database } from "@/lib/db/client";
import {
  DEFAULT_ANALYTICS_SETTINGS, GOAL_METRICS, isGoalMetricKey,
  type AnalyticsSettings,
} from "@/lib/domain/analytics";
import { dateInTimezone } from "@/lib/domain/finance-reports";
import {
  aiPermissions, canSeeSensitivity,
  type AiPermissions, type AiSensitivity,
} from "@/lib/domain/ai-permissions";
import {
  buildEnvelope, centsFromReais, formatMoneyCents,
  type AiCitationEnvelope,
} from "@/lib/domain/ai-envelope";
import {
  AI_TOOL_CATALOG, AiToolArgumentError, aiReportAreasFor,
  aiToolsForPermissions, isAiToolName, quoteUntrusted,
  untrustedText, validateAiToolArguments,
  type AiToolArguments, type AiToolName,
} from "@/lib/domain/ai-tools";
import type { AiToolDeclaration } from "@/lib/domain/ai-provider";
import {
  AI_HELP_VERSION, searchAiHelp,
} from "@/lib/domain/ai-help";
import { ApiError } from "@/lib/validation";
import { roleOf, type Ctx } from "@/lib/repositories";
import {
  getAnalyticsDashboard, getAnalyticsReport,
} from "@/lib/repositories/analytics";
import { getFinanceReport }
  from "@/lib/repositories/finance-reports";
import {
  listPricingReviews, listVariantPricingSnapshots,
  pricingReport, simulateVariantPricing,
} from "@/lib/repositories/pricing";
import {
  listStockAlerts, listStockItems,
} from "@/lib/repositories/stock";
import { getReplenishment }
  from "@/lib/repositories/replenishment";
import { getProductionAgenda }
  from "@/lib/repositories/production-orders";
import { getSalesOrder } from "@/lib/repositories/sales";
import { getSalesAgenda }
  from "@/lib/repositories/sales-notifications";
import { getCustomer } from "@/lib/repositories/customers";
import { getStorefrontAdmin }
  from "@/lib/repositories/storefront";
import { listStorefrontReviews }
  from "@/lib/repositories/storefront-reviews";

export { aiToolsForPermissions };
export type { AiToolDeclaration };

/** Recusa por permissão: genérica, sem valor nem existência. */
export class AiToolRefusal extends ApiError {
  constructor() {
    super(403, "ferramenta_sem_permissao",
      "Não posso consultar isso com o seu papel atual.");
    this.name = "AiToolRefusal";
  }
}

export interface AiToolContext {
  role: string;
  timezone: string;
  permissions: AiPermissions;
}

/** Papel/permissão/fuso do servidor, a cada chamada. */
export async function resolveAiToolContext(
  db: Database, ctx: Ctx,
): Promise<AiToolContext> {
  if (!ctx.userId || ctx.actorKind === "loja") {
    throw new AiToolRefusal();
  }
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const analyticsRow = (await tx.query(
      `select * from public.analytics_settings where company_id=$1`,
      [ctx.companyId])).rows[0] as any;
    const settings: AnalyticsSettings = analyticsRow
      ? {
          recurrenceWindowDays:
            Number(analyticsRow.recurrence_window_days),
          inactivityWindowDays:
            Number(analyticsRow.inactivity_window_days),
          staleStockWindowDays:
            Number(analyticsRow.stale_stock_window_days),
          birthdayNoticeDays:
            Number(analyticsRow.birthday_notice_days),
          memberCommercial: analyticsRow.member_commercial,
          memberFinancial: analyticsRow.member_financial,
          viewerOperational: analyticsRow.viewer_operational,
        }
      : { ...DEFAULT_ANALYTICS_SETTINGS };
    const tzRow = (await tx.query(
      `select app.company_timezone($1) as timezone`,
      [ctx.companyId])).rows[0] as any;
    return {
      role,
      timezone: String(tzRow?.timezone ?? "America/Recife"),
      permissions: aiPermissions(role, settings),
    };
  });
}

// ------------------------------------------------------------- período

interface ResolvedPeriod {
  de: string;
  ate: string;
  rotulo: string;
  analyticsPeriod: string;
}

const fmtDate = (key: string) => key.split("-").reverse().join("/");
const addDays = (key: string, days: number) => {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

function resolvePeriod(
  args: AiToolArguments, now: Date, timezone: string,
): ResolvedPeriod {
  const today = dateInTimezone(now, timezone);
  if (args.de && args.ate) {
    return {
      de: args.de, ate: args.ate,
      rotulo: `${fmtDate(args.de)} a ${fmtDate(args.ate)}`,
      analyticsPeriod: "personalizado",
    };
  }
  switch (args.periodo ?? "mes") {
    case "hoje":
      return { de: today, ate: today, rotulo: "hoje",
        analyticsPeriod: "hoje" };
    case "7dias": {
      const de = addDays(today, -6);
      return { de, ate: today,
        rotulo: `últimos 7 dias (${fmtDate(de)} a ${fmtDate(today)})`,
        analyticsPeriod: "7dias" };
    }
    case "mes_anterior": {
      const first = `${today.slice(0, 7)}-01`;
      const ate = addDays(first, -1);
      const de = `${ate.slice(0, 7)}-01`;
      return { de, ate,
        rotulo: `mês anterior (${fmtDate(de)} a ${fmtDate(ate)})`,
        analyticsPeriod: "mes_anterior" };
    }
    default: {
      const de = `${today.slice(0, 7)}-01`;
      return { de, ate: today,
        rotulo: `mês até hoje (${fmtDate(de)} a ${fmtDate(today)})`,
        analyticsPeriod: "mes" };
    }
  }
}

// ------------------------------------------------------------- envelope

interface EnvelopeParts {
  periodo?: ResolvedPeriod | null;
  permissoes: AiSensitivity[];
  avisos?: string[];
  linhas: string[];
  dados?: Record<string, unknown>;
  semDados?: string | null;
  cobertura?: Partial<AiCitationEnvelope["cobertura"]>;
  entidades?: string[];
}

function envelopeOf(
  name: AiToolName, context: AiToolContext, now: Date,
  parts: EnvelopeParts,
): AiCitationEnvelope {
  const definition = AI_TOOL_CATALOG[name];
  return buildEnvelope({
    ferramenta: name,
    fonteRotulo: definition.fonteRotulo,
    repositorio: definition.repositorio,
    entidades: parts.entidades ?? [],
    definicao: definition.definicao,
    periodo: parts.periodo
      ? { de: parts.periodo.de, ate: parts.periodo.ate,
          rotulo: parts.periodo.rotulo }
      : null,
    timezone: context.timezone,
    asOf: now,
    cobertura: parts.cobertura,
    permissoesAplicadas: parts.permissoes,
    avisos: parts.avisos ?? [],
    dados: {
      ...(parts.dados ?? {}),
      linhas: parts.linhas,
      semDados: parts.semDados
        ? { motivo: parts.semDados } : null,
    },
  });
}

const money = (cents: number) => formatMoneyCents(cents);
const moneyLine = (label: string, cents: number) =>
  `${label}: ${money(cents)}.`;
const pctText = (value: number) =>
  `${String(Math.round(value * 100) / 100).replace(".", ",")}%`;
const qtyText = (value: number) =>
  String(Math.round(value * 10000) / 10000).replace(".", ",");
/** Reais decimais da fonte -> centavos inteiros (exato). */
const centsOf = (value: unknown): number | null =>
  value === null || value === undefined
    ? null : centsFromReais(String(value));

function truncated<T>(items: T[], limite: number) {
  return {
    items: items.slice(0, limite),
    truncado: items.length > limite,
    total: items.length,
  };
}

// ------------------------------------------- painel e relatório (Fase 8)

function projectCard(card: any) {
  const projected: Record<string, unknown> = {
    key: card.key, label: card.label, format: card.format,
    formula: card.formula ?? null, source: card.source ?? null,
    coverage: card.coverage ?? null,
    detail: card.detail ?? null,
  };
  if (card.format === "money") {
    projected.valueCents = card.value === null
      ? null : Math.round(Number(card.value));
  } else if (card.format === "percent") {
    projected.valuePct = card.value === null
      ? null : Number(card.value);
  } else {
    projected.value = card.value;
  }
  if (card.comparison) {
    projected.comparison = {
      ...(card.format === "money"
        ? { deltaCents: Math.round(Number(card.comparison.delta)) }
        : { delta: Number(card.comparison.delta) }),
      comparisonPercentPct: card.comparison.percent ?? null,
      note: card.comparison.note ?? null,
    };
  } else {
    projected.comparison = null;
  }
  return projected;
}

function cardLine(card: any): string {
  if (card.key === "faturamento_entregue"
      && card.format === "money" && Number(card.value ?? 0) === 0) {
    return "Não há faturamento entregue no período.";
  }
  if (card.value === null || card.value === undefined) {
    return `${card.label}: não calculado`
      + `${card.coverage ? ` (${card.coverage})` : ""}.`;
  }
  let line: string;
  if (card.format === "money") {
    line = moneyLine(card.label, Math.round(Number(card.value)));
  } else if (card.format === "percent") {
    line = `${card.label}: ${pctText(Number(card.value))}.`;
  } else {
    line = `${card.label}: ${qtyText(Number(card.value))}.`;
  }
  const comparison = card.comparison;
  if (comparison) {
    if (comparison.percent !== null
        && comparison.percent !== undefined) {
      line += ` Variação de ${pctText(Number(comparison.percent))}`
        + " contra a janela equivalente anterior.";
    } else if (comparison.note) {
      line += ` Comparativo sem percentual: ${comparison.note}.`;
    }
  }
  return line;
}

function projectTable(table: any, limite: number) {
  const origem = /cliente/.test(table.key)
    ? "nome_de_cliente" as const
    : /produto|categoria/.test(table.key)
      ? "nome_de_produto" as const : "observacao" as const;
  const rows = (table.rows ?? []).slice(0, limite).map((row: any) => {
    const projected: Record<string, unknown> = {};
    for (const column of table.columns ?? []) {
      const value = row[column.key];
      if (value === null || value === undefined) {
        projected[column.key] = null;
      } else if (column.format === "money") {
        projected[`${column.key}Cents`] =
          Math.round(Number(value));
      } else if (column.format === "percent") {
        projected[`${column.key}Pct`] = Number(value);
      } else if (typeof value === "string") {
        projected[column.key] = untrustedText(origem, value, 160);
      } else {
        projected[column.key] = value;
      }
    }
    return projected;
  });
  return {
    key: table.key, title: table.title,
    columns: (table.columns ?? []).map((c: any) => ({
      key: c.key, label: c.label, format: c.format,
    })),
    rows,
    totalRows: (table.rows ?? []).length,
    truncado: (table.rows ?? []).length > limite,
    note: table.note ?? null,
  };
}

async function analyticsTool(
  db: Database, ctx: Ctx, context: AiToolContext,
  name: "painel_resumo" | "relatorio_area",
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const permissions = context.permissions;
  if (name === "relatorio_area") {
    // Área fora da permissão: recusa genérica, sem consultar.
    if (!args.area
        || !aiReportAreasFor(permissions).includes(args.area)) {
      throw new AiToolRefusal();
    }
  }
  const period = resolvePeriod(args, now, context.timezone);
  const today = dateInTimezone(now, context.timezone);
  if (period.de > today) {
    const motivo = "O período consultado ainda não começou; "
      + "não há dados nem percentual para calcular.";
    return envelopeOf(name, context, now, {
      periodo: period,
      permissoes: ["operacional"],
      linhas: [motivo],
      dados: { cards: [], tables: [], attention: [], goals: [] },
      semDados: motivo,
      cobertura: { completo: false, truncado: false,
        linhas: 0, limite: args.limite },
    });
  }
  const clamped = period.ate > today;
  if (clamped) {
    period.ate = today;
    period.analyticsPeriod = "personalizado";
  }
  const query: Record<string, string> = {
    period: period.analyticsPeriod, compare: "1",
  };
  if (period.analyticsPeriod === "personalizado") {
    query.from = period.de;
    query.to = period.ate;
  }
  if (name === "relatorio_area") {
    query.section = args.area === "vendas" ? "vendas"
      : args.area!;
  }
  const report = name === "painel_resumo"
    ? await getAnalyticsDashboard(db, ctx, query, { now })
    : await getAnalyticsReport(db, ctx, query, { now });

  const cards = (report.cards ?? []).map(projectCard);
  const tables = (report.tables ?? [])
    .map((t: any) => projectTable(t, args.limite));
  const attention = (report.attention ?? [])
    .filter((a: any) => a.count > 0)
    .map((a: any) => ({
      key: a.key, label: a.label, count: a.count,
      severity: a.severity,
    }));
  // Meta acima da permissão não entra nem pelo alvo.
  const goals = (report.goals ?? []).filter((g: any) => {
    if (!isGoalMetricKey(g.metricKey)) return false;
    const sensitivity = GOAL_METRICS[g.metricKey as keyof typeof GOAL_METRICS].sensitivity;
    return sensitivity === "operational"
      || (sensitivity === "commercial" && permissions.comercial)
      || (sensitivity === "financial" && permissions.financeiro);
  }).map((g: any): Record<string, any> => {
    const def = GOAL_METRICS[g.metricKey as keyof typeof GOAL_METRICS];
    const isMoney = def.unit === "reais";
    return {
      metricKey: g.metricKey, label: g.label, state: g.state,
      ...(isMoney
        ? { targetCents: g.targetValue,
            actualCents: g.actualValue }
        : { target: g.targetValue, actual: g.actualValue }),
      progressPct: g.progress === null
        ? null : Math.round(g.progress * 1000) / 10,
      detail: g.detail ?? null,
    };
  });

  const linhas: string[] = [];
  for (const item of attention) {
    linhas.push(`Atenção: ${item.label} — ${item.count}.`);
  }
  for (const card of report.cards ?? []) linhas.push(cardLine(card));
  for (const goal of goals) {
    if (goal.actualCents !== undefined
        && goal.actualCents !== null) {
      linhas.push(`Meta ${goal.label}: realizado `
        + `${money(goal.actualCents)} de ${money(goal.targetCents)}`
        + `${goal.progressPct !== null
          ? ` (${pctText(goal.progressPct)})` : ""}.`);
    } else if (goal.actual !== undefined && goal.actual !== null) {
      linhas.push(`Meta ${goal.label}: realizado `
        + `${qtyText(goal.actual)} de ${qtyText(goal.target)}`
        + `${goal.progressPct !== null
          ? ` (${pctText(goal.progressPct)})` : ""}.`);
    } else {
      linhas.push(`Meta ${goal.label}: realizado não calculado`
        + " no período.");
    }
  }
  const semDados = !(report.cards ?? []).length
    && !attention.length
    ? "Não há dados do painel neste período para o seu papel."
    : null;
  if (semDados) linhas.push(semDados);

  const permissoes: AiSensitivity[] = ["operacional"];
  const hasMoney = (report.cards ?? []).some(
    (c: any) => c.format === "money" && c.value !== null);
  if (hasMoney && permissions.financeiro
      && (report.cards ?? []).some(
        (c: any) => String(c.key).startsWith("fin_"))) {
    permissoes.push("financeiro");
  } else if (hasMoney && permissions.comercial) {
    permissoes.push("comercial");
  }
  if (permissions.nomesCliente
      && tables.some((t: any) => /cliente/.test(t.key))) {
    permissoes.push("nomes_cliente");
  }
  const truncado = tables.some((t: any) => t.truncado);
  return envelopeOf(name, context, now, {
    periodo: period,
    permissoes,
    avisos: [...(report.meta?.warnings ?? []),
      ...(clamped
        ? ["Período limitado até hoje: o futuro não é "
          + "consultado nem projetado."] : [])],
    linhas,
    dados: { cards, tables, attention, goals,
      comparisonLabel: report.meta?.comparisonLabel ?? null },
    semDados,
    cobertura: {
      completo: !truncado, truncado,
      linhas: cards.length
        + tables.reduce((s: number, t: any) => s + t.rows.length, 0),
      limite: args.limite,
    },
  });
}

// ------------------------------------------------ financeiro (Fase 7)

async function financeiroResumo(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const period = resolvePeriod(args, now, context.timezone);
  const report: any = await getFinanceReport(db, ctx,
    { from: period.de, to: period.ate },
    { now, readOnly: true });
  const competence = report.competence;
  const cash = report.cash;
  const resumo = {
    faturamentoCents: competence.faturamentoCents,
    outrasReceitasCents: competence.outrasReceitasCents,
    cmvCents: competence.cmvCents,
    perdasCents: competence.perdasCents,
    custosCents: competence.custosCents,
    taxasPagamentoCents: competence.taxasPagamentoCents,
    despesasCents: competence.despesasCents,
    lucroCents: competence.lucroCents,
    adiantamentoClienteCents: competence.advanceBalanceCents,
    caixaEntradasCents: cash.inflowCents,
    caixaSaidasCents: cash.outflowCents,
    caixaLiquidoCents: cash.netCents,
    saldoInicialCents: cash.openingBalanceCents,
    saldoFimPeriodoCents: cash.closingBalanceCents,
    saldoAtualCents: cash.currentBalanceCents,
    abertoReceberCents: report.openAtPeriodEnd.receivableCents,
    abertoPagarCents: report.openAtPeriodEnd.payableCents,
    atrasadoReceberCents: report.forecast.overdueReceivableCents,
    atrasadoPagarCents: report.forecast.overduePayableCents,
    margemEncomendasCents: report.ordersMarginCents,
    encomendasEntregues: (report.orders ?? []).length,
    encomendasCustoIncompleto: report.ordersIncompleteCount,
    congelado: Boolean(report.frozen),
  };
  const linhas: string[] = [];
  if (resumo.faturamentoCents === 0) {
    linhas.push("Não há faturamento entregue no período.");
  } else {
    linhas.push(moneyLine("Faturamento (competência)",
      resumo.faturamentoCents));
  }
  linhas.push(
    moneyLine("Custos (CMV e perdas)", resumo.custosCents),
    moneyLine("Despesas (inclui taxas de pagamento)",
      resumo.despesasCents),
    moneyLine("Lucro do período", resumo.lucroCents),
    moneyLine("Caixa líquido do período", resumo.caixaLiquidoCents),
    moneyLine("Saldo de caixa no fim do período",
      resumo.saldoFimPeriodoCents),
    moneyLine("Adiantamento de cliente (sinal sem entrega, "
      + "fora do faturamento)", resumo.adiantamentoClienteCents),
    moneyLine("Em aberto a receber no fim do período",
      resumo.abertoReceberCents),
    moneyLine("Em aberto a pagar no fim do período",
      resumo.abertoPagarCents),
  );
  const avisos: string[] = [];
  if (resumo.encomendasCustoIncompleto > 0) {
    avisos.push(
      `Custo incompleto em ${resumo.encomendasCustoIncompleto} `
      + "encomenda(s) entregue(s): margem dessas encomendas "
      + "não calculada.");
  }
  if (resumo.congelado) {
    avisos.push("Período fechado: valores da versão congelada "
      + "do fechamento.");
  }
  if (report.pendencies?.cardFeeUnknown > 0) {
    avisos.push(
      `${report.pendencies.cardFeeUnknown} pagamento(s) no `
      + "cartão sem taxa conhecida no período.");
  }
  const semDados = resumo.faturamentoCents === 0
    && resumo.custosCents === 0 && resumo.despesasCents === 0
    && resumo.caixaEntradasCents === 0
    && resumo.caixaSaidasCents === 0
    ? "Não há movimento financeiro no período; lucro e "
      + "variação não calculados."
    : null;
  if (semDados) linhas.push(semDados);
  return envelopeOf("financeiro_resumo", context, now, {
    periodo: period,
    permissoes: ["financeiro"],
    avisos, linhas,
    dados: { resumo },
    semDados,
    cobertura: {
      completo: resumo.encomendasCustoIncompleto === 0,
      truncado: false,
      linhas: resumo.encomendasEntregues, limite: null,
    },
  });
}

async function contasAVencer(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const dias = args.dias ?? 7;
  const direcao = args.direcao ?? "ambas";
  const today = dateInTimezone(now, context.timezone);
  const until = addDays(today, dias);
  const { rows, totals } = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const params: unknown[] = [ctx.companyId, until];
    let where = `e.company_id=$1 and e.cancelled_at is null
      and not e.is_estimate and b.open_amount > 0
      and e.due_date <= $2::date`;
    if (direcao !== "ambas") {
      params.push(direcao);
      where += ` and e.kind=$${params.length}`;
    }
    const base = `from public.financial_entries e
      join public.financial_entry_balances b
        on b.company_id=e.company_id and b.entry_id=e.id
      where ${where}`;
    const totals = (await tx.query(
      `select e.kind, count(*)::int as n,
         coalesce(sum(b.open_amount),0) as total ${base}
       group by e.kind`, params)).rows as any[];
    const rows = (await tx.query(
      `select e.id, e.kind, e.description, e.counterparty_name,
         e.due_date, e.amount, b.open_amount ${base}
       order by e.due_date, e.created_at
       limit $${params.length + 1}`,
      [...params, args.limite + 1])).rows as any[];
    return { rows, totals };
  });
  const totalOf = (kind: string) => {
    const row = totals.find((t) => t.kind === kind);
    return { count: Number(row?.n ?? 0),
      totalCents: centsOf(row?.total ?? 0) ?? 0 };
  };
  const pagar = totalOf("pagar");
  const receber = totalOf("receber");
  const totalCount = pagar.count + receber.count;
  const page = truncated(rows, args.limite);
  const itens = page.items.map((r: any) => {
    const due = r.due_date instanceof Date
      ? r.due_date.toISOString().slice(0, 10)
      : String(r.due_date).slice(0, 10);
    return {
      id: r.id, direcao: r.kind,
      descricao: untrustedText("descricao_de_titulo",
        r.description, 160),
      contraparte: untrustedText(
        r.kind === "pagar" ? "nome_de_fornecedor"
          : "nome_de_cliente", r.counterparty_name, 120),
      vencimento: due,
      diasParaVencer: Math.round(
        (Date.parse(`${due}T12:00:00Z`)
          - Date.parse(`${today}T12:00:00Z`)) / 86_400_000),
      valorCents: centsOf(r.amount),
      abertoCents: centsOf(r.open_amount),
    };
  });
  const linhas: string[] = [];
  if (direcao !== "receber") {
    linhas.push(pagar.count
      ? `A pagar vencendo até ${fmtDate(until)} (inclui `
        + `atrasados): ${pagar.count} título(s), `
        + `${money(pagar.totalCents)} em aberto.`
      : `Não há contas a pagar vencendo até ${fmtDate(until)}.`);
  }
  if (direcao !== "pagar") {
    linhas.push(receber.count
      ? `A receber vencendo até ${fmtDate(until)} (inclui `
        + `atrasados): ${receber.count} título(s), `
        + `${money(receber.totalCents)} em aberto.`
      : `Não há contas a receber vencendo até ${fmtDate(until)}.`);
  }
  for (const item of itens) {
    linhas.push(
      `${item.direcao === "pagar" ? "Pagar" : "Receber"} `
      + `${money(item.abertoCents ?? 0)} com vencimento em `
      + `${fmtDate(item.vencimento)}`
      + `${item.diasParaVencer < 0
        ? ` (${-item.diasParaVencer} dia(s) atrasado)` : ""} `
      + `${quoteUntrusted(item.descricao)}.`);
  }
  return envelopeOf("contas_a_vencer", context, now, {
    periodo: { de: today, ate: until,
      rotulo: `atrasados e vencimentos até ${fmtDate(until)}`,
      analyticsPeriod: "personalizado" },
    permissoes: ["financeiro", "nomes_cliente"],
    linhas,
    dados: {
      resumo: {
        pagarCount: pagar.count, pagarTotalCents: pagar.totalCents,
        receberCount: receber.count,
        receberTotalCents: receber.totalCents,
      },
      itens,
    },
    semDados: totalCount === 0
      ? "Não há títulos abertos vencendo na faixa consultada."
      : null,
    cobertura: {
      completo: !page.truncado, truncado: page.truncado,
      linhas: itens.length, limite: args.limite,
    },
  });
}

// ------------------------------------------- precificação (Fase 3)

async function precificacaoExplicar(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  let sim: any;
  try {
    sim = await simulateVariantPricing(db, ctx, args.variacaoId!, {
      markupPct: args.markupPct ?? null,
    } as any);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      throw new ApiError(404, "nao_encontrado",
        "Não encontrado nesta empresa.");
    }
    throw e;
  }
  const snapshots = await listVariantPricingSnapshots(
    db, ctx, args.variacaoId!, { page: 1, pageSize: 1 });
  const snapshot: any = snapshots.items[0] ?? null;
  const produto = untrustedText("nome_de_produto",
    [sim.productName, sim.variantName].filter(Boolean).join(" — "),
    160);
  const avisos: string[] = (sim.warnings ?? []).map(
    (w: any) => String(w.message ?? w.code ?? w));
  if (!sim.hasConfig) {
    avisos.push("Sem configuração de precificação ativa: "
      + "explicação só com o custo da ficha, sem aplicar preço.");
  }
  if (sim.pricing === null || sim.fullCost === null
      || sim.fullCost === undefined) {
    const motivo = "Custo não calculado para esta variação "
      + "(sem ficha/custo resolvido); nenhum preço foi "
      + "inventado.";
    return envelopeOf("precificacao_explicar", context, now, {
      permissoes: ["financeiro"],
      avisos,
      linhas: [`${quoteUntrusted(produto)}: ${motivo}`],
      dados: { produto, completo: false,
        alertas: sim.alerts ?? [] },
      semDados: motivo,
      cobertura: { completo: false, truncado: false,
        linhas: 0, limite: null },
      entidades: [args.variacaoId!],
    });
  }
  const dados = {
    // Identidade e valores de aplicação citados para o
    // rascunho de preço (etapa 3): o sugerido arredondado é
    // o que o fluxo da Fase 3 aceita como preço confirmado.
    variacaoId: args.variacaoId!,
    temConfiguracao: Boolean(sim.hasConfig),
    podeAplicar: Boolean(sim.canApplyPrice),
    bloqueiosAplicacao: sim.applyBlockers ?? [],
    produto,
    receita: untrustedText("nome_de_produto", sim.recipeName, 160),
    receitaVersao: sim.recipeVersionNumber ?? null,
    configuracaoVersao: sim.pricingSettingVersion ?? null,
    completo: Boolean(sim.isComplete),
    rendimento: sim.variantYieldQty ?? null,
    itensCustoCents: centsOf(sim.itemsCostFormatted),
    perdaCustoCents: centsOf(sim.lossCostFormatted),
    diretoCustoCents: centsOf(sim.directCostFormatted),
    producaoCustoCents: centsOf(sim.productionCostFormatted),
    indiretoCustoCents: centsOf(sim.indirectCostFormatted),
    custoTotalCents: centsOf(sim.fullCostFormatted),
    custoUnitarioCents: centsOf(sim.unitFullCostFormatted),
    lucroSobreCustoPct: sim.markupPct ?? null,
    precoAtualCents: centsOf(sim.currentPriceFormatted),
    precoMinimoCents: centsOf(sim.minimumPriceFormatted),
    precoMinimoUnitarioCents:
      centsOf(sim.minimumUnitPriceFormatted),
    precoSugeridoCents: centsOf(sim.suggestedPriceFormatted),
    precoSugeridoUnitarioCents:
      centsOf(sim.suggestedUnitPriceFormatted),
    precoSugeridoArredondadoCents:
      centsOf(sim.suggestedRoundedPriceFormatted),
    precoMinimoAplicavelCents:
      centsOf(sim.minimumApplicablePriceFormatted),
    margemSobreVendaPct:
      sim.atSuggested?.profitMarginPct ?? null,
    snapshot: snapshot ? {
      calculadoEm: snapshot.calculatedAt ?? null,
      custoTotalCents: centsOf(snapshot.fullCostFormatted),
      precoSugeridoUnitarioCents:
        centsOf(snapshot.suggestedUnitPriceFormatted),
      completo: Boolean(snapshot.isComplete),
    } : null,
  };
  if (!dados.completo) {
    avisos.push("Custo incompleto: faltam insumos/premissas; "
      + "o preço sugerido não deve ser aplicado assim.");
  }
  if (dados.snapshot
      && dados.snapshot.custoTotalCents !== dados.custoTotalCents) {
    avisos.push("Snapshot anterior difere do recálculo atual: "
      + "vale o recálculo citado, snapshot está desatualizado.");
  }
  const linhas = [
    `${quoteUntrusted(produto)}: custo total `
      + `${money(dados.custoTotalCents ?? 0)} para rendimento `
      + `de ${qtyText(Number(dados.rendimento ?? 0))}, custo `
      + `unitário ${money(dados.custoUnitarioCents ?? 0)}.`,
    `A ${pctText(Number(dados.lucroSobreCustoPct ?? 0))} de `
      + "lucro sobre o custo completo (preço = custo × (1 + %)), "
      + `o preço sugerido é ${money(dados.precoSugeridoCents ?? 0)} `
      + `no total, ${money(dados.precoSugeridoUnitarioCents ?? 0)} `
      + "por unidade.",
    dados.precoAtualCents === null
      ? "Preço atual: sem preço definido."
      : moneyLine("Preço atual", dados.precoAtualCents),
    moneyLine("Preço mínimo (custo completo)",
      dados.precoMinimoCents ?? 0),
  ];
  if (dados.margemSobreVendaPct !== null) {
    linhas.push("Margem de lucro sobre a venda no preço "
      + `sugerido: ${pctText(Number(dados.margemSobreVendaPct))} `
      + "(rótulo diferente do percentual sobre o custo).");
  }
  return envelopeOf("precificacao_explicar", context, now, {
    permissoes: ["financeiro"],
    avisos, linhas, dados,
    cobertura: { completo: dados.completo, truncado: false,
      linhas: 1, limite: null },
    entidades: [args.variacaoId!],
  });
}

async function precificacaoRevisoes(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const estado = args.estado ?? "todos";
  const stateParam = estado === "todos"
    ? "abaixo_do_custo,abaixo_da_meta,sem_preco,incompleto,"
      + "desatualizado,sem_ficha,sem_configuracao"
    : estado;
  const report: any = await pricingReport(db, ctx, {
    q: "", page: 1, pageSize: args.limite, state: stateParam,
    sort: "estado", order: "asc", includeInactive: "false",
    format: "json",
  } as any);
  const reviews: any = await listPricingReviews(db, ctx, {
    page: 1, pageSize: 1, status: "pendente",
  } as any);
  const itens = (report.items ?? []).map((r: any) => ({
    variacaoId: r.variantId ?? r.id ?? null,
    produto: untrustedText("nome_de_produto",
      [r.productName, r.variantName].filter(Boolean).join(" — "),
      160),
    estado: r.state, estadoRotulo: r.stateLabel,
    estados: r.stateLabels ?? [],
    completo: Boolean(r.isComplete),
    precoAtualCents: centsOf(r.currentPriceFormatted),
    custoUnitarioCents: centsOf(r.unitFullCostFormatted),
    precoSugeridoUnitarioCents:
      centsOf(r.suggestedRoundedUnitPriceFormatted),
    revisoesPendentes: r.pendingReviews ?? 0,
  }));
  const linhas: string[] = [];
  const summary = report.summary ?? {};
  const summaryParts = Object.entries(summary)
    .filter(([key, value]) => key !== "ok" && Number(value) > 0)
    .map(([key, value]) => `${key}: ${value}`);
  linhas.push(summaryParts.length
    ? `Produtos precisando de atenção na precificação — `
      + `${summaryParts.join("; ")}.`
    : "Não há produtos precisando de atenção na precificação.");
  linhas.push(`Revisões de preço pendentes: ${reviews.total}.`);
  for (const item of itens) {
    linhas.push(
      `${quoteUntrusted(item.produto)}: ${item.estadoRotulo}`
      + `${item.precoAtualCents === null
        ? ", sem preço"
        : `, preço atual ${money(item.precoAtualCents)}`}`
      + `${item.custoUnitarioCents === null
        ? ", custo unitário não calculado"
        : `, custo unitário ${money(item.custoUnitarioCents)}`}.`);
  }
  const truncado = Number(report.total ?? 0) > itens.length;
  return envelopeOf("precificacao_revisoes", context, now, {
    permissoes: ["financeiro"],
    avisos: report.hasActiveConfig ? []
      : ["Sem configuração de precificação ativa."],
    linhas,
    dados: { resumo: summary,
      revisoesPendentes: reviews.total, itens },
    semDados: Number(report.total ?? 0) === 0
      ? "Não há produtos no estado consultado." : null,
    cobertura: { completo: !truncado, truncado,
      linhas: itens.length, limite: args.limite },
  });
}

// ------------------------------------------- estoque e reposição (Fase 4)

function stockAvisos(context: AiToolContext): string[] {
  return context.timezone === "UTC" ? []
    : ["Validade/vencimento da fonte de estoque usa a data "
      + `UTC; o fuso da empresa é ${context.timezone}.`];
}

async function estoquePosicao(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const financeiro = context.permissions.financeiro;
  const result: any = await listStockItems(db, ctx, {
    q: args.busca ?? "", page: 1, pageSize: args.limite,
    onlyAlerts: args.somenteAlertas ?? false,
  });
  const itens = (result.items ?? []).map((item: any) => ({
    id: item.id,
    nome: untrustedText("nome_de_produto", item.name, 160),
    unidade: item.baseUnitCode,
    fisico: item.qtyOnHand, reservado: item.qtyReserved,
    disponivel: item.qtyAvailable, vencido: item.expiredQty,
    minimo: item.minQty, alertas: item.alertKinds ?? [],
    proximoVencimento: item.nextExpiry ?? null,
    ...(financeiro ? {
      custoMedioUnitarioCents: centsOf(item.averageUnitCost),
      valorTotalCents: centsOf(item.totalValue),
    } : {}),
  }));
  const comAlerta = itens.filter(
    (i: any) => i.alertas.length > 0).length;
  const linhas = [
    `Itens de estoque na consulta: ${result.total} `
      + `(${comAlerta} com alerta nesta página).`,
  ];
  for (const item of itens) {
    linhas.push(
      `${quoteUntrusted(item.nome)}: disponível `
      + `${qtyText(item.disponivel)} ${item.unidade} `
      + `(físico ${qtyText(item.fisico)}, reservado `
      + `${qtyText(item.reservado ?? 0)}`
      + `${item.vencido > 0
        ? `, vencido ${qtyText(item.vencido)}` : ""})`
      + `${item.alertas.length
        ? ` — alertas: ${item.alertas.join(", ")}` : ""}.`);
  }
  const truncado = Number(result.total ?? 0) > itens.length;
  return envelopeOf("estoque_posicao", context, now, {
    permissoes: financeiro
      ? ["operacional", "financeiro"] : ["operacional"],
    avisos: stockAvisos(context),
    linhas,
    dados: { total: result.total, itens },
    semDados: Number(result.total ?? 0) === 0
      ? "Não há itens de estoque nesta consulta." : null,
    cobertura: { completo: !truncado, truncado,
      linhas: itens.length, limite: args.limite },
  });
}

async function estoqueAlertas(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const result: any = await listStockAlerts(db, ctx);
  const page = truncated(result.items ?? [], args.limite);
  const itens = page.items.map((alert: any) => ({
    itemId: alert.stockItemId ?? alert.itemId ?? alert.id ?? null,
    nome: untrustedText("nome_de_produto",
      alert.itemName ?? alert.name, 160),
    tipo: alert.kind ?? alert.type ?? null,
    severidade: alert.severity ?? null,
    mensagem: alert.message ?? alert.detail ?? null,
    quantidade: alert.qty ?? alert.quantity ?? null,
    unidade: alert.baseUnitCode ?? null,
    vencimento: alert.expiresAt ?? null,
  }));
  const linhas = [
    result.total
      ? `Alertas de estoque: ${result.total} `
        + `(${result.critical} crítico(s)).`
      : "Não há alertas de estoque agora.",
  ];
  for (const item of itens) {
    linhas.push(
      `${quoteUntrusted(item.nome)}: `
      + `${item.mensagem ?? item.tipo ?? "alerta"}`
      + `${item.severidade ? ` (${item.severidade})` : ""}.`);
  }
  return envelopeOf("estoque_alertas", context, now, {
    permissoes: ["operacional"],
    avisos: stockAvisos(context),
    linhas,
    dados: { total: result.total, criticos: result.critical,
      itens },
    semDados: result.total === 0
      ? "Não há alertas de estoque agora." : null,
    cobertura: { completo: !page.truncado,
      truncado: page.truncado,
      linhas: itens.length, limite: args.limite },
  });
}

async function reposicaoSugerida(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const financeiro = context.permissions.financeiro;
  const result: any = await getReplenishment(db, ctx, {});
  const suggestions = (result.suggestions ?? [])
    .filter((s: any) => s.include);
  const page = truncated(suggestions, args.limite);
  const itens = page.items.map((s: any) => ({
    itemId: s.stockItemId,
    nome: untrustedText("nome_de_produto", s.itemName, 160),
    unidade: s.baseUnitCode,
    disponivel: s.qtyAvailable, minimo: s.minQty,
    alvo: s.targetQty,
    consumoPrevisto: s.plannedConsumptionQty,
    jaPedido: s.onOrderQty,
    falta: s.neededQty,
    abaixoDoMinimo: Boolean(s.belowMinimum),
    fornecedor: untrustedText("nome_de_fornecedor",
      s.supplierName, 120),
    fornecedorId: s.supplierId ?? null,
    compraSugerida: s.purchaseQty,
    unidadeCompra: s.purchaseUnitCode,
    ...(financeiro ? {
      valorEstimadoCents: centsOf(s.estimatedValue),
    } : {}),
  }));
  const linhas: string[] = [];
  if (!suggestions.length) {
    linhas.push("Não há reposição sugerida agora: nenhum item "
      + "abaixo do alvo/mínimo na fórmula declarada.");
  } else {
    linhas.push(
      `Reposição sugerida para ${suggestions.length} item(ns) `
      + "(consumo previsto zero: nenhuma simulação informada).");
    for (const item of itens) {
      linhas.push(
        `${quoteUntrusted(item.nome)}: falta `
        + `${qtyText(item.falta)} ${item.unidade} `
        + `(disponível ${qtyText(item.disponivel)}, já pedido `
        + `${qtyText(item.jaPedido ?? 0)})`
        + `${financeiro && item.valorEstimadoCents !== null
          && item.valorEstimadoCents !== undefined
          ? `, valor estimado ${money(item.valorEstimadoCents)}`
          : ""}.`);
    }
  }
  return envelopeOf("reposicao_sugerida", context, now, {
    permissoes: financeiro
      ? ["operacional", "financeiro"] : ["operacional"],
    avisos: stockAvisos(context),
    linhas,
    dados: {
      resumo: {
        itensSugeridos: result.summary?.suggestedItems ?? 0,
        abaixoDoMinimo: result.summary?.belowMinimum ?? 0,
        semFornecedor: result.summary?.withoutSupplier ?? 0,
        ...(financeiro ? {
          totalEstimadoCents:
            centsOf(result.summary?.totalEstimatedValue),
        } : {}),
      },
      itens,
    },
    semDados: suggestions.length === 0
      ? "Não há reposição sugerida agora." : null,
    cobertura: { completo: !page.truncado,
      truncado: page.truncado,
      linhas: itens.length, limite: args.limite },
  });
}

// ------------------------------------------- produção (Fase 6)

async function producaoDia(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const today = dateInTimezone(now, context.timezone);
  const date = args.data ?? today;
  const agenda: any = await getProductionAgenda(db, ctx,
    { date, view: "dia" } as any, { now });
  const summary = agenda.summary;
  const projectOrder = (order: any) => ({
    id: order.id, label: order.label, status: order.status,
    statusRotulo: order.statusLabel,
    nome: untrustedText("nome_de_produto", order.name, 160),
    quantidadePlanejada: order.qtyPlanned,
    dataPlanejada: order.plannedDate,
    prazo: order.dueAt ?? null,
    atrasada: Boolean(order.isOverdue),
    responsavel: context.permissions.nomesCliente
      ? untrustedText("observacao", order.assigneeName, 80)
      : null,
  });
  const ordens = (agenda.orders ?? []).map(projectOrder);
  const atrasadas = (agenda.overdueOrders ?? []).map(projectOrder);
  const page = truncated([...ordens, ...atrasadas], args.limite);
  const materiais = (agenda.materialsSummary?.items ?? [])
    .slice(0, args.limite)
    .map((item: any) => ({
      itemId: item.stockItemId,
      nome: untrustedText("nome_de_produto", item.itemName, 160),
      unidade: item.baseUnitCode,
      pendente: item.qtyPending,
      disponivelLivre: item.qtyAvailableFree,
      falta: item.qtyShortage,
    }));
  const linhas = [
    `Produção de ${fmtDate(date)}: ${summary.ordersInRange} `
      + `ordem(ns) no dia, ${summary.overdue} atrasada(s), `
      + `${summary.blocked} bloqueada(s), `
      + `${summary.awaitingMaterial} aguardando material, `
      + `${summary.unassigned} sem responsável, `
      + `${summary.unallocatedDemands} demanda(s) não alocada(s).`,
  ];
  if (!summary.capacityConfigured) {
    linhas.push("Capacidade diária não configurada: utilização "
      + "não calculada.");
  } else if (summary.utilizationPct !== null
      && summary.utilizationPct !== undefined) {
    linhas.push(`Carga do dia: ${summary.loadMinutes} de `
      + `${summary.capacityMinutes} minutos `
      + `(${pctText(Number(summary.utilizationPct))})`
      + `${summary.overCapacity ? " — acima da capacidade" : ""}.`);
  }
  for (const order of page.items) {
    linhas.push(
      `${order.label} ${quoteUntrusted(order.nome)}: `
      + `${order.statusRotulo}, quantidade `
      + `${qtyText(order.quantidadePlanejada)}`
      + `${order.atrasada ? ", atrasada" : ""}.`);
  }
  const shortage = materiais.filter((m: any) => m.falta > 0);
  if (shortage.length) {
    linhas.push(`Falta de material em ${shortage.length} `
      + "item(ns) das ordens do dia/atrasadas.");
    for (const item of shortage) {
      linhas.push(
        `${quoteUntrusted(item.nome)}: falta `
        + `${qtyText(item.falta)} ${item.unidade}.`);
    }
  }
  const avisos: string[] = [];
  if (summary.unknownLoadCount > 0) {
    avisos.push(`Carga desconhecida em `
      + `${summary.unknownLoadCount} ordem(ns)/demanda(s): `
      + "tempo estimado não informado.");
  }
  return envelopeOf("producao_dia", context, now, {
    periodo: { de: date, ate: date,
      rotulo: date === today ? "hoje" : fmtDate(date),
      analyticsPeriod: "personalizado" },
    permissoes: context.permissions.nomesCliente
      ? ["operacional", "nomes_cliente"] : ["operacional"],
    avisos, linhas,
    dados: {
      resumo: {
        ordensNoDia: summary.ordersInRange,
        atrasadas: summary.overdue,
        bloqueadas: summary.blocked,
        aguardandoMaterial: summary.awaitingMaterial,
        semResponsavel: summary.unassigned,
        semData: summary.withoutDate,
        demandasNaoAlocadas: summary.unallocatedDemands,
        cargaMinutos: summary.loadMinutes,
        capacidadeMinutos: summary.capacityMinutes,
        capacidadeConfigurada: summary.capacityConfigured,
        utilizacaoPct: summary.utilizationPct ?? null,
        cargaDesconhecida: summary.unknownLoadCount,
      },
      ordens: page.items,
      materiais,
    },
    semDados: summary.ordersInRange === 0 && summary.overdue === 0
      && summary.unallocatedDemands === 0
      ? `Não há produção planejada para ${fmtDate(date)}.` : null,
    cobertura: { completo: !page.truncado,
      truncado: page.truncado,
      linhas: page.items.length, limite: args.limite },
  });
}

// ------------------------------------------- encomendas e cliente (Fase 5)

function projectOrderSummary(
  order: any, permissions: AiPermissions,
) {
  return {
    id: order.id,
    label: order.orderLabel ?? order.quoteLabel ?? "Documento",
    status: order.status,
    tipo: order.documentKind,
    entrega: order.fulfillment,
    agendadoPara: order.scheduledStartAt ?? null,
    atrasada: Boolean(order.isOverdue),
    cliente: permissions.nomesCliente
      ? untrustedText("nome_de_cliente", order.customerName, 120)
      : null,
    ...(permissions.comercial ? {
      totalCents: centsOf(order.totalAmount),
      saldoCents: centsOf(order.balanceAmount),
      sinalPendenteCents: centsOf(order.depositPendingAmount),
    } : {}),
  };
}

const QUEUE_LABELS: Record<string, string> = {
  hoje: "Entregas de hoje",
  amanha: "Entregas de amanhã",
  atrasadas: "Atrasadas",
  aguardandoSinal: "Aguardando sinal",
  saldosPendentes: "Saldos pendentes",
  reembolsosPendentes: "Reembolsos pendentes",
  orcamentosVencendo: "Orçamentos vencendo",
  estoquePendente: "Estoque pendente",
  semData: "Sem data",
  aniversarios: "Aniversários próximos",
};

async function encomendasFilas(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const permissions = context.permissions;
  const agenda: any = await getSalesAgenda(db, ctx, {},
    { now, readOnly: true });
  const queues = agenda.queues ?? {};
  const counts: Record<string, number> = {};
  for (const key of Object.keys(QUEUE_LABELS)) {
    counts[key] = (queues[key] ?? []).length;
  }
  const fila = args.fila ?? "todas";
  const selectedKeys = fila === "todas"
    ? ["hoje", "atrasadas", "aguardandoSinal"]
    : fila === "aguardando_sinal" ? ["aguardandoSinal"]
    : fila === "saldos" ? ["saldosPendentes"]
    : fila === "orcamentos_vencendo" ? ["orcamentosVencendo"]
    : [fila];
  const selected: any[] = [];
  for (const key of selectedKeys) {
    for (const order of queues[key] ?? []) {
      selected.push({ fila: key, ...order });
    }
  }
  const page = truncated(selected, args.limite);
  const itens = page.items.map((order: any) => ({
    fila: order.fila,
    ...projectOrderSummary(order, permissions),
  }));
  const aniversarios = (queues.aniversarios ?? [])
    .slice(0, args.limite)
    .map((a: any) => ({
      clienteId: permissions.nomesCliente ? a.customerId : null,
      nome: permissions.nomesCliente
        ? untrustedText("nome_de_cliente", a.name, 120) : null,
      data: a.date, emDias: a.inDays,
    }));
  const linhas = Object.entries(QUEUE_LABELS)
    .map(([key, label]) => `${label}: ${counts[key]}.`);
  for (const item of itens) {
    linhas.push(
      `${item.label}: ${item.status}`
      + `${item.cliente ? ` ${quoteUntrusted(item.cliente)}` : ""}`
      + `${item.atrasada ? ", atrasada" : ""}`
      + `${permissions.comercial
        && item.saldoCents !== null && item.saldoCents !== undefined
        ? `, saldo ${money(item.saldoCents)}` : ""}.`);
  }
  if (fila === "aniversarios" && permissions.nomesCliente) {
    for (const item of aniversarios) {
      linhas.push(
        `Aniversário ${quoteUntrusted(item.nome)} em `
        + `${fmtDate(item.data)} (em ${item.emDias} dia(s)).`);
    }
  }
  const permissoes: AiSensitivity[] = ["operacional"];
  if (permissions.comercial) permissoes.push("comercial");
  if (permissions.nomesCliente) permissoes.push("nomes_cliente");
  const totalSelected = selected.length;
  return envelopeOf("encomendas_filas", context, now, {
    periodo: { de: agenda.today, ate: agenda.to,
      rotulo: `agenda de ${fmtDate(agenda.from)} a `
        + fmtDate(agenda.to),
      analyticsPeriod: "personalizado" },
    permissoes, linhas,
    dados: { contagens: counts, itens, aniversarios },
    semDados: Object.values(counts).every((n) => n === 0)
      ? "Não há encomendas nas filas de atenção agora." : null,
    cobertura: { completo: !page.truncado,
      truncado: page.truncado,
      linhas: itens.length, limite: args.limite },
  });
}

async function encomendaDetalhe(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const permissions = context.permissions;
  let order: any;
  try {
    order = await getSalesOrder(db, ctx, args.encomendaId!,
      { now, readOnly: true });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      throw new ApiError(404, "nao_encontrado",
        "Não encontrado nesta empresa.");
    }
    throw e;
  }
  const itens = (order.items ?? []).slice(0, 50).map((item: any) => ({
    nome: untrustedText("nome_de_produto",
      item.nameSnapshot ?? item.name ?? null, 160),
    variacao: untrustedText("nome_de_produto",
      item.variantNameSnapshot ?? item.variantName ?? null, 120),
    quantidade: item.quantity ?? null,
    observacao: permissions.pii
      ? untrustedText("observacao",
          item.notes ?? item.observation ?? null)
      : null,
    ...(permissions.comercial ? {
      unitarioCents: centsOf(
        item.unitPrice ?? item.unitAmount ?? null),
      totalCents: centsOf(item.netAmount ?? item.totalAmount
        ?? null),
    } : {}),
  }));
  const dados: Record<string, unknown> = {
    ...projectOrderSummary(order, permissions),
    itens,
    // Observação do pedido só para owner/admin, rotulada como
    // dado não confiável; notas internas/contato/endereço nunca.
    observacao: permissions.pii
      ? untrustedText("observacao", order.notes) : null,
    pagamentoStatus: order.paymentStatus ?? null,
    estoqueStatus: order.stockStatus ?? null,
  };
  const label = order.orderLabel ?? order.quoteLabel
    ?? "Documento";
  const linhas = [
    `${label}: ${order.status}`
    + `${dados.cliente
      ? ` ${quoteUntrusted(dados.cliente as any)}` : ""}`
    + `${order.scheduledStartAt
      ? `, agendado para ${new Intl.DateTimeFormat("pt-BR", {
          timeZone: context.timezone, day: "2-digit",
          month: "2-digit", year: "numeric", hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(order.scheduledStartAt))}` : ""}.`,
  ];
  for (const item of itens) {
    linhas.push(
      `Item ${quoteUntrusted(item.nome)}: quantidade `
      + `${qtyText(Number(item.quantidade ?? 0))}`
      + `${permissions.comercial && item.totalCents !== null
        && item.totalCents !== undefined
        ? `, total ${money(item.totalCents)}` : ""}.`);
  }
  if (permissions.comercial) {
    linhas.push(
      moneyLine("Total", centsOf(order.totalAmount) ?? 0),
      moneyLine("Saldo em aberto",
        centsOf(order.balanceAmount) ?? 0),
    );
  }
  if (dados.observacao) {
    linhas.push(`Observação registrada: `
      + `${quoteUntrusted(dados.observacao as any)}.`);
  }
  const permissoes: AiSensitivity[] = ["operacional"];
  if (permissions.comercial) permissoes.push("comercial");
  if (permissions.nomesCliente) permissoes.push("nomes_cliente");
  if (permissions.pii && dados.observacao) permissoes.push("pii");
  return envelopeOf("encomenda_detalhe", context, now, {
    permissoes, linhas, dados,
    cobertura: {
      completo: (order.items ?? []).length <= 50,
      truncado: (order.items ?? []).length > 50,
      linhas: itens.length, limite: 50,
    },
    entidades: [args.encomendaId!],
  });
}

async function clienteResumo(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const permissions = context.permissions;
  let customer: any;
  try {
    customer = await getCustomer(db, ctx, args.clienteId!);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      throw new ApiError(404, "nao_encontrado",
        "Não encontrado nesta empresa.");
    }
    throw e;
  }
  const history = customer.history ?? {};
  const nome = untrustedText("nome_de_cliente",
    customer.name, 120);
  const dados: Record<string, unknown> = {
    id: customer.id, nome,
    status: customer.status ?? null,
    consentimentoMarketing: Boolean(
      customer.marketingConsentAt ?? customer.hasMarketingConsent),
    historico: {
      orcamentos: history.quotesCount ?? 0,
      encomendas: history.ordersCount ?? 0,
      entregues: history.deliveredCount ?? 0,
      canceladas: history.cancelledCount ?? 0,
      ultimaEncomendaEm: history.lastOrderAt ?? null,
      ...(permissions.comercial ? {
        totalGastoCents: centsOf(history.totalSpent),
        saldoAbertoCents: centsOf(history.openBalance),
        totalPagoCents: centsOf(history.totalPaid),
        reembolsoPendenteCents: centsOf(history.refundPending),
      } : {}),
    },
    produtosFrequentes: (history.frequentProducts ?? [])
      .map((p: any) => ({
        nome: untrustedText("nome_de_produto", p.name, 160),
        vezes: p.count, quantidade: p.quantity,
      })),
    documentosRecentes: (history.recentDocuments ?? [])
      .slice(0, 10)
      .map((d: any) => ({
        label: d.orderLabel ?? d.quoteLabel ?? null,
        status: d.status,
        agendadoPara: d.scheduledStartAt ?? null,
        ...(permissions.comercial
          ? { totalCents: centsOf(d.totalAmount) } : {}),
      })),
  };
  const linhas = [
    `${quoteUntrusted(nome)}: ${history.deliveredCount ?? 0} `
      + `encomenda(s) entregue(s), `
      + `${history.ordersCount ?? 0} encomenda(s) no total, `
      + `${history.quotesCount ?? 0} orçamento(s).`,
  ];
  if (permissions.comercial) {
    linhas.push(
      moneyLine("Total gasto em entregas",
        centsOf(history.totalSpent) ?? 0),
      moneyLine("Saldo em aberto",
        centsOf(history.openBalance) ?? 0),
    );
  }
  if (!history.ordersCount && !history.quotesCount) {
    linhas.push("Não há encomendas nem orçamentos deste "
      + "cliente no histórico.");
  }
  return envelopeOf("cliente_resumo", context, now, {
    permissoes: permissions.comercial
      ? ["nomes_cliente", "comercial"] : ["nomes_cliente"],
    linhas, dados,
    semDados: !history.ordersCount && !history.quotesCount
      ? "Não há histórico de encomendas deste cliente." : null,
    cobertura: { completo: true, truncado: false,
      linhas: 1, limite: null },
    entidades: [args.clienteId!],
  });
}

// ------------------------------------------- loja e avaliações (Fase 9)

async function lojaResumo(
  db: Database, ctx: Ctx, context: AiToolContext,
  now: Date,
): Promise<AiCitationEnvelope> {
  const admin: any = await getStorefrontAdmin(db, ctx);
  const reviews: any = await listStorefrontReviews(db, ctx);
  const queueCounts = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const rows = (await tx.query(
      `select payment_state, count(*)::int as n
       from public.storefront_orders_operational where company_id=$1
       group by payment_state`, [ctx.companyId])).rows as any[];
    return Object.fromEntries(
      rows.map((r) => [r.payment_state, Number(r.n)]));
  });
  const summary = admin.summary ?? {};
  const pendencias = (admin.pendencias ?? []).slice(0, 20)
    .map((p: any) => ({
      code: p.code, title: p.title, severity: p.severity,
    }));
  const dados = {
    lojaLigada: Boolean(summary.storeEnabled),
    produtosPublicados: summary.publishedProducts ?? 0,
    variacoesPublicadasValidas:
      summary.validPublishedVariants ?? 0,
    zonasAtivas: summary.activeZones ?? 0,
    pixConfigurado: Boolean(admin.settings?.pix?.configured),
    filaPedidosPorPagamento: queueCounts,
    avaliacoes: {
      pendentes: reviews.summary?.pendente ?? 0,
      aprovadas: reviews.summary?.aprovada ?? 0,
      mediaAprovadas: reviews.approvedAverage ?? null,
    },
    pendencias,
  };
  const linhas = [
    dados.lojaLigada
      ? `Loja virtual ligada: ${dados.produtosPublicados} `
        + "produto(s) publicado(s), "
        + `${dados.variacoesPublicadasValidas} variação(ões) `
        + "publicada(s) válida(s)."
      : "Loja virtual desligada ou ainda não configurada.",
    `Pix ${dados.pixConfigurado ? "configurado" : "não configurado"}`
      + " (chave nunca é exposta aqui).",
    `Pedidos da loja por estado de pagamento: `
      + `${Object.entries(queueCounts)
          .map(([k, v]) => `${k}: ${v}`).join("; ")
        || "nenhum pedido"}.`,
    `Avaliações: ${dados.avaliacoes.pendentes} pendente(s), `
      + `${dados.avaliacoes.aprovadas} aprovada(s)`
      + `${dados.avaliacoes.mediaAprovadas !== null
        ? `, média ${String(dados.avaliacoes.mediaAprovadas)
            .replace(".", ",")} de 5`
        : ", média não calculada (sem aprovadas)"}.`,
  ];
  for (const pendencia of pendencias) {
    linhas.push(`Pendência da loja: ${pendencia.title}.`);
  }
  return envelopeOf("loja_resumo", context, now, {
    permissoes: ["operacional"],
    linhas, dados,
    cobertura: {
      completo: (admin.pendencias ?? []).length <= 20,
      truncado: (admin.pendencias ?? []).length > 20,
      linhas: pendencias.length, limite: 20,
    },
  });
}

async function avaliacoesResumo(
  db: Database, ctx: Ctx, context: AiToolContext,
  args: AiToolArguments, now: Date,
): Promise<AiCitationEnvelope> {
  const result: any = await listStorefrontReviews(db, ctx);
  const summary = result.summary ?? {};
  const page = truncated(result.items ?? [], args.limite);
  const itens = page.items.map((review: any) => ({
    id: review.id,
    nota: review.rating,
    status: review.status,
    texto: untrustedText("texto_do_cliente", review.text),
    autor: untrustedText("nome_de_cliente",
      review.displayName, 80),
    produto: untrustedText("nome_de_produto",
      review.productTitle, 160),
    criadaEm: review.createdAt ?? null,
  }));
  const linhas = [
    `Avaliações: ${summary.pendente ?? 0} pendente(s), `
      + `${summary.aprovada ?? 0} aprovada(s), `
      + `${summary.recusada ?? 0} recusada(s), `
      + `${summary.oculta ?? 0} oculta(s).`,
    result.approvedAverage !== null
      && result.approvedAverage !== undefined
      ? `Média das aprovadas: `
        + `${String(result.approvedAverage).replace(".", ",")} `
        + `de 5 (${summary.aprovada ?? 0} avaliação(ões)).`
      : "Média não calculada: não há avaliação aprovada.",
  ];
  for (const item of itens) {
    linhas.push(
      `Nota ${item.nota} de 5 (${item.status}) `
      + `${quoteUntrusted(item.texto)}`);
  }
  const total = Object.values(summary)
    .reduce((sum: number, n: any) => sum + Number(n ?? 0), 0);
  return envelopeOf("avaliacoes_resumo", context, now, {
    permissoes: context.permissions.nomesCliente
      ? ["operacional", "nomes_cliente"] : ["operacional"],
    linhas,
    dados: {
      contagens: summary,
      mediaAprovadas: result.approvedAverage ?? null,
      itens,
    },
    semDados: total === 0
      ? "Não há avaliações da loja ainda." : null,
    cobertura: {
      completo: !page.truncado
        && (result.items ?? []).length < 200,
      truncado: page.truncado
        || (result.items ?? []).length >= 200,
      linhas: itens.length, limite: args.limite,
    },
  });
}

// ------------------------------------------------- ajuda do sistema

/**
 * Ajuda versionada (etapa 4): conteúdo interno das telas e
 * fluxos, filtrado pelo papel antes da entrega e sem nenhum
 * número de negócio. A versão do conteúdo é citada na linha
 * de fonte e nos dados do envelope.
 */
function ajudaSistema(
  context: AiToolContext, args: AiToolArguments, now: Date,
): AiCitationEnvelope {
  const result = searchAiHelp(context.permissions, {
    tema: args.tema, busca: args.buscaAjuda,
    limite: Math.min(args.limite, 3),
  });
  const linhas: string[] = [
    `Ajuda do sistema (conteúdo versão ${AI_HELP_VERSION}).`,
  ];
  if (!result.topics.length) {
    linhas.push(
      "Não há tópico de ajuda sobre isso para o seu papel "
      + "atual. Peça a ajuda de uma tela que você usa, como "
      + "encomendas, produção ou estoque.");
  } else if (result.indice) {
    linhas.push(
      "Não encontrei um tópico exato; estes são os temas de "
      + "ajuda disponíveis para o seu papel:");
    for (const topic of result.topics) {
      linhas.push(`- ${topic.titulo} (tela ${topic.tela}): `
        + topic.resumo);
    }
  } else {
    for (const topic of result.topics) {
      linhas.push(`${topic.titulo} (tela ${topic.tela}): `
        + topic.resumo);
      topic.passos.forEach((passo, i) => {
        linhas.push(`${i + 1}. ${passo}`);
      });
      for (const cuidado of topic.cuidados) {
        linhas.push(`Cuidado: ${cuidado}`);
      }
    }
  }
  const permissoes: AiSensitivity[] = ["operacional"];
  for (const topic of result.topics) {
    if (!permissoes.includes(topic.sensitivity)) {
      permissoes.push(topic.sensitivity);
    }
  }
  return envelopeOf("ajuda_sistema", context, now, {
    permissoes,
    linhas,
    dados: {
      versaoConteudo: AI_HELP_VERSION,
      indice: result.indice,
      topicos: result.topics.map((topic) => ({
        id: topic.id, titulo: topic.titulo, tela: topic.tela,
        sensitivity: topic.sensitivity, resumo: topic.resumo,
        passos: topic.passos, cuidados: topic.cuidados,
      })),
    },
    cobertura: {
      completo: true, truncado: false,
      linhas: result.topics.length, limite: 3,
    },
  });
}

// ------------------------------------------------------------- despacho

export interface AiToolExecution {
  envelope: AiCitationEnvelope;
  /** Maior sensibilidade presente no envelope (histórico). */
  sensitivity: AiSensitivity;
}

const SENSITIVITY_ORDER: AiSensitivity[] = [
  "operacional", "nomes_cliente", "comercial", "financeiro", "pii",
];

function envelopeSensitivity(
  envelope: AiCitationEnvelope,
): AiSensitivity {
  let highest: AiSensitivity = "operacional";
  for (const sensitivity of envelope.permissoesAplicadas) {
    if (SENSITIVITY_ORDER.indexOf(sensitivity)
        > SENSITIVITY_ORDER.indexOf(highest)) {
      highest = sensitivity;
    }
  }
  return highest;
}

/**
 * Executa uma ferramenta do catálogo: valida nome/argumentos,
 * resolve permissão no servidor antes da consulta e recusa o
 * que está fora dela sem revelar valor nem existência. ID de
 * outra empresa cai no mesmo "não encontrado" genérico.
 */
export async function executeAiTool(
  db: Database, ctx: Ctx, name: string,
  rawArguments: unknown,
  opts: { now?: Date } = {},
): Promise<AiToolExecution> {
  const now = opts.now ?? new Date();
  if (!isAiToolName(name)) {
    throw new AiToolArgumentError(
      "Ferramenta fora do catálogo fechado.");
  }
  const args = validateAiToolArguments(name, rawArguments);
  const context = await resolveAiToolContext(db, ctx);
  const definition = AI_TOOL_CATALOG[name];
  if (!context.permissions.canUseAssistant
      || !canSeeSensitivity(
        context.permissions, definition.sensitivity)) {
    throw new AiToolRefusal();
  }
  let envelope: AiCitationEnvelope;
  switch (name) {
    case "painel_resumo":
    case "relatorio_area":
      envelope = await analyticsTool(
        db, ctx, context, name, args, now);
      break;
    case "financeiro_resumo":
      envelope = await financeiroResumo(db, ctx, context, args, now);
      break;
    case "contas_a_vencer":
      envelope = await contasAVencer(db, ctx, context, args, now);
      break;
    case "precificacao_explicar":
      envelope = await precificacaoExplicar(
        db, ctx, context, args, now);
      break;
    case "precificacao_revisoes":
      envelope = await precificacaoRevisoes(
        db, ctx, context, args, now);
      break;
    case "estoque_posicao":
      envelope = await estoquePosicao(db, ctx, context, args, now);
      break;
    case "estoque_alertas":
      envelope = await estoqueAlertas(db, ctx, context, args, now);
      break;
    case "reposicao_sugerida":
      envelope = await reposicaoSugerida(
        db, ctx, context, args, now);
      break;
    case "producao_dia":
      envelope = await producaoDia(db, ctx, context, args, now);
      break;
    case "encomendas_filas":
      envelope = await encomendasFilas(db, ctx, context, args, now);
      break;
    case "encomenda_detalhe":
      envelope = await encomendaDetalhe(
        db, ctx, context, args, now);
      break;
    case "cliente_resumo":
      envelope = await clienteResumo(db, ctx, context, args, now);
      break;
    case "loja_resumo":
      envelope = await lojaResumo(db, ctx, context, now);
      break;
    case "avaliacoes_resumo":
      envelope = await avaliacoesResumo(
        db, ctx, context, args, now);
      break;
    case "ajuda_sistema":
      envelope = ajudaSistema(context, args, now);
      break;
  }
  return { envelope, sensitivity: envelopeSensitivity(envelope) };
}
