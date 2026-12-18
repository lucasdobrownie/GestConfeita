/**
 * Vitrine pública da loja (Fase 9, etapa 1): somente leitura,
 * mobile-first, sem navegação interna. Preço/disponibilidade vêm
 * do servidor; sem foto, espaço neutro com o nome (nunca imagem
 * de outro produto). Etapa 2: compra pelo formulário do produto
 * e botão de carrinho; item esgotado não ganha botão fingido.
 */
import { availabilityLabel, reviewSummaryLabel }
  from "@/lib/domain/storefront";
import { CartButton, ProductPurchaseForm }
  from "@/components/StorefrontCheckout";
import { StorefrontShare }
  from "@/components/StorefrontShare";
import { SignedImage } from "@/components/SignedImage";

const brl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const WEEKDAYS = ["Domingo", "Segunda", "Terça", "Quarta",
  "Quinta", "Sexta", "Sábado"];

export function ReviewStars({ rating }: { rating: number }) {
  return (
    <span aria-label={`Nota ${rating} de 5`}
      className="font-bold tracking-wide">
      {"★".repeat(rating)}{"☆".repeat(5 - rating)}
    </span>
  );
}

export function StorefrontReviews({ reviews, summary }: {
  reviews: any[]; summary: any;
}) {
  const label = summary ? reviewSummaryLabel(summary) : null;
  if (!label || !reviews?.length) return null;
  return (
    <section aria-label="Avaliações de clientes"
      className="mx-auto w-full max-w-5xl px-4 pb-8">
      <div className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
        <h2 className="font-bold">
          Avaliações de clientes · {label}
        </h2>
        <ul className="mt-3 space-y-4">
          {reviews.map((r: any) => (
            <li key={r.id} className="border-t pt-3 first:border-0 first:pt-0">
              <p className="flex flex-wrap items-baseline gap-2 text-sm">
                <ReviewStars rating={r.rating} />
                <span className="font-semibold">{r.displayName}</span>
                {r.productTitle && (
                  <span className="opacity-70">{r.productTitle}</span>)}
              </p>
              {r.text && (
                <p className="mt-1 whitespace-pre-line text-sm">
                  {r.text}</p>)}
              {r.storeReply && (
                <p className="mt-2 rounded-2xl bg-neutral-100 p-3 text-sm">
                  <span className="font-semibold">
                    Resposta da loja: </span>{r.storeReply}</p>)}
            </li>))}
        </ul>
      </div>
    </section>
  );
}

export function StorefrontHeader({ store, reviewSummary }: {
  store: any; reviewSummary?: any;
}) {
  const summaryLabel = reviewSummary
    ? reviewSummaryLabel(reviewSummary) : null;
  return (
    <header className="px-4 pb-2 pt-8 text-center">
      {store.logoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={store.logoUrl}
          alt={`Logo de ${store.displayName ?? "loja"}`}
          className="mx-auto mb-3 h-20 w-20 rounded-3xl object-contain" />)}
      <h1 className="text-3xl font-bold"
        style={{ color: store.primaryColor }}>
        {store.displayName ?? "Loja"}
      </h1>
      {summaryLabel && (
        <p className="mt-1 text-sm font-semibold"
          style={{ color: store.primaryColor }}>
          ★ {summaryLabel}
        </p>)}
      {store.description && (
        <p className="mx-auto mt-2 max-w-xl text-sm opacity-80">
          {store.description}
        </p>)}
      <div className="mt-4 flex flex-wrap justify-center gap-2 text-sm">
        {store.whatsapp && (
          <a className="rounded-full px-4 py-2 font-semibold text-white"
            style={{ backgroundColor: store.primaryColor }}
            href={`https://wa.me/${store.whatsapp}`}
            target="_blank" rel="noreferrer">
            WhatsApp
          </a>)}
        {store.instagram && (
          <a className="rounded-full border px-4 py-2 font-semibold"
            style={{ borderColor: store.primaryColor,
              color: store.primaryColor }}
            href={`https://instagram.com/${store.instagram}`}
            target="_blank" rel="noreferrer">
            @{store.instagram}
          </a>)}
      </div>
      {(store.acceptsPickup || store.acceptsDelivery) && (
        <p className="mt-3 text-xs opacity-70">
          {store.acceptsPickup && store.acceptsDelivery
            ? "Retirada e entrega"
            : store.acceptsPickup ? "Somente retirada"
              : "Somente entrega"}
          {store.pickupAddress
            ? ` · Retirada: ${store.pickupAddress}` : ""}
        </p>)}
    </header>
  );
}

