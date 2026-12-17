/**
 * Fase 8 (etapas 4–5 do plano) — indicadores de produção, estoque,
 * compras/fornecedores e financeiro resumido.
 *
 * Regras semânticas (§2 do plano fase8):
 * - Agregação no SQL, sempre com company_id e sessão do usuário
 *   (db.asUser/RLS); nenhuma coleção inteira é carregada para
 *   memória e nenhum truncamento é silencioso (top N é rotulado).
 * - Fotografia atual ("agora": status, atraso, ruptura, saldos)
 *   não ganha comparativo falso; só o que tem data-evento no
 *   período compara com o período de comparação recebido.
 * - Quantidades de unidades diferentes nunca são somadas num
 *   total único: boa/perdida, consumo e perda são por unidade.
 * - Permissões: financeiro/margem/custo/gasto só com
 *   permissions.financial. Sem financial, nenhum card/tabela
 *   monetário é emitido (nem valor em estoque, que é custo);
 *   quantidades operacionais continuam. A omissão é avisada.
 * - Financeiro resumido reutiliza getFinanceReport (Fase 7) do
 *   período e da comparação — nenhum número é recalculado por
 *   outro caminho, então os cards batem centavo a centavo com o
 *   relatório financeiro, inclusive mês fechado congelado.
 * - Filtro de fornecedor vale para compras/recebimentos/preço;
 *   onde não se aplica (produção, estoque, financeiro) isso é
 *   avisado, nunca ignorado em silêncio (§2.4).
 * - Dinheiro em centavos inteiros; percentual com numerador e
 *   denominador no detalhe; denominador zero => null + motivo.
 */
import type { Database } from "@/lib/db/client";
import { toCents } from "@/lib/domain/finance";
import {
  addDaysToDateKey, dateKeyInTimezone,
} from "@/lib/domain/sales";
import { ApiError } from "@/lib/validation";
import type { Ctx } from "@/lib/repositories";
import {
  capacityDaysMapTx, productionSettingsTx,
} from "@/lib/repositories/production";
import { getFinanceReport } from
  "@/lib/repositories/finance-reports";

export interface AnalyticsRange { from: string; to: string }
export interface AnalyticsPermissions {
  commercial: boolean;
  financial: boolean;
  customerNames: boolean;
}
export interface AnalyticsCard {
  key: string;
  label: string;
  value: number | null;
  format: "money" | "number" | "percent" | "text";
  detail?: string;
  formula: string;
  source: string;
  comparison?: {
    delta: number;
    percent: number | null;
    note?: string;
  } | null;
  coverage?: string;
}
export interface AnalyticsTable {
  key: string;
  title: string;
  columns: {
    key: string; label: string;
    format: "money" | "number" | "percent" | "text";
  }[];
  rows: Record<string, string | number | null>[];
  note?: string;
}
export interface AnalyticsSeries {
  key: string;
  label: string;
  points: { label: string; value: number }[];
}
export interface AnalyticsAttention {
  key: string;
  label: string;
  count: number;
  href: string;
  severity: "critico" | "atencao" | "info";
  detail?: string;
}
export interface OperationsAnalytics {
  cards: AnalyticsCard[];
  tables: AnalyticsTable[];
  series: AnalyticsSeries[];
  warnings: string[];
  attention: AnalyticsAttention[];
}
export interface OperationsAnalyticsOpts {
  range: AnalyticsRange;
  comparison: AnalyticsRange | null;
  timezone: string;
  now: Date;
  permissions: AnalyticsPermissions;
  filters: { supplierId?: string };
  settings: { staleDays: number };
}

const OPEN_ORDER_STATUSES = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
  "em_andamento", "pausada", "bloqueada",
];
const ORDER_STATUS_LABEL: Record<string, string> = {
  planejada: "Planejada",
  aguardando_material: "Aguardando material",
  pronta_para_iniciar: "Pronta para iniciar",
  em_andamento: "Em andamento",
  pausada: "Pausada",
  bloqueada: "Bloqueada",
  concluida: "Concluída",
  cancelada: "Cancelada",
};
const INCIDENT_LABEL: Record<string, string> = {
  perda_material: "Perda de material",
  perda_produto: "Perda de produto",
  retrabalho: "Retrabalho",
  falta_material: "Falta de material",
  equipamento: "Equipamento",
  atraso: "Atraso",
  outro: "Outro",
  disposicao_wip: "Disposição de WIP",
};

const num = (v: unknown) => Number(v ?? 0);
const qty = (v: unknown) =>
  Math.round(num(v) * 1e6) / 1e6;
const cents = (v: unknown) => toCents(String(v ?? 0));
const pct1 = (n: number, d: number): number | null =>
  d > 0 ? Math.round((n / d) * 1000) / 10 : null;
const dateOnly = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

/** Comparativo honesto (§2.2): percentual só com base positiva. */
function compare(
  current: number | null,
  previous: number | null | undefined,
  hasComparison: boolean,
): AnalyticsCard["comparison"] {
  if (!hasComparison || current === null
    || previous === null || previous === undefined) return null;
  const delta = Math.round((current - previous) * 1e6) / 1e6;
  if (previous > 0) {
    return {
      delta,
      percent: Math.round((delta / previous) * 1000) / 10,
    };
  }
  return {
    delta, percent: null,
    note: previous === 0
      ? (current === 0
        ? "sem movimento nos dois períodos"
        : "novo no período (sem base no período anterior)")
      : "base anterior negativa",
  };
}

/** Comparativo de percentual: delta em pontos percentuais. */
function comparePct(
  current: number | null,
  previous: number | null | undefined,
  hasComparison: boolean,
): AnalyticsCard["comparison"] {
  if (!hasComparison || current === null
    || previous === null || previous === undefined) return null;
  return {
    delta: Math.round((current - previous) * 10) / 10,
    percent: null, note: "pontos percentuais",
  };
}

