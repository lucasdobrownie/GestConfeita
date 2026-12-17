"use client";
import { useRef, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";
import { brl } from "@/components/SalesOrderEditor";

/**
 * Painéis do detalhe da encomenda (Fase 5, etapa 3; Fase 7 etapa
 * 2): pagamentos imutáveis de sinal/saldo com comprovante e taxa
 * real do cartão quando informada, vínculo financeiro espelhado,
 * anexos privados e mensagens de WhatsApp preparadas com link
 * manual. Nada aqui envia mensagem nem cobra automaticamente.
 */
const KIND_LABEL: Record<string, string> = {
  sinal: "Sinal", saldo: "Saldo", parcial: "Parcial",
  reembolso: "Reembolso", estorno: "Estorno",
  retencao: "Retenção combinada", credito: "Crédito do cliente",
};
const METHOD_LABEL: Record<string, string> = {
  pix: "Pix", dinheiro: "Dinheiro", cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito", transferencia: "Transferência",
  outro: "Outro",
};
const PURPOSE_LABEL: Record<string, string> = {
  referencia: "Referência", comprovante: "Comprovante", outro: "Outro",
};
const TEMPLATE_LABEL: Record<string, string> = {
  orcamento: "Orçamento enviado", sinal_pendente: "Lembrete de sinal",
  confirmacao: "Encomenda confirmada", pronto: "Pedido pronto",
  entrega: "Entrega/retirada", saldo_pendente: "Lembrete de saldo",
  aniversario: "Aniversário (consentimento)",
};
const MESSAGE_STATE_LABEL: Record<string, string> = {
  preparada: "Preparada", aberta_no_whatsapp: "Link aberto",
  marcada_enviada: "Marcada como enviada",
};
const fmtDate = (iso: string | null | undefined) => iso
  ? new Date(iso).toLocaleString("pt-BR",
    { dateStyle: "short", timeStyle: "short" })
  : "—";
const newKey = () => globalThis.crypto?.randomUUID?.()
  ?? `chave-${Date.now()}-${Math.random().toString(36).slice(2)}`;

interface PanelProps {
  detail: any;
  role: string;
  onChanged: (detail: any) => void;
  onError: (message: string) => void;
  onMessage: (message: string) => void;
}

export function PaymentsPanel(
  { detail, role, onChanged, onError, onMessage }: PanelProps,
) {
  const canWrite = ["owner", "admin", "member"].includes(role);
  const isAdmin = ["owner", "admin"].includes(role);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<any>({});
  const keyRef = useRef<string>(newKey());
  const fileRef = useRef<HTMLInputElement>(null);

  if (detail.documentKind !== "encomenda") return null;
  const cancelled = detail.status === "cancelado";
  const kindOptions = cancelled
    ? ["reembolso", "retencao", "credito"]
    : detail.status === "aguardando_sinal"
      ? ["sinal", "parcial", "saldo"]
      : ["parcial", "saldo", "sinal"];
  const kind = form.kind ?? kindOptions[0];
  const needsReason = ["reembolso", "estorno", "retencao", "credito"]
    .includes(kind);
  const adminOnly = needsReason || form.isCustomerCredit;
  const method = form.method ?? "pix";
  const showFee = ["cartao_credito", "cartao_debito"].includes(method)
    && ["sinal", "saldo", "parcial"].includes(kind);
  const finance = detail.finance;

  function update(patch: any) {
    // Mudou o conteúdo, muda a chave; retry idêntico reusa a mesma.
    if (["kind", "amount", "method", "feeAmount"]
      .some((k) => k in patch)) {
      keyRef.current = newKey();
    }
    setForm({ ...form, ...patch });
  }

  function startEstorno(payment: any) {
    const reversed = (detail.payments ?? [])
      .filter((p: any) => p.kind === "estorno"
        && p.reversalOfId === payment.id)
      .reduce((sum: number, p: any) => sum + p.amount, 0);
    keyRef.current = newKey();
    setForm({
      kind: "estorno", reversalOfId: payment.id,
      amount: String(Math.max(payment.amount - reversed, 0)),
      method: payment.method,
    });
    setOpen(true);
  }

  async function submit() {
    setBusy(true); onError("");
    try {
      const payload: any = {
        kind, amount: Number(String(form.amount ?? "").replace(",", ".")),
        method: ["retencao", "credito"].includes(kind)
          ? "outro" : (form.method ?? "pix"),
        feeAmount: showFee && form.feeAmount !== ""
          && form.feeAmount !== undefined
          ? Number(String(form.feeAmount).replace(",", "."))
          : null,
        paidAt: form.paidAt
          ? new Date(form.paidAt).toISOString() : null,
        externalReference: form.externalReference?.trim() || null,
        notes: form.notes?.trim() || null,
        reversalOfId: form.reversalOfId ?? null,
        reversalReason: form.reversalReason?.trim() || null,
        isCustomerCredit: !!form.isCustomerCredit,
        creditReason: form.creditReason?.trim() || null,
        idempotencyKey: keyRef.current,
      };
      const file = fileRef.current?.files?.[0];
      let result: any;
      if (file) {
        const fd = new FormData();
        fd.append("data", JSON.stringify(payload));
        fd.append("file", file);
        const r = await fetch(`/api/sales/orders/${detail.id}/payments`,
          { method: "POST", body: fd });
        result = await r.json().catch(() => ({}));
        if (!r.ok) {
          throw new Error(result.message || "Erro ao registrar.");
        }
      } else {
        result = await api(`/api/sales/orders/${detail.id}/payments`, {
          method: "POST", body: JSON.stringify(payload),
        });
      }
      keyRef.current = newKey();
      setForm({}); setOpen(false);
      if (fileRef.current) fileRef.current.value = "";
      onChanged(result.order);
      onMessage(result.replayed
        ? "Pagamento já estava registrado (retry sem duplicar)."
        : "Pagamento registrado.");
    } catch (e: any) { onError(e.message); }
    setBusy(false);
  }

  return (
    <section className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold">Pagamentos</h3>
        {canWrite && (!cancelled || isAdmin) && (
          <button type="button" onClick={() => {
            keyRef.current = newKey(); setForm({}); setOpen(!open);
          }}
            className="rounded-full bg-[#c47b3a] px-4 py-2 text-sm font-semibold text-white">
            {cancelled ? "Registrar reembolso/acerto"
              : "Registrar pagamento"}
          </button>
        )}
      </div>
      <p className="mt-1 text-sm opacity-75">
        Pago líquido {brl(detail.paidAmount)} · Saldo{" "}
        {brl(detail.balanceAmount)}
        {detail.depositPendingAmount > 0
          ? ` · Falta do sinal ${brl(detail.depositPendingAmount)}` : ""}
        {detail.refundPendingAmount > 0
          ? ` · Reembolso pendente ${brl(detail.refundPendingAmount)}`
          : ""}
        {detail.creditAmount > 0
          ? ` · Crédito do cliente ${brl(detail.creditAmount)}` : ""}
      </p>
      {finance && (
        <div className="mt-2 rounded-2xl border border-[#e5d5c3] bg-white p-3 text-sm">
          <p className="font-semibold">Financeiro espelhado</p>
          {finance.entry ? (
            <p className="opacity-80">
              Título a receber {brl(finance.entry.amountCents / 100)}
              {" · aberto "}{brl(finance.entry.openCents / 100)}
              {" · vence "}{finance.entry.dueDate
                ?.split("-").reverse().join("/")}
              {" · "}{finance.entry.status}
            </p>
          ) : (
            <p className="opacity-80">
              Sem título ainda: nasce na confirmação da encomenda.
            </p>)}
          <p className="opacity-80">
            Adiantamento {brl((finance.advanceCents ?? 0) / 100)}
            {" · receita reconhecida "}
            {brl((finance.revenueCents ?? 0) / 100)}
            {" · CMV "}{brl((finance.cmvCents ?? 0) / 100)}
            {" · perdas "}{brl((finance.lossCents ?? 0) / 100)}
            {" · taxas "}{brl((finance.feeCents ?? 0) / 100)}
          </p>
          {finance.refundEntry && (
            <p className="opacity-80">
              Reembolso a pagar {brl(finance.refundEntry.openCents / 100)}
              {" aberto de "}
              {brl(finance.refundEntry.amountCents / 100)}.
            </p>)}
          <p className="text-xs opacity-70">
            Sinal antes da entrega é adiantamento, não receita.
            Pagamento não é editável no financeiro: corrija aqui.
          </p>
        </div>)}
      {(detail.payments ?? []).length === 0 ? (
        <p className="mt-2 text-sm opacity-70">
          Nenhum pagamento registrado ainda.
        </p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {detail.payments.map((payment: any) => (
            <li key={payment.id}
              className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
              <p className="flex flex-wrap justify-between gap-2 font-semibold">
                <span>
                  {KIND_LABEL[payment.kind]} ·{" "}
                  {METHOD_LABEL[payment.method]}
                </span>
                <span>{brl(payment.amount)}</span>
              </p>
              <p className="opacity-75">
                {fmtDate(payment.paidAt)}
                {payment.externalReference
                  ? ` · ref. ${payment.externalReference}` : ""}
                {payment.reversalReason
                  ? ` · ${payment.reversalReason}` : ""}
                {payment.notes ? ` · ${payment.notes}` : ""}
                {payment.isCustomerCredit ? " · crédito autorizado" : ""}
                {payment.feeAmount !== null
                  && payment.feeAmount !== undefined
                  ? ` · taxa do cartão ${brl(payment.feeAmount)}`
                    + ` · líquido ${brl(payment.netAmount)}`
                  : ["cartao_credito", "cartao_debito"]
                      .includes(payment.method)
                    && ["sinal", "saldo", "parcial"]
                      .includes(payment.kind)
                    ? " · taxa do cartão não informada" : ""}
              </p>
              {isAdmin && payment.kind !== "estorno" && (
                <button type="button" disabled={busy}
                  onClick={() => startEstorno(payment)}
                  className="mt-1 rounded-full border border-[#e5d5c3] bg-white px-3 py-1 text-xs font-semibold">
                  Estornar
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {open && canWrite && (
        <div className="mt-3 rounded-2xl border border-[#e5d5c3] p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Tipo</label>
              <select className={inputCls} value={kind}
                onChange={(e) => update({ kind: e.target.value })}>
                {kindOptions.map((k) => (
                  <option key={k} value={k}>{KIND_LABEL[k]}</option>
                ))}
                {kind === "estorno" && (
                  <option value="estorno">Estorno</option>
                )}
              </select>
            </div>
            <div>
              <label className={labelCls}>Valor (R$) *</label>
              <input className={inputCls} inputMode="decimal"
                value={form.amount ?? ""}
                onChange={(e) => update({ amount: e.target.value })}
                placeholder={detail.depositPendingAmount > 0
                  ? String(detail.depositPendingAmount) : ""} />
            </div>
            <div>
              <label className={labelCls}>Método</label>
              <select className={inputCls} value={form.method ?? "pix"}
                disabled={["retencao", "credito"].includes(kind)}
                onChange={(e) => update({ method: e.target.value })}>
                {Object.entries(METHOD_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
            {showFee && (
              <div>
                <label className={labelCls}>
                  Taxa real do cartão (R$, opcional)
                </label>
                <input className={inputCls} inputMode="decimal"
                  value={form.feeAmount ?? ""}
                  onChange={(e) => update({ feeAmount: e.target.value })}
                  placeholder="Ex.: 18,00" />
                <p className="mt-1 text-xs opacity-70">
                  Só a taxa real da maquininha. Vazio = não informada;
                  nenhum percentual é presumido.
                </p>
              </div>)}
            <div>
              <label className={labelCls}>Data/hora do pagamento</label>
              <input type="datetime-local" className={inputCls}
                value={form.paidAt ?? ""}
                onChange={(e) => setForm(
                  { ...form, paidAt: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Referência externa (ex.: id do Pix)
              </label>
              <input className={inputCls}
                value={form.externalReference ?? ""}
                onChange={(e) => setForm(
                  { ...form, externalReference: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Comprovante (imagem ou PDF, até 10 MB)
              </label>
              <input ref={fileRef} type="file" className={inputCls}
                accept="image/jpeg,image/png,image/webp,application/pdf" />
            </div>
            {needsReason && (
              <div className="sm:col-span-2">
                <label className={labelCls}>Motivo *</label>
                <input className={inputCls}
                  value={form.reversalReason ?? ""}
                  onChange={(e) => setForm(
                    { ...form, reversalReason: e.target.value })} />
              </div>
            )}
            {!cancelled && kind !== "estorno" && (
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" disabled={!isAdmin}
                  checked={!!form.isCustomerCredit}
                  onChange={(e) => setForm({ ...form,
                    isCustomerCredit: e.target.checked })} />
                Acima do saldo como crédito do cliente (owner/admin)
              </label>
            )}
            {form.isCustomerCredit && (
              <div>
                <label className={labelCls}>Motivo do crédito *</label>
                <input className={inputCls}
                  value={form.creditReason ?? ""}
                  onChange={(e) => setForm(
                    { ...form, creditReason: e.target.value })} />
              </div>
            )}
            <div className="sm:col-span-2">
              <label className={labelCls}>Observações</label>
              <input className={inputCls} value={form.notes ?? ""}
                onChange={(e) => setForm(
                  { ...form, notes: e.target.value })} />
            </div>
          </div>
          {adminOnly && !isAdmin && (
            <p className="mt-2 text-sm text-red-800">
              Esta ação exige owner/admin.
            </p>
          )}
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={busy
              || (adminOnly && !isAdmin) || !form.amount}
              onClick={submit}
              className="rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50">
              Registrar
            </button>
            <button type="button" onClick={() => setOpen(false)}
              className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 font-semibold">
              Cancelar
            </button>
          </div>
          <p className="mt-2 text-xs opacity-70">
            Lançamento imutável: correção é estorno + novo lançamento.
            Repetir o mesmo envio não duplica.
          </p>
        </div>
      )}
    </section>
  );
}

export function AttachmentsPanel(
  { detail, role, onChanged, onError, onMessage }: PanelProps,
) {
  const canWrite = ["owner", "admin", "member"].includes(role);
  const isAdmin = ["owner", "admin"].includes(role);
  const [busy, setBusy] = useState(false);
  const [purpose, setPurpose] = useState("referencia");
  const [itemId, setItemId] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  async function refresh() {
    onChanged(await api(`/api/sales/orders/${detail.id}`));
  }
  async function upload() {
    const file = fileRef.current?.files?.[0];
    if (!file) { onError("Escolha um arquivo."); return; }
    setBusy(true); onError("");
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("purpose", purpose);
      if (itemId) fd.append("salesOrderItemId", itemId);
      const r = await fetch(`/api/sales/orders/${detail.id}/attachments`,
        { method: "POST", body: fd });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.message || "Erro ao anexar.");
      if (fileRef.current) fileRef.current.value = "";
      await refresh();
      onMessage("Anexo salvo (privado, só a empresa acessa).");
    } catch (e: any) { onError(e.message); }
    setBusy(false);
  }
  async function remove(attachment: any) {
    if (!confirm(`Excluir o anexo ${attachment.originalName}?`)) return;
    setBusy(true); onError("");
    try {
      await api(`/api/sales/attachments/${attachment.id}`,
        { method: "DELETE", body: JSON.stringify({}) });
      await refresh();
      onMessage("Anexo excluído (exclusão auditada).");
    } catch (e: any) { onError(e.message); }
    setBusy(false);
  }

  return (
    <section className="mt-6">
      <h3 className="font-bold">Anexos</h3>
      {(detail.attachments ?? []).length === 0 ? (
        <p className="mt-1 text-sm opacity-70">
          Nenhuma referência ou comprovante anexado.
        </p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {detail.attachments.map((attachment: any) => (
            <li key={attachment.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[#fff8ef] p-3 text-sm">
              <span>
                <strong>{PURPOSE_LABEL[attachment.purpose]}</strong>
                {" · "}{attachment.originalName}
                <span className="opacity-70">
                  {" "}({Math.max(1, Math.round(
                    attachment.sizeBytes / 1024))} KB ·{" "}
                  {fmtDate(attachment.createdAt)})
                </span>
              </span>
              <span className="flex gap-2">
                <a href={attachment.downloadUrl} target="_blank"
                  rel="noreferrer"
                  className="rounded-full border border-[#e5d5c3] bg-white px-3 py-1 text-xs font-semibold">
                  Abrir
                </a>
                {canWrite && (isAdmin
                  || attachment.purpose !== "comprovante") && (
                  <button type="button" disabled={busy}
                    onClick={() => remove(attachment)}
                    className="rounded-full border border-red-200 bg-red-50 px-3 py-1 text-xs font-semibold text-red-800">
                    Excluir
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canWrite && (
        <div className="mt-3 grid gap-2 sm:grid-cols-[auto_1fr_auto]">
          <select aria-label="Finalidade" className={inputCls}
            value={purpose} onChange={(e) => setPurpose(e.target.value)}>
            <option value="referencia">Referência</option>
            <option value="comprovante">Comprovante</option>
            <option value="outro">Outro</option>
          </select>
          <input ref={fileRef} type="file" className={inputCls}
            accept="image/jpeg,image/png,image/webp,application/pdf" />
          <button type="button" disabled={busy} onClick={upload}
            className="rounded-full bg-[#3b2416] px-5 py-2.5 font-bold text-white disabled:opacity-50">
            Anexar
          </button>
          {purpose === "referencia" && (detail.items ?? []).length > 0 && (
            <select aria-label="Item da referência" className={inputCls}
              value={itemId} onChange={(e) => setItemId(e.target.value)}>
              <option value="">Documento inteiro</option>
              {detail.items.map((item: any) => (
                <option key={item.id} value={item.id}>
                  Item: {item.name}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      <p className="mt-1 text-xs opacity-70">
        Imagem JPG/PNG/WebP ou PDF, até 10 MB, validados pelo conteúdo.
      </p>
    </section>
  );
}

export function MessagesPanel(
  { detail, role, onChanged, onError, onMessage }: PanelProps,
) {
  const canWrite = ["owner", "admin", "member"].includes(role);
  const [busy, setBusy] = useState(false);
  const [templateKey, setTemplateKey] = useState(
    detail.status === "aguardando_sinal" ? "sinal_pendente"
      : detail.documentKind === "orcamento" ? "orcamento"
        : detail.status === "pronto" ? "pronto" : "confirmacao");
  const [customText, setCustomText] = useState("");
  const [prepared, setPrepared] = useState<any | null>(null);

  async function prepare() {
    setBusy(true); onError("");
    try {
      const result = await api(`/api/sales/orders/${detail.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          templateKey,
          customText: customText.trim() || null,
          idempotencyKey: newKey(),
        }),
      });
      setPrepared(result);
      onChanged(await api(`/api/sales/orders/${detail.id}`));
      onMessage("Mensagem preparada. Nada foi enviado automaticamente.");
    } catch (e: any) { onError(e.message); }
    setBusy(false);
  }
  async function markState(messageId: string, state: string) {
    try {
      await api(`/api/sales/messages/${messageId}`, {
        method: "PATCH", body: JSON.stringify({ state }),
      });
      if (prepared?.message?.id === messageId) {
        setPrepared({ ...prepared,
          message: { ...prepared.message, state } });
      }
      onChanged(await api(`/api/sales/orders/${detail.id}`));
    } catch (e: any) { onError(e.message); }
  }

  return (
    <section className="mt-6">
      <h3 className="font-bold">Mensagem de WhatsApp</h3>
      <p className="mt-1 text-sm opacity-75">
        O sistema prepara o texto e o link; quem envia é você, no
        WhatsApp. Abrir o link não prova envio.
      </p>
      {canWrite && (
        <div className="mt-3 grid gap-2">
          <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
            <select aria-label="Modelo" className={inputCls}
              value={templateKey}
              onChange={(e) => setTemplateKey(e.target.value)}>
              {Object.entries(TEMPLATE_LABEL).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
            <button type="button" disabled={busy} onClick={prepare}
              className="rounded-full bg-[#3b2416] px-5 py-2.5 font-bold text-white disabled:opacity-50">
              Preparar mensagem
            </button>
          </div>
          <textarea className={inputCls} rows={2} value={customText}
            onChange={(e) => setCustomText(e.target.value)}
            placeholder="Texto editado (opcional; vazio usa o modelo da empresa)" />
        </div>
      )}
      {prepared && (
        <div className="mt-3 rounded-2xl bg-[#fff8ef] p-4 text-sm">
          <p className="whitespace-pre-wrap">{prepared.message.text}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <a href={prepared.whatsappUrl} target="_blank"
              rel="noreferrer"
              onClick={() => markState(prepared.message.id,
                "aberta_no_whatsapp")}
              className="rounded-full bg-[#1f7a3d] px-5 py-2.5 font-bold text-white">
              Abrir no WhatsApp
            </a>
            {prepared.message.state !== "marcada_enviada" && (
              <button type="button"
                onClick={() => markState(prepared.message.id,
                  "marcada_enviada")}
                className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 font-semibold">
                Marcar como enviada
              </button>
            )}
          </div>
        </div>
      )}
      {(detail.messages ?? []).length > 0 && (
        <ul className="mt-3 grid gap-1 text-sm">
          {detail.messages.map((message: any) => (
            <li key={message.id} className="flex flex-wrap gap-x-2">
              <span className="opacity-60">
                {fmtDate(message.createdAt)}
              </span>
              <span className="font-semibold">
                {TEMPLATE_LABEL[message.templateKey]
                  ?? message.templateKey}
              </span>
              <span>{MESSAGE_STATE_LABEL[message.state]}</span>
              {canWrite && message.state !== "marcada_enviada" && (
                <button type="button"
                  onClick={() => markState(message.id,
                    "marcada_enviada")}
                  className="font-semibold text-[#c47b3a]">
                  marcar enviada
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const STOCK_STATUS_LABEL: Record<string, string> = {
  nao_aplicavel: "Sem controle de estoque",
  nao_reservado: "Aguardando confirmação para reservar",
  reservado: "Reservado",
  parcial: "Reserva parcial — falta estoque",
  pendente: "Falta estoque — nada reservado",
  consumido: "Baixado do estoque",
  liberado: "Reserva liberada",
  legado_baixado: "Baixado no sistema anterior (migração)",
};
const REQUIREMENT_KIND_LABEL: Record<string, string> = {
  insumo: "Insumo", embalagem: "Embalagem",
  revenda: "Revenda", produto_acabado: "Produto acabado",
};

/**
 * Estoque da encomenda (etapa 4): necessidade congelada, reservado/
 * baixado/falta por item e "completar reserva" quando a compra
 * chega. Parcial só owner/admin com motivo — nunca silencioso.
 */
export function StockPanel(
  { detail, role, onChanged, onError, onMessage }: PanelProps,
) {
  const canWrite = ["owner", "admin", "member"].includes(role);
  const isAdmin = ["owner", "admin"].includes(role);
  const [busy, setBusy] = useState(false);
  const [allowPartial, setAllowPartial] = useState(false);
  const [reason, setReason] = useState("");
  if (detail.documentKind !== "encomenda") return null;
  const requirements = detail.stockRequirements ?? [];
  const shortages = detail.stockShortages ?? [];
  const warnings = detail.stockWarnings ?? [];
  const reservable = ["confirmado", "em_producao", "pronto"]
    .includes(detail.status)
    || (detail.status === "aguardando_sinal"
      && requirements.length > 0);

  async function complete() {
    setBusy(true); onError("");
    try {
      const saved = await api(
        `/api/sales/orders/${detail.id}/stock`, {
          method: "POST",
          body: JSON.stringify({
            action: "completar_reserva",
            allowPartial,
            reason: reason.trim() || null,
            expectedVersion: detail.version,
            idempotencyKey: newKey(),
          }),
        });
      onChanged(saved);
      onMessage(saved.stockStatus === "reservado"
        ? "Reserva de estoque completa."
        : "Reserva atualizada; a falta continua detalhada abaixo.");
      setReason(""); setAllowPartial(false);
    } catch (e: any) { onError(e.message); }
    setBusy(false);
  }

  return (
    <section className="mt-6 rounded-2xl border border-[#e5d5c3] p-4"
      aria-label="Estoque da encomenda">
      <h3 className="font-bold">Estoque</h3>
      <p className="mt-1 text-sm">
        <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${
          ["pendente", "parcial"].includes(detail.stockStatus)
            ? "bg-red-100 text-red-800"
            : detail.stockStatus === "reservado"
              ? "bg-green-100 text-green-800"
              : "bg-[#f3e7d7] text-[#6b4a2f]"}`}>
          {STOCK_STATUS_LABEL[detail.stockStatus]
            ?? detail.stockStatus}
        </span>
      </p>
      {requirements.length > 0 ? (
        <ul className="mt-3 grid gap-2 text-sm">
          {requirements.map((r: any) => (
            <li key={r.id}
              className="rounded-xl bg-[#fdf8f1] p-3">
              <p className="font-semibold">
                {r.itemName}
                <span className="ml-2 text-xs font-normal opacity-70">
                  {REQUIREMENT_KIND_LABEL[r.requirementKind]
                    ?? r.requirementKind}
                  {r.group === "insumos"
                    ? " · baixa ao ficar pronto"
                    : " · baixa na entrega"}
                </span>
              </p>
              <p className="opacity-80">
                Necessário {r.qtyRequiredFormatted} {r.baseUnitCode}
                {` · reservado ${r.qtyReservedFormatted}`}
                {` · baixado ${r.qtyConsumedFormatted}`}
                {r.qtyPending > 0
                  ? ` · FALTA ${r.qtyPendingFormatted} `
                    + r.baseUnitCode
                  : ""}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm opacity-75">
          {detail.stockStatus === "legado_baixado"
            ? "A baixa já foi registrada no sistema anterior; "
              + "nada será baixado de novo."
            : "A necessidade de estoque é congelada e reservada "
              + "na confirmação da encomenda."}
        </p>
      )}
      {warnings.length > 0 && (
        <ul className="mt-3 grid gap-1 text-sm text-amber-900">
          {warnings.map((w: string) => <li key={w}>⚠ {w}</li>)}
        </ul>
      )}
      {canWrite && reservable && shortages.length > 0 && (
        <div className="mt-4 grid gap-2">
          <p className="text-sm">
            Quando a compra chegar, complete a reserva — a parte já
            reservada não duplica.
          </p>
          {isAdmin && (
            <label className="flex items-center gap-2 text-sm font-semibold">
              <input type="checkbox" checked={allowPartial}
                onChange={(e) => setAllowPartial(e.target.checked)} />
              Reservar o disponível agora (parcial explícito)
            </label>
          )}
          {allowPartial && (
            <>
              <label className={labelCls}>
                Motivo da reserva parcial *
              </label>
              <input className={inputCls} value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Ex.: restante chega amanhã" />
            </>
          )}
          <button type="button" disabled={busy
              || (allowPartial && !reason.trim())}
            onClick={complete}
            className="w-fit rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50">
            Completar reserva
          </button>
        </div>
      )}
    </section>
  );
}