export function ProductCard({ store, product }: {
  store: any; product: any;
}) {
  const image = product.images?.[0];
  const prices = product.variants
    .map((v: any) => v.price).filter((p: any) => p !== null);
  const minPrice = prices.length ? Math.min(...prices) : null;
  return (
    <article className="overflow-hidden rounded-3xl bg-white shadow-sm">
      <a href={`/loja/${store.slug}/produto/${product.slug}`}
        className="block">
        {image ? (
          // Foto real do produto publicado; URL assinada
          // curta renovada no erro (3.5).
          <SignedImage src={image.url}
            storefront={{ slug: store.slug, imageId: image.id }}
            alt={image.altText ?? product.title}
            className="aspect-[4/3] w-full object-cover" />
        ) : (
          <div aria-hidden="true"
            className="flex aspect-[4/3] w-full items-center justify-center px-4 text-center"
            style={{ backgroundColor: store.backgroundColor,
              color: store.primaryColor }}>
            <span className="text-lg font-semibold">
              {product.title}
            </span>
          </div>
        )}
        <div className="p-4">
          {product.category && (
            <p className="text-xs font-semibold uppercase tracking-wide opacity-60">
              {product.category.name}
            </p>)}
          <h2 className="mt-1 text-lg font-bold">{product.title}</h2>
          {product.reviewSummary
              && reviewSummaryLabel(product.reviewSummary) && (
            <p className="mt-0.5 text-xs font-semibold"
              style={{ color: store.primaryColor }}>
              ★ {reviewSummaryLabel(product.reviewSummary)}
            </p>)}
          {product.description && (
            <p className="mt-1 line-clamp-2 text-sm opacity-75">
              {product.description}
            </p>)}
          <p className="mt-2 font-bold"
            style={{ color: store.primaryColor }}>
            {prices.length > 1 ? `a partir de ${brl(minPrice)}`
              : brl(minPrice)}
          </p>
          <ul className="mt-2 space-y-1 text-xs opacity-80">
            {product.variants.map((v: any) => (
              <li key={v.id} className="flex justify-between gap-2">
                <span>{v.name}
                  {v.flavor ? ` · ${v.flavor.name}` : ""}
                  {v.sizeLabel ? ` · ${v.sizeLabel}` : ""}</span>
                <span>{availabilityLabel(v.availabilityStatus)}</span>
              </li>))}
          </ul>
        </div>
      </a>
    </article>
  );
}

export function StorefrontInfo({ store, hours, exceptions,
  deliveryZones }: {
  store: any; hours: any[]; exceptions: any[];
  deliveryZones: any[];
}) {
  return (
    <section className="mx-auto w-full max-w-5xl px-4 pb-16">
      <div className="grid gap-4 sm:grid-cols-2">
        {hours.length > 0 && (
          <div className="rounded-3xl bg-white p-4 shadow-sm">
            <h2 className="font-bold">Horários de atendimento</h2>
            <ul className="mt-2 space-y-1 text-sm">
              {hours.map((h: any, i: number) => (
                <li key={i} className="flex justify-between gap-2">
                  <span>{WEEKDAYS[h.weekday]}</span>
                  <span>{h.opensAt}–{h.closesAt}
                    {" · "}
                    {h.allowsPickup && h.allowsDelivery
                      ? "retirada e entrega"
                      : h.allowsPickup ? "retirada" : "entrega"}
                  </span>
                </li>))}
            </ul>
            {exceptions.length > 0 && (
              <ul className="mt-3 space-y-1 text-sm opacity-80">
                {exceptions.map((e: any, i: number) => (
                  <li key={i}>
                    {e.exceptionDate.split("-").reverse().join("/")}
                    {": "}
                    {e.kind === "fechado" ? "fechado"
                      : `${e.opensAt}–${e.closesAt}`}
                    {e.publicMessage ? ` — ${e.publicMessage}` : ""}
                  </li>))}
              </ul>)}
          </div>)}
        {store.acceptsDelivery && deliveryZones.length > 0 && (
          <div className="rounded-3xl bg-white p-4 shadow-sm">
            <h2 className="font-bold">Zonas de entrega</h2>
            <ul className="mt-2 space-y-2 text-sm">
              {deliveryZones.map((z: any) => (
                <li key={z.id}>
                  <span className="font-semibold">{z.name}</span>
                  {" · "}{brl(z.deliveryFee)}
                  {z.freeShippingFrom !== null
                    ? ` · grátis a partir de ${brl(z.freeShippingFrom)}`
                    : ""}
                  {z.neighborhoods.length > 0 && (
                    <span className="block opacity-75">
                      {z.neighborhoods.join(", ")}
                    </span>)}
                </li>))}
            </ul>
          </div>)}
      </div>
      {(store.termsText || store.cancellationPolicyText) && (
        <div className="mt-4 rounded-3xl bg-white p-4 text-sm shadow-sm">
          {store.termsText && (<>
            <h2 className="font-bold">Termos</h2>
            <p className="mt-1 whitespace-pre-line opacity-85">
              {store.termsText}</p>
          </>)}
          {store.cancellationPolicyText && (<>
            <h2 className="mt-3 font-bold">
              Política de cancelamento</h2>
            <p className="mt-1 whitespace-pre-line opacity-85">
              {store.cancellationPolicyText}</p>
          </>)}
        </div>)}
    </section>
  );
}