export async function operationsAnalytics(
  db: Database, ctx: Ctx, opts: OperationsAnalyticsOpts,
): Promise<OperationsAnalytics> {
  const { range, comparison, timezone, now } = opts;
  const financial = opts.permissions.financial;
  const supplierId = opts.filters.supplierId ?? null;
  const staleDays = Math.max(1, Math.floor(opts.settings.staleDays));
  if (range.to < range.from
    || (comparison && comparison.to < comparison.from)) {
    throw new ApiError(400, "dados_invalidos",
      "Fim do período antes do início.");
  }
  const today = dateKeyInTimezone(now, timezone);
  const cards: AnalyticsCard[] = [];
  const tables: AnalyticsTable[] = [];
  const series: AnalyticsSeries[] = [];
  const warnings: string[] = [];
  const attention: AnalyticsAttention[] = [];
  const hasCmp = comparison !== null;

  if (!financial) {
    warnings.push("Valores financeiros, margem, custo e gasto "
      + "omitidos por permissão; quantidades operacionais "
      + "continuam visíveis.");
  }
  if (supplierId) {
    warnings.push("Filtro de fornecedor aplicado a compras, "
      + "recebimentos e variação de preço; não aplicado a "
      + "produção, estoque nem financeiro resumido.");
  }

  // Financeiro (Fase 7) fora da transação de leitura abaixo:
  // getFinanceReport abre a própria sessão de usuário.
  const finReport = financial
    ? await getFinanceReport(db, ctx,
      { from: range.from, to: range.to }, { now })
    : null;
  const finComparison = financial && comparison
    ? await getFinanceReport(db, ctx,
      { from: comparison.from, to: comparison.to }, { now })
    : null;

  // Contagem de títulos vencidos para a fila de atenção (o
  // valor vem do getFinanceReport; aqui só a contagem).
  let overdueTitles = { receber: 0, pagar: 0 };
  await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const q = async (sql: string, params: unknown[] = []) =>
      (await tx.query(sql, params)).rows as any[];
    if (financial) {
      const rows = await q(
        `select e.kind, count(*)::int as n
         from public.financial_entries e
         join public.financial_entry_balances b
           on b.company_id=e.company_id and b.entry_id=e.id
         where e.company_id=$1 and e.cancelled_at is null
           and b.open_amount > 0 and e.due_date < $2::date
         group by e.kind`,
        [ctx.companyId, today]);
      overdueTitles = {
        receber: num(rows.find((r) => r.kind === "receber")?.n),
        pagar: num(rows.find((r) => r.kind === "pagar")?.n),
      };
    }

    // ------------------------------------------ produção (§3.4)
    const statusRows = await q(
      `select status, count(*)::int as n
       from public.production_orders
       where company_id=$1 group by status`,
      [ctx.companyId]);
    const byStatus = new Map(statusRows.map(
      (r) => [r.status as string, num(r.n)]));
    tables.push({
      key: "producao_status_agora",
      title: "Ordens de produção por status (agora)",
      columns: [
        { key: "status", label: "Status", format: "text" },
        { key: "ordens", label: "Ordens", format: "number" },
      ],
      rows: Object.keys(ORDER_STATUS_LABEL).map((s) => ({
        status: ORDER_STATUS_LABEL[s], ordens: byStatus.get(s) ?? 0,
      })),
      note: "Fotografia de agora, sem comparativo.",
    });

    const openRow = (await q(
      `select
         count(*) filter (where status = any($2))::int as abertas,
         count(*) filter (where status = any($2) and (
           due_at < $3::timestamptz or planned_date < $4::date
         ))::int as atrasadas,
         count(*) filter (where status='bloqueada')::int
           as bloqueadas,
         count(*) filter (where status='aguardando_material')::int
           as aguardando_material,
         count(*) filter (where status = any($2)
           and assignee_user_id is null)::int as sem_responsavel,
         count(*) filter (where status <> 'cancelada'
           and disposition_status in ('pendente','parcial'))::int
           as disposicao_pendente
       from public.production_orders where company_id=$1`,
      [ctx.companyId, OPEN_ORDER_STATUSES,
        now.toISOString(), today]))[0];
    const openCards: [string, string, number, string][] = [
      ["producao_ordens_abertas", "Ordens de produção abertas",
        num(openRow.abertas),
        "Ordens em status aberto agora."],
      ["producao_atrasadas", "Ordens atrasadas agora",
        num(openRow.atrasadas),
        "Abertas com prazo (due_at) vencido ou data planejada "
        + "anterior a hoje, no fuso da empresa."],
      ["producao_bloqueadas", "Ordens bloqueadas agora",
        num(openRow.bloqueadas),
        "Ordens em status bloqueada agora."],
      ["producao_aguardando_material",
        "Ordens aguardando material agora",
        num(openRow.aguardando_material),
        "Ordens em status aguardando_material agora."],
      ["producao_sem_responsavel", "Ordens sem responsável agora",
        num(openRow.sem_responsavel),
        "Ordens abertas sem responsável atribuído."],
    ];
    for (const [key, label, value, formula] of openCards) {
      cards.push({
        key, label, value, format: "number", formula,
        source: "production_orders (agora)", comparison: null,
        detail: "Fotografia de agora; sem comparativo.",
      });
    }
    if (num(openRow.atrasadas) > 0) attention.push({
      key: "producao_atrasadas", label: "Produção atrasada",
      count: num(openRow.atrasadas), href: "/producao",
      severity: "critico",
    });
    if (num(openRow.bloqueadas) > 0) attention.push({
      key: "producao_bloqueadas", label: "Produção bloqueada",
      count: num(openRow.bloqueadas), href: "/producao",
      severity: "critico",
    });
    if (num(openRow.aguardando_material) > 0) attention.push({
      key: "producao_aguardando_material",
      label: "Produção aguardando material",
      count: num(openRow.aguardando_material), href: "/producao",
      severity: "atencao",
    });
    if (num(openRow.sem_responsavel) > 0) attention.push({
      key: "producao_sem_responsavel",
      label: "Produção sem responsável",
      count: num(openRow.sem_responsavel), href: "/producao",
      severity: "atencao",
    });
    if (num(openRow.disposicao_pendente) > 0) attention.push({
      key: "producao_disposicao_pendente",
      label: "Disposição de produção pendente",
      count: num(openRow.disposicao_pendente), href: "/producao",
      severity: "atencao",
    });

    // Período: concluídas, retrabalho, ocorrências (contagem
    // completa no SQL, sem o limite de 100 do relatório setorial).
    const productionPeriod = async (r: AnalyticsRange) => {
      const row = (await q(
        `select
           (select count(*)::int from public.production_orders
             where company_id=$1 and status='concluida'
               and (completed_at at time zone $2)::date
                 between $3::date and $4::date) as concluidas,
           (select count(*)::int from public.production_orders
             where company_id=$1 and kind='retrabalho'
               and (created_at at time zone $2)::date
                 between $3::date and $4::date)
             as retrabalho_ordens,
           (select count(*)::int from public.production_incidents
             where company_id=$1
               and (created_at at time zone $2)::date
                 between $3::date and $4::date) as ocorrencias,
           (select count(*)::int from public.production_incidents
             where company_id=$1 and kind='retrabalho'
               and (created_at at time zone $2)::date
                 between $3::date and $4::date)
             as retrabalho_ocorrencias`,
        [ctx.companyId, timezone, r.from, r.to]))[0];
      return {
        concluidas: num(row.concluidas),
        retrabalhoOrdens: num(row.retrabalho_ordens),
        ocorrencias: num(row.ocorrencias),
        retrabalhoOcorrencias: num(row.retrabalho_ocorrencias),
      };
    };
    const prodNow = await productionPeriod(range);
    const prodCmp = comparison
      ? await productionPeriod(comparison) : null;
    cards.push({
      key: "producao_concluidas_periodo",
      label: "Ordens concluídas no período",
      value: prodNow.concluidas, format: "number",
      formula: "Ordens com completed_at no período (fuso da "
        + "empresa).",
      source: "production_orders.completed_at",
      comparison: compare(prodNow.concluidas,
        prodCmp?.concluidas, hasCmp),
    });
    cards.push({
      key: "producao_retrabalho_periodo",
      label: "Retrabalho no período",
      value: prodNow.retrabalhoOcorrencias, format: "number",
      detail: `${prodNow.retrabalhoOrdens} ordem(ns) de `
        + "retrabalho criada(s) no período.",
      formula: "Ocorrências do tipo retrabalho registradas no "
        + "período; detalhe traz as ordens de retrabalho criadas.",
      source: "production_incidents / production_orders.kind",
      comparison: compare(prodNow.retrabalhoOcorrencias,
        prodCmp?.retrabalhoOcorrencias, hasCmp),
    });
    cards.push({
      key: "producao_ocorrencias_periodo",
      label: "Ocorrências de produção no período",
      value: prodNow.ocorrencias, format: "number",
      formula: "Contagem completa de ocorrências registradas no "
        + "período, sem truncamento.",
      source: "production_incidents.created_at",
      comparison: compare(prodNow.ocorrencias,
        prodCmp?.ocorrencias, hasCmp),
    });

    const completedByKind = await q(
      `select kind, count(*)::int as n
       from public.production_orders
       where company_id=$1 and status='concluida'
         and (completed_at at time zone $2)::date
           between $3::date and $4::date
       group by kind order by n desc`,
      [ctx.companyId, timezone, range.from, range.to]);
    tables.push({
      key: "producao_concluidas_tipo",
      title: "Ordens concluídas no período por tipo",
      columns: [
        { key: "tipo", label: "Tipo", format: "text" },
        { key: "ordens", label: "Ordens", format: "number" },
      ],
      rows: completedByKind.map((r) => ({
        tipo: r.kind, ordens: num(r.n),
      })),
    });

    const incidentsByKind = await q(
      `select kind, count(*)::int as total,
         count(*) filter (where status='aberta')::int as abertas
       from public.production_incidents
       where company_id=$1
         and (created_at at time zone $2)::date
           between $3::date and $4::date
       group by kind order by total desc`,
      [ctx.companyId, timezone, range.from, range.to]);
    tables.push({
      key: "producao_ocorrencias_tipo",
      title: "Ocorrências de produção por tipo no período",
      columns: [
        { key: "tipo", label: "Tipo", format: "text" },
        { key: "total", label: "Total", format: "number" },
        { key: "abertas", label: "Ainda abertas",
          format: "number" },
      ],
      rows: incidentsByKind.map((r) => ({
        tipo: INCIDENT_LABEL[r.kind] ?? r.kind,
        total: num(r.total), abertas: num(r.abertas),
      })),
      note: "Contagem completa do período (sem limite de 100).",
    });

    const completedByDay = await q(
      `select (completed_at at time zone $2)::date as dia,
         count(*)::int as n
       from public.production_orders
       where company_id=$1 and status='concluida'
         and (completed_at at time zone $2)::date
           between $3::date and $4::date
       group by dia order by dia`,
      [ctx.companyId, timezone, range.from, range.to]);
    series.push({
      key: "producao_concluidas_dia",
      label: "Ordens concluídas por dia",
      points: completedByDay.map((r) => ({
        label: dateOnly(r.dia)!, value: num(r.n),
      })),
    });

    // Quantidade boa/perdida por unidade — nunca somar unidades.
    const outputsByUnit = await q(
      `select commercial_unit,
         coalesce(sum(qty_good),0) as boa,
         coalesce(sum(qty_lost),0) as perdida,
         count(*)::int as saidas
       from public.production_outputs_operational
       where company_id=$1 and status <> 'estornada'
         and (created_at at time zone $2)::date
           between $3::date and $4::date
       group by commercial_unit
       order by (sum(qty_good)+sum(qty_lost)) desc`,
      [ctx.companyId, timezone, range.from, range.to]);
    tables.push({
      key: "producao_boa_perdida_unidade",
      title: "Quantidade boa e perdida por unidade no período",
      columns: [
        { key: "unidade", label: "Unidade", format: "text" },
        { key: "boa", label: "Boa", format: "number" },
        { key: "perdida", label: "Perdida", format: "number" },
        { key: "perda_pct", label: "% de perda",
          format: "percent" },
      ],
      rows: outputsByUnit.map((r) => ({
        unidade: r.commercial_unit,
        boa: qty(r.boa), perdida: qty(r.perdida),
        perda_pct: pct1(num(r.perdida),
          num(r.boa) + num(r.perdida)),
      })),
      note: "Unidades diferentes não são somadas entre si. "
        + "% de perda = perdida ÷ (boa + perdida) na mesma "
        + "unidade.",
    });

    const lossByProduct = await q(
      `select o.name_snapshot as produto, ou.commercial_unit,
         coalesce(sum(ou.qty_good),0) as boa,
         coalesce(sum(ou.qty_lost),0) as perdida
       from public.production_outputs_operational ou
       join public.production_orders o
         on o.company_id=ou.company_id
        and o.id=ou.production_order_id
       where ou.company_id=$1 and ou.status <> 'estornada'
         and (ou.created_at at time zone $2)::date
           between $3::date and $4::date
       group by o.product_id, o.name_snapshot, ou.commercial_unit
       having sum(ou.qty_good)+sum(ou.qty_lost) > 0
       order by sum(ou.qty_lost) desc, sum(ou.qty_good) desc
       limit 10`,
      [ctx.companyId, timezone, range.from, range.to]);
    tables.push({
      key: "producao_perda_produto_top",
      title: "Maiores perdas por produto/unidade no período",
      columns: [
        { key: "produto", label: "Produto", format: "text" },
        { key: "unidade", label: "Unidade", format: "text" },
        { key: "boa", label: "Boa", format: "number" },
        { key: "perdida", label: "Perdida", format: "number" },
        { key: "perda_pct", label: "% de perda",
          format: "percent" },
      ],
      rows: lossByProduct.map((r) => ({
        produto: r.produto, unidade: r.commercial_unit,
        boa: qty(r.boa), perdida: qty(r.perdida),
        perda_pct: pct1(num(r.perdida),
          num(r.boa) + num(r.perdida)),
      })),
      note: "Top 10 por quantidade perdida (rótulo explícito; "
        + "a tabela por unidade traz o total completo).",
    });

    // Capacidade hoje e próximos 7 dias: mesma regra do
    // relatório setorial (carga de ordens abertas do dia ×
    // capacidade configurada/exceção do dia). Sem capacidade
    // configurada: carga sem percentual, rotulado.
    const settings = await productionSettingsTx(tx, ctx);
    const exceptions = await capacityDaysMapTx(tx, ctx);
    const weekEnd = addDaysToDateKey(today, 6);
    const loadRows = await q(
      `select planned_date,
         coalesce(sum(estimated_active_minutes),0)::int as carga,
         count(*) filter (where estimated_active_minutes is null)
           ::int as sem_estimativa,
         count(*)::int as ordens
       from public.production_orders
       where company_id=$1 and status = any($2)
         and planned_date between $3::date and $4::date
       group by planned_date`,
      [ctx.companyId, OPEN_ORDER_STATUSES, today, weekEnd]);
    const loadByDay = new Map(loadRows.map((r) => [
      dateOnly(r.planned_date)!,
      { carga: num(r.carga), sem: num(r.sem_estimativa),
        ordens: num(r.ordens) },
    ]));
    const capacityDays: {
      date: string; load: number; unknown: number;
      orders: number; capacity: number | null;
    }[] = [];
    for (let i = 0; i < 7; i++) {
      const key = addDaysToDateKey(today, i);
      const exception = exceptions.get(key);
      const isoWeekday =
        ((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
      const working = exception ? exception.isOpen
        : settings.workingDays.includes(isoWeekday);
      const capacity = exception
        ? (exception.isOpen
          ? (exception.capacityMinutes
            ?? settings.dailyCapacityMinutes) : 0)
        : working ? settings.dailyCapacityMinutes : 0;
      const load = loadByDay.get(key)
        ?? { carga: 0, sem: 0, ordens: 0 };
      capacityDays.push({
        date: key, load: load.carga, unknown: load.sem,
        orders: load.ordens, capacity,
      });
    }
    const todayCap = capacityDays[0];
    const weekLoad = capacityDays.reduce((a, d) => a + d.load, 0);
    const weekUnknown = capacityDays
      .reduce((a, d) => a + d.unknown, 0);
    const weekCapacity = capacityDays.some(
      (d) => d.capacity === null)
      ? null
      : capacityDays.reduce((a, d) => a + (d.capacity ?? 0), 0);
    const capacityCoverage = (unknown: number) => unknown > 0
      ? `${unknown} ordem(ns) sem estimativa de minutos fora `
        + "da carga (carga parcial)."
      : undefined;
    cards.push({
      key: "producao_capacidade_hoje",
      label: "Capacidade de produção hoje",
      value: todayCap.capacity
        ? pct1(todayCap.load, todayCap.capacity) : null,
      format: "percent",
      detail: todayCap.capacity === null
        ? `Carga de ${todayCap.load} min em `
          + `${todayCap.orders} ordem(ns); capacidade não `
          + "configurada — sem percentual."
        : `Carga ${todayCap.load} de ${todayCap.capacity} min `
          + `(${todayCap.orders} ordem(ns) abertas hoje).`,
      formula: "Minutos estimados das ordens abertas de hoje ÷ "
        + "capacidade configurada do dia.",
      source: "production_orders + company_production_settings"
        + "/production_capacity_days",
      comparison: null,
      coverage: capacityCoverage(todayCap.unknown),
    });
    cards.push({
      key: "producao_capacidade_7dias",
      label: "Capacidade de produção (próximos 7 dias)",
      value: weekCapacity ? pct1(weekLoad, weekCapacity) : null,
      format: "percent",
      detail: weekCapacity === null
        ? `Carga de ${weekLoad} min nos próximos 7 dias; `
          + "capacidade não configurada em pelo menos um dia "
          + "útil — sem percentual."
        : `Carga ${weekLoad} de ${weekCapacity} min nos `
          + "próximos 7 dias.",
      formula: "Soma da carga estimada de hoje até +6 dias ÷ "
        + "soma da capacidade configurada do mesmo intervalo.",
      source: "production_orders + company_production_settings"
        + "/production_capacity_days",
      comparison: null,
      coverage: capacityCoverage(weekUnknown),
    });
    tables.push({
      key: "producao_capacidade_dias",
      title: "Carga × capacidade por dia (hoje + 6 dias)",
      columns: [
        { key: "dia", label: "Dia", format: "text" },
        { key: "carga_min", label: "Carga (min)",
          format: "number" },
        { key: "capacidade_min", label: "Capacidade (min)",
          format: "number" },
        { key: "uso_pct", label: "Uso", format: "percent" },
        { key: "sem_estimativa", label: "Ordens sem estimativa",
          format: "number" },
      ],
      rows: capacityDays.map((d) => ({
        dia: d.date, carga_min: d.load,
        capacidade_min: d.capacity,
        uso_pct: d.capacity ? pct1(d.load, d.capacity) : null,
        sem_estimativa: d.unknown,
      })),
      note: "Capacidade vazia = não configurada (não é zero). "
        + "Dia fechado/não útil tem capacidade 0.",
    });

    // -------------------------------------------- estoque (§3.5)
    // Disponível/vencido/quarentena na mesma definição do
    // relatório setorial (lote ativo, não vencido, menos
    // reserva ativa), com "hoje" no fuso da empresa.
    const itemCte = `
      with lot_state as (
        select l.stock_item_id, l.status, l.expires_at,
          coalesce(b.qty_on_hand,0) as lot_qty,
          coalesce(r.reserved,0) as lot_reserved
        from public.stock_lots_operational l
        left join public.stock_lot_balances_operational b
          on b.company_id=l.company_id and b.lot_id=l.id
        left join (
          select rl.lot_id,
            sum(rl.qty_reserved - rl.qty_consumed) as reserved
          from public.stock_reservation_lines rl
          join public.stock_reservations r
            on r.company_id=rl.company_id
           and r.id=rl.reservation_id
          where rl.company_id=$1 and r.status='ativa'
            and (r.expires_at is null
              or r.expires_at > $3::timestamptz)
          group by rl.lot_id
        ) r on r.lot_id=l.id
        where l.company_id=$1
      ),
      agg as (
        select stock_item_id,
          coalesce(sum(lot_qty),0) as physical_qty,
          coalesce(sum(lot_reserved),0) as reserved_qty,
          coalesce(sum(case
            when status='ativo' and lot_qty > 0
             and (expires_at is null or expires_at >= $2::date)
            then greatest(lot_qty - lot_reserved, 0)
            else 0 end),0) as available_qty,
          coalesce(sum(case
            when lot_qty > 0 and expires_at is not null
             and expires_at < $2::date
            then lot_qty else 0 end),0) as expired_qty,
          coalesce(sum(case
            when status='quarentena' and lot_qty > 0
             and (expires_at is null or expires_at >= $2::date)
            then lot_qty else 0 end),0) as quarantine_qty,
          coalesce(sum(case
            when status='bloqueado' and lot_qty > 0
             and (expires_at is null or expires_at >= $2::date)
            then lot_qty else 0 end),0) as blocked_qty
        from lot_state group by stock_item_id
      ),
      bal as (
        select stock_item_id, sum(total_value) as total_value,
          max(last_movement_at) as last_movement_at
        from public.stock_item_balances_operational
        where company_id=$1 group by stock_item_id
      ),
      items as (
        select s.id, s.item_kind, s.base_unit_code, s.min_qty,
          coalesce(i.name,
            case when v.name is not null and v.name <> 'Padrão'
              then p.name || ' — ' || v.name else p.name end,
            'Item') as name,
          coalesce(a.physical_qty,0) as physical_qty,
          coalesce(a.reserved_qty,0) as reserved_qty,
          coalesce(a.available_qty,0) as available_qty,
          coalesce(a.expired_qty,0) as expired_qty,
          coalesce(a.quarantine_qty,0) as quarantine_qty,
          coalesce(a.blocked_qty,0) as blocked_qty,
          coalesce(b.total_value,0) as total_value,
          b.last_movement_at,
          exists (
            select 1
            from public.production_material_requirements req
            join public.production_orders o
              on o.company_id=req.company_id
             and o.id=req.production_order_id
            where req.company_id=$1
              and req.stock_item_id=s.id
              and req.qty_pending > 0
              and o.status = any($4)
          ) as has_open_demand
        from public.stock_items s
        left join public.ingredients i
          on i.company_id=s.company_id and i.id=s.ingredient_id
        left join public.product_variants_operational v
          on v.company_id=s.company_id
         and v.id=s.product_variant_id
        left join public.products p
          on p.company_id=v.company_id and p.id=v.product_id
        left join agg a on a.stock_item_id=s.id
        left join bal b on b.stock_item_id=s.id
        where s.company_id=$1 and s.deleted_at is null
          and s.is_active and s.track_stock
      )`;
    const itemParams = [ctx.companyId, today, now.toISOString(),
      OPEN_ORDER_STATUSES];
    const stockRow = (await q(
      `${itemCte}
       select
         count(*)::int as itens,
         count(*) filter (where min_qty is not null
           and available_qty < min_qty)::int as abaixo_minimo,
         count(*) filter (where available_qty <= 0
           and (coalesce(min_qty,0) > 0 or has_open_demand))::int
           as ruptura,
         count(*) filter (where expired_qty > 0)::int
           as vencidos_itens,
         count(*) filter (where quarantine_qty > 0)::int
           as quarentena_itens,
         count(*) filter (where blocked_qty > 0)::int
           as bloqueados_itens,
         count(*) filter (where physical_qty > 0 and (
           last_movement_at is null
           or last_movement_at
             < $3::timestamptz - ($5::int * interval '1 day')
         ))::int as parados,
         coalesce(sum(total_value),0) as valor_total,
         coalesce(sum(case when physical_qty > 0
           then available_qty * total_value / physical_qty
           else 0 end),0) as valor_disponivel,
         coalesce(sum(case when physical_qty > 0
           then reserved_qty * total_value / physical_qty
           else 0 end),0) as valor_reservado,
         coalesce(sum(case when physical_qty > 0
           then expired_qty * total_value / physical_qty
           else 0 end),0) as valor_vencido,
         coalesce(sum(case when physical_qty > 0
           then quarantine_qty * total_value / physical_qty
           else 0 end),0) as valor_quarentena,
         coalesce(sum(case when physical_qty > 0 and (
             last_movement_at is null
             or last_movement_at
               < $3::timestamptz - ($5::int * interval '1 day'))
           then total_value else 0 end),0) as valor_parado
       from items`,
      [...itemParams, staleDays]))[0];

    const stockCountCards: [string, string, number, string][] = [
      ["estoque_abaixo_minimo", "Itens abaixo do mínimo",
        num(stockRow.abaixo_minimo),
        "Itens ativos com controle e mínimo configurado cujo "
        + "disponível (lote ativo não vencido menos reserva) "
        + "está abaixo do mínimo. Sem mínimo não entra."],
      ["estoque_ruptura", "Itens em ruptura",
        num(stockRow.ruptura),
        "Disponível ≤ 0 com mínimo positivo ou demanda de "
        + "produção aberta pendente do item."],
      ["estoque_vencidos_itens", "Itens com lote vencido",
        num(stockRow.vencidos_itens),
        "Itens com quantidade física em lote vencido (validade "
        + "anterior a hoje no fuso da empresa)."],
      ["estoque_quarentena_itens", "Itens em quarentena",
        num(stockRow.quarentena_itens),
        "Itens com quantidade física em lote em quarentena "
        + "não vencido."],
      ["estoque_parados", `Itens parados há ${staleDays} dias`,
        num(stockRow.parados),
        `Saldo físico positivo sem movimentação há pelo menos `
        + `${staleDays} dias (última movimentação do saldo).`],
    ];
    for (const [key, label, value, formula] of stockCountCards) {
      cards.push({
        key, label, value, format: "number", formula,
        source: "stock_items/stock_lots/saldos (agora)",
        comparison: null,
        detail: "Fotografia de agora; sem comparativo.",
      });
    }
    if (num(stockRow.ruptura) > 0) attention.push({
      key: "estoque_ruptura", label: "Ruptura de estoque",
      count: num(stockRow.ruptura), href: "/estoque",
      severity: "critico",
    });
    if (num(stockRow.abaixo_minimo) > 0) attention.push({
      key: "estoque_abaixo_minimo",
      label: "Estoque abaixo do mínimo",
      count: num(stockRow.abaixo_minimo), href: "/estoque",
      severity: "atencao",
    });
    if (num(stockRow.vencidos_itens) > 0) attention.push({
      key: "estoque_vencidos", label: "Lotes vencidos em estoque",
      count: num(stockRow.vencidos_itens), href: "/estoque",
      severity: "critico",
    });
    if (num(stockRow.quarentena_itens) > 0) attention.push({
      key: "estoque_quarentena", label: "Estoque em quarentena",
      count: num(stockRow.quarentena_itens), href: "/estoque",
      severity: "atencao",
    });
    if (num(stockRow.parados) > 0) attention.push({
      key: "estoque_parados",
      label: `Itens parados há ${staleDays} dias`,
      count: num(stockRow.parados), href: "/estoque",
      severity: "info",
    });

    if (financial) {
      const valueCards: [string, string, unknown, string][] = [
        ["estoque_valor_total", "Valor em estoque",
          stockRow.valor_total,
          "Saldo físico valorizado pelo custo médio ponderado "
          + "móvel (total_value dos saldos)."],
        ["estoque_valor_disponivel", "Valor disponível em estoque",
          stockRow.valor_disponivel,
          "Quantidade disponível × custo médio do item; vencido "
          + "e quarentena fora do disponível."],
        ["estoque_valor_reservado", "Valor reservado em estoque",
          stockRow.valor_reservado,
          "Quantidade reservada ativa × custo médio do item."],
        ["estoque_valor_vencido_quarentena",
          "Valor vencido/quarentena em estoque",
          num(stockRow.valor_vencido)
            + num(stockRow.valor_quarentena),
          "Quantidade vencida + quarentena × custo médio do "
          + "item; continua no físico, fora do disponível."],
        ["estoque_valor_parado", "Valor parado em estoque",
          stockRow.valor_parado,
          `Valor dos itens sem movimentação há pelo menos `
          + `${staleDays} dias, pelo custo médio.`],
      ];
      for (const [key, label, value, formula] of valueCards) {
        cards.push({
          key, label, value: cents(value), format: "money",
          formula, source: "stock_item_balances (agora)",
          comparison: null,
          detail: "Fotografia de agora; sem comparativo.",
        });
      }
    }

    const alertItems = await q(
      `${itemCte}
       select name, base_unit_code, physical_qty, available_qty,
         reserved_qty, min_qty, has_open_demand
       from items
       where (min_qty is not null and available_qty < min_qty)
          or (available_qty <= 0
            and (coalesce(min_qty,0) > 0 or has_open_demand))
       order by (available_qty - coalesce(min_qty,0)) asc, name
       limit 15`,
      itemParams);
    tables.push({
      key: "estoque_alertas_top",
      title: "Ruptura e abaixo do mínimo (agora)",
      columns: [
        { key: "item", label: "Item", format: "text" },
        { key: "unidade", label: "Unidade", format: "text" },
        { key: "disponivel", label: "Disponível",
          format: "number" },
        { key: "fisico", label: "Físico", format: "number" },
        { key: "minimo", label: "Mínimo", format: "number" },
        { key: "demanda_aberta", label: "Demanda aberta",
          format: "text" },
      ],
      rows: alertItems.map((r) => ({
        item: r.name, unidade: r.base_unit_code,
        disponivel: qty(r.available_qty),
        fisico: qty(r.physical_qty),
        minimo: r.min_qty === null ? null : qty(r.min_qty),
        demanda_aberta: r.has_open_demand ? "sim" : "não",
      })),
      note: "Até 15 itens, os mais críticos primeiro; os cards "
        + "trazem a contagem completa.",
    });

    const staleItems = await q(
      `${itemCte}
       select name, base_unit_code, physical_qty, total_value,
         last_movement_at
       from items
       where physical_qty > 0 and (
         last_movement_at is null
         or last_movement_at
           < $3::timestamptz - ($5::int * interval '1 day'))
       order by last_movement_at asc nulls first, name
       limit 15`,
      [...itemParams, staleDays]);
    tables.push({
      key: "estoque_parados_top",
      title: `Itens parados há ${staleDays} dias (agora)`,
      columns: [
        { key: "item", label: "Item", format: "text" },
        { key: "unidade", label: "Unidade", format: "text" },
        { key: "fisico", label: "Físico", format: "number" },
        { key: "ultima_movimentacao",
          label: "Última movimentação", format: "text" },
        ...(financial
          ? [{ key: "valor", label: "Valor", format: "money" as const }]
          : []),
      ],
      rows: staleItems.map((r) => ({
        item: r.name, unidade: r.base_unit_code,
        fisico: qty(r.physical_qty),
        ultima_movimentacao: r.last_movement_at
          ? dateKeyInTimezone(new Date(r.last_movement_at),
            timezone)
          : "sem movimentação registrada",
        ...(financial ? { valor: cents(r.total_value) } : {}),
      })),
      note: "Até 15 itens, parados há mais tempo primeiro; o "
        + "card traz a contagem completa.",
    });

    // Vencimentos 7/15/30 dias (lotes com saldo).
    const expiryRow = (await q(
      `select
         count(*) filter (where l.expires_at < $2::date)::int
           as vencidos,
         count(*) filter (where l.expires_at
           between $2::date and $2::date + 7)::int as ate_7,
         count(*) filter (where l.expires_at
           between $2::date + 8 and $2::date + 15)::int as ate_15,
         count(*) filter (where l.expires_at
           between $2::date + 16 and $2::date + 30)::int as ate_30
       from public.stock_lots_operational l
       join public.stock_lot_balances_operational b
         on b.company_id=l.company_id and b.lot_id=l.id
       join public.stock_items s
         on s.company_id=l.company_id and s.id=l.stock_item_id
       where l.company_id=$1 and b.qty_on_hand > 0
         and l.expires_at is not null
         and s.deleted_at is null and s.is_active and s.track_stock`,
      [ctx.companyId, today]))[0];
    const expiryCards: [string, string, number][] = [
      ["estoque_vencendo_7d", "Lotes vencendo em até 7 dias",
        num(expiryRow.ate_7)],
      ["estoque_vencendo_15d", "Lotes vencendo em 8–15 dias",
        num(expiryRow.ate_15)],
      ["estoque_vencendo_30d", "Lotes vencendo em 16–30 dias",
        num(expiryRow.ate_30)],
    ];
    for (const [key, label, value] of expiryCards) {
      cards.push({
        key, label, value, format: "number",
        formula: "Lotes com saldo físico e validade na faixa, "
          + "a partir de hoje no fuso da empresa.",
        source: "stock_lots/stock_lot_balances (agora)",
        comparison: null,
        detail: "Fotografia de agora; sem comparativo.",
      });
    }
    if (num(expiryRow.ate_7) > 0) attention.push({
      key: "estoque_vencendo_7d",
      label: "Lotes vencendo em até 7 dias",
      count: num(expiryRow.ate_7), href: "/estoque",
      severity: "atencao",
    });

    const expiryLots = await q(
      `select coalesce(i.name,
           case when v.name is not null and v.name <> 'Padrão'
             then p.name || ' — ' || v.name else p.name end,
           'Item') as name,
         s.base_unit_code, l.lot_code, l.status, l.expires_at,
         b.qty_on_hand,
         case when coalesce(ib.qty_on_hand,0) > 0
           then b.qty_on_hand * ib.total_value / ib.qty_on_hand
           else 0 end as valor
       from public.stock_lots_operational l
       join public.stock_lot_balances b
         on b.company_id=l.company_id and b.lot_id=l.id
       join public.stock_items s
         on s.company_id=l.company_id and s.id=l.stock_item_id
       left join public.stock_item_balances_operational ib
         on ib.company_id=l.company_id
        and ib.stock_item_id=l.stock_item_id
        and ib.location_id=l.location_id
       left join public.ingredients i
         on i.company_id=s.company_id and i.id=s.ingredient_id
       left join public.product_variants_operational v
         on v.company_id=s.company_id
        and v.id=s.product_variant_id
       left join public.products p
         on p.company_id=v.company_id and p.id=v.product_id
       where l.company_id=$1 and b.qty_on_hand > 0
         and l.expires_at is not null
         and l.expires_at <= $2::date + 30
         and s.deleted_at is null and s.is_active and s.track_stock
       order by l.expires_at, name
       limit 15`,
      [ctx.companyId, today]);
    tables.push({
      key: "estoque_vencimentos_top",
      title: "Lotes vencidos ou vencendo em até 30 dias",
      columns: [
        { key: "item", label: "Item", format: "text" },
        { key: "lote", label: "Lote", format: "text" },
        { key: "validade", label: "Validade", format: "text" },
        { key: "quantidade", label: "Quantidade",
          format: "number" },
        { key: "unidade", label: "Unidade", format: "text" },
        ...(financial
          ? [{ key: "valor", label: "Valor", format: "money" as const }]
          : []),
      ],
      rows: expiryLots.map((r) => ({
        item: r.name, lote: r.lot_code ?? "sem código",
        validade: dateOnly(r.expires_at),
        quantidade: qty(r.qty_on_hand),
        unidade: r.base_unit_code,
        ...(financial ? { valor: cents(r.valor) } : {}),
      })),
      note: "Até 15 lotes, validade mais próxima primeiro; os "
        + "cards por faixa trazem a contagem completa.",
    });

    // Consumo e perdas no período, líquidos de estorno: a linha
    // de estorno herda o tipo da operação original e o sinal
    // inverte sozinho no livro-razão.
    const movementTotals = async (r: AnalyticsRange) => {
      const row = (await q(
        `select
           coalesce(-sum(l.qty_delta) filter (
             where eff.kind in ('consumo_producao','venda_revenda')
           ),0) as consumo_qtd_mista,
           coalesce(-sum(l.total_cost) filter (
             where eff.kind in ('consumo_producao','venda_revenda')
           ),0) as consumo_valor,
           coalesce(-sum(l.total_cost) filter (
             where eff.kind in ('perda','vencimento')
           ),0) as perda_valor,
           coalesce(-sum(l.total_cost) filter (
             where eff.kind='ajuste_inventario'
           ),0) as ajuste_valor
         from public.stock_movement_lines_operational l
         join public.stock_operations_operational o
           on o.company_id=l.company_id and o.id=l.operation_id
         left join public.stock_operations_operational orig
           on orig.company_id=o.company_id
          and orig.id=o.reversal_of_id
         cross join lateral (
           select case when o.operation_kind='estorno'
             then orig.operation_kind else o.operation_kind end
             as kind
         ) eff
         where l.company_id=$1
           and (o.occurred_at at time zone $2)::date
             between $3::date and $4::date`,
        [ctx.companyId, timezone, r.from, r.to]))[0];
      return {
        consumoValor: cents(row.consumo_valor),
        perdaValor: cents(row.perda_valor),
        ajusteValor: cents(row.ajuste_valor),
      };
    };
    const movNow = await movementTotals(range);
    const movCmp = comparison
      ? await movementTotals(comparison) : null;

    const movementByItem = await q(
      `select coalesce(i.name,
           case when v.name is not null and v.name <> 'Padrão'
             then p.name || ' — ' || v.name else p.name end,
           'Item') as name,
         s.base_unit_code,
         coalesce(-sum(l.qty_delta) filter (
           where eff.kind in ('consumo_producao','venda_revenda')
         ),0) as consumo_qtd,
         coalesce(-sum(l.qty_delta) filter (
           where eff.kind in ('perda','vencimento')
         ),0) as perda_qtd,
         coalesce(-sum(l.total_cost) filter (
           where eff.kind in ('consumo_producao','venda_revenda')
         ),0) as consumo_valor,
         coalesce(-sum(l.total_cost) filter (
           where eff.kind in ('perda','vencimento')
         ),0) as perda_valor
       from public.stock_movement_lines_operational l
       join public.stock_operations_operational o
         on o.company_id=l.company_id and o.id=l.operation_id
       left join public.stock_operations_operational orig
         on orig.company_id=o.company_id
        and orig.id=o.reversal_of_id
       cross join lateral (
         select case when o.operation_kind='estorno'
           then orig.operation_kind else o.operation_kind end
           as kind
       ) eff
       join public.stock_items s
         on s.company_id=l.company_id and s.id=l.stock_item_id
       left join public.ingredients i
         on i.company_id=s.company_id and i.id=s.ingredient_id
       left join public.product_variants_operational v
         on v.company_id=s.company_id
        and v.id=s.product_variant_id
       left join public.products p
         on p.company_id=v.company_id and p.id=v.product_id
       where l.company_id=$1
         and eff.kind in ('consumo_producao','venda_revenda',
           'perda','vencimento')
         and (o.occurred_at at time zone $2)::date
           between $3::date and $4::date
       group by s.id, s.base_unit_code, i.name, v.name, p.name
       having sum(abs(l.qty_delta)) > 0
       order by abs(coalesce(-sum(l.total_cost) filter (
           where eff.kind in ('consumo_producao','venda_revenda',
             'perda','vencimento')),0)) desc
       limit 10`,
      [ctx.companyId, timezone, range.from, range.to]);
    tables.push({
      key: "estoque_consumo_perdas_item_top",
      title: "Consumo e perdas por item no período",
      columns: [
        { key: "item", label: "Item", format: "text" },
        { key: "unidade", label: "Unidade", format: "text" },
        { key: "consumo_qtd", label: "Consumo (qtd)",
          format: "number" },
        { key: "perda_qtd", label: "Perda/vencimento (qtd)",
          format: "number" },
        ...(financial ? [
          { key: "consumo_valor", label: "Consumo (valor)",
            format: "money" as const },
          { key: "perda_valor", label: "Perda (valor)",
            format: "money" as const },
        ] : []),
      ],
      rows: movementByItem.map((r) => ({
        item: r.name, unidade: r.base_unit_code,
        consumo_qtd: qty(r.consumo_qtd),
        perda_qtd: qty(r.perda_qtd),
        ...(financial ? {
          consumo_valor: cents(r.consumo_valor),
          perda_valor: cents(r.perda_valor),
        } : {}),
      })),
      note: "Top 10 itens; quantidades líquidas de estorno, "
        + "sempre na unidade base do item (não somadas entre "
        + "unidades).",
    });

    if (financial) {
      cards.push({
        key: "estoque_consumo_valor_periodo",
        label: "Consumo de estoque no período (valor)",
        value: movNow.consumoValor, format: "money",
        formula: "Custo das baixas de consumo de produção e "
          + "venda de revenda no período, líquido de estornos.",
        source: "stock_movement_lines/stock_operations",
        comparison: compare(movNow.consumoValor,
          movCmp?.consumoValor, hasCmp),
      });
      cards.push({
        key: "estoque_perdas_valor_periodo",
        label: "Perdas de estoque no período (valor)",
        value: movNow.perdaValor, format: "money",
        detail: `Ajuste de inventário líquido no período: `
          + `${movNow.ajusteValor} centavos (positivo = baixa `
          + "líquida), fora deste card.",
        formula: "Custo das baixas de perda e vencimento no "
          + "período, líquido de estornos; ajuste de inventário "
          + "separado no detalhe.",
        source: "stock_movement_lines/stock_operations",
        comparison: compare(movNow.perdaValor,
          movCmp?.perdaValor, hasCmp),
      });

      // Giro só se reconstruível com confiança do livro-razão:
      // saldo inicial/final do período derivados do valor atual
      // menos os movimentos valorados posteriores, conferindo
      // que a soma do livro-razão fecha com o saldo gravado e
      // que não há saldo sem livro nem movimento sem custo.
      const giroRow = (await q(
        `select
           (select coalesce(sum(total_value),0)
              from public.stock_item_balances_operational
             where company_id=$1) as valor_atual,
           (select coalesce(sum(l.total_cost),0)
              from public.stock_movement_lines_operational l
             where l.company_id=$1) as livro_total,
           (select coalesce(sum(l.total_cost),0)
              from public.stock_movement_lines_operational l
              join public.stock_operations_operational o
                on o.company_id=l.company_id
               and o.id=l.operation_id
             where l.company_id=$1
               and (o.occurred_at at time zone $2)::date
                 > $4::date) as depois_do_periodo,
           (select coalesce(sum(l.total_cost),0)
              from public.stock_movement_lines_operational l
              join public.stock_operations_operational o
                on o.company_id=l.company_id
               and o.id=l.operation_id
             where l.company_id=$1
               and (o.occurred_at at time zone $2)::date
                 >= $3::date) as do_inicio_em_diante,
           (select count(*)::int
              from public.stock_item_balances_operational b
             where b.company_id=$1 and b.qty_on_hand <> 0
               and not exists (
                 select 1 from public.stock_movement_lines_operational l
                 where l.company_id=b.company_id
                   and l.stock_item_id=b.stock_item_id))
             as saldo_sem_livro,
           (select count(*)::int
              from public.stock_movement_lines_operational l
              join public.stock_operations_operational o
                on o.company_id=l.company_id
               and o.id=l.operation_id
             where l.company_id=$1 and l.unit_cost = 0
               and (o.occurred_at at time zone $2)::date
                 >= $3::date) as movimento_sem_custo`,
        [ctx.companyId, timezone, range.from, range.to]))[0];
      const valorAtual = num(giroRow.valor_atual);
      const valorFim = valorAtual - num(giroRow.depois_do_periodo);
      const valorInicio = valorAtual
        - num(giroRow.do_inicio_em_diante);
      const valorMedio = (valorInicio + valorFim) / 2;
      const livroFecha = Math.abs(
        valorAtual - num(giroRow.livro_total)) <= 0.1;
      const giroProblems: string[] = [];
      if (!livroFecha) giroProblems.push(
        "a soma valorada do livro-razão não fecha com o saldo "
        + "gravado");
      if (num(giroRow.saldo_sem_livro) > 0) giroProblems.push(
        `${num(giroRow.saldo_sem_livro)} saldo(s) sem `
        + "movimento no livro-razão (abertura incompleta)");
      if (num(giroRow.movimento_sem_custo) > 0) {
        giroProblems.push(
          `${num(giroRow.movimento_sem_custo)} movimento(s) `
          + "sem custo desde o início do período");
      }
      if (valorMedio <= 0) giroProblems.push(
        "valor médio de estoque do período não positivo");
      const giroOk = giroProblems.length === 0;
      cards.push({
        key: "estoque_giro_periodo",
        label: "Giro de estoque no período",
        value: giroOk
          ? Math.round((movNow.consumoValor / 100)
            / valorMedio * 10000) / 10000
          : null,
        format: "number",
        detail: giroOk
          ? `Consumo de ${movNow.consumoValor} centavos sobre `
            + `valor médio reconstruído de `
            + `${Math.round(valorMedio * 100)} centavos `
            + `(início ${Math.round(valorInicio * 100)}, fim `
            + `${Math.round(valorFim * 100)}).`
          : "Não calculado: consumo e valor atual seguem nos "
            + "cards próprios, sem giro inventado.",
        formula: "Custo do consumo do período ÷ valor médio de "
          + "estoque reconstruído do livro-razão (início+fim)/2.",
        source: "stock_movement_lines + stock_item_balances",
        comparison: null,
        coverage: giroOk ? undefined
          : `Reconstrução não confiável: `
            + `${giroProblems.join("; ")}.`,
      });
    }

    // ----------------------- compras e fornecedores (§3.6)
    if (supplierId) {
      const supplierRow = (await q(
        `select name from public.suppliers_operational
         where company_id=$1 and id=$2`,
        [ctx.companyId, supplierId]))[0];
      if (!supplierRow) {
        warnings.push("Fornecedor do filtro não encontrado "
          + "nesta empresa; bloco de compras vazio.");
      }
    }
    const openPurchaseRow = (await q(
      `select
         count(distinct po.id) filter (where po.status in
           ('enviado','confirmado','parcialmente_recebido'))::int
           as abertos,
         count(distinct po.id) filter (
           where po.status='rascunho')::int as rascunhos,
         count(distinct po.id) filter (where po.status in
           ('enviado','confirmado','parcialmente_recebido')
           and po.expected_delivery_date is not null
           and po.expected_delivery_date < $3::date)::int
           as abertos_atrasados,
         coalesce(sum(case when po.status in
             ('enviado','confirmado','parcialmente_recebido')
           then (poi.ordered_qty - poi.received_qty
             - poi.cancelled_qty) * poi.unit_price
           else 0 end),0) as valor_restante
       from public.purchase_orders_operational po
       left join public.purchase_order_items_operational poi
         on poi.company_id=po.company_id
        and poi.purchase_order_id=po.id
       where po.company_id=$1
         and ($2::uuid is null or po.supplier_id=$2::uuid)`,
      [ctx.companyId, supplierId, today]))[0];
    cards.push({
      key: "compras_pedidos_abertos",
      label: "Pedidos de compra abertos agora",
      value: num(openPurchaseRow.abertos), format: "number",
      detail: `${num(openPurchaseRow.rascunhos)} rascunho(s) `
        + `fora da contagem; `
        + `${num(openPurchaseRow.abertos_atrasados)} aberto(s) `
        + "com entrega esperada vencida.",
      formula: "Pedidos enviados, confirmados ou parcialmente "
        + "recebidos agora (rascunho não é pedido aberto).",
      source: "purchase_orders (agora)", comparison: null,
    });
    if (num(openPurchaseRow.abertos_atrasados) > 0) {
      attention.push({
        key: "compras_abertos_atrasados",
        label: "Pedidos de compra com entrega esperada vencida",
        count: num(openPurchaseRow.abertos_atrasados),
        href: "/compras", severity: "atencao",
      });
    }
    if (financial) {
      cards.push({
        key: "compras_valor_restante_aberto",
        label: "Valor restante dos pedidos abertos",
        value: cents(openPurchaseRow.valor_restante),
        format: "money",
        formula: "Soma de (pedido − recebido − cancelado) × "
          + "preço unitário dos itens de pedidos abertos; "
          + "mercadoria, sem frete/desconto do pedido.",
        source: "purchase_orders/purchase_order_items (agora)",
        comparison: null,
        detail: "Fotografia de agora; sem comparativo.",
      });
    }

    const purchasePeriod = async (r: AnalyticsRange) => {
      const row = (await q(
        `select
           count(distinct gr.id)::int as recebimentos,
           coalesce(sum(gr.total_amount),0) as recebido_valor,
           count(distinct gr.id) filter (
             where po.expected_delivery_date is not null)::int
             as com_prazo,
           count(distinct gr.id) filter (
             where po.expected_delivery_date is not null
               and (gr.received_at at time zone $2)::date
                 <= po.expected_delivery_date)::int as no_prazo,
           (select count(*)::int
              from public.goods_receipt_items_operational gri
              join public.goods_receipts_operational gr2
                on gr2.company_id=gri.company_id
               and gr2.id=gri.goods_receipt_id
             where gri.company_id=$1 and gr2.status='postado'
               and gri.rejected_qty > 0
               and ($5::uuid is null
                 or gr2.supplier_id=$5::uuid)
               and (gr2.received_at at time zone $2)::date
                 between $3::date and $4::date) as recusas_linhas,
           (select coalesce(sum(gri.rejected_qty
                * gri.unit_price),0)
              from public.goods_receipt_items_operational gri
              join public.goods_receipts_operational gr2
                on gr2.company_id=gri.company_id
               and gr2.id=gri.goods_receipt_id
             where gri.company_id=$1 and gr2.status='postado'
               and gri.rejected_qty > 0
               and ($5::uuid is null
                 or gr2.supplier_id=$5::uuid)
               and (gr2.received_at at time zone $2)::date
                 between $3::date and $4::date) as recusas_valor
         from public.goods_receipts_operational gr
         left join public.purchase_orders_operational po
           on po.company_id=gr.company_id
          and po.id=gr.purchase_order_id
         where gr.company_id=$1 and gr.status='postado'
           and ($5::uuid is null or gr.supplier_id=$5::uuid)
           and (gr.received_at at time zone $2)::date
             between $3::date and $4::date`,
        [ctx.companyId, timezone, r.from, r.to, supplierId]))[0];
      return {
        recebimentos: num(row.recebimentos),
        recebidoValor: cents(row.recebido_valor),
        comPrazo: num(row.com_prazo),
        noPrazo: num(row.no_prazo),
        recusasLinhas: num(row.recusas_linhas),
        recusasValor: cents(row.recusas_valor),
      };
    };
    const purchNow = await purchasePeriod(range);
    const purchCmp = comparison
      ? await purchasePeriod(comparison) : null;
    cards.push({
      key: "compras_recebimentos_periodo",
      label: "Recebimentos de compra no período",
      value: purchNow.recebimentos, format: "number",
      formula: "Recebimentos postados com data de recebimento "
        + "no período (estornados fora; pedido enviado não é "
        + "compra recebida).",
      source: "goods_receipts.received_at",
      comparison: compare(purchNow.recebimentos,
        purchCmp?.recebimentos, hasCmp),
    });
    if (financial) {
      cards.push({
        key: "compras_recebido_valor_periodo",
        label: "Valor comprado recebido no período",
        value: purchNow.recebidoValor, format: "money",
        formula: "Custo de aquisição total dos recebimentos "
          + "postados no período (mercadoria + frete/outros − "
          + "desconto rateados), líquido de estornos pelo "
          + "status atual do recebimento.",
        source: "goods_receipts.total_amount",
        comparison: compare(purchNow.recebidoValor,
          purchCmp?.recebidoValor, hasCmp),
      });
    }
    const onTimePct = pct1(purchNow.noPrazo, purchNow.comPrazo);
    const onTimeCmpPct = purchCmp
      ? pct1(purchCmp.noPrazo, purchCmp.comPrazo) : null;
    cards.push({
      key: "compras_recebimento_no_prazo_pct",
      label: "Recebimento no prazo",
      value: onTimePct, format: "percent",
      detail: `${purchNow.noPrazo} de ${purchNow.comPrazo} `
        + "recebimento(s) com data esperada conhecida.",
      formula: "Recebimentos até a data esperada do pedido ÷ "
        + "recebimentos com data esperada conhecida.",
      source: "goods_receipts × purchase_orders."
        + "expected_delivery_date",
      comparison: comparePct(onTimePct, onTimeCmpPct, hasCmp),
      coverage: purchNow.recebimentos > purchNow.comPrazo
        ? `${purchNow.recebimentos - purchNow.comPrazo} `
          + "recebimento(s) sem data esperada fora do "
          + "denominador."
        : undefined,
    });
    cards.push({
      key: "compras_recusas_periodo",
      label: "Itens recusados no recebimento no período",
      value: purchNow.recusasLinhas, format: "number",
      formula: "Linhas de recebimento postado com quantidade "
        + "recusada maior que zero no período.",
      source: "goods_receipt_items.rejected_qty",
      comparison: compare(purchNow.recusasLinhas,
        purchCmp?.recusasLinhas, hasCmp),
    });
    if (financial) {
      cards.push({
        key: "compras_recusas_valor_periodo",
        label: "Valor recusado no recebimento no período",
        value: purchNow.recusasValor, format: "money",
        formula: "Quantidade recusada × preço unitário da "
          + "linha, nos recebimentos postados do período.",
        source: "goods_receipt_items",
        comparison: compare(purchNow.recusasValor,
          purchCmp?.recusasValor, hasCmp),
      });
    }

    const bySupplier = await q(
      `select sup.name as fornecedor,
         count(distinct gr.id)::int as recebimentos,
         coalesce(sum(gr.total_amount),0) as valor
       from public.goods_receipts_operational gr
       join public.suppliers_operational sup
         on sup.company_id=gr.company_id and sup.id=gr.supplier_id
       where gr.company_id=$1 and gr.status='postado'
         and ($5::uuid is null or gr.supplier_id=$5::uuid)
         and (gr.received_at at time zone $2)::date
           between $3::date and $4::date
       group by sup.id, sup.name
       order by valor desc, recebimentos desc
       limit 10`,
      [ctx.companyId, timezone, range.from, range.to, supplierId]);
    const supplierTotal = purchNow.recebidoValor;
    tables.push({
      key: "compras_por_fornecedor_top",
      title: financial
        ? "Gasto recebido por fornecedor no período"
        : "Recebimentos por fornecedor no período",
      columns: [
        { key: "fornecedor", label: "Fornecedor",
          format: "text" },
        { key: "recebimentos", label: "Recebimentos",
          format: "number" },
        ...(financial ? [
          { key: "valor", label: "Valor recebido",
            format: "money" as const },
          { key: "participacao_pct", label: "Participação",
            format: "percent" as const },
        ] : []),
      ],
      rows: bySupplier.map((r) => ({
        fornecedor: r.fornecedor,
        recebimentos: num(r.recebimentos),
        ...(financial ? {
          valor: cents(r.valor),
          participacao_pct: supplierTotal > 0
            ? pct1(cents(r.valor), supplierTotal) : null,
        } : {}),
      })),
      note: "Top 10 fornecedores do período"
        + (financial
          ? "; participação sobre o valor recebido total."
          : "."),
    });

    // Variação de preço comparável: unit_cost_base já está na
    // unidade base do ingrediente. Linha cuja unidade de compra
    // é de outra dimensão sem densidade não tem conversão
    // confiável: sai da comparação e é avisada.
    if (financial) {
      const priceRows = await q(
        `with ranked as (
           select h.ingredient_id, h.supplier_id,
             h.unit_cost_base, h.valid_from, h.created_at,
             i.name as ingrediente, i.base_unit_code,
             (pu.dimension <> bu.dimension
               and i.density_g_per_ml is null) as incompativel,
             row_number() over (
               partition by h.ingredient_id
               order by h.valid_from desc, h.created_at desc
             ) as rn
           from public.ingredient_price_history h
           join public.ingredients i
             on i.company_id=h.company_id
            and i.id=h.ingredient_id
           join public.units pu
             on pu.code=h.purchase_unit_code
           join public.units bu
             on bu.code=i.base_unit_code
           where h.company_id=$1 and h.deleted_at is null
             and h.valid_from <= $3::timestamptz
             and ($2::uuid is null or h.supplier_id=$2::uuid)
         )
         select cur.ingrediente, cur.base_unit_code,
           sup.name as fornecedor,
           prev.unit_cost_base as custo_anterior,
           cur.unit_cost_base as custo_atual,
           cur.incompativel or prev.incompativel as incompativel
         from ranked cur
         join ranked prev
           on prev.ingredient_id=cur.ingredient_id and prev.rn=2
         left join public.suppliers_operational sup
           on sup.company_id=$1 and sup.id=cur.supplier_id
         where cur.rn=1 and prev.unit_cost_base > 0`,
        [ctx.companyId, supplierId, now.toISOString()]);
      const comparable = priceRows.filter((r) => !r.incompativel);
      const incompatible = priceRows.length - comparable.length;
      if (incompatible > 0) {
        warnings.push(`${incompatible} ingrediente(s) com `
          + "variação de preço omitida: unidade de compra de "
          + "outra dimensão sem densidade cadastrada, sem "
          + "conversão confiável.");
      }
      const variations = comparable.map((r) => ({
        ingrediente: r.ingrediente as string,
        fornecedor: (r.fornecedor ?? "—") as string,
        unidade_base: r.base_unit_code as string,
        custo_anterior: cents(r.custo_anterior),
        custo_atual: cents(r.custo_atual),
        variacao_pct: Math.round(
          (num(r.custo_atual) / num(r.custo_anterior) - 1)
          * 1000) / 10,
      })).sort((a, b) =>
        Math.abs(b.variacao_pct) - Math.abs(a.variacao_pct))
        .slice(0, 10);
      tables.push({
        key: "compras_variacao_preco_top",
        title: "Variação de preço de ingrediente (último × "
          + "anterior comparável)",
        columns: [
          { key: "ingrediente", label: "Ingrediente",
            format: "text" },
          { key: "fornecedor", label: "Fornecedor",
            format: "text" },
          { key: "unidade_base", label: "Unidade base",
            format: "text" },
          { key: "custo_anterior",
            label: "Custo anterior (por un. base)",
            format: "money" },
          { key: "custo_atual",
            label: "Custo atual (por un. base)",
            format: "money" },
          { key: "variacao_pct", label: "Variação",
            format: "percent" },
        ],
        rows: variations,
        note: "Top 10 por variação absoluta; custo por unidade "
          + "base do ingrediente (conversão da embalagem já "
          + "aplicada no histórico). Custos unitários abaixo de "
          + "1 centavo aparecem arredondados; a variação usa o "
          + "valor exato.",
      });
    }
  });

  // ----------------- financeiro resumido (§3.7, só financial)
  if (financial && finReport) {
    const r: any = finReport;
    const c: any = finComparison;
    const frozenNote = r.frozen
      ? "Mês fechado: versão congelada do fechamento (Fase 7)."
      : undefined;
    if (r.frozen) {
      warnings.push("Período financeiro é mês fechado: cards "
        + "financeiros mostram a versão congelada do "
        + "fechamento; indicadores operacionais são calculados "
        + "das fontes atuais e podem divergir por correção "
        + "posterior.");
    }
    const finCard = (
      key: string, label: string, value: number | null,
      format: AnalyticsCard["format"], formula: string,
      previous?: number | null, detail?: string,
      coverage?: string,
    ) => cards.push({
      key, label, value, format, formula,
      source: "getFinanceReport (Fase 7)",
      comparison: format === "percent"
        ? comparePct(value, previous, hasCmp)
        : compare(value, previous, hasCmp),
      detail: [detail, frozenNote].filter(Boolean).join(" ")
        || undefined,
      coverage,
    });

    finCard("fin_faturamento", "Faturamento entregue no período",
      r.result.faturamentoCents, "money",
      "Venda de produtos + taxa de entrega por competência "
      + "na entrega, líquido de desconto (Fase 7); sinal sem "
      + "entrega não entra.",
      c?.result.faturamentoCents);
    finCard("fin_lucro", "Lucro do período",
      r.result.lucroCents, "money",
      "Receitas − custos − despesas por competência (Fase 7).",
      c?.result.lucroCents);
    const margemPct = r.result.faturamentoCents > 0
      ? Math.round((r.result.lucroCents
        / r.result.faturamentoCents) * 1000) / 10
      : null;
    const margemCmpPct = c && c.result.faturamentoCents > 0
      ? Math.round((c.result.lucroCents
        / c.result.faturamentoCents) * 1000) / 10
      : null;
    finCard("fin_margem_lucro", "Margem de lucro do período",
      margemPct, "percent",
      "Lucro ÷ faturamento do período (Fase 7).",
      margemCmpPct,
      `Lucro ${r.result.lucroCents} sobre faturamento `
      + `${r.result.faturamentoCents} (centavos).`,
      margemPct === null
        ? "Faturamento não positivo no período: margem não "
          + "calculada."
        : undefined);
    finCard("fin_caixa_liquido", "Caixa líquido do período",
      r.result.caixaLiquidoCents, "money",
      "Entradas − saídas realizadas no período, transferência "
      + "interna neutra (Fase 7). Separado de lucro.",
      c?.result.caixaLiquidoCents);
    finCard("fin_entradas", "Entradas realizadas no período",
      r.result.recebimentosCents, "money",
      "Baixas de entrada do período (sinal entra no caixa, "
      + "não no faturamento).",
      c?.result.recebimentosCents);
    finCard("fin_saidas", "Saídas realizadas no período",
      r.result.pagamentosCents, "money",
      "Baixas de saída do período, transferência interna "
      + "neutra.",
      c?.result.pagamentosCents);
    finCard("fin_saldo_atual", "Saldo em caixa agora",
      r.cash.currentBalanceCents, "money",
      "Soma dos saldos derivados das contas ativas agora "
      + "(Fase 7).",
      undefined,
      `Saldo ao fim do período: `
      + `${r.cash.closingBalanceCents} centavos. Fotografia `
      + "de agora; sem comparativo.");

    const buckets: any[] = r.forecast.buckets;
    const openReceivable = buckets.reduce(
      (a, b) => a + b.receivableCents, 0);
    const openPayable = buckets.reduce(
      (a, b) => a + b.payableCents, 0);
    const bucketsTruncated = buckets.length >= 92;
    const openCoverage = bucketsTruncated
      ? "Previsão da Fase 7 lista até 92 datas de vencimento; "
        + "havendo mais datas, o total aberto pode estar "
        + "parcial."
      : undefined;
    finCard("fin_a_receber_aberto", "A receber aberto agora",
      openReceivable, "money",
      "Títulos a receber abertos agora, somados dos "
      + "vencimentos da previsão da Fase 7.",
      undefined, "Fotografia de agora; sem comparativo.",
      openCoverage);
    finCard("fin_a_receber_vencido", "A receber vencido agora",
      r.forecast.overdueReceivableCents, "money",
      "Títulos a receber abertos com vencimento anterior a "
      + "hoje (Fase 7).",
      undefined, "Fotografia de agora; sem comparativo.");
    finCard("fin_a_pagar_aberto", "A pagar aberto agora",
      openPayable, "money",
      "Títulos a pagar abertos agora, somados dos vencimentos "
      + "da previsão da Fase 7.",
      undefined, "Fotografia de agora; sem comparativo.",
      openCoverage);
    finCard("fin_a_pagar_vencido", "A pagar vencido agora",
      r.forecast.overduePayableCents, "money",
      "Títulos a pagar abertos com vencimento anterior a hoje "
      + "(Fase 7).",
      undefined, "Fotografia de agora; sem comparativo.");

    const projectedAt = (days: number) => {
      const limit = addDaysToDateKey(today, days);
      let projected = r.cash.currentBalanceCents;
      for (const b of buckets) {
        if (b.date <= limit) projected = b.projectedBalanceCents;
        else break;
      }
      return projected;
    };
    finCard("fin_previsao_caixa_7d",
      "Previsão de caixa em 7 dias", projectedAt(7), "money",
      "Saldo atual + vencimentos abertos até hoje+7, com "
      + "atrasados acumulados em hoje (Fase 7). Previsão não "
      + "é dinheiro em caixa.",
      undefined, "Fotografia de agora; sem comparativo.");
    finCard("fin_previsao_caixa_30d",
      "Previsão de caixa em 30 dias", projectedAt(30), "money",
      "Saldo atual + vencimentos abertos até hoje+30, com "
      + "atrasados acumulados em hoje (Fase 7). Previsão não "
      + "é dinheiro em caixa.",
      undefined, "Fotografia de agora; sem comparativo.");
    finCard("fin_adiantamento_clientes",
      "Adiantamento de clientes", r.competence.advanceBalanceCents,
      "money",
      "Saldo de sinal/crédito ainda não convertido em receita "
      + "ao fim do período (passivo, não faturamento).",
      c?.competence.advanceBalanceCents);

    const pend = r.pendencies;
    const pendCount = pend.cardFeeUnknown
      + pend.ordersCostIncomplete
      + pend.ordersRevenuePostingMissing;
    finCard("fin_pendencias", "Pendências financeiras do período",
      pendCount, "number",
      "Taxa de cartão desconhecida + encomendas com custo "
      + "incompleto + encomendas sem posting de receita, no "
      + "período (Fase 7).",
      c ? c.pendencies.cardFeeUnknown
        + c.pendencies.ordersCostIncomplete
        + c.pendencies.ordersRevenuePostingMissing
        : undefined);
    tables.push({
      key: "fin_pendencias_detalhe",
      title: "Pendências financeiras do período",
      columns: [
        { key: "pendencia", label: "Pendência", format: "text" },
        { key: "quantidade", label: "Quantidade",
          format: "number" },
        { key: "valor", label: "Valor", format: "money" },
      ],
      rows: [
        { pendencia: "Taxa de cartão desconhecida",
          quantidade: pend.cardFeeUnknown, valor: null },
        { pendencia: "Encomendas com custo incompleto",
          quantidade: pend.ordersCostIncomplete, valor: null },
        { pendencia: "Encomendas sem posting de receita",
          quantidade: pend.ordersRevenuePostingMissing,
          valor: null },
        { pendencia: "Lançamentos estimativa abertos",
          quantidade: null, valor: pend.estimateEntriesCents },
        { pendencia: "Lançamentos sem categoria",
          quantidade: null, valor: pend.unclassifiedEntriesCents },
        { pendencia: "Caixa sem categoria",
          quantidade: null, valor: pend.unclassifiedCashCents },
        { pendencia: "Lançamentos legados vinculados",
          quantidade: pend.linkedLegacyEntries, valor: null },
      ],
      note: frozenNote,
    });
    if (r.forecast.overduePayableCents > 0) attention.push({
      key: "fin_a_pagar_vencido", label: "Contas a pagar vencidas",
      count: overdueTitles.pagar, href: "/financeiro", severity: "critico",
      detail: `${r.forecast.overduePayableCents} centavos `
        + "vencidos agora.",
    });
    if (r.forecast.overdueReceivableCents > 0) attention.push({
      key: "fin_a_receber_vencido",
      label: "Contas a receber vencidas",
      count: overdueTitles.receber, href: "/financeiro", severity: "atencao",
      detail: `${r.forecast.overdueReceivableCents} centavos `
        + "vencidos agora.",
    });
    if (pendCount > 0) attention.push({
      key: "fin_pendencias", label: "Pendências financeiras",
      count: pendCount, href: "/financeiro", severity: "atencao",
    });

    series.push({
      key: "fin_caixa_liquido_dia",
      label: "Caixa líquido realizado por dia (centavos)",
      points: (r.cash.byDay as any[]).map((d) => ({
        label: d.date, value: d.netCents,
      })),
    });
    series.push({
      key: "fin_entradas_dia",
      label: "Entradas realizadas por dia (centavos)",
      points: (r.cash.byDay as any[]).map((d) => ({
        label: d.date, value: d.inflowCents,
      })),
    });
    series.push({
      key: "fin_saidas_dia",
      label: "Saídas realizadas por dia (centavos)",
      points: (r.cash.byDay as any[]).map((d) => ({
        label: d.date, value: d.outflowCents,
      })),
    });
  }

  return { cards, tables, series, warnings, attention };
}
