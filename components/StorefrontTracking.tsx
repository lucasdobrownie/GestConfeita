"use client";
import { useRef, useState } from "react";
import {
  uploadStorefrontProofViaQuarantine,
} from "@/components/upload-client";

/**
 * Pagamento/acompanhamento do cliente (Fase 9, etapa 3):
 * Pix do próprio pedido (chave/recebedor/valor exato do
 * sinal/número/prazo), copiar chave, "já paguei", comprovante
 * privado, cancelamento antes da confirmação e caminho para
 * refazer quando expirado/cancelado. Declarar/anexar não
 * confirma: a loja confere e confirma.
 */
const brl = (v: number) => v.toLocaleString("pt-BR",
  { style: "currency", currency: "BRL" });
const newKey = () =>
  `loja-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

export function StorefrontTracking({ slug, token, initial }: {
  slug: string; token: string; initial: any;
}) {
  const [data, setData] = useState<any>(initial);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [rating, setRating] = useState(0);
  const [reviewText, setReviewText] = useState("");
  const [reviewProductId, setReviewProductId] = useState("");
  const [website, setWebsite] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const base = `/api/loja/${slug}/acompanhamento/${token}`;

  const refresh = async () => {
    const r = await fetch(base, { cache: "no-store" });
    if (r.ok) setData(await r.json());
  };
  const act = async (fn: () => Promise<Response>, ok: string) => {
    setBusy(true); setNotice("");
    try {
      const r = await fn();
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.message || "Erro.");
      setNotice(ok);
      await refresh();
    } catch (e: any) {
      setNotice(e.message);
      await refresh().catch(() => {});
    } finally { setBusy(false); }
  };
  const when = (iso: string | null) => iso
    ? new Date(iso).toLocaleString("pt-BR",
        { timeZone: data.timezone, day: "2-digit",
          month: "2-digit", hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <main className="mx-auto min-h-screen w-full max-w-xl px-4 py-10">
      <section className="rounded-3xl bg-white p-6 shadow-sm">
        <p className="text-sm opacity-70">{data.storeName}</p>
        <h1 className="mt-1 text-2xl font-bold">
          Pedido {data.orderLabel}
        </h1>
        <p className="mt-1 text-sm opacity-80">
          {data.customerFirstName}
        </p>
        <p className="mt-4 rounded-2xl bg-neutral-100 p-4 font-semibold">
          {data.statusLabel}
          <span className="block text-sm font-normal opacity-80">
            {data.paymentStateLabel}
          </span>
        </p>
        {data.proofRejectionReason && (
          <p role="alert"
            className="mt-3 rounded-2xl bg-amber-50 p-3 text-sm text-amber-900">
            A loja não conseguiu confirmar o comprovante:{" "}
            {data.proofRejectionReason} Você tem o prazo restante
            para pagar de novo e enviar outro comprovante.
          </p>)}
        {data.cancellationReason
            && data.status === "cancelado" && (
          <p className="mt-3 rounded-2xl bg-neutral-100 p-3 text-sm">
            {data.cancellationReason}
          </p>)}
        {data.redoPath && (
          <a href={data.redoPath}
            className="mt-3 block rounded-full bg-neutral-900 px-4 py-3 text-center font-bold text-white">
            Refazer pedido na loja
          </a>)}

        {data.pix && (
          <section aria-label="Pagamento do sinal via Pix"
            className="mt-4 rounded-2xl border-2 border-dashed border-neutral-300 p-4">
            <h2 className="font-bold">
              Pague o sinal de {brl(data.pix.amount)} via Pix
            </h2>
            <dl className="mt-2 space-y-1 text-sm">
              <div className="flex justify-between gap-3">
                <dt>Recebedor</dt>
                <dd className="text-right font-semibold">
                  {data.pix.receiverName}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt>Pedido</dt><dd>{data.orderLabel}</dd>
              </div>
              {data.depositDeadlineAt && (
                <div className="flex justify-between gap-3">
                  <dt>Pague até</dt>
                  <dd>{when(data.depositDeadlineAt)}</dd>
                </div>)}
            </dl>
            <label className="mt-3 block text-sm font-semibold">
              Chave Pix
              <input readOnly value={data.pix.key}
                onFocus={(e) => e.target.select()}
                className="mt-1 w-full rounded-xl border px-3 py-2.5 font-normal" />
            </label>
            <button type="button" disabled={busy}
              className="mt-2 w-full rounded-full bg-neutral-900 py-3 font-bold text-white disabled:opacity-50"
              onClick={() => {
                void navigator.clipboard?.writeText(data.pix.key);
                setNotice("Chave Pix copiada.");
              }}>
              Copiar chave Pix
            </button>
            <p className="mt-2 text-xs opacity-70">
              Depois de pagar, toque em “Já paguei” e envie o
              comprovante. A loja confere e confirma o pedido —
              declarar não confirma automaticamente.
            </p>
          </section>)}

        {data.payOnFulfillmentNote && (
          <p className="mt-4 rounded-2xl bg-neutral-100 p-3 text-sm">
            {data.payOnFulfillmentNote}
            {data.deposit > 0 && data.paid < data.deposit
              ? " O sinal acima confirma o pedido; o saldo é "
                + "pago na retirada/entrega."
              : ""}
          </p>)}

        {data.canDeclareOrUploadProof && (
          <div className="mt-4 space-y-2">
            <button type="button" disabled={busy}
              className="w-full rounded-full border-2 border-neutral-900 py-3 font-bold disabled:opacity-50"
              onClick={() => act(() => fetch(`${base}/declarar`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(
                  { idempotencyKey: newKey() }),
              }), "Pagamento declarado. A loja vai conferir.")}>
              Já paguei
            </button>
            <input ref={fileRef} type="file" className="hidden"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              aria-label="Arquivo do comprovante"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void act(async () => {
                  await uploadStorefrontProofViaQuarantine(
                    base, file);
                  return new Response("{}", { status: 200 });
                }, "Comprovante enviado. A loja vai conferir "
                  + "e confirmar.");
                e.target.value = "";
              }} />
            <button type="button" disabled={busy}
              className="w-full rounded-full border py-3 font-semibold disabled:opacity-50"
              onClick={() => fileRef.current?.click()}>
              Enviar comprovante (foto ou PDF)
            </button>
            {data.proofSubmittedAt && (
              <p className="text-center text-xs opacity-70">
                Comprovante enviado em{" "}
                {when(data.proofSubmittedAt)} — aguardando a loja
                conferir. O prazo fica pausado até a decisão.
              </p>)}
          </div>)}

        <ul className="mt-4 space-y-2 text-sm">
          {data.items.map((item: any, i: number) => (
            <li key={i}>
              {item.quantity}× {item.name}
              {item.addons.map((a: string) => (
                <span key={a} className="block pl-4 opacity-70">
                  + {a}
                </span>))}
            </li>))}
        </ul>
        <dl className="mt-4 space-y-1 border-t pt-4 text-sm">
          <div className="flex justify-between">
            <dt>{data.fulfillment === "entrega"
              ? "Entrega" : "Retirada"}</dt>
            <dd>{when(data.windowStartAt)}
              {data.windowEndAt
                ? `–${new Date(data.windowEndAt)
                    .toLocaleTimeString("pt-BR",
                      { timeZone: data.timezone,
                        hour: "2-digit", minute: "2-digit" })}`
                : ""}</dd>
          </div>
          {data.deliveryAddressMasked && (
            <div className="flex justify-between gap-3">
              <dt>Endereço</dt>
              <dd className="text-right">
                {data.deliveryAddressMasked}</dd>
            </div>)}
          {data.pickupAddress && (
            <div className="flex justify-between gap-3">
              <dt>Retirar em</dt>
              <dd className="text-right">{data.pickupAddress}</dd>
            </div>)}
          <div className="flex justify-between">
            <dt>Pagamento</dt><dd>{data.paymentMethodLabel}</dd>
          </div>
          <div className="flex justify-between font-bold">
            <dt>Total</dt><dd>{brl(data.total)}</dd>
          </div>
          {data.deposit > 0 && (
            <div className="flex justify-between">
              <dt>Sinal</dt><dd>{brl(data.deposit)}</dd>
            </div>)}
          {data.depositDeadlineAt && data.paid < data.deposit
              && data.status === "aguardando_sinal" && (
            <div className="flex justify-between">
              <dt>Prazo do sinal</dt>
              <dd>{when(data.depositDeadlineAt)}</dd>
            </div>)}
          <div className="flex justify-between">
            <dt>Pago</dt><dd>{brl(data.paid)}</dd>
          </div>
          <div className="flex justify-between">
            <dt>Saldo</dt><dd>{brl(data.balance)}</dd>
          </div>
        </dl>

        {data.review && (
          <section aria-label="Sua avaliação"
            className="mt-5 border-t pt-4">
            <h2 className="font-bold">Sua avaliação</h2>
            <p className="mt-1 text-sm">
              <span aria-label={`Nota ${data.review.rating} de 5`}
                className="font-bold">
                {"★".repeat(data.review.rating)}
                {"☆".repeat(5 - data.review.rating)}
              </span>{" "}
              {data.review.displayName}
              {data.review.productTitle
                ? ` · ${data.review.productTitle}` : ""}
            </p>
            {data.review.text && (
              <p className="mt-1 whitespace-pre-line text-sm">
                {data.review.text}</p>)}
            <p className="mt-1 text-xs opacity-70">
              {data.review.statusLabel}
              {data.review.status === "pendente"
                ? " — aparece na loja depois que a equipe aprovar."
                : ""}
            </p>
            {data.review.storeReply && (
              <p className="mt-2 rounded-2xl bg-neutral-100 p-3 text-sm">
                <span className="font-semibold">
                  Resposta da loja: </span>
                {data.review.storeReply}</p>)}
          </section>)}

        {data.canReview && (
          <section aria-label="Avaliar este pedido"
            className="mt-5 border-t pt-4">
            <h2 className="font-bold">Avalie seu pedido</h2>
            <p className="mt-1 text-sm opacity-80">
              Sua nota aparece na loja com seu primeiro nome e a
              inicial do sobrenome, depois da moderação da loja.
            </p>
            <fieldset className="mt-3">
              <legend className="text-sm font-semibold">
                Nota de 1 a 5
              </legend>
              <div className="mt-1 flex gap-1">
                {[1, 2, 3, 4, 5].map((n) => (
                  <label key={n}
                    className="cursor-pointer rounded-full border px-3 py-2 text-lg font-bold">
                    <input type="radio" name="nota" value={n}
                      className="sr-only"
                      checked={rating === n}
                      onChange={() => setRating(n)} />
                    <span aria-hidden="true">
                      {n <= rating ? "★" : "☆"}</span>
                    <span className="sr-only">
                      {n} {n === 1 ? "estrela" : "estrelas"}
                    </span>
                  </label>))}
              </div>
            </fieldset>
            {data.items.some((i: any) => i.productId) && (
              <label className="mt-3 block text-sm font-semibold">
                Produto avaliado (opcional)
                <select value={reviewProductId}
                  onChange={(e) =>
                    setReviewProductId(e.target.value)}
                  className="mt-1 w-full rounded-xl border px-3 py-2.5 font-normal">
                  <option value="">A loja / o pedido todo</option>
                  {[...new Map(data.items
                    .filter((i: any) => i.productId)
                    .map((i: any) => [i.productId, i]))
                    .values()].map((i: any) => (
                    <option key={i.productId} value={i.productId}>
                      {i.name}
                    </option>))}
                </select>
              </label>)}
            <label className="mt-3 block text-sm font-semibold">
              Conte como foi (opcional)
              <textarea value={reviewText} maxLength={2000}
                rows={3}
                onChange={(e) => setReviewText(e.target.value)}
                className="mt-1 w-full rounded-xl border px-3 py-2.5 font-normal"
                placeholder="O que você achou do pedido?" />
            </label>
            {/* Campo-armadilha anti-robô: invisível para pessoas. */}
            <div aria-hidden="true"
              className="absolute -left-[9999px] h-0 overflow-hidden">
              <label>
                Não preencha este campo
                <input type="text" tabIndex={-1}
                  autoComplete="off" value={website}
                  onChange={(e) => setWebsite(e.target.value)} />
              </label>
            </div>
            <button type="button" disabled={busy || rating === 0}
              className="mt-3 w-full rounded-full bg-neutral-900 py-3 font-bold text-white disabled:opacity-50"
              onClick={() => act(() => fetch(`${base}/avaliacao`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  idempotencyKey: newKey(), rating,
                  text: reviewText || null,
                  productId: reviewProductId || null,
                  website: website || null,
                }),
              }), "Avaliação enviada. Obrigado!")}>
              Enviar avaliação
            </button>
          </section>)}

        {notice && <p role="status"
          className="mt-3 rounded-2xl bg-neutral-100 p-3 text-sm">
          {notice}</p>}

        {data.canCancel && (
          <div className="mt-5 border-t pt-4">
            {!confirmCancel ? (
              <button type="button" disabled={busy}
                className="w-full rounded-full border border-red-300 py-2.5 text-sm font-semibold text-red-700 disabled:opacity-50"
                onClick={() => setConfirmCancel(true)}>
                Cancelar este pedido
              </button>
            ) : (
              <div className="space-y-2">
                <p className="text-sm">
                  Cancelar antes da confirmação libera o pedido.
                  Confirma?
                </p>
                <button type="button" disabled={busy}
                  className="w-full rounded-full bg-red-700 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={() => act(
                    () => fetch(`${base}/cancelar`, {
                      method: "POST",
                      headers:
                        { "content-type": "application/json" },
                      body: JSON.stringify(
                        { idempotencyKey: newKey() }),
                    }), "Pedido cancelado.")}>
                  Sim, cancelar pedido
                </button>
                <button type="button" disabled={busy}
                  className="w-full rounded-full border py-2.5 text-sm font-semibold"
                  onClick={() => setConfirmCancel(false)}>
                  Voltar
                </button>
              </div>)}
          </div>)}
        <p className="mt-4 text-xs opacity-70">
          Guarde este link: ele é a sua chave para acompanhar o
          pedido. Não compartilhe com outras pessoas.
        </p>
      </section>
    </main>
  );
}
