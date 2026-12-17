"use client";
import { useCallback, useEffect, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";
import SalesOrderEditor, { brl } from "@/components/SalesOrderEditor";
import {
  AttachmentsPanel, MessagesPanel, PaymentsPanel, StockPanel,
} from "@/components/SalesOrderPanels";

/**
 * Telas /orcamentos e /encomendas (Fase 5, etapa 2): lista com busca/
 * filtros, detalhe com itens/totais/histórico e ações da máquina de
 * status, pagamentos de sinal/saldo, anexos privados, mensagem de
 * WhatsApp preparada (etapa 3) e estoque reservado/baixado com
 * falta explícita (etapa 4).
 */
const STATUS_LABEL: Record<string, string> = {
  orcamento_rascunho: "Rascunho",
  orcamento: "Emitido",
  orcamento_recusado: "Recusado",
  orcamento_expirado: "Expirado",
  aguardando_sinal: "Aguardando sinal",
  confirmado: "Confirmado",
  em_producao: "Em produção",
  pronto: "Pronto",
  entregue: "Entregue",
  cancelado: "Cancelado",
};
const EVENT_LABEL: Record<string, string> = {
  criado: "Criado", editado: "Editado", emitido: "Emitido",
  revisado: "Revisado", aprovado_convertido: "Aprovado e convertido",
  recusado: "Recusado", expirado: "Expirado", confirmado: "Confirmado",
  sinal_dispensado: "Sinal dispensado e confirmado",
  em_producao: "Em produção", pronto: "Pronto", entregue: "Entregue",
  cancelado: "Cancelado", duplicado: "Duplicado de outro documento",
  excluido: "Excluído",
  pagamento_registrado: "Pagamento registrado",
  pagamento_estornado: "Pagamento estornado",
  reembolso_registrado: "Reembolso registrado",
  retencao_registrada: "Retenção registrada",
  credito_registrado: "Crédito registrado",
  anexo_adicionado: "Anexo adicionado",
  anexo_excluido: "Anexo excluído",
  mensagem_preparada: "Mensagem preparada",
  estoque_reservado: "Estoque reservado",
  estoque_parcial: "Reserva parcial de estoque",
  estoque_pendente: "Estoque insuficiente",
  estoque_liberado: "Reserva de estoque liberada",
  estoque_baixado: "Baixa de estoque",
  estoque_recalculado: "Reserva recalculada",
  migrado: "Migrado do sistema anterior",
};
const QUOTE_STATUSES = ["orcamento_rascunho", "orcamento",
  "orcamento_recusado", "orcamento_expirado"];
const ORDER_STATUSES = ["aguardando_sinal", "confirmado", "em_producao",
  "pronto", "entregue", "cancelado"];

const fmtDate = (iso: string | null | undefined) => iso
  ? new Date(iso).toLocaleString("pt-BR",
    { dateStyle: "short", timeStyle: "short" })
  : "—";

export default function SalesOrders(
  { kind }: { kind: "orcamento" | "encomenda" },
) {
  const isQuote = kind === "orcamento";
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [balanceOnly, setBalanceOnly] = useState(false);
  const [depositPendingOnly, setDepositPendingOnly] = useState(false);
  const [stockPendingOnly, setStockPendingOnly] = useState(false);
  const [storeOnly, setStoreOnly] = useState(false);
  const [role, setRole] = useState("");
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [detail, setDetail] = useState<any | null>(null);
  const [editor, setEditor] = useState<any | null>(null);
  const [action, setAction] = useState<string | null>(null);
  const [actionForm, setActionForm] = useState<any>({});
  const [busy, setBusy] = useState(false);

  const canWrite = ["owner", "admin", "member"].includes(role);
  const isAdmin = ["owner", "admin"].includes(role);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        q, page: String(page), pageSize: "20", kind,
      });
      if (status) params.set("status", status);
      if (overdueOnly) params.set("overdue", "1");
      if (balanceOnly) params.set("balance", "1");
      if (depositPendingOnly) params.set("depositPending", "1");
      if (stockPendingOnly) params.set("stockPending", "1");
      if (storeOnly) params.set("origin", "loja");
      const d = await api(`/api/sales/orders?${params}`);
      setItems(d.items); setTotal(d.total); setRole(d.role ?? "");
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [q, page, status, overdueOnly, balanceOnly, depositPendingOnly,
    stockPendingOnly, storeOnly, kind]);
  useEffect(() => { load(); }, [load]);

  async function openDetail(id: string) {
    setErr(""); setAction(null);
    try {
      setDetail(await api(`/api/sales/orders/${id}`));
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e: any) { setErr(e.message); }
  }

  async function runAction(actionName: string, extra: any = {}) {
    if (!detail) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const saved = await api(
        `/api/sales/orders/${detail.id}/transition`, {
          method: "POST",
          body: JSON.stringify({
            action: actionName, expectedVersion: detail.version,
            idempotencyKey: globalThis.crypto?.randomUUID?.()
              ?? `${actionName}-${Date.now()}`,
            ...extra,
          }),
        });
      setDetail(saved); setAction(null); setActionForm({});
      setMsg("Documento atualizado.");
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function duplicate() {
    if (!detail) return;
    setBusy(true); setErr("");
    try {
      const copy = await api(`/api/sales/orders/${detail.id}/duplicate`, {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: globalThis.crypto?.randomUUID?.(),
        }),
      });
      setMsg("Novo rascunho criado a partir deste documento.");
      setDetail(copy);
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function removeDraft() {
    if (!detail) return;
    if (!confirm("Excluir este rascunho nunca emitido?")) return;
    setBusy(true); setErr("");
    try {
      await api(`/api/sales/orders/${detail.id}`, { method: "DELETE" });
      setDetail(null); setMsg("Rascunho excluído.");
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function saveLimited() {
    if (!detail) return;
    setBusy(true); setErr("");
    try {
      const saved = await api(`/api/sales/orders/${detail.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          notes: actionForm.notes ?? detail.notes,
          internalNotes: actionForm.internalNotes
            ?? detail.internalNotes,
          expectedVersion: detail.version,
        }),
      });
      setDetail(saved); setAction(null);
      setMsg("Observações salvas.");
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  const actionButton = (name: string, label: string,
    style = "bg-[#3b2416] text-white") => (
    <button type="button" disabled={busy}
      onClick={() => { setAction(name); setActionForm({}); }}
      className={`rounded-full px-4 py-2 text-sm font-semibold disabled:opacity-50 ${style}`}>
      {label}
    </button>
  );

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · NÚCLEO OPERACIONAL
        </p>
        <h1 className="text-3xl font-bold">
          {isQuote ? "Orçamentos" : "Encomendas"}
        </h1>
        <p className="text-sm opacity-70">
          {isQuote
            ? "Orçamento aprovado vira encomenda no mesmo documento, "
              + "com preço congelado e validade no fuso da empresa."
            : "Pedido rápido e orçamentos aprovados, com sinal, "
              + "saldo, comprovantes e agenda de entregas."}
        </p>
      </header>
      <ModuleNav active={isQuote ? "quotes" : "orders"} />

      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      {editor && (
        <SalesOrderEditor
          mode={editor.mode} document={editor.document} role={role}
          onCancel={() => setEditor(null)}
          onSaved={async (saved) => {
            setEditor(null); setDetail(saved);
            setMsg("Documento salvo.");
            await load();
          }} />
      )}

      {detail && !editor && (
        <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-xl font-bold">
                {detail.orderLabel ?? detail.quoteLabel
                  ?? "Rascunho sem número"}
                {detail.orderLabel && detail.quoteLabel
                  ? ` · ${detail.quoteLabel}` : ""}
              </h2>
              <p className="text-sm opacity-75">
                {detail.customerName} · {STATUS_LABEL[detail.status]}
                {detail.quoteRevision > 1
                  ? ` · revisão ${detail.quoteRevision}` : ""}
                {detail.isOverdue ? " · ATRASADO" : ""}
              </p>
            </div>
            <button type="button" onClick={() => setDetail(null)}
              className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
              Fechar
            </button>
          </div>

          <div className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
            <p>
              {detail.fulfillment === "entrega" ? "Entrega" : "Retirada"}
              {" · "}{fmtDate(detail.scheduledStartAt)}
              {detail.scheduledEndAt
                ? ` até ${fmtDate(detail.scheduledEndAt)}` : ""}
            </p>
            {detail.validUntil && (
              <p>Validade: {fmtDate(detail.validUntil)}</p>
            )}
            {detail.deliveryAddressSnapshot && (
              <p>
                Endereço: {[
                  detail.deliveryAddressSnapshot.street,
                  detail.deliveryAddressSnapshot.number,
                  detail.deliveryAddressSnapshot.district,
                  detail.deliveryAddressSnapshot.city,
                  detail.deliveryAddressSnapshot.state,
                ].filter(Boolean).join(", ")}
              </p>
            )}
            {detail.customerSnapshot?.contactValue && (
              <p>Contato: {detail.customerSnapshot.contactValue}</p>
            )}
            {detail.notes && <p>Obs.: {detail.notes}</p>}
            {detail.internalNotes && (
              <p>Interno: {detail.internalNotes}</p>
            )}
            {detail.termsSnapshot && (
              <p>Condições: {detail.termsSnapshot}</p>
            )}
          </div>

          <ul className="mt-4 grid gap-2">
            {(detail.items ?? []).map((item: any) => (
              <li key={item.id}
                className={`rounded-2xl bg-[#fff8ef] p-3 text-sm ${item.parentItemId ? "ml-6" : ""}`}>
                <p className="font-semibold">
                  {item.quantity} × {item.name}
                  {item.variantName ? ` — ${item.variantName}` : ""}
                  {item.flavorName ? ` (${item.flavorName})` : ""}
                  {item.itemKind === "adicional" ? " · adicional" : ""}
                  {item.itemKind === "personalizado"
                    ? " · personalizado" : ""}
                </p>
                <p className="opacity-75">
                  {item.unitPrice === null
                    ? "Sem preço vigente"
                    : `${brl(item.unitPrice)} cada · ${brl(item.netAmount)}`}
                  {item.discountAmount > 0
                    ? ` · desconto ${brl(item.discountAmount)}` : ""}
                  {item.customization ? ` · ${item.customization}` : ""}
                </p>
              </li>
            ))}
          </ul>

          <div className="mt-4 rounded-2xl bg-[#3b2416] p-4 text-[#fff8ef]">
            <p className="flex justify-between text-sm">
              <span>Subtotal</span><span>{brl(detail.subtotalAmount)}</span>
            </p>
            <p className="flex justify-between text-sm">
              <span>Descontos</span>
              <span>− {brl(detail.itemDiscountAmount
                + detail.orderDiscountAmount)}</span>
            </p>
            <p className="flex justify-between text-sm">
              <span>Taxa de entrega</span>
              <span>{brl(detail.deliveryFeeAmount)}</span>
            </p>
            <p className="mt-1 flex justify-between text-lg font-bold">
              <span>Total</span><span>{brl(detail.totalAmount)}</span>
            </p>
            {detail.documentKind === "encomenda" && (
              <>
                <p className="flex justify-between text-sm">
                  <span>Sinal exigido</span>
                  <span>{brl(detail.depositRequiredAmount)}</span>
                </p>
                <p className="flex justify-between text-sm">
                  <span>Pago líquido</span>
                  <span>{brl(detail.paidAmount)}</span>
                </p>
                <p className="flex justify-between text-sm">
                  <span>Saldo</span>
                  <span>{brl(detail.balanceAmount)}</span>
                </p>
                {detail.depositPendingAmount > 0 && (
                  <p className="flex justify-between text-sm">
                    <span>Falta do sinal</span>
                    <span>{brl(detail.depositPendingAmount)}</span>
                  </p>
                )}
                {detail.refundPendingAmount > 0 && (
                  <p className="flex justify-between text-sm">
                    <span>Reembolso pendente</span>
                    <span>{brl(detail.refundPendingAmount)}</span>
                  </p>
                )}
                {detail.creditAmount > 0 && (
                  <p className="flex justify-between text-sm">
                    <span>Crédito do cliente</span>
                    <span>{brl(detail.creditAmount)}</span>
                  </p>
                )}
              </>
            )}
          </div>

          {canWrite && (
            <div className="mt-4 flex flex-wrap gap-2">
              {detail.status === "orcamento_rascunho" && (<>
                <button type="button" className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white"
                  onClick={() => setEditor({ mode: "edit", document: detail })}>
                  Editar rascunho
                </button>
                {actionButton("emitir", "Emitir orçamento",
                  "bg-[#c47b3a] text-white")}
                {isAdmin && (
                  <button type="button" disabled={busy} onClick={removeDraft}
                    className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800">
                    Excluir rascunho
                  </button>
                )}
              </>)}
              {detail.status === "orcamento" && (<>
                {actionButton("aprovar", "Aprovar e converter",
                  "bg-[#c47b3a] text-white")}
                <button type="button" className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white"
                  onClick={() => setEditor({ mode: "revise", document: detail })}>
                  Revisar
                </button>
                {actionButton("recusar", "Registrar recusa",
                  "border border-[#e5d5c3] bg-white")}
              </>)}
              {detail.status === "aguardando_sinal" && (<>
                {actionButton("confirmar", "Confirmar",
                  "bg-[#c47b3a] text-white")}
                {isAdmin && (
                  <button type="button" className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white"
                    onClick={() => setEditor({ mode: "edit", document: detail })}>
                    Editar encomenda
                  </button>
                )}
              </>)}
              {detail.status === "confirmado" && (<>
                {actionButton("iniciar_producao", "Iniciar produção",
                  "bg-[#c47b3a] text-white")}
                {actionButton("pronto", "Marcar pronto")}
                {isAdmin && (
                  <button type="button" className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white"
                    onClick={() => setEditor({ mode: "edit", document: detail })}>
                    Editar encomenda
                  </button>
                )}
              </>)}
              {detail.status === "em_producao"
                && actionButton("pronto", "Marcar pronto",
                  "bg-[#c47b3a] text-white")}
              {detail.status === "pronto"
                && actionButton("entregar", "Entregar",
                  "bg-[#c47b3a] text-white")}
              {!["entregue", "cancelado", "orcamento_recusado",
                "orcamento_expirado"].includes(detail.status)
                && actionButton("cancelar", "Cancelar",
                  "border border-red-200 bg-red-50 text-red-800")}
              {["orcamento_recusado", "orcamento_expirado", "entregue",
                "cancelado"].includes(detail.status) && (
                <button type="button" disabled={busy} onClick={duplicate}
                  className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
                  Duplicar para novo orçamento
                </button>
              )}
              {!["entregue", "cancelado", "orcamento_recusado",
                "orcamento_expirado"].includes(detail.status)
                && actionButton("observacoes", "Observações",
                  "border border-[#e5d5c3] bg-white")}
            </div>
          )}

          {action && (
            <div className="mt-4 rounded-2xl border border-[#e5d5c3] p-4">
              {action === "emitir" && (<>
                <p className="mb-3 text-sm">
                  Emitir congela itens, preços, cliente e condições e
                  define a validade. Depois, alteração só por revisão.
                </p>
                <button type="button" disabled={busy}
                  className="rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={() => runAction("emitir")}>
                  Confirmar emissão
                </button>
              </>)}
              {action === "aprovar" && (<>
                <label className={labelCls}>Canal da aprovação</label>
                <select className={inputCls}
                  value={actionForm.approvalChannel ?? "whatsapp"}
                  onChange={(e) => setActionForm({
                    ...actionForm, approvalChannel: e.target.value })}>
                  <option value="whatsapp">WhatsApp</option>
                  <option value="telefone">Telefone</option>
                  <option value="presencial">Presencial</option>
                  <option value="email">E-mail</option>
                  <option value="outro">Outro</option>
                </select>
                <p className="my-3 text-sm">
                  O mesmo documento vira encomenda com número próprio,
                  mantendo o número do orçamento.
                </p>
                <button type="button" disabled={busy}
                  className="rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={() => runAction("aprovar", {
                    approvalChannel:
                      actionForm.approvalChannel ?? "whatsapp" })}>
                  Aprovar e converter
                </button>
              </>)}
              {action === "recusar" && (<>
                <label className={labelCls}>Motivo da recusa</label>
                <select className={inputCls}
                  value={actionForm.rejectionReasonCode ?? ""}
                  onChange={(e) => setActionForm({
                    ...actionForm,
                    rejectionReasonCode: e.target.value })}>
                  <option value="">Não informado</option>
                  <option value="preco">Preço</option>
                  <option value="prazo">Prazo</option>
                  <option value="sem_resposta">Sem resposta</option>
                  <option value="escolheu_outro">Escolheu outro</option>
                  <option value="outro">Outro</option>
                </select>
                <button type="button" disabled={busy}
                  className="mt-3 rounded-full bg-[#3b2416] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={() => runAction("recusar", {
                    rejectionReasonCode:
                      actionForm.rejectionReasonCode || null })}>
                  Registrar recusa
                </button>
              </>)}
              {action === "confirmar" && (<>
                {detail.depositRequiredAmount > 0 ? (
                  <>
                    <p className="mb-3 text-sm">
                      Faltam {brl(detail.depositPendingAmount)} do
                      sinal de {brl(detail.depositRequiredAmount)}.
                      Registre o pagamento no painel abaixo para
                      confirmar pelo sinal real, ou dispense com
                      owner/admin e motivo.
                    </p>
                    <label className={labelCls}>Motivo da dispensa *</label>
                    <input className={inputCls}
                      value={actionForm.reason ?? ""}
                      onChange={(e) => setActionForm({
                        ...actionForm, reason: e.target.value })} />
                    <button type="button" disabled={busy || !isAdmin}
                      className="mt-3 rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                      onClick={() => runAction("confirmar", {
                        waiveDeposit: true,
                        stockShortageMode:
                          actionForm.stockShortageMode || null,
                        reason: actionForm.stockReason
                          || actionForm.reason })}>
                      Dispensar sinal e confirmar
                    </button>
                    {!isAdmin && (
                      <p className="mt-2 text-sm opacity-70">
                        Só owner/admin dispensa o sinal.
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <p className="mb-3 text-sm">
                      Sinal exigido é zero. Confirme explicitamente
                      para confirmar sem sinal.
                    </p>
                    <button type="button" disabled={busy}
                      className="rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                      onClick={() => runAction("confirmar", {
                        confirmZeroDeposit: true,
                        stockShortageMode:
                          actionForm.stockShortageMode || null,
                        reason: actionForm.stockReason || null })}>
                      Confirmar sem sinal
                    </button>
                  </>
                )}
              </>)}
              {action === "confirmar" && (
                <div className="mt-4 border-t border-[#e5d5c3] pt-3">
                  <label className={labelCls}>
                    Se faltar estoque ao confirmar
                  </label>
                  <select className={inputCls}
                    value={actionForm.stockShortageMode ?? ""}
                    onChange={(e) => setActionForm({
                      ...actionForm,
                      stockShortageMode: e.target.value })}>
                    <option value="">
                      Bloquear e mostrar a falta detalhada
                    </option>
                    <option value="parcial">
                      Reservar o disponível (parcial explícito,
                      owner/admin)
                    </option>
                    <option value="sem_reserva">
                      Confirmar sem reservar o que falta
                      (owner/admin)
                    </option>
                  </select>
                  {actionForm.stockShortageMode && (
                    <>
                      <label className={`${labelCls} mt-3`}>
                        Motivo / ciência da falta *
                      </label>
                      <input className={inputCls}
                        value={actionForm.stockReason ?? ""}
                        onChange={(e) => setActionForm({
                          ...actionForm,
                          stockReason: e.target.value })}
                        placeholder="Ex.: compra chega amanhã" />
                      <p className="mt-2 text-sm opacity-70">
                        Exige a política “permitir confirmar com
                        falta” ativa nas configurações.
                      </p>
                    </>
                  )}
                </div>
              )}
              {(action === "iniciar_producao" || action === "pronto") && (
                <>
                  {action === "pronto" && (
                    <div className="mb-3">
                      <p className="mb-2 text-sm">
                        Marcar pronto baixa os insumos reservados.
                        Se faltar estoque, a baixa bloqueia — ou
                        baixe com override de owner/admin e motivo.
                      </p>
                      <label className={labelCls}>
                        Motivo do override de estoque (se houver falta)
                      </label>
                      <input className={inputCls}
                        value={actionForm.stockOverrideReason ?? ""}
                        onChange={(e) => setActionForm({
                          ...actionForm,
                          stockOverrideReason: e.target.value })} />
                    </div>
                  )}
                  <button type="button" disabled={busy}
                    className="rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                    onClick={() => runAction(action, {
                      stockOverrideReason:
                        actionForm.stockOverrideReason || null })}>
                    Confirmar: {STATUS_LABEL[action === "pronto"
                      ? "pronto" : "em_producao"]}
                  </button>
                </>
              )}
              {action === "entregar" && (<>
                {detail.balanceAmount > 0 && (
                  <>
                    <p className="mb-3 text-sm">
                      Saldo de {brl(detail.balanceAmount)} pendente.
                      Entregar assim exige política da empresa,
                      owner/admin e motivo.
                    </p>
                    <label className={labelCls}>Motivo *</label>
                    <input className={inputCls}
                      value={actionForm.deliveryOverrideReason ?? ""}
                      onChange={(e) => setActionForm({
                        ...actionForm,
                        deliveryOverrideReason: e.target.value })} />
                  </>
                )}
                <div className="mt-3">
                  <p className="mb-2 text-sm">
                    Entregar baixa revenda/produto acabado reservado.
                    Se faltar estoque, bloqueia — ou override de
                    owner/admin com motivo.
                  </p>
                  <label className={labelCls}>
                    Motivo do override de estoque (se houver falta)
                  </label>
                  <input className={inputCls}
                    value={actionForm.stockOverrideReason ?? ""}
                    onChange={(e) => setActionForm({
                      ...actionForm,
                      stockOverrideReason: e.target.value })} />
                </div>
                <button type="button" disabled={busy}
                  className="mt-3 rounded-full bg-[#c47b3a] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={() => runAction("entregar", {
                    deliveryOverrideReason:
                      actionForm.deliveryOverrideReason || null,
                    stockOverrideReason:
                      actionForm.stockOverrideReason || null })}>
                  Marcar entregue
                </button>
              </>)}
              {action === "cancelar" && (<>
                <label className={labelCls}>Motivo do cancelamento *</label>
                <select className={inputCls}
                  value={actionForm.cancellationReasonCode
                    ?? "cliente_desistiu"}
                  onChange={(e) => setActionForm({
                    ...actionForm,
                    cancellationReasonCode: e.target.value })}>
                  <option value="cliente_desistiu">Cliente desistiu</option>
                  <option value="sem_resposta">Sem resposta</option>
                  <option value="erro_cadastro">Erro de cadastro</option>
                  <option value="sem_estoque">Sem estoque</option>
                  <option value="data_inviavel">Data inviável</option>
                  <option value="outro">Outro</option>
                </select>
                <label className={`${labelCls} mt-3`}>Observação</label>
                <input className={inputCls}
                  value={actionForm.reason ?? ""}
                  onChange={(e) => setActionForm({
                    ...actionForm, reason: e.target.value })}
                  placeholder="Obrigatória se já confirmado/em produção" />
                <button type="button" disabled={busy}
                  className="mt-3 rounded-full bg-red-700 px-5 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={() => runAction("cancelar", {
                    cancellationReasonCode:
                      actionForm.cancellationReasonCode
                        ?? "cliente_desistiu",
                    reason: actionForm.reason || null })}>
                  Cancelar documento
                </button>
              </>)}
              {action === "observacoes" && (<>
                <label className={labelCls}>Observações para o cliente</label>
                <textarea className={inputCls} rows={2}
                  value={actionForm.notes ?? detail.notes ?? ""}
                  onChange={(e) => setActionForm({
                    ...actionForm, notes: e.target.value })} />
                <label className={`${labelCls} mt-3`}>
                  Observações internas
                </label>
                <textarea className={inputCls} rows={2}
                  value={actionForm.internalNotes
                    ?? detail.internalNotes ?? ""}
                  onChange={(e) => setActionForm({
                    ...actionForm, internalNotes: e.target.value })} />
                <button type="button" disabled={busy}
                  className="mt-3 rounded-full bg-[#3b2416] px-5 py-2.5 font-bold text-white disabled:opacity-50"
                  onClick={saveLimited}>
                  Salvar observações
                </button>
              </>)}
              <button type="button" onClick={() => setAction(null)}
                className="ml-2 rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 font-semibold">
                Voltar
              </button>
            </div>
          )}

          <StockPanel detail={detail} role={role}
            onChanged={async (saved) => {
              setDetail(saved); await load();
            }}
            onError={setErr} onMessage={setMsg} />
          <PaymentsPanel detail={detail} role={role}
            onChanged={async (saved) => {
              setDetail(saved); await load();
            }}
            onError={setErr} onMessage={setMsg} />
          <AttachmentsPanel detail={detail} role={role}
            onChanged={async (saved) => {
              setDetail(saved); await load();
            }}
            onError={setErr} onMessage={setMsg} />
          <MessagesPanel detail={detail} role={role}
            onChanged={async (saved) => {
              setDetail(saved); await load();
            }}
            onError={setErr} onMessage={setMsg} />

          <h3 className="mt-6 font-bold">Histórico</h3>
          <ul className="mt-2 grid gap-1 text-sm">
            {(detail.events ?? []).map((event: any) => (
              <li key={event.id} className="flex flex-wrap gap-x-2">
                <span className="opacity-60">
                  {fmtDate(event.createdAt)}
                </span>
                <span className="font-semibold">
                  {EVENT_LABEL[event.eventType] ?? event.eventType}
                </span>
                {event.reason && <span>· {event.reason}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {!editor && canWrite && (
        <button type="button"
          onClick={() => setEditor({
            mode: isQuote ? "create-quote" : "quick-order",
            document: null })}
          className="mb-4 rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white">
          {isQuote ? "+ Novo orçamento" : "+ Pedido rápido"}
        </button>
      )}

      <div className="mb-4 grid gap-2 sm:grid-cols-[1fr_auto_auto]">
        <input aria-label="Buscar" className={inputCls}
          placeholder="Buscar por cliente, número, telefone ou produto…"
          value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select aria-label="Status" className={inputCls} value={status}
          onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Todos os status</option>
          {(isQuote ? QUOTE_STATUSES : ORDER_STATUSES).map((s) => (
            <option key={s} value={s}>{STATUS_LABEL[s]}</option>
          ))}
          {isQuote && <option value="cancelado">Cancelado</option>}
        </select>
        {!isQuote && (
          <label className="flex items-center gap-2 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm font-semibold">
            <input type="checkbox" checked={overdueOnly}
              onChange={(e) => {
                setOverdueOnly(e.target.checked); setPage(1);
              }} />
            Só atrasadas
          </label>
        )}
        {!isQuote && (
          <label className="flex items-center gap-2 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm font-semibold">
            <input type="checkbox" checked={depositPendingOnly}
              onChange={(e) => {
                setDepositPendingOnly(e.target.checked); setPage(1);
              }} />
            Sinal pendente
          </label>
        )}
        {!isQuote && (
          <label className="flex items-center gap-2 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm font-semibold">
            <input type="checkbox" checked={stockPendingOnly}
              onChange={(e) => {
                setStockPendingOnly(e.target.checked); setPage(1);
              }} />
            Falta estoque
          </label>
        )}
        {!isQuote && (
          <label className="flex items-center gap-2 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm font-semibold">
            <input type="checkbox" checked={storeOnly}
              onChange={(e) => {
                setStoreOnly(e.target.checked); setPage(1);
              }} />
            Só pedidos da loja
          </label>
        )}
        {!isQuote && (
          <label className="flex items-center gap-2 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm font-semibold">
            <input type="checkbox" checked={balanceOnly}
              onChange={(e) => {
                setBalanceOnly(e.target.checked); setPage(1);
              }} />
            Com saldo
          </label>
        )}
      </div>

      {loading ? <p>Carregando…</p> : items.length === 0 ? (
        <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <p className="font-semibold">
            Nenhum {isQuote ? "orçamento" : "encomenda"} por aqui ainda.
          </p>
          <p className="text-sm opacity-70">
            {canWrite
              ? "Use o botão acima para criar o primeiro."
              : "Quando houver documentos, eles aparecem aqui."}
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {items.map((item) => (
            <li key={item.id}>
              <button type="button" onClick={() => openDetail(item.id)}
                className="w-full rounded-3xl bg-white p-4 text-left shadow-sm">
                <p className="flex flex-wrap justify-between gap-2 font-bold">
                  <span>
                    {item.orderLabel ?? item.quoteLabel ?? "Rascunho"}
                  </span>
                  <span>{brl(item.totalAmount)}</span>
                </p>
                <p className="text-sm opacity-75">
                  {item.customerName} · {STATUS_LABEL[item.status]}
                  {item.origin === "loja"
                    ? " · PEDIDO DA LOJA" : ""}
                  {item.isOverdue ? " · ATRASADO" : ""}
                  {item.hasUnpricedItems ? " · item sem preço" : ""}
                </p>
                <p className="text-sm opacity-75">
                  {item.fulfillment === "entrega"
                    ? "Entrega" : "Retirada"}
                  {item.scheduledStartAt
                    ? ` · ${fmtDate(item.scheduledStartAt)}` : ""}
                  {item.validUntil && item.status === "orcamento"
                    ? ` · válido até ${fmtDate(item.validUntil)}` : ""}
                  {item.status === "aguardando_sinal"
                    && item.depositPendingAmount > 0
                    ? ` · falta sinal ${brl(item.depositPendingAmount)}`
                    : ""}
                  {item.documentKind === "encomenda"
                    && item.balanceAmount > 0
                    && ["pronto", "entregue"].includes(item.status)
                    ? ` · saldo ${brl(item.balanceAmount)}` : ""}
                  {item.refundPendingAmount > 0
                    ? ` · reembolso ${brl(item.refundPendingAmount)}`
                    : ""}
                  {["pendente", "parcial"].includes(item.stockStatus)
                    ? " · FALTA ESTOQUE" : ""}
                  {item.stockStatus === "reservado"
                    ? " · estoque reservado" : ""}
                  {` · ${item.itemsCount} item(ns)`}
                </p>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-5 flex items-center justify-between text-sm">
        <span>{total} registro(s) · página {page}</span>
        <span className="flex gap-2">
          <button disabled={page <= 1}
            onClick={() => setPage(page - 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">
            Anterior
          </button>
          <button disabled={page * 20 >= total}
            onClick={() => setPage(page + 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">
            Próxima
          </button>
        </span>
      </div>
    </div>
  );
}
