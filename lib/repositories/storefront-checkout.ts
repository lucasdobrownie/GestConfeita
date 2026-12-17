/**
 * Carrinho, cotação, checkout e acompanhamento da loja
 * (Fase 9, etapa 2; plano §2.3, §2.4, §2.6, §3.2–§3.6).
 *
 * - O navegador manda só IDs, quantidades, opções e observação
 *   curta (schema estrito). Preço, adicional, cupom, zona/taxa,
 *   sinal e janela são recalculados aqui, no servidor, na cotação
 *   e de novo no fechamento dentro da mesma transação.
 * - Mudança entre cotação e fechamento NÃO cria pedido: devolve
 *   nova cotação para reconfirmação. Cotação não reserva estoque
 *   nem cupom; o checkout segura pronta entrega (espera com prazo
 *   do sinal) e reserva o cupom, sem duplicar em retry
 *   (idempotência + hash de conteúdo).
 * - O pedido nasce como a MESMA encomenda do painel
 *   (origin/approval_channel `loja`), com snapshots congelados.
 *   Com sinal, aguarda (verificação/expiração são da etapa 3);
 *   sem sinal e dentro da política de pagar na retirada/entrega,
 *   confirma na criação reutilizando reserva/produção/financeiro
 *   uma única vez. Ingrediente não é reservado no checkout sob
 *   encomenda — a reserva de insumos nasce na confirmação.
 * - Escrita como papel `storefront_server` com ator `loja`
 *   (db.asStorefrontServer); a empresa vem do slug resolvido
 *   aqui. Custo, margem, saldo exato, Pix e dado de cliente
 *   nunca aparecem em resposta pública.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  formatPhoneBR, normalizePhoneBR, normalizeUf,
  normalizeZipCode,
} from "@/lib/domain/customers";
import {
  demandDueAt, demandRecipeMath, isWorkingDateKey,
  plannedDateForDemand,
} from "@/lib/domain/production";
import {
  addDaysToDateKey, dateKeyInTimezone, diffDateKeys,
  documentNumberLabel, yearInTimezone, zonedTimeToUtc,
} from "@/lib/domain/sales";
import {
  centsToNumeric, computeDepositRequiredCents, fromCents,
  toCents,
} from "@/lib/domain/sales-totals";
import {
  availablePaymentMethods, canCustomerCancel, canReviewOrder,
  canDeclareOrUploadProof, computeCouponDiscount,
  couponEligibleCents, couponValidityIssue, displayFirstName,
  initialOrderState, maskDeliveryAddress, normalizeCouponCode,
  PAYMENT_METHOD_LABEL, paymentStateLabel, pixVisibleForOrder,
  honeypotTriggered, MAX_CART_TOTAL_QTY, MAX_ORDER_TOTAL_CENTS,
  normalizeNeighborhood, reviewStatusLabel, trackingStatusLabel,
  validateAddonSelection, validateStorefrontSlug, windowDayRule,
  windowStartsForRanges, type CouponType,
  type StorefrontPaymentMethod, type StorefrontWindow,
} from "@/lib/domain/storefront";
import {
  ApiError, parseOrThrow, storefrontCartItemSchema,
  storefrontCheckoutSchema, storefrontQuoteSchema,
  storefrontWindowsQuerySchema,
  type StorefrontCartItemInput, type StorefrontCheckoutInput,
  type StorefrontQuoteInput,
} from "@/lib/validation";
import { audit, type Ctx } from "@/lib/repositories";
import { upsertNotificationTx }
  from "@/lib/repositories/notifications-core";
import { integrateOrderConfirmedTx }
  from "@/lib/repositories/finance-integrations";
import {
  capacityDaysMapTx, productionSettingsTx,
  syncProductionDemandsTx,
} from "@/lib/repositories/production";
import {
  insertEventTx, orderLabelOf, settingsTx,
} from "@/lib/repositories/sales";
import { reserveOrderStockTx }
  from "@/lib/repositories/sales-stock";
import {
  reserveStockTx, stockAvailabilityTx,
} from "@/lib/repositories/stock-contract";
import {
  assertStorefrontRateLimit, resolveStorefrontScope,
} from "@/lib/repositories/storefront-abuse";
import { z } from "zod";

export interface StorefrontCheckoutOpts {
  now?: Date;
  /** IP do visitante p/ anti-abuso (só o hash é gravado). */
  ip?: string | null;
}
const nowOf = (opts?: StorefrontCheckoutOpts) =>
  opts?.now ?? new Date();
const sha256 = (v: string) =>
  createHash("sha256").update(v).digest("hex");
const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString() : String(v);
const dateOnly = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
      : String(v).slice(0, 10);
