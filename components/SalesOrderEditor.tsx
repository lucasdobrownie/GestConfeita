"use client";
import { useEffect, useMemo, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

/**
 * Editor único de orçamento/encomenda (Fase 5, etapa 2): cliente,
 * itens de catálogo/personalizados/adicionais, entrega, desconto e
 * totais. Totais aqui são prévia — o servidor recalcula em centavos e
 * congela preço/snapshots na emissão ou no pedido rápido.
 */
export const brl = (v: number | null | undefined) =>
  v === null || v === undefined
    ? "—"
    : v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

let keySeq = 0;
const newKey = () => `item-${Date.now()}-${++keySeq}`;
const emptyItem = (kind = "catalogo") => ({
  clientKey: newKey(), parentClientKey: "", itemKind: kind,
  productVariantId: "", flavorId: "", name: "", description: "",
  customization: "", notes: "", commercialUnit: "un", quantity: "1",
  unitPrice: "", priceDirty: false, manualPriceReason: "",
  discountAmount: "0", id: null as string | null,
});

function toLocalInput(iso: string | null | undefined) {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface EditorProps {
  /** create-quote | quick-order | edit | revise */
  mode: "create-quote" | "quick-order" | "edit" | "revise";
  document?: any | null;
  role: string;
  onSaved: (doc: any) => void;
  onCancel: () => void;
}

export default function SalesOrderEditor(props: EditorProps) {
  const doc = props.document;
  const [customers, setCustomers] = useState<any[]>([]);
  const [variants, setVariants] = useState<any[]>([]);
  const [settings, setSettings] = useState<any | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [idemKey] = useState(() =>
    globalThis.crypto?.randomUUID?.() ?? `editor-${Date.now()}`);
  const [renewValidity, setRenewValidity] = useState(false);

  const [form, setForm] = useState<any>(() => ({
    customerId: doc?.customerId ?? "",
    fulfillment: doc?.fulfillment ?? "retirada",
    scheduledStartAt: toLocalInput(doc?.scheduledStartAt),
    scheduledEndAt: toLocalInput(doc?.scheduledEndAt),
    customerAddressId: doc?.customerAddressId ?? "",
    orderDiscountType: doc?.orderDiscountType ?? "valor",
    orderDiscountValue: String(doc?.orderDiscountValue ?? 0),
    orderDiscountReason: doc?.orderDiscountReason ?? "",
    deliveryFee: doc ? String(doc.deliveryFeeAmount) : "",
    depositMode: doc && doc.depositRequiredPct === null
      ? "valor" : "percentual",
    depositRequiredPct: String(doc?.depositRequiredPct ?? ""),
    depositRequiredAmount: doc && doc.depositRequiredPct === null
      ? String(doc.depositRequiredAmount) : "",
    validityDays: doc?.validityDays ? String(doc.validityDays) : "",
    notes: doc?.notes ?? "", internalNotes: doc?.internalNotes ?? "",
    terms: doc?.termsSnapshot ?? "", changeReason: "",
  }));
  const [items, setItems] = useState<any[]>(() => {
    if (!doc?.items?.length) return [emptyItem()];
    const keyById = new Map<string, string>();
    const mapped = doc.items.map((i: any) => {
      const clientKey = newKey();
      keyById.set(i.id, clientKey);
      return {
        clientKey, parentClientKey: "", itemKind: i.itemKind,
        productVariantId: i.productVariantId ?? "",
        flavorId: i.flavorId ?? "",
        name: i.productVariantId ? "" : i.name,
        description: i.description ?? "",
        customization: i.customization ?? "", notes: i.notes ?? "",
        commercialUnit: i.commercialUnit, quantity: String(i.quantity),
        unitPrice: i.unitPrice === null ? "" : String(i.unitPrice),
        priceDirty: false,
        manualPriceReason: i.manualPriceReason ?? "",
        discountAmount: String(i.discountAmount), id: i.id,
        parentItemId: i.parentItemId,
      };
    });
    for (const item of mapped) {
      if (item.parentItemId) {
        item.parentClientKey = keyById.get(item.parentItemId) ?? "";
      }
    }
    return mapped;
  });

  useEffect(() => {
    api("/api/customers?pageSize=100").then((d) => setCustomers(d.items))
      .catch((e) => setErr(e.message));
    api("/api/products?pageSize=100").then((d) => {
      const list: any[] = [];
      for (const p of d.items) {
        for (const v of p.variants ?? []) {
          if (v.is_active === false) continue;
          list.push({
            id: v.id, productId: p.id, productName: p.name,
            variantName: v.name, price: v.price_override,
            flavors: p.flavors ?? [],
          });
        }
      }
      setVariants(list);
    }).catch((e) => setErr(e.message));
    api("/api/sales/settings").then((d) => setSettings(d.settings))
      .catch(() => {});
  }, []);

  const set = (k: string, v: any) =>
    setForm((f: any) => ({ ...f, [k]: v }));
  const setItem = (idx: number, patch: any) =>
    setItems((list) => list.map((i, j) =>
      j === idx ? { ...i, ...patch } : i));

  const variantOf = (id: string) => variants.find((v) => v.id === id);
  const effectivePrice = (item: any): number | null => {
    if (item.priceDirty || !item.productVariantId) {
      return item.unitPrice === "" ? null : Number(item.unitPrice);
    }
    if (item.id && item.unitPrice !== "") return Number(item.unitPrice);
    const v = variantOf(item.productVariantId);
    return v?.price ?? null;
  };

  const preview = useMemo(() => {
    let subtotal = 0; let itemDiscount = 0; let unpriced = false;
    for (const item of items) {
      const price = effectivePrice(item);
      if (price === null) { unpriced = true; continue; }
      subtotal += Math.round(Number(item.quantity || 0) * price * 100);
      itemDiscount += Math.round(Number(item.discountAmount || 0) * 100);
    }
    const base = subtotal - itemDiscount;
    const discountValue = Number(form.orderDiscountValue || 0);
    const orderDiscount = form.orderDiscountType === "percentual"
      ? Math.round(base * discountValue / 100)
      : Math.round(discountValue * 100);
    const fee = form.fulfillment === "entrega"
      ? Math.round(Number(form.deliveryFee === ""
        ? (settings?.defaultDeliveryFee ?? 0) : form.deliveryFee) * 100)
      : 0;
    return {
      subtotal: subtotal / 100, itemDiscount: itemDiscount / 100,
      orderDiscount: orderDiscount / 100, fee: fee / 100,
      total: (base - orderDiscount + fee) / 100, unpriced,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, form, variants, settings]);

  function buildPayload() {
    return {
      mode: props.mode === "quick-order" ? "pedido_rapido" : "orcamento",
      customerId: form.customerId,
      fulfillment: form.fulfillment,
      scheduledStartAt: form.scheduledStartAt
        ? new Date(form.scheduledStartAt).toISOString() : null,
      scheduledEndAt: form.scheduledEndAt
        ? new Date(form.scheduledEndAt).toISOString() : null,
      customerAddressId: form.customerAddressId || null,
      items: items.map((item) => {
        const catalog = Boolean(item.productVariantId);
        const payload: any = {
          clientKey: item.clientKey,
          parentClientKey: item.parentClientKey || null,
          id: item.id ?? undefined,
          itemKind: item.itemKind,
          productVariantId: item.productVariantId || null,
          flavorId: item.flavorId || null,
          name: catalog ? null : (item.name || null),
          description: item.description || item.name || null,
          customization: item.customization || null,
          notes: item.notes || null,
          commercialUnit: item.commercialUnit || "un",
          quantity: Number(item.quantity),
          discountAmount: Number(item.discountAmount || 0),
        };
        if (!catalog) {
          payload.unitPrice = Number(item.unitPrice);
          payload.priceSource = "manual";
        } else if (item.priceDirty) {
          payload.unitPrice = Number(item.unitPrice);
          payload.priceSource = "manual";
          payload.manualPriceReason = item.manualPriceReason || null;
        } else if (item.id) {
          payload.priceSource = "orcamento";
          payload.unitPrice = item.unitPrice === ""
            ? null : Number(item.unitPrice);
        }
        return payload;
      }),
      orderDiscountType: form.orderDiscountType,
      orderDiscountValue: Number(form.orderDiscountValue || 0),
      orderDiscountReason: form.orderDiscountReason || null,
      deliveryFee: form.fulfillment === "entrega"
        && form.deliveryFee !== "" ? Number(form.deliveryFee) : null,
      depositRequiredPct: form.depositMode === "percentual"
        && form.depositRequiredPct !== ""
        ? Number(form.depositRequiredPct) : null,
      depositRequiredAmount: form.depositMode === "valor"
        && form.depositRequiredAmount !== ""
        ? Number(form.depositRequiredAmount) : null,
      validityDays: form.validityDays === ""
        ? null : Number(form.validityDays),
      notes: form.notes || null,
      internalNotes: form.internalNotes || null,
      terms: form.terms || null,
      changeReason: form.changeReason || null,
      expectedVersion: doc?.version,
      idempotencyKey: props.mode.startsWith("create")
        || props.mode === "quick-order" ? idemKey : undefined,
    };
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setBusy(true);
    try {
      const payload = buildPayload();
      let saved: any;
      if (props.mode === "edit") {
        saved = await api(`/api/sales/orders/${doc.id}`,
          { method: "PUT", body: JSON.stringify(payload) });
      } else if (props.mode === "revise") {
        saved = await api(`/api/sales/orders/${doc.id}/transition`, {
          method: "POST",
          body: JSON.stringify({
            action: "revisar", renewValidity,
            expectedVersion: doc.version, document: payload,
          }),
        });
      } else {
        saved = await api("/api/sales/orders",
          { method: "POST", body: JSON.stringify(payload) });
      }
      props.onSaved(saved);
    } catch (error: any) {
      setErr(error.message);
    }
    setBusy(false);
  }

  const title = props.mode === "quick-order"
    ? "Pedido rápido (nasce encomenda)"
    : props.mode === "revise"
      ? `Revisar orçamento ${doc?.quoteLabel ?? ""}`
      : props.mode === "edit"
        ? `Editar ${doc?.orderLabel ?? doc?.quoteLabel ?? "rascunho"}`
        : "Novo orçamento (rascunho)";

  return (
    <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
      <h2 className="mb-1 text-lg font-bold">{title}</h2>
      <p className="mb-4 text-sm opacity-70">
        Preço e totais são conferidos e congelados no servidor ao emitir
        ou criar o pedido rápido. Desconto acima de{" "}
        {settings?.discountLimitPct ?? 10}% e preço manual exigem
        owner/admin com justificativa.
      </p>
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}
      <form onSubmit={submit} className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={labelCls}>Cliente *</label>
            <select required className={inputCls} value={form.customerId}
              onChange={(e) => set("customerId", e.target.value)}>
              <option value="">Selecione o cliente…</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}{c.primaryContact
                    ? ` · ${c.primaryContact.displayValue}` : ""}
                </option>
              ))}
            </select>
            {customers.length === 0 && (
              <p className="mt-1 text-sm opacity-70">
                Nenhum cliente ainda — cadastre em{" "}
                <a className="underline" href="/clientes">Clientes</a>.
              </p>
            )}
          </div>
          <div>
            <label className={labelCls}>Entrega ou retirada</label>
            <select className={inputCls} value={form.fulfillment}
              onChange={(e) => set("fulfillment", e.target.value)}>
              <option value="retirada">Retirada</option>
              <option value="entrega">Entrega (endereço padrão do cliente)</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>Data/hora combinada</label>
            <input type="datetime-local" className={inputCls}
              value={form.scheduledStartAt}
              onChange={(e) => set("scheduledStartAt", e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Fim da janela (opcional)</label>
            <input type="datetime-local" className={inputCls}
              value={form.scheduledEndAt}
              onChange={(e) => set("scheduledEndAt", e.target.value)} />
          </div>
        </div>

        <div className="grid gap-3">
          <h3 className="font-bold">Itens</h3>
          {items.map((item, idx) => {
            const variant = variantOf(item.productVariantId);
            const price = effectivePrice(item);
            return (
              <div key={item.clientKey}
                className="rounded-2xl border border-[#e5d5c3] bg-[#fff8ef] p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>Tipo do item</label>
                    <select className={inputCls} value={item.itemKind}
                      onChange={(e) => setItem(idx, {
                        itemKind: e.target.value,
                        parentClientKey: e.target.value === "adicional"
                          ? item.parentClientKey : "",
                      })}>
                      <option value="catalogo">Catálogo</option>
                      <option value="personalizado">Personalizado</option>
                      <option value="adicional">Adicional</option>
                    </select>
                  </div>
                  {item.itemKind === "adicional" && (
                    <div>
                      <label className={labelCls}>Item pai (opcional)</label>
                      <select className={inputCls}
                        value={item.parentClientKey}
                        onChange={(e) => setItem(idx,
                          { parentClientKey: e.target.value })}>
                        <option value="">Linha própria</option>
                        {items.filter((i) =>
                          i.itemKind !== "adicional"
                          && i.clientKey !== item.clientKey)
                          .map((i) => (
                            <option key={i.clientKey} value={i.clientKey}>
                              {variantOf(i.productVariantId)?.productName
                                ?? i.name ?? "Item"}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                  {item.itemKind !== "personalizado" && (
                    <div>
                      <label className={labelCls}>
                        Produto/variação{item.itemKind === "adicional"
                          ? " (ou texto livre abaixo)" : " *"}
                      </label>
                      <select className={inputCls}
                        required={item.itemKind === "catalogo"}
                        value={item.productVariantId}
                        onChange={(e) => {
                          const v = variantOf(e.target.value);
                          setItem(idx, {
                            productVariantId: e.target.value,
                            flavorId: "", priceDirty: false,
                            unitPrice: v?.price === null
                              || v?.price === undefined
                              ? "" : String(v.price),
                          });
                        }}>
                        <option value="">Selecione…</option>
                        {variants.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.productName} — {v.variantName}
                            {v.price === null || v.price === undefined
                              ? " (sem preço)" : ` (${brl(v.price)})`}
                          </option>
                        ))}
                      </select>
                      {variant && variant.price === null && (
                        <p className="mt-1 text-sm text-amber-800">
                          Sem preço vigente: rascunho salva, mas emitir
                          exige preço manual de owner/admin.
                        </p>
                      )}
                    </div>
                  )}
                  {(item.itemKind === "personalizado"
                    || (item.itemKind === "adicional"
                      && !item.productVariantId)) && (
                    <div>
                      <label className={labelCls}>Nome/descrição *</label>
                      <input required className={inputCls} value={item.name}
                        onChange={(e) => setItem(idx,
                          { name: e.target.value })}
                        placeholder="Ex.: Bolo temático 3 andares" />
                    </div>
                  )}
                  {variant?.flavors?.length > 0 && (
                    <div>
                      <label className={labelCls}>Sabor</label>
                      <select className={inputCls} value={item.flavorId}
                        onChange={(e) => setItem(idx,
                          { flavorId: e.target.value })}>
                        <option value="">Sabor da variação</option>
                        {variant.flavors.map((f: any) => (
                          <option key={f.id} value={f.id}>{f.name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className={labelCls}>Qtd.</label>
                      <input required type="number" step="any" min="0"
                        className={inputCls} value={item.quantity}
                        onChange={(e) => setItem(idx,
                          { quantity: e.target.value })} />
                    </div>
                    <div>
                      <label className={labelCls}>Preço unit. (R$)</label>
                      <input type="number" step="any" min="0"
                        className={inputCls}
                        value={item.priceDirty || !item.productVariantId
                          ? item.unitPrice
                          : (price === null ? "" : String(price))}
                        placeholder={price === null ? "sem preço" : ""}
                        onChange={(e) => setItem(idx, {
                          unitPrice: e.target.value, priceDirty: true,
                        })} />
                    </div>
                    <div>
                      <label className={labelCls}>Desconto (R$)</label>
                      <input type="number" step="any" min="0"
                        className={inputCls} value={item.discountAmount}
                        onChange={(e) => setItem(idx,
                          { discountAmount: e.target.value })} />
                    </div>
                  </div>
                  {item.priceDirty && item.productVariantId && (
                    <div>
                      <label className={labelCls}>
                        Justificativa do preço manual *
                      </label>
                      <input required className={inputCls}
                        value={item.manualPriceReason}
                        onChange={(e) => setItem(idx,
                          { manualPriceReason: e.target.value })}
                        placeholder="Ex.: preço combinado no WhatsApp" />
                    </div>
                  )}
                  <div>
                    <label className={labelCls}>Personalização/obs. do item</label>
                    <input className={inputCls} value={item.customization}
                      onChange={(e) => setItem(idx,
                        { customization: e.target.value })}
                      placeholder="Ex.: escrito “Parabéns, Ana”" />
                  </div>
                </div>
                <div className="mt-2 flex items-center justify-between text-sm">
                  <span>
                    Linha: {price === null
                      ? "sem preço"
                      : brl(Number(item.quantity || 0) * price
                        - Number(item.discountAmount || 0))}
                  </span>
                  {items.length > 1 && (
                    <button type="button"
                      className="font-semibold text-red-800"
                      onClick={() => setItems((list) =>
                        list.filter((_, j) => j !== idx))}>
                      Remover item
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <button type="button"
              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold"
              onClick={() => setItems((l) => [...l, emptyItem()])}>
              + Item de catálogo
            </button>
            <button type="button"
              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold"
              onClick={() => setItems((l) =>
                [...l, emptyItem("personalizado")])}>
              + Personalizado
            </button>
            <button type="button"
              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold"
              onClick={() => setItems((l) =>
                [...l, emptyItem("adicional")])}>
              + Adicional
            </button>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls}>Desconto do documento</label>
              <select className={inputCls} value={form.orderDiscountType}
                onChange={(e) => set("orderDiscountType", e.target.value)}>
                <option value="valor">Valor (R$)</option>
                <option value="percentual">Percentual (%)</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Valor do desconto</label>
              <input type="number" step="any" min="0" className={inputCls}
                value={form.orderDiscountValue}
                onChange={(e) => set("orderDiscountValue", e.target.value)} />
            </div>
          </div>
          <div>
            <label className={labelCls}>Motivo do desconto</label>
            <input className={inputCls} value={form.orderDiscountReason}
              onChange={(e) => set("orderDiscountReason", e.target.value)}
              placeholder="Obrigatório acima do limite" />
          </div>
          {form.fulfillment === "entrega" && (
            <div>
              <label className={labelCls}>
                Taxa de entrega (R$) — vazio usa o padrão
                {settings ? ` ${brl(settings.defaultDeliveryFee)}` : ""}
              </label>
              <input type="number" step="any" min="0" className={inputCls}
                value={form.deliveryFee}
                onChange={(e) => set("deliveryFee", e.target.value)} />
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls}>Sinal exigido</label>
              <select className={inputCls} value={form.depositMode}
                onChange={(e) => set("depositMode", e.target.value)}>
                <option value="percentual">% do total</option>
                <option value="valor">Valor (R$)</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>
                {form.depositMode === "percentual"
                  ? `Percentual (padrão ${settings?.depositRequiredPct ?? 50}%)`
                  : "Valor do sinal"}
              </label>
              <input type="number" step="any" min="0" className={inputCls}
                value={form.depositMode === "percentual"
                  ? form.depositRequiredPct : form.depositRequiredAmount}
                onChange={(e) => set(
                  form.depositMode === "percentual"
                    ? "depositRequiredPct" : "depositRequiredAmount",
                  e.target.value)} />
            </div>
          </div>
          {props.mode !== "quick-order" && (
            <div>
              <label className={labelCls}>
                Validade do orçamento (dias; padrão{" "}
                {settings?.quoteValidityDays ?? 7})
              </label>
              <input type="number" min="1" max="365" className={inputCls}
                value={form.validityDays}
                onChange={(e) => set("validityDays", e.target.value)} />
            </div>
          )}
          <div>
            <label className={labelCls}>Observações para o cliente</label>
            <textarea className={inputCls} rows={2} value={form.notes}
              onChange={(e) => set("notes", e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Observações internas</label>
            <textarea className={inputCls} rows={2}
              value={form.internalNotes}
              onChange={(e) => set("internalNotes", e.target.value)} />
          </div>
          {(props.mode === "edit" || props.mode === "revise") && (
            <div>
              <label className={labelCls}>Motivo da alteração</label>
              <input className={inputCls} value={form.changeReason}
                onChange={(e) => set("changeReason", e.target.value)}
                placeholder="Obrigatório ao trocar o cliente" />
            </div>
          )}
          {props.mode === "revise" && (
            <label className="flex items-center gap-2 self-end pb-2">
              <input type="checkbox" checked={renewValidity}
                onChange={(e) => setRenewValidity(e.target.checked)} />
              Renovar a validade a partir de hoje
            </label>
          )}
        </div>

        <div className="rounded-2xl bg-[#3b2416] p-4 text-[#fff8ef]">
          <p className="flex justify-between text-sm">
            <span>Subtotal</span><span>{brl(preview.subtotal)}</span>
          </p>
          <p className="flex justify-between text-sm">
            <span>Descontos</span>
            <span>− {brl(preview.itemDiscount + preview.orderDiscount)}</span>
          </p>
          <p className="flex justify-between text-sm">
            <span>Taxa de entrega</span><span>{brl(preview.fee)}</span>
          </p>
          <p className="mt-1 flex justify-between text-lg font-bold">
            <span>Total (prévia)</span><span>{brl(preview.total)}</span>
          </p>
          {preview.unpriced && (
            <p className="mt-1 text-sm text-amber-200">
              Há item sem preço — o total final só fecha com preço.
            </p>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white disabled:opacity-50">
            {busy ? "Salvando…"
              : props.mode === "quick-order" ? "Criar encomenda"
                : props.mode === "revise" ? "Salvar revisão"
                  : props.mode === "edit" ? "Salvar alterações"
                    : "Salvar rascunho"}
          </button>
          <button type="button" onClick={props.onCancel}
            className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">
            Cancelar
          </button>
        </div>
      </form>
    </section>
  );
}
