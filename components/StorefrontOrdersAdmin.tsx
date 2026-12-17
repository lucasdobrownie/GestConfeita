"use client";
import { useCallback, useEffect, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

/**
 * Fila interna de pedidos da loja (Fase 9, etapa 3): verificação
 * do Pix manual, recusa de comprovante, prorrogação, expiração,
 * cancelamento e rotação de token. Member verifica/prorroga
 * (Pix mascarado); viewer só contagens, sem valores; cancelar
 * confirmado e token são owner/admin. Gateway online aparece
 * como não configurado — nenhum pagamento online é simulado.
 */
const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white "
  + "px-3 py-1.5 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-3xl bg-white p-4 shadow-sm sm:p-6";
const brl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const newKey = () =>
  `loja-equipe-${Date.now()}-`
  + Math.random().toString(36).slice(2, 12);
const when = (iso: string | null) => iso
  ? new Date(iso).toLocaleString("pt-BR",
      { day: "2-digit", month: "2-digit",
        hour: "2-digit", minute: "2-digit" })
  : "—";
const PENDING = ["aguardando_pagamento", "em_verificacao",
  "comprovante_enviado"];

export function StorefrontOrdersAdmin({ role }: { role: string }) {
  const [data, setData] = useState<any>(null);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [forms, setForms] = useState<Record<string, any>>({});
  const admin = role === "owner" || role === "admin";

  const load = useCallback(async () => {
    try { setData(await api("/api/storefront/orders")); }
    catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true); setErr(""); setMsg("");
    try {
      const result = await fn();
      setMsg(typeof result === "string" ? result : ok);
      await load();
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };
  const form = (id: string) => forms[id] ?? {};
  const setForm = (id: string, patch: any) =>
    setForms((f) => ({ ...f, [id]: { ...f[id], ...patch } }));
  const post = (id: string, action: string, body: any) =>
    api(`/api/storefront/orders/${id}/${action}`, {
      method: "POST", body: JSON.stringify(body) });

  if (!data)
    return (
      <section className={cardCls}>
        <h2 className="text-lg font-bold">Pedidos da loja</h2>
        <p className="mt-2 text-sm opacity-70">Carregando…</p>
        {err && <p role="alert" className="mt-2 text-sm text-red-700">
          {err}</p>}
      </section>);

  return (
    <section className={cardCls}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">
          Pedidos da loja · verificação do Pix
        </h2>
        {role !== "viewer" && (
          <button type="button" className={btnGhost} disabled={busy}
            onClick={() => act(async () => {
              const r = await api("/api/storefront/orders/expire",
                { method: "POST", body: "{}" });
              return r.count
                ? `${r.count} pedido(s) expirado(s) e liberado(s).`
                : "Nenhum sinal vencido para expirar.";
            }, "")}>
            Expirar sinais vencidos
          </button>)}
      </div>
      <p className="mt-1 text-sm opacity-75">
        Comprovante/declaração não confirma: confira o Pix e
        registre o sinal para confirmar (estoque, produção e
        financeiro uma única vez).{" "}
        {data.gateway && !data.gateway.configured
          ? "Pagamento online: não configurado nesta fase."
          : ""}
      </p>
      {msg && <p role="status"
        className="mt-2 rounded-2xl bg-emerald-50 p-3 text-sm text-emerald-900">
        {msg}</p>}
      {err && <p role="alert"
        className="mt-2 rounded-2xl bg-red-50 p-3 text-sm text-red-800">
        {err}</p>}
      {role === "viewer" ? (
        <p className="mt-3 text-sm">
          Resumo (sem valores nem chave Pix):{" "}
          {Object.entries(data.summary ?? {})
            .map(([k, v]) => `${k}: ${v}`).join(" · ")
            || "nenhum pedido da loja ainda."}
        </p>
      ) : data.items.length === 0 ? (
        <p className="mt-3 text-sm opacity-75">
          Nenhum pedido da loja ainda.
        </p>
      ) : (
        <ul className="mt-4 space-y-4">
          {data.items.map((o: any) => {
            const f = form(o.id);
            const pending = PENDING.includes(o.paymentState)
              && o.status === "aguardando_sinal";
            return (
              <li key={o.id}
                className="rounded-2xl border border-[#e5d5c3] p-4">
                <div className="flex flex-wrap justify-between gap-2">
                  <p className="font-bold">
                    {o.orderLabel} · {o.customerName ?? "Cliente"}
                  </p>
                  <p className="text-sm font-semibold">
                    {o.paymentStateLabel}
                  </p>
                </div>
                <p className="mt-1 text-sm opacity-80">
                  {o.paymentMethodLabel} · total {brl(o.total)} ·
                  sinal {brl(o.deposit)} · prazo{" "}
                  {when(o.depositDeadlineAt)} ·{" "}
                  {o.fulfillment === "entrega"
                    ? "entrega" : "retirada"}{" "}
                  {when(o.windowStartAt)}
                </p>
                <p className="text-sm opacity-80">
                  Pix da loja:{" "}
                  {o.pix.configured
                    ? `${o.pix.receiverName} · chave `
                      + (o.pix.key ?? o.pix.maskedKey)
                    : "não configurado"}
                  {o.declaredPaidAt
                    ? ` · declarou em ${when(o.declaredPaidAt)}`
                    : ""}
                  {o.proofSubmittedAt
                    ? ` · comprovante em ${when(o.proofSubmittedAt)}`
                    : ""}
                  {o.verificationExternalReference
                    ? ` · referência ${o.verificationExternalReference}`
                    : ""}
                </p>
                {o.proofAttachmentId && (
                  <a className="text-sm font-semibold underline"
                    href={`/api/sales/attachments/${o.proofAttachmentId}`}
                    target="_blank" rel="noreferrer">
                    Abrir comprovante (privado)
                  </a>)}
                {o.cancellationReason && (
                  <p className="mt-1 text-sm opacity-80">
                    {o.cancellationReason}
                  </p>)}
                {pending && (
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <label className={labelCls}>
                      Referência externa (opcional)
                      <input className={inputCls}
                        value={f.externalReference ?? ""}
                        onChange={(e) => setForm(o.id,
                          { externalReference: e.target.value })} />
                    </label>
                    <label className={labelCls}>
                      Motivo (recusa/prorrogação/cancelamento)
                      <input className={inputCls}
                        value={f.reason ?? ""}
                        onChange={(e) => setForm(o.id,
                          { reason: e.target.value })} />
                    </label>
                    <label className={labelCls}>
                      Prorrogar (minutos)
                      <input className={inputCls} type="number"
                        min={5} max={10080}
                        value={f.minutes ?? 60}
                        onChange={(e) => setForm(o.id,
                          { minutes: Number(e.target.value) })} />
                    </label>
                  </div>)}
                <div className="mt-3 flex flex-wrap gap-2">
                  {pending && (
                    <>
                      <button type="button" className={btnCls}
                        disabled={busy}
                        onClick={() => act(() => post(o.id,
                          "verify", {
                            idempotencyKey: newKey(),
                            externalReference:
                              f.externalReference?.trim() || null,
                          }), "Sinal verificado e pedido confirmado.")}>
                        Verificar Pix e confirmar
                      </button>
                      <button type="button" className={btnGhost}
                        disabled={busy}
                        onClick={() => act(() => post(o.id,
                          "reject-proof", {
                            idempotencyKey: newKey(),
                            reason: f.reason?.trim()
                              || "Comprovante não conferido.",
                            cancelOrder: false,
                          }), "Comprovante recusado; prazo restante devolvido.")}>
                        Recusar comprovante
                      </button>
                      <button type="button" className={btnGhost}
                        disabled={busy}
                        onClick={() => act(() => post(o.id,
                          "extend", {
                            idempotencyKey: newKey(),
                            minutes: f.minutes ?? 60,
                            reason: f.reason?.trim()
                              || "Prorrogação combinada com o cliente.",
                          }), "Prazo prorrogado.")}>
                        Prorrogar prazo
                      </button>
                    </>)}
                  {o.status !== "cancelado"
                      && o.status !== "entregue"
                      && (pending || admin) && (
                    <button type="button" className={btnGhost}
                      disabled={busy}
                      onClick={() => act(() => post(o.id, "cancel", {
                        idempotencyKey: newKey(),
                        reason: f.reason?.trim()
                          || "Cancelado pela equipe.",
                        settlement: f.settlementKind
                          ? { kind: f.settlementKind,
                              amount: Number(f.settlementAmount),
                              reason: f.reason?.trim()
                                || "Acerto do cancelamento." }
                          : null,
                      }), "Pedido cancelado.")}>
                      Cancelar pedido
                    </button>)}
                  {admin && (
                    <>
                      <button type="button" className={btnGhost}
                        disabled={busy}
                        onClick={() => act(async () => {
                          const r = await post(o.id,
                            "rotate-token", {});
                          return `Novo link de acompanhamento: `
                            + `${window.location.origin}`
                            + `${r.trackingPath} (o antigo morreu)`;
                        }, "")}>
                        Rotacionar link
                      </button>
                      <button type="button" className={btnGhost}
                        disabled={busy}
                        onClick={() => act(() => post(o.id,
                          "revoke-token", {}),
                          "Link de acompanhamento revogado.")}>
                        Revogar link
                      </button>
                    </>)}
                </div>
                {admin && !pending
                    && ["confirmado", "em_producao", "pronto"]
                      .includes(o.status) && (
                  <div className="mt-3 grid gap-2 sm:grid-cols-3">
                    <label className={labelCls}>
                      Motivo do cancelamento
                      <input className={inputCls}
                        value={f.reason ?? ""}
                        onChange={(e) => setForm(o.id,
                          { reason: e.target.value })} />
                    </label>
                    <label className={labelCls}>
                      Acerto
                      <select className={inputCls}
                        value={f.settlementKind ?? ""}
                        onChange={(e) => setForm(o.id,
                          { settlementKind: e.target.value })}>
                        <option value="">Sem acerto agora</option>
                        <option value="reembolso">Reembolso</option>
                        <option value="retencao">Retenção</option>
                        <option value="credito">Crédito</option>
                      </select>
                    </label>
                    <label className={labelCls}>
                      Valor do acerto (R$)
                      <input className={inputCls} type="number"
                        step="0.01" min="0"
                        value={f.settlementAmount ?? ""}
                        onChange={(e) => setForm(o.id,
                          { settlementAmount: e.target.value })} />
                    </label>
                  </div>)}
                {o.history?.length > 0 && (
                  <details className="mt-3 text-sm">
                    <summary className="cursor-pointer font-semibold">
                      Histórico do pagamento
                    </summary>
                    <ul className="mt-1 space-y-1 opacity-80">
                      {o.history.map((h: any, i: number) => (
                        <li key={i}>
                          {when(h.createdAt)} · {h.eventType} ·{" "}
                          {h.actorKind}
                          {h.reason ? ` · ${h.reason}` : ""}
                          {h.deadlineAfterAt
                            ? ` · novo prazo ${when(h.deadlineAfterAt)}`
                            : ""}
                        </li>))}
                    </ul>
                  </details>)}
              </li>);
          })}
        </ul>)}
    </section>
  );
}