const timeOnly = (v: unknown): string =>
  v === null || v === undefined ? "" : String(v).slice(0, 5);

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) =>
    `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
const contentHash = (value: unknown) =>
  sha256(stableStringify(value));

/**
 * Token de acompanhamento derivado da chave de idempotência do
 * checkout: retry devolve o MESMO link sem guardar o token em
 * claro (só o hash mora no banco). A entropia é a da chave, que
 * a tela gera aleatória (UUID) por tentativa de compra.
 */
function trackingTokenFor(companyId: string, key: string): string {
  return createHash("sha256")
    .update(`gestconfeita-loja-acompanhamento:${companyId}:${key}`)
    .digest("base64url");
}

interface Issue { code: string; message: string }
interface StoreContext {
  companyId: string;
  slug: string;
  settings: any;
  priv: any;
  salesSettings: Awaited<ReturnType<typeof settingsTx>>;
  timezone: string;
  ctx: Ctx;
}

async function resolveStoreTx(
  tx: Tx, slugInput: string,
): Promise<StoreContext> {
  const notFound = () => new ApiError(404, "loja_nao_encontrada",
    "Loja não encontrada.");
  if (validateStorefrontSlug(slugInput)) throw notFound();
  let settings = (await tx.query(
    `select s.company_id, s.slug, s.is_enabled, s.display_name, s.description, s.primary_color, s.background_color, s.whatsapp, s.instagram, s.pickup_address, s.min_lead_time_hours, s.booking_horizon_days, s.slot_interval_minutes, s.max_orders_per_slot, s.deposit_payment_deadline_minutes, s.accepts_pickup, s.accepts_delivery, s.accepts_pay_on_pickup, s.accepts_pay_on_delivery, s.accept_made_to_order_without_capacity, s.show_low_stock, s.low_stock_threshold, s.reviews_enabled, s.review_moderation_required, s.terms_text, s.cancellation_policy_text, s.created_at, s.updated_at, s.updated_by from public.storefront_settings s
     join public.companies co on co.id = s.company_id
       and co.status = 'ativa' and co.deleted_at is null
     where s.slug = $1 and s.is_enabled`, [slugInput])).rows[0] as any;
  if (!settings) {
    const alias = (await tx.query(
      `select s.* from public.storefront_slug_aliases a
       join public.storefront_settings s
         on s.company_id = a.company_id and s.is_enabled
       join public.companies co on co.id = s.company_id
         and co.status = 'ativa' and co.deleted_at is null
       where a.slug = $1`, [slugInput])).rows[0] as any;
    settings = alias;
  }
  if (!settings) throw notFound();
  const companyId = settings.company_id as string;
  // Contexto confiável: a empresa do slug revalidado (loja
  // ligada, empresa ativa) tem de ser a do contexto da
  // transação — slug trocado entre resolução e transação não
  // atravessa para outra empresa.
  const contextCompany = (await tx.query(
    `select app.current_storefront_company() as company_id`,
  )).rows[0] as any;
  if (contextCompany?.company_id !== companyId) throw notFound();
  const ctx: Ctx = { userId: null, companyId, actorKind: "loja" };
  // Pix só pela função controlada (a loja não lê a tabela
  // privada direto — 038).
  const priv = (await tx.query(
    `select * from app.storefront_pix_for_checkout($1)`,
    [companyId])).rows[0] as any ?? null;
  const salesSettings = await settingsTx(tx, ctx);
  return { companyId, slug: settings.slug, settings, priv,
    salesSettings, timezone: salesSettings.timezone, ctx };
}

// ------------------------------------------------------- precificação
interface PricedAddon {
  optionId: string; groupId: string; groupName: string;
  name: string; priceCents: number;
  linkedVariantId: string | null;
  linkedStockItemId: string | null;
  linkedStockKind: string | null;
  stockQtyPerUnit: number;
}
interface PricedLine {
  variantId: string; productId: string; categoryId: string | null;
  title: string; variantName: string; flavorId: string | null;
  flavorName: string | null; sizeLabel: string | null;
  sku: string | null; saleMode: string; quantity: number;
  unitPriceCents: number; lineItemsCents: number;
  addons: PricedAddon[]; addonsCents: number; lineTotalCents: number;
  note: string | null; leadTimeHours: number;
  stockItemId: string | null; stockKind: string | null;
  stockLocationId: string | null;
  recipeId: string | null; recipeVersionId: string | null;
  recipeScaleFactor: number | null; recipeYieldQty: number | null;
  variantYieldQty: number | null;
  prepMinutes: number | null;
  recipePrepMinutes: number | null;
  recipeLaborMinutes: number | null;
  categoryName: string | null;
}

/** Mescla linhas idênticas (variação+sabor+adicionais+observação). */
function normalizeCartItems(
  items: StorefrontCartItemInput[],
): StorefrontCartItemInput[] {
  const merged = new Map<string, StorefrontCartItemInput>();
  for (const item of items) {
    const addonOptionIds = [...new Set(item.addonOptionIds ?? [])]
      .sort();
    const key = stableStringify({
      v: item.variantId, f: item.flavorId ?? null,
      a: addonOptionIds, n: item.note ?? null });
    const current = merged.get(key);
    if (current) current.quantity += item.quantity;
    else merged.set(key, { ...item,
      flavorId: item.flavorId ?? null, addonOptionIds,
      note: item.note ?? null });
  }
  return [...merged.values()].sort((a, b) =>
    a.variantId.localeCompare(b.variantId));
}

async function priceCartTx(
  tx: Tx, store: StoreContext,
  rawItems: StorefrontCartItemInput[],
): Promise<{ lines: PricedLine[]; warnings: Issue[] }> {
  const items = normalizeCartItems(rawItems);
  const warnings: Issue[] = [];
  const lines: PricedLine[] = [];
  for (const item of items) {
    // Mesmo predicado de validade da vitrine (etapa 1), com os
    // fatos internos de que o checkout precisa e a vitrine não vê.
    const row = (await tx.query(
      `select vv.*, sv.stock_location_id,
         p.prep_minutes as product_prep_minutes,
         p.lead_time_hours as product_lead_time_hours,
         sp.lead_time_hours_override,
         v.sku, v.yield_qty as variant_yield_qty,
         si.id as stock_item_id, si.item_kind as stock_kind,
         coalesce(sv.stock_location_id, (
           select d.id from public.stock_locations d
           where d.company_id = vv.company_id and d.is_default
             and d.deleted_at is null and d.is_active limit 1))
           as effective_location_id
       from public.storefront_valid_variants vv
       join public.storefront_variants sv
         on sv.company_id = vv.company_id
        and sv.product_variant_id = vv.variant_id
       join public.products p
         on p.company_id = vv.company_id and p.id = vv.product_id
       join public.storefront_products sp
         on sp.company_id = vv.company_id
        and sp.product_id = vv.product_id
       join public.product_variants v
         on v.company_id = vv.company_id and v.id = vv.variant_id
       left join public.stock_items si
         on si.company_id = vv.company_id
        and si.product_variant_id = vv.variant_id
        and si.deleted_at is null
       where vv.company_id = $1 and vv.variant_id = $2`,
      [store.companyId, item.variantId])).rows[0] as any;
    if (!row) {
      warnings.push({ code: "item_indisponivel",
        message: "Um item do carrinho não está mais disponível "
          + "nesta loja e foi removido da cotação." });
      continue;
    }
    if (item.quantity < Number(row.min_qty)
        || (row.max_qty !== null
          && item.quantity > Number(row.max_qty))) {
      throw new ApiError(400, "quantidade_invalida",
        `Quantidade de “${row.title}” fora do permitido `
        + `(mínimo ${row.min_qty}`
        + `${row.max_qty ? `, máximo ${row.max_qty}` : ""} `
        + "por pedido).");
    }
    // Sabor: o da variação ou um sabor ativo do produto.
    let flavorId: string | null = row.flavor_id ?? null;
    let flavorName: string | null = row.flavor_name ?? null;
    if (item.flavorId && item.flavorId !== flavorId) {
      const flavor = (await tx.query(
        `select f.id, f.name from public.product_flavors pf
         join public.flavors f
           on f.company_id = pf.company_id and f.id = pf.flavor_id
          and f.is_active and f.deleted_at is null
         where pf.company_id = $1 and pf.product_id = $2
           and pf.flavor_id = $3`,
        [store.companyId, row.product_id, item.flavorId],
      )).rows[0] as any;
      if (!flavor) {
        warnings.push({ code: "sabor_indisponivel",
          message: `O sabor escolhido de “${row.title}” não está `
            + "mais disponível e o item foi removido da cotação." });
        continue;
      }
      flavorId = flavor.id;
      flavorName = flavor.name;
    }
    // Adicionais: grupos do produto, mínimo/máximo e preço do
    // servidor; opção desconhecida/inativa é recusada.
    const groups = (await tx.query(
      `select g.id, g.name, g.min_choices, g.max_choices
       from public.storefront_product_addon_groups link
       join public.storefront_addon_groups g
         on g.company_id = link.company_id and g.id = link.group_id
        and g.is_active and g.deleted_at is null
       where link.company_id = $1 and link.product_id = $2
         and link.is_active
       order by link.sort_order, g.name`,
      [store.companyId, row.product_id])).rows as any[];
    const options = groups.length ? (await tx.query(
      `select o.*, si.id as linked_stock_item_id,
         si.item_kind as linked_stock_kind
       from public.storefront_addon_options o
       left join public.stock_items si
         on si.company_id = o.company_id
        and si.product_variant_id = o.linked_variant_id
        and si.deleted_at is null
       where o.company_id = $1
         and o.group_id = any($2::uuid[])
         and o.is_active and o.deleted_at is null
         and (o.linked_variant_id is null or exists (
           select 1 from public.product_variants lv
           where lv.company_id = o.company_id
             and lv.id = o.linked_variant_id
             and lv.is_active and lv.deleted_at is null))
       order by o.sort_order, o.name`,
      [store.companyId, groups.map((g) => g.id)])).rows as any[] : [];
    const selectionError = validateAddonSelection(
      groups.map((g) => ({ id: g.id, name: g.name,
        minChoices: Number(g.min_choices),
        maxChoices: Number(g.max_choices),
        optionIds: options.filter((o) => o.group_id === g.id)
          .map((o) => o.id) })),
      item.addonOptionIds ?? []);
    if (selectionError)
      throw new ApiError(400, "adicional_invalido",
        `${row.title}: ${selectionError}`);
    const groupName = new Map(groups.map((g) => [g.id, g.name]));
    const addons: PricedAddon[] = (item.addonOptionIds ?? [])
      .map((id) => options.find((o) => o.id === id))
      .filter(Boolean)
      .map((o: any) => ({
        optionId: o.id, groupId: o.group_id,
        groupName: groupName.get(o.group_id) ?? "",
        name: o.name, priceCents: toCents(String(o.price)),
        linkedVariantId: o.linked_variant_id ?? null,
        linkedStockItemId: o.linked_stock_item_id ?? null,
        linkedStockKind: o.linked_stock_kind ?? null,
        stockQtyPerUnit: Number(o.stock_qty_per_unit ?? 1),
      }));
    // Ficha publicada vinculada (sob encomenda entra em produção
    // com a mesma ficha congelada das Fases 2/5/6).
    let recipeId: string | null = null;
    let recipeVersionId: string | null = null;
    let recipeScaleFactor: number | null = null;
    let recipeYieldQty: number | null = null;
    let recipePrepMinutes: number | null = null;
    let recipeLaborMinutes: number | null = null;
    const link = (await tx.query(
      `select * from public.product_variant_recipes
       where company_id = $1 and product_variant_id = $2
         and deleted_at is null
       order by is_primary desc, created_at limit 1`,
      [store.companyId, row.variant_id])).rows[0] as any;
    if (link) {
      const version = (await tx.query(
        `select rv.id, rv.yield_qty, rv.prep_minutes,
           rv.labor_minutes
         from public.recipe_versions_operational rv
         join public.recipes r
           on r.company_id = rv.company_id and r.id = rv.recipe_id
          and r.status = 'ativa' and r.deleted_at is null
         where rv.company_id = $1 and rv.recipe_id = $2
           and rv.status = 'publicada'
           and ($3::uuid is null or rv.id = $3)
         order by rv.version_number desc limit 1`,
        [store.companyId, link.recipe_id,
          link.recipe_version_id ?? null])).rows[0] as any;
      if (version) {
        recipeId = link.recipe_id;
        recipeVersionId = version.id;
        recipeScaleFactor = Number(link.scale_factor);
        recipeYieldQty = num(version.yield_qty);
        recipePrepMinutes = num(version.prep_minutes);
        recipeLaborMinutes = num(version.labor_minutes);
      }
    }
    const unitPriceCents = toCents(String(row.price));
    const lineItemsCents = unitPriceCents * item.quantity;
    const addonsCents = addons.reduce(
      (s, a) => s + a.priceCents * item.quantity, 0);
    lines.push({
      variantId: row.variant_id, productId: row.product_id,
      categoryId: row.category_id ?? null,
      categoryName: row.category_name ?? null,
      title: row.title, variantName: row.variant_name,
      flavorId, flavorName, sizeLabel: row.size_label ?? null,
      sku: row.sku ?? null, saleMode: row.sale_mode,
      quantity: item.quantity, unitPriceCents, lineItemsCents,
      addons, addonsCents,
      lineTotalCents: lineItemsCents + addonsCents,
      note: item.note ?? null,
      leadTimeHours: Number(row.lead_time_hours ?? 0),
      stockItemId: row.stock_item_id ?? null,
      stockKind: row.stock_kind ?? null,
      stockLocationId: row.effective_location_id ?? null,
      recipeId, recipeVersionId, recipeScaleFactor,
      recipeYieldQty,
      variantYieldQty: num(row.variant_yield_qty),
      prepMinutes: num(row.product_prep_minutes),
      recipePrepMinutes, recipeLaborMinutes,
    });
  }
  return { lines, warnings };
}

// ------------------------------------------------------------- zonas
interface ZoneResolution {
  zone: any | null;
  feeCents: number;
  minOrderCents: number;
  freeShippingFromCents: number | null;
  extraLeadTimeHours: number;
  issue: Issue | null;
}

async function resolveZoneTx(
  tx: Tx, store: StoreContext,
  fulfillment: "retirada" | "entrega",
  neighborhood: string | null, cep: string | null,
): Promise<ZoneResolution> {
  const none: ZoneResolution = { zone: null, feeCents: 0,
    minOrderCents: 0, freeShippingFromCents: null,
    extraLeadTimeHours: 0, issue: null };
  if (fulfillment === "retirada") return none;
  const zones = (await tx.query(
    `select * from public.storefront_delivery_zones
     where company_id = $1 and is_active and deleted_at is null
     order by sort_order, name`, [store.companyId])).rows as any[];
  if (!zones.length) {
    // Sem zona cadastrada vale a taxa padrão das configurações
    // de venda (plano §2.1) — nunca taxa inventada além dela.
    return { ...none,
      feeCents: toCents(String(store.salesSettings.defaultDeliveryFee)) };
  }
  const bairro = neighborhood
    ? normalizeNeighborhood(neighborhood) : "";
  const cepDigits = (cep ?? "").replace(/\D/g, "");
  const matches = zones.filter((z) => {
    const byBairro = bairro !== "" && (z.neighborhoods ?? [])
      .some((n: string) => normalizeNeighborhood(n) === bairro);
    const byCep = /^[0-9]{8}$/.test(cepDigits)
      && (z.cep_ranges ?? []).some((r: any) =>
        cepDigits >= r.start && cepDigits <= r.end);
    return byBairro || byCep;
  });
  if (matches.length !== 1) {
    return { ...none, issue: {
      code: matches.length ? "zona_ambigua" : "zona_nao_atendida",
      message: matches.length
        ? "O endereço cai em mais de uma zona de entrega. "
          + "Fale com a loja para confirmar a taxa."
        : "Ainda não entregamos neste bairro/CEP. "
          + "Você pode retirar na loja ou falar com a loja." } };
  }
  const zone = matches[0];
  return { zone,
    feeCents: toCents(String(zone.delivery_fee)),
    minOrderCents: toCents(String(zone.min_order_amount)),
    freeShippingFromCents: zone.free_shipping_from === null
      ? null : toCents(String(zone.free_shipping_from)),
    extraLeadTimeHours: Number(zone.extra_lead_time_hours ?? 0),
    issue: null };
}

// ------------------------------------------------------------ cupons
interface CouponEvaluation {
  coupon: any | null;
  code: string | null;
  discountCents: number;
  shippingDiscountCents: number;
  issue: Issue | null;
}

const contactHashOf = (normalizedWhatsapp: string) =>
  sha256(`gestconfeita-loja-contato:${normalizedWhatsapp}`);

async function findCustomerByContactTx(
  tx: Tx, companyId: string, normalizedWhatsapp: string,
) {
  // Cliente manual só pelo contato exato, campos mínimos
  // (função controlada da 038/041; a loja não varre clientes).
  return (await tx.query(
    `select * from app.storefront_find_customer_by_contact($1,$2)`,
    [companyId, normalizedWhatsapp])).rows[0] as any ?? null;
}

async function evaluateCouponTx(
  tx: Tx, store: StoreContext, input: {
    code: string | null;
    lines: PricedLine[];
    subtotalCents: number;
    deliveryFeeCents: number;
    fulfillment: "retirada" | "entrega";
    normalizedWhatsapp: string | null;
    now: Date;
    /** No fechamento, trava a linha do cupom p/ contar limites. */
    lock?: boolean;
  },
): Promise<CouponEvaluation> {
  const empty: CouponEvaluation = { coupon: null, code: null,
    discountCents: 0, shippingDiscountCents: 0, issue: null };
  if (!input.code) return empty;
  const code = normalizeCouponCode(input.code);
  // Resposta genérica única (etapa 4): inexistente, vencido,
  // inativo, fora de escopo, sem mínimo ou esgotado respondem
  // igual — cupom nunca é enumerável pela mensagem.
  const generic = "Cupom inválido ou não aplicável "
    + "a este pedido.";
  if (!code)
    return { ...empty, issue: { code: "cupom_invalido",
      message: generic } };
  // Validação só no servidor; código inexistente e cupom de outra
  // loja respondem igual (cupom nunca é enumerável). No
  // fechamento, advisory lock por empresa+código serializa a
  // contagem de limites (a loja só lê cupons no banco — Etapa 1;
  // SELECT FOR UPDATE exigiria UPDATE na tabela).
  if (input.lock)
    await tx.query(
      `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`gestconfeita:cupom:${store.companyId}:${code}`]);
  const coupon = (await tx.query(
    `select * from public.storefront_coupons
     where company_id = $1 and code = $2 and deleted_at is null`,
    [store.companyId, code])).rows[0] as any;
  const invalid = (message: string): CouponEvaluation =>
    ({ ...empty, code, issue: { code: "cupom_invalido", message } });
  if (!coupon) return invalid(generic);
  const validity = couponValidityIssue({
    isActive: coupon.is_active,
    startsAt: coupon.starts_at ? new Date(coupon.starts_at) : null,
    endsAt: coupon.ends_at ? new Date(coupon.ends_at) : null,
  }, input.now);
  if (validity === "cupom_vencido")
    return invalid(generic);
  if (validity === "cupom_nao_comecou")
    return invalid(generic);
  if (validity) return invalid(generic);
  if (input.subtotalCents
      < toCents(String(coupon.min_subtotal_amount)))
    return invalid(generic);
  const eligible = couponEligibleCents({
    scopeType: coupon.scope_type,
    scopeCategoryId: coupon.scope_category_id,
    scopeProductId: coupon.scope_product_id,
    scopeVariantId: coupon.scope_variant_id,
  }, input.lines);
  const discount = computeCouponDiscount({
    couponType: coupon.coupon_type as CouponType,
    value: coupon.coupon_type === "percentual"
      ? Number(coupon.value) : toCents(String(coupon.value)),
    maxDiscountCents: coupon.max_discount_amount === null
      ? null : toCents(String(coupon.max_discount_amount)),
  }, eligible, input.deliveryFeeCents);
  if (discount.discountCents + discount.shippingDiscountCents <= 0)
    return invalid(generic);
  // Limites contam reservado + consumido (uso liberado não conta).
  const counts = (await tx.query(
    `select
       count(*) filter (where status in ('reservado','consumido'))
         as total,
       count(*) filter (where status in ('reservado','consumido')
         and contact_hash = $3) as by_contact
     from public.storefront_coupon_redemptions
     where company_id = $1 and coupon_id = $2`,
    [store.companyId, coupon.id,
      input.normalizedWhatsapp
        ? contactHashOf(input.normalizedWhatsapp) : ""])).rows[0] as any;
  if (coupon.max_uses_total !== null
      && Number(counts.total) >= Number(coupon.max_uses_total))
    return invalid(generic);
  const needsContact = coupon.max_uses_per_customer !== null
    || coupon.first_purchase_only;
  if (needsContact && !input.normalizedWhatsapp)
    return { ...empty, code, issue: {
      code: "cupom_invalido", message: generic } };
  if (coupon.max_uses_per_customer !== null
      && Number(counts.by_contact)
        >= Number(coupon.max_uses_per_customer))
    return invalid(generic);
  if (coupon.first_purchase_only && input.normalizedWhatsapp) {
    const customer = await findCustomerByContactTx(
      tx, store.companyId, input.normalizedWhatsapp);
    if (customer && !customer.anonymized_at
        && customer.has_prior_order)
      return invalid(generic);
  }
  return { coupon, code,
    discountCents: discount.discountCents,
    shippingDiscountCents: discount.shippingDiscountCents,
    issue: null };
}