export function StorefrontCatalog({ data }: { data: any }) {
  const { store, products, categories } = data;
  return (
    <div className="min-h-screen"
      style={{ backgroundColor: store.backgroundColor }}>
      <StorefrontHeader store={store}
        reviewSummary={data.reviewSummary} />
      <StorefrontShare slug={store.slug}
        color={store.primaryColor} />
      <form method="get" action={`/loja/${store.slug}`}
        className="mx-auto flex w-full max-w-xl gap-2 px-4 pb-3">
        <label className="sr-only" htmlFor="busca-loja">
          Buscar no catálogo</label>
        <input id="busca-loja" name="q" type="search"
          placeholder="Buscar produto, sabor ou categoria"
          className="w-full rounded-full border bg-white px-4 py-2.5 shadow-sm outline-none"
          style={{ borderColor: store.primaryColor }} />
        <button type="submit"
          className="rounded-full px-4 py-2.5 font-semibold text-white"
          style={{ backgroundColor: store.primaryColor }}>
          Buscar
        </button>
      </form>
      {categories.length > 1 && (
        <nav aria-label="Categorias"
          className="flex gap-2 overflow-x-auto px-4 pb-2">
          <a href={`/loja/${store.slug}`}
            className="whitespace-nowrap rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
            Tudo
          </a>
          {categories.map((c: any) => (
            <a key={c.slug}
              href={`/loja/${store.slug}?categoria=${c.slug}`}
              className="whitespace-nowrap rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
              {c.name}
            </a>))}
        </nav>)}
      <main className="mx-auto w-full max-w-5xl px-4 py-4">
        {products.length === 0 ? (
          <p className="rounded-3xl bg-white p-6 text-center text-sm shadow-sm">
            Nenhum produto publicado no momento.
          </p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {products.map((p: any) => (
              <ProductCard key={p.id} store={store} product={p} />
            ))}
          </div>)}
      </main>
      <StorefrontReviews reviews={data.recentReviews ?? []}
        summary={data.reviewSummary} />
      <StorefrontInfo store={store} hours={data.hours}
        exceptions={data.exceptions}
        deliveryZones={data.deliveryZones} />
      <CartButton slug={store.slug}
        primaryColor={store.primaryColor} />
    </div>
  );
}

