/**
 * Repositório público da loja (Fase 9, etapa 1; plano §2.6,
 * §3.1, §3.2). Somente leitura, como papel `anon`, apenas nas
 * views public_storefront_* — a empresa vem do slug resolvido
 * aqui no servidor, nunca do navegador nem do contexto de
 * desenvolvimento. Loja desligada, slug desconhecido e alias de
 * loja desligada respondem o mesmo "não encontrado", sem vazar
 * existência. Nenhuma resposta leva custo, margem, saldo exato,
 * Pix, cupom ou dado de cliente.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  validateStorefrontSlug, type AvailabilityStatus,
} from "@/lib/domain/storefront";
import {
  ApiError, parseOrThrow, storefrontPublicCatalogQuerySchema,
} from "@/lib/validation";

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const dateOnly = (v: unknown): string | null => (v === null
  || v === undefined ? null
  : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10));
const timeOnly = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v).slice(0, 5);

export interface PublicStorefront {
  slug: string;
  displayName: string | null;
  description: string | null;
  primaryColor: string;
  backgroundColor: string;
  whatsapp: string | null;
  instagram: string | null;
  pickupAddress: string | null;
  acceptsPickup: boolean;
  acceptsDelivery: boolean;
  minLeadTimeHours: number;
  bookingHorizonDays: number;
  slotIntervalMinutes: number;
  termsText: string | null;
  cancellationPolicyText: string | null;
  timezone: string;
  reviewsEnabled: boolean;
  logoUrl: string | null;
}

function shapeStore(r: any, extras?: any): PublicStorefront {
  return {
    slug: r.slug,
    displayName: r.display_name,
    description: r.description,
    primaryColor: r.primary_color,
    backgroundColor: r.background_color,
    whatsapp: r.whatsapp,
    instagram: r.instagram,
    pickupAddress: r.pickup_address,
    acceptsPickup: r.accepts_pickup,
    acceptsDelivery: r.accepts_delivery,
    minLeadTimeHours: Number(r.min_lead_time_hours),
    bookingHorizonDays: Number(r.booking_horizon_days),
    slotIntervalMinutes: Number(r.slot_interval_minutes),
    termsText: r.terms_text,
    cancellationPolicyText: r.cancellation_policy_text,
    timezone: r.timezone,
    reviewsEnabled: extras?.reviews_enabled ?? true,
    logoUrl: extras?.has_logo ? `/api/loja/${r.slug}/logo` : null,
  };
}

async function resolveTx(tx: Tx, slugInput: string) {
  // Slug malformado/reservado é indistinguível de inexistente.
  if (validateStorefrontSlug(slugInput))
    throw new ApiError(404, "loja_nao_encontrada",
      "Loja não encontrada.");
  const extrasOf = async (slug: string) => (await tx.query(
    `select * from public.public_storefront_extras where slug=$1`,
    [slug])).rows[0] as any;
  const direct = (await tx.query(
    `select * from public.public_storefronts where slug=$1`,
    [slugInput])).rows[0] as any;
  if (direct)
    return { store: shapeStore(direct, await extrasOf(slugInput)),
      canonicalSlug: slugInput,
      redirectedFrom: null as string | null };
  const alias = (await tx.query(
    `select canonical_slug from public.public_storefront_aliases
      where alias_slug=$1`, [slugInput])).rows[0] as any;
  if (alias) {
    const store = (await tx.query(
      `select * from public.public_storefronts where slug=$1`,
      [alias.canonical_slug])).rows[0] as any;
    if (store)
      return { store: shapeStore(store,
          await extrasOf(alias.canonical_slug)),
        canonicalSlug: alias.canonical_slug as string,
        redirectedFrom: slugInput };
  }
  throw new ApiError(404, "loja_nao_encontrada",
    "Loja não encontrada.");
}

/** Resolve slug/alias de loja LIGADA; desligada não existe aqui. */
export async function resolvePublicStorefront(
  db: Database, slug: string,
) {
  return db.asAnon((tx) => resolveTx(tx, slug));
}