// ------------------------------------------------- janela/capacidade
interface CapacityInfo {
  hasMadeToOrder: boolean;
  estimatedMinutes: number | null;
  plannedDate: string | null;
  capacityMinutes: number | null;
  loadMinutes: number | null;
  /** Capacidade/tempo conferidos de verdade nesta janela. */
  checked: boolean;
  /** A tela pode prometer o prazo escolhido. */
  promise: boolean;
  issue: Issue | null;
}

function estimateProductionMinutes(lines: PricedLine[]):
  { minutes: number | null; hasMadeToOrder: boolean } {
  const made = lines.filter((l) => l.saleMode === "sob_encomenda");
  if (!made.length) return { minutes: 0, hasMadeToOrder: false };
  let total = 0;
  for (const line of made) {
    let minutes: number | null = null;
    if (line.recipeId && line.recipeVersionId) {
      const math = demandRecipeMath({
        mode: "insumos", quantity: line.quantity,
        recipeScaleFactor: line.recipeScaleFactor,
        recipeYieldQty: line.recipeYieldQty,
        variantYieldQty: line.variantYieldQty,
        prepMinutes: line.recipePrepMinutes,
        ovenMinutes: null, restMinutes: null,
        laborMinutes: line.recipeLaborMinutes,
      });
      minutes = math.estimatedActiveMinutes;
    }
    if (minutes === null && line.prepMinutes !== null)
      minutes = line.prepMinutes * line.quantity;
    if (minutes === null)
      return { minutes: null, hasMadeToOrder: true };
    total += minutes;
  }
  return { minutes: total, hasMadeToOrder: true };
}

async function capacityForWindowTx(
  tx: Tx, store: StoreContext, lines: PricedLine[],
  windowStart: Date, now: Date,
): Promise<CapacityInfo> {
  const estimate = estimateProductionMinutes(lines);
  const base: CapacityInfo = {
    hasMadeToOrder: estimate.hasMadeToOrder,
    estimatedMinutes: estimate.minutes,
    plannedDate: null, capacityMinutes: null, loadMinutes: null,
    checked: false, promise: true, issue: null };
  if (!estimate.hasMadeToOrder) return { ...base, checked: true };
  const settings = await productionSettingsTx(tx, store.ctx);
  const capacityDays = await capacityDaysMapTx(tx, store.ctx);
  const dueAt = demandDueAt(windowStart, settings);
  const planned = plannedDateForDemand({
    dueAt, now, timezone: store.timezone, settings, capacityDays });
  const plannedDate = planned.plannedDate;
  base.plannedDate = plannedDate;
  const exception = plannedDate
    ? capacityDays.get(plannedDate) : undefined;
  const working = plannedDate
    ? isWorkingDateKey(plannedDate, settings, capacityDays)
    : false;
  // Capacidade geral; sem ela, soma a individual ativa dos
  // membros no dia planejado pela função agregada (sem
  // user_id — 038). Sem nenhuma configurada: desconhecida.
  let dailyCapacity = settings.dailyCapacityMinutes;
  if (dailyCapacity === null && plannedDate && working
      && !exception) {
    const memberRows = (await tx.query(
      `select * from app.storefront_production_capacity($1)`,
      [store.companyId])).rows as any[];
    const [y, m, d] = plannedDate.split("-").map(Number);
    const isoWeekday = ((new Date(Date.UTC(y, m - 1, d))
      .getUTCDay() + 6) % 7) + 1;
    const active = memberRows.filter((r) => r.is_active
      && r.daily_capacity_minutes !== null
      && (!r.working_days
        || (r.working_days as any[]).map(Number)
          .includes(isoWeekday)));
    if (active.length)
      dailyCapacity = active.reduce(
        (sum, r) => sum + Number(r.daily_capacity_minutes), 0);
  }
  const capacityMinutes = !plannedDate ? null
    : exception
      ? (exception.isOpen
        ? (exception.capacityMinutes ?? dailyCapacity)
        : 0)
      : working ? dailyCapacity : 0;
  base.capacityMinutes = capacityMinutes;
  const acceptWithout = Boolean(
    store.settings.accept_made_to_order_without_capacity);
  const unknown = estimate.minutes === null
    || capacityMinutes === null;
  if (unknown) {
    // Tempo/capacidade desconhecidos fecham a venda, salvo
    // política explícita de owner/admin — e mesmo assim sem
    // promessa de prazo não conferido.
    if (acceptWithout)
      return { ...base, checked: false, promise: false };
    return { ...base, promise: false, issue: {
      code: estimate.minutes === null
        ? "tempo_producao_desconhecido"
        : "capacidade_nao_configurada",
      message: "Este item é sob encomenda e a loja ainda não "
        + "configurou a capacidade/tempo de produção para "
        + "prometer prazo. Fale com a loja para encomendar." } };
  }
  // Carga do dia planejado: mesma conta da Fase 6 (ordens abertas
  // + demandas não alocadas) + pedidos da loja aguardando sinal
  // dentro do prazo, que ainda não viraram demanda.
  const loadRows = (await tx.query(
    `select app.storefront_production_load($1,$2,$3)
       as load_minutes`,
    [store.companyId, plannedDate, now.toISOString()],
  )).rows[0] as any;
  const load = Number(loadRows.load_minutes ?? 0);
  base.loadMinutes = load;
  if (load + (estimate.minutes ?? 0) > (capacityMinutes ?? 0))
    return { ...base, checked: true, promise: false, issue: {
      code: "capacidade_esgotada",
      message: "A produção deste dia já está cheia para itens "
        + "sob encomenda. Escolha outra janela." } };
  return { ...base, checked: true, promise: true };
}

async function loadHoursExceptionsTx(
  tx: Tx, store: StoreContext,
) {
  const hours = (await tx.query(
    `select * from public.storefront_hours
     where company_id = $1 and is_active and deleted_at is null
     order by weekday, opens_at`, [store.companyId])).rows as any[];
  const exceptions = (await tx.query(
    `select * from public.storefront_calendar_exceptions
     where company_id = $1 and is_active and deleted_at is null`,
    [store.companyId])).rows as any[];
  return {
    hours: hours.map((h) => ({ weekday: Number(h.weekday),
      opensAt: timeOnly(h.opens_at), closesAt: timeOnly(h.closes_at),
      allowsPickup: h.allows_pickup,
      allowsDelivery: h.allows_delivery, isActive: true })),
    exceptionsByDate: new Map(exceptions.map((e) => [
      dateOnly(e.exception_date)!, {
        kind: e.kind, opensAt: e.opens_at ? timeOnly(e.opens_at) : null,
        closesAt: e.closes_at ? timeOnly(e.closes_at) : null,
        allowsPickup: e.allows_pickup,
        allowsDelivery: e.allows_delivery,
        maxOrders: num(e.max_orders),
        publicMessage: e.public_message ?? null } ])),
  };
}