export function StorefrontProductDetail({ data }: { data: any }) {
  const { store, product } = data;
  const image = product.images?.[0];
  return (
    <div className="min-h-screen"
      style={{ backgroundColor: store.backgroundColor }}>
      <StorefrontHeader store={store}
        reviewSummary={data.reviewSummary} />
      <main className="mx-auto w-full max-w-3xl px-4 py-4">
        <a href={`/loja/${store.slug}`}
          className="text-sm font-semibold"
          style={{ color: store.primaryColor }}>
          ← Voltar ao catálogo
        </a>
        <article
          className="mt-3 overflow-hidden rounded-3xl bg-white shadow-sm">
          {image ? (
            <SignedImage src={image.url}
              storefront={{ slug: store.slug, imageId: image.id }}
              alt={image.altText ?? product.title}
              className="aspect-[4/3] w-full object-cover" />
          ) : (
            <div aria-hidden="true"
              className="flex aspect-[4/3] w-full items-center justify-center px-4 text-center"
              style={{ backgroundColor: store.backgroundColor,
                color: store.primaryColor }}>
              <span className="text-2xl font-semibold">
                {product.title}
              </span>
            </div>)}
          <div className="p-4 sm:p-6">
            {product.category && (
              <p className="text-xs font-semibold uppercase tracking-wide opacity-60">
                {product.category.name}
              </p>)}
            <h2 className="mt-1 text-2xl font-bold">
              {product.title}</h2>
            {product.reviewSummary
                && reviewSummaryLabel(product.reviewSummary) && (
              <p className="mt-1 text-sm font-semibold"
                style={{ color: store.primaryColor }}>
                ★ {reviewSummaryLabel(product.reviewSummary)}
              </p>)}
            {product.description && (
              <p className="mt-2 whitespace-pre-line text-sm opacity-85">
                {product.description}
              </p>)}
            {product.flavors.length > 0 && (
              <p className="mt-3 text-sm">
                <span className="font-semibold">Sabores: </span>
                {product.flavors.map((f: any) => f.name).join(", ")}
              </p>)}
            <h3 className="mt-5 font-bold">Opções</h3>
            <ul className="mt-2 divide-y">
              {product.variants.map((v: any) => (
                <li key={v.id} className="py-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-semibold">{v.name}
                      {v.flavor ? ` · ${v.flavor.name}` : ""}
                      {v.sizeLabel ? ` · ${v.sizeLabel}` : ""}
                    </span>
                    <span className="font-bold"
                      style={{ color: store.primaryColor }}>
                      {brl(v.price)}
                    </span>
                  </div>
                  <p className="mt-1 text-xs opacity-75">
                    {availabilityLabel(v.availabilityStatus)}
                    {v.saleMode === "sob_encomenda"
                      && v.leadTimeHours > 0
                      ? ` · antecedência mínima de ${v.leadTimeHours}h`
                      : ""}
                    {v.minQty > 1
                      ? ` · mínimo de ${v.minQty} por pedido` : ""}
                    {v.maxQty
                      ? ` · máximo de ${v.maxQty} por pedido` : ""}
                  </p>
                </li>))}
            </ul>
            {product.addonGroups.length > 0 && (<>
              <h3 className="mt-5 font-bold">Adicionais</h3>
              {product.addonGroups.map((g: any) => (
                <div key={g.id} className="mt-3">
                  <p className="text-sm font-semibold">{g.name}
                    <span className="font-normal opacity-70">
                      {" "}({g.minChoices > 0
                        ? `escolha de ${g.minChoices} a ${g.maxChoices}`
                        : `até ${g.maxChoices}, opcional`})
                    </span>
                  </p>
                  {g.description && (
                    <p className="text-xs opacity-75">
                      {g.description}</p>)}
                  <ul className="mt-1 space-y-1 text-sm">
                    {g.options.map((o: any) => (
                      <li key={o.id}
                        className="flex justify-between gap-2">
                        <span>{o.name}</span>
                        <span>{o.price > 0
                          ? `+ ${brl(o.price)}` : "sem custo"}</span>
                      </li>))}
                  </ul>
                </div>))}
            </>)}
            <ProductPurchaseForm store={store} product={product} />
          </div>
        </article>
        <div className="mt-4">
          <StorefrontShare slug={store.slug}
            productSlug={product.slug}
            color={store.primaryColor} />
        </div>
      </main>
      <StorefrontReviews
        reviews={(data.recentReviews ?? [])
          .filter((r: any) => r.productId === product.id)}
        summary={product.reviewSummary} />
      <StorefrontReviews
        reviews={(data.recentReviews ?? [])
          .filter((r: any) => r.productId === product.id)}
        summary={product.reviewSummary} />
      <StorefrontInfo store={store} hours={data.hours}
        exceptions={data.exceptions}
        deliveryZones={data.deliveryZones} />
      <CartButton slug={store.slug}
        primaryColor={store.primaryColor} />
    </div>
  );
}
