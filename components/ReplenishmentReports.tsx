"use client";
import { useCallback, useEffect, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

const REPORTS = [
  { id: "posicao", label: "Posição e valorização" },
  { id: "abaixo_minimo", label: "Abaixo do mínimo" },
  { id: "vencimento", label: "Vencendo / vencidos" },
  { id: "movimentacoes", label: "Movimentações por período" },
  { id: "divergencias_inventario", label: "Divergências de inventário" },
  { id: "sem_movimento", label: "Sem movimento" },
  { id: "divergencia_custo", label: "Custo médio × reposição" },
] as const;

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `rep-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Reposição + relatórios integrados ao estoque/compras (etapa 3):
 * sugestão por alvo/mínimo/consumo simulado, agrupada por fornecedor,
 * rascunhos de pedido (nunca enviados) e relatórios com CSV.
 */
export default function ReplenishmentReports() {
  const [data, setData] = useState<any | null>(null);
  const [recipes, setRecipes] = useState<any[]>([]);
  const [simulation, setSimulation] = useState<any[]>([]);
  const [simForm, setSimForm] = useState<any>(
    { recipeVersionId: "", qty: 1 });
  const [reportKind, setReportKind] = useState("posicao");
  const [report, setReport] = useState<any | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [draftKey, setDraftKey] = useState(newKey());

  const load = useCallback(async (sim: any[]) => {
    try {
      const result = await api("/api/replenishment", {
        method: "POST",
        body: JSON.stringify({ simulation: sim, onlySuggested: true }),
      });
      setData(result);
    } catch (e: any) { setErr(e.message); }
  }, []);

  useEffect(() => { load([]); }, [load]);
  useEffect(() => {
    api("/api/recipes?pageSize=100")
      .then((d) => setRecipes(d.items)).catch(() => {});
  }, []);

  async function addSimulation() {
    if (!simForm.recipeVersionId) {
      setErr("Escolha uma ficha para simular o consumo previsto.");
      return;
    }
    const next = [...simulation, {
      recipeVersionId: simForm.recipeVersionId,
      qty: Number(simForm.qty || 1),
    }];
    setSimulation(next);
    setDraftKey(newKey());
    setErr("");
    await load(next);
  }

  async function clearSimulation() {
    setSimulation([]);
    setDraftKey(newKey());
    await load([]);
  }

  async function createDrafts() {
    setBusy(true); setErr(""); setMsg("");
    try {
      const result = await api("/api/replenishment/drafts", {
        method: "POST",
        body: JSON.stringify({
          simulation, idempotencyKey: draftKey,
        }),
      });
      setMsg(result.drafts.length
        ? `Rascunho(s) criado(s): ${result.drafts.map(
            (d: any) => `#${d.orderNumber} ${d.supplierName}`).join(", ")}. `
          + "Nada foi enviado — revise em Compras."
        : "Nenhum rascunho: sugestões sem fornecedor preferido ou sem necessidade.");
      setDraftKey(newKey());
      await load(simulation);
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function loadReport() {
    setBusy(true); setErr("");
    try {
      const params = new URLSearchParams({ kind: reportKind });
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      setReport(await api(`/api/stock/reports?${params}`));
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  const csvHref = `/api/stock/reports?kind=${reportKind}&format=csv`
    + (from ? `&from=${from}` : "") + (to ? `&to=${to}` : "");

  return (
    <section className="mt-8" aria-label="Reposição e relatórios">
      <h2 className="text-xl font-bold">Reposição e relatórios</h2>
      <p className="text-sm opacity-70">
        Sugerido = alvo + consumo previsto − disponível − já pedido.
        Vencido/bloqueado fora do disponível. Rascunho nunca é enviado
        automaticamente.
      </p>
      {msg && <p className="mt-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mt-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      <div className="mt-4 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
        <h3 className="font-bold">Simular consumo previsto (fichas)</h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label className={labelCls}>Ficha técnica</label>
            <select className={inputCls} value={simForm.recipeVersionId}
              onChange={(e) => setSimForm({
                ...simForm, recipeVersionId: e.target.value })}>
              <option value="">Escolha…</option>
              {recipes
                .filter((recipe: any) => recipe.publishedVersionId)
                .map((recipe: any) => (
                  <option key={recipe.id}
                    value={recipe.publishedVersionId}>
                    {recipe.name}
                    {recipe.publishedVersionNumber
                      ? ` · v${recipe.publishedVersionNumber}` : ""}
                  </option>
                ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Lotes planejados</label>
            <input type="number" min="0" step="any" className={inputCls}
              value={simForm.qty}
              onChange={(e) => setSimForm({
                ...simForm, qty: e.target.value })} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button onClick={addSimulation}
            className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 text-sm font-bold">
            Adicionar à simulação
          </button>
          {simulation.length > 0 && (
            <button onClick={clearSimulation}
              className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 text-sm font-bold">
              Limpar simulação ({simulation.length})
            </button>
          )}
        </div>
      </div>

      {data && (
        <div className="mt-4 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-bold">
              Sugestão de compra ({data.summary.suggestedItems} item(ns)
              · {data.summary.belowMinimum} abaixo do mínimo)
            </h3>
            <strong>{data.summary.totalEstimatedValueFormatted}</strong>
          </div>
          {data.groups.length === 0 && (
            <p className="mt-2 text-sm opacity-70">
              Nada para repor agora pelos mínimos/alvos atuais.
            </p>
          )}
          {data.groups.map((group: any) => (
            <div key={group.supplierId ?? "sem"}
              className="mt-4 rounded-2xl bg-[#fff8ef] p-3">
              <div className="flex flex-wrap justify-between gap-2">
                <strong>{group.supplierName}</strong>
                <span>{group.estimatedValueFormatted}</span>
              </div>
              <ul className="mt-2 grid gap-2 text-sm">
                {group.items.map((item: any) => (
                  <li key={item.stockItemId}
                    className="rounded-xl bg-white p-3">
                    <strong>{item.itemName}</strong>
                    {item.belowMinimum && (
                      <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 text-xs font-bold text-red-900">
                        abaixo do mínimo
                      </span>
                    )}
                    <p className="opacity-80">
                      Disponível {item.qtyAvailableFormatted}{" "}
                      {item.baseUnitCode}
                      {item.minQty !== null
                        ? ` · mínimo ${item.minQty}` : ""}
                      {item.targetQty !== null
                        ? ` · alvo ${item.targetQty}` : ""}
                      {item.plannedConsumptionQty
                        ? ` · consumo previsto ${item.plannedConsumptionQty}` : ""}
                      {item.onOrderQty
                        ? ` · já pedido ${item.onOrderQty}` : ""}
                      {" · necessidade "}
                      <strong>
                        {item.neededQtyFormatted} {item.baseUnitCode}
                      </strong>
                      {item.packages !== null
                        ? ` · comprar ${item.packages} embalagem(ns)`
                          + ` (${item.purchaseQtyFormatted} ${item.purchaseUnitCode})`
                        : " · sem embalagem de fornecedor preferido"}
                      {item.estimatedValueFormatted
                        ? ` · ≈ ${item.estimatedValueFormatted}` : ""}
                    </p>
                    {item.expiryAlerts.length > 0 && (
                      <p className="font-semibold text-amber-900">
                        Validade: {item.expiryAlerts.map((a: any) =>
                          `lote ${a.lotCode ?? "sem código"} `
                          + (a.daysToExpiry < 0
                            ? `vencido em ${a.expiresAt}`
                            : `vence em ${a.daysToExpiry} dia(s)`),
                        ).join("; ")} — confira antes de comprar por cima.
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {data.summary.withoutSupplier > 0 && (
            <p className="mt-3 text-sm text-amber-900">
              {data.summary.withoutSupplier} item(ns) sem fornecedor
              preferido: cadastre o item fornecido para gerar rascunho.
            </p>
          )}
          <button disabled={busy || data.groups.every(
              (g: any) => !g.supplierId)}
            onClick={createDrafts}
            className="mt-4 rounded-full bg-[#3b2416] px-6 py-3 font-bold text-white disabled:opacity-40">
            Gerar rascunhos por fornecedor
          </button>
        </div>
      )}

      <div className="mt-4 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
        <h3 className="font-bold">Relatórios de estoque</h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <div>
            <label className={labelCls}>Relatório</label>
            <select className={inputCls} value={reportKind}
              onChange={(e) => setReportKind(e.target.value)}>
              {REPORTS.map((r) => (
                <option key={r.id} value={r.id}>{r.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>De</label>
            <input type="date" className={inputCls} value={from}
              onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Até</label>
            <input type="date" className={inputCls} value={to}
              onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button disabled={busy} onClick={loadReport}
            className="rounded-full bg-[#3b2416] px-5 py-2.5 text-sm font-bold text-white disabled:opacity-40">
            Gerar
          </button>
          <a href={csvHref}
            className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 text-sm font-bold">
            Baixar CSV
          </a>
        </div>
        {report && (
          <div className="mt-4">
            <p className="text-sm opacity-70">
              {report.total} linha(s)
              {report.summary.totalValueFormatted
                ? ` · valor total ${report.summary.totalValueFormatted}`
                : ""}
            </p>
            <ul className="mt-2 grid max-h-96 gap-2 overflow-y-auto text-sm">
              {report.rows.slice(0, 100).map((row: any, index: number) => (
                <li key={index} className="rounded-xl bg-[#fff8ef] p-3">
                  <strong>{row.itemName ?? row.operationKind ?? "—"}</strong>
                  <span className="opacity-80">
                    {" · "}
                    {Object.entries(row)
                      .filter(([key, value]) =>
                        !["itemName", "stockItemId", "lotId",
                          "operationId", "inventoryCountId"].includes(key)
                        && value !== null && value !== undefined
                        && value !== "")
                      .slice(0, 8)
                      .map(([key, value]) =>
                        `${key}: ${Array.isArray(value)
                          ? value.join(", ") : value}`)
                      .join(" · ")}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
