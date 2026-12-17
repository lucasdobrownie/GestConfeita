"use client";
/**
 * Carrinho/checkout público (Fase 9, etapa 2), mobile-first.
 * O navegador guarda somente slug + IDs + quantidades + opções +
 * observação curta — preço nunca é verdade no cliente: valores
 * exibidos vêm da cotação do servidor. Pix é da etapa 3; aqui só
 * o método/estado inicial e o link de acompanhamento.
 */
import { useCallback, useEffect, useMemo, useRef, useState }
  from "react";
import { availabilityLabel, PAYMENT_METHOD_LABEL }
  from "@/lib/domain/storefront";

export interface CartItem {
  variantId: string;
  flavorId: string | null;
  quantity: number;
  addonOptionIds: string[];
  note: string | null;
}

const cartKey = (slug: string) => `gestconfeita-carrinho:${slug}`;
export function readCart(slug: string): CartItem[] {
  try {
    const raw = localStorage.getItem(cartKey(slug));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(
      (i: any) => i && typeof i.variantId === "string"
        && Number.isFinite(i.quantity)) : [];
  } catch { return []; }
}
export function writeCart(slug: string, items: CartItem[]) {
  try {
    localStorage.setItem(cartKey(slug), JSON.stringify(items));
  } catch { /* navegador sem storage: carrinho só na sessão */ }
  window.dispatchEvent(new CustomEvent("gestconfeita-carrinho"));
}
const brl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });

export function CartButton({ slug, primaryColor }: {
  slug: string; primaryColor: string;
}) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const update = () => setCount(readCart(slug)
      .reduce((s, i) => s + i.quantity, 0));
    update();
    window.addEventListener("gestconfeita-carrinho", update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener("gestconfeita-carrinho", update);
      window.removeEventListener("storage", update);
    };
  }, [slug]);
  if (count === 0) return null;
  return (
    <a href={`/loja/${slug}/carrinho`}
      className="fixed bottom-4 left-1/2 z-20 -translate-x-1/2 rounded-full px-6 py-3 font-bold text-white shadow-lg"
      style={{ backgroundColor: primaryColor }}>
      Ver carrinho ({count})
    </a>
  );
}

