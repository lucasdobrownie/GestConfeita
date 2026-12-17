"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";

/**
 * Fase 8 — Painel inicial e Relatórios/indicadores.
 * A UI só apresenta o que a API devolve: valores sensíveis já vêm
 * filtrados por papel no servidor (owner/admin por padrão); nada é
 * buscado "por fora" para revelar valor escondido. Money = centavos,
 * percent = pontos percentuais (12.5 → 12,5%).
 */

type Format = "money" | "number" | "percent" | "text";
type Card = {
  key: string; label: string; value: number | string | null;
  format: Format; detail?: string; formula?: string; source?: string;
  coverage?: string;
  comparison?: { delta: number | null; percent: number | null;
    note?: string } | null;
};
type AnalyticsData = {
  meta: {
    title: string; periodLabel: string; comparisonLabel?: string;
    timezone: string; asOf: string; role: string;
    permissions: { operational: boolean; commercial: boolean;
      financial: boolean; customerNames: boolean;
      canConfigure: boolean };
    filters?: Record<string, string>; warnings: string[];
  };
  attention: { key: string; label: string; count: number;
    href: string; severity: string; detail?: string }[];
  cards: Card[];
  series: { key: string; label: string; format?: Format;
    points: { label: string; value: number | null }[] }[];
  tables: { key: string; title: string; note?: string;
    columns: { key: string; label: string; format?: Format }[];
    rows: Record<string, unknown>[] }[];
  goals: { id: string; metricKey: string; label: string;
    targetValue: number; actualValue: number | null;
    progress: number | null; state: string; detail?: string }[];
  alerts: { key: string; label: string; detail?: string;
    href?: string; severity: string }[];
};

const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white px-4 "
  + "py-2 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-2xl border border-[#e5d5c3] bg-white p-4";
const chip = (active: boolean) =>
  `whitespace-nowrap rounded-full px-3.5 py-2 text-sm font-semibold ${
    active ? "bg-[#3b2416] text-[#fff8ef]"
      : "border border-[#e5d5c3] bg-white"}`;

export function fmtValue(v: unknown, format?: Format): string {
  if (v === null || v === undefined || v === "") return "—";
  if (format === "text" || typeof v === "string") return String(v);
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (format === "money")
    return (n / 100).toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
  if (format === "percent")
    return `${n.toLocaleString("pt-BR",
      { maximumFractionDigits: 1 })}%`;
  return n.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
}
const signed = (v: number | null | undefined, format?: Format) =>
  v === null || v === undefined ? null
    : `${v > 0 ? "+" : ""}${fmtValue(v, format)}`;
