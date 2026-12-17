"use client";
import { useCallback, useEffect, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";

const STATUS_LABEL: Record<string, string> = {
  rascunho: "Rascunho", contando: "Contando", em_revisao: "Em revisão",
  postada: "Postada", cancelada: "Cancelada",
};
const SCOPE_LABEL: Record<string, string> = {
  local: "Local inteiro", categoria: "Categoria", itens: "Itens escolhidos",
};

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `inv-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default function Inventory() {
  const [counts, setCounts] = useState<any[]>([]);
  const [role, setRole] = useState("");
  const [detail, setDetail] = useState<any | null>(null);
  const [items, setItems] = useState<any[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [form, setForm] = useState<any>({
    scopeKind: "local", blindCount: false, recountTolerancePct: 0,
    categoryId: "", stockItemIds: [] as string[], notes: "",
  });
  const [lineEdits, setLineEdits] = useState<Record<string, any>>({});
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmPost, setConfirmPost] = useState(false);
  const [postKey, setPostKey] = useState(newKey());

  const isAdmin = role === "owner" || role === "admin";
  const canWrite = role !== "viewer" && role !== "";

  const load = useCallback(async () => {
    try {
      const data = await api("/api/inventory/counts?pageSize=50");
      setCounts(data.items);
      setRole(data.role);
    } catch (e: any) { setErr(e.message); }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api("/api/stock/items?pageSize=100&trackStock=true")
      .then((d) => setItems(d.items)).catch(() => {});
    api("/api/categories?pageSize=100")
      .then((d) => setCategories(d.items)).catch(() => {});
  }, []);

  async function openDetail(id: string) {
    setErr(""); setConfirmPost(false); setPostKey(newKey());
    try {
      const data = await api(`/api/inventory/counts/${id}`);
      setDetail(data);
      setRole(data.role);
      const edits: Record<string, any> = {};
      for (const line of data.lines) {
        edits[line.id] = {
          countedQty: line.countedQty ?? "",
          recountQty: line.recountQty ?? "",
          divergenceReason: line.divergenceReason ?? "",
        };
      }
      setLineEdits(edits);
    } catch (e: any) { setErr(e.message); }
  }

  async function create() {
    setBusy(true); setErr(""); setMsg("");
    try {
      const data = await api("/api/inventory/counts", {
        method: "POST",
        body: JSON.stringify({
          scopeKind: form.scopeKind,
          categoryId: form.scopeKind === "categoria"
            ? form.categoryId || null : null,
          stockItemIds: form.scopeKind === "itens"
            ? form.stockItemIds : [],
          blindCount: !!form.blindCount,
          recountTolerancePct: Number(form.recountTolerancePct || 0),
          notes: form.notes || null,
        }),
      });
      setMsg(`Sessão criada com ${data.lines.length} linha(s) e esperado congelado. Inicie a contagem.`);
      await load();
      await openDetail(data.id);
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function saveLines() {
    if (!detail) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const lines = detail.lines.map((line: any) => {
        const edit = lineEdits[line.id] ?? {};
        return {
          lineId: line.id,
          countedQty: edit.countedQty === "" || edit.countedQty === undefined
            ? null : Number(edit.countedQty),
          recountQty: edit.recountQty === "" || edit.recountQty === undefined
            ? null : Number(edit.recountQty),
          divergenceReason: edit.divergenceReason || null,
        };
      });
      const data = await api(`/api/inventory/counts/${detail.id}/lines`, {
        method: "PATCH", body: JSON.stringify({ lines }),
      });
      setDetail(data);
      setMsg("Contagem salva.");
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function transition(action: string, reason?: string) {
    if (!detail) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const data = await api(
        `/api/inventory/counts/${detail.id}/transition`, {
          method: "POST",
          body: JSON.stringify({ action, reason: reason ?? null }),
        });
      setDetail(data);
      setMsg(action === "aprovar"
        ? "Inventário aprovado. Confira o antes/depois e poste."
        : `Sessão agora está: ${STATUS_LABEL[data.status]}.`);
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function post() {
    if (!detail) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const data = await api(`/api/inventory/counts/${detail.id}/post`, {
        method: "POST",
        body: JSON.stringify({ idempotencyKey: postKey }),
      });
      setDetail(data);
      setConfirmPost(false);
      setMsg(data.postedOperationId
        ? "Inventário postado: ajuste registrado no livro-razão."
        : "Inventário postado sem divergência: nenhum ajuste necessário.");
      await load();
    } catch (e: any) {
      setErr(e.message);
      setConfirmPost(false);
      await openDetail(detail.id);
    }
    setBusy(false);
  }

  const toggleItem = (id: string) => {
    const selected = new Set<string>(form.stockItemIds);
    if (selected.has(id)) selected.delete(id); else selected.add(id);
    setForm({ ...form, stockItemIds: [...selected] });
  };

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · NÚCLEO OPERACIONAL
        </p>
        <h1 className="text-3xl font-bold">Inventário</h1>
        <p className="text-sm opacity-70">
          Contagem com esperado congelado, divergência com motivo,
          aprovação e ajuste auditável. Sessão postada é imutável.
        </p>
      </header>
      <ModuleNav active="inventory" />
      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      {canWrite && (
        <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6"
          aria-label="Nova contagem">
          <h2 className="text-lg font-bold">Nova contagem</h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Escopo</label>
              <select className={inputCls} value={form.scopeKind}
                onChange={(e) => setForm({ ...form, scopeKind: e.target.value })}>
                <option value="local">Local inteiro (Principal)</option>
                <option value="categoria">Categoria</option>
                <option value="itens">Itens escolhidos</option>
              </select>
            </div>
            {form.scopeKind === "categoria" && (
              <div>
                <label className={labelCls}>Categoria</label>
                <select className={inputCls} value={form.categoryId}
                  onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                  <option value="">Escolha…</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.scope})
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className={labelCls}>
                Tolerância p/ recontagem (% do esperado)
              </label>
              <input type="number" min="0" step="any" className={inputCls}
                value={form.recountTolerancePct}
                onChange={(e) => setForm({
                  ...form, recountTolerancePct: e.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm font-medium">
              <input type="checkbox" checked={!!form.blindCount}
                onChange={(e) => setForm({
                  ...form, blindCount: e.target.checked })} />
              Contagem cega (quem conta não vê o esperado)
            </label>
          </div>
          {form.scopeKind === "itens" && (
            <div className="mt-3 grid max-h-56 gap-1 overflow-y-auto rounded-2xl bg-[#fff8ef] p-3">
              {items.map((item) => (
                <label key={item.id}
                  className="flex items-center gap-2 text-sm">
                  <input type="checkbox"
                    checked={form.stockItemIds.includes(item.id)}
                    onChange={() => toggleItem(item.id)} />
                  {item.name} · disponível {item.qtyAvailableFormatted}{" "}
                  {item.baseUnitCode}
                </label>
              ))}
            </div>
          )}
          <button disabled={busy} onClick={create}
            className="mt-4 rounded-full bg-[#3b2416] px-6 py-3 font-bold text-white disabled:opacity-40">
            Criar sessão e congelar esperado
          </button>
        </section>
      )}

      <section aria-label="Sessões de inventário">
        <h2 className="mb-3 text-lg font-bold">Sessões</h2>
        {counts.length === 0 && (
          <p className="text-sm opacity-70">
            Nenhuma contagem ainda. Crie a primeira acima.
          </p>
        )}
        <ul className="grid gap-3">
          {counts.map((count) => (
            <li key={count.id}
              className="rounded-3xl bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <strong>{SCOPE_LABEL[count.scopeKind]}</strong>
                  {count.categoryName ? ` · ${count.categoryName}` : ""}
                  {count.blindCount ? " · cega" : ""}
                  <p className="text-sm opacity-70">
                    {new Date(count.createdAt).toLocaleString("pt-BR")} ·{" "}
                    {count.countedCount}/{count.linesCount} contada(s)
                    {count.divergenceCount !== null
                      ? ` · ${count.divergenceCount} divergência(s)` : ""}
                    {count.needsReviewCount
                      ? ` · ${count.needsReviewCount} p/ revisão` : ""}
                  </p>
                </div>
                <span className="rounded-full bg-[#fff8ef] px-3 py-1 text-sm font-bold">
                  {STATUS_LABEL[count.status]}
                </span>
              </div>
              <button onClick={() => openDetail(count.id)}
                className="mt-3 rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 text-sm font-bold">
                Abrir
              </button>
            </li>
          ))}
        </ul>
      </section>

      {detail && (
        <section className="mt-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6"
          aria-label="Detalhe da contagem">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-bold">
              {SCOPE_LABEL[detail.scopeKind]} — {STATUS_LABEL[detail.status]}
              {detail.blindCount ? " · contagem cega" : ""}
            </h2>
            <span className="text-sm opacity-70">
              {detail.summary.counted}/{detail.summary.lines} contada(s)
              {detail.summary.divergences !== null
                ? ` · ${detail.summary.divergences} divergência(s)`
                  + ` (${detail.summary.divergenceValueFormatted})`
                : ""}
            </span>
          </div>
          {detail.blindForViewer && (
            <p className="mt-2 rounded-xl bg-amber-50 px-3 py-2 text-sm">
              Contagem cega: o esperado fica oculto para quem conta.
            </p>
          )}
          {detail.summary.needsReview > 0 && (
            <p className="mt-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-900">
              Houve movimento durante a contagem: linha(s) devolvida(s)
              para revisão. Confira o saldo atual, reconte e aprove de novo.
            </p>
          )}

          <ul className="mt-4 grid gap-3">
            {detail.lines.map((line: any) => {
              const edit = lineEdits[line.id] ?? {};
              const editable = canWrite
                && ["contando", "em_revisao"].includes(detail.status);
              return (
                <li key={line.id}
                  className="rounded-2xl border border-[#e5d5c3] p-3">
                  <div className="flex flex-wrap justify-between gap-2">
                    <strong>{line.itemName}</strong>
                    <span className="text-sm opacity-70">
                      {line.lotCode ? `lote ${line.lotCode}` : "sem lote"}
                      {line.lotExpiresAt
                        ? ` · vence ${line.lotExpiresAt}` : ""}
                    </span>
                  </div>
                  <p className="mt-1 text-sm">
                    Antes (esperado):{" "}
                    <strong>
                      {line.expectedQtyFormatted ?? "oculto (cega)"}
                    </strong>{" "}
                    {line.baseUnitCode}
                    {" → depois (contado): "}
                    <strong>{line.finalQtyFormatted ?? "—"}</strong>{" "}
                    {line.baseUnitCode}
                    {line.divergenceQty !== null
                      && line.divergenceQty !== 0 && (
                      <span className="font-bold text-red-800">
                        {" "}· divergência {line.divergenceQtyFormatted}{" "}
                        ({line.divergenceValueFormatted})
                      </span>
                    )}
                    {line.needsRecount && (
                      <span className="font-bold text-amber-800">
                        {" "}· recontagem recomendada
                      </span>
                    )}
                    {line.needsReview && (
                      <span className="font-bold text-red-800">
                        {" "}· em revisão: {line.reviewReason}
                      </span>
                    )}
                  </p>
                  {editable && (
                    <div className="mt-2 grid gap-2 sm:grid-cols-3">
                      <div>
                        <label className={labelCls}>
                          Contado ({line.baseUnitCode})
                        </label>
                        <input type="number" min="0" step="any"
                          inputMode="decimal" className={inputCls}
                          value={edit.countedQty ?? ""}
                          onChange={(e) => setLineEdits({
                            ...lineEdits,
                            [line.id]: { ...edit,
                              countedQty: e.target.value },
                          })} />
                      </div>
                      <div>
                        <label className={labelCls}>Recontagem</label>
                        <input type="number" min="0" step="any"
                          inputMode="decimal" className={inputCls}
                          value={edit.recountQty ?? ""}
                          onChange={(e) => setLineEdits({
                            ...lineEdits,
                            [line.id]: { ...edit,
                              recountQty: e.target.value },
                          })} />
                      </div>
                      <div>
                        <label className={labelCls}>
                          Motivo da divergência
                        </label>
                        <input className={inputCls}
                          placeholder="ex.: quebra, uso não lançado"
                          value={edit.divergenceReason ?? ""}
                          onChange={(e) => setLineEdits({
                            ...lineEdits,
                            [line.id]: { ...edit,
                              divergenceReason: e.target.value },
                          })} />
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          <div className="mt-4 flex flex-wrap gap-2">
            {canWrite && detail.status === "rascunho" && (
              <button disabled={busy}
                onClick={() => transition("iniciar")}
                className="rounded-full bg-[#3b2416] px-6 py-3 font-bold text-white disabled:opacity-40">
                Iniciar contagem
              </button>
            )}
            {canWrite && ["contando", "em_revisao"].includes(detail.status) && (
              <button disabled={busy} onClick={saveLines}
                className="rounded-full bg-[#3b2416] px-6 py-3 font-bold text-white disabled:opacity-40">
                Salvar contagem
              </button>
            )}
            {canWrite && detail.status === "contando" && (
              <button disabled={busy}
                onClick={() => transition("enviar_revisao")}
                className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-bold disabled:opacity-40">
                Enviar para revisão
              </button>
            )}
            {canWrite && detail.status === "em_revisao" && (
              <button disabled={busy}
                onClick={() => transition("voltar_contagem")}
                className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-bold disabled:opacity-40">
                Voltar a contar
              </button>
            )}
            {isAdmin && detail.status === "em_revisao"
              && !detail.approvedBy && (
              <button disabled={busy}
                onClick={() => transition("aprovar")}
                className="rounded-full bg-amber-700 px-6 py-3 font-bold text-white disabled:opacity-40">
                Aprovar divergências
              </button>
            )}
            {isAdmin && detail.status === "em_revisao"
              && detail.approvedBy && !confirmPost && (
              <button disabled={busy} onClick={() => setConfirmPost(true)}
                className="rounded-full bg-green-700 px-6 py-3 font-bold text-white disabled:opacity-40">
                Conferir e postar ajuste
              </button>
            )}
            {isAdmin && confirmPost && (
              <>
                <span className="w-full rounded-2xl bg-[#fff8ef] p-3 text-sm">
                  Antes/depois: {detail.summary.divergences} divergência(s),
                  impacto {detail.summary.divergenceValueFormatted} no
                  valor do estoque. Postar gera um ajuste auditável e a
                  sessão fica imutável.
                </span>
                <button disabled={busy} onClick={post}
                  className="rounded-full bg-green-700 px-6 py-3 font-bold text-white disabled:opacity-40">
                  Confirmar postagem
                </button>
                <button disabled={busy}
                  onClick={() => setConfirmPost(false)}
                  className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-bold">
                  Voltar
                </button>
              </>
            )}
            {canWrite && !["postada", "cancelada"].includes(detail.status) && (
              <button disabled={busy}
                onClick={() => {
                  const reason = window.prompt(
                    "Motivo do cancelamento da contagem:");
                  if (reason) transition("cancelar", reason);
                }}
                className="rounded-full border border-red-200 bg-white px-6 py-3 font-bold text-red-800 disabled:opacity-40">
                Cancelar sessão
              </button>
            )}
          </div>
          {detail.status === "postada" && (
            <p className="mt-3 text-sm opacity-70">
              Postada{detail.postedOperationId
                ? ` · operação de ajuste ${detail.postedOperationId}`
                : " sem divergência (nenhum ajuste)"}.
              Correção é nova contagem ou ajuste auditado.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