export function ProductPurchaseForm({ store, product }: {
  store: any; product: any;
}) {
  const purchasable = product.variants.filter(
    (v: any) => v.availabilityStatus !== "esgotado");
  const [variantId, setVariantId] = useState<string>(
    purchasable[0]?.id ?? "");
  const variant = product.variants.find(
    (v: any) => v.id === variantId);
  const [flavorId, setFlavorId] = useState<string>("");
  const [quantity, setQuantity] = useState(1);
  const [addons, setAddons] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const minQty = variant?.minQty ?? 1;
  const maxQty = variant?.maxQty ?? 999;

  useEffect(() => {
    setQuantity((q) => Math.min(Math.max(q, minQty), maxQty));
  }, [minQty, maxQty]);

  const toggleAddon = (group: any, optionId: string) => {
    setAddons((current) => {
      if (current.includes(optionId))
        return current.filter((id) => id !== optionId);
      const inGroup = group.options
        .filter((o: any) => current.includes(o.id)).length;
      if (inGroup >= group.maxChoices) return current;
      return [...current, optionId];
    });
  };

  const add = () => {
    if (!variant) return;
    for (const group of product.addonGroups) {
      const chosen = group.options
        .filter((o: any) => addons.includes(o.id)).length;
      if (chosen < group.minChoices) {
        setMessage(
          `Escolha pelo menos ${group.minChoices} em "${group.name}".`);
        return;
      }
    }
    const item: CartItem = {
      variantId, flavorId: flavorId || variant.flavor?.id || null,
      quantity, addonOptionIds: [...addons].sort(),
      note: note.trim() || null,
    };
    const cart = readCart(store.slug);
    const same = cart.find((i) =>
      i.variantId === item.variantId
      && i.flavorId === item.flavorId
      && i.note === item.note
      && JSON.stringify([...i.addonOptionIds].sort())
        === JSON.stringify(item.addonOptionIds));
    if (same) same.quantity += item.quantity;
    else cart.push(item);
    writeCart(store.slug, cart);
    setMessage("Adicionado ao carrinho.");
  };

  if (purchasable.length === 0)
    return (
      <p className="mt-5 rounded-2xl bg-neutral-100 p-4 text-sm">
        Este produto está esgotado no momento.
      </p>);

  return (
    <section className="mt-5 border-t pt-5"
      aria-label="Montar pedido">
      <h3 className="font-bold">Escolha a opção</h3>
      <div className="mt-2 space-y-2">
        {product.variants.map((v: any) => {
          const soldOut = v.availabilityStatus === "esgotado";
          return (
            <label key={v.id}
              className={`flex items-center justify-between gap-3 rounded-2xl border p-3 ${soldOut ? "opacity-50" : ""}`}>
              <span className="flex items-center gap-2">
                <input type="radio" name="variacao" value={v.id}
                  disabled={soldOut}
                  checked={variantId === v.id}
                  onChange={() => setVariantId(v.id)} />
                <span>
                  <span className="font-semibold">{v.name}</span>
                  {v.flavor ? ` · ${v.flavor.name}` : ""}
                  <span className="block text-xs opacity-70">
                    {availabilityLabel(v.availabilityStatus)}
                  </span>
                </span>
              </span>
              <span className="font-bold"
                style={{ color: store.primaryColor }}>
                {brl(v.price)}
              </span>
            </label>);
        })}
      </div>
      {product.flavors.length > 0 && !variant?.flavor && (
        <label className="mt-4 block text-sm font-semibold">
          Sabor
          <select value={flavorId}
            onChange={(e) => setFlavorId(e.target.value)}
            className="mt-1 w-full rounded-2xl border p-3">
            <option value="">Sem preferência</option>
            {product.flavors.map((f: any) => (
              <option key={f.id} value={f.id}>{f.name}</option>))}
          </select>
        </label>)}
      {product.addonGroups.map((group: any) => (
        <fieldset key={group.id} className="mt-4">
          <legend className="text-sm font-semibold">
            {group.name}
            <span className="font-normal opacity-70">
              {" "}({group.minChoices > 0
                ? `escolha de ${group.minChoices} a ${group.maxChoices}`
                : `até ${group.maxChoices}, opcional`})
            </span>
          </legend>
          <div className="mt-2 space-y-2">
            {group.options.map((o: any) => (
              <label key={o.id}
                className="flex items-center justify-between gap-3 rounded-2xl border p-3">
                <span className="flex items-center gap-2">
                  <input type="checkbox"
                    checked={addons.includes(o.id)}
                    onChange={() => toggleAddon(group, o.id)} />
                  {o.name}
                </span>
                <span>{o.price > 0
                  ? `+ ${brl(o.price)}` : "sem custo"}</span>
              </label>))}
          </div>
        </fieldset>))}
      <div className="mt-4 flex items-center gap-3">
        <span className="text-sm font-semibold">Quantidade</span>
        <button type="button" aria-label="Diminuir quantidade"
          className="h-10 w-10 rounded-full border text-lg"
          onClick={() => setQuantity(
            (q) => Math.max(minQty, q - 1))}>−</button>
        <span aria-live="polite" className="min-w-8 text-center font-bold">
          {quantity}</span>
        <button type="button" aria-label="Aumentar quantidade"
          className="h-10 w-10 rounded-full border text-lg"
          onClick={() => setQuantity(
            (q) => Math.min(maxQty, q + 1))}>+</button>
        {minQty > 1 && (
          <span className="text-xs opacity-70">
            mínimo {minQty}</span>)}
      </div>
      <label className="mt-4 block text-sm font-semibold">
        Observação curta (opcional)
        <input value={note} maxLength={200}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Ex.: escrever “Parabéns” no bolo"
          className="mt-1 w-full rounded-2xl border p-3 font-normal" />
      </label>
      <button type="button" onClick={add}
        className="mt-4 w-full rounded-full py-3.5 font-bold text-white"
        style={{ backgroundColor: store.primaryColor }}>
        Adicionar ao carrinho
      </button>
      {message && (
        <p role="status" className="mt-3 text-center text-sm">
          {message}{" "}
          {message.startsWith("Adicionado") && (
            <a className="font-bold underline"
              href={`/loja/${store.slug}/carrinho`}>
              Ir para o carrinho</a>)}
        </p>)}
    </section>
  );
}

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json",
      ...(init?.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(
      data.message ?? "Não foi possível concluir. Tente novamente.");
    err.code = data.error;
    err.details = data.details;
    throw err;
  }
  return data;
}