function weekdayOfDateKey(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function windowInstants(
  dateKey: string, startTime: string, endTime: string,
  timezone: string,
): { start: Date; end: Date } {
  const [y, m, d] = dateKey.split("-").map(Number);
  const at = (t: string) => {
    const [hh, mm] = t.split(":").map(Number);
    return zonedTimeToUtc(
      { year: y, month: m, day: d, hour: hh, minute: mm,
        second: 0 }, timezone);
  };
  return { start: at(startTime), end: at(endTime) };
}

async function validateWindowTx(
  tx: Tx, store: StoreContext, input: {
    fulfillment: "retirada" | "entrega";
    windowStart: Date;
    lines: PricedLine[];
    extraLeadTimeHours: number;
    now: Date;
  },
): Promise<{ window: StorefrontWindow; capacity: CapacityInfo;
             issues: Issue[] }> {
  const issues: Issue[] = [];
  const { settings } = store;
  const interval = Number(settings.slot_interval_minutes);
  const windowEnd = new Date(
    input.windowStart.getTime() + interval * 60_000);
  const dateKey = dateKeyInTimezone(input.windowStart, store.timezone);
  const todayKey = dateKeyInTimezone(input.now, store.timezone);
  const { hours, exceptionsByDate } =
    await loadHoursExceptionsTx(tx, store);
  const rule = windowDayRule({
    weekday: weekdayOfDateKey(dateKey),
    fulfillment: input.fulfillment, hours,
    exception: exceptionsByDate.get(dateKey) ?? null });
  const starts = windowStartsForRanges(rule.ranges, interval);
  const startMs = input.windowStart.getTime();
  const matchesSlot = starts.some((s) => {
    const { start } = windowInstants(
      dateKey, s.startTime, s.endTime, store.timezone);
    return start.getTime() === startMs;
  });
  if (!matchesSlot)
    issues.push({ code: "janela_invalida",
      message: rule.closed
        ? (rule.publicMessage
          ?? "A loja não atende neste dia para "
            + (input.fulfillment === "retirada"
              ? "retirada." : "entrega."))
        : "Escolha uma janela dentro dos horários de atendimento." });
  if (diffDateKeys(todayKey, dateKey)
      > Number(settings.booking_horizon_days))
    issues.push({ code: "janela_alem_do_horizonte",
      message: "Esta data está além do horizonte de agendamento "
        + "da loja." });
  // Antecedência: pronta entrega usa a mínima da loja; sob
  // encomenda, a maior entre loja e produto; zona soma a sua.
  const leadHours = Math.max(
    Number(settings.min_lead_time_hours),
    ...input.lines
      .filter((l) => l.saleMode === "sob_encomenda")
      .map((l) => l.leadTimeHours),
  ) + input.extraLeadTimeHours;
  if (startMs < input.now.getTime() + leadHours * 3_600_000)
    issues.push({ code: "antecedencia_insuficiente",
      message: leadHours > 0
        ? `Este pedido precisa de pelo menos ${leadHours}h de `
          + "antecedência. Escolha uma janela mais tarde."
        : "Escolha uma janela no futuro." });
  // Pedidos por janela e teto do dia (exceção de calendário).
  const counts = (await tx.query(
    `select
       count(*) filter (where scheduled_start_at < $3
         and scheduled_end_at > $2) as in_window,
       count(*) filter (where scheduled_start_at >= $4
         and scheduled_start_at < $5) as in_day
     from public.sales_orders
     where company_id = $1 and origin = 'loja'
       and document_kind = 'encomenda'
       and status in ('aguardando_sinal','confirmado',
                      'em_producao','pronto')
       and deleted_at is null
       and fulfillment = $6`,
    [store.companyId, input.windowStart.toISOString(),
      windowEnd.toISOString(),
      windowInstants(dateKey, "00:00", "00:00", store.timezone)
        .start.toISOString(),
      windowInstants(addDaysToDateKey(dateKey, 1), "00:00",
        "00:00", store.timezone).start.toISOString(),
      input.fulfillment])).rows[0] as any;
  const maxPerSlot = num(settings.max_orders_per_slot);
  if (maxPerSlot !== null
      && Number(counts.in_window) >= maxPerSlot)
    issues.push({ code: "janela_lotada",
      message: "Esta janela já atingiu o limite de pedidos. "
        + "Escolha outra janela." });
  if (rule.maxOrders !== null
      && Number(counts.in_day) >= rule.maxOrders)
    issues.push({ code: "dia_lotado",
      message: rule.publicMessage
        ?? "Este dia já atingiu o limite de pedidos da loja." });
  const capacity = await capacityForWindowTx(
    tx, store, input.lines, input.windowStart, input.now);
  if (capacity.issue) issues.push(capacity.issue);
  const fmtTime = (d: Date) => {
    const key = dateKeyInTimezone(d, store.timezone);
    void key;
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: store.timezone, hour: "2-digit",
      minute: "2-digit", hourCycle: "h23" }).format(d);
  };
  return {
    window: { startAt: input.windowStart.toISOString(),
      endAt: windowEnd.toISOString(), dateKey,
      startTime: fmtTime(input.windowStart),
      endTime: fmtTime(windowEnd) },
    capacity, issues };
}

// ---------------------------------------------------------- cotação
interface QuoteComputation {
  lines: PricedLine[];
  warnings: Issue[];
  issues: Issue[];
  fulfillment: "retirada" | "entrega";
  zone: ZoneResolution;
  coupon: CouponEvaluation;
  window: StorefrontWindow;
  capacity: CapacityInfo;
  subtotalCents: number;
  addonsCents: number;
  discountCents: number;
  shippingDiscountCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  depositCents: number;
  paymentMethods: StorefrontPaymentMethod[];
  canCheckout: boolean;
}

async function computeQuoteTx(
  tx: Tx, store: StoreContext, input: {
    items: StorefrontCartItemInput[];
    fulfillment: "retirada" | "entrega";
    neighborhood: string | null;
    cep: string | null;
    couponCode: string | null;
    normalizedWhatsapp: string | null;
    windowStart: Date;
    now: Date;
    lockCoupon?: boolean;
    /** Checkout: trava idempotência/janela/capacidade antes de contar. */
    checkoutIdempotencyKey?: string;
  },
): Promise<QuoteComputation> {
  const issues: Issue[] = [];
  if (input.fulfillment === "retirada"
      && !store.settings.accepts_pickup)
    issues.push({ code: "retirada_indisponivel",
      message: "Esta loja não aceita retirada." });
  if (input.fulfillment === "entrega"
      && !store.settings.accepts_delivery)
    issues.push({ code: "entrega_indisponivel",
      message: "Esta loja não faz entrega." });
  const { lines, warnings } = await priceCartTx(
    tx, store, input.items);
  if (input.checkoutIdempotencyKey) {
    // Ordem uniforme de travas (038): idempotência → janela →
    // capacidade, ANTES de contar janela/capacidade/estoque.
    // O dia planejado é derivado aqui só para a chave da trava;
    // a conta de capacidade continua em validateWindowTx.
    let plannedDate: string | null = null;
    const estimate = estimateProductionMinutes(lines);
    if (estimate.hasMadeToOrder) {
      const prodSettings = await productionSettingsTx(
        tx, store.ctx);
      const capacityDays = await capacityDaysMapTx(tx, store.ctx);
      plannedDate = plannedDateForDemand({
        dueAt: demandDueAt(input.windowStart, prodSettings),
        now: input.now, timezone: store.timezone,
        settings: prodSettings, capacityDays }).plannedDate;
    }
    await tx.query(
      `select app.storefront_checkout_lock($1,$2,$3,$4)`,
      [store.companyId, input.windowStart.toISOString(),
       plannedDate, input.checkoutIdempotencyKey]);
  }
  if (!lines.length)
    issues.push({ code: "carrinho_vazio",
      message: "Nenhum item do carrinho está disponível nesta loja." });
  const subtotalCents = lines.reduce(
    (s, l) => s + l.lineTotalCents, 0);
  // Tetos anti-abuso (etapa 4), além dos por produto/variação:
  // quantidade total e valor total do pedido.
  const totalQty = lines.reduce((s, l) => s + l.quantity, 0);
  if (totalQty > MAX_CART_TOTAL_QTY)
    issues.push({ code: "quantidade_excedida",
      message: "Quantidade total acima do limite de um pedido "
        + "pela loja. Divida em pedidos menores ou fale com a loja." });
  if (subtotalCents > MAX_ORDER_TOTAL_CENTS)
    issues.push({ code: "valor_excedido",
      message: "Valor total acima do limite de um pedido pela "
        + "loja. Fale com a loja para fechar este pedido." });
  const addonsCents = lines.reduce((s, l) => s + l.addonsCents, 0);

  // Pronta entrega: disponível físico−reservado em lote válido no
  // local de atendimento; adicional vinculado segura junto.
  const holdItems = new Map<string, {
    stockItemId: string; locationId: string | null; qty: number;
    title: string }>();
  const addHold = (stockItemId: string | null,
    locationId: string | null, qty: number, title: string) => {
    if (!stockItemId || qty <= 0) return;
    const key = `${stockItemId}|${locationId ?? ""}`;
    const current = holdItems.get(key);
    if (current) current.qty += qty;
    else holdItems.set(key, { stockItemId, locationId, qty, title });
  };
  for (const line of lines) {
    if (line.saleMode === "pronta_entrega")
      addHold(line.stockItemId, line.stockLocationId,
        line.quantity, line.title);
    for (const addon of line.addons)
      if (addon.linkedStockItemId)
        addHold(addon.linkedStockItemId, line.stockLocationId,
          line.quantity * addon.stockQtyPerUnit,
          `${line.title} — ${addon.name}`);
  }
  if (holdItems.size) {
    const check = await stockAvailabilityTx(tx, store.ctx,
      [...holdItems.values()].map((h) => ({
        stockItemId: h.stockItemId, qty: String(h.qty),
        locationId: h.locationId })));
    for (const shortage of check.shortages) {
      const held = [...holdItems.values()].find(
        (h) => h.stockItemId === shortage.stockItemId
          && (h.locationId ?? null)
            === (shortage.locationId ?? null));
      issues.push({ code: "estoque_insuficiente",
        message: `Quantidade indisponível de `
          + `“${held?.title ?? shortage.itemName}” para pronta `
          + "entrega. Reduza a quantidade ou escolha outro item." });
    }
  }

  const zone = await resolveZoneTx(tx, store, input.fulfillment,
    input.neighborhood, input.cep);
  if (zone.issue) issues.push(zone.issue);
  let deliveryFeeCents = zone.feeCents;

  const coupon = await evaluateCouponTx(tx, store, {
    code: input.couponCode, lines, subtotalCents,
    deliveryFeeCents, fulfillment: input.fulfillment,
    normalizedWhatsapp: input.normalizedWhatsapp, now: input.now,
    lock: input.lockCoupon });
  const discountCents = coupon.discountCents;
  let shippingDiscountCents = coupon.shippingDiscountCents;
  // Frete grátis da zona sobre o subtotal já com desconto.
  if (input.fulfillment === "entrega" && !zone.issue
      && zone.freeShippingFromCents !== null
      && subtotalCents - discountCents
        >= zone.freeShippingFromCents
      && shippingDiscountCents < deliveryFeeCents)
    shippingDiscountCents = deliveryFeeCents;
  deliveryFeeCents -= shippingDiscountCents;
  if (input.fulfillment === "entrega" && !zone.issue
      && subtotalCents - discountCents < zone.minOrderCents)
    issues.push({ code: "pedido_minimo_zona",
      message: "O pedido ainda não atinge o valor mínimo para "
        + "entrega nesta zona." });

  const totalCents = subtotalCents - discountCents
    + deliveryFeeCents;
  const depositCents = computeDepositRequiredCents(totalCents, {
    pct: store.salesSettings.depositRequiredPct,
    minAmount: store.salesSettings.depositMinAmount });
  const paymentMethods = availablePaymentMethods({
    fulfillment: input.fulfillment, totalCents,
    policy: {
      acceptsPayOnPickup: Boolean(
        store.settings.accepts_pay_on_pickup),
      acceptsPayOnDelivery: Boolean(
        store.settings.accepts_pay_on_delivery),
      maxPayOnDeliveryCents:
        store.priv?.max_pay_on_delivery_amount === null
        || store.priv?.max_pay_on_delivery_amount === undefined
          ? null
          : toCents(String(store.priv.max_pay_on_delivery_amount)),
      pixConfigured: Boolean(store.priv?.pix_key),
    } });
  if (!paymentMethods.length)
    issues.push({ code: "pagamento_indisponivel",
      message: "Nenhuma forma de pagamento está disponível para "
        + "este pedido. Fale com a loja para concluir." });

  const { window, capacity, issues: windowIssues } =
    await validateWindowTx(tx, store, {
      fulfillment: input.fulfillment,
      windowStart: input.windowStart, lines,
      extraLeadTimeHours: zone.extraLeadTimeHours, now: input.now });
  issues.push(...windowIssues);

  return { lines, warnings, issues,
    fulfillment: input.fulfillment, zone, coupon, window,
    capacity, subtotalCents, addonsCents, discountCents,
    shippingDiscountCents, deliveryFeeCents, totalCents,
    depositCents, paymentMethods,
    canCheckout: issues.length === 0 && lines.length > 0 };
}