const fmtAsOf = (iso: string, tz: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso
    : d.toLocaleString("pt-BR", { timeZone: tz,
        day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit" });
};
const SEVERITY: Record<string, { dot: string; label: string }> = {
  alta: { dot: "bg-[#b3261e]", label: "Alta" },
  critica: { dot: "bg-[#b3261e]", label: "Crítica" },
  media: { dot: "bg-[#c47b3a]", label: "Média" },
  baixa: { dot: "bg-[#8a6d52]", label: "Baixa" },
  info: { dot: "bg-[#8a6d52]", label: "Info" },
};
const severity = (s: string) =>
  SEVERITY[s?.toLowerCase()] ?? SEVERITY.info;

const PERIODS = [
  { id: "hoje", label: "Hoje" },
  { id: "7dias", label: "7 dias" },
  { id: "mes", label: "Mês" },
  { id: "mes-anterior", label: "Mês anterior" },
  { id: "personalizado", label: "Personalizado" },
] as const;

const SECTIONS = [
  { id: "visao-geral", label: "Visão geral" },
  { id: "vendas", label: "Vendas" },
  { id: "produtos", label: "Produtos e categorias" },
  { id: "clientes", label: "Clientes" },
  { id: "producao", label: "Produção" },
  { id: "estoque", label: "Estoque" },
  { id: "compras", label: "Compras e fornecedores" },
  { id: "financeiro", label: "Financeiro" },
  { id: "metas", label: "Metas e alertas" },
] as const;

/** Formato de exibição por métrica de meta (plano §3.8). */
const GOAL_METRICS: { key: string; label: string; format: Format;
  periodKind: string }[] = [
  { key: "faturamento_mensal", label: "Faturamento entregue mensal",
    format: "money", periodKind: "mensal" },
  { key: "encomendas_entregues_mes", label: "Encomendas entregues no mês",
    format: "number", periodKind: "mensal" },
  { key: "ticket_medio_mensal", label: "Ticket médio mensal",
    format: "money", periodKind: "mensal" },
  { key: "margem_contribuicao_pct", label: "Margem de contribuição (%)",
    format: "percent", periodKind: "mensal" },
  { key: "lucro_mensal", label: "Lucro mensal",
    format: "money", periodKind: "mensal" },
  { key: "perda_producao_pct_max", label: "Perda de produção máxima (%)",
    format: "percent", periodKind: "mensal" },
  { key: "rupturas_max", label: "Rupturas máximas",
    format: "number", periodKind: "janela_movel" },
  { key: "caixa_minimo", label: "Saldo mínimo de caixa",
    format: "money", periodKind: "janela_movel" },
  { key: "clientes_recorrentes_90d", label: "Clientes recorrentes (janela)",
    format: "number", periodKind: "janela_movel" },
];
const goalFormat = (metricKey: string): Format =>
  GOAL_METRICS.find((m) => m.key === metricKey)?.format ?? "number";
const GOAL_STATE: Record<string, string> = {
  sem_meta: "Sem meta", abaixo_do_ritmo: "Abaixo do ritmo",
  no_ritmo: "No ritmo", atingida: "Atingida",
  acima_do_limite: "Acima do limite", dentro_do_limite: "Dentro do limite",
};

type Filters = { categoryId: string; productId: string;
  customerId: string; supplierId: string; status: string };
const EMPTY_FILTERS: Filters = { categoryId: "", productId: "",
  customerId: "", supplierId: "", status: "" };

function useAnalytics(endpoint: string, params: Record<string, string>,
  enabled = true) {
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const qs = useMemo(() => new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== "")).toString(),
    [JSON.stringify(params)]); // eslint-disable-line react-hooks/exhaustive-deps
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api(`${endpoint}?${qs}`));
      setError("");
    } catch (e: any) { setError(e.message); }
    setLoading(false);
  }, [endpoint, qs]);
  useEffect(() => { if (enabled) load(); else setLoading(false); },
    [load, enabled]);
  return { data, loading, error, reload: load, qs };
}

function PeriodPicker({ period, setPeriod, from, setFrom, to, setTo,
  compare, setCompare }: any) {
  return (
    <div className="no-print mb-4">
      <div className="flex gap-2 overflow-x-auto pb-1" role="group"
        aria-label="Período">
        {PERIODS.map((p) => (
          <button key={p.id} type="button" onClick={() => setPeriod(p.id)}
            aria-pressed={period === p.id} className={chip(period === p.id)}>
            {p.label}
          </button>
        ))}
      </div>
      {period === "personalizado" && (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls} htmlFor="an-from">De</label>
            <input id="an-from" type="date" className={inputCls}
              value={from} max={to || undefined}
              onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="an-to">Até</label>
            <input id="an-to" type="date" className={inputCls}
              value={to} min={from || undefined}
              onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
      )}
      <label className="mt-2 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={compare}
          onChange={(e) => setCompare(e.target.checked)} />
        Comparar com o período anterior equivalente
      </label>
    </div>
  );
}

function FilterSelects({ filters, setFilters }: {
  filters: Filters; setFilters: (f: Filters) => void;
}) {
  const [options, setOptions] = useState<Record<string, any[]>>({});
  useEffect(() => {
    const load = (key: string, path: string) =>
      api(path).then((d) => setOptions((o) =>
        ({ ...o, [key]: d.items ?? [] }))).catch(() => {});
    load("categoryId", "/api/categories?scope=produto&pageSize=100");
    load("productId", "/api/products?pageSize=100");
    load("customerId", "/api/customers?pageSize=100");
    load("supplierId", "/api/suppliers?pageSize=100");
  }, []);
  const set = (k: keyof Filters, v: string) =>
    setFilters({ ...filters, [k]: v });
  const select = (k: keyof Filters, label: string) => (
    <div>
      <label className={labelCls} htmlFor={`an-f-${k}`}>{label}</label>
      <select id={`an-f-${k}`} className={inputCls} value={filters[k]}
        onChange={(e) => set(k, e.target.value)}>
        <option value="">Todos</option>
        {(options[k] ?? []).map((o: any) => (
          <option key={o.id} value={o.id}>{o.name}</option>))}
      </select>
    </div>
  );
  const active = Object.values(filters).some(Boolean);
  return (
    <fieldset className="no-print mb-4 rounded-2xl border border-[#e5d5c3] bg-white p-4">
      <legend className="px-1 text-sm font-bold">Filtros (opcionais)</legend>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
        {select("categoryId", "Categoria")}
        {select("productId", "Produto")}
        {select("customerId", "Cliente")}
        {select("supplierId", "Fornecedor")}
        <div>
          <label className={labelCls} htmlFor="an-f-status">Status</label>
          <input id="an-f-status" className={inputCls}
            value={filters.status} placeholder="Ex.: entregue"
            onChange={(e) => set("status", e.target.value)} />
        </div>
      </div>
      {active && (
        <button type="button" className={`${btnGhost} mt-3`}
          onClick={() => setFilters(EMPTY_FILTERS)}>
          Limpar filtros
        </button>
      )}
    </fieldset>
  );
}