const inputClass =
  "mt-1 w-full rounded-2xl border p-3 font-normal";
const labelClass = "block text-sm font-semibold";

export function StorefrontCheckout({ store }: { store: any }) {
  const slug = store.slug;
  const [cart, setCart] = useState<CartItem[]>([]);
  const [fulfillment, setFulfillment] = useState<string>(
    store.acceptsPickup ? "retirada" : "entrega");
  const [neighborhood, setNeighborhood] = useState("");
  const [zipCode, setZipCode] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [couponWhatsapp, setCouponWhatsapp] = useState("");
  const [windows, setWindows] = useState<any[]>([]);
  const [windowStartAt, setWindowStartAt] = useState("");
  const [quote, setQuote] = useState<any>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [whatsapp, setWhatsapp] = useState("");
  const [address, setAddress] = useState({
    street: "", number: "", complement: "", district: "",
    city: "", state: "", reference: "",
  });
  const [privacyAck, setPrivacyAck] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [saveAddress, setSaveAddress] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState("");
  const [website, setWebsite] = useState("");
  const [result, setResult] = useState<any>(null);
  const idempotencyKey = useRef<string>("");
  if (!idempotencyKey.current)
    idempotencyKey.current = `loja-${crypto.randomUUID()}`;

  useEffect(() => { setCart(readCart(slug)); }, [slug]);

  const quoteBody = useCallback(() => ({
    items: cart, fulfillment,
    neighborhood: fulfillment === "entrega"
      ? neighborhood.trim() || null : null,
    cep: fulfillment === "entrega"
      ? zipCode.trim() || null : null,
    couponCode: couponCode.trim() || null,
    whatsapp: (couponWhatsapp || whatsapp).trim() || null,
    windowStartAt: windowStartAt || null,
  }), [cart, fulfillment, neighborhood, zipCode, couponCode,
    couponWhatsapp, whatsapp, windowStartAt]);

  const refreshQuote = useCallback(async () => {
    if (cart.length === 0 || !windowStartAt) {
      if (cart.length === 0) setQuote(null);
      return;
    }
    setBusy(true);
    try {
      const q = await api(`/api/loja/${slug}/cotacao`, {
        method: "POST", body: JSON.stringify(quoteBody()),
      });
      setQuote(q);
      setPaymentMethod((current) =>
        q.paymentMethods.includes(current)
          ? current : q.paymentMethods[0] ?? "");
    } catch (e: any) {
      setNotice(e.message);
    } finally { setBusy(false); }
  }, [cart, slug, quoteBody, windowStartAt]);

  const refreshWindows = useCallback(async () => {
    if (cart.length === 0) return;
    try {
      const params = new URLSearchParams({
        fulfillment,
        items: JSON.stringify(cart),
      });
      if (fulfillment === "entrega" && neighborhood.trim())
        params.set("neighborhood", neighborhood.trim());
      if (fulfillment === "entrega" && zipCode.trim())
        params.set("cep", zipCode.trim());
      const data = await api(
        `/api/loja/${slug}/janelas?${params.toString()}`);
      const list = data.windows ?? [];
      setWindows(list);
      // Primeira janela disponível pré-selecionada: a cotação
      // do servidor exige janela para fechar valores.
      setWindowStartAt((current) =>
        list.some((w: any) => w.startAt === current
          && w.available)
          ? current
          : list.find((w: any) => w.available)?.startAt ?? "");
    } catch { setWindows([]); }
  }, [cart, fulfillment, neighborhood, zipCode, slug]);

  useEffect(() => { void refreshWindows(); },
    [refreshWindows]);
  useEffect(() => { void refreshQuote(); },
    // Cotação inicial e quando carrinho/janela mudam; demais
    // campos atualizam pelo botão para não gerar ruído.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cart, windowStartAt, fulfillment]);

  const updateCart = (items: CartItem[]) => {
    setCart(items);
    writeCart(slug, items);
  };

  const submit = async () => {
    if (!quote?.quoteToken) {
      setNotice("Confira os itens e escolha um horário "
        + "disponível para fechar o pedido.");
      return;
    }
    if (!privacyAck) {
      setNotice("Confirme a ciência de privacidade para "
        + "fechar o pedido.");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const data = await api(`/api/loja/${slug}/checkout`, {
        method: "POST",
        body: JSON.stringify({
          quoteToken: quote.quoteToken,
          idempotencyKey: idempotencyKey.current,
          paymentMethod,
          customer: { name: name.trim(),
            whatsapp: whatsapp.trim() },
          address: fulfillment === "entrega" ? {
            zipCode: zipCode.trim() || null,
            street: address.street.trim(),
            number: address.number.trim(),
            complement: address.complement.trim() || null,
            district: address.district.trim()
              || neighborhood.trim(),
            city: address.city.trim(),
            state: address.state.trim(),
            reference: address.reference.trim() || null,
          } : null,
          privacyAck: true,
          website: website || null,
          marketingConsent: marketing,
          saveAddress: fulfillment === "entrega" && saveAddress,
        }),
      });
      setResult(data);
      updateCart([]);
    } catch (e: any) {
      if (e.details?.quote) {
        // Mudança desde a cotação: nada foi criado; mostrar a
        // nova cotação e pedir reconfirmação explícita.
        setQuote(e.details.quote);
        setNotice(`${e.message} Confira os valores atualizados `
          + "abaixo e toque em finalizar novamente se estiver "
          + "de acordo.");
      } else setNotice(e.message);
    } finally { setBusy(false); }
  };

  const windowLabel = (w: any) => {
    const start = new Date(w.startAt);
    const end = new Date(w.endAt);
    const day = start.toLocaleDateString("pt-BR",
      { weekday: "short", day: "2-digit", month: "2-digit",
        timeZone: store.timezone });
    const time = (d: Date) => d.toLocaleTimeString("pt-BR",
      { hour: "2-digit", minute: "2-digit",
        timeZone: store.timezone });
    return `${day} · ${time(start)}–${time(end)}`;
  };

  if (result) {
    const trackingUrl = `${window.location.origin}${result.trackingPath}`;
    return (
      <main className="mx-auto w-full max-w-xl px-4 pb-16">
        <section className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <h2 className="text-2xl font-bold">Pedido recebido!</h2>
          <p className="mt-2">
            Número do pedido:{" "}
            <strong>{result.orderLabel}</strong>
          </p>
          <p className="mt-1 text-sm opacity-80">
            {result.status === "aguardando_sinal"
              ? `Para confirmar, pague o sinal de ${brl(result.deposit)}`
                + (result.depositDeadlineAt
                  ? ` até ${new Date(result.depositDeadlineAt)
                      .toLocaleString("pt-BR",
                        { timeZone: store.timezone })}.`
                  : ".")
              : "Seu pedido está confirmado."}
          </p>
          <p className="mt-1 text-sm opacity-80">
            Total: {brl(result.total)}
          </p>
          {result.pix && (
            <div className="mt-4 rounded-2xl border-2 border-dashed border-neutral-300 p-4 text-left">
              <p className="font-bold">
                Pague o sinal de {brl(result.pix.amount)} via Pix
              </p>
              <p className="mt-1 text-sm">
                Recebedor: {result.pix.receiverName}
              </p>
              <label className={`${labelClass} mt-2`}>
                Chave Pix
                <input readOnly value={result.pix.key}
                  className={inputClass}
                  onFocus={(e) => e.target.select()} />
              </label>
              <button type="button"
                className="mt-2 w-full rounded-full border py-2.5 font-semibold"
                onClick={() => {
                  void navigator.clipboard?.writeText(
                    result.pix.key);
                  setNotice("Chave Pix copiada.");
                }}>
                Copiar chave Pix
              </button>
              <p className="mt-2 text-xs opacity-70">
                Depois de pagar, abra o acompanhamento para tocar
                em “Já paguei” e enviar o comprovante. A loja
                confere e confirma.
              </p>
            </div>)}
          <label className={`${labelClass} mt-5 text-left`}>
            Link de acompanhamento (guarde este link)
            <input readOnly value={trackingUrl}
              className={inputClass}
              onFocus={(e) => e.target.select()} />
          </label>
          <button type="button"
            className="mt-3 w-full rounded-full py-3 font-bold text-white"
            style={{ backgroundColor: store.primaryColor }}
            onClick={() => {
              void navigator.clipboard?.writeText(trackingUrl);
              setNotice("Link copiado.");
            }}>
            Copiar link
          </button>
          {notice && <p role="status"
            className="mt-2 text-sm">{notice}</p>}
          <a className="mt-4 block font-semibold underline"
            href={result.trackingPath}>
            Acompanhar meu pedido</a>
        </section>
      </main>
    );
  }

  if (cart.length === 0)
    return (
      <main className="mx-auto w-full max-w-xl px-4 pb-16">
        <section className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <h2 className="text-xl font-bold">Carrinho vazio</h2>
          <p className="mt-2 text-sm opacity-80">
            Escolha um produto no catálogo para começar.</p>
          <a href={`/loja/${slug}`}
            className="mt-4 inline-block rounded-full px-6 py-3 font-bold text-white"
            style={{ backgroundColor: store.primaryColor }}>
            Ver catálogo</a>
        </section>
      </main>
    );

  const totals = quote?.totals;
  return (
    <main className="mx-auto w-full max-w-xl space-y-4 px-4 pb-16">
      {notice && (
        <p role="alert"
          className="rounded-2xl bg-amber-50 p-4 text-sm text-amber-900">
          {notice}</p>)}
      <section className="rounded-3xl bg-white p-4 shadow-sm">
        <h2 className="font-bold">1. Seus itens</h2>
        {quote?.warnings?.map((w: any, i: number) => (
          <p key={i} className="mt-2 text-sm text-amber-800">
            {w.message}</p>))}
        <ul className="mt-3 space-y-3">
          {(quote?.lines ?? []).map((line: any, index: number) => (
            <li key={index} className="border-b pb-3 last:border-0">
              <div className="flex justify-between gap-3">
                <span>
                  <span className="font-semibold">
                    {line.productTitle} · {line.variantName}</span>
                  {line.flavorName
                    ? <span className="block text-xs opacity-70">
                        Sabor: {line.flavorName}</span> : null}
                  {line.addons.map((a: any) => (
                    <span key={a.optionId}
                      className="block text-xs opacity-70">
                      + {a.name} ({brl(a.unitPrice)} cada)
                    </span>))}
                  {line.note
                    ? <span className="block text-xs opacity-70">
                        “{line.note}”</span> : null}
                </span>
                <span className="font-bold">{brl(line.lineTotal)}</span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <button type="button" aria-label="Diminuir"
                  className="h-9 w-9 rounded-full border"
                  onClick={() => updateCart(cart.map((item, i) =>
                    i === index
                      ? { ...item, quantity: item.quantity - 1 }
                      : item).filter((i) => i.quantity > 0))}>
                  −</button>
                <span className="min-w-8 text-center font-bold">
                  {line.quantity}</span>
                <button type="button" aria-label="Aumentar"
                  className="h-9 w-9 rounded-full border"
                  onClick={() => updateCart(cart.map((item, i) =>
                    i === index
                      ? { ...item, quantity: item.quantity + 1 }
                      : item))}>
                  +</button>
                <button type="button"
                  className="ml-auto text-sm font-semibold text-red-700"
                  onClick={() => updateCart(
                    cart.filter((_, i) => i !== index))}>
                  Remover</button>
              </div>
            </li>))}
        </ul>
        {!quote && <p className="mt-2 text-sm opacity-70">
          Calculando valores…</p>}
      </section>

      <section className="rounded-3xl bg-white p-4 shadow-sm">
        <h2 className="font-bold">2. Retirada ou entrega e horário</h2>
        <div className="mt-3 grid grid-cols-2 gap-2">
          {store.acceptsPickup && (
            <button type="button"
              aria-pressed={fulfillment === "retirada"}
              className={`rounded-2xl border p-3 font-semibold ${fulfillment === "retirada" ? "text-white" : ""}`}
              style={fulfillment === "retirada"
                ? { backgroundColor: store.primaryColor } : {}}
              onClick={() => {
                setFulfillment("retirada"); setWindowStartAt("");
              }}>
              Retirada</button>)}
          {store.acceptsDelivery && (
            <button type="button"
              aria-pressed={fulfillment === "entrega"}
              className={`rounded-2xl border p-3 font-semibold ${fulfillment === "entrega" ? "text-white" : ""}`}
              style={fulfillment === "entrega"
                ? { backgroundColor: store.primaryColor } : {}}
              onClick={() => {
                setFulfillment("entrega"); setWindowStartAt("");
              }}>
              Entrega</button>)}
        </div>
        {fulfillment === "entrega" && (
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className={labelClass}>Bairro
              <input value={neighborhood} className={inputClass}
                onChange={(e) => setNeighborhood(e.target.value)}
                placeholder="Seu bairro" />
            </label>
            <label className={labelClass}>CEP
              <input value={zipCode} className={inputClass}
                inputMode="numeric"
                onChange={(e) => setZipCode(e.target.value)}
                placeholder="00000-000" />
            </label>
          </div>)}
        <button type="button" disabled={busy}
          className="mt-3 w-full rounded-full border py-2.5 font-semibold"
          onClick={() => {
            void refreshWindows(); void refreshQuote();
          }}>
          Ver horários e atualizar valores</button>
        <label className={`${labelClass} mt-3`}>
          Horário {fulfillment === "entrega"
            ? "da entrega" : "da retirada"}
          <select value={windowStartAt} className={inputClass}
            onChange={(e) => setWindowStartAt(e.target.value)}>
            <option value="">Escolha um horário…</option>
            {windows.map((w: any) => (
              <option key={w.startAt} value={w.startAt}
                disabled={!w.available}>
                {windowLabel(w)}
                {w.available ? "" : ` — ${w.reason ?? "indisponível"}`}
              </option>))}
          </select>
        </label>
        {quote?.capacity && !quote.capacity.promise
          && quote.capacity.checked === false && (
          <p className="mt-2 text-xs opacity-75">
            O prazo final será confirmado pela loja após o pedido.
          </p>)}
      </section>

      <section className="rounded-3xl bg-white p-4 shadow-sm">
        <h2 className="font-bold">3. Cupom (opcional)</h2>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className={labelClass}>Código do cupom
            <input value={couponCode} className={inputClass}
              onChange={(e) => setCouponCode(e.target.value)}
              placeholder="Se tiver um" autoCapitalize="characters" />
          </label>
          <label className={labelClass}>Seu WhatsApp
            <input value={couponWhatsapp} className={inputClass}
              inputMode="tel"
              onChange={(e) => setCouponWhatsapp(e.target.value)}
              placeholder="(00) 00000-0000" />
          </label>
        </div>
        <button type="button" disabled={busy}
          className="mt-3 w-full rounded-full border py-2.5 font-semibold"
          onClick={() => void refreshQuote()}>
          Aplicar cupom</button>
        {quote?.coupon?.issue && (
          <p className="mt-2 text-sm text-amber-800">
            {quote.coupon.issue.message}</p>)}
        {quote?.coupon && !quote.coupon.issue && (
          <p className="mt-2 text-sm text-green-800">
            Cupom {quote.coupon.code} aplicado.</p>)}
      </section>

      <section className="rounded-3xl bg-white p-4 shadow-sm">
        <h2 className="font-bold">4. Seus dados</h2>
        <div className="mt-3 space-y-3">
          <label className={labelClass}>Nome
            <input value={name} className={inputClass}
              autoComplete="name"
              onChange={(e) => setName(e.target.value)} />
          </label>
          <label className={labelClass}>WhatsApp
            <input value={whatsapp} className={inputClass}
              inputMode="tel" autoComplete="tel"
              onChange={(e) => setWhatsapp(e.target.value)}
              placeholder="(00) 00000-0000" />
          </label>
          {fulfillment === "entrega" && (<>
            <div className="grid grid-cols-3 gap-3">
              <label className={`${labelClass} col-span-2`}>Rua
                <input value={address.street} className={inputClass}
                  autoComplete="street-address"
                  onChange={(e) => setAddress(
                    { ...address, street: e.target.value })} />
              </label>
              <label className={labelClass}>Número
                <input value={address.number} className={inputClass}
                  onChange={(e) => setAddress(
                    { ...address, number: e.target.value })} />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className={labelClass}>Complemento
                <input value={address.complement}
                  className={inputClass}
                  onChange={(e) => setAddress(
                    { ...address, complement: e.target.value })} />
              </label>
              <label className={labelClass}>Bairro
                <input value={address.district}
                  className={inputClass}
                  placeholder={neighborhood}
                  onChange={(e) => setAddress(
                    { ...address, district: e.target.value })} />
              </label>
              <label className={labelClass}>Cidade
                <input value={address.city} className={inputClass}
                  autoComplete="address-level2"
                  onChange={(e) => setAddress(
                    { ...address, city: e.target.value })} />
              </label>
              <label className={labelClass}>UF
                <input value={address.state} className={inputClass}
                  maxLength={2} autoCapitalize="characters"
                  onChange={(e) => setAddress(
                    { ...address, state: e.target.value })} />
              </label>
            </div>
            <label className={labelClass}>Ponto de referência
              <input value={address.reference} className={inputClass}
                onChange={(e) => setAddress(
                  { ...address, reference: e.target.value })} />
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={saveAddress}
                className="mt-1"
                onChange={(e) => setSaveAddress(e.target.checked)} />
              Salvar este endereço para próximos pedidos
            </label>
          </>)}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={privacyAck}
              className="mt-1" required
              onChange={(e) => setPrivacyAck(e.target.checked)} />
            <span>Estou ciente de que meus dados serão usados
              para processar este pedido e falar comigo sobre ele.
              {store.privacyText ? ` ${store.privacyText}` : ""}
            </span>
          </label>
          {/* Campo-armadilha anti-robô: invisível para pessoas. */}
          <div aria-hidden="true"
            className="absolute -left-[9999px] h-0 overflow-hidden">
            <label>
              Não preencha este campo
              <input type="text" tabIndex={-1} autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)} />
            </label>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={marketing}
              className="mt-1"
              onChange={(e) => setMarketing(e.target.checked)} />
            Quero receber novidades e ofertas da loja (opcional)
          </label>
        </div>
      </section>

      <section className="rounded-3xl bg-white p-4 shadow-sm">
        <h2 className="font-bold">5. Pagamento e resumo</h2>
        {quote?.issues?.map((issue: any, i: number) => (
          <p key={i} role="alert"
            className="mt-2 text-sm text-amber-800">
            {issue.message}</p>))}
        <div className="mt-3 space-y-2">
          {(quote?.paymentMethods ?? []).map((method: string) => (
            <label key={method}
              className="flex items-center gap-2 rounded-2xl border p-3">
              <input type="radio" name="pagamento" value={method}
                checked={paymentMethod === method}
                onChange={() => setPaymentMethod(method)} />
              <span className="font-semibold">
                {(PAYMENT_METHOD_LABEL as any)[method] ?? method}
              </span>
              {method === "pix_manual" && totals?.deposit > 0 && (
                <span className="text-xs opacity-70">
                  sinal de {brl(totals.deposit)} para confirmar
                </span>)}
            </label>))}
          {quote && quote.paymentMethods.length === 0 && (
            <p className="text-sm opacity-80">
              Nenhuma forma de pagamento disponível para este
              pedido no momento.</p>)}
        </div>
        {totals && (
          <dl className="mt-4 space-y-1 text-sm">
            <div className="flex justify-between">
              <dt>Subtotal</dt><dd>{brl(totals.subtotal)}</dd></div>
            {totals.discount > 0 && (
              <div className="flex justify-between text-green-800">
                <dt>Desconto do cupom</dt>
                <dd>− {brl(totals.discount)}</dd></div>)}
            <div className="flex justify-between">
              <dt>{fulfillment === "entrega"
                ? "Taxa de entrega" : "Retirada"}</dt>
              <dd>{totals.deliveryFee > 0
                ? brl(totals.deliveryFee) : "grátis"}</dd></div>
            <div className="flex justify-between border-t pt-2 text-base font-bold">
              <dt>Total</dt><dd>{brl(totals.total)}</dd></div>
            {totals.deposit > 0 && (
              <div className="flex justify-between">
                <dt>Sinal para confirmar</dt>
                <dd>{brl(totals.deposit)}</dd></div>)}
          </dl>)}
        <button type="button" disabled={busy || !quote?.canCheckout}
          className="mt-4 w-full rounded-full py-3.5 font-bold text-white disabled:opacity-50"
          style={{ backgroundColor: store.primaryColor }}
          onClick={() => void submit()}>
          {busy ? "Enviando…" : "Finalizar pedido"}
        </button>
        <p className="mt-2 text-center text-xs opacity-70">
          Valores conferidos pela loja no fechamento. Se algo
          mudar, você confirma antes de o pedido ser criado.
        </p>
      </section>
    </main>
  );
}
