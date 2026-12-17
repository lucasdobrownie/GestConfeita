"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// Fase 3 — Precificação profissional (relatório, simulador, configurações,
// revisões). Mobile-first, cartões sem rolagem horizontal. Todos os valores
// vêm recalculados do servidor (/api/pricing/**); a tela nunca calcula preço
// oficial nem envia totais. Bases percentuais sempre rotuladas: markup é
// lucro % sobre o custo completo; imposto/taxa/comissão são % sobre o preço
// de venda (gross-up no servidor).

const inputCls = "w-full min-w-0 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2.5 outline-none focus:border-[#c47b3a] disabled:opacity-50";
const labelCls = "block text-sm font-medium mb-1";
const btnPrimary = "rounded-full bg-[#c47b3a] px-5 py-3 font-bold text-white disabled:opacity-40";
const btnDark = "rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white disabled:opacity-40";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold disabled:opacity-40";
const cardCls = "rounded-3xl bg-white p-4 shadow-sm sm:p-6";

const brl = (v: any) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v))
  ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const pct = (v: any) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v))
  ? "—" : `${Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`);
const num = (v: any) => { const n = Number(String(v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : NaN; };
const numOrNull = (v: any) => (v === "" || v === null || v === undefined || Number.isNaN(num(v)) ? null : num(v));
const fmtDate = (v: any) => (v ? new Date(v).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—");
const qtyFmt = (v: any) => (v === null || v === undefined ? "—"
  : Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 4 }));

async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, { headers: { "content-type": "application/json" }, ...init });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || `Erro ${r.status} ao falar com o servidor.`);
  return data;
}

const STATES: { id: string; label: string }[] = [
  { id: "abaixo_do_custo", label: "Abaixo do custo" },
  { id: "abaixo_da_meta", label: "Abaixo da meta" },
  { id: "sem_preco", label: "Sem preço" },
  { id: "incompleto", label: "Custo incompleto" },
  { id: "desatualizado", label: "Desatualizado" },
  { id: "sem_ficha", label: "Sem ficha" },
  { id: "sem_configuracao", label: "Sem configuração" },
  { id: "ok", label: "OK" },
];
const stateLabel = (s: string) => STATES.find((x) => x.id === s)?.label ?? s;
const stateBadge = (s: string) => s === "ok"
  ? "bg-green-100 text-green-900"
  : ["abaixo_do_custo", "incompleto", "sem_ficha"].includes(s)
    ? "bg-red-100 text-red-900" : "bg-amber-100 text-amber-900";

const BLOCKER_LABEL: Record<string, string> = {
  sem_variacao: "variação não encontrada",
  sem_ficha_publicada: "sem ficha principal publicada vinculada",
  sem_configuracao_ativa: "sem configuração de precificação ativa",
  configuracao_nao_ativa: "a configuração usada na prévia não é a ativa",
  custo_incompleto: "custo incompleto (ingrediente ou premissa faltante)",
  custo_zero: "custo completo zerado",
};
const ALERT_LABEL: Record<string, string> = {
  sem_configuracao: "Sem configuração ativa: valores só com o custo da ficha (premissas zero).",
  custo_incompleto: "Custo incompleto: o total conhecido é parcial e está subestimado.",
  custo_zero: "Custo completo zerado: confira a ficha e as premissas.",
  sem_preco: "Variação sem preço de venda cadastrado.",
  abaixo_do_custo: "Preço atual abaixo do preço mínimo (prejuízo estimado após impostos/taxas).",
  abaixo_da_meta: "Preço atual abaixo da meta de lucro sobre o custo.",
};
const MISSING_LABEL: Record<string, string> = {
  ingrediente_sem_preco: "ingrediente sem preço vigente",
  tarifa_energia: "tarifa de energia não configurada (consumo em kWh informado)",
  tarifa_gas: "tarifa de gás não configurada (consumo em kg informado)",
  tarifa_agua: "tarifa de água não configurada (consumo em litros informado)",
  valor_hora: "valor/hora da mão de obra não informado (nem na ficha, nem padrão da empresa)",
};
const INDIRECT_LABEL: Record<string, string> = {
  percentual_producao: "% sobre o custo de produção",
  valor_unidade: "valor por unidade vendável",
  valor_hora: "valor por hora de produção",
  bolo_mensal: "bolo mensal de despesas indiretas rateado",
};
const ROUNDING_LABEL: Record<string, string> = {
  half_up: "Arredondar para o centavo mais próximo",
  para_cima: "Arredondar para cima no centavo",
  comercial: "Preço comercial (terminado em ,90/,99)",
};
const TRIGGER_LABEL: Record<string, string> = {
  preco_ingrediente: "Preço de ingrediente mudou",
  configuracao: "Configuração de precificação mudou",
  nova_versao_receita: "Nova versão de receita publicada",
  vinculo_escala: "Vínculo/escala da ficha mudou",
};
const SNAPSHOT_REASON: Record<string, string> = {
  simulacao_salva: "Simulação salva",
  aplicacao: "Aplicação de preço",
  manual: "Preço manual",
  revisao: "Revisão",
};
const ROLE_LABEL: Record<string, string> = {
  owner: "proprietária(o)", admin: "administradora(or)",
  member: "membro", viewer: "somente leitura",
};

type Tab = "relatorio" | "simulador" | "configuracoes" | "revisoes";