function quoteShape(store: StoreContext, q: QuoteComputation,
  extra: { quoteToken?: string | null; expiresAt?: string | null }) {
  return {
    storeSlug: store.slug,
    quoteToken: extra.quoteToken ?? null,
    expiresAt: extra.expiresAt ?? null,
    canCheckout: q.canCheckout,
    fulfillment: q.fulfillment,
    window: q.window,
    zone: q.zone.zone
      ? { id: q.zone.zone.id, name: q.zone.zone.name } : null,
    lines: q.lines.map((l) => ({
      variantId: l.variantId, productId: l.productId,
      title: l.title, variantName: l.variantName,
      flavorName: l.flavorName, sizeLabel: l.sizeLabel,
      saleMode: l.saleMode, quantity: l.quantity,
      unitPrice: fromCents(l.unitPriceCents),
      addons: l.addons.map((a) => ({ optionId: a.optionId,
        name: a.name, groupName: a.groupName,
        price: fromCents(a.priceCents) })),
      lineTotal: fromCents(l.lineTotalCents),
      note: l.note,
    })),
    warnings: q.warnings,
    issues: q.issues,
    coupon: q.coupon.code
      ? { code: q.coupon.code,
          discount: fromCents(q.coupon.discountCents),
          shippingDiscount:
            fromCents(q.coupon.shippingDiscountCents),
          issue: q.coupon.issue }
      : null,
    totals: {
      subtotal: fromCents(q.subtotalCents),
      addons: fromCents(q.addonsCents),
      discount: fromCents(q.discountCents),
      shippingDiscount: fromCents(q.shippingDiscountCents),
      deliveryFee: fromCents(q.deliveryFeeCents),
      total: fromCents(q.totalCents),
      deposit: fromCents(q.depositCents),
      balance: fromCents(q.totalCents - q.depositCents),
    },
    paymentMethods: q.paymentMethods,
    capacity: {
      hasMadeToOrder: q.capacity.hasMadeToOrder,
      checked: q.capacity.checked,
      promise: q.capacity.promise,
    },
  };
}

function quoteSnapshot(q: QuoteComputation) {
  return {
    lines: q.lines.map((l) => ({
      variantId: l.variantId, flavorId: l.flavorId,
      quantity: l.quantity, unitPriceCents: l.unitPriceCents,
      addons: l.addons.map((a) => ({ optionId: a.optionId,
        priceCents: a.priceCents })),
      lineTotalCents: l.lineTotalCents, saleMode: l.saleMode })),
    zoneId: q.zone.zone?.id ?? null,
    couponCode: q.coupon.coupon ? q.coupon.code : null,
    discountCents: q.discountCents,
    shippingDiscountCents: q.shippingDiscountCents,
    deliveryFeeCents: q.deliveryFeeCents,
    subtotalCents: q.subtotalCents, totalCents: q.totalCents,
    depositCents: q.depositCents,
    windowStartAt: q.window.startAt, windowEndAt: q.window.endAt,
    paymentMethods: q.paymentMethods,
    capacityChecked: q.capacity.checked,
    capacityPromise: q.capacity.promise,
    estimatedProductionMinutes: q.capacity.estimatedMinutes,
    productionPlannedDate: q.capacity.plannedDate,
  };
}

async function insertQuoteTx(
  tx: Tx, store: StoreContext,
  cart: Record<string, unknown>, q: QuoteComputation, now: Date,
) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + 15 * 60_000);
  const row = (await tx.query(
    `insert into public.storefront_checkout_quotes(
       company_id, token_hash, cart, cart_hash, fulfillment,
       zone_id, coupon_id, coupon_code, window_start_at,
       window_end_at, subtotal_amount, addons_amount,
       discount_amount, shipping_discount_amount,
       delivery_fee_amount, total_amount, deposit_amount,
       snapshot, status, expires_at)
     values ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
             $14,$15,$16,$17,$18::jsonb,'ativa',$19)
     returning id`,
    [store.companyId, sha256(token), JSON.stringify(cart),
      contentHash(cart), q.fulfillment, q.zone.zone?.id ?? null,
      q.coupon.coupon?.id ?? null,
      q.coupon.coupon ? q.coupon.code : null,
      q.window.startAt, q.window.endAt,
      centsToNumeric(q.subtotalCents),
      centsToNumeric(q.addonsCents),
      centsToNumeric(q.discountCents),
      centsToNumeric(q.shippingDiscountCents),
      centsToNumeric(q.deliveryFeeCents),
      centsToNumeric(q.totalCents),
      centsToNumeric(q.depositCents),
      JSON.stringify(quoteSnapshot(q)), expiresAt.toISOString()],
  )).rows[0] as any;
  return { id: row.id as string, token, expiresAt };
}

function normalizedWhatsappOf(raw: string | null | undefined):
  string | null {
  if (!raw) return null;
  const phone = normalizePhoneBR(raw);
  if (!phone.valid)
    throw new ApiError(400, "whatsapp_invalido",
      "Informe um WhatsApp válido com DDD.");
  return phone.normalized;
}

/** Cotação do servidor (15 min, sem reservar estoque/cupom). */
export async function createStorefrontQuote(
  db: Database, slug: string, rawInput: unknown,
  opts?: StorefrontCheckoutOpts,
) {
  const input = parseOrThrow(storefrontQuoteSchema, rawInput);
  const now = nowOf(opts);
  const scope = await resolveStorefrontScope(db, slug);
  const whatsappForLimit = (() => {
    try { return normalizedWhatsappOf(input.whatsapp); }
    catch { return null; }
  })();
  await assertStorefrontRateLimit(db, scope, "cotacao",
    { now, ip: opts?.ip ?? null,
      normalizedWhatsapp: whatsappForLimit });
  if (input.couponCode)
    await assertStorefrontRateLimit(db, scope, "cupom",
      { now, ip: opts?.ip ?? null,
        normalizedWhatsapp: whatsappForLimit });
  if (!scope)
    throw new ApiError(404, "loja_nao_encontrada",
      "Loja não encontrada.");
  return db.asStorefrontServer(scope, async (tx) => {
    const store = await resolveStoreTx(tx, slug);
    const whatsapp = normalizedWhatsappOf(input.whatsapp);
    const cart = {
      items: normalizeCartItems(input.items),
      fulfillment: input.fulfillment,
      neighborhood: input.neighborhood ?? null,
      cep: input.cep ?? null,
      couponCode: input.couponCode
        ? normalizeCouponCode(input.couponCode)
          ?? input.couponCode.trim().toUpperCase()
        : null,
      windowStartAt: new Date(input.windowStartAt).toISOString(),
    };
    const q = await computeQuoteTx(tx, store, {
      items: input.items, fulfillment: input.fulfillment,
      neighborhood: input.neighborhood ?? null,
      cep: input.cep ?? null, couponCode: input.couponCode ?? null,
      normalizedWhatsapp: whatsapp,
      windowStart: new Date(input.windowStartAt), now });
    if (!q.canCheckout)
      return quoteShape(store, q, { quoteToken: null });
    const inserted = await insertQuoteTx(tx, store, cart, q, now);
    return quoteShape(store, q, {
      quoteToken: inserted.token,
      expiresAt: inserted.expiresAt.toISOString() });
  });
}

/**
 * Janelas de retirada/entrega: horários, exceções, antecedência,
 * pedidos por janela/dia e capacidade sob encomenda do carrinho.
 * Janela indisponível vem com o motivo, sem prometer o que não
 * foi conferido.
 */
export async function listStorefrontWindows(
  db: Database, slug: string, rawQuery: unknown,
  opts?: StorefrontCheckoutOpts,
) {
  const query = parseOrThrow(storefrontWindowsQuerySchema, rawQuery);
  const now = nowOf(opts);
  let items: StorefrontCartItemInput[] = [];
  if (query.items) {
    let parsed: unknown;
    try { parsed = JSON.parse(query.items); }
    catch {
      throw new ApiError(400, "dados_invalidos",
        "Carrinho inválido para listar janelas.");
    }
    items = parseOrThrow(
      z.array(storefrontCartItemSchema).max(50), parsed);
  }
  const scope = await resolveStorefrontScope(db, slug);
  if (!scope)
    throw new ApiError(404, "loja_nao_encontrada",
      "Loja não encontrada.");
  return db.asStorefrontServer(scope, async (tx) => {
    const store = await resolveStoreTx(tx, slug);
    const { lines } = items.length
      ? await priceCartTx(tx, store, items)
      : { lines: [] as PricedLine[] };
    const zone = await resolveZoneTx(tx, store, query.fulfillment,
      query.neighborhood || null, query.cep || null);
    const { hours, exceptionsByDate } =
      await loadHoursExceptionsTx(tx, store);
    const interval = Number(store.settings.slot_interval_minutes);
    const horizon = Number(store.settings.booking_horizon_days);
    const todayKey = dateKeyInTimezone(now, store.timezone);
    const windows: (StorefrontWindow & {
      available: boolean; reason: string | null;
      capacityPromise: boolean })[] = [];
    let availableCount = 0;
    const leadHours = Math.max(
      Number(store.settings.min_lead_time_hours),
      ...lines.filter((l) => l.saleMode === "sob_encomenda")
        .map((l) => l.leadTimeHours),
    ) + zone.extraLeadTimeHours;
    const earliest = now.getTime() + leadHours * 3_600_000;
    for (let offset = 0; offset <= horizon
      && windows.length < 240 && availableCount < 60; offset++) {
      const dateKey = addDaysToDateKey(todayKey, offset);
      const rule = windowDayRule({
        weekday: weekdayOfDateKey(dateKey),
        fulfillment: query.fulfillment, hours,
        exception: exceptionsByDate.get(dateKey) ?? null });
      for (const slot of windowStartsForRanges(
        rule.ranges, interval)) {
        const { start, end } = windowInstants(
          dateKey, slot.startTime, slot.endTime, store.timezone);
        if (start.getTime() <= now.getTime()) continue;
        if (start.getTime() < earliest) {
          windows.push({
            startAt: start.toISOString(),
            endAt: new Date(start.getTime()
              + interval * 60_000).toISOString(),
            dateKey, startTime: slot.startTime,
            endTime: slot.endTime, available: false,
            reason: leadHours > 0
              ? `Antecedência mínima de ${leadHours}h.`
              : "Janela no passado.",
            capacityPromise: true });
          continue;
        }
        const { capacity, issues } = await validateWindowTx(
          tx, store, { fulfillment: query.fulfillment,
            windowStart: start, lines,
            extraLeadTimeHours: zone.extraLeadTimeHours, now });
        void end;
        const available = issues.length === 0;
        if (available) availableCount++;
        windows.push({
          startAt: start.toISOString(),
          endAt: new Date(start.getTime()
            + interval * 60_000).toISOString(),
          dateKey, startTime: slot.startTime,
          endTime: slot.endTime, available,
          reason: available ? null : issues[0].message,
          capacityPromise: capacity.promise });
        if (windows.length >= 240 || availableCount >= 60) break;
      }
    }
    return { storeSlug: store.slug, fulfillment: query.fulfillment,
      timezone: store.timezone, windows };
  });
}

// ---------------------------------------------------------- checkout
async function nextOrderNumberTx(
  tx: Tx, companyId: string, year: number,
): Promise<number> {
  // Numeração pela função definer (Etapa 1): a loja não escreve
  // direto na tabela de contadores.
  const row = (await tx.query(
    `select app.next_sales_document_number($1, 'encomenda', $2)
       as number`,
    [companyId, year])).rows[0] as any;
  return Number(row.number);
}

