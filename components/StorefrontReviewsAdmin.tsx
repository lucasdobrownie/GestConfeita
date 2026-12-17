"use client";
import { useCallback, useEffect, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

/**
 * Fila de moderação de avaliações da loja (Fase 9, etapa 4).
 * Member+ aprova/recusa/oculta (motivo obrigatório para
 * recusar/ocultar) e responde avaliação aprovada. Viewer só
 * contagens e média aprovada, sem texto/nome/motivo — o servidor
 * nem envia os itens para viewer.
 */
const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white "
  + "px-3 py-1.5 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-3xl bg-white p-4 shadow-sm sm:p-6";

const stars = (rating: number) =>
  "★".repeat(rating) + "☆".repeat(5 - rating);

export function StorefrontReviewsAdmin({ role }: { role: string }) {
  const [data, setData] = useState<any>(null);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [replies, setReplies] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try { setData(await api("/api/storefront/reviews")); }
    catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function act(fn: () => Promise<any>, ok: string) {
    setBusy(true); setErr(""); setMsg("");
    try { await fn(); setMsg(ok); await load(); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  if (!data)
    return (
      <section className={`${cardCls} mb-6`}>
        <h2 className="text-lg font-bold">Avaliações da loja</h2>
        {err
          ? <p role="alert" className="mt-2 text-sm text-red-900">
              {err}</p>
          : <p className="mt-2 text-sm opacity-70">Carregando…</p>}
      </section>
    );

  const isViewer = role === "viewer";
  return (
    <section className={`${cardCls} mb-6`}>
      <h2 className="text-lg font-bold">Avaliações da loja</h2>
      <p className="mt-1 text-sm opacity-75">
        {data.config.reviewsEnabled
          ? data.config.reviewModerationRequired
            ? "Avaliações ligadas com moderação obrigatória: "
              + "pendente não aparece na vitrine."
            : "Avaliações ligadas sem moderação prévia "
              + "(configuração de owner/admin)."
          : "Avaliações desligadas nas configurações da loja."}
        {" "}Pendentes: {data.summary.pendente} · aprovadas:{" "}
        {data.summary.aprovada}
        {data.approvedAverage !== null
          ? ` · média aprovada ${data.approvedAverage
              .toLocaleString("pt-BR",
                { minimumFractionDigits: 1 })} de 5`
          : " · sem avaliação aprovada (nenhuma nota na vitrine)"}
        {" "}· recusadas: {data.summary.recusada} · ocultas:{" "}
        {data.summary.oculta}
      </p>
      {msg && <p role="status"
        className="mt-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900">
        {msg}</p>}
      {err && <p role="alert"
        className="mt-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900">
        {err}</p>}
      {isViewer ? (
        <p className="mt-3 text-sm opacity-75">
          Seu papel vê só o resumo. A moderação é da equipe
          (member ou acima).
        </p>
      ) : data.items.length === 0 ? (
        <p className="mt-3 text-sm opacity-75">
          Nenhuma avaliação recebida ainda. Cliente avalia pelo
          link de acompanhamento depois da entrega.
        </p>
      ) : (
        <ul className="mt-4 space-y-4">
          {data.items.map((r: any) => (
            <li key={r.id}
              className="rounded-2xl border border-[#e5d5c3] p-4">
              <p className="flex flex-wrap items-baseline gap-2">
                <span aria-label={`Nota ${r.rating} de 5`}
                  className="font-bold">{stars(r.rating)}</span>
                <span className="font-semibold">{r.displayName}</span>
                <span className="text-xs opacity-70">
                  {r.orderLabel}
                  {r.productTitle ? ` · ${r.productTitle}` : ""}
                  {" · "}{r.statusLabel}
                </span>
              </p>
              {r.text && (
                <p className="mt-2 whitespace-pre-line text-sm">
                  {r.text}</p>)}
              {r.moderationReason && (
                <p className="mt-2 text-xs opacity-70">
                  Motivo interno: {r.moderationReason}</p>)}
              {r.storeReply && (
                <p className="mt-2 rounded-xl bg-neutral-100 p-3 text-sm">
                  <span className="font-semibold">
                    Resposta da loja: </span>{r.storeReply}</p>)}
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className={labelCls}>
                  Motivo (obrigatório para recusar/ocultar)
                  <input className={inputCls}
                    value={reasons[r.id] ?? ""}
                    onChange={(e) => setReasons((f) => ({
                      ...f, [r.id]: e.target.value }))} />
                </label>
                <div className="flex flex-wrap items-end gap-2">
                  {r.status !== "aprovada" && (
                    <button type="button" disabled={busy}
                      className={btnCls}
                      onClick={() => act(() => api(
                        `/api/storefront/reviews/${r.id}/moderate`,
                        { method: "POST", body: JSON.stringify({
                          action: "aprovar" }) }),
                        "Avaliação aprovada e visível na loja.")}>
                      Aprovar
                    </button>)}
                  {r.status !== "recusada" && (
                    <button type="button" disabled={busy}
                      className={btnGhost}
                      onClick={() => act(() => api(
                        `/api/storefront/reviews/${r.id}/moderate`,
                        { method: "POST", body: JSON.stringify({
                          action: "recusar",
                          reason: reasons[r.id] || null }) }),
                        "Avaliação recusada.")}>
                      Recusar
                    </button>)}
                  {r.status === "aprovada" && (
                    <button type="button" disabled={busy}
                      className={btnGhost}
                      onClick={() => act(() => api(
                        `/api/storefront/reviews/${r.id}/moderate`,
                        { method: "POST", body: JSON.stringify({
                          action: "ocultar",
                          reason: reasons[r.id] || null }) }),
                        "Avaliação oculta da loja.")}>
                      Ocultar
                    </button>)}
                </div>
              </div>
              {r.status === "aprovada" && (
                <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
                  <label className={labelCls}>
                    Resposta da loja
                    <input className={inputCls}
                      value={replies[r.id] ?? r.storeReply ?? ""}
                      onChange={(e) => setReplies((f) => ({
                        ...f, [r.id]: e.target.value }))} />
                  </label>
                  <button type="button" disabled={busy}
                    className={`${btnGhost} self-end`}
                    onClick={() => act(() => api(
                      `/api/storefront/reviews/${r.id}/reply`,
                      { method: "POST", body: JSON.stringify({
                        reply: replies[r.id] ?? "" }) }),
                      "Resposta da loja salva.")}>
                    Salvar resposta
                  </button>
                </div>)}
            </li>))}
        </ul>)}
    </section>
  );
}