function Attention({ items }: { items: AnalyticsData["attention"] }) {
  if (!items.length) return null;
  return (
    <section aria-label="Precisa de atenção agora" className="mb-5">
      <h2 className="mb-2 text-lg font-bold">Precisa de atenção agora</h2>
      <ul className="grid gap-2 sm:grid-cols-2">
        {items.map((a) => (
          <li key={a.key}>
            <a href={a.href}
              className="flex items-center gap-3 rounded-2xl border border-[#e5d5c3] bg-white p-3.5">
              <span aria-hidden
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${severity(a.severity).dot}`} />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{a.label}</span>
                {a.detail && (
                  <span className="block text-sm text-[#7a5c44]">
                    {a.detail}</span>)}
              </span>
              <span className="rounded-full bg-[#f3e2cf] px-2.5 py-0.5 font-bold">
                {fmtValue(a.count, "number")}</span>
              <span aria-hidden className="text-[#c47b3a]">›</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Cards({ cards }: { cards: Card[] }) {
  if (!cards.length) return null;
  return (
    <section aria-label="Indicadores" className="mb-5">
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
        {cards.map((c) => {
          const delta = signed(c.comparison?.delta, c.format);
          const pct = c.comparison?.percent;
          return (
            <article key={c.key} className={cardCls}>
              <h3 className="text-sm font-medium text-[#7a5c44]">
                {c.label}</h3>
              {c.value === null || c.value === undefined ? (
                <p className="mt-1 text-lg font-bold text-[#7a5c44]">
                  Ainda sem base</p>
              ) : (
                <p className="mt-1 break-words text-xl font-bold sm:text-2xl">
                  {fmtValue(c.value, c.format)}</p>
              )}
              {c.detail && (
                <p className="mt-1 text-sm text-[#7a5c44]">{c.detail}</p>)}
              {c.comparison && (delta || pct !== null && pct !== undefined) && (
                <p className="mt-1 text-sm font-semibold">
                  {delta}
                  {pct !== null && pct !== undefined &&
                    ` (${pct > 0 ? "+" : ""}${fmtValue(pct, "percent")})`}
                  <span className="font-normal text-[#7a5c44]">
                    {" "}vs. período anterior</span>
                </p>
              )}
              {c.comparison?.note && (
                <p className="mt-1 text-sm text-[#7a5c44]">
                  {c.comparison.note}</p>)}
              {(c.formula || c.source || c.coverage) && (
                <details className="no-print mt-2 text-sm">
                  <summary className="cursor-pointer font-semibold text-[#c47b3a]">
                    Como é calculado</summary>
                  {c.formula && <p className="mt-1">{c.formula}</p>}
                  {c.source && (
                    <p className="mt-1 text-[#7a5c44]">
                      Fonte: {c.source}</p>)}
                  {c.coverage && (
                    <p className="mt-1 text-[#7a5c44]">
                      Cobertura: {c.coverage}</p>)}
                </details>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

/** Barras verticais em SVG próprio; valores também em texto (details). */
function SeriesChart({ s }: { s: AnalyticsData["series"][number] }) {
  const pts = s.points.filter((p) => p.value !== null);
  if (!pts.length)
    return (
      <section className={`${cardCls} mb-5`}>
        <h3 className="font-bold">{s.label}</h3>
        <p className="mt-1 text-sm text-[#7a5c44]">
          Sem movimento no período.</p>
      </section>);
  const values = pts.map((p) => p.value as number);
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const W = 640, H = 220, base = 24, top = 28;
  const plotH = H - base - top;
  const zeroY = top + (max / span) * plotH;
  const slot = W / pts.length;
  const barW = Math.min(56, slot * 0.62);
  const every = Math.ceil(pts.length / 12);
  return (
    <section className={`${cardCls} mb-5`} aria-label={s.label}>
      <h3 className="font-bold">{s.label}</h3>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-2 w-full"
        role="img" aria-label={`Gráfico de barras: ${s.label}`}>
        <line x1={0} x2={W} y1={zeroY} y2={zeroY}
          stroke="#e5d5c3" strokeWidth={1.5} />
        {pts.map((p, i) => {
          const v = p.value as number;
          const h = Math.max(2, (Math.abs(v) / span) * plotH);
          const x = i * slot + (slot - barW) / 2;
          const y = v >= 0 ? zeroY - h : zeroY;
          return (
            <g key={`${p.label}-${i}`}>
              <rect x={x} y={y} width={barW} height={h} rx={3}
                fill={v >= 0 ? "#c47b3a" : "#b3261e"}>
                <title>{`${p.label}: ${fmtValue(v, s.format)}`}</title>
              </rect>
              {pts.length <= 14 && (
                <text x={x + barW / 2} y={v >= 0 ? y - 5 : y + h + 13}
                  textAnchor="middle" fontSize={12} fill="#3b2416">
                  {fmtValue(v, s.format)}</text>)}
              {i % every === 0 && (
                <text x={x + barW / 2} y={H - 6} textAnchor="middle"
                  fontSize={12} fill="#7a5c44">{p.label}</text>)}
            </g>
          );
        })}
      </svg>
      <details className="mt-1 text-sm">
        <summary className="cursor-pointer font-semibold text-[#c47b3a]">
          Valores em texto</summary>
        <ul className="mt-1 grid grid-cols-2 gap-x-4 sm:grid-cols-3">
          {s.points.map((p, i) => (
            <li key={i} className="flex justify-between gap-2 py-0.5">
              <span className="text-[#7a5c44]">{p.label}</span>
              <strong>{fmtValue(p.value, s.format)}</strong>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

/** Ranking horizontal a partir da própria tabela (mesmos valores). */
function RankingBars({ t }: { t: AnalyticsData["tables"][number] }) {
  const numCol = t.columns.find((c) =>
    c.format && c.format !== "text");
  const labelCol = t.columns.find((c) => c !== numCol);
  if (!numCol || !labelCol || t.rows.length < 2 || t.rows.length > 15)
    return null;
  const rows = t.rows
    .map((r) => ({ label: String(r[labelCol.key] ?? "—"),
      value: Number(r[numCol.key]) }))
    .filter((r) => Number.isFinite(r.value));
  if (rows.length < 2) return null;
  const max = Math.max(...rows.map((r) => Math.abs(r.value)), 1);
  return (
    <div className="mb-3" aria-label={`Ranking: ${t.title}`}>
      {rows.map((r, i) => (
        <div key={i} className="mb-1.5">
          <p className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate">{r.label}</span>
            <strong className="whitespace-nowrap">
              {fmtValue(r.value, numCol.format)}</strong>
          </p>
          <div className="h-2.5 overflow-hidden rounded-full bg-[#f3e2cf]">
            <div className="h-full rounded-full bg-[#c47b3a]"
              style={{ width: `${Math.max(2,
                (Math.abs(r.value) / max) * 100)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function Tables({ tables }: { tables: AnalyticsData["tables"] }) {
  return (<>
    {tables.map((t) => (
      <section key={t.key} className={`${cardCls} mb-5`}>
        <h3 className="mb-2 font-bold">{t.title}</h3>
        {t.rows.length === 0 ? (
          <p className="text-sm text-[#7a5c44]">
            Sem registros no período com os filtros atuais.</p>
        ) : (<>
          <RankingBars t={t} />
          <div className="overflow-x-auto">
            <table className="w-full min-w-[420px] text-sm">
              <thead>
                <tr className="border-b border-[#e5d5c3] text-left">
                  {t.columns.map((c) => (
                    <th key={c.key} scope="col"
                      className={`py-2 pr-3 font-semibold ${
                        c.format && c.format !== "text"
                          ? "text-right" : ""}`}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {t.rows.map((r, i) => (
                  <tr key={i} className="border-b border-[#f3e2cf]">
                    {t.columns.map((c) => (
                      <td key={c.key}
                        className={`py-2 pr-3 align-top ${
                          c.format && c.format !== "text"
                            ? "text-right whitespace-nowrap" : ""}`}>
                        {c.key === "href" && typeof r[c.key] === "string"
                          ? <a className="font-semibold text-[#c47b3a]"
                              href={r[c.key] as string}>Ver na operação</a>
                          : fmtValue(r[c.key], c.format)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>)}
        {t.note && (
          <p className="mt-2 text-sm text-[#7a5c44]">{t.note}</p>)}
      </section>
    ))}
  </>);
}

function Goals({ goals }: { goals: AnalyticsData["goals"] }) {
  if (!goals.length) return null;
  return (
    <section aria-label="Metas" className={`${cardCls} mb-5`}>
      <h3 className="mb-3 font-bold">Metas</h3>
      <ul className="grid gap-4 sm:grid-cols-2">
        {goals.map((g) => {
          const format = goalFormat(g.metricKey);
          // progress: razão 0–1 (defensivo: >1,5 é lido como %).
          const ratio = g.progress === null ? null
            : g.progress > 1.5 ? g.progress / 100 : g.progress;
          const pct = ratio === null ? null
            : Math.round(ratio * 1000) / 10;
          return (
            <li key={g.id}>
              <p className="flex items-baseline justify-between gap-3">
                <strong>{g.label}</strong>
                <span className="rounded-full bg-[#f3e2cf] px-2.5 py-0.5 text-sm font-semibold">
                  {GOAL_STATE[g.state] ?? g.state}</span>
              </p>
              <p className="mt-0.5 text-sm text-[#7a5c44]">
                {fmtValue(g.actualValue, format)} de{" "}
                {fmtValue(g.targetValue, format)}
                {pct !== null &&
                  ` · ${fmtValue(pct, "percent")} do alvo`}
              </p>
              <div className="mt-1.5 h-3 overflow-hidden rounded-full bg-[#f3e2cf]"
                role="progressbar" aria-label={g.label}
                aria-valuenow={pct ?? undefined} aria-valuemin={0}
                aria-valuemax={100}>
                <div className="h-full rounded-full bg-[#c47b3a]"
                  style={{ width: `${Math.min(100,
                    Math.max(0, pct ?? 0))}%` }} />
              </div>
              {g.detail && (
                <p className="mt-1 text-sm text-[#7a5c44]">{g.detail}</p>)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Alerts({ alerts }: { alerts: AnalyticsData["alerts"] }) {
  if (!alerts.length) return null;
  return (
    <section aria-label="Alertas" className="mb-5">
      <h3 className="mb-2 font-bold">Alertas</h3>
      <ul className="grid gap-2">
        {alerts.map((a) => {
          const inner = (<>
            <span aria-hidden
              className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${severity(a.severity).dot}`} />
            <span>
              <strong>{a.label}</strong>
              <span className="text-[#7a5c44]">
                {" "}· {severity(a.severity).label}</span>
              {a.detail && (
                <span className="block text-sm text-[#7a5c44]">
                  {a.detail}</span>)}
            </span>
          </>);
          return (
            <li key={a.key} className="rounded-2xl border border-[#e5d5c3] bg-white p-3.5">
              {a.href
                ? <a href={a.href} className="flex gap-3">{inner}</a>
                : <div className="flex gap-3">{inner}</div>}
            </li>);
        })}
      </ul>
    </section>
  );
}

/** Metas/configurações — só renderiza com canConfigure (owner/admin). */
function GoalsConfig({ onChanged }: { onChanged: () => void }) {
  const [settings, setSettings] = useState<any>(null);
  const [goals, setGoals] = useState<any[]>([]);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [metricKey, setMetricKey] = useState(GOAL_METRICS[0].key);
  const [target, setTarget] = useState("");
  const [periodKind, setPeriodKind] = useState(GOAL_METRICS[0].periodKind);
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");

  const load = useCallback(async () => {
    try {
      const [s, g] = await Promise.all([
        api("/api/analytics/settings"), api("/api/analytics/goals")]);
      setSettings(s?.settings ?? s);
      setGoals(Array.isArray(g) ? g : g?.items ?? []);
    } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true); setErr(""); setMsg("");
    try {
      await fn(); setMsg(ok); await load(); onChanged();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };
  const metric = GOAL_METRICS.find((m) => m.key === metricKey)!;
  const setS = (k: string, v: any) =>
    setSettings((s: any) => ({ ...s, [k]: v }));

  return (
    <section aria-label="Configurar metas e permissões"
      className={`${cardCls} no-print mb-5`}>
      <h3 className="font-bold">Metas e configurações</h3>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Valores sensíveis (financeiro, lucro, margem, custo e rankings
        monetários) ficam restritos a owner/admin, salvo liberação
        abaixo. A restrição vale na tela, na API e no CSV.</p>
      {msg && <p role="status" className="mt-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900">{msg}</p>}
      {err && <p role="alert" className="mt-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900">{err}</p>}

      {settings && (
        <form className="mt-4" onSubmit={(e) => {
          e.preventDefault();
          run(() => api("/api/analytics/settings", {
            method: "PUT", body: JSON.stringify({
              memberCommercial: !!settings.memberCommercial,
              memberFinancial: !!settings.memberFinancial,
              viewerOperational: !!settings.viewerOperational,
              recurrenceWindowDays: Number(settings.recurrenceWindowDays),
              inactivityWindowDays: Number(settings.inactivityWindowDays),
              staleItemWindowDays: Number(settings.staleItemWindowDays),
              birthdayLeadDays: Number(settings.birthdayLeadDays),
            }) }), "Configurações salvas.");
        }}>
          <div className="grid gap-2">
            {([
              ["memberCommercial",
                "Permitir member ver valores comerciais agregados"],
              ["memberFinancial",
                "Permitir member ver financeiro e margem"],
              ["viewerOperational",
                "Permitir viewer ver quantidades operacionais (sem valores sensíveis)"],
            ] as const).map(([k, label]) => (
              <label key={k} className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5"
                  checked={!!settings[k]}
                  onChange={(e) => setS(k, e.target.checked)} />
                {label}
              </label>
            ))}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            {([
              ["recurrenceWindowDays", "Janela de recorrência (dias)"],
              ["inactivityWindowDays", "Janela de inatividade (dias)"],
              ["staleItemWindowDays", "Item parado após (dias)"],
              ["birthdayLeadDays", "Aniversários: antecedência (dias)"],
            ] as const).map(([k, label]) => (
              <div key={k}>
                <label className={labelCls} htmlFor={`an-s-${k}`}>
                  {label}</label>
                <input id={`an-s-${k}`} type="number" min={1} required
                  className={inputCls} value={settings[k] ?? ""}
                  onChange={(e) => setS(k, e.target.value)} />
              </div>
            ))}
          </div>
          <button type="submit" disabled={busy}
            className={`${btnCls} mt-3`}>Salvar configurações</button>
        </form>
      )}

      <form className="mt-6 border-t border-[#f3e2cf] pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          const raw = Number(String(target).replace(",", "."));
          if (!Number.isFinite(raw) || raw <= 0) {
            setErr("Informe um alvo maior que zero."); return;
          }
          // Money entra em reais na tela e vai em centavos, como no
          // resto do contrato; percent vai em pontos percentuais.
          const targetValue = metric.format === "money"
            ? Math.round(raw * 100) : raw;
          run(() => api("/api/analytics/goals", {
            method: "POST", body: JSON.stringify({
              metricKey, targetValue, periodKind,
              ...(startsOn ? { startsOn } : {}),
              ...(endsOn ? { endsOn } : {}),
            }) }), "Meta criada.").then(() => setTarget(""));
        }}>
        <h4 className="font-bold">Nova meta</h4>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <div>
            <label className={labelCls} htmlFor="an-g-metric">Métrica</label>
            <select id="an-g-metric" className={inputCls} value={metricKey}
              onChange={(e) => {
                setMetricKey(e.target.value);
                setPeriodKind(GOAL_METRICS.find(
                  (m) => m.key === e.target.value)!.periodKind);
              }}>
              {GOAL_METRICS.map((m) => (
                <option key={m.key} value={m.key}>{m.label}</option>))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="an-g-target">
              Alvo{metric.format === "money" ? " (R$)"
                : metric.format === "percent" ? " (%)" : ""}</label>
            <input id="an-g-target" inputMode="decimal" required
              className={inputCls} value={target}
              placeholder={metric.format === "money" ? "Ex.: 5000,00" : "Ex.: 30"}
              onChange={(e) => setTarget(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="an-g-kind">Apuração</label>
            <select id="an-g-kind" className={inputCls} value={periodKind}
              onChange={(e) => setPeriodKind(e.target.value)}>
              <option value="mensal">Mensal</option>
              <option value="janela_movel">Janela móvel</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls} htmlFor="an-g-from">
                Vigência de (opcional)</label>
              <input id="an-g-from" type="date" className={inputCls}
                value={startsOn}
                onChange={(e) => setStartsOn(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="an-g-to">até</label>
              <input id="an-g-to" type="date" className={inputCls}
                value={endsOn} min={startsOn || undefined}
                onChange={(e) => setEndsOn(e.target.value)} />
            </div>
          </div>
        </div>
        <button type="submit" disabled={busy}
          className={`${btnCls} mt-3`}>Criar meta</button>
      </form>

      {goals.length > 0 && (
        <ul className="mt-5 grid gap-2">
          {goals.map((g: any) => (
            <li key={g.id}
              className="flex items-center gap-3 rounded-xl border border-[#e5d5c3] p-3">
              <span className="min-w-0 flex-1">
                <strong className="block">
                  {g.label ?? GOAL_METRICS.find(
                    (m) => m.key === g.metricKey)?.label ?? g.metricKey}
                </strong>
                <span className="text-sm text-[#7a5c44]">
                  Alvo {fmtValue(g.targetValue, goalFormat(g.metricKey))}
                  {g.periodKind ? ` · ${g.periodKind === "mensal"
                    ? "mensal" : "janela móvel"}` : ""}
                  {g.isActive === false ? " · desativada" : ""}
                </span>
              </span>
              {g.isActive !== false && (
                <button type="button" disabled={busy} className={btnGhost}
                  onClick={() => {
                    if (!confirm("Desativar esta meta? O histórico é preservado."))
                      return;
                    run(() => api(`/api/analytics/goals/${g.id}`,
                      { method: "DELETE" }), "Meta desativada.");
                  }}>
                  Desativar
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AnalyticsShell({ mode }: { mode: "painel" | "relatorios" }) {
  const [period, setPeriod] = useState<string>("mes");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [compare, setCompare] = useState(true);
  const [section, setSection] = useState<string>("visao-geral");
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const customReady = period !== "personalizado" || (from && to);
  const params: Record<string, string> = {
    period,
    ...(period === "personalizado" ? { from, to } : {}),
    compare: compare ? "1" : "0",
    ...(mode === "relatorios" ? { section, ...filters } : {}),
  };
  useEffect(() => {
    if (mode !== "relatorios") return;
    const s = new URLSearchParams(window.location.search).get("section");
    if (s && SECTIONS.some((x) => x.id === s)) setSection(s);
  }, [mode]);
  const { data, loading, error, reload, qs } = useAnalytics(
    mode === "painel" ? "/api/analytics/dashboard"
      : "/api/analytics/reports", params, !!customReady);
  const exportQs = mode === "painel"
    ? new URLSearchParams({ section: "visao-geral", ...params }).toString()
    : qs;
  const meta = data?.meta;
  const empty = data && !data.attention.length && !data.cards.length
    && !data.series.length && !data.tables.length
    && !data.goals.length && !data.alerts.length;

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-5">
      <ModuleNav active={mode === "painel" ? "dashboard" : "reports"} />
      <header className="mb-4">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · {mode === "painel" ? "PAINEL" : "RELATÓRIOS"}</p>
        <h1 className="text-3xl font-bold">
          {meta?.title ?? (mode === "painel"
            ? "Painel" : "Relatórios e indicadores")}</h1>
        {meta && (
          <p className="mt-1 text-sm text-[#7a5c44]">
            {meta.periodLabel}
            {meta.comparisonLabel &&
              <> · comparado com {meta.comparisonLabel}</>}
            {" "}· fuso {meta.timezone} · atualizado em{" "}
            {fmtAsOf(meta.asOf, meta.timezone)}
          </p>
        )}
      </header>

      {/* Cabeçalho só da impressão (PDF pelo navegador). */}
      {meta && (
        <div className="print-only mb-4">
          <h1>{meta.title}</h1>
          <p>Período: {meta.periodLabel}
            {meta.comparisonLabel &&
              ` · Comparação: ${meta.comparisonLabel}`}</p>
          <p>Fuso: {meta.timezone} · Gerado em{" "}
            {fmtAsOf(meta.asOf, meta.timezone)}</p>
          {meta.filters && Object.keys(meta.filters).length > 0 && (
            <p>Filtros: {Object.entries(meta.filters)
              .map(([k, v]) => `${k}=${v}`).join(" · ")}</p>)}
        </div>
      )}

      <PeriodPicker period={period} setPeriod={setPeriod}
        from={from} setFrom={setFrom} to={to} setTo={setTo}
        compare={compare} setCompare={setCompare} />

      {mode === "relatorios" && (<>
        <div className="no-print mb-4 flex gap-2 overflow-x-auto pb-1"
          role="tablist" aria-label="Seções do relatório">
          {SECTIONS.map((s) => (
            <button key={s.id} type="button" role="tab"
              aria-selected={section === s.id}
              onClick={() => setSection(s.id)}
              className={chip(section === s.id)}>{s.label}</button>
          ))}
        </div>
        <FilterSelects filters={filters} setFilters={setFilters} />
      </>)}

      <div className="no-print mb-5 flex flex-wrap gap-2">
        <a className={btnGhost}
          href={`/api/analytics/export?${exportQs}`}>
          Exportar CSV</a>
        <button type="button" className={btnGhost}
          onClick={() => window.print()}>
          Imprimir / salvar em PDF</button>
        <button type="button" className={btnGhost} onClick={reload}
          disabled={loading}>Atualizar</button>
      </div>

      {!customReady && (
        <p className="mb-4 rounded-xl bg-[#f3e2cf] px-4 py-3 text-sm font-medium">
          Escolha as datas inicial e final do período personalizado.</p>)}
      {error && (
        <div role="alert"
          className="mb-4 rounded-xl bg-[#fdecea] px-4 py-3 text-sm font-medium text-[#b3261e]">
          <p>{error}</p>
          <button type="button" className={`${btnGhost} mt-2`}
            onClick={reload}>Tentar de novo</button>
        </div>)}
      {loading && !data && <p>Carregando indicadores…</p>}
      {loading && data && (
        <p className="no-print mb-3 text-sm text-[#7a5c44]">
          Atualizando…</p>)}

      {data && (<>
        {meta!.warnings?.length > 0 && (
          <div className="mb-5 rounded-2xl border border-[#e5d5c3] bg-[#fdf3e3] p-4">
            <h2 className="font-bold">Avisos de cobertura</h2>
            <ul className="mt-1 list-disc pl-5 text-sm">
              {meta!.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          </div>
        )}
        <Attention items={data.attention} />
        <Cards cards={data.cards} />
        {data.series.map((s) => <SeriesChart key={s.key} s={s} />)}
        <Goals goals={data.goals} />
        <Tables tables={data.tables} />
        <Alerts alerts={data.alerts} />
        {mode === "relatorios" && section === "metas"
          && meta!.permissions.canConfigure && (
            <GoalsConfig onChanged={reload} />)}
        {mode === "relatorios" && section === "metas"
          && !meta!.permissions.canConfigure && (
            <p className="mb-5 rounded-xl bg-[#f3e2cf] px-4 py-3 text-sm font-medium">
              Metas e configurações de permissão são gerenciadas por
              owner/admin.</p>)}
        {empty && (
          <section className={`${cardCls} mb-5 text-center`}>
            <h2 className="font-bold">Sem movimento no período</h2>
            <p className="mt-1 text-sm text-[#7a5c44]">
              {meta!.periodLabel} — nenhum indicador com base ainda.
              Cadastre produtos, clientes e encomendas para o painel
              começar a medir; nenhum número de exemplo é mostrado.</p>
            <p className="no-print mt-3 flex flex-wrap justify-center gap-2">
              <a className={btnGhost} href="/produtos">Produtos</a>
              <a className={btnGhost} href="/clientes">Clientes</a>
              <a className={btnGhost} href="/encomendas">Encomendas</a>
            </p>
          </section>
        )}
        {mode === "painel" && (
          <nav aria-label="Relatórios detalhados"
            className="no-print mb-5">
            <h2 className="mb-2 font-bold">Relatórios detalhados</h2>
            <p className="flex flex-wrap gap-2">
              {SECTIONS.map((s) => (
                <a key={s.id} className={btnGhost}
                  href={`/relatorios?section=${s.id}`}>{s.label}</a>
              ))}
            </p>
          </nav>
        )}
      </>)}
    </main>
  );
}

export function AnalyticsDashboard() {
  return <AnalyticsShell mode="painel" />;
}
export function AnalyticsReports() {
  return <AnalyticsShell mode="relatorios" />;
}
export default AnalyticsDashboard;