function checkoutPayloadHash(
  store: StoreContext, input: StorefrontCheckoutInput,
  normalizedWhatsapp: string,
) {
  return contentHash({
    quoteTokenHash: sha256(input.quoteToken),
    paymentMethod: input.paymentMethod,
    name: input.customer.name.trim(),
    whatsapp: normalizedWhatsapp,
    address: input.address ?? null,
    privacyAck: true,
    marketingConsent: input.marketingConsent,
    saveAddress: input.saveAddress,
    shareOrigin: input.shareOrigin ?? null,
    companyId: store.companyId,
  });
}

function orderResultShape(store: StoreContext, row: any,
  storefrontOrder: any, trackingToken: string,
  replayed: boolean) {
  return {
    storeSlug: store.slug,
    orderLabel: orderLabelOf(row),
    status: row.status,
    statusLabel: trackingStatusLabel(row.status),
    paymentMethod: storefrontOrder.payment_method,
    paymentState: storefrontOrder.payment_state,
    total: fromCents(toCents(String(row.total_amount))),
    deposit: fromCents(
      toCents(String(storefrontOrder.deposit_amount))),
    depositDeadlineAt: iso(storefrontOrder.deposit_deadline_at),
    fulfillment: row.fulfillment,
    windowStartAt: iso(row.scheduled_start_at),
    windowEndAt: iso(row.scheduled_end_at),
    trackingToken,
    trackingPath:
      `/loja/${store.slug}/acompanhamento/${trackingToken}`,
    // Pix só no pedido recém-criado (e no acompanhamento daquele
    // cliente): nunca no catálogo/cotação. Valor exato do sinal.
    pix: toCents(String(storefrontOrder.deposit_amount)) > 0
      && storefrontOrder.payment_state === "aguardando_pagamento"
      && store.priv?.pix_key
      ? { key: store.priv.pix_key,
          keyType: store.priv.pix_key_type,
          receiverName: store.priv.pix_receiver_name,
          amount: fromCents(
            toCents(String(storefrontOrder.deposit_amount))) }
      : null,
    replayed,
  };
}

/**
 * Fechamento transacional: revalida tudo; divergência da cotação
 * devolve nova cotação (409 reconfirmacao_necessaria) sem criar
 * pedido. Retry com a mesma chave devolve o mesmo pedido/link;
 * mesma chave com outro conteúdo é conflito.
 */