async function catalogTx(
  tx: Tx, canonicalSlug: string,
  query: { q: string; categoria: string },
  productSlug?: string,
) {
  const rows = (await tx.query(
    `select * from public.public_storefront_catalog
      where storefront_slug=$1
        and ($2 = '' or category_slug=$2)
        and ($3 = '' or title ilike '%' || $3 || '%'
             or coalesce(description,'') ilike '%' || $3 || '%'
             or variant_name ilike '%' || $3 || '%'
             or coalesce(flavor_name,'') ilike '%' || $3 || '%'
             or coalesce(category_name,'') ilike '%' || $3 || '%')
        and ($4::text is null or product_slug=$4)
      order by is_featured desc, product_sort_order, title,
               variant_sort_order, variant_name`,
    [canonicalSlug, query.categoria, query.q,
      productSlug ?? null])).rows as any[];
  const productIds = [...new Set(rows.map((r) => r.product_id))];
  const flavors = productIds.length ? (await tx.query(
    `select * from public.public_storefront_product_flavors
      where storefront_slug=$1 and product_id = any($2::uuid[])
      order by flavor_name`,
    [canonicalSlug, productIds])).rows as any[] : [];
  const images = productIds.length ? (await tx.query(
    `select * from public.public_storefront_product_images
      where storefront_slug=$1 and product_id = any($2::uuid[])
      order by is_primary desc, sort_order`,
    [canonicalSlug, productIds])).rows as any[] : [];
  const addonGroups = productIds.length ? (await tx.query(
    `select * from public.public_storefront_addon_groups
      where storefront_slug=$1 and product_id = any($2::uuid[])
      order by sort_order, name`,
    [canonicalSlug, productIds])).rows as any[] : [];
  const addonOptions = productIds.length ? (await tx.query(
    `select * from public.public_storefront_addon_options
      where storefront_slug=$1 and product_id = any($2::uuid[])
      order by sort_order, name`,
    [canonicalSlug, productIds])).rows as any[] : [];

  // Avaliações aprovadas (etapa 4): média/contagem por produto e
  // da loja; sem aprovada, summary é null e nenhuma nota aparece.
  const productReviewRows = productIds.length
    ? (await tx.query(
      `select * from public.public_storefront_product_reviews
       where storefront_slug=$1 and product_id = any($2::uuid[])`,
      [canonicalSlug, productIds])).rows as any[] : [];
  const productReviews = new Map(productReviewRows.map((r) => [
    r.product_id, { average: num(r.rating_average),
      count: Number(r.review_count) }]));

  const products: any[] = [];
  for (const r of rows) {
    let product = products.find((p) => p.id === r.product_id);
    if (!product) {
      product = {
        id: r.product_id,
        slug: r.product_slug,
        title: r.title,
        description: r.description,
        isFeatured: r.is_featured,
        category: r.category_id ? { id: r.category_id,
          name: r.category_name, slug: r.category_slug } : null,
        minQty: Number(r.min_qty),
        flavors: flavors
          .filter((f) => f.product_id === r.product_id)
          .map((f) => ({ id: f.flavor_id, name: f.flavor_name })),
        images: images
          .filter((i) => i.product_id === r.product_id)
          .map((i) => ({ id: i.image_id, altText: i.alt_text,
            isPrimary: i.is_primary,
            url: `/api/loja/${canonicalSlug}/fotos/${i.image_id}` })),
        addonGroups: addonGroups
          .filter((g) => g.product_id === r.product_id)
          .map((g) => ({ id: g.group_id, name: g.name,
            description: g.description,
            minChoices: Number(g.min_choices),
            maxChoices: Number(g.max_choices),
            options: addonOptions
              .filter((o) => o.product_id === r.product_id
                && o.group_id === g.group_id)
              .map((o) => ({ id: o.option_id, name: o.name,
                description: o.description, price: num(o.price) })),
          })),
        variants: [],
        reviewSummary: productReviews.get(r.product_id) ?? null,
      };
      products.push(product);
    }
    product.variants.push({
      id: r.variant_id,
      name: r.variant_name,
      sizeLabel: r.size_label,
      netWeightG: num(r.net_weight_g),
      flavor: r.flavor_id
        ? { id: r.flavor_id, name: r.flavor_name } : null,
      price: num(r.price),
      saleMode: r.sale_mode,
      minQty: Number(r.min_qty),
      maxQty: num(r.max_qty),
      leadTimeHours: Number(r.lead_time_hours),
      availabilityStatus:
        r.availability_status as AvailabilityStatus,
    });
  }
  return products;
}