export default function Pricing() {
  const [tab, setTab] = useState<Tab>("relatorio");
  const [role, setRole] = useState<string>("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState<any[]>([]);
  const [activeSetting, setActiveSetting] = useState<any | null>(null);
  const [variantOptions, setVariantOptions] = useState<any[]>([]);
  const [simVariantId, setSimVariantId] = useState("");
  const [simMarkup, setSimMarkup] = useState<number | null>(null);
  const isAdmin = role === "owner" || role === "admin";
  const canWrite = role !== "" && role !== "viewer";

  const loadSettings = useCallback(async () => {
    const d = await api("/api/pricing/settings");
    setSettings(d.items ?? []);
    setActiveSetting(d.active ?? null);
    if (d.role) setRole(d.role);
    return d;
  }, []);
  const loadVariantOptions = useCallback(async () => {
    const d = await api("/api/pricing/report?pageSize=500&sort=nome&order=asc");
    setVariantOptions(d.items ?? []);
    if (d.role) setRole(d.role);
    return d;
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const aba = params.get("aba");
    const variacao = params.get("variacao") ?? "";
    const markup = params.get("markup");
    if (variacao) { setSimVariantId(variacao); setTab("simulador"); }
    else if (aba === "configuracoes" || aba === "revisoes" || aba === "simulador") setTab(aba);
    if (markup !== null && Number.isFinite(Number(markup))) {
      setSimMarkup(Math.min(500, Math.max(0, Number(markup))));
    }
    loadSettings().catch((e) => setErr(e.message));
    loadVariantOptions().catch(() => {});
  }, [loadSettings, loadVariantOptions]);

  function openSimulator(variantId: string, markup?: number | null) {
    setSimVariantId(variantId);
    setSimMarkup(markup ?? null);
    setTab("simulador");
    setErr(""); setMsg("");
    window.scrollTo({ top: 0 });
  }

  const nav = (
    <nav className="mb-5 flex gap-2 overflow-x-auto pb-1" aria-label="Módulos">
      {[
        { label: "Produtos", href: "/produtos" }, { label: "Receitas", href: "/receitas" },
        { label: "Precificação", href: "/precificacao" }, { label: "Estoque", href: "/estoque" }, { label: "Compras", href: "/compras" },
        { label: "Ingredientes", href: "/ingredientes" }, { label: "Categorias", href: "/categorias" }, { label: "Fornecedores", href: "/fornecedores" },
      ].map((n) => (
        <a key={n.href} href={n.href} className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${n.href === "/precificacao" ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>{n.label}</a>
      ))}
    </nav>
  );

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">GESTCONFEITA · NÚCLEO OPERACIONAL</p>
        <h1 className="text-3xl font-bold">Precificação</h1>
        <p className="text-sm opacity-70">
          Preço mínimo, preço sugerido e lucro estimado por produto — ambiente privado de
          desenvolvimento, Fase 3.{role ? ` Seu papel: ${ROLE_LABEL[role] ?? role}.` : ""}
        </p>
      </header>
      {nav}
      <div className="mb-5 flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label="Áreas da precificação">
        {([
          ["relatorio", "Relatório"], ["simulador", "Simulador"],
          ["configuracoes", "Configurações"], ["revisoes", "Revisões"],
        ] as [Tab, string][]).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => { setTab(id); setErr(""); }}
            className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${tab === id ? "bg-[#c47b3a] text-white" : "bg-white border border-[#e5d5c3]"}`}>
            {label}
          </button>
        ))}
      </div>
      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}
      {!activeSetting && tab !== "configuracoes" && (
        <p className="mb-4 rounded-xl bg-amber-100 px-4 py-3 text-sm text-amber-900">
          <strong>Sem configuração de precificação ativa.</strong> Os valores mostram só o custo da
          ficha (impostos, taxas e indiretos zerados, sem inventar premissas) e aplicar preço
          oficial fica bloqueado.{" "}
          <button className="font-bold underline" onClick={() => setTab("configuracoes")}>
            {isAdmin ? "Criar e ativar uma configuração" : "Ver configurações"}
          </button>
        </p>
      )}

      {tab === "relatorio" && (
        <ReportTab role={role} onSimulate={openSimulator}
          onRole={setRole} setErr={setErr} />
      )}
      {tab === "simulador" && (
        <SimulatorTab
          role={role} isAdmin={isAdmin} canWrite={canWrite}
          activeSetting={activeSetting} variantOptions={variantOptions}
          variantId={simVariantId} setVariantId={(id: string) => { setSimVariantId(id); setSimMarkup(null); }}
          markup={simMarkup} setMarkup={setSimMarkup}
          busy={busy} setBusy={setBusy} setMsg={setMsg} setErr={setErr}
          refreshLists={() => { loadVariantOptions().catch(() => {}); }}
        />
      )}
      {tab === "configuracoes" && (
        <SettingsTab
          role={role} isAdmin={isAdmin} settings={settings} activeSetting={activeSetting}
          reload={loadSettings} busy={busy} setBusy={setBusy} setMsg={setMsg} setErr={setErr}
          goReviews={() => setTab("revisoes")}
        />
      )}
      {tab === "revisoes" && (
        <ReviewsTab role={role} canWrite={canWrite} onSimulate={openSimulator}
          onRole={setRole} setMsg={setMsg} setErr={setErr} />
      )}
    </div>
  );
}

// ---------------- Relatório por produto/variação ----------------
function ReportTab({ role, onSimulate, onRole, setErr }: any) {
  const [q, setQ] = useState("");
  const [state, setState] = useState("");
  const [sort, setSort] = useState("nome");
  const [order, setOrder] = useState("asc");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);

  const params = useMemo(() => {
    const p = new URLSearchParams({ page: String(page), pageSize: "20", sort, order });
    if (q) p.set("q", q);
    if (state) p.set("state", state);
    return p;
  }, [q, state, sort, order, page]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api(`/api/pricing/report?${params}`);
      setData(d);
      if (d.role) onRole(d.role);
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [params, onRole, setErr]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);

  const csvParams = new URLSearchParams({ sort, order, format: "csv" });
  if (q) csvParams.set("q", q);
  if (state) csvParams.set("state", state);
  const summary = data?.summary ?? {};

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-bold">Relatório de precificação</h2>
        <span className="text-sm opacity-70">
          {data?.hasActiveConfig
            ? `configuração ativa: versão ${data.activeSettingVersion}`
            : "sem configuração ativa (só custo da ficha)"}
        </span>
        <a href={`/api/pricing/report?${csvParams}`} download="precificacao.csv"
          className={`${btnDark} ml-auto inline-block`}>Exportar CSV</a>
      </div>
      <div className="mb-3 flex gap-2 overflow-x-auto pb-1" aria-label="Filtrar por estado">
        <button onClick={() => { setState(""); setPage(1); }}
          className={`whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-semibold ${state === "" ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>
          Todos
        </button>
        {STATES.map((s) => (
          <button key={s.id} onClick={() => { setState(state === s.id ? "" : s.id); setPage(1); }}
            className={`whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-semibold ${state === s.id ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>
            {s.label} ({summary[s.id] ?? 0})
          </button>
        ))}
      </div>
      <div className="mb-4 grid gap-2 sm:grid-cols-3">
        <input aria-label="Buscar produto ou variação" className={inputCls} placeholder="Buscar produto, variação ou SKU…"
          value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select aria-label="Ordenar por" className={inputCls} value={sort}
          onChange={(e) => { setSort(e.target.value); setPage(1); }}>
          <option value="nome">Ordenar: nome</option>
          <option value="estado">Ordenar: estado (alertas primeiro)</option>
          <option value="preco_atual">Ordenar: preço atual</option>
          <option value="custo_unitario">Ordenar: custo completo unitário</option>
          <option value="preco_sugerido">Ordenar: preço sugerido</option>
          <option value="lucro_estimado">Ordenar: lucro estimado</option>
          <option value="markup_realizado">Ordenar: markup realizado</option>
          <option value="margem_lucro">Ordenar: margem de lucro</option>
        </select>
        <button className={btnGhost} onClick={() => { setOrder(order === "asc" ? "desc" : "asc"); setPage(1); }}>
          {order === "asc" ? "Crescente ↑" : "Decrescente ↓"}
        </button>
      </div>

      {loading && !data ? <p>Carregando…</p> : !data?.items?.length ? (
        <div className={`${cardCls} text-center`}>
          <p className="font-semibold">Nenhuma variação com esses filtros.</p>
          <p className="text-sm opacity-70">
            Cadastre produtos e vincule uma ficha publicada à variação para precificar.
            Variação sem ficha aparece aqui como “sem ficha — não precificável”.
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {data.items.map((r: any) => (
            <li key={r.variantId} className={cardCls}>
              <p className="font-bold">{r.productName} <span className="font-semibold opacity-70">— {r.variantName}</span></p>
              <p className="text-xs opacity-70">
                {r.sku ? `SKU ${r.sku} · ` : ""}
                {r.recipeName ? `ficha: ${r.recipeName} v${r.recipeVersionNumber}` : "sem ficha principal publicada"}
                {r.variantYieldQty ? ` · variação = lote de ${qtyFmt(r.variantYieldQty)} unidade(s)` : ""}
              </p>
              <p className="mt-2 flex flex-wrap gap-1">
                {(r.states ?? [r.state]).map((s: string) => (
                  <span key={s} className={`rounded-full px-2 py-0.5 text-xs font-semibold ${stateBadge(s)}`}>{stateLabel(s)}</span>
                ))}
                {r.pendingReviews > 0 && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">
                    {r.pendingReviews} revisão(ões) pendente(s)
                  </span>
                )}
              </p>
              <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                <div><dt className="opacity-70">Preço atual (variação)</dt>
                  <dd className="font-bold">{brl(r.currentPrice)}
                    {r.unitCurrentPrice !== null && r.unitCurrentPrice !== undefined
                      ? <span className="font-normal opacity-70"> · {brl(r.unitCurrentPrice)}/un</span> : null}</dd></div>
                <div><dt className="opacity-70">Custo completo unitário</dt>
                  <dd className="font-bold">{brl(r.unitFullCost)}</dd></div>
                <div><dt className="opacity-70">Preço mínimo (variação)</dt>
                  <dd className="font-bold">{brl(r.minimumPrice)}
                    {r.minimumUnitPrice !== null && r.minimumUnitPrice !== undefined
                      ? <span className="font-normal opacity-70"> · {brl(r.minimumUnitPrice)}/un</span> : null}</dd></div>
                <div><dt className="opacity-70">Preço sugerido (variação)</dt>
                  <dd className="font-bold text-[#c47b3a]">{brl(r.suggestedRoundedPrice)}
                    {r.suggestedRoundedUnitPrice !== null && r.suggestedRoundedUnitPrice !== undefined
                      ? <span className="font-normal opacity-70"> · {brl(r.suggestedRoundedUnitPrice)}/un</span> : null}</dd></div>
                <div><dt className="opacity-70">Lucro estimado (preço atual)</dt>
                  <dd className="font-bold">{brl(r.estimatedProfit)}</dd></div>
                <div><dt className="opacity-70">Markup realizado × meta</dt>
                  <dd className="font-bold">{pct(r.realizedMarkupPct)} <span className="font-normal opacity-70">de {pct(r.targetMarkupPct)} sobre o custo completo</span></dd></div>
                <div><dt className="opacity-70">Margem de contribuição</dt>
                  <dd className="font-bold">{brl(r.contributionMargin)} <span className="font-normal opacity-70">({pct(r.contributionMarginPct)} do preço)</span></dd></div>
                <div><dt className="opacity-70">Margem de lucro</dt>
                  <dd className="font-bold">{pct(r.profitMarginPct)} <span className="font-normal opacity-70">do preço</span></dd></div>
              </dl>
              <button onClick={() => onSimulate(r.variantId)} className={`${btnDark} mt-3`}>
                {role === "viewer" ? "Ver histórico e snapshots" : "Simular preço"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {data && (
        <div className="mt-5 flex items-center justify-between text-sm">
          <span>{data.total} variação(ões) · página {data.page} de {data.pages}</span>
          <span className="flex gap-2">
            <button disabled={page <= 1} onClick={() => setPage(page - 1)} className={`${btnGhost} disabled:opacity-40`}>Anterior</button>
            <button disabled={page >= data.pages} onClick={() => setPage(page + 1)} className={`${btnGhost} disabled:opacity-40`}>Próxima</button>
          </span>
        </div>
      )}
      <p className="mt-4 text-xs opacity-70">
        Lucro, margem e contribuição são estimativas gerenciais de precificação (rateio de
        indiretos é estimativa, não contabilidade). Nenhum preço muda sozinho: aplicar é
        sempre uma ação explícita e confirmada no simulador.
      </p>
    </section>
  );
}

// ---------------- Simulador por variação ----------------
function SimulatorTab(props: any) {
  const { role, isAdmin, canWrite, activeSetting, variantOptions,
    variantId, setVariantId, markup, setMarkup, busy, setBusy,
    setMsg, setErr, refreshLists } = props;
  const [sim, setSim] = useState<any | null>(null);
  const [simErr, setSimErr] = useState("");
  const [paymentId, setPaymentId] = useState("");
  const [rounding, setRounding] = useState("");
  const [unitsPerSale, setUnitsPerSale] = useState("1");
  const [simulatedPrice, setSimulatedPrice] = useState("");
  const [applyChoice, setApplyChoice] = useState<"sugerido" | "minimo">("sugerido");
  const [showApply, setShowApply] = useState(false);
  const [manualPrice, setManualPrice] = useState("");
  const [manualReason, setManualReason] = useState("");
  const [history, setHistory] = useState<any[]>([]);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [prefMarkup, setPrefMarkup] = useState("");
  const [prefPayment, setPrefPayment] = useState("");
  const [prefDirty, setPrefDirty] = useState(false);
  const lastVariant = useRef("");

  const selectedRow = variantOptions.find((r: any) => r.variantId === variantId);
  const paymentOptions = (activeSetting?.items ?? [])
    .filter((i: any) => i.kind === "taxa_pagamento" && i.isActive);
  const effectiveMarkup = markup ?? sim?.markupPct ?? 0;
  const units = num(unitsPerSale) > 0 ? num(unitsPerSale) : 1;

  const simParams = useCallback(() => ({
    ...(markup !== null ? { markupPct: markup } : {}),
    ...(paymentId ? { paymentMethodItemId: paymentId } : {}),
    ...(rounding ? { roundingMode: rounding } : {}),
    expectedUnitsPerSale: units,
  }), [markup, paymentId, rounding, units]);

  const runSim = useCallback(async () => {
    if (!variantId || !canWrite) return;
    try {
      const d = await api(`/api/pricing/variants/${variantId}/simulate`, {
        method: "POST",
        body: JSON.stringify({
          ...simParams(),
          ...(numOrNull(simulatedPrice) !== null ? { simulatedPrice: numOrNull(simulatedPrice) } : {}),
        }),
      });
      setSim(d); setSimErr("");
      if (lastVariant.current !== variantId) {
        lastVariant.current = variantId;
        setPrefMarkup(d.variantTargetMarkupPct === null || d.variantTargetMarkupPct === undefined
          ? "" : String(d.variantTargetMarkupPct));
        setPrefPayment(d.variantPricingPaymentMethodId ?? "");
        setPrefDirty(false);
      }
    } catch (e: any) { setSimErr(e.message); }
  }, [variantId, canWrite, simParams, simulatedPrice]);

  useEffect(() => {
    setSim(null); setShowApply(false);
    if (!variantId) return;
    const t = setTimeout(runSim, 350);
    return () => clearTimeout(t);
  }, [variantId, runSim]);

  const loadHistory = useCallback(async () => {
    if (!variantId) { setHistory([]); setSnapshots([]); return; }
    const [h, s] = await Promise.allSettled([
      api(`/api/pricing/variants/${variantId}/price-history?pageSize=20`),
      api(`/api/pricing/variants/${variantId}/snapshots?pageSize=20`),
    ]);
    if (h.status === "fulfilled") setHistory(h.value.items ?? []);
    if (s.status === "fulfilled") setSnapshots(s.value.items ?? []);
  }, [variantId]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  async function act(fn: () => Promise<string>) {
    setBusy(true); setErr(""); setMsg("");
    try { setMsg(await fn()); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  const saveSimulation = () => act(async () => {
    await api(`/api/pricing/variants/${variantId}/simulations`, {
      method: "POST", body: JSON.stringify(simParams()),
    });
    await loadHistory();
    return "Simulação salva como snapshot (premissas e fontes registradas). O preço de venda não mudou.";
  });

  const applyPrice = () => act(async () => {
    const confirmedPrice = applyChoice === "minimo"
      ? sim.minimumApplicablePrice : sim.suggestedRoundedPrice;
    const d = await api(`/api/pricing/variants/${variantId}/apply-price`, {
      method: "POST",
      body: JSON.stringify({
        ...simParams(),
        markupPct: effectiveMarkup,
        ...(sim.paymentMethod?.id && !paymentId ? { paymentMethodItemId: sim.paymentMethod.id } : {}),
        expectedCurrentPrice: sim.currentPrice ?? null,
        confirmedPrice, confirm: true,
      }),
    });
    setShowApply(false);
    await runSim(); await loadHistory(); refreshLists();
    return `Preço aplicado: ${brl(d.oldPrice)} → ${brl(d.newPrice)} (snapshot e histórico gravados${d.pricingReviewsResolved ? `; ${d.pricingReviewsResolved} revisão(ões) encerrada(s)` : ""}).`;
  });

  const manualApply = () => act(async () => {
    const price = numOrNull(manualPrice);
    if (price === null || price < 0) throw new Error("Informe o preço manual da variação (R$).");
    if (manualReason.trim().length < 3) throw new Error("Preço manual exige um motivo (mínimo 3 caracteres).");
    const d = await api(`/api/pricing/variants/${variantId}/manual-price`, {
      method: "POST",
      body: JSON.stringify({
        price, reason: manualReason.trim(),
        expectedCurrentPrice: sim?.currentPrice ?? selectedRow?.currentPrice ?? null,
        markupPct: effectiveMarkup,
        ...(paymentId ? { paymentMethodItemId: paymentId } : {}),
        expectedUnitsPerSale: units,
      }),
    });
    setManualPrice(""); setManualReason("");
    await runSim(); await loadHistory(); refreshLists();
    return `Preço manual aplicado: ${brl(d.oldPrice)} → ${brl(d.newPrice)} com o motivo registrado no histórico.`;
  });

  const savePreferences = () => act(async () => {
    await api(`/api/pricing/variants/${variantId}/preferences`, {
      method: "PUT",
      body: JSON.stringify({
        targetMarkupPct: numOrNull(prefMarkup),
        pricingPaymentMethodId: prefPayment || null,
      }),
    });
    setPrefDirty(false);
    await runSim(); refreshLists();
    return "Preferências da variação salvas (meta de lucro e método de pagamento).";
  });

  const rc = sim?.recipeCost;
  const lotLabel = sim?.variantYieldQty
    ? `variação (lote de ${qtyFmt(sim.variantYieldQty)} unidade(s))` : "variação";
  const taxItems = (activeSetting?.items ?? []).filter((i: any) => i.kind === "imposto" && i.isActive);
  const commissionItems = (activeSetting?.items ?? []).filter((i: any) => i.kind === "comissao" && i.isActive);

  return (
    <section className="grid gap-4">
      <div className={cardCls}>
        <h2 className="mb-1 text-lg font-bold">Simulador de preço por variação</h2>
        <p className="mb-4 text-sm opacity-70">
          O percentual do controle é <strong>lucro sobre o custo completo</strong> (0–500%).
          Impostos, taxa de pagamento e comissões são <strong>% sobre o preço de venda</strong> e
          entram por divisão (gross-up), para o lucro desejado continuar exato depois das deduções.
          Simular não altera preço nenhum.
        </p>
        <label className={labelCls}>Produto — variação</label>
        <select className={inputCls} value={variantId} onChange={(e) => setVariantId(e.target.value)}>
          <option value="">Escolha uma variação…</option>
          {variantOptions.map((r: any) => (
            <option key={r.variantId} value={r.variantId}>
              {r.productName} — {r.variantName} ({stateLabel(r.state)})
            </option>
          ))}
          {variantId && !selectedRow && <option value={variantId}>Variação selecionada</option>}
        </select>
        {variantOptions.length === 0 && (
          <p className="mt-2 text-sm opacity-70">Nenhuma variação cadastrada — <a className="underline" href="/produtos">cadastre em Produtos</a> e vincule uma ficha em Receitas.</p>
        )}
        {role === "viewer" && (
          <p className="mt-3 rounded-xl bg-[#fff8ef] px-3 py-2 text-sm">
            Seu papel é <strong>somente leitura</strong>: você vê o relatório, o histórico de preço
            e os snapshots, mas não simula nem altera preços. Quem simula é membro ou
            administradora(or); aplicar preço e configurar é só owner/admin.
          </p>
        )}
      </div>

      {variantId && role === "viewer" && selectedRow && (
        <div className={cardCls}>
          <h3 className="mb-2 font-bold">{selectedRow.productName} — {selectedRow.variantName}</h3>
          <p className="text-sm">
            Estado: <strong>{(selectedRow.stateLabels ?? []).join(", ")}</strong> · preço atual{" "}
            <strong>{brl(selectedRow.currentPrice)}</strong> · mínimo {brl(selectedRow.minimumPrice)} ·
            sugerido {brl(selectedRow.suggestedRoundedPrice)} · custo completo unitário{" "}
            {brl(selectedRow.unitFullCost)}.
          </p>
        </div>
      )}

      {variantId && canWrite && (
        <>
          <div className={cardCls}>
            <h3 className="mb-3 font-bold">Premissas da simulação</h3>
            <div className="flex items-center gap-2">
              <button type="button" aria-label="Diminuir lucro sobre o custo"
                className="h-11 w-11 shrink-0 rounded-full border border-[#e5d5c3] bg-white text-xl font-bold"
                onClick={() => setMarkup(Math.max(0, Math.round(effectiveMarkup) - 1))}>−</button>
              <div className="min-w-0 flex-1">
                <label className="block text-sm font-semibold" htmlFor="markup-slider">
                  Lucro sobre o custo completo: {pct(effectiveMarkup)}
                </label>
                <input id="markup-slider" type="range" min={0} max={500} step={1}
                  value={Math.min(500, Math.max(0, effectiveMarkup))}
                  onChange={(e) => setMarkup(Number(e.target.value))}
                  className="w-full accent-[#c47b3a]"
                  aria-label="Lucro sobre o custo completo, de 0 a 500 por cento" />
              </div>
              <button type="button" aria-label="Aumentar lucro sobre o custo"
                className="h-11 w-11 shrink-0 rounded-full border border-[#e5d5c3] bg-white text-xl font-bold"
                onClick={() => setMarkup(Math.min(500, Math.round(effectiveMarkup) + 1))}>+</button>
              <div className="w-24 shrink-0">
                <label className={labelCls} htmlFor="markup-input">% exato</label>
                <input id="markup-input" type="number" min={0} max={500} step="any" className={inputCls}
                  value={markup === null ? (sim?.markupPct ?? "") : markup}
                  onChange={(e) => setMarkup(e.target.value === "" ? null
                    : Math.min(500, Math.max(0, num(e.target.value) || 0)))} />
              </div>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>Método de pagamento</label>
                <select className={inputCls} value={paymentId} onChange={(e) => setPaymentId(e.target.value)}>
                  <option value="">
                    Padrão/preferência da variação{sim?.paymentMethod ? ` (agora: ${sim.paymentMethod.name})` : ""}
                  </option>
                  {paymentOptions.map((i: any) => (
                    <option key={i.id} value={i.id}>
                      {i.name} — {pct(i.ratePct)} sobre o preço de venda + {brl(i.fixedFee)} fixo
                    </option>
                  ))}
                </select>
                {paymentOptions.length === 0 && (
                  <p className="mt-1 text-xs opacity-70">Sem método de pagamento na configuração ativa: simulação sem taxa de pagamento.</p>
                )}
              </div>
              <div>
                <label className={labelCls}>Arredondamento do preço sugerido</label>
                <select className={inputCls} value={rounding} onChange={(e) => setRounding(e.target.value)}>
                  <option value="">Da configuração{activeSetting ? ` (${ROUNDING_LABEL[activeSetting.roundingMode] ?? activeSetting.roundingMode})` : ""}</option>
                  {Object.entries(ROUNDING_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>Variações por venda/transação (rateio da taxa fixa)</label>
                <input type="number" min="0" step="any" className={inputCls} value={unitsPerSale}
                  onChange={(e) => setUnitsPerSale(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Testar outro preço da variação (R$, opcional)</label>
                <input type="number" min="0" step="any" className={inputCls} value={simulatedPrice}
                  onChange={(e) => setSimulatedPrice(e.target.value)} placeholder="Ex.: 89,90" />
              </div>
            </div>
            {simErr && <p className="mt-3 rounded-xl bg-red-100 px-3 py-2 text-sm text-red-900" role="alert">{simErr}</p>}
            {!sim && !simErr && <p className="mt-3 text-sm opacity-70">Calculando no servidor…</p>}
          </div>

          {sim && (
            <>
              {(sim.warnings?.length > 0 || sim.alerts?.length > 0) && (
                <div className="rounded-3xl bg-amber-100 p-4 text-sm text-amber-900">
                  <p className="font-bold">Alertas</p>
                  <ul className="mt-1 list-disc pl-5">
                    {(sim.alerts ?? []).map((a: string) => <li key={a}>{ALERT_LABEL[a] ?? a}</li>)}
                    {(sim.warnings ?? []).map((w: any) => <li key={w.code}>{w.message}</li>)}
                    {(sim.missingPricingInputs ?? []).map((m: string) => (
                      <li key={m}>Falta: {MISSING_LABEL[m] ?? m}.</li>
                    ))}
                    {sim.missingIngredientIds?.length > 0 && (
                      <li>{sim.missingIngredientIds.length} ingrediente(s) sem preço vigente na ficha.</li>
                    )}
                  </ul>
                </div>
              )}
              {sim.pricing === null || !rc ? (
                <div className={cardCls}>
                  <p className="font-bold">Variação não precificável nesta fase.</p>
                  <p className="text-sm opacity-75">
                    Sem ficha principal publicada vinculada não há custo para precificar (produto de
                    revenda sem ficha segue assim até a Fase 4). Vincule e publique uma ficha em{" "}
                    <a className="underline" href="/receitas">Receitas</a>. Preço manual continua
                    possível para owner/admin, com motivo.
                  </p>
                </div>
              ) : (
                <>
                  <div className={cardCls}>
                    <h3 className="mb-1 font-bold">
                      {sim.productName} — {sim.variantName}
                    </h3>
                    <p className="mb-3 text-sm opacity-70">
                      Ficha: {sim.recipeName} v{sim.recipeVersionNumber} ({sim.recipeVersionStatus})
                      {sim.scaleFactor !== 1 ? ` · escala ×${qtyFmt(sim.scaleFactor)}` : ""}
                      {sim.hasConfig
                        ? ` · configuração v${sim.pricingSettingVersion} (${sim.pricingSettingStatus})`
                        : " · sem configuração ativa"}
                      {sim.paymentMethod ? ` · pagamento: ${sim.paymentMethod.name}` : " · sem taxa de pagamento"}
                    </p>
                    <h4 className="mb-2 font-semibold">Decomposição do custo da {lotLabel}</h4>
                    <ul className="grid gap-1 text-sm">
                      {(rc.sectionSubtotals ?? []).map((s: any, i: number) => (
                        <li key={i} className="flex justify-between gap-2 rounded-lg bg-[#fff8ef] px-3 py-1.5">
                          <span>{s.title}{sim.scaleFactor !== 1 ? " (na ficha)" : ""}</span>
                          <strong>{brl(s.subtotal)}</strong>
                        </li>
                      ))}
                      <li className="flex justify-between gap-2 px-3 py-1.5">
                        <span>Itens (ingredientes + componentes)</span><strong>{brl(sim.itemsCost)}</strong>
                      </li>
                      <li className="flex justify-between gap-2 px-3 py-1.5">
                        <span>Perdas/desperdícios — {pct(rc.lossPct)} dos itens (ajuste por divisão)</span>
                        <strong>{brl(sim.lossCost)}</strong>
                      </li>
                      <li className="flex justify-between gap-2 px-3 py-1.5">
                        <span>Itens ajustados por perdas</span><strong>{brl(sim.adjustedItemsCost)}</strong>
                      </li>
                      <li className="flex justify-between gap-2 rounded-lg bg-[#fff8ef] px-3 py-1.5">
                        <span>
                          Diretos: embalagem {brl(rc.packagingCost)} · gás {brl(rc.gasCost)} · energia{" "}
                          {brl(rc.energyCost)} · água {brl(rc.waterCost)} · mão de obra {brl(rc.laborCost)}
                          {rc.laborChargesPct ? ` (encargos de ${pct(rc.laborChargesPct)} sobre a mão de obra)` : ""}
                          {sim.scaleFactor !== 1 ? " (valores na ficha)" : ""}
                        </span>
                        <strong>{brl(sim.directCost)}</strong>
                      </li>
                      <li className="flex justify-between gap-2 px-3 py-1.5">
                        <span>Custo de produção</span><strong>{brl(sim.productionCost)}</strong>
                      </li>
                      <li className="flex justify-between gap-2 px-3 py-1.5">
                        <span>
                          Indiretos alocados ({INDIRECT_LABEL[sim.indirectMethod] ?? sim.indirectMethod};
                          estimativa gerencial)
                        </span>
                        <strong>{brl(sim.indirectCost)}</strong>
                      </li>
                      <li className="flex justify-between gap-2 rounded-lg bg-[#3b2416] px-3 py-2 text-[#fff8ef]">
                        <span>Custo completo da {lotLabel} · {brl(sim.unitFullCost)}/unidade</span>
                        <strong>{brl(sim.fullCost)}</strong>
                      </li>
                    </ul>
                    <h4 className="mb-2 mt-4 font-semibold">Bases dos percentuais</h4>
                    <ul className="grid gap-1 text-sm">
                      <li>Lucro desejado: <strong>{pct(sim.markupPct)} sobre o custo completo</strong> = {brl(sim.desiredProfit)}</li>
                      <li>Impostos: <strong>{pct(sim.taxPct)} sobre o preço de venda</strong>
                        {taxItems.length ? ` (${taxItems.map((i: any) => `${i.name} ${pct(i.ratePct)}`).join(" + ")})` : ""}</li>
                      <li>Taxa de pagamento: <strong>{pct(sim.paymentFeePct)} sobre o preço de venda</strong> + {brl(sim.fixedFee)} fixo rateado</li>
                      <li>Comissões: <strong>{pct(sim.commissionPct)} sobre o preço de venda</strong>
                        {commissionItems.length ? ` (${commissionItems.map((i: any) => `${i.name} ${pct(i.ratePct)}`).join(" + ")})` : ""}</li>
                      <li>Total de deduções proporcionais: <strong>{pct(sim.totalDeductionPct)} sobre o preço de venda</strong></li>
                    </ul>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <PriceCard title={`Preço mínimo · ${lotLabel}`} value={sim.minimumApplicablePrice}
                      unit={sim.minimumApplicablePrice && sim.variantYieldQty
                        ? sim.minimumApplicablePrice / sim.variantYieldQty : null}
                      note={`equilíbrio (lucro zero após deduções); exato ${brl(sim.minimumPrice)}, aplicável arredondado para cima`} />
                    <PriceCard title={`Preço sugerido · ${lotLabel}`} value={sim.suggestedRoundedPrice}
                      unit={sim.suggestedRoundedUnitPrice} highlight
                      note={`lucro de ${pct(sim.markupPct)} sobre o custo completo; exato ${brl(sim.suggestedPrice)}`} />
                    <PriceCard title={`Preço atual · ${lotLabel}`} value={sim.currentPrice}
                      unit={sim.current?.unitPrice}
                      note={sim.currentPrice === null || sim.currentPrice === undefined
                        ? "sem preço cadastrado" : "preço vigente da variação"} />
                  </div>

                  <div className={cardCls}>
                    <h4 className="mb-2 font-bold">Indicadores (separados, sem misturar bases)</h4>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Indicators title="No preço sugerido (arredondado)" ind={sim.atSuggestedRounded} />
                      <Indicators title="No preço atual" ind={sim.current} empty="Sem preço atual para comparar." />
                      {sim.simulated && <Indicators title="No preço testado" ind={sim.simulated} />}
                    </div>
                  </div>
                </>
              )}

              <div className={cardCls}>
                <h4 className="mb-2 font-bold">Salvar e aplicar</h4>
                {!sim.canApplyPrice && sim.applyBlockers?.length > 0 && (
                  <p className="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900">
                    Aplicar preço oficial está bloqueado:{" "}
                    {sim.applyBlockers.map((b: string) => BLOCKER_LABEL[b] ?? b).join("; ")}.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button disabled={busy || !rc} onClick={saveSimulation} className={btnGhost}>
                    Salvar simulação
                  </button>
                  {isAdmin ? (
                    <button disabled={busy || !sim.canApplyPrice}
                      onClick={() => setShowApply(!showApply)} className={btnPrimary}>
                      Aplicar preço…
                    </button>
                  ) : (
                    <p className="text-sm opacity-75">
                      Aplicar preço é só owner/admin — você pode simular e salvar a simulação.
                    </p>
                  )}
                </div>
                {showApply && isAdmin && sim.canApplyPrice && (
                  <div className="mt-4 rounded-2xl bg-[#fff8ef] p-4">
                    <p className="mb-2 font-semibold">Confirmar aplicação de preço</p>
                    <div className="grid gap-2 text-sm">
                      <label className="flex items-start gap-2">
                        <input type="radio" className="mt-1" checked={applyChoice === "sugerido"}
                          onChange={() => setApplyChoice("sugerido")} />
                        <span>Preço sugerido: <strong>{brl(sim.suggestedRoundedPrice)}</strong> na {lotLabel}
                          {" "}({brl(sim.suggestedRoundedUnitPrice)}/unidade)</span>
                      </label>
                      <label className="flex items-start gap-2">
                        <input type="radio" className="mt-1" checked={applyChoice === "minimo"}
                          onChange={() => setApplyChoice("minimo")} />
                        <span>Preço mínimo aplicável: <strong>{brl(sim.minimumApplicablePrice)}</strong> na {lotLabel}</span>
                      </label>
                    </div>
                    <p className="my-3 text-base">
                      Preço da variação: <strong>{brl(sim.currentPrice)}</strong> →{" "}
                      <strong className="text-[#c47b3a]">
                        {brl(applyChoice === "minimo" ? sim.minimumApplicablePrice : sim.suggestedRoundedPrice)}
                      </strong>
                    </p>
                    <p className="mb-3 text-sm opacity-75">
                      Grava snapshot com as premissas, histórico de preço e auditoria; revisões
                      pendentes desta variação são encerradas. Nenhum outro preço muda.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button disabled={busy} onClick={applyPrice} className={btnPrimary}>
                        Confirmar: {brl(sim.currentPrice)} → {brl(applyChoice === "minimo" ? sim.minimumApplicablePrice : sim.suggestedRoundedPrice)}
                      </button>
                      <button disabled={busy} onClick={() => setShowApply(false)} className={btnGhost}>Cancelar</button>
                    </div>
                  </div>
                )}

                {isAdmin && (
                  <div className="mt-5 border-t border-[#f3e3cf] pt-4">
                    <p className="mb-2 font-semibold">Preço manual da variação (decisão consciente, com motivo)</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className={labelCls}>Novo preço da {lotLabel} (R$)</label>
                        <input type="number" min="0" step="any" className={inputCls} value={manualPrice}
                          onChange={(e) => setManualPrice(e.target.value)} placeholder="Ex.: 89,90" />
                      </div>
                      <div>
                        <label className={labelCls}>Motivo (obrigatório)</label>
                        <input className={inputCls} value={manualReason}
                          onChange={(e) => setManualReason(e.target.value)}
                          placeholder="Ex.: preço de lançamento combinado" />
                      </div>
                    </div>
                    <button disabled={busy} onClick={manualApply} className={`${btnDark} mt-3`}>
                      Aplicar preço manual: {brl(sim.currentPrice)} → {brl(numOrNull(manualPrice))}
                    </button>
                  </div>
                )}

                {isAdmin && (
                  <div className="mt-5 border-t border-[#f3e3cf] pt-4">
                    <p className="mb-2 font-semibold">Preferências desta variação</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className={labelCls}>Meta de lucro % sobre o custo completo (vazio = padrão)</label>
                        <input type="number" min="0" max="500" step="any" className={inputCls} value={prefMarkup}
                          onChange={(e) => { setPrefMarkup(e.target.value); setPrefDirty(true); }} />
                      </div>
                      <div>
                        <label className={labelCls}>Método de pagamento preferido</label>
                        <select className={inputCls} value={prefPayment}
                          onChange={(e) => { setPrefPayment(e.target.value); setPrefDirty(true); }}>
                          <option value="">Padrão da configuração</option>
                          {paymentOptions.map((i: any) => (
                            <option key={i.id} value={i.id}>{i.name} — {pct(i.ratePct)} sobre o preço</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <button disabled={busy || !prefDirty} onClick={savePreferences} className={`${btnGhost} mt-3`}>
                      Salvar preferências
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {variantId && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className={cardCls}>
            <h4 className="mb-2 font-bold">Histórico de preço da variação</h4>
            {history.length === 0
              ? <p className="text-sm opacity-70">Nenhuma mudança de preço registrada ainda.</p>
              : <ul className="grid gap-2 text-sm">
                  {history.map((h: any) => (
                    <li key={h.id} className="rounded-xl bg-[#fff8ef] px-3 py-2">
                      <strong>{brl(h.oldPrice)} → {brl(h.newPrice)}</strong>
                      <span className="opacity-70">
                        {" "}· {{ aplicacao_sugerido: "aplicação do sugerido/mínimo", manual: "manual", migracao: "migração" }[h.source as string] ?? h.source}
                        {" "}· {fmtDate(h.createdAt ?? h.created_at)}
                      </span>
                      {h.reason && <span className="block opacity-75">Motivo: {h.reason}</span>}
                    </li>
                  ))}
                </ul>}
          </div>
          <div className={cardCls}>
            <h4 className="mb-2 font-bold">Snapshots de precificação</h4>
            {snapshots.length === 0
              ? <p className="text-sm opacity-70">Nenhum snapshot ainda — salve uma simulação ou aplique um preço.</p>
              : <ul className="grid gap-2 text-sm">
                  {snapshots.map((s: any) => (
                    <li key={s.id} className="rounded-xl bg-[#fff8ef] px-3 py-2">
                      <strong>{SNAPSHOT_REASON[s.reason] ?? s.reason}</strong>
                      <span className="opacity-70"> · {fmtDate(s.calculatedAt ?? s.calculated_at)}</span>
                      <span className="block opacity-75">
                        custo completo {brl(s.fullCost)} · sugerido {brl(s.suggestedPrice)}
                        {s.appliedPrice !== null && s.appliedPrice !== undefined ? ` · aplicado ${brl(s.appliedPrice)}` : ""}
                        {" "}· lucro {pct(s.markupPct)} sobre o custo
                        {s.isComplete === false ? " · incompleto" : ""}
                      </span>
                    </li>
                  ))}
                </ul>}
          </div>
        </div>
      )}
    </section>
  );
}

function PriceCard({ title, value, unit, note, highlight }: any) {
  return (
    <div className={`${cardCls} ${highlight ? "outline-2 outline-[#c47b3a]" : ""}`}>
      <p className="text-sm font-semibold opacity-75">{title}</p>
      <p className={`text-2xl font-bold ${highlight ? "text-[#c47b3a]" : ""}`}>{brl(value)}</p>
      <p className="text-sm opacity-75">{unit !== null && unit !== undefined ? `${brl(unit)} por unidade` : "—"}</p>
      <p className="mt-1 text-xs opacity-70">{note}</p>
    </div>
  );
}

function Indicators({ title, ind, empty }: any) {
  if (!ind) return (
    <div className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
      <p className="font-semibold">{title}</p>
      <p className="opacity-70">{empty ?? "Sem indicadores."}</p>
    </div>
  );
  const rows: [string, string][] = [
    ["Preço da variação", `${brl(ind.price)} (${brl(ind.unitPrice)}/un)`],
    ["Deduções sobre a venda", `${brl(ind.deductionsTotal)} (impostos ${brl(ind.taxAmount)} · taxa ${brl(ind.paymentFeeAmount)} + fixa ${brl(ind.fixedFee)} · comissões ${brl(ind.commissionAmount)})`],
    ["Margem de contribuição", `${brl(ind.contributionMargin)} · ${pct(ind.contributionMarginPct)} do preço`],
    ["Lucro estimado", brl(ind.estimatedProfit ?? ind.profit)],
    ["Margem de lucro", `${pct(ind.profitMarginPct)} do preço`],
    ["Markup realizado", `${pct(ind.realizedMarkupPct)} sobre o custo completo`],
  ];
  return (
    <div className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
      <p className="mb-2 font-semibold">{title}</p>
      <ul className="grid gap-1">
        {rows.map(([k, v]) => (
          <li key={k} className="flex justify-between gap-2"><span className="opacity-75">{k}</span><strong className="text-right">{v}</strong></li>
        ))}
      </ul>
    </div>
  );
}

// ---------------- Configurações de precificação ----------------
const ITEM_KINDS: { kind: string; label: string; hint: string }[] = [
  { kind: "imposto", label: "Impostos", hint: "% sobre o preço de venda" },
  { kind: "taxa_pagamento", label: "Métodos de pagamento", hint: "% sobre o preço de venda + taxa fixa por transação" },
  { kind: "comissao", label: "Comissões", hint: "% sobre o preço de venda" },
  { kind: "despesa_indireta", label: "Despesas indiretas mensais", hint: "R$ por mês (usadas no método bolo mensal)" },
];

function emptySettingForm(): any {
  return {
    defaultMarkupPct: "0", defaultLossPct: "0", laborRateDefault: "", laborChargesPct: "0",
    energyTariffPerKwh: "", gasTariffPerKg: "", waterTariffPerLiter: "",
    indirectMethod: "percentual_producao", indirectPct: "0", indirectPerUnit: "",
    indirectPerHour: "", expectedMonthlyUnits: "", expectedMonthlyHours: "",
    defaultPaymentMethodName: "", roundingMode: "half_up", notes: "",
    items: [],
  };
}
function settingFormFrom(s: any): any {
  const f = emptySettingForm();
  for (const k of Object.keys(f)) {
    if (k === "items") continue;
    if (s[k] !== null && s[k] !== undefined) f[k] = String(s[k]);
  }
  f.items = (s.items ?? []).map((i: any) => ({
    kind: i.kind, name: i.name,
    ratePct: i.ratePct === null || i.ratePct === undefined ? "" : String(i.ratePct),
    fixedFee: i.fixedFee === null || i.fixedFee === undefined ? "" : String(i.fixedFee),
    monthlyAmount: i.monthlyAmount === null || i.monthlyAmount === undefined ? "" : String(i.monthlyAmount),
    isActive: i.isActive !== false,
  }));
  return f;
}
function settingPayload(f: any): any {
  return {
    defaultMarkupPct: num(f.defaultMarkupPct) || 0,
    defaultLossPct: num(f.defaultLossPct) || 0,
    laborRateDefault: numOrNull(f.laborRateDefault),
    laborChargesPct: num(f.laborChargesPct) || 0,
    energyTariffPerKwh: numOrNull(f.energyTariffPerKwh),
    gasTariffPerKg: numOrNull(f.gasTariffPerKg),
    waterTariffPerLiter: numOrNull(f.waterTariffPerLiter),
    indirectMethod: f.indirectMethod,
    indirectPct: f.indirectMethod === "percentual_producao" ? (numOrNull(f.indirectPct) ?? 0) : numOrNull(f.indirectPct),
    indirectPerUnit: numOrNull(f.indirectPerUnit),
    indirectPerHour: numOrNull(f.indirectPerHour),
    expectedMonthlyUnits: f.indirectMethod === "bolo_mensal" ? numOrNull(f.expectedMonthlyUnits) : null,
    expectedMonthlyHours: f.indirectMethod === "bolo_mensal" ? numOrNull(f.expectedMonthlyHours) : null,
    defaultPaymentMethodName: f.defaultPaymentMethodName || null,
    roundingMode: f.roundingMode,
    notes: f.notes?.trim() ? f.notes.trim() : null,
    items: f.items.map((i: any, idx: number) => ({
      kind: i.kind, name: i.name.trim(), isActive: i.isActive, sortOrder: idx,
      ...(i.kind === "despesa_indireta"
        ? { monthlyAmount: numOrNull(i.monthlyAmount) ?? 0 }
        : i.kind === "taxa_pagamento"
          ? { ratePct: numOrNull(i.ratePct) ?? 0, fixedFee: numOrNull(i.fixedFee) ?? 0 }
          : { ratePct: numOrNull(i.ratePct) ?? 0 }),
    })),
  };
}

function SettingsTab(props: any) {
  const { isAdmin, settings, activeSetting, reload, busy, setBusy, setMsg, setErr, goReviews } = props;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<any>(emptySettingForm());
  const set = (k: string, v: any) => setForm((f: any) => ({ ...f, [k]: v }));
  const setItems = (items: any[]) => set("items", items);
  const paymentNames = form.items
    .filter((i: any) => i.kind === "taxa_pagamento" && i.name.trim() && i.isActive)
    .map((i: any) => i.name.trim());

  async function act(fn: () => Promise<string>) {
    setBusy(true); setErr(""); setMsg("");
    try { setMsg(await fn()); await reload(); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  }
  const save = () => act(async () => {
    const payload = settingPayload(form);
    if (editingId) {
      await api(`/api/pricing/settings/${editingId}`, { method: "PUT", body: JSON.stringify(payload) });
      setEditingId(null);
      return "Rascunho de configuração salvo. Ative para passar a valer (a ativa anterior é arquivada e revisões são geradas).";
    }
    const d = await api("/api/pricing/settings", { method: "POST", body: JSON.stringify(payload) });
    setCreating(false);
    return `Configuração versão ${d.versionNumber} criada como rascunho. Revise e ative quando estiver pronta.`;
  });
  const clone = (s: any) => act(async () => {
    const d = await api(`/api/pricing/settings/${s.id}/clone`, { method: "POST", body: "{}" });
    setForm(settingFormFrom(d)); setEditingId(d.id); setCreating(false);
    return `Versão ${s.versionNumber} clonada para o rascunho versão ${d.versionNumber} — edite abaixo e ative.`;
  });
  const activate = (s: any) => {
    if (!confirm(`Ativar a configuração versão ${s.versionNumber}? A ativa atual é arquivada, nenhuma preço muda sozinho e revisões de preço são geradas para as variações afetadas.`)) return;
    act(async () => {
      const d = await api(`/api/pricing/settings/${s.id}/activate`, { method: "POST", body: "{}" });
      setEditingId(null); setCreating(false);
      return `Configuração versão ${d.versionNumber} ativada. ${d.pricingReviewsCreated ?? 0} revisão(ões) de preço gerada(s) — veja na aba Revisões. Nenhum preço foi alterado automaticamente.`;
    });
  };

  const editorOpen = creating || editingId !== null;
  return (
    <section className="grid gap-4">
      <div className={cardCls}>
        <h2 className="mb-1 text-lg font-bold">Configurações de precificação da empresa</h2>
        <p className="text-sm opacity-75">
          Versões com histórico: rascunho é editável; ativa e arquivada são imutáveis (editar =
          clonar para novo rascunho). Só uma versão fica ativa por vez.
        </p>
        <p className="mt-2 rounded-xl bg-[#fff8ef] px-3 py-2 text-sm">
          As alíquotas de impostos, taxas e comissões são <strong>informadas pela empresa</strong> —
          o sistema apenas calcula com elas; isto <strong>não é orientação fiscal</strong> nem
          determina regime ou obrigação tributária. O rateio de despesas indiretas é uma{" "}
          <strong>estimativa gerencial</strong>, não contabilidade.
        </p>
        {!isAdmin && (
          <p className="mt-2 text-sm opacity-75">
            Seu papel pode ler as configurações; criar, editar e ativar é só owner/admin.
          </p>
        )}
        {isAdmin && !editorOpen && (
          <button className={`${btnPrimary} mt-4`} disabled={busy}
            onClick={() => { setForm(emptySettingForm()); setCreating(true); setEditingId(null); }}>
            + Nova configuração (rascunho)
          </button>
        )}
      </div>

      {settings.length === 0 && !editorOpen && (
        <div className={`${cardCls} text-center`}>
          <p className="font-semibold">Nenhuma configuração ainda.</p>
          <p className="text-sm opacity-70">
            Sem configuração ativa, a precificação mostra só o custo da ficha e aplicar preço
            oficial fica bloqueado. Crie um rascunho com as premissas da empresa e ative.
          </p>
        </div>
      )}
      <ul className="grid gap-3">
        {settings.map((s: any) => (
          <li key={s.id} className={cardCls}>
            <p className="flex flex-wrap items-center gap-2 font-bold">
              Versão {s.versionNumber}
              <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${s.status === "ativa" ? "bg-green-100 text-green-900" : s.status === "rascunho" ? "bg-amber-100 text-amber-900" : "bg-[#f3e3cf]"}`}>
                {s.status}
              </span>
              {s.validFrom && <span className="text-xs font-normal opacity-70">desde {fmtDate(s.validFrom)}</span>}
              {s.validTo && <span className="text-xs font-normal opacity-70">até {fmtDate(s.validTo)}</span>}
            </p>
            <p className="mt-1 text-sm opacity-75">
              Lucro padrão {pct(s.defaultMarkupPct)} sobre o custo completo · perdas padrão{" "}
              {pct(s.defaultLossPct)} dos itens · encargos {pct(s.laborChargesPct)} sobre a mão de obra
              {s.laborRateDefault !== null && s.laborRateDefault !== undefined
                ? ` · valor/hora padrão ${brl(s.laborRateDefault)}` : " · sem valor/hora padrão"}
              {" "}· indiretos: {INDIRECT_LABEL[s.indirectMethod] ?? s.indirectMethod}
              {s.indirectMethod === "percentual_producao" ? ` (${pct(s.indirectPct)})` : ""}
              {s.indirectMethod === "valor_unidade" ? ` (${brl(s.indirectPerUnit)}/un)` : ""}
              {s.indirectMethod === "valor_hora" ? ` (${brl(s.indirectPerHour)}/h)` : ""}
              {s.defaultPaymentMethodName ? ` · pagamento padrão: ${s.defaultPaymentMethodName}` : ""}
            </p>
            {(s.items ?? []).length > 0 && (
              <p className="mt-1 text-sm opacity-75">
                {(s.items as any[]).map((i) => i.kind === "despesa_indireta"
                  ? `${i.name}: ${brl(i.monthlyAmount)}/mês`
                  : i.kind === "taxa_pagamento"
                    ? `${i.name}: ${pct(i.ratePct)} sobre o preço + ${brl(i.fixedFee)}`
                    : `${i.name}: ${pct(i.ratePct)} sobre o preço`).join(" · ")}
              </p>
            )}
            {s.notes && <p className="mt-1 text-sm opacity-75">{s.notes}</p>}
            {isAdmin && (
              <div className="mt-3 flex flex-wrap gap-2">
                {s.status === "rascunho" && (
                  <>
                    <button disabled={busy} className={btnDark}
                      onClick={() => { setForm(settingFormFrom(s)); setEditingId(s.id); setCreating(false); window.scrollTo({ top: 0 }); }}>
                      Editar rascunho
                    </button>
                    <button disabled={busy} className={btnPrimary} onClick={() => activate(s)}>Ativar</button>
                  </>
                )}
                <button disabled={busy} className={btnGhost} onClick={() => clone(s)}>Clonar para rascunho</button>
              </div>
            )}
          </li>
        ))}
      </ul>

      {editorOpen && isAdmin && (
        <form className={cardCls} onSubmit={(e) => { e.preventDefault(); save(); }}>
          <h3 className="mb-4 font-bold">
            {editingId ? "Editar rascunho de configuração" : "Nova configuração (rascunho)"}
          </h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div><label className={labelCls}>Lucro padrão (% sobre o custo completo, 0–500)</label>
              <input type="number" min="0" max="500" step="any" className={inputCls} value={form.defaultMarkupPct}
                onChange={(e) => set("defaultMarkupPct", e.target.value)} /></div>
            <div><label className={labelCls}>Perdas padrão (% dos itens, 0 a menos de 100)</label>
              <input type="number" min="0" max="99.9999" step="any" className={inputCls} value={form.defaultLossPct}
                onChange={(e) => set("defaultLossPct", e.target.value)} /></div>
            <div><label className={labelCls}>Valor/hora padrão da mão de obra (R$/h, vazio = sem padrão)</label>
              <input type="number" min="0" step="any" className={inputCls} value={form.laborRateDefault}
                onChange={(e) => set("laborRateDefault", e.target.value)} /></div>
            <div><label className={labelCls}>Encargos sobre a mão de obra (%)</label>
              <input type="number" min="0" step="any" className={inputCls} value={form.laborChargesPct}
                onChange={(e) => set("laborChargesPct", e.target.value)} />
              <p className="mt-1 text-xs opacity-70">Se a equipe é fixa/salariada, ela entra nas despesas indiretas — não conte também como minutos na ficha.</p></div>
            <div><label className={labelCls}>Tarifa de energia (R$/kWh, vazio = sem tarifa)</label>
              <input type="number" min="0" step="any" className={inputCls} value={form.energyTariffPerKwh}
                onChange={(e) => set("energyTariffPerKwh", e.target.value)} /></div>
            <div><label className={labelCls}>Tarifa de gás (R$/kg, vazio = sem tarifa)</label>
              <input type="number" min="0" step="any" className={inputCls} value={form.gasTariffPerKg}
                onChange={(e) => set("gasTariffPerKg", e.target.value)} /></div>
            <div><label className={labelCls}>Tarifa de água (R$/litro, vazio = sem tarifa)</label>
              <input type="number" min="0" step="any" className={inputCls} value={form.waterTariffPerLiter}
                onChange={(e) => set("waterTariffPerLiter", e.target.value)} /></div>
            <div><label className={labelCls}>Arredondamento do preço sugerido</label>
              <select className={inputCls} value={form.roundingMode} onChange={(e) => set("roundingMode", e.target.value)}>
                {Object.entries(ROUNDING_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select></div>
          </div>

          <h4 className="mb-2 mt-6 font-bold">Despesas indiretas — método de rateio (estimativa gerencial)</h4>
          <div className="grid gap-4 sm:grid-cols-2">
            <div><label className={labelCls}>Método</label>
              <select className={inputCls} value={form.indirectMethod} onChange={(e) => set("indirectMethod", e.target.value)}>
                <option value="percentual_producao">Percentual sobre o custo de produção</option>
                <option value="valor_unidade">Valor por unidade vendável</option>
                <option value="valor_hora">Valor por hora de produção</option>
                <option value="bolo_mensal">Bolo mensal rateado (despesas mensais ÷ produção esperada)</option>
              </select></div>
            {form.indirectMethod === "percentual_producao" && (
              <div><label className={labelCls}>Indiretos (% sobre o custo de produção)</label>
                <input type="number" min="0" step="any" className={inputCls} value={form.indirectPct}
                  onChange={(e) => set("indirectPct", e.target.value)} /></div>
            )}
            {form.indirectMethod === "valor_unidade" && (
              <div><label className={labelCls}>Indiretos por unidade vendável (R$)</label>
                <input type="number" min="0" step="any" className={inputCls} value={form.indirectPerUnit}
                  onChange={(e) => set("indirectPerUnit", e.target.value)} /></div>
            )}
            {form.indirectMethod === "valor_hora" && (
              <div><label className={labelCls}>Indiretos por hora de produção (R$/h)</label>
                <input type="number" min="0" step="any" className={inputCls} value={form.indirectPerHour}
                  onChange={(e) => set("indirectPerHour", e.target.value)} /></div>
            )}
            {form.indirectMethod === "bolo_mensal" && (<>
              <div><label className={labelCls}>Produção mensal esperada (unidades) — ou horas ao lado</label>
                <input type="number" min="0" step="any" className={inputCls} value={form.expectedMonthlyUnits}
                  onChange={(e) => set("expectedMonthlyUnits", e.target.value)} /></div>
              <div><label className={labelCls}>Horas de produção mensais esperadas — ou unidades ao lado</label>
                <input type="number" min="0" step="any" className={inputCls} value={form.expectedMonthlyHours}
                  onChange={(e) => set("expectedMonthlyHours", e.target.value)} />
                <p className="mt-1 text-xs opacity-70">Informe exatamente uma base (unidades OU horas); o bolo é a soma das despesas indiretas mensais abaixo.</p></div>
            </>)}
          </div>

          {ITEM_KINDS.map(({ kind, label, hint }) => (
            <div key={kind} className="mt-6">
              <h4 className="font-bold">{label} <span className="text-sm font-normal opacity-70">({hint})</span></h4>
              <ul className="mt-2 grid gap-2">
                {form.items.map((item: any, idx: number) => item.kind !== kind ? null : (
                  <li key={idx} className="grid grid-cols-2 gap-2 rounded-2xl bg-[#fff8ef] p-3 sm:grid-cols-4">
                    <div className="col-span-2 sm:col-span-1">
                      <label className={labelCls}>Nome</label>
                      <input required className={inputCls} value={item.name}
                        onChange={(e) => setItems(form.items.map((x: any, i: number) => i === idx ? { ...x, name: e.target.value } : x))}
                        placeholder={kind === "taxa_pagamento" ? "Ex.: Pix, Cartão" : kind === "despesa_indireta" ? "Ex.: Aluguel" : "Ex.: Imposto"} />
                    </div>
                    {kind === "despesa_indireta" ? (
                      <div><label className={labelCls}>Valor mensal (R$)</label>
                        <input type="number" min="0" step="any" className={inputCls} value={item.monthlyAmount}
                          onChange={(e) => setItems(form.items.map((x: any, i: number) => i === idx ? { ...x, monthlyAmount: e.target.value } : x))} /></div>
                    ) : (<>
                      <div><label className={labelCls}>% sobre o preço de venda</label>
                        <input type="number" min="0" max="99.9999" step="any" className={inputCls} value={item.ratePct}
                          onChange={(e) => setItems(form.items.map((x: any, i: number) => i === idx ? { ...x, ratePct: e.target.value } : x))} /></div>
                      {kind === "taxa_pagamento" && (
                        <div><label className={labelCls}>Taxa fixa por transação (R$)</label>
                          <input type="number" min="0" step="any" className={inputCls} value={item.fixedFee}
                            onChange={(e) => setItems(form.items.map((x: any, i: number) => i === idx ? { ...x, fixedFee: e.target.value } : x))} /></div>
                      )}
                    </>)}
                    <div className="flex items-end gap-2 pb-1">
                      <label className="flex items-center gap-1 text-sm">
                        <input type="checkbox" checked={item.isActive}
                          onChange={(e) => setItems(form.items.map((x: any, i: number) => i === idx ? { ...x, isActive: e.target.checked } : x))} />
                        Ativo
                      </label>
                      <button type="button" aria-label="Remover item"
                        className="rounded-full border border-red-200 bg-red-50 px-3 py-1 text-sm font-semibold text-red-800"
                        onClick={() => setItems(form.items.filter((_: any, i: number) => i !== idx))}>
                        Remover
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              <button type="button" className={`${btnGhost} mt-2`}
                onClick={() => setItems([...form.items, { kind, name: "", ratePct: "", fixedFee: "0", monthlyAmount: "", isActive: true }])}>
                + Adicionar em {label.toLowerCase()}
              </button>
            </div>
          ))}

          <div className="mt-6 grid gap-4 sm:grid-cols-2">
            <div><label className={labelCls}>Método de pagamento padrão</label>
              <select className={inputCls} value={form.defaultPaymentMethodName}
                onChange={(e) => set("defaultPaymentMethodName", e.target.value)}>
                <option value="">Sem padrão (primeiro ativo)</option>
                {paymentNames.map((n: string) => <option key={n} value={n}>{n}</option>)}
              </select></div>
            <div><label className={labelCls}>Observações desta versão</label>
              <input className={inputCls} value={form.notes} onChange={(e) => set("notes", e.target.value)}
                placeholder="Ex.: premissas informadas pela empresa em…" /></div>
          </div>
          <div className="mt-6 flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className={btnPrimary}>
              {editingId ? "Salvar rascunho" : "Criar rascunho"}
            </button>
            <button type="button" disabled={busy} className={btnGhost}
              onClick={() => { setEditingId(null); setCreating(false); }}>
              Cancelar
            </button>
            {activeSetting && (
              <button type="button" className={btnGhost} onClick={goReviews}>Ver revisões pendentes</button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}

// ---------------- Fila de revisões ----------------
function ReviewsTab({ canWrite, onSimulate, onRole, setMsg, setErr }: any) {
  const [status, setStatus] = useState("pendente");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api(`/api/pricing/reviews?status=${status}&page=${page}&pageSize=20`);
      setData(d);
      if (d.role) onRole(d.role);
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [status, page, onRole, setErr]);
  useEffect(() => { load(); }, [load]);

  async function close(review: any, action: "resolve" | "discard") {
    setBusyId(review.id); setErr(""); setMsg("");
    try {
      await api(`/api/pricing/reviews/${review.id}/${action}`, { method: "POST", body: "{}" });
      setMsg(action === "resolve"
        ? "Revisão marcada como revisada. O preço só muda se você aplicar no simulador."
        : "Revisão descartada. O preço atual continua o mesmo.");
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusyId("");
  }

  return (
    <section>
      <h2 className="mb-1 text-lg font-bold">Revisões de preço</h2>
      <p className="mb-4 text-sm opacity-75">
        Mudança de ingrediente, configuração, receita ou vínculo gera revisão com antes/depois —
        <strong> nenhum preço muda sozinho</strong>. Abra o simulador preenchido, decida e aplique
        (owner/admin) ou marque como revisada/descartada.
      </p>
      <div className="mb-4 flex gap-2 overflow-x-auto pb-1" aria-label="Filtrar revisões por estado">
        {[["pendente", "Pendentes"], ["revisada", "Revisadas"], ["descartada", "Descartadas"], ["todas", "Todas"]].map(([id, label]) => (
          <button key={id} onClick={() => { setStatus(id); setPage(1); }}
            className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${status === id ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>
            {label}
          </button>
        ))}
      </div>
      {loading && !data ? <p>Carregando…</p> : !data?.items?.length ? (
        <div className={`${cardCls} text-center`}>
          <p className="font-semibold">Nenhuma revisão {status === "pendente" ? "pendente" : "neste filtro"}.</p>
          <p className="text-sm opacity-70">Quando um custo ou premissa mudar, o impacto aparece aqui antes de qualquer decisão de preço.</p>
        </div>
      ) : (
        <ul className="grid gap-3">
          {data.items.map((r: any) => (
            <li key={r.id} className={cardCls}>
              <p className="font-bold">{r.productName} — {r.variantName}</p>
              <p className="text-sm opacity-75">
                {TRIGGER_LABEL[r.triggerKind] ?? r.triggerKind} · {fmtDate(r.createdAt ?? r.created_at)}
                {" "}· estado: {r.status}
                {r.reviewedAt ? ` · encerrada em ${fmtDate(r.reviewedAt)}` : ""}
              </p>
              <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm sm:grid-cols-4">
                <div><dt className="opacity-70">Custo completo antes → depois</dt>
                  <dd className="font-bold">{brl(r.fullCostBefore)} → {brl(r.fullCostAfter)}</dd></div>
                <div><dt className="opacity-70">Preço sugerido antes → depois</dt>
                  <dd className="font-bold">{brl(r.suggestedBefore)} → {brl(r.suggestedAfter)}
                    {r.suggestedDiff !== null && r.suggestedDiff !== undefined
                      ? <span className="font-normal opacity-70"> ({r.suggestedDiff >= 0 ? "+" : ""}{brl(r.suggestedDiff)})</span> : null}</dd></div>
                <div><dt className="opacity-70">Preço atual da variação</dt>
                  <dd className="font-bold">{brl(r.liveCurrentPrice ?? r.currentPrice)}</dd></div>
                <div><dt className="opacity-70">Lucro estimado depois (preço atual)</dt>
                  <dd className="font-bold">{brl(r.estimatedProfitAfter)}</dd></div>
              </dl>
              <div className="mt-3 flex flex-wrap gap-2">
                <button className={btnDark} onClick={() => onSimulate(r.variantId)}>
                  Abrir no simulador
                </button>
                {canWrite && r.status === "pendente" && (<>
                  <button disabled={busyId === r.id} className={btnGhost} onClick={() => close(r, "resolve")}>
                    Marcar revisada
                  </button>
                  <button disabled={busyId === r.id} className={btnGhost} onClick={() => close(r, "discard")}>
                    Descartar
                  </button>
                </>)}
              </div>
            </li>
          ))}
        </ul>
      )}
      {data && (
        <div className="mt-5 flex items-center justify-between text-sm">
          <span>{data.total} revisão(ões) · página {data.page} de {data.pages}</span>
          <span className="flex gap-2">
            <button disabled={page <= 1} onClick={() => setPage(page - 1)} className={`${btnGhost} disabled:opacity-40`}>Anterior</button>
            <button disabled={page >= data.pages} onClick={() => setPage(page + 1)} className={`${btnGhost} disabled:opacity-40`}>Próxima</button>
          </span>
        </div>
      )}
    </section>
  );
}
