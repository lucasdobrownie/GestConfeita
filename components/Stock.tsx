"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";
import ReplenishmentReports from "@/components/ReplenishmentReports";

const KIND_LABEL: Record<string, string> = {
  ingrediente: "Ingrediente", embalagem: "Embalagem", insumo: "Insumo",
  produto_acabado: "Produto acabado", revenda: "Revenda",
};
const ALERT_LABEL: Record<string, string> = {
  negativo: "Saldo negativo", esgotado: "Esgotado",
  abaixo_minimo: "Abaixo do mínimo", vencido: "Lote vencido",
  vencendo: "Vencendo", quarentena: "Quarentena", bloqueado: "Bloqueado",
};
const LOT_STATUS_LABEL: Record<string, string> = {
  ativo: "Ativo", quarentena: "Quarentena", bloqueado: "Bloqueado",
  vencido: "Vencido", esgotado: "Esgotado",
};
const OP_KINDS = [
  { id: "entrada_manual", label: "Entrada" },
  { id: "saida_manual", label: "Saída" },
  { id: "ajuste_inventario", label: "Ajuste" },
  { id: "perda", label: "Perda" },
  { id: "vencimento", label: "Vencimento" },
] as const;
const REASONS: Record<string, { id: string; label: string }[]> = {
  entrada_manual: [
    { id: "correcao_abertura", label: "Correção de abertura" },
    { id: "producao_interna", label: "Produção interna de insumo" },
    { id: "doacao", label: "Doação" },
    { id: "amostra_recebida", label: "Amostra recebida" },
    { id: "outro", label: "Outro" },
  ],
  saida_manual: [
    { id: "uso_interno", label: "Uso interno" },
    { id: "amostra", label: "Amostra" },
    { id: "degustacao", label: "Degustação" },
    { id: "outro", label: "Outro" },
  ],
  ajuste_inventario: [
    { id: "contagem", label: "Contagem" },
    { id: "correcao_erro", label: "Correção de erro" },
    { id: "outro", label: "Outro" },
  ],
  perda: [
    { id: "quebra", label: "Quebra" },
    { id: "deterioracao", label: "Deterioração" },
    { id: "extravio", label: "Extravio" },
    { id: "outro", label: "Outro" },
  ],
  vencimento: [
    { id: "validade_vencida", label: "Validade vencida" },
    { id: "outro", label: "Outro" },
  ],
};
const UNIT_FACTOR: Record<string, number> = { g: 1, kg: 1000, ml: 1, l: 1000, un: 1 };
const fmtQty = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR", { maximumFractionDigits: 6 });
const fmtBrl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `op-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default function Stock() {
  const [items, setItems] = useState<any[]>([]);
  const [alerts, setAlerts] = useState<any[]>([]);
  const [role, setRole] = useState<string>("");
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("");
  const [onlyAlerts, setOnlyAlerts] = useState(false);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [detail, setDetail] = useState<any | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Formulário de movimentação (uma linha por postagem nesta tela).
  const [opItem, setOpItem] = useState<any | null>(null);
  const [opKind, setOpKind] = useState<string>("entrada_manual");
  const [opForm, setOpForm] = useState<any>({});
  const [opKey, setOpKey] = useState(newKey());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const [lotAction, setLotAction] = useState<any | null>(null);
  const [lotReason, setLotReason] = useState("");
  const [reverseTarget, setReverseTarget] = useState<any | null>(null);
  const [reverseReason, setReverseReason] = useState("");
  const [policyForm, setPolicyForm] = useState<any>({});

  const isAdmin = role === "owner" || role === "admin";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        q, page: String(page), pageSize: "20",
      });
      if (kind) params.set("kind", kind);
      if (onlyAlerts) params.set("onlyAlerts", "true");
      const [list, alertList] = await Promise.all([
        api(`/api/stock/items?${params}`),
        api(`/api/stock/alerts`),
      ]);
      setItems(list.items); setTotal(list.total); setRole(list.role ?? "");
      setAlerts(alertList.items);
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [q, page, kind, onlyAlerts]);
  useEffect(() => { load(); }, [load]);

  async function openDetail(item: any) {
    if (detail?.item?.id === item.id) { setDetail(null); return; }
    setDetailLoading(true); setErr("");
    try {
      const d = await api(`/api/stock/items/${item.id}`);
      setDetail(d);
      setPolicyForm({
        trackStock: d.item.trackStock, lotTracking: d.item.lotTracking,
        allowNegative: d.item.allowNegative,
        minQty: d.item.minQty ?? "", targetQty: d.item.targetQty ?? "",
        maxQty: d.item.maxQty ?? "",
        expiryAlertDays: d.item.expiryAlertDays,
      });
    } catch (e: any) { setErr(e.message); }
    setDetailLoading(false);
  }

  function startOperation(item: any, kindId: string) {
    setOpItem(item);
    setOpKind(kindId);
    setOpForm({
      qty: "", unitCode: item.baseUnitCode, unitCost: "",
      lotId: "", lotCode: "", expiresAt: "",
      reasonCode: REASONS[kindId][0].id, reasonNotes: "",
      authorizeNegative: false,
    });
    setOpKey(newKey());
    setConfirming(false);
    setErr(""); setMsg("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  const setOp = (k: string, v: any) => {
    setOpForm((f: any) => ({ ...f, [k]: v }));
    setConfirming(false);
    setOpKey(newKey()); // conteúdo mudou: nova chave de idempotência
  };

  const preview = useMemo(() => {
    if (!opItem) return null;
    const qty = Number(opForm.qty);
    if (!qty || qty <= 0) return null;
    const factor = (UNIT_FACTOR[opForm.unitCode] ?? 1)
      / (UNIT_FACTOR[opItem.baseUnitCode] ?? 1);
    const qtyBase = qty * factor;
    const isEntry = opKind === "entrada_manual"
      || (opKind === "ajuste_inventario" && opForm.direction === "mais");
    const delta = isEntry ? qtyBase : -qtyBase;
    let avgAfter = opItem.averageUnitCost ?? null;
    if (opKind === "entrada_manual" && opForm.unitCost !== "") {
      const costBase = (Number(opForm.unitCost) * qty) / qtyBase;
      const oldQty = opItem.qtyOnHand;
      avgAfter = opItem.averageUnitCost == null ? null
        : oldQty + qtyBase > 0
          ? (oldQty * opItem.averageUnitCost + qtyBase * costBase)
            / (oldQty + qtyBase)
          : opItem.averageUnitCost;
    }
    return {
      qtyBase, delta,
      physicalAfter: opItem.qtyOnHand + delta,
      availableAfter: opItem.qtyAvailable + delta,
      avgAfter,
      exitValue: delta < 0 && opItem.averageUnitCost != null
        ? Math.abs(delta) * opItem.averageUnitCost : null,
    };
  }, [opItem, opForm, opKind]);

  async function submitOperation() {
    if (!opItem || busy) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const qty = Number(opForm.qty);
      const line: any = {
        stockItemId: opItem.id,
        unitCode: opForm.unitCode,
        lotId: opForm.lotId || null,
        lotCode: opForm.lotCode || null,
        expiresAt: opForm.expiresAt || null,
      };
      if (opKind === "ajuste_inventario") {
        line.qtyDelta = opForm.direction === "mais" ? qty : -qty;
      } else {
        line.qty = qty;
      }
      if (opKind === "entrada_manual" && opForm.unitCost !== "") {
        line.unitCost = Number(opForm.unitCost);
      }
      const result = await api(`/api/stock/operations`, {
        method: "POST",
        body: JSON.stringify({
          operationKind: opKind,
          idempotencyKey: opKey,
          reasonCode: opForm.reasonCode,
          reasonNotes: opForm.reasonNotes || null,
          authorizeNegative: !!opForm.authorizeNegative,
          lines: [line],
        }),
      });
      setMsg(result.deduplicated
        ? "Operação já estava postada (retry seguro) — saldo não duplicou."
        : `Movimentação postada: ${OP_KINDS.find((k) => k.id === opKind)?.label} de ${opItem.name}.`);
      setOpItem(null); setConfirming(false);
      if (detail?.item?.id === opItem.id) setDetail(null);
      await load();
    } catch (e: any) {
      setErr(e.message);
      setConfirming(false);
    }
    setBusy(false);
  }

  async function submitLotStatus() {
    if (!lotAction) return;
    setBusy(true); setErr("");
    try {
      await api(`/api/stock/lots/${lotAction.lot.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({
          status: lotAction.status, reason: lotReason || null,
        }),
      });
      setMsg(`Lote ${lotAction.lot.lotCode ?? "sem código"}: ${LOT_STATUS_LABEL[lotAction.status]}.`);
      setLotAction(null); setLotReason("");
      const itemId = detail?.item?.id;
      setDetail(null);
      await load();
      if (itemId) {
        const item = items.find((i) => i.id === itemId);
        if (item) await openDetail(item);
      }
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function submitReverse() {
    if (!reverseTarget) return;
    setBusy(true); setErr("");
    try {
      await api(
        `/api/stock/operations/${reverseTarget.operationId}/reverse`, {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: newKey(),
            reasonCode: "correcao_erro",
            reasonNotes: reverseReason || null,
          }),
        });
      setMsg("Operação estornada — saldo devolvido aos mesmos lotes.");
      setReverseTarget(null); setReverseReason(""); setDetail(null);
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function submitPolicy() {
    if (!detail) return;
    setBusy(true); setErr("");
    try {
      const numOrNull = (v: any) =>
        v === "" || v === undefined ? null : Number(v);
      await api(`/api/stock/items/${detail.item.id}/policy`, {
        method: "PATCH",
        body: JSON.stringify({
          trackStock: policyForm.trackStock,
          lotTracking: policyForm.lotTracking,
          allowNegative: policyForm.allowNegative,
          minQty: numOrNull(policyForm.minQty),
          targetQty: numOrNull(policyForm.targetQty),
          maxQty: numOrNull(policyForm.maxQty),
          expiryAlertDays: Number(policyForm.expiryAlertDays),
        }),
      });
      setMsg("Política de estoque atualizada.");
      await load();
      const d = await api(`/api/stock/items/${detail.item.id}`);
      setDetail(d);
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  const criticalAlerts = alerts.filter((a) => a.severity === "critico");

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">GESTCONFEITA · NÚCLEO OPERACIONAL</p>
        <h1 className="text-3xl font-bold">Estoque</h1>
        <p className="text-sm opacity-70">
          Ambiente privado de desenvolvimento — Fase 4 completa (estoque,
          fornecedores e compras). Saldo disponível primeiro; lote e
          validade visíveis no cartão.
        </p>
      </header>
      <ModuleNav active="stock" />

      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      {alerts.length > 0 && (
        <section className="mb-5 rounded-3xl border border-amber-200 bg-amber-50 p-4" aria-label="Alertas de estoque">
          <h2 className="font-bold">
            Alertas ({alerts.length}
            {criticalAlerts.length ? ` · ${criticalAlerts.length} crítico(s)` : ""})
          </h2>
          <ul className="mt-2 grid gap-1 text-sm">
            {alerts.slice(0, 8).map((a, i) => (
              <li key={i} className={a.severity === "critico" ? "text-red-900" : ""}>
                <strong>{a.itemName}:</strong> {a.message}
              </li>
            ))}
          </ul>
          {alerts.length > 8 && (
            <p className="mt-1 text-sm opacity-70">
              e mais {alerts.length - 8} alerta(s) — use “Só com alerta”.
            </p>
          )}
        </section>
      )}

      {opItem && (
        <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6" aria-label="Movimentação de estoque">
          <h2 className="text-lg font-bold">
            {OP_KINDS.find((k) => k.id === opKind)?.label} — {opItem.name}
          </h2>
          <p className="mb-3 text-sm opacity-75">
            Disponível {fmtQty(opItem.qtyAvailable)} {opItem.baseUnitCode} ·
            físico {fmtQty(opItem.qtyOnHand)} · reservado {fmtQty(opItem.qtyReserved)} ·
            custo médio {opItem.averageUnitCostFormatted ?? "—"}/{opItem.baseUnitCode}
            {opItem.replacementUnitCostFormatted
              ? ` · reposição ${opItem.replacementUnitCostFormatted}/${opItem.baseUnitCode}` : ""}
          </p>
          <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Tipo de movimentação">
            {OP_KINDS.map((k) => (
              <button key={k.id} type="button"
                onClick={() => {
                  setOpKind(k.id);
                  setOpForm((f: any) => ({
                    ...f, reasonCode: REASONS[k.id][0].id,
                    direction: "menos",
                  }));
                  setOpKey(newKey()); setConfirming(false);
                }}
                className={`rounded-full px-4 py-2 text-sm font-semibold ${opKind === k.id ? "bg-[#3b2416] text-[#fff8ef]" : "border border-[#e5d5c3] bg-white"}`}>
                {k.label}
              </button>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {opKind === "ajuste_inventario" && (
              <div>
                <label className={labelCls}>Sentido do ajuste</label>
                <select className={inputCls} value={opForm.direction ?? "menos"}
                  onChange={(e) => setOp("direction", e.target.value)}>
                  <option value="menos">Para menos (sai do saldo)</option>
                  <option value="mais">Para mais (entra no saldo)</option>
                </select>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelCls}>Quantidade</label>
                <input required type="number" step="any" min="0" className={inputCls}
                  value={opForm.qty ?? ""}
                  onChange={(e) => setOp("qty", e.target.value)}
                  placeholder="Ex.: 350" />
              </div>
              <div>
                <label className={labelCls}>Unidade</label>
                <select className={inputCls} value={opForm.unitCode}
                  onChange={(e) => setOp("unitCode", e.target.value)}>
                  {["g", "kg", "ml", "l", "un"].map((u) =>
                    <option key={u} value={u}>{u}</option>)}
                </select>
              </div>
            </div>
            {opKind === "entrada_manual" && (
              <div>
                <label className={labelCls}>
                  Custo de aquisição por {opForm.unitCode} (R$)
                </label>
                <input type="number" step="any" min="0" className={inputCls}
                  value={opForm.unitCost ?? ""}
                  onChange={(e) => setOp("unitCost", e.target.value)}
                  placeholder="Ex.: 30,00 por kg" />
                <p className="mt-1 text-xs opacity-70">
                  Custo zero (doação/amostra) exige motivo detalhado.
                </p>
              </div>
            )}
            {(opKind === "entrada_manual"
              || (opKind === "ajuste_inventario" && opForm.direction === "mais")) && (
              <>
                <div>
                  <label className={labelCls}>
                    Código do lote {opItem.lotTracking === "obrigatorio" ? "(obrigatório)" : "(opcional)"}
                  </label>
                  <input className={inputCls} value={opForm.lotCode ?? ""}
                    onChange={(e) => setOp("lotCode", e.target.value)}
                    placeholder="Ex.: L2026-12" />
                </div>
                <div>
                  <label className={labelCls}>
                    Validade {opItem.lotTracking === "obrigatorio" ? "(obrigatória)" : "(opcional)"}
                  </label>
                  <input type="date" className={inputCls}
                    value={opForm.expiresAt ?? ""}
                    onChange={(e) => setOp("expiresAt", e.target.value)} />
                </div>
              </>
            )}
            {opKind !== "entrada_manual" && detail?.item?.id === opItem.id
              && detail.lots?.length > 0 && (
              <div>
                <label className={labelCls}>Lote (vazio = FEFO automático)</label>
                <select className={inputCls} value={opForm.lotId ?? ""}
                  onChange={(e) => setOp("lotId", e.target.value)}>
                  <option value="">FEFO — vence primeiro, sai primeiro</option>
                  {detail.lots.filter((l: any) => l.qtyOnHand > 0).map((l: any) => (
                    <option key={l.id} value={l.id}>
                      {l.lotCode ?? "Sem código"} · {fmtQty(l.qtyOnHand)} {l.baseUnitCode}
                      {l.expiresAt ? ` · vence ${l.expiresAt}` : ""}
                      {` · ${LOT_STATUS_LABEL[l.effectiveStatus]}`}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className={labelCls}>Motivo</label>
              <select className={inputCls} value={opForm.reasonCode}
                onChange={(e) => setOp("reasonCode", e.target.value)}>
                {REASONS[opKind].map((r) =>
                  <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>Detalhe do motivo</label>
              <input className={inputCls} value={opForm.reasonNotes ?? ""}
                onChange={(e) => setOp("reasonNotes", e.target.value)}
                placeholder="Opcional, salvo custo zero/negativo" />
            </div>
            {opKind === "saida_manual" && isAdmin && opItem.allowNegative && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={!!opForm.authorizeNegative}
                  onChange={(e) => setOp("authorizeNegative", e.target.checked)} />
                Autorizar saldo negativo (exceção: política + admin + motivo)
              </label>
            )}
          </div>

          {preview && (
            <div className="mt-4 rounded-2xl bg-[#fff8ef] p-3 text-sm" aria-label="Prévia antes e depois">
              <p className="font-semibold">Antes → depois (prévia; o servidor confirma)</p>
              <p>
                Físico {fmtQty(opItem.qtyOnHand)} → {fmtQty(preview.physicalAfter)} {opItem.baseUnitCode} ·
                disponível {fmtQty(opItem.qtyAvailable)} → {fmtQty(preview.availableAfter)}
              </p>
              <p>
                Custo médio {opItem.averageUnitCostFormatted ?? "—"} → {preview.avgAfter == null ? "—" : fmtBrl(preview.avgAfter)}/{opItem.baseUnitCode}
                {preview.exitValue !== null
                  ? ` · valor da saída ${fmtBrl(preview.exitValue)}` : ""}
              </p>
              {preview.availableAfter < 0 && (
                <p className="font-semibold text-red-800">
                  Disponível ficaria negativo — só posta com exceção autorizada.
                </p>
              )}
            </div>
          )}

          <div className="mt-4 flex flex-wrap gap-2">
            {!confirming ? (
              <button type="button" disabled={!preview || busy}
                onClick={() => setConfirming(true)}
                className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white disabled:opacity-40">
                Revisar e confirmar
              </button>
            ) : (
              <button type="button" disabled={busy}
                onClick={submitOperation}
                className="rounded-full bg-[#3b2416] px-6 py-3 font-bold text-white disabled:opacity-40">
                {busy ? "Postando…" : "Confirmar postagem"}
              </button>
            )}
            <button type="button" disabled={busy}
              onClick={() => { setOpItem(null); setConfirming(false); }}
              className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">
              Cancelar
            </button>
          </div>
          {confirming && preview && (
            <p className="mt-2 text-sm opacity-80">
              Ao confirmar, a movimentação entra no livro-razão e não pode
              ser editada — correção só por estorno.
            </p>
          )}
        </section>
      )}

      <div className="mb-4 grid gap-2 sm:grid-cols-[1fr_auto_auto]">
        <input aria-label="Buscar item" className={inputCls}
          placeholder="Buscar item, produto ou SKU…" value={q}
          onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select aria-label="Tipo de item" className={inputCls} value={kind}
          onChange={(e) => { setKind(e.target.value); setPage(1); }}>
          <option value="">Todos os tipos</option>
          {Object.entries(KIND_LABEL).map(([id, label]) =>
            <option key={id} value={id}>{label}</option>)}
        </select>
        <label className="flex items-center gap-2 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm font-medium">
          <input type="checkbox" checked={onlyAlerts}
            onChange={(e) => { setOnlyAlerts(e.target.checked); setPage(1); }} />
          Só com alerta
        </label>
      </div>

      {loading ? <p>Carregando…</p> : items.length === 0 ? (
        <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <p className="font-semibold">Nenhum item de estoque aqui.</p>
          <p className="text-sm opacity-70">
            Ingredientes e variações cadastrados ganham item de estoque
            automaticamente.
          </p>
        </div>
      ) : (
        <ul className="grid gap-3">
          {items.map((item) => (
            <li key={item.id} className="rounded-3xl bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-bold">{item.name}</p>
                  <p className="text-sm opacity-75">
                    {KIND_LABEL[item.itemKind]}
                    {item.sku ? ` · SKU ${item.sku}` : ""}
                    {item.trackStock ? "" : " · sem controle de saldo"}
                    {item.minQty !== null
                      ? ` · mínimo ${fmtQty(item.minQty)} ${item.baseUnitCode}` : ""}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-2xl font-bold">
                    {item.qtyAvailableFormatted}
                    <span className="text-sm font-semibold"> {item.baseUnitCode} disponível</span>
                  </p>
                  <p className="text-sm opacity-75">
                    físico {item.qtyOnHandFormatted} · reservado {fmtQty(item.qtyReserved)}
                    {item.expiredQty > 0
                      ? ` · vencido ${fmtQty(item.expiredQty)}` : ""}
                  </p>
                </div>
              </div>
              <p className="mt-1 text-sm opacity-75">
                Custo médio {item.averageUnitCostFormatted ?? "—"}/{item.baseUnitCode}
                {item.replacementUnitCostFormatted
                  ? ` · reposição ${item.replacementUnitCostFormatted}/${item.baseUnitCode}` : ""}
                {item.totalValueFormatted ? ` · valor em estoque ${item.totalValueFormatted}` : ""}
                {item.nextExpiry ? ` · próximo vencimento ${item.nextExpiry}` : ""}
                {item.preferredSupplierName
                  ? ` · fornecedor preferido ${item.preferredSupplierName}` : ""}
              </p>
              {item.alertKinds.length > 0 && (
                <p className="mt-2 flex flex-wrap gap-1">
                  {item.alertKinds.map((a: string) => (
                    <span key={a}
                      className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-900">
                      {ALERT_LABEL[a] ?? a}
                    </span>
                  ))}
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button onClick={() => startOperation(item, "entrada_manual")}
                  className="rounded-full bg-[#c47b3a] px-4 py-2 text-sm font-bold text-white">
                  Entrada
                </button>
                <button onClick={() => startOperation(item, "saida_manual")}
                  className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-bold text-white">
                  Saída
                </button>
                <button onClick={() => openDetail(item)}
                  className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
                  {detail?.item?.id === item.id ? "Fechar detalhe" : "Lotes e histórico"}
                </button>
              </div>

              {detail?.item?.id === item.id && (
                <div className="mt-4 grid gap-4 border-t border-[#f0e2d0] pt-4">
                  <section aria-label="Lotes">
                    <h3 className="mb-2 font-bold">Lotes</h3>
                    {detail.lots.length === 0 ? (
                      <p className="text-sm opacity-70">Sem lotes ainda — a primeira entrada cria o lote.</p>
                    ) : (
                      <ul className="grid gap-2">
                        {detail.lots.map((lot: any) => (
                          <li key={lot.id} className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
                            <p className="font-semibold">
                              {lot.lotCode ?? (lot.isImplicitDefault ? "Lote padrão" : "Sem código")}
                              {` · ${fmtQty(lot.qtyOnHand)} ${lot.baseUnitCode}`}
                              {lot.qtyReserved > 0 ? ` (reservado ${fmtQty(lot.qtyReserved)})` : ""}
                              {` · ${LOT_STATUS_LABEL[lot.effectiveStatus]}`}
                            </p>
                            <p className="opacity-75">
                              {lot.expiresAt ? `Validade ${lot.expiresAt} · ` : "Sem validade · "}
                              custo de aquisição {lot.acquisitionUnitCostFormatted}/{lot.baseUnitCode}
                              {lot.supplierName ? ` · ${lot.supplierName}` : ""}
                              {lot.statusReason ? ` · motivo: ${lot.statusReason}` : ""}
                            </p>
                            {role !== "viewer" && lot.qtyOnHand > 0 && (
                              <p className="mt-2 flex flex-wrap gap-2">
                                {lot.effectiveStatus !== "quarentena" && (
                                  <button className="rounded-full border border-[#e5d5c3] bg-white px-3 py-1 font-semibold"
                                    onClick={() => { setLotAction({ lot, status: "quarentena" }); setLotReason(""); }}>
                                    Quarentena
                                  </button>
                                )}
                                {lot.effectiveStatus !== "bloqueado" && (
                                  <button className="rounded-full border border-[#e5d5c3] bg-white px-3 py-1 font-semibold"
                                    onClick={() => { setLotAction({ lot, status: "bloqueado" }); setLotReason(""); }}>
                                    Bloquear
                                  </button>
                                )}
                                {(lot.status === "quarentena" || lot.status === "bloqueado") && (
                                  <button className="rounded-full border border-[#e5d5c3] bg-white px-3 py-1 font-semibold"
                                    onClick={() => { setLotAction({ lot, status: "ativo" }); setLotReason(""); }}>
                                    Desbloquear
                                  </button>
                                )}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {lotAction && (
                      <div className="mt-3 rounded-2xl border border-[#e5d5c3] p-3">
                        <p className="mb-2 text-sm font-semibold">
                          {LOT_STATUS_LABEL[lotAction.status]} — lote {lotAction.lot.lotCode ?? "sem código"}
                        </p>
                        <input className={inputCls} value={lotReason}
                          onChange={(e) => setLotReason(e.target.value)}
                          placeholder="Motivo (obrigatório p/ quarentena/bloqueio)" />
                        <p className="mt-2 flex gap-2">
                          <button disabled={busy} onClick={submitLotStatus}
                            className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-bold text-white disabled:opacity-40">
                            Confirmar
                          </button>
                          <button disabled={busy} onClick={() => setLotAction(null)}
                            className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
                            Cancelar
                          </button>
                        </p>
                      </div>
                    )}
                  </section>

                  <section aria-label="Movimentações recentes">
                    <h3 className="mb-2 font-bold">Movimentações recentes</h3>
                    {detail.movements.length === 0 ? (
                      <p className="text-sm opacity-70">Nenhuma movimentação postada.</p>
                    ) : (
                      <ul className="grid gap-2 text-sm">
                        {detail.movements.map((m: any) => (
                          <li key={m.id} className="rounded-2xl bg-[#fff8ef] p-3">
                            <p className="font-semibold">
                              {m.qtyDelta > 0 ? "+" : ""}{m.qtyDeltaFormatted} {m.baseUnitCode}
                              {` · ${m.operationKind}`}
                              {m.operationStatus === "estornada" ? " · estornada" : ""}
                              {m.negativeAuthorized ? " · negativo autorizado" : ""}
                            </p>
                            <p className="opacity-75">
                              {new Date(m.occurredAt).toLocaleString("pt-BR")}
                              {m.lotCode ? ` · lote ${m.lotCode}` : ""}
                              {` · custo ${m.unitCostFormatted}/${m.baseUnitCode} · total ${m.totalCostFormatted}`}
                              {` · saldo após ${fmtQty(m.balanceQtyAfter)}`}
                              {m.reasonCode ? ` · ${m.reasonCode}` : ""}
                              {m.reasonNotes ? ` — ${m.reasonNotes}` : ""}
                            </p>
                            {isAdmin && m.operationStatus === "postada"
                              && m.operationKind !== "estorno" && (
                              <button className="mt-2 rounded-full border border-red-200 bg-red-50 px-3 py-1 font-semibold text-red-800"
                                onClick={() => { setReverseTarget(m); setReverseReason(""); }}>
                                Estornar operação
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {reverseTarget && (
                      <div className="mt-3 rounded-2xl border border-red-200 p-3">
                        <p className="mb-2 text-sm font-semibold">
                          Estornar {reverseTarget.operationKind} de {reverseTarget.qtyDeltaFormatted} {reverseTarget.baseUnitCode}?
                          O saldo volta aos mesmos lotes; a operação original fica marcada como estornada.
                        </p>
                        <input className={inputCls} value={reverseReason}
                          onChange={(e) => setReverseReason(e.target.value)}
                          placeholder="Motivo do estorno" />
                        <p className="mt-2 flex gap-2">
                          <button disabled={busy} onClick={submitReverse}
                            className="rounded-full bg-red-800 px-4 py-2 text-sm font-bold text-white disabled:opacity-40">
                            Confirmar estorno
                          </button>
                          <button disabled={busy} onClick={() => setReverseTarget(null)}
                            className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
                            Cancelar
                          </button>
                        </p>
                      </div>
                    )}
                  </section>

                  <section aria-label="Política do item">
                    <h3 className="mb-2 font-bold">
                      Política do item {isAdmin ? "" : "(só owner/admin altera)"}
                    </h3>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" disabled={!isAdmin}
                          checked={!!policyForm.trackStock}
                          onChange={(e) => setPolicyForm({ ...policyForm, trackStock: e.target.checked })} />
                        Controlar saldo
                      </label>
                      <div>
                        <label className={labelCls}>Controle de lote</label>
                        <select className={inputCls} disabled={!isAdmin}
                          value={policyForm.lotTracking ?? "opcional"}
                          onChange={(e) => setPolicyForm({ ...policyForm, lotTracking: e.target.value })}>
                          <option value="nenhum">Nenhum</option>
                          <option value="opcional">Opcional</option>
                          <option value="obrigatorio">Obrigatório (código + validade)</option>
                        </select>
                      </div>
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" disabled={!isAdmin}
                          checked={!!policyForm.allowNegative}
                          onChange={(e) => setPolicyForm({ ...policyForm, allowNegative: e.target.checked })} />
                        Permitir negativo autorizado
                      </label>
                      <div>
                        <label className={labelCls}>Estoque mínimo ({item.baseUnitCode})</label>
                        <input type="number" step="any" min="0" disabled={!isAdmin}
                          className={inputCls} value={policyForm.minQty ?? ""}
                          onChange={(e) => setPolicyForm({ ...policyForm, minQty: e.target.value })} />
                      </div>
                      <div>
                        <label className={labelCls}>Estoque alvo</label>
                        <input type="number" step="any" min="0" disabled={!isAdmin}
                          className={inputCls} value={policyForm.targetQty ?? ""}
                          onChange={(e) => setPolicyForm({ ...policyForm, targetQty: e.target.value })} />
                      </div>
                      <div>
                        <label className={labelCls}>Estoque máximo</label>
                        <input type="number" step="any" min="0" disabled={!isAdmin}
                          className={inputCls} value={policyForm.maxQty ?? ""}
                          onChange={(e) => setPolicyForm({ ...policyForm, maxQty: e.target.value })} />
                      </div>
                      <div>
                        <label className={labelCls}>Alertar validade (dias antes)</label>
                        <input type="number" min="0" max="365" disabled={!isAdmin}
                          className={inputCls} value={policyForm.expiryAlertDays ?? 30}
                          onChange={(e) => setPolicyForm({ ...policyForm, expiryAlertDays: e.target.value })} />
                      </div>
                    </div>
                    {isAdmin && (
                      <button disabled={busy} onClick={submitPolicy}
                        className="mt-3 rounded-full bg-[#3b2416] px-5 py-2.5 text-sm font-bold text-white disabled:opacity-40">
                        Salvar política
                      </button>
                    )}
                  </section>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {detailLoading && <p className="mt-3 text-sm">Carregando detalhe…</p>}
      <div className="mt-5 flex items-center justify-between text-sm">
        <span>{total} item(ns) · página {page}</span>
        <span className="flex gap-2">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">Anterior</button>
          <button disabled={page * 20 >= total} onClick={() => setPage(page + 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">Próxima</button>
        </span>
      </div>
      <ReplenishmentReports />
    </div>
  );
}