async function storeExtrasTx(tx: Tx, canonicalSlug: string) {
  const hours = (await tx.query(
    `select * from public.public_storefront_hours
      where storefront_slug=$1 order by weekday, opens_at`,
    [canonicalSlug])).rows.map((r: any) => ({
      weekday: Number(r.weekday), opensAt: timeOnly(r.opens_at),
      closesAt: timeOnly(r.closes_at),
      allowsPickup: r.allows_pickup,
      allowsDelivery: r.allows_delivery }));
  const exceptions = (await tx.query(
    `select * from public.public_storefront_calendar_exceptions
      where storefront_slug=$1 order by exception_date`,
    [canonicalSlug])).rows.map((r: any) => ({
      exceptionDate: dateOnly(r.exception_date), kind: r.kind,
      opensAt: timeOnly(r.opens_at),
      closesAt: timeOnly(r.closes_at),
      allowsPickup: r.allows_pickup,
      allowsDelivery: r.allows_delivery,
      publicMessage: r.public_message }));
  const deliveryZones = (await tx.query(
    `select * from public.public_storefront_delivery_zones
      where storefront_slug=$1 order by sort_order, name`,
    [canonicalSlug])).rows.map((r: any) => ({
      id: r.id, name: r.name,
      neighborhoods: r.neighborhoods ?? [],
      cepRanges: r.cep_ranges ?? [],
      deliveryFee: num(r.delivery_fee),
      minOrderAmount: num(r.min_order_amount),
      freeShippingFrom: num(r.free_shipping_from),
      extraLeadTimeHours: Number(r.extra_lead_time_hours) }));
  const summaryRow = (await tx.query(
    `select * from public.public_storefront_review_summary
     where storefront_slug=$1`, [canonicalSlug],
  )).rows[0] as any;
  const reviewSummary = summaryRow
    ? { average: num(summaryRow.rating_average),
        count: Number(summaryRow.review_count) } : null;
  const recentReviews = (await tx.query(
    `select * from public.public_storefront_reviews
     where storefront_slug=$1
     order by created_at desc limit 20`, [canonicalSlug],
  )).rows.map((r: any) => ({
    id: r.review_id, rating: Number(r.rating),
    text: r.review_text, displayName: r.display_name,
    productId: r.product_id, productTitle: r.product_title,
    storeReply: r.store_reply,
    createdAt: r.created_at instanceof Date
      ? r.created_at.toISOString() : String(r.created_at),
  }));
  return { hours, exceptions, deliveryZones, reviewSummary,
    recentReviews };
}

/**
 * Catálogo público somente leitura. A query é estrita: parâmetro
 * desconhecido (ex.: price, companyId) é recusado.
 */
export async function getPublicCatalog(
  db: Database, slug: string, rawQuery: unknown = {},
) {
  const query = parseOrThrow(
    storefrontPublicCatalogQuerySchema, rawQuery);
  return db.asAnon(async (tx) => {
    const resolved = await resolveTx(tx, slug);
    const products = await catalogTx(
      tx, resolved.canonicalSlug, query);
    const extras = await storeExtrasTx(tx, resolved.canonicalSlug);
    const categories = [...new Map(products
      .filter((p) => p.category)
      .map((p) => [p.category.slug, p.category])).values()];
    return { store: resolved.store,
      canonicalSlug: resolved.canonicalSlug,
      redirectedFrom: resolved.redirectedFrom,
      categories, products, ...extras };
  });
}

export async function getPublicProduct(
  db: Database, slug: string, productSlug: string,
) {
  return db.asAnon(async (tx) => {
    const resolved = await resolveTx(tx, slug);
    const products = await catalogTx(tx, resolved.canonicalSlug,
      { q: "", categoria: "" }, productSlug);
    if (!products.length)
      throw new ApiError(404, "produto_nao_encontrado",
        "Produto não encontrado nesta loja.");
    const extras = await storeExtrasTx(tx, resolved.canonicalSlug);
    return { store: resolved.store,
      canonicalSlug: resolved.canonicalSlug,
      redirectedFrom: resolved.redirectedFrom,
      product: products[0], ...extras };
  });
}

/**
 * Foto só de produto publicado e válido daquela loja. Devolve o
 * caminho apenas para a rota ler os bytes — nunca para o cliente.
 */
export async function getPublicProductImage(
  db: Database, slug: string, imageId: string,
) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(imageId))
    throw new ApiError(404, "foto_nao_encontrada",
      "Foto não encontrada.");
  const resolved = await db.asAnon((tx) => resolveTx(tx, slug));
  // Função de imagem é do login mínimo (app_server, 042/F9).
  const row = await db.asServer(async (tx) =>
    (await tx.query(
      `select * from app.public_storefront_image($1, $2::uuid)`,
      [resolved.canonicalSlug, imageId])).rows[0] as any);
  if (!row)
    throw new ApiError(404, "foto_nao_encontrada",
      "Foto não encontrada.");
  return { storagePath: row.storage_path as string,
    mimeType: row.mime_type as string };
}
