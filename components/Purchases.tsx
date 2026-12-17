"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";
import ReplenishmentReports from "@/components/ReplenishmentReports";

const STATUS_LABEL: Record<string, string> = {
  rascunho: "Rascunho", enviado: "Enviado", confirmado: "Confirmado",
  parcialmente_recebido: "Parcialmente recebido", recebido: "Recebido",
  cancelado: "Cancelado",
};
const STATUS_FILTERS = [
  { id: "", label: "Todos" },
  { id: "rascunho", label: "Rascunhos" },
  { id: "enviado", label: "Enviados" },
  { id: "confirmado", label: "Confirmados" },
  { id: "parcialmente_recebido", label: "Parciais" },
  { id: "recebido", label: "Recebidos" },
  { id: "cancelado", label: "Cancelados" },
];
const UNITS = ["g", "kg", "ml", "l", "un"];
const fmtQty = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR", { maximumFractionDigits: 6 });
const fmtBrl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const numOr = (v: any, fallback = 0) => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : fallback;
};
function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `compra-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
const emptyLine = () => ({
  supplierItemId: "", stockItemId: "", qty: "", unitCode: "kg",
  unitPrice: "",
});

export default function Purchases() {
  const [orders, setOrders] = useState<any[]>([]);
  const [receipts, setReceipts] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [stockItems, setStockItems] = useState<any[]>([]);
  const [supplierItems, setSupplierItems] = useState<any[]>([]);
  const [role, setRole] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [mode, setMode] = useState<"lista" | "pedido" | "receber" | "avulso">("lista");

  // Formulário de pedido (novo/editar rascunho).
  const [editingOrder, setEditingOrder] = useState<any | null>(null);
  const [orderForm, setOrderForm] = useState<any>({});
  const [orderLines, setOrderLines] = useState<any[]>([emptyLine()]);

  // Recebimento de pedido / compra avulsa.
  const [receiveOrder, setReceiveOrder] = useState<any | null>(null);
  const [receiveForm, setReceiveForm] = useState<any>({});
  const [receiveLines, setReceiveLines] = useState<any[]>([]);
  const [receiveKey, setReceiveKey] = useState(newKey());
  const [confirming, setConfirming] = useState(false);

  const [cancelTarget, setCancelTarget] = useState<any | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [reverseTarget, setReverseTarget] = useState<any | null>(null);
  const [reverseReason, setReverseReason] = useState("");

  const isAdmin = role === "owner" || role === "admin";
  const canWrite = role !== "" && role !== "viewer";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ q, page: "1", pageSize: "50" });
      if (statusFilter) params.set("status", statusFilter);
      const [orderList, receiptList, supplierList, itemList] =
        await Promise.all([
          api(`/api/purchases/orders?${params}`),
          api(`/api/purchases/receipts?page=1&pageSize=20`),
          api(`/api/suppliers?page=1&pageSize=100`),
          api(`/api/stock/items?page=1&pageSize=100&trackStock=true`),
        ]);
      setOrders(orderList.items);
      setRole(orderList.role ?? "");
      setReceipts(receiptList.items);
      setSuppliers(supplierList.items.filter((s: any) => s.is_active));
      setStockItems(itemList.items);
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [q, statusFilter]);
  useEffect(() => { load(); }, [load]);

  async function loadSupplierItems(supplierId: string) {
    if (!supplierId) { setSupplierItems([]); return; }
    try {
      const data = await api(`/api/suppliers/${supplierId}/items`);
      setSupplierItems(data.items);
    } catch { setSupplierItems([]); }
  }

  function flash(text: string) { setMsg(text); setErr(""); }
  function fail(e: any) { setErr(e.message || "Erro inesperado."); setMsg(""); }

  // ---------------------------------------------------------- pedido
  function startNewOrder() {
    setEditingOrder(null);
    setOrderForm({ supplierId: "", freightAmount: "", discountAmount: "",
      otherCostsAmount: "", expectedDeliveryDate: "", paymentTerms: "",
      notes: "" });
    setOrderLines([emptyLine()]);
    setSupplierItems([]);
    setMode("pedido"); setConfirming(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function startEditOrder(order: any) {
    setEditingOrder(order);
    setOrderForm({
      supplierId: order.supplierId, freightAmount: order.freightAmount,
      discountAmount: order.discountAmount,
      otherCostsAmount: order.otherCostsAmount,
      expectedDeliveryDate: order.expectedDeliveryDate ?? "",
      paymentTerms: order.paymentTerms ?? "", notes: order.notes ?? "",
    });
    setOrderLines(order.items.map((i: any) => ({
      supplierItemId: i.supplierItemId ?? "", stockItemId: i.stockItemId,
      qty: i.orderedQty, unitCode: i.purchaseUnitCode,
      unitPrice: i.unitPrice,
    })));
    loadSupplierItems(order.supplierId);
    setMode("pedido");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function setOrderLine(index: number, patch: any) {
    setOrderLines((lines) => lines.map((l, i) =>
      i === index ? { ...l, ...patch } : l));
  }
  function pickSupplierItem(index: number, supplierItemId: string) {
    const link = supplierItems.find((i) => i.id === supplierItemId);
    if (!link) { setOrderLine(index, { supplierItemId: "" }); return; }
    setOrderLine(index, {
      supplierItemId,
      stockItemId: link.stock_item_id,
      qty: link.purchase_qty,
      unitCode: link.purchase_unit_code,
      unitPrice: link.purchase_qty
        ? Math.round((link.purchase_price / link.purchase_qty) * 1e6) / 1e6
        : "",
    });
  }
  const orderPreview = useMemo(() => {
    const subtotal = orderLines.reduce(
      (s, l) => s + numOr(l.qty) * numOr(l.unitPrice), 0);
    const total = subtotal + numOr(orderForm.freightAmount)
      + numOr(orderForm.otherCostsAmount) - numOr(orderForm.discountAmount);
    return { subtotal, total };
  }, [orderLines, orderForm]);

  async function submitOrder(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const payload = {
        supplierId: orderForm.supplierId,
        expectedDeliveryDate: orderForm.expectedDeliveryDate || null,
        paymentTerms: orderForm.paymentTerms || null,
        freightAmount: numOr(orderForm.freightAmount),
        discountAmount: numOr(orderForm.discountAmount),
        otherCostsAmount: numOr(orderForm.otherCostsAmount),
        notes: orderForm.notes || null,
        items: orderLines.map((l) => ({
          stockItemId: l.stockItemId,
          supplierItemId: l.supplierItemId || null,
          orderedQty: numOr(l.qty),
          purchaseUnitCode: l.unitCode,
          unitPrice: numOr(l.unitPrice),
        })),
      };
      const saved = editingOrder
        ? await api(`/api/purchases/orders/${editingOrder.id}`,
            { method: "PUT", body: JSON.stringify(payload) })
        : await api(`/api/purchases/orders`,
            { method: "POST", body: JSON.stringify(payload) });
      flash(`Pedido nº ${saved.orderNumber} salvo em rascunho (${saved.totalFormatted}). Envie/confirme para poder receber.`);
      setMode("lista");
      await load();
    } catch (e: any) { fail(e); }
    setBusy(false);
  }

  async function transition(order: any, action: string) {
    setBusy(true);
    try {
      const updated = await api(
        `/api/purchases/orders/${order.id}/transition`,
        { method: "POST", body: JSON.stringify({ action }) });
      flash(`Pedido nº ${updated.orderNumber} ${STATUS_LABEL[updated.status].toLowerCase()}.`);
      await load();
    } catch (e: any) { fail(e); }
    setBusy(false);
  }

  async function submitCancel() {
    if (!cancelTarget) return;
    setBusy(true);
    try {
      const updated = await api(
        `/api/purchases/orders/${cancelTarget.id}/cancel`,
        { method: "POST", body: JSON.stringify({ reason: cancelReason }) });
      flash(`Pedido nº ${updated.orderNumber} cancelado (restante cancelado com motivo).`);
      setCancelTarget(null); setCancelReason("");
      await load();
    } catch (e: any) { fail(e); }
    setBusy(false);
  }

  // ----------------------------------------------------- recebimento
  function startReceive(order: any) {
    setReceiveOrder(order);
    setReceiveForm({
      documentNumber: "", notes: "",
      freightAmount: order.receiptsCount === 0 ? order.freightAmount : 0,
      discountAmount: order.receiptsCount === 0 ? order.discountAmount : 0,
      otherCostsAmount: order.receiptsCount === 0
        ? order.otherCostsAmount : 0,
    });
    setReceiveLines(order.items
      .filter((i: any) => i.remainingQty > 0)
      .map((i: any) => ({
        purchaseOrderItemId: i.id, itemName: i.itemName,
        remainingQty: i.remainingQty, purchaseUnitCode: i.purchaseUnitCode,
        lotTracking: i.lotTracking,
        acceptedQty: i.remainingQty, rejectedQty: 0,
        rejectionReason: "", unitPrice: i.unitPrice,
        lotCode: "", expiresAt: "",
      })));
    setReceiveKey(newKey());
    setConfirming(false);
    setMode("receber");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function startAvulso() {
    setReceiveOrder(null);
    setReceiveForm({ supplierId: "", reason: "", documentNumber: "",
      notes: "", freightAmount: "", discountAmount: "",
      otherCostsAmount: "" });
    setReceiveLines([{ ...emptyLine(), acceptedQty: "", rejectedQty: 0,
      rejectionReason: "", lotCode: "", expiresAt: "" }]);
    setSupplierItems([]);
    setReceiveKey(newKey());
    setConfirming(false);
    setMode("avulso");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function setReceiveLine(index: number, patch: any) {
    setReceiveLines((lines) => lines.map((l, i) =>
      i === index ? { ...l, ...patch } : l));
    setConfirming(false);
  }
  const receivePreview = useMemo(() => {
    const subtotal = receiveLines.reduce(
      (s, l) => s + numOr(l.acceptedQty) * numOr(l.unitPrice), 0);
    const total = subtotal + numOr(receiveForm.freightAmount)
      + numOr(receiveForm.otherCostsAmount)
      - numOr(receiveForm.discountAmount);
    return { subtotal, total };
  }, [receiveLines, receiveForm]);

  async function submitReceipt() {
    setBusy(true);
    try {
      const payload = receiveOrder ? {
        idempotencyKey: receiveKey,
        purchaseOrderId: receiveOrder.id,
        documentNumber: receiveForm.documentNumber || null,
        notes: receiveForm.notes || null,
        freightAmount: numOr(receiveForm.freightAmount),
        discountAmount: numOr(receiveForm.discountAmount),
        otherCostsAmount: numOr(receiveForm.otherCostsAmount),
        items: receiveLines.map((l) => ({
          purchaseOrderItemId: l.purchaseOrderItemId,
          acceptedQty: numOr(l.acceptedQty),
          rejectedQty: numOr(l.rejectedQty),
          rejectionReason: l.rejectionReason || null,
          unitPrice: numOr(l.unitPrice),
          lotCode: l.lotCode || null,
          expiresAt: l.expiresAt || null,
        })),
      } : {
        idempotencyKey: receiveKey,
        supplierId: receiveForm.supplierId,
        reason: receiveForm.reason,
        documentNumber: receiveForm.documentNumber || null,
        notes: receiveForm.notes || null,
        freightAmount: numOr(receiveForm.freightAmount),
        discountAmount: numOr(receiveForm.discountAmount),
        otherCostsAmount: numOr(receiveForm.otherCostsAmount),
        items: receiveLines.map((l) => ({
          stockItemId: l.stockItemId,
          supplierItemId: l.supplierItemId || null,
          acceptedQty: numOr(l.acceptedQty),
          rejectedQty: numOr(l.rejectedQty),
          rejectionReason: l.rejectionReason || null,
          purchaseUnitCode: l.unitCode,
          unitPrice: numOr(l.unitPrice),
          lotCode: l.lotCode || null,
          expiresAt: l.expiresAt || null,
        })),
      };
      const saved = await api(`/api/purchases/receipts`,
        { method: "POST", body: JSON.stringify(payload) });
      flash(`Recebimento postado (${saved.totalFormatted})${saved.pricingReviewsCreated ? ` · ${saved.pricingReviewsCreated} revisão(ões) de precificação gerada(s), preço de venda intacto` : ""}. Estoque e custo médio atualizados.`);
      setMode("lista");
      await load();
    } catch (e: any) { fail(e); }
    setBusy(false);
  }

  async function submitReverse() {
    if (!reverseTarget) return;
    setBusy(true);
    try {
      await api(`/api/purchases/receipts/${reverseTarget.id}/reverse`, {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: newKey(), reasonCode: "erro_conferencia",
          reasonNotes: reverseReason,
        }),
      });
      flash("Recebimento estornado: estoque, pedido e custo médio recalculados; o recebimento continua registrado.");
      setReverseTarget(null); setReverseReason("");
      await load();
    } catch (e: any) { fail(e); }
    setBusy(false);
  }

  const supplierName = (id: string) =>
    suppliers.find((s) => s.id === id)?.name ?? "";

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">GESTCONFEITA · NÚCLEO OPERACIONAL</p>
        <h1 className="text-3xl font-bold">Compras</h1>
        <p className="text-sm opacity-70">
          Ambiente privado de desenvolvimento — Fase 4 completa (compras e
          recebimentos). Pedido só vira estoque no recebimento conferido;
          frete/desconto são rateados no custo e o preço de venda nunca
          muda sozinho. Pagamento não gera conta a pagar nesta fase.
        </p>
      </header>
      <ModuleNav active="purchases" />

      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      {mode === "lista" && (
        <>
          {canWrite && (
            <div className="mb-4 flex flex-wrap gap-2">
              <button onClick={startNewOrder}
                className="rounded-full bg-[#c47b3a] px-5 py-3 font-bold text-white">
                Novo pedido de compra
              </button>
              <button onClick={startAvulso}
                className="rounded-full border border-[#e5d5c3] bg-white px-5 py-3 font-semibold">
                Compra avulsa (sem pedido)
              </button>
            </div>
          )}
          <div className="mb-3 flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label="Status do pedido">
            {STATUS_FILTERS.map((f) => (
              <button key={f.id} onClick={() => setStatusFilter(f.id)}
                className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${statusFilter === f.id ? "bg-[#3b2416] text-[#fff8ef]" : "border border-[#e5d5c3] bg-white"}`}>
                {f.label}
              </button>
            ))}
          </div>
          <input aria-label="Buscar pedido" className={`${inputCls} mb-4`}
            placeholder="Buscar por fornecedor ou número do pedido…"
            value={q} onChange={(e) => setQ(e.target.value)} />

          {cancelTarget && (
            <section className="mb-4 rounded-3xl border border-red-200 bg-red-50 p-4" aria-label="Cancelar pedido">
              <h2 className="font-bold">
                Cancelar pedido nº {cancelTarget.orderNumber}
                {cancelTarget.receiptsCount > 0
                  ? " (cancela o saldo restante; o já recebido fica)" : ""}
              </h2>
              <label className={labelCls}>Motivo do cancelamento</label>
              <input className={inputCls} value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Ex.: fornecedor atrasou o restante" />
              <div className="mt-3 flex gap-2">
                <button disabled={busy || cancelReason.trim().length < 3}
                  onClick={submitCancel}
                  className="rounded-full bg-red-700 px-5 py-2.5 font-bold text-white disabled:opacity-40">
                  Confirmar cancelamento
                </button>
                <button onClick={() => setCancelTarget(null)}
                  className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </section>
          )}

          {loading ? <p>Carregando…</p> : orders.length === 0 ? (
            <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
              <p className="font-semibold">Nenhum pedido aqui ainda.</p>
              <p className="text-sm opacity-70">
                Crie um pedido de compra ou registre uma compra avulsa.
              </p>
            </div>
          ) : (
            <ul className="grid gap-3">
              {orders.map((order) => (
                <li key={order.id} className="rounded-3xl bg-white p-4 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-bold">
                        Pedido nº {order.orderNumber} · {order.supplierName}
                      </p>
                      <p className="text-sm opacity-75">
                        {STATUS_LABEL[order.status]} · total {order.totalFormatted}
                        {order.expectedDeliveryDate
                          ? ` · previsão ${order.expectedDeliveryDate}` : ""}
                        {order.paymentTerms
                          ? ` · condições: ${order.paymentTerms}` : ""}
                      </p>
                    </div>
                    <span className="rounded-full bg-[#fff8ef] px-3 py-1 text-xs font-bold">
                      {STATUS_LABEL[order.status]}
                    </span>
                  </div>
                  <ul className="mt-2 grid gap-1 text-sm">
                    {order.items.map((i: any) => (
                      <li key={i.id}>
                        {i.itemName}: pedido {i.orderedQtyFormatted} {i.purchaseUnitCode}
                        {" "}· recebido {i.receivedQtyFormatted}
                        {i.cancelledQty > 0
                          ? ` · cancelado ${fmtQty(i.cancelledQty)}` : ""}
                        {" "}· restante {i.remainingQtyFormatted}
                        {" "}· {i.lineTotalFormatted}
                        {i.packageQty
                          ? ` · embalagem ${fmtQty(i.packageQty)} ${i.packageUnitCode}` : ""}
                      </li>
                    ))}
                  </ul>
                  {order.cancelReason && (
                    <p className="mt-1 text-sm text-red-800">
                      Cancelado: {order.cancelReason}
                    </p>
                  )}
                  {canWrite && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {order.status === "rascunho" && (
                        <>
                          <button onClick={() => startEditOrder(order)}
                            className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
                            Editar rascunho
                          </button>
                          <button disabled={busy}
                            onClick={() => transition(order, "enviar")}
                            className="rounded-full bg-[#c47b3a] px-4 py-2 text-sm font-bold text-white">
                            Enviar
                          </button>
                        </>
                      )}
                      {order.status === "enviado" && (
                        <button disabled={busy}
                          onClick={() => transition(order, "confirmar")}
                          className="rounded-full bg-[#c47b3a] px-4 py-2 text-sm font-bold text-white">
                          Confirmar
                        </button>
                      )}
                      {["enviado", "confirmado", "parcialmente_recebido"]
                        .includes(order.status) && (
                        <button onClick={() => startReceive(order)}
                          className="rounded-full bg-green-700 px-4 py-2 text-sm font-bold text-white">
                          Receber
                        </button>
                      )}
                      {!["recebido", "cancelado"].includes(order.status)
                        && (order.receiptsCount === 0 || isAdmin) && (
                        <button onClick={() => {
                            setCancelTarget(order); setCancelReason("");
                          }}
                          className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800">
                          Cancelar{order.receiptsCount > 0 ? " restante" : ""}
                        </button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}

          <h2 className="mb-3 mt-8 text-lg font-bold">Recebimentos recentes</h2>
          {reverseTarget && (
            <section className="mb-4 rounded-3xl border border-red-200 bg-red-50 p-4" aria-label="Estornar recebimento">
              <h3 className="font-bold">
                Estornar recebimento de {reverseTarget.supplierName}
                {" "}({reverseTarget.totalFormatted})
              </h3>
              <p className="text-sm opacity-80">
                O estoque sai dos mesmos lotes pelo mesmo custo; pedido e
                custo médio são recalculados e o recebimento continua
                registrado. Se o lote já foi consumido, o estorno é
                bloqueado com explicação.
              </p>
              <label className={labelCls}>Motivo do estorno</label>
              <input className={inputCls} value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                placeholder="Ex.: quantidade conferida errada" />
              <div className="mt-3 flex gap-2">
                <button disabled={busy || reverseReason.trim().length < 3}
                  onClick={submitReverse}
                  className="rounded-full bg-red-700 px-5 py-2.5 font-bold text-white disabled:opacity-40">
                  Confirmar estorno
                </button>
                <button onClick={() => setReverseTarget(null)}
                  className="rounded-full border border-[#e5d5c3] bg-white px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </section>
          )}
          {receipts.length === 0 ? (
            <p className="text-sm opacity-70">Nenhum recebimento ainda.</p>
          ) : (
            <ul className="grid gap-3">
              {receipts.map((r) => (
                <li key={r.id} className="rounded-3xl bg-white p-4 shadow-sm">
                  <p className="font-bold">
                    {r.supplierName}
                    {r.purchaseOrderNumber
                      ? ` · pedido nº ${r.purchaseOrderNumber}` : " · avulso"}
                    {" "}· {r.totalFormatted}
                    {r.status === "estornado" ? " · ESTORNADO" : ""}
                  </p>
                  <p className="text-sm opacity-75">
                    {new Date(r.receivedAt).toLocaleString("pt-BR")}
                    {r.documentNumber ? ` · documento ${r.documentNumber}` : ""}
                    {r.reason ? ` · motivo: ${r.reason}` : ""}
                    {" "}· itens {r.subtotalFormatted} + frete {r.freightFormatted}
                    {" "}+ outros {r.otherCostsFormatted} − desconto {r.discountFormatted}
                  </p>
                  {r.finance?.entries?.length > 0 && (
                    <p className="mt-2 rounded-xl bg-[#fff8ef] px-3 py-2 text-sm">
                      <strong>Financeiro:</strong>{" "}
                      {r.finance.entries.map((e: any) => (
                        `${e.role === "compra_credito"
                          ? "crédito do fornecedor"
                          : "título a pagar"} `
                        + `${(e.amountCents / 100).toLocaleString(
                          "pt-BR", { style: "currency",
                            currency: "BRL" })}`
                        + ` · aberto ${(e.openCents / 100)
                          .toLocaleString("pt-BR", {
                            style: "currency", currency: "BRL" })}`
                        + ` · vence ${e.dueDate?.split("-")
                          .reverse().join("/")}`
                        + ` · ${e.status}`
                      )).join(" · ")}
                      <span className="block text-xs opacity-70">
                        Contra estoque, não despesa. Pagamento ao
                        fornecedor baixa no Financeiro.
                      </span>
                    </p>)}
                  <ul className="mt-2 grid gap-1 text-sm">
                    {r.items.map((i: any) => (
                      <li key={i.id}>
                        {i.itemName}: aceito {i.acceptedQtyFormatted} {i.purchaseUnitCode}
                        {i.rejectedQty > 0
                          ? ` · recusado ${i.rejectedQtyFormatted} (${i.rejectionReason})` : ""}
                        {i.lotCode ? ` · lote ${i.lotCode}` : ""}
                        {i.expiresAt ? ` · validade ${i.expiresAt}` : ""}
                        {" "}· custo {i.acquisitionTotalFormatted}
                        {" "}({i.acquisitionUnitCostFormatted}/{i.baseUnitCode} com rateio)
                      </li>
                    ))}
                  </ul>
                  {isAdmin && r.status === "postado" && (
                    <button onClick={() => {
                        setReverseTarget(r); setReverseReason("");
                      }}
                      className="mt-3 rounded-full border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800">
                      Estornar recebimento
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {mode === "pedido" && (
        <form onSubmit={submitOrder}
          className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h2 className="mb-4 text-lg font-bold">
            {editingOrder
              ? `Editar rascunho nº ${editingOrder.orderNumber}`
              : "Novo pedido de compra"}
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Fornecedor</label>
              <select required className={inputCls}
                value={orderForm.supplierId ?? ""}
                disabled={!!editingOrder}
                onChange={(e) => {
                  const supplierId = e.target.value;
                  const supplier = suppliers.find((s) => s.id === supplierId);
                  setOrderForm((f: any) => ({
                    ...f, supplierId,
                    paymentTerms: supplier?.payment_terms ?? f.paymentTerms,
                    freightAmount: supplier?.delivery_fee ?? f.freightAmount,
                  }));
                  loadSupplierItems(supplierId);
                }}>
                <option value="">Selecione…</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Previsão de entrega</label>
              <input type="date" className={inputCls}
                value={orderForm.expectedDeliveryDate ?? ""}
                onChange={(e) => setOrderForm((f: any) =>
                  ({ ...f, expectedDeliveryDate: e.target.value }))} />
            </div>
            <div>
              <label className={labelCls}>Condições de pagamento (informação)</label>
              <input className={inputCls} value={orderForm.paymentTerms ?? ""}
                onChange={(e) => setOrderForm((f: any) =>
                  ({ ...f, paymentTerms: e.target.value }))}
                placeholder="Ex.: 30 dias" />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className={labelCls}>Frete (R$)</label>
                <input type="number" step="any" min="0" className={inputCls}
                  value={orderForm.freightAmount ?? ""}
                  onChange={(e) => setOrderForm((f: any) =>
                    ({ ...f, freightAmount: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls}>Desconto (R$)</label>
                <input type="number" step="any" min="0" className={inputCls}
                  value={orderForm.discountAmount ?? ""}
                  onChange={(e) => setOrderForm((f: any) =>
                    ({ ...f, discountAmount: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls}>Outros (R$)</label>
                <input type="number" step="any" min="0" className={inputCls}
                  value={orderForm.otherCostsAmount ?? ""}
                  onChange={(e) => setOrderForm((f: any) =>
                    ({ ...f, otherCostsAmount: e.target.value }))} />
              </div>
            </div>
          </div>

          <h3 className="mb-2 mt-6 font-bold">Itens</h3>
          <div className="grid gap-4">
            {orderLines.map((line, index) => (
              <div key={index} className="rounded-2xl bg-[#fff8ef] p-3">
                {supplierItems.length > 0 && (
                  <div className="mb-2">
                    <label className={labelCls}>
                      Embalagem do fornecedor (preenche item/preço)
                    </label>
                    <select className={inputCls}
                      value={line.supplierItemId ?? ""}
                      onChange={(e) => pickSupplierItem(index, e.target.value)}>
                      <option value="">Sem embalagem de referência</option>
                      {supplierItems.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.item_name} · {fmtQty(i.purchase_qty)} {i.purchase_unit_code}
                          {" "}· {fmtBrl(i.purchase_price)}
                          {i.supplier_sku ? ` · SKU ${i.supplier_sku}` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="grid gap-2 sm:grid-cols-4">
                  <div className="sm:col-span-2">
                    <label className={labelCls}>Item de estoque</label>
                    <select required className={inputCls}
                      value={line.stockItemId ?? ""}
                      onChange={(e) => setOrderLine(index,
                        { stockItemId: e.target.value, supplierItemId: "" })}>
                      <option value="">Selecione…</option>
                      {stockItems.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.name} (base {i.baseUnitCode})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className={labelCls}>Qtd. pedida</label>
                      <input required type="number" step="any" min="0"
                        className={inputCls} value={line.qty ?? ""}
                        onChange={(e) => setOrderLine(index,
                          { qty: e.target.value })} />
                    </div>
                    <div>
                      <label className={labelCls}>Unidade</label>
                      <select className={inputCls} value={line.unitCode}
                        onChange={(e) => setOrderLine(index,
                          { unitCode: e.target.value })}>
                        {UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>Preço por {line.unitCode} (R$)</label>
                    <input required type="number" step="any" min="0"
                      className={inputCls} value={line.unitPrice ?? ""}
                      onChange={(e) => setOrderLine(index,
                        { unitPrice: e.target.value })} />
                  </div>
                </div>
                {orderLines.length > 1 && (
                  <button type="button"
                    onClick={() => setOrderLines(
                      orderLines.filter((_, i) => i !== index))}
                    className="mt-2 text-sm font-semibold text-red-800">
                    Remover item
                  </button>
                )}
              </div>
            ))}
          </div>
          <button type="button"
            onClick={() => setOrderLines([...orderLines, emptyLine()])}
            className="mt-3 rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold">
            + Adicionar item
          </button>
          <p className="mt-4 rounded-2xl bg-[#fff8ef] p-3 text-sm">
            Prévia: itens {fmtBrl(orderPreview.subtotal)} · total{" "}
            <strong>{fmtBrl(orderPreview.total)}</strong>
            {" "}(o servidor recalcula os totais ao salvar)
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button disabled={busy} type="submit"
              className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white disabled:opacity-40">
              Salvar rascunho
            </button>
            <button type="button" onClick={() => setMode("lista")}
              className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">
              Voltar
            </button>
          </div>
        </form>
      )}

      {(mode === "receber" || mode === "avulso") && (
        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6"
          aria-label="Recebimento">
          <h2 className="mb-1 text-lg font-bold">
            {receiveOrder
              ? `Receber pedido nº ${receiveOrder.orderNumber} · ${receiveOrder.supplierName}`
              : "Compra avulsa (sem pedido)"}
          </h2>
          <p className="mb-4 text-sm opacity-75">
            Confira aceito/recusado por item: recusado fica fora do estoque
            e do custo, com motivo. Frete/desconto/outros desta entrega são
            rateados proporcionalmente ao valor aceito.
          </p>
          {mode === "avulso" && (
            <div className="mb-4 grid gap-4 sm:grid-cols-2">
              <div>
                <label className={labelCls}>Fornecedor</label>
                <select required className={inputCls}
                  value={receiveForm.supplierId ?? ""}
                  onChange={(e) => {
                    setReceiveForm((f: any) =>
                      ({ ...f, supplierId: e.target.value }));
                    loadSupplierItems(e.target.value);
                  }}>
                  <option value="">Selecione…</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Motivo da compra avulsa</label>
                <input required className={inputCls}
                  value={receiveForm.reason ?? ""}
                  onChange={(e) => setReceiveForm((f: any) =>
                    ({ ...f, reason: e.target.value }))}
                  placeholder="Ex.: compra urgente sem pedido" />
              </div>
            </div>
          )}
          <div className="grid gap-4">
            {receiveLines.map((line, index) => (
              <div key={index} className="rounded-2xl bg-[#fff8ef] p-3">
                {mode === "receber" ? (
                  <p className="mb-2 font-semibold">
                    {line.itemName} · restante {fmtQty(line.remainingQty)}{" "}
                    {line.purchaseUnitCode}
                    {line.lotTracking === "obrigatorio"
                      ? " · lote e validade obrigatórios" : ""}
                  </p>
                ) : (
                  <div className="mb-2 grid gap-2 sm:grid-cols-2">
                    <div>
                      <label className={labelCls}>Item de estoque</label>
                      <select required className={inputCls}
                        value={line.stockItemId ?? ""}
                        onChange={(e) => setReceiveLine(index,
                          { stockItemId: e.target.value })}>
                        <option value="">Selecione…</option>
                        {stockItems.map((i) => (
                          <option key={i.id} value={i.id}>
                            {i.name} (base {i.baseUnitCode})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className={labelCls}>Unidade de compra</label>
                        <select className={inputCls} value={line.unitCode}
                          onChange={(e) => setReceiveLine(index,
                            { unitCode: e.target.value })}>
                          {UNITS.map((u) =>
                            <option key={u} value={u}>{u}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className={labelCls}>
                          Preço por {line.unitCode} (R$)
                        </label>
                        <input required type="number" step="any" min="0"
                          className={inputCls} value={line.unitPrice ?? ""}
                          onChange={(e) => setReceiveLine(index,
                            { unitPrice: e.target.value })} />
                      </div>
                    </div>
                  </div>
                )}
                <div className="grid gap-2 sm:grid-cols-4">
                  <div>
                    <label className={labelCls}>
                      Aceito ({mode === "receber"
                        ? line.purchaseUnitCode : line.unitCode})
                    </label>
                    <input type="number" step="any" min="0" className={inputCls}
                      value={line.acceptedQty ?? ""}
                      onChange={(e) => setReceiveLine(index,
                        { acceptedQty: e.target.value })} />
                  </div>
                  <div>
                    <label className={labelCls}>Recusado</label>
                    <input type="number" step="any" min="0" className={inputCls}
                      value={line.rejectedQty ?? ""}
                      onChange={(e) => setReceiveLine(index,
                        { rejectedQty: e.target.value })} />
                  </div>
                  {mode === "receber" && (
                    <div>
                      <label className={labelCls}>
                        Preço real por {line.purchaseUnitCode} (R$)
                      </label>
                      <input type="number" step="any" min="0"
                        className={inputCls} value={line.unitPrice ?? ""}
                        onChange={(e) => setReceiveLine(index,
                          { unitPrice: e.target.value })} />
                    </div>
                  )}
                  <div>
                    <label className={labelCls}>Código do lote</label>
                    <input className={inputCls} value={line.lotCode ?? ""}
                      onChange={(e) => setReceiveLine(index,
                        { lotCode: e.target.value })}
                      placeholder="Ex.: L2026-12" />
                  </div>
                  <div>
                    <label className={labelCls}>Validade</label>
                    <input type="date" className={inputCls}
                      value={line.expiresAt ?? ""}
                      onChange={(e) => setReceiveLine(index,
                        { expiresAt: e.target.value })} />
                  </div>
                </div>
                {numOr(line.rejectedQty) > 0 && (
                  <div className="mt-2">
                    <label className={labelCls}>Motivo da recusa</label>
                    <input required className={inputCls}
                      value={line.rejectionReason ?? ""}
                      onChange={(e) => setReceiveLine(index,
                        { rejectionReason: e.target.value })}
                      placeholder="Ex.: embalagem avariada" />
                  </div>
                )}
                {mode === "avulso" && receiveLines.length > 1 && (
                  <button type="button"
                    onClick={() => setReceiveLines(
                      receiveLines.filter((_, i) => i !== index))}
                    className="mt-2 text-sm font-semibold text-red-800">
                    Remover item
                  </button>
                )}
              </div>
            ))}
          </div>
          {mode === "avulso" && (
            <button type="button"
              onClick={() => setReceiveLines([...receiveLines,
                { ...emptyLine(), acceptedQty: "", rejectedQty: 0,
                  rejectionReason: "", lotCode: "", expiresAt: "" }])}
              className="mt-3 rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold">
              + Adicionar item
            </button>
          )}
          <div className="mt-4 grid gap-4 sm:grid-cols-3">
            <div>
              <label className={labelCls}>Frete desta entrega (R$)</label>
              <input type="number" step="any" min="0" className={inputCls}
                value={receiveForm.freightAmount ?? ""}
                onChange={(e) => {
                  setReceiveForm((f: any) =>
                    ({ ...f, freightAmount: e.target.value }));
                  setConfirming(false);
                }} />
            </div>
            <div>
              <label className={labelCls}>Desconto (R$)</label>
              <input type="number" step="any" min="0" className={inputCls}
                value={receiveForm.discountAmount ?? ""}
                onChange={(e) => {
                  setReceiveForm((f: any) =>
                    ({ ...f, discountAmount: e.target.value }));
                  setConfirming(false);
                }} />
            </div>
            <div>
              <label className={labelCls}>Outros custos (R$)</label>
              <input type="number" step="any" min="0" className={inputCls}
                value={receiveForm.otherCostsAmount ?? ""}
                onChange={(e) => {
                  setReceiveForm((f: any) =>
                    ({ ...f, otherCostsAmount: e.target.value }));
                  setConfirming(false);
                }} />
            </div>
            <div>
              <label className={labelCls}>Documento/nota (opcional)</label>
              <input className={inputCls}
                value={receiveForm.documentNumber ?? ""}
                onChange={(e) => setReceiveForm((f: any) =>
                  ({ ...f, documentNumber: e.target.value }))}
                placeholder="Ex.: NF-123" />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>Observações</label>
              <input className={inputCls} value={receiveForm.notes ?? ""}
                onChange={(e) => setReceiveForm((f: any) =>
                  ({ ...f, notes: e.target.value }))} />
            </div>
          </div>

          <div className="mt-4 rounded-2xl bg-[#fff8ef] p-3 text-sm">
            <p>
              <strong>Antes → depois:</strong>{" "}
              {receiveOrder
                ? receiveLines.map((l) =>
                    `${l.itemName}: restante ${fmtQty(l.remainingQty)} → ${fmtQty(Math.max(l.remainingQty - numOr(l.acceptedQty), 0))} ${l.purchaseUnitCode}`
                  ).join(" · ")
                : `compra avulsa de ${supplierName(receiveForm.supplierId) || "fornecedor"} entra direto no estoque`}
            </p>
            <p className="mt-1">
              Prévia: itens aceitos {fmtBrl(receivePreview.subtotal)} ·
              total com rateio <strong>{fmtBrl(receivePreview.total)}</strong>
              {" "}(servidor recalcula rateio, conversão e custo médio)
            </p>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            {!confirming ? (
              <button disabled={busy} onClick={() => setConfirming(true)}
                className="rounded-full bg-green-700 px-6 py-3 font-bold text-white disabled:opacity-40">
                Conferir recebimento
              </button>
            ) : (
              <button disabled={busy} onClick={submitReceipt}
                className="rounded-full bg-green-700 px-6 py-3 font-bold text-white disabled:opacity-40">
                Confirmar e postar no estoque
              </button>
            )}
            <button onClick={() => setMode("lista")}
              className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">
              Voltar
            </button>
          </div>
        </section>
      )}
      <ReplenishmentReports />
    </div>
  );
}