export async function checkoutStorefrontOrder(
  db: Database, slug: string, rawInput: unknown,
  opts?: StorefrontCheckoutOpts,
) {
  const input = parseOrThrow(storefrontCheckoutSchema, rawInput);
  const now = nowOf(opts);
  const whatsapp = normalizedWhatsappOf(input.customer.whatsapp)!;
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope, "checkout",
    { now, ip: opts?.ip ?? null, normalizedWhatsapp: whatsapp });
  if (honeypotTriggered(input.website))
    throw new ApiError(400, "dados_invalidos",
      "Não conseguimos concluir o pedido. Recarregue a loja "
      + "e tente de novo.");
  type Outcome =
    | { kind: "order"; result: any }
    | { kind: "reconfirm"; code: string; message: string;
        quote: any };
  if (!scope)
    throw new ApiError(404, "loja_nao_encontrada",
      "Loja não encontrada.");
  const outcome: Outcome = await db.asStorefrontServer(
    scope, async (tx): Promise<Outcome> => {
    const store = await resolveStoreTx(tx, slug);
    const payloadHash = checkoutPayloadHash(store, input, whatsapp);
    const trackingToken = trackingTokenFor(
      store.companyId, input.idempotencyKey);

    // Trava de idempotência antes de conferir o retry: quem
    // chega depois enxerga o pedido de quem chegou primeiro.
    await tx.query(
      `select app.storefront_checkout_lock($1,null,null,$2)`,
      [store.companyId, input.idempotencyKey]);
    const existingRef = (await tx.query(
      `select * from app.storefront_checkout_existing($1,$2)`,
      [store.companyId, input.idempotencyKey])).rows[0] as any;
    const existing = existingRef ? (await tx.query(
      `select so.id as storefront_order_id,
         so.payment_method, so.payment_state, so.deposit_amount,
         so.deposit_deadline_at, o.status, o.order_number,
         o.order_year, o.fulfillment, o.scheduled_start_at,
         o.scheduled_end_at, o.total_amount
       from public.storefront_orders so
       join public.sales_orders o
         on o.company_id = so.company_id
        and o.id = so.sales_order_id
       where so.company_id = $1 and so.id = $2`,
      [store.companyId, existingRef.storefront_order_id],
    )).rows[0] as any : null;
    if (existing) {
      if (existingRef.payload_hash !== payloadHash)
        throw new ApiError(409, "chave_idempotencia_reutilizada",
          "Esta tentativa de compra já foi usada com outros "
          + "dados. Recarregue a loja e tente de novo.");
      return { kind: "order", result: orderResultShape(
        store, existing, existing, trackingToken, true) };
    }

    const quoteRow = (await tx.query(
      `select * from public.storefront_checkout_quotes
       where company_id = $1 and token_hash = $2 for update`,
      [store.companyId, sha256(input.quoteToken)])).rows[0] as any;
    if (!quoteRow)
      throw new ApiError(404, "cotacao_nao_encontrada",
        "Cotação não encontrada. Recalcule o carrinho.");
    if (quoteRow.status === "consumida")
      throw new ApiError(409, "cotacao_consumida",
        "Esta cotação já virou pedido. Recalcule o carrinho "
        + "para uma nova compra.");
    const cart = quoteRow.cart as any;
    const fulfillment = cart.fulfillment as
      "retirada" | "entrega";
    if (fulfillment === "entrega" && !input.address)
      throw new ApiError(400, "endereco_obrigatorio",
        "Entrega exige o endereço completo.");
    if (fulfillment === "retirada" && input.address)
      throw new ApiError(400, "endereco_indevido",
        "Retirada na loja não pede endereço de entrega.");

    // Revalida tudo com o contato/endereço reais do fechamento.
    const q = await computeQuoteTx(tx, store, {
      items: cart.items, fulfillment,
      neighborhood: fulfillment === "entrega"
        ? input.address!.district : null,
      cep: fulfillment === "entrega"
        ? (input.address!.zipCode ?? null) : null,
      couponCode: cart.couponCode ?? null,
      normalizedWhatsapp: whatsapp,
      windowStart: new Date(cart.windowStartAt), now,
      lockCoupon: true,
      checkoutIdempotencyKey: input.idempotencyKey });
    const expired = quoteRow.status !== "ativa"
      || new Date(quoteRow.expires_at).getTime() <= now.getTime();
    const changed = contentHash(quoteSnapshot(q))
      !== contentHash(quoteRow.snapshot);
    if (expired || changed || !q.canCheckout
        || !q.paymentMethods.includes(input.paymentMethod)) {
      // Nova cotação para reconfirmar; nenhum pedido nasce.
      await tx.query(
        `update public.storefront_checkout_quotes
         set status = $3 where company_id = $1 and id = $2
           and status = 'ativa'`,
        [store.companyId, quoteRow.id,
          expired ? "expirada" : "substituida"]);
      let fresh = null;
      if (q.canCheckout) {
        const inserted = await insertQuoteTx(tx, store, cart, q, now);
        fresh = quoteShape(store, q, {
          quoteToken: inserted.token,
          expiresAt: inserted.expiresAt.toISOString() });
      } else {
        fresh = quoteShape(store, q, { quoteToken: null });
      }
      return { kind: "reconfirm",
        code: expired && !changed && q.canCheckout
          ? "cotacao_expirada" : "reconfirmacao_necessaria",
        message: expired && !changed && q.canCheckout
          ? "A cotação venceu (15 minutos). Confira os valores "
            + "e confirme de novo."
          : "Algo mudou desde a cotação (preço, disponibilidade, "
            + "cupom ou janela). Confira a nova cotação e "
            + "confirme de novo — nenhum pedido foi criado.",
        quote: fresh };
    }

    // Cliente visitante: cria/reaproveita dentro da empresa pelo
    // contato normalizado, sem devolver dado existente.
    const foundCustomer = await findCustomerByContactTx(
      tx, store.companyId, whatsapp);
    let customer = foundCustomer;
    let customerCreated = false;
    if (customer?.anonymized_at) customer = null;
    if (customer?.status === "bloqueado")
      throw new ApiError(409, "pedido_recusado",
        "Não conseguimos concluir o pedido com este contato. "
        + "Fale com a loja pelo WhatsApp.");
    if (!customer) {
      customer = (await tx.query(
        `insert into public.customers(
           company_id, name, status, source, privacy_notice_ack_at,
           marketing_consent_at, marketing_consent_source)
         values ($1,$2,'ativo','loja',$3,$4,$5) returning id`,
        [store.companyId, input.customer.name.trim(),
          now.toISOString(),
          input.marketingConsent ? now.toISOString() : null,
          input.marketingConsent ? "loja_checkout" : null],
      )).rows[0] as any;
      customerCreated = true;
      // Contato compartilhado só existe se o contato já era de
      // cliente anonimizado (achado pela função e não
      // reaproveitado); sem achado, o contato é novo.
      const shared = Boolean(foundCustomer?.anonymized_at);
      await tx.query(
        `insert into public.customer_contacts(
           company_id, customer_id, kind, value, normalized_value,
           is_primary, can_message, is_shared)
         values ($1,$2,'whatsapp',$3,$4,true,true,$5)`,
        [store.companyId, customer.id, input.customer.whatsapp,
          whatsapp, shared]);
    } else {
      // Consentimentos: ciência registra se faltava; marketing
      // só liga com opt-in (nunca desliga o que já existia).
      await tx.query(
        `update public.customers set
           privacy_notice_ack_at =
             coalesce(privacy_notice_ack_at, $3),
           marketing_consent_at = case
             when $4 and marketing_consent_at is null then $3
             else marketing_consent_at end,
           marketing_consent_source = case
             when $4 and marketing_consent_at is null
               then 'loja_checkout'
             else marketing_consent_source end
         where company_id = $1 and id = $2
           and anonymized_at is null`,
        [store.companyId, customer.id, now.toISOString(),
          input.marketingConsent]);
    }

    // Endereço: snapshot sempre; salvo só com ciência do cliente.
    let addressId: string | null = null;
    let addressSnapshot: any = null;
    if (fulfillment === "entrega" && input.address) {
      const a = input.address;
      const ufResult = normalizeUf(a.state);
      if (!ufResult.valid || !ufResult.uf)
        throw new ApiError(400, "endereco_invalido",
          "UF do endereço inválida.");
      const uf = ufResult.uf;
      const zipResult = a.zipCode
        ? normalizeZipCode(a.zipCode) : null;
      if (a.zipCode && (!zipResult?.valid || !zipResult.zip))
        throw new ApiError(400, "endereco_invalido",
          "CEP do endereço inválido.");
      const zip = zipResult?.zip ?? null;
      addressSnapshot = {
        label: "Entrega (loja)", zipCode: zip,
        street: a.street.trim(), number: a.number.trim(),
        complement: a.complement?.trim() || null,
        district: a.district.trim(), city: a.city.trim(),
        state: uf, reference: a.reference?.trim() || null,
      };
      if (input.saveAddress) {
        // Endereços salvos só pela função controlada (cliente
        // manual não é varrido pela loja — 038).
        const savedAddresses = (await tx.query(
          `select * from app.storefront_customer_addresses($1,$2)`,
          [store.companyId, customer.id])).rows as any[];
        const same = savedAddresses.find((addr) =>
          (addr.zip_code ?? "") === (zip ?? "")
          && String(addr.street ?? "").toLowerCase()
            === addressSnapshot.street.toLowerCase()
          && (addr.number ?? "") === addressSnapshot.number
          && String(addr.district ?? "").toLowerCase()
            === addressSnapshot.district.toLowerCase());
        if (same) addressId = same.id;
        else {
          const hasDefault = savedAddresses.some(
            (addr) => addr.is_default);
          // Sem RETURNING: endereço de cliente manual não é
          // legível pela loja até virar pedido da loja.
          addressId = randomUUID();
          await tx.query(
            `insert into public.customer_addresses(
               id, company_id, customer_id, label, zip_code, street,
               number, complement, district, city, state,
               reference, is_default)
             values ($1,$2,$3,'Entrega (loja)',$4,$5,$6,$7,$8,$9,
                     $10,$11,$12)`,
            [addressId, store.companyId, customer.id, zip,
              addressSnapshot.street, addressSnapshot.number,
              addressSnapshot.complement,
              addressSnapshot.district, addressSnapshot.city, uf,
              addressSnapshot.reference, !hasDefault]);
        }
      }
    }

    const initial = initialOrderState({
      paymentMethod: input.paymentMethod,
      depositCents: q.depositCents });
    const depositDeadline = q.depositCents > 0
      ? new Date(now.getTime()
          + Number(store.settings
              .deposit_payment_deadline_minutes) * 60_000)
      : null;
    const year = yearInTimezone(now, store.timezone);
    const orderNumber = await nextOrderNumberTx(
      tx, store.companyId, year);
    const hasStockControl = q.lines.some((l) =>
      l.saleMode === "pronta_entrega"
      || l.addons.some((a) => a.linkedStockItemId));
    const order = (await tx.query(
      `insert into public.sales_orders(
         company_id, customer_id, document_kind, status, origin,
         order_number, order_year, timezone_snapshot, approved_at,
         approval_channel, converted_at, fulfillment,
         scheduled_start_at, scheduled_end_at, customer_address_id,
         customer_snapshot, delivery_address_snapshot,
         settings_snapshot, terms_snapshot, subtotal_amount,
         item_discount_amount, order_discount_type,
         order_discount_value, order_discount_amount,
         order_discount_reason, delivery_fee_amount, total_amount,
         deposit_required_amount, deposit_required_pct_snapshot,
         stock_status, idempotency_key, payload_hash)
       values ($1,$2,'encomenda',$3,'loja',$4,$5,$6,$7,'loja',$7,
               $8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,
               $16,0,'valor',$17,$17,$18,$19,$20,$21,$22,$23,$24,$25)
       returning id`,
      [store.companyId, customer.id, initial.orderStatus,
        orderNumber, year, store.timezone, now.toISOString(),
        fulfillment, q.window.startAt, q.window.endAt, addressId,
        JSON.stringify({
          customerId: customer.id,
          name: customerCreated
            ? input.customer.name.trim() : customer.name,
          contactKind: "whatsapp",
          contactValue: formatPhoneBR(whatsapp),
          contactNormalized: whatsapp, canMessage: true }),
        addressSnapshot ? JSON.stringify(addressSnapshot) : null,
        JSON.stringify({
          timezone: store.salesSettings.timezone,
          depositRequiredPct:
            store.salesSettings.depositRequiredPct,
          depositMinAmount: store.salesSettings.depositMinAmount,
          defaultDeliveryFee:
            store.salesSettings.defaultDeliveryFee,
          discountLimitPct: store.salesSettings.discountLimitPct,
          allowConfirmWithShortage:
            store.salesSettings.allowConfirmWithShortage,
          allowDeliveryWithBalance:
            store.salesSettings.allowDeliveryWithBalance,
          cancellationTerms:
            store.salesSettings.cancellationTerms }),
        store.settings.terms_text ?? null,
        centsToNumeric(q.subtotalCents),
        centsToNumeric(q.discountCents),
        q.coupon.coupon
          ? `Cupom ${q.coupon.code} (loja)` : null,
        centsToNumeric(q.deliveryFeeCents),
        centsToNumeric(q.totalCents),
        centsToNumeric(q.depositCents),
        store.salesSettings.depositRequiredPct,
        hasStockControl ? "nao_reservado" : "nao_aplicavel",
        input.idempotencyKey, payloadHash])).rows[0] as any;

    // Itens com snapshot; adicional é linha filha com o preço
    // próprio congelado e vínculo à opção do cadastro.
    let sort = 0;
    for (const line of q.lines) {
      const stockMode = line.saleMode === "pronta_entrega"
        ? (line.stockKind === "revenda"
            || line.stockKind === "produto_acabado"
            ? line.stockKind : "sem_controle")
        : (line.recipeId && line.recipeVersionId
            ? "insumos" : "sem_controle");
      const itemRow = (await tx.query(
        `insert into public.sales_order_items(
           company_id, sales_order_id, item_kind, product_id,
           product_variant_id, flavor_id, recipe_id,
           recipe_version_id, stock_item_id, name_snapshot,
           variant_name_snapshot, flavor_name_snapshot,
           size_label_snapshot, sku_snapshot, notes,
           commercial_unit, quantity, unit_price, gross_amount,
           discount_amount, net_amount, price_source,
           recipe_scale_factor, recipe_yield_qty,
           variant_yield_qty, stock_consumption_mode, sort_order,
           category_id_snapshot, category_name_snapshot,
           category_snapshot_source)
         values ($1,$2,'catalogo',$3,$4,$5,$6,$7,$8,$9,$10,$11,
                 $12,$13,$14,'un',$15,$16,$17,0,$17,'catalogo',
                 $18,$19,$20,$21,$22,$23,$24,$25)
         returning id`,
        [store.companyId, order.id, line.productId,
          line.variantId, line.flavorId, line.recipeId,
          line.recipeVersionId,
          stockMode === "insumos" ? null : line.stockItemId,
          line.title, line.variantName, line.flavorName,
          line.sizeLabel, line.sku, line.note, line.quantity,
          centsToNumeric(line.unitPriceCents),
          centsToNumeric(line.lineItemsCents),
          line.recipeScaleFactor, line.recipeYieldQty,
          line.variantYieldQty, stockMode, sort++,
          line.categoryId, line.categoryName,
          line.categoryId ? "venda" : null])).rows[0] as any;
      for (const addon of line.addons) {
        const addonMode = addon.linkedStockItemId
          && (addon.linkedStockKind === "revenda"
            || addon.linkedStockKind === "produto_acabado")
          ? addon.linkedStockKind : "sem_controle";
        await tx.query(
          `insert into public.sales_order_items(
             company_id, sales_order_id, parent_item_id, item_kind,
             product_variant_id, stock_item_id, name_snapshot,
             description_snapshot, commercial_unit, quantity,
             unit_price, gross_amount, discount_amount, net_amount,
             price_source, stock_consumption_mode, sort_order,
             addon_option_id, addon_snapshot)
           values ($1,$2,$3,'adicional',$4,$5,$6,$7,'un',$8,$9,
                   $10,0,$10,'catalogo',$11,$12,$13,$14::jsonb)`,
          [store.companyId, order.id, itemRow.id,
            addon.linkedVariantId, addon.linkedStockItemId,
            addon.name,
            `Adicional: ${addon.groupName}`,
            line.quantity,
            centsToNumeric(addon.priceCents),
            centsToNumeric(addon.priceCents * line.quantity),
            addonMode, sort++, addon.optionId,
            JSON.stringify({
              optionId: addon.optionId, groupId: addon.groupId,
              groupName: addon.groupName, name: addon.name,
              priceCents: addon.priceCents,
              linkedVariantId: addon.linkedVariantId,
              stockQtyPerUnit: addon.stockQtyPerUnit })]);
      }
    }

    const insertedStorefrontOrder = (await tx.query(
      `insert into public.storefront_orders(
         company_id, sales_order_id, tracking_token_hash,
         tracking_expires_at, payment_method, payment_state,
         deposit_amount, deposit_deadline_at, privacy_ack_at,
         marketing_consent, marketing_consent_at,
         marketing_consent_source, settings_snapshot,
         estimated_production_minutes, production_planned_date,
         idempotency_key, payload_hash, share_origin)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,
               $14,$15,$16,$17,$18)
       returning id`,
      [store.companyId, order.id, sha256(trackingToken),
        new Date(now.getTime() + 365 * 86_400_000).toISOString(),
        input.paymentMethod, initial.paymentState,
        centsToNumeric(q.depositCents),
        depositDeadline?.toISOString() ?? null,
        now.toISOString(), input.marketingConsent,
        input.marketingConsent ? now.toISOString() : null,
        input.marketingConsent ? "loja_checkout" : null,
        JSON.stringify({
          slug: store.slug, fulfillment,
          zoneId: q.zone.zone?.id ?? null,
          zoneName: q.zone.zone?.name ?? null,
          windowStartAt: q.window.startAt,
          windowEndAt: q.window.endAt,
          couponCode: q.coupon.coupon ? q.coupon.code : null,
          capacityChecked: q.capacity.checked,
          capacityPromise: q.capacity.promise,
          depositPaymentDeadlineMinutes: Number(store.settings
            .deposit_payment_deadline_minutes),
          termsText: store.settings.terms_text ?? null,
          cancellationPolicyText:
            store.settings.cancellation_policy_text ?? null }),
        q.capacity.estimatedMinutes, q.capacity.plannedDate,
        input.idempotencyKey, payloadHash,
        input.shareOrigin?.trim() || null])).rows[0] as any;
    // returning só id (2.7): campos do shape vêm dos valores
    // já validados no servidor, sem reler coluna sensível.
    const storefrontOrder = { ...insertedStorefrontOrder,
      payment_method: input.paymentMethod,
      payment_state: initial.paymentState,
      deposit_amount: centsToNumeric(q.depositCents),
      deposit_deadline_at:
        depositDeadline?.toISOString() ?? null };

    await tx.query(
      `update public.storefront_checkout_quotes
       set status = 'consumida', consumed_storefront_order_id = $3
       where company_id = $1 and id = $2`,
      [store.companyId, quoteRow.id, storefrontOrder.id]);

    if (q.coupon.coupon) {
      await tx.query(
        `insert into public.storefront_coupon_redemptions(
           company_id, coupon_id, storefront_order_id,
           sales_order_id, customer_id, contact_hash,
           discount_amount, shipping_discount_amount, status,
           idempotency_key, consumed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [store.companyId, q.coupon.coupon.id, storefrontOrder.id,
          order.id, customer.id, contactHashOf(whatsapp),
          centsToNumeric(q.coupon.discountCents),
          centsToNumeric(q.coupon.shippingDiscountCents),
          initial.confirmNow ? "consumido" : "reservado",
          `loja-cupom:${input.idempotencyKey}`,
          initial.confirmNow ? now.toISOString() : null]);
    }

    // Espera de estoque da pronta entrega (e adicional vinculado)
    // até o prazo do sinal; na confirmação ela é adotada.
    const holdItems = new Map<string, {
      stockItemId: string; locationId: string | null;
      qty: number }>();
    const addHold = (stockItemId: string | null,
      locationId: string | null, qty: number) => {
      if (!stockItemId || qty <= 0) return;
      const key = `${stockItemId}|${locationId ?? ""}`;
      const current = holdItems.get(key);
      if (current) current.qty += qty;
      else holdItems.set(key, { stockItemId, locationId, qty });
    };
    for (const line of q.lines) {
      if (line.saleMode === "pronta_entrega")
        addHold(line.stockItemId, line.stockLocationId,
          line.quantity);
      for (const addon of line.addons)
        if (addon.linkedStockItemId)
          addHold(addon.linkedStockItemId, line.stockLocationId,
            line.quantity * addon.stockQtyPerUnit);
    }
    if (holdItems.size) {
      const holdDeadline = depositDeadline
        ?? new Date(now.getTime()
          + Number(store.settings
              .deposit_payment_deadline_minutes) * 60_000);
      await reserveStockTx(tx, store.ctx, {
        sourceType: "loja", sourceId: order.id,
        sourceKind: "espera",
        idempotencyKey: `loja-espera:${order.id}`,
        expiresAt: holdDeadline.toISOString(),
        items: [...holdItems.values()].map((h) => ({
          stockItemId: h.stockItemId, qty: String(h.qty),
          locationId: h.locationId })),
      });
    }

    await insertEventTx(tx, store.ctx, order.id,
      "loja_pedido_criado", null, initial.orderStatus, {
        summary: { origin: "loja",
          paymentMethod: input.paymentMethod,
          totalCents: q.totalCents, depositCents: q.depositCents,
          couponCode: q.coupon.coupon ? q.coupon.code : null,
          windowStartAt: q.window.startAt,
          capacityPromise: q.capacity.promise },
        idempotencyKey: input.idempotencyKey });
    await audit(tx, store.ctx, "storefront_checkout",
      "sales_orders", order.id, {
        orderLabel: orderLabelOf(order),
        totalCents: q.totalCents, depositCents: q.depositCents,
        paymentMethod: input.paymentMethod,
        status: initial.orderStatus });
    await upsertNotificationTx(tx, store.ctx, {
      type: "loja_pedido_novo",
      dedupKey: `loja_pedido_novo:${order.id}`,
      title: `Pedido da loja · ${orderLabelOf(order)}`,
      body: initial.confirmNow
        ? "Pedido confirmado na criação (sem sinal exigido). "
          + "Confira a encomenda no painel."
        : "Pedido aguardando sinal. Confira a encomenda "
          + "no painel.",
      salesOrderId: order.id, customerId: customer.id,
      dueAt: depositDeadline?.toISOString()
        ?? q.window.startAt });
    if (!initial.confirmNow && q.depositCents > 0)
      await upsertNotificationTx(tx, store.ctx, {
        type: "sinal_pendente",
        dedupKey: `sinal_pendente:${order.id}`,
        title: `Sinal pendente · ${orderLabelOf(order)}`,
        body: "Sinal de pedido da loja aguardando pagamento "
          + "dentro do prazo.",
        salesOrderId: order.id, customerId: customer.id,
        dueAt: depositDeadline?.toISOString() ?? null });

    if (initial.confirmNow) {
      // Sem sinal dentro da política: confirma na criação,
      // reutilizando reserva/produção/financeiro uma única vez.
      const stock = await reserveOrderStockTx(tx, store.ctx, order, {
        allowPartial:
          store.salesSettings.allowConfirmWithShortage,
        reason: "Confirmação automática da loja sem sinal." });
      if (stock.shortages.length
          && !store.salesSettings.allowConfirmWithShortage)
        throw new ApiError(409, "estoque_insuficiente",
          "Não foi possível confirmar por falta de estoque/"
          + "insumo. Fale com a loja para concluir o pedido.");
      await syncProductionDemandsTx(tx, store.ctx, {
        now, source: "confirmacao", salesOrderId: order.id });
      await integrateOrderConfirmedTx(tx, store.ctx, order.id,
        { now });
      await insertEventTx(tx, store.ctx, order.id,
        "loja_pedido_confirmado", initial.orderStatus,
        "confirmado", {
          summary: { origin: "loja",
            paymentMethod: input.paymentMethod,
            depositCents: 0 } });
    }
    const fresh = (await tx.query(
      `select * from public.sales_orders_operational
       where company_id = $1 and id = $2`,
      [store.companyId, order.id])).rows[0] as any;
    return { kind: "order", result: orderResultShape(
      store, fresh, storefrontOrder, trackingToken, false) };
  });
  if (outcome.kind === "reconfirm")
    throw new ApiError(409, outcome.code, outcome.message,
      { quote: outcome.quote });
  return outcome.result;
}

// ---------------------------------------------------- acompanhamento
/**
 * Acompanhamento somente leitura por token: resposta mínima e
 * mascarada, só do próprio pedido. Token errado, revogado,
 * vencido ou de outra loja respondem o mesmo 404.
 */
export async function getStorefrontTracking(
  db: Database, slug: string, token: string,
  opts?: StorefrontCheckoutOpts,
) {
  const now = nowOf(opts);
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(token))
    throw new ApiError(404, "acompanhamento_nao_encontrado",
      "Acompanhamento não encontrado.");
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope,
    "acompanhamento", { now, ip: opts?.ip ?? null,
      contactHash: sha256(`gestconfeita-loja-token:${token}`) });
  if (!scope)
    throw new ApiError(404, "loja_nao_encontrada",
      "Loja não encontrada.");
  return db.asStorefrontServer(scope, async (tx) => {
    const store = await resolveStoreTx(tx, slug);
    const row = (await tx.query(
      `select so.*, o.status, o.order_number, o.order_year,
         o.fulfillment, o.scheduled_start_at, o.scheduled_end_at,
         o.total_amount, o.delivery_address_snapshot,
         o.customer_snapshot,
         coalesce((select sum(p.amount)
           from public.sales_order_payments p
           where p.company_id = o.company_id
             and p.sales_order_id = o.id
             and p.kind in ('sinal','saldo','parcial')), 0)
           as paid_amount
       from public.storefront_orders so
       join public.sales_orders o
         on o.company_id = so.company_id
        and o.id = so.sales_order_id
       where so.company_id = $1 and so.tracking_token_hash = $2
         and so.tracking_revoked_at is null
         and so.tracking_expires_at > $3`,
      [store.companyId, sha256(token), now.toISOString()],
    )).rows[0] as any;
    if (!row)
      throw new ApiError(404, "acompanhamento_nao_encontrado",
        "Acompanhamento não encontrado.");
    const items = (await tx.query(
      `select name_snapshot, variant_name_snapshot,
         flavor_name_snapshot, quantity, item_kind, parent_item_id,
         id, net_amount, product_id
       from public.sales_order_items
       where company_id = $1 and sales_order_id = $2
         and deleted_at is null
       order by sort_order, created_at`,
      [store.companyId, row.sales_order_id])).rows as any[];
    const reviewRow = (await tx.query(
      `select rating, review_text, display_name, status,
         store_reply, product_id, product_title_snapshot,
         created_at
       from public.storefront_reviews
       where company_id = $1 and sales_order_id = $2`,
      [store.companyId, row.sales_order_id])).rows[0] as any;
    const totalCents = toCents(String(row.total_amount));
    const paidCents = toCents(String(row.paid_amount ?? 0));
    const depositCents = toCents(String(row.deposit_amount));
    const facts = {
      paymentMethod: row.payment_method,
      paymentState: row.payment_state,
      orderStatus: row.status,
      depositCents,
      deadlineAt: row.deposit_deadline_at
        ? new Date(row.deposit_deadline_at) : null,
      proofSubmittedAt: row.proof_submitted_at
        ? new Date(row.proof_submitted_at) : null,
      now,
    };
    return {
      storeSlug: store.slug,
      storeName: store.settings.display_name ?? "Loja",
      orderLabel: documentNumberLabel("encomenda",
        row.order_year, row.order_number),
      customerFirstName: displayFirstName(
        row.customer_snapshot?.name ?? "Cliente"),
      status: row.status,
      statusLabel: trackingStatusLabel(row.status),
      paymentMethod: row.payment_method,
      paymentMethodLabel: PAYMENT_METHOD_LABEL[
        row.payment_method as StorefrontPaymentMethod]
        ?? row.payment_method,
      paymentState: row.payment_state,
      fulfillment: row.fulfillment,
      windowStartAt: iso(row.scheduled_start_at),
      windowEndAt: iso(row.scheduled_end_at),
      timezone: store.timezone,
      items: items.filter((i) => i.item_kind !== "adicional")
        .map((i) => ({
          productId: i.product_id ?? null,
          name: i.name_snapshot,
          variantName: i.variant_name_snapshot,
          flavorName: i.flavor_name_snapshot,
          quantity: Number(i.quantity),
          addons: items
            .filter((a) => a.parent_item_id === i.id)
            .map((a) => a.name_snapshot),
        })),
      total: fromCents(totalCents),
      deposit: fromCents(toCents(String(row.deposit_amount))),
      depositDeadlineAt: iso(row.deposit_deadline_at),
      paid: fromCents(paidCents),
      balance: fromCents(Math.max(0, totalCents - paidCents)),
      deliveryAddressMasked: row.fulfillment === "entrega"
        ? maskDeliveryAddress(row.delivery_address_snapshot)
        : null,
      pickupAddress: row.fulfillment === "retirada"
        ? store.settings.pickup_address ?? null : null,
      // Etapa 3: estado do pagamento manual traduzido e Pix
      // somente para este pedido/token, com sinal pendente e
      // dentro do prazo. Comprovante enviado esconde a chave
      // (já declarou) e pausa a expiração até a loja decidir.
      paymentStateLabel: paymentStateLabel(row.payment_state),
      pix: pixVisibleForOrder(facts) && store.priv?.pix_key
        ? { key: store.priv.pix_key,
            keyType: store.priv.pix_key_type,
            receiverName: store.priv.pix_receiver_name,
            amount: fromCents(depositCents) }
        : null,
      declaredPaidAt: iso(row.declared_paid_at),
      proofSubmittedAt: iso(row.proof_submitted_at),
      proofRejectionReason:
        row.payment_state === "aguardando_pagamento"
          ? row.proof_rejection_reason ?? null : null,
      canDeclareOrUploadProof: canDeclareOrUploadProof(facts),
      canCancel: canCustomerCancel(row.status),
      cancelledAt: iso(row.cancelled_at),
      expiredAt: iso(row.expired_at),
      cancellationReason: row.cancellation_reason ?? null,
      // Pagar na retirada/entrega: texto claro, sem "aprovado".
      payOnFulfillmentNote:
        row.payment_method === "na_retirada"
          ? "Pagamento na retirada, na loja. "
            + "Nenhum pagamento foi aprovado online."
          : row.payment_method === "na_entrega"
            ? "Pagamento na entrega. "
              + "Nenhum pagamento foi aprovado online."
            : null,
      // Avaliação (etapa 4): só entregue, uma por pedido.
      reviewsEnabled: Boolean(store.settings.reviews_enabled),
      canReview: canReviewOrder({
        orderStatus: row.status,
        reviewsEnabled: Boolean(store.settings.reviews_enabled),
        alreadyReviewed: Boolean(reviewRow) }),
      review: reviewRow ? {
        rating: Number(reviewRow.rating),
        text: reviewRow.review_text,
        displayName: reviewRow.display_name,
        status: reviewRow.status,
        statusLabel: reviewStatusLabel(reviewRow.status),
        storeReply: reviewRow.status === "aprovada"
          ? reviewRow.store_reply : null,
        productId: reviewRow.product_id,
        productTitle: reviewRow.product_title_snapshot,
      } : null,
      redoPath: ["expirado", "cancelado"]
          .includes(row.payment_state)
          || row.status === "cancelado"
        ? `/loja/${store.slug}` : null,
    };
  });
}
