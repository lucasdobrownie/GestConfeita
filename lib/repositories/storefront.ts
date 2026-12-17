/**
 * Repositório interno da loja (Fase 9, etapa 1; plano §2.1, §2.2,
 * §2.6, §3.1, §3.2).
 *
 * - Empresa sempre do contexto do servidor; RLS vale em toda
 *   consulta (db.asUser) e o papel é conferido aqui também.
 * - owner/admin configuram e publicam; member lê operação com
 *   Pix mascarado; viewer lê resumo sem Pix e sem valores
 *   sensíveis (preço de vitrine/adicional/zona também saem do
 *   resumo interno do viewer, mesmo sendo públicos na vitrine).
 * - Publicar é conferido: pré-requisitos viram pendência
 *   acionável e a publicação é recusada com a lista, nunca
 *   publicação silenciosa pela metade.
 * - Toda alteração é auditada; o resumo da auditoria nunca leva
 *   a chave Pix nem valor sensível.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  addonGroupIssues, availabilityStatus, effectiveLeadTimeHours,
  effectiveMaxQty, findHourOverlap, findZoneOverlap, maskPixKey,
  productPublicationIssues, storefrontPermissions,
  validateAddonGroupConfig, validateCepRanges,
  validateHourRange, validatePixKey, validateStorefrontColors,
  validateStorefrontSlug, variantPublicationIssues,
  type PublicationIssue, type SaleMode,
} from "@/lib/domain/storefront";
import {
  ApiError, parseOrThrow, storefrontAddonGroupSchema,
  storefrontAddonOptionSchema, storefrontExceptionSchema,
  storefrontHourSchema, storefrontProductAddonGroupsSchema,
  storefrontProductPublicationSchema, storefrontSettingsSchema,
  storefrontVariantPublicationSchema, storefrontZoneSchema,
} from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const iso = (v: unknown): string | null => (v === null
  || v === undefined ? null
  : v instanceof Date ? v.toISOString()
    : new Date(String(v)).toISOString());
const dateOnly = (v: unknown): string | null => (v === null
  || v === undefined ? null
  : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10));
const timeOnly = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v).slice(0, 5);

function mapStorefrontDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/slug_em_uso|storefront_settings_slug_key|storefront_slug_aliases_pkey/.test(msg))
    throw new ApiError(409, "slug_em_uso",
      "Este endereço de loja já está em uso (ou é endereço antigo "
      + "de outra loja). Escolha outro.");
  if (/horario_sobreposto/.test(msg))
    throw new ApiError(409, "horario_sobreposto",
      "Já existe faixa de horário sobreposta para este dia e "
      + "atendimento.");
  if (/zona_sobreposta/.test(msg))
    throw new ApiError(409, "zona_sobreposta",
      "Zona sobreposta a outra zona ativa (mesmo bairro ou CEP): "
      + "a taxa ficaria ambígua.");
  if (/zona_cep_invalida/.test(msg))
    throw new ApiError(400, "zona_cep_invalida",
      "Faixa de CEP inválida na zona de entrega.");
  if (/variacao_produto_incompativel/.test(msg))
    throw new ApiError(400, "variacao_produto_incompativel",
      "A variação não pertence a este produto/empresa.");
  if (/storefront_settings_check|contrast/.test(msg)
      && /check constraint/i.test(msg))
    throw new ApiError(400, "configuracao_invalida",
      "Configuração recusada pelo banco (contraste de cores ou "
      + "política de atendimento).");
  mapDbError(e);
}

async function adminTx<T>(
  db: Database, ctx: Ctx,
  fn: (tx: Tx, role: string) => Promise<T>,
): Promise<T> {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      return fn(tx, role);
    });
  } catch (e) { mapStorefrontDbError(e); }
}

// ------------------------------------------------------------ leitura
async function loadAdminTx(tx: Tx, ctx: Ctx, role: string) {
  const perms = storefrontPermissions(role);
  const settingsRow = (await tx.query(
    `select * from public.storefront_settings where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
  const salesSettings = (await tx.query(
    `select timezone, default_delivery_fee
       from public.company_sales_settings where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
  const capacityRow = (await tx.query(
    `select daily_capacity_minutes
       from public.company_production_settings where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
  const capacityConfigured =
    capacityRow?.daily_capacity_minutes !== null
    && capacityRow?.daily_capacity_minutes !== undefined;

  // Pix conforme o papel: completo só owner/admin; member recebe
  // a máscara da função do banco; viewer não recebe nada.
  let pix: any = { configured: false, key: null, keyType: null,
    receiverName: null, masked: null };
  let maxPayOnDeliveryAmount: number | null = null;
  if (perms.canReadPix) {
    const priv = (await tx.query(
      `select * from public.storefront_private_settings
        where company_id=$1`, [ctx.companyId])).rows[0] as any;
    if (priv) {
      maxPayOnDeliveryAmount = num(priv.max_pay_on_delivery_amount);
      if (priv.pix_key) pix = { configured: true, key: priv.pix_key,
        keyType: priv.pix_key_type,
        receiverName: priv.pix_receiver_name,
        masked: maskPixKey(priv.pix_key) };
    }
  } else if (perms.canReadOperational) {
    const masked = (await tx.query(
      `select * from app.storefront_pix_masked($1)`,
      [ctx.companyId])).rows[0] as any;
    if (masked?.pix_configured) pix = { configured: true, key: null,
      keyType: masked.pix_key_type,
      receiverName: masked.pix_receiver_name,
      masked: masked.pix_masked };
  }

  const settings = settingsRow ? {
    slug: settingsRow.slug,
    isEnabled: settingsRow.is_enabled,
    displayName: settingsRow.display_name,
    description: settingsRow.description,
    primaryColor: settingsRow.primary_color,
    backgroundColor: settingsRow.background_color,
    whatsapp: perms.canReadOperational ? settingsRow.whatsapp : null,
    instagram: settingsRow.instagram,
    pickupAddress: perms.canReadOperational
      ? settingsRow.pickup_address : null,
    minLeadTimeHours: Number(settingsRow.min_lead_time_hours),
    bookingHorizonDays: Number(settingsRow.booking_horizon_days),
    slotIntervalMinutes: Number(settingsRow.slot_interval_minutes),
    maxOrdersPerSlot: num(settingsRow.max_orders_per_slot),
    depositPaymentDeadlineMinutes:
      Number(settingsRow.deposit_payment_deadline_minutes),
    acceptsPickup: settingsRow.accepts_pickup,
    acceptsDelivery: settingsRow.accepts_delivery,
    acceptsPayOnPickup: settingsRow.accepts_pay_on_pickup,
    acceptsPayOnDelivery: settingsRow.accepts_pay_on_delivery,
    acceptMadeToOrderWithoutCapacity:
      settingsRow.accept_made_to_order_without_capacity,
    showLowStock: settingsRow.show_low_stock,
    lowStockThreshold: Number(settingsRow.low_stock_threshold),
    reviewsEnabled: settingsRow.reviews_enabled,
    reviewModerationRequired:
      settingsRow.review_moderation_required,
    hasLogo: Boolean(settingsRow.logo_storage_path),
    logoUrl: settingsRow.logo_storage_path
      ? `/api/loja/${settingsRow.slug}/logo` : null,
    termsText: settingsRow.terms_text,
    cancellationPolicyText: settingsRow.cancellation_policy_text,
    timezone: salesSettings?.timezone ?? "America/Sao_Paulo",
    defaultDeliveryFee: perms.canReadOperational
      ? num(salesSettings?.default_delivery_fee) : null,
    pix,
    maxPayOnDeliveryAmount: perms.canReadSensitiveValues
      ? maxPayOnDeliveryAmount : null,
    updatedAt: iso(settingsRow.updated_at),
    updatedBy: settingsRow.updated_by ?? null,
  } : null;

  const aliases = settingsRow ? (await tx.query(
    `select slug, created_at from public.storefront_slug_aliases
      where company_id=$1 order by created_at`,
    [ctx.companyId])).rows.map((r: any) => ({
      slug: r.slug, createdAt: iso(r.created_at) })) : [];

  const hours = (await tx.query(
    `select * from public.storefront_hours
      where company_id=$1 and deleted_at is null
      order by weekday, opens_at`, [ctx.companyId])).rows
    .map((r: any) => ({ id: r.id, weekday: Number(r.weekday),
      opensAt: timeOnly(r.opens_at), closesAt: timeOnly(r.closes_at),
      allowsPickup: r.allows_pickup,
      allowsDelivery: r.allows_delivery, isActive: r.is_active }));

  const exceptions = (await tx.query(
    `select * from public.storefront_calendar_exceptions
      where company_id=$1 and deleted_at is null
      order by exception_date`, [ctx.companyId])).rows
    .map((r: any) => ({ id: r.id,
      exceptionDate: dateOnly(r.exception_date), kind: r.kind,
      opensAt: timeOnly(r.opens_at), closesAt: timeOnly(r.closes_at),
      allowsPickup: r.allows_pickup,
      allowsDelivery: r.allows_delivery,
      maxOrders: num(r.max_orders),
      publicMessage: r.public_message,
      internalReason: perms.canReadOperational
        ? r.internal_reason : null,
      isActive: r.is_active }));

  const zones = (await tx.query(
    `select * from public.storefront_delivery_zones
      where company_id=$1 and deleted_at is null
      order by sort_order, name`, [ctx.companyId])).rows
    .map((r: any) => ({ id: r.id, name: r.name,
      neighborhoods: r.neighborhoods ?? [],
      cepRanges: r.cep_ranges ?? [],
      deliveryFee: perms.canReadOperational
        ? num(r.delivery_fee) : null,
      minOrderAmount: perms.canReadOperational
        ? num(r.min_order_amount) : null,
      freeShippingFrom: perms.canReadOperational
        ? num(r.free_shipping_from) : null,
      extraLeadTimeHours: Number(r.extra_lead_time_hours),
      isActive: r.is_active, sortOrder: Number(r.sort_order) }));

  const locations = (await tx.query(
    `select id, name, is_default, is_active
       from public.stock_locations
      where company_id=$1 and deleted_at is null
      order by is_default desc, name`, [ctx.companyId])).rows
    .map((r: any) => ({ id: r.id, name: r.name,
      isDefault: r.is_default, isActive: r.is_active }));

  const addonGroupsRaw = (await tx.query(
    `select g.*,
       (select count(*)::int from public.storefront_addon_options o
         where o.company_id=g.company_id and o.group_id=g.id
           and o.is_active and o.deleted_at is null)
         as active_option_count
       from public.storefront_addon_groups g
      where g.company_id=$1 and g.deleted_at is null
      order by g.sort_order, g.name`, [ctx.companyId])).rows as any[];
  const addonOptionsRaw = (await tx.query(
    `select o.*, lv.name as linked_variant_name,
            lp.name as linked_product_name
       from public.storefront_addon_options o
       left join public.product_variants lv
         on lv.company_id=o.company_id
        and lv.id=o.linked_variant_id
       left join public.products lp
         on lp.company_id=lv.company_id and lp.id=lv.product_id
      where o.company_id=$1 and o.deleted_at is null
      order by o.sort_order, o.name`, [ctx.companyId])).rows as any[];
  const addonGroups = addonGroupsRaw.map((g: any) => ({
    id: g.id, name: g.name, description: g.description,
    minChoices: Number(g.min_choices),
    maxChoices: Number(g.max_choices),
    sortOrder: Number(g.sort_order), isActive: g.is_active,
    activeOptionCount: Number(g.active_option_count),
    issues: addonGroupIssues({ id: g.id, name: g.name,
      minChoices: Number(g.min_choices),
      maxChoices: Number(g.max_choices), isActive: g.is_active,
      activeOptionCount: Number(g.active_option_count) }),
    options: addonOptionsRaw.filter((o: any) => o.group_id === g.id)
      .map((o: any) => ({ id: o.id, groupId: o.group_id,
        name: o.name, description: o.description,
        price: perms.canReadOperational ? num(o.price) : null,
        isActive: o.is_active, sortOrder: Number(o.sort_order),
        linkedVariantId: perms.canReadOperational
          ? o.linked_variant_id : null,
        linkedVariantName: perms.canReadOperational
          ? (o.linked_variant_id
            ? `${o.linked_product_name ?? ""} · ${o.linked_variant_name ?? ""}`
            : null) : null,
        stockQtyPerUnit: perms.canReadOperational
          ? num(o.stock_qty_per_unit) : null })),
  }));

  const links = (await tx.query(
    `select product_id, group_id, sort_order, is_active
       from public.storefront_product_addon_groups
      where company_id=$1 order by sort_order`,
    [ctx.companyId])).rows as any[];

  const productsRaw = (await tx.query(
    `select p.id, p.name, p.slug, p.description, p.status,
            p.product_type, p.category_id, p.prep_minutes,
            p.lead_time_hours, p.is_visible_in_store,
            c.name as category_name,
            case when p.category_id is null then null
                 else (c.id is not null and c.is_active
                       and c.deleted_at is null
                       and c.scope='produto') end
              as category_active,
            sp.is_published as sp_published, sp.is_featured,
            sp.sort_order as sp_sort, sp.display_title,
            sp.display_description, sp.min_qty, sp.max_qty,
            sp.lead_time_hours_override, sp.legacy_intent,
            (select count(*)::int from public.product_images i
              where i.company_id=p.company_id
                and i.product_id=p.id and i.deleted_at is null)
              as image_count
       from public.products p
       left join public.categories c
         on c.company_id=p.company_id and c.id=p.category_id
       left join public.storefront_products sp
         on sp.company_id=p.company_id and sp.product_id=p.id
      where p.company_id=$1 and p.deleted_at is null
      order by coalesce(sp.sort_order, 0), p.name`,
    [ctx.companyId])).rows as any[];

  const variantsRaw = (await tx.query(
    `select v.id, v.product_id, v.name, v.sku, v.size_label,
            v.flavor_id, v.price_override, v.is_active,
            v.sort_order as variant_sort,
            f.name as flavor_name,
            case when v.flavor_id is null then null
                 else (f.id is not null and f.is_active
                       and f.deleted_at is null) end
              as flavor_active,
            sv.is_published as sv_published,
            sv.sort_order as sv_sort, sv.sale_mode,
            sv.stock_location_id, sv.max_qty as sv_max_qty,
            sv.show_low_stock, sv.low_stock_threshold,
            exists (select 1 from public.stock_items si
                     where si.company_id=v.company_id
                       and si.product_variant_id=v.id
                       and si.track_stock and si.is_active
                       and si.deleted_at is null
                       and si.item_kind in
                         ('revenda','produto_acabado')
                       and exists (
                         select 1 from public.stock_locations loc
                          where loc.company_id=si.company_id
                            and loc.deleted_at is null
                            and loc.is_active
                            and loc.id = coalesce(
                              sv.stock_location_id,
                              (select d.id
                                 from public.stock_locations d
                                where d.company_id=si.company_id
                                  and d.is_default
                                  and d.deleted_at is null
                                  and d.is_active limit 1))))
              as stock_controlled,
            coalesce((select sum(greatest(
                        b.qty_on_hand - b.qty_reserved, 0))
                       from public.stock_items si
                       join public.stock_lots lot
                         on lot.company_id=si.company_id
                        and lot.stock_item_id=si.id
                        and lot.status='ativo'
                        and (lot.expires_at is null
                             or lot.expires_at >= current_date)
                        and lot.location_id = coalesce(
                          sv.stock_location_id,
                          (select d.id from public.stock_locations d
                            where d.company_id=si.company_id
                              and d.is_default
                              and d.deleted_at is null
                              and d.is_active limit 1))
                       join public.stock_lot_balances b
                         on b.company_id=lot.company_id
                        and b.lot_id=lot.id
                      where si.company_id=v.company_id
                        and si.product_variant_id=v.id), 0)
              as available_qty_internal,
            exists (select 1
                      from public.product_variant_recipes pvr
                      join public.recipes r
                        on r.company_id=pvr.company_id
                       and r.id=pvr.recipe_id
                       and r.status='ativa'
                       and r.deleted_at is null
                      join public.recipe_versions rv
                        on rv.company_id=pvr.company_id
                       and rv.recipe_id=pvr.recipe_id
                       and rv.status='publicada'
                       and (pvr.recipe_version_id is null
                            or rv.id=pvr.recipe_version_id)
                     where pvr.company_id=v.company_id
                       and pvr.product_variant_id=v.id
                       and pvr.deleted_at is null)
              as has_published_recipe,
            exists (select 1
                      from public.product_variant_recipes pvr
                      join public.recipe_versions rv
                        on rv.company_id=pvr.company_id
                       and rv.recipe_id=pvr.recipe_id
                       and rv.status='publicada'
                       and rv.prep_minutes is not null
                       and (pvr.recipe_version_id is null
                            or rv.id=pvr.recipe_version_id)
                     where pvr.company_id=v.company_id
                       and pvr.product_variant_id=v.id
                       and pvr.deleted_at is null)
              as recipe_prep_known
       from public.product_variants v
       left join public.flavors f
         on f.company_id=v.company_id and f.id=v.flavor_id
       left join public.storefront_variants sv
         on sv.company_id=v.company_id
        and sv.product_variant_id=v.id
      where v.company_id=$1 and v.deleted_at is null
      order by v.sort_order, v.name`, [ctx.companyId])).rows as any[];

  const storeEnabled = Boolean(settingsRow?.is_enabled);
  const products = productsRaw.map((p: any) => {
    const productPublished = Boolean(p.sp_published);
    const variants = variantsRaw
      .filter((v: any) => v.product_id === p.id)
      .map((v: any) => {
        const saleMode = (v.sale_mode ?? "sob_encomenda") as SaleMode;
        const hasKnownLeadTime = p.prep_minutes !== null
          || p.lead_time_hours !== null
          || p.lead_time_hours_override !== null
          || Boolean(v.recipe_prep_known);
        const issues = variantPublicationIssues({
          storeEnabled, productPublished,
          productStatus: p.status,
          variantActive: Boolean(v.is_active),
          price: num(v.price_override),
          categoryActive: p.category_active,
          flavorActive: v.flavor_active,
          saleMode,
          stockControlled: Boolean(v.stock_controlled),
          hasPublishedRecipe: Boolean(v.has_published_recipe),
          hasKnownLeadTime,
        });
        return {
          id: v.id, productId: v.product_id, name: v.name,
          sku: perms.canReadOperational ? v.sku : null,
          sizeLabel: v.size_label, flavorId: v.flavor_id,
          flavorName: v.flavor_name, isActive: v.is_active,
          price: perms.canReadOperational
            ? num(v.price_override) : null,
          isPublished: Boolean(v.sv_published),
          sortOrder: Number(v.sv_sort ?? v.variant_sort ?? 0),
          saleMode,
          stockLocationId: v.stock_location_id ?? null,
          maxQty: num(v.sv_max_qty),
          showLowStock: v.show_low_stock ?? true,
          lowStockThreshold: num(v.low_stock_threshold),
          stockControlled: Boolean(v.stock_controlled),
          hasPublishedRecipe: Boolean(v.has_published_recipe),
          hasKnownLeadTime,
          availabilityStatus: availabilityStatus({
            saleMode,
            availableQty: Number(v.available_qty_internal ?? 0),
            showLowStock: Boolean(settingsRow?.show_low_stock ?? true)
              && Boolean(v.show_low_stock ?? true),
            lowStockThreshold: Number(v.low_stock_threshold
              ?? settingsRow?.low_stock_threshold ?? 5),
            capacityConfigured,
            acceptWithoutCapacity: Boolean(
              settingsRow?.accept_made_to_order_without_capacity),
          }),
          effectiveMaxQty: effectiveMaxQty(num(p.max_qty),
            num(v.sv_max_qty)),
          effectiveLeadTimeHours: effectiveLeadTimeHours({
            storeMinHours: Number(
              settingsRow?.min_lead_time_hours ?? 0),
            productLeadHours: num(p.lead_time_hours),
            overrideHours: num(p.lead_time_hours_override),
          }),
          issues,
          canPublish: issues.length === 0,
        };
      });
    const pIssues = productPublicationIssues({
      storeEnabled, productStatus: p.status,
      categoryActive: p.category_active });
    const linkedGroupIds = links
      .filter((l: any) => l.product_id === p.id && l.is_active)
      .map((l: any) => l.group_id);
    return {
      id: p.id, name: p.name, slug: p.slug,
      description: p.description, status: p.status,
      productType: p.product_type, categoryId: p.category_id,
      categoryName: p.category_name,
      isVisibleInStoreIntent: Boolean(p.is_visible_in_store),
      legacyIntent: Boolean(p.legacy_intent),
      imageCount: Number(p.image_count ?? 0),
      isPublished: productPublished,
      isFeatured: Boolean(p.is_featured),
      sortOrder: Number(p.sp_sort ?? 0),
      displayTitle: p.display_title,
      displayDescription: p.display_description,
      minQty: Number(p.min_qty ?? 1),
      maxQty: num(p.max_qty),
      leadTimeHoursOverride: num(p.lead_time_hours_override),
      addonGroupIds: linkedGroupIds,
      issues: pIssues,
      warnings: Number(p.image_count ?? 0) === 0
        ? [{ code: "sem_foto",
            message: "Produto sem foto (recomendado, não "
              + "obrigatório): a vitrine usa espaço neutro.",
            action: "Envie uma foto no cadastro do produto." }]
        : [],
      variants,
    };
  });

  // Pendências da loja como um todo (acionáveis).
  const pendencias: (PublicationIssue & { severity: string })[] = [];
  const push = (code: string, message: string, action: string,
    severity = "alta") =>
    pendencias.push({ code, message, action, severity });
  if (!settingsRow) {
    push("sem_configuracao",
      "A loja ainda não foi configurada (nasce desligada).",
      "Defina endereço, nome e políticas nesta tela.");
  } else {
    if (!storeEnabled)
      push("loja_desligada", "A loja está desligada e invisível.",
        "Ligue a loja quando o catálogo estiver pronto.");
    if (!settingsRow.display_name)
      push("sem_nome", "Nome de exibição da loja não definido.",
        "Informe o nome que o cliente verá na vitrine.");
    if (settingsRow.accepts_pickup && !settingsRow.pickup_address)
      push("retirada_sem_endereco",
        "Retirada aceita, mas sem endereço de retirada.",
        "Informe o endereço ou desligue a retirada.");
    if (!hours.some((h: any) => h.isActive))
      push("sem_horarios", "Nenhum horário de atendimento ativo.",
        "Cadastre os dias e faixas de retirada/entrega.", "media");
    if (settingsRow.accepts_delivery
        && !zones.some((z: any) => z.isActive))
      push("entrega_sem_zonas",
        "Entrega sem zonas: vale a taxa padrão das configurações "
        + "de venda.",
        "Cadastre zonas por bairro/CEP se a taxa variar.", "media");
    if (perms.canReadOperational && !pix.configured)
      push("pix_nao_configurado",
        "Chave Pix não configurada (necessária no checkout).",
        "Informe chave, tipo e recebedor nas configurações.",
        "media");
  }
  const validPublished = products.flatMap((p: any) => p.variants)
    .filter((v: any) => v.isPublished && v.issues.length === 0)
    .length;
  if (settingsRow && storeEnabled && validPublished === 0)
    push("nenhum_produto_valido",
      "Nenhuma variação publicada e válida na vitrine.",
      "Publique produto e variação conferindo as pendências.");
  const withIssues = products.filter((p: any) =>
    p.variants.some((v: any) => v.issues.length > 0)).length;
  if (withIssues > 0)
    push("produtos_com_pendencia",
      `${withIssues} produto(s) com pendência de publicação.`,
      "Veja a lista de pendências em cada produto/variação.",
      "media");
  for (const g of addonGroups)
    for (const issue of g.issues)
      pendencias.push({ ...issue, severity: "media" });

  return {
    role, permissions: perms, settings, aliases, hours,
    exceptions, zones, locations, addonGroups, products,
    pendencias,
    summary: {
      storeEnabled,
      publishedProducts: products
        .filter((p: any) => p.isPublished).length,
      validPublishedVariants: validPublished,
      activeZones: zones.filter((z: any) => z.isActive).length,
      activeAddonGroups: addonGroups
        .filter((g: any) => g.isActive).length,
      capacityConfigured,
    },
  };
}

export async function getStorefrontAdmin(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      return loadAdminTx(tx, ctx, role);
    });
  } catch (e) { mapStorefrontDbError(e); }
}

// -------------------------------------------------------- configurações
export async function saveStorefrontSettings(
  db: Database, ctx: Ctx, rawInput: unknown,
) {
  const input = parseOrThrow(storefrontSettingsSchema, rawInput);
  return adminTx(db, ctx, async (tx, role) => {
    const current = (await tx.query(
      `select * from public.storefront_settings where company_id=$1`,
      [ctx.companyId])).rows[0] as any;
    const priv = (await tx.query(
      `select * from public.storefront_private_settings
        where company_id=$1`, [ctx.companyId])).rows[0] as any;
    const has = (k: string) =>
      Object.prototype.hasOwnProperty.call(input, k)
      && (input as any)[k] !== undefined;
    const pick = <T,>(k: string, fallback: T): T =>
      has(k) ? (input as any)[k] : fallback;

    const slug = pick("slug", current?.slug ?? null);
    if (!slug)
      throw new ApiError(400, "slug_obrigatorio",
        "Defina o endereço da loja (slug).");
    const slugError = validateStorefrontSlug(slug);
    if (slugError)
      throw new ApiError(400,
        slugError.includes("reservado")
          ? "slug_reservado" : "slug_invalido", slugError);

    let whatsapp = pick<string | null>("whatsapp",
      current?.whatsapp ?? null);
    if (whatsapp) {
      whatsapp = whatsapp.replace(/\D/g, "");
      if (!/^[0-9]{10,15}$/.test(whatsapp))
        throw new ApiError(400, "whatsapp_invalido",
          "WhatsApp deve ter DDI+DDD+número (10 a 15 dígitos).");
    }
    let instagram = pick<string | null>("instagram",
      current?.instagram ?? null);
    if (instagram) {
      instagram = instagram.replace(/^@/, "")
        .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "")
        .replace(/\/$/, "");
      if (!/^[A-Za-z0-9._]{1,30}$/.test(instagram))
        throw new ApiError(400, "instagram_invalido",
          "Instagram deve ser o nome de usuário (sem @).");
    }

    const merged = {
      slug,
      isEnabled: pick("isEnabled", current?.is_enabled ?? false),
      displayName: pick("displayName",
        current?.display_name ?? null),
      description: pick("description", current?.description ?? null),
      primaryColor: pick("primaryColor",
        current?.primary_color ?? "#3b2416"),
      backgroundColor: pick("backgroundColor",
        current?.background_color ?? "#fff8ef"),
      whatsapp, instagram,
      pickupAddress: pick("pickupAddress",
        current?.pickup_address ?? null),
      minLeadTimeHours: pick("minLeadTimeHours",
        Number(current?.min_lead_time_hours ?? 0)),
      bookingHorizonDays: pick("bookingHorizonDays",
        Number(current?.booking_horizon_days ?? 30)),
      slotIntervalMinutes: pick("slotIntervalMinutes",
        Number(current?.slot_interval_minutes ?? 60)),
      maxOrdersPerSlot: pick("maxOrdersPerSlot",
        num(current?.max_orders_per_slot)),
      depositPaymentDeadlineMinutes:
        pick("depositPaymentDeadlineMinutes",
          Number(current?.deposit_payment_deadline_minutes ?? 60)),
      acceptsPickup: pick("acceptsPickup",
        current?.accepts_pickup ?? true),
      acceptsDelivery: pick("acceptsDelivery",
        current?.accepts_delivery ?? true),
      acceptsPayOnPickup: pick("acceptsPayOnPickup",
        current?.accepts_pay_on_pickup ?? false),
      acceptsPayOnDelivery: pick("acceptsPayOnDelivery",
        current?.accepts_pay_on_delivery ?? false),
      acceptMadeToOrderWithoutCapacity:
        pick("acceptMadeToOrderWithoutCapacity",
          current?.accept_made_to_order_without_capacity ?? false),
      showLowStock: pick("showLowStock",
        current?.show_low_stock ?? true),
      lowStockThreshold: pick("lowStockThreshold",
        Number(current?.low_stock_threshold ?? 5)),
      reviewsEnabled: pick("reviewsEnabled",
        current?.reviews_enabled ?? true),
      reviewModerationRequired: pick("reviewModerationRequired",
        current?.review_moderation_required ?? true),
      termsText: pick("termsText", current?.terms_text ?? null),
      cancellationPolicyText: pick("cancellationPolicyText",
        current?.cancellation_policy_text ?? null),
    };
    const colorError = validateStorefrontColors(
      merged.primaryColor, merged.backgroundColor);
    if (colorError)
      throw new ApiError(400, "contraste_insuficiente", colorError);
    if (!merged.acceptsPickup && !merged.acceptsDelivery)
      throw new ApiError(400, "atendimento_invalido",
        "A loja precisa aceitar retirada, entrega ou ambas.");
    if (merged.isEnabled) {
      if (!merged.displayName)
        throw new ApiError(400, "loja_sem_nome",
          "Para ligar a loja, informe o nome de exibição.");
      if (merged.acceptsPickup && !merged.pickupAddress)
        throw new ApiError(400, "retirada_sem_endereco",
          "Para ligar a loja com retirada, informe o endereço "
          + "de retirada (ou desligue a retirada).");
    }

    // Pix: ausente mantém; chave nula limpa o conjunto.
    let pixKey = priv?.pix_key ?? null;
    let pixKeyType = priv?.pix_key_type ?? null;
    let pixReceiverName = priv?.pix_receiver_name ?? null;
    let pixChanged = false;
    if (has("pixKey") || has("pixKeyType")
        || has("pixReceiverName")) {
      pixKey = has("pixKey") ? input.pixKey ?? null : pixKey;
      pixKeyType = has("pixKeyType")
        ? input.pixKeyType ?? null : pixKeyType;
      pixReceiverName = has("pixReceiverName")
        ? input.pixReceiverName ?? null : pixReceiverName;
      if (!pixKey) { pixKeyType = null; pixReceiverName = null; }
      else if (!pixKeyType || !pixReceiverName)
        throw new ApiError(400, "pix_incompleto",
          "Chave Pix exige tipo da chave e nome do recebedor.");
      else {
        const pixError = validatePixKey(pixKey, pixKeyType);
        if (pixError)
          throw new ApiError(400, "pix_invalido", pixError);
      }
      pixChanged = pixKey !== (priv?.pix_key ?? null)
        || pixKeyType !== (priv?.pix_key_type ?? null)
        || pixReceiverName !== (priv?.pix_receiver_name ?? null);
    }
    const maxPay = pick("maxPayOnDeliveryAmount",
      num(priv?.max_pay_on_delivery_amount));

    // Troca de slug: endereço antigo vira alias da mesma loja;
    // retomar um alias próprio o remove da lista de aliases.
    const oldSlug = current?.slug ?? null;
    if (oldSlug && slug !== oldSlug) {
      await tx.query(
        `delete from public.storefront_slug_aliases
          where slug=$1 and company_id=$2`, [slug, ctx.companyId]);
    }

    await tx.query(
      `insert into public.storefront_settings(
         company_id, slug, is_enabled, display_name, description,
         primary_color, background_color, whatsapp, instagram,
         pickup_address, min_lead_time_hours, booking_horizon_days,
         slot_interval_minutes, max_orders_per_slot,
         deposit_payment_deadline_minutes, accepts_pickup,
         accepts_delivery, accepts_pay_on_pickup,
         accepts_pay_on_delivery,
         accept_made_to_order_without_capacity, show_low_stock,
         low_stock_threshold, reviews_enabled,
         review_moderation_required, terms_text,
         cancellation_policy_text, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
               $16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
       on conflict (company_id) do update set
         slug=excluded.slug, is_enabled=excluded.is_enabled,
         display_name=excluded.display_name,
         description=excluded.description,
         primary_color=excluded.primary_color,
         background_color=excluded.background_color,
         whatsapp=excluded.whatsapp, instagram=excluded.instagram,
         pickup_address=excluded.pickup_address,
         min_lead_time_hours=excluded.min_lead_time_hours,
         booking_horizon_days=excluded.booking_horizon_days,
         slot_interval_minutes=excluded.slot_interval_minutes,
         max_orders_per_slot=excluded.max_orders_per_slot,
         deposit_payment_deadline_minutes=
           excluded.deposit_payment_deadline_minutes,
         accepts_pickup=excluded.accepts_pickup,
         accepts_delivery=excluded.accepts_delivery,
         accepts_pay_on_pickup=excluded.accepts_pay_on_pickup,
         accepts_pay_on_delivery=excluded.accepts_pay_on_delivery,
         accept_made_to_order_without_capacity=
           excluded.accept_made_to_order_without_capacity,
         show_low_stock=excluded.show_low_stock,
         low_stock_threshold=excluded.low_stock_threshold,
         reviews_enabled=excluded.reviews_enabled,
         review_moderation_required=
           excluded.review_moderation_required,
         terms_text=excluded.terms_text,
         cancellation_policy_text=excluded.cancellation_policy_text,
         updated_by=excluded.updated_by`,
      [ctx.companyId, merged.slug, merged.isEnabled,
        merged.displayName, merged.description, merged.primaryColor,
        merged.backgroundColor, merged.whatsapp, merged.instagram,
        merged.pickupAddress, merged.minLeadTimeHours,
        merged.bookingHorizonDays, merged.slotIntervalMinutes,
        merged.maxOrdersPerSlot,
        merged.depositPaymentDeadlineMinutes, merged.acceptsPickup,
        merged.acceptsDelivery, merged.acceptsPayOnPickup,
        merged.acceptsPayOnDelivery,
        merged.acceptMadeToOrderWithoutCapacity, merged.showLowStock,
        merged.lowStockThreshold, merged.reviewsEnabled,
        merged.reviewModerationRequired, merged.termsText,
        merged.cancellationPolicyText, ctx.userId]);

    if (oldSlug && slug !== oldSlug) {
      await tx.query(
        `insert into public.storefront_slug_aliases(
           slug, company_id, created_by) values ($1,$2,$3)
         on conflict (slug) do nothing`,
        [oldSlug, ctx.companyId, ctx.userId]);
    }

    await tx.query(
      `insert into public.storefront_private_settings(
         company_id, pix_key, pix_key_type, pix_receiver_name,
         max_pay_on_delivery_amount, updated_by)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (company_id) do update set
         pix_key=excluded.pix_key,
         pix_key_type=excluded.pix_key_type,
         pix_receiver_name=excluded.pix_receiver_name,
         max_pay_on_delivery_amount=
           excluded.max_pay_on_delivery_amount,
         updated_by=excluded.updated_by`,
      [ctx.companyId, pixKey, pixKeyType, pixReceiverName, maxPay,
        ctx.userId]);

    const changed = Object.keys(input)
      .filter((k) => !k.startsWith("pix"));
    await audit(tx, ctx, current ? "update" : "create",
      "storefront_settings", null, {
        changed, slug, isEnabled: merged.isEnabled,
        ...(oldSlug && slug !== oldSlug
          ? { slugFrom: oldSlug, slugTo: slug } : {}),
        ...(pixChanged ? { pixChanged: true } : {}),
      });
    return loadAdminTx(tx, ctx, role);
  });
}

// ------------------------------------------- horários/exceções/zonas
export async function saveStorefrontHour(
  db: Database, ctx: Ctx, rawInput: unknown, id?: string,
) {
  const input = parseOrThrow(storefrontHourSchema, rawInput);
  const error = validateHourRange(input);
  if (error) throw new ApiError(400, "horario_invalido", error);
  return adminTx(db, ctx, async (tx) => {
    const existing = (await tx.query(
      `select id, weekday, opens_at, closes_at, allows_pickup,
              allows_delivery, is_active
         from public.storefront_hours
        where company_id=$1 and deleted_at is null`,
      [ctx.companyId])).rows.map((r: any) => ({
        id: r.id, weekday: Number(r.weekday),
        opensAt: String(r.opens_at), closesAt: String(r.closes_at),
        allowsPickup: r.allows_pickup,
        allowsDelivery: r.allows_delivery,
        isActive: r.is_active }));
    if (findHourOverlap({ ...input, id }, existing))
      throw new ApiError(409, "horario_sobreposto",
        "Já existe faixa sobreposta neste dia para o mesmo "
        + "atendimento.");
    let row: any;
    if (id) {
      row = (await tx.query(
        `update public.storefront_hours set weekday=$3,
           opens_at=$4, closes_at=$5, allows_pickup=$6,
           allows_delivery=$7, is_active=$8
          where company_id=$1 and id=$2 and deleted_at is null
          returning *`,
        [ctx.companyId, id, input.weekday, input.opensAt,
          input.closesAt, input.allowsPickup, input.allowsDelivery,
          input.isActive])).rows[0];
      if (!row) throw new ApiError(404, "nao_encontrado");
    } else {
      row = (await tx.query(
        `insert into public.storefront_hours(company_id, weekday,
           opens_at, closes_at, allows_pickup, allows_delivery,
           is_active) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
        [ctx.companyId, input.weekday, input.opensAt, input.closesAt,
          input.allowsPickup, input.allowsDelivery,
          input.isActive])).rows[0];
    }
    await audit(tx, ctx, id ? "update" : "create",
      "storefront_hours", row.id,
      { weekday: input.weekday, opensAt: input.opensAt,
        closesAt: input.closesAt });
    return { id: row.id };
  });
}

export async function saveStorefrontException(
  db: Database, ctx: Ctx, rawInput: unknown, id?: string,
) {
  const input = parseOrThrow(storefrontExceptionSchema, rawInput);
  const [y, m, d] = input.exceptionDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1
      || dt.getUTCDate() !== d)
    throw new ApiError(400, "data_invalida",
      "Data da exceção não existe no calendário.");
  if (input.kind === "horario_especial") {
    if (!input.opensAt || !input.closesAt)
      throw new ApiError(400, "horario_invalido",
        "Horário especial exige abertura e fechamento.");
    const error = validateHourRange({ weekday: 0,
      opensAt: input.opensAt, closesAt: input.closesAt,
      allowsPickup: input.allowsPickup,
      allowsDelivery: input.allowsDelivery });
    if (error) throw new ApiError(400, "horario_invalido", error);
  }
  return adminTx(db, ctx, async (tx) => {
    const opensAt = input.kind === "fechado" ? null : input.opensAt;
    const closesAt = input.kind === "fechado" ? null : input.closesAt;
    let row: any;
    if (id) {
      row = (await tx.query(
        `update public.storefront_calendar_exceptions set
           exception_date=$3, kind=$4, opens_at=$5, closes_at=$6,
           allows_pickup=$7, allows_delivery=$8, max_orders=$9,
           public_message=$10, internal_reason=$11, is_active=$12
          where company_id=$1 and id=$2 and deleted_at is null
          returning *`,
        [ctx.companyId, id, input.exceptionDate, input.kind,
          opensAt, closesAt, input.allowsPickup,
          input.allowsDelivery, input.maxOrders ?? null,
          input.publicMessage ?? null,
          input.internalReason ?? null, input.isActive])).rows[0];
      if (!row) throw new ApiError(404, "nao_encontrado");
    } else {
      row = (await tx.query(
        `insert into public.storefront_calendar_exceptions(
           company_id, exception_date, kind, opens_at, closes_at,
           allows_pickup, allows_delivery, max_orders,
           public_message, internal_reason, is_active)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
        [ctx.companyId, input.exceptionDate, input.kind, opensAt,
          closesAt, input.allowsPickup, input.allowsDelivery,
          input.maxOrders ?? null, input.publicMessage ?? null,
          input.internalReason ?? null, input.isActive])).rows[0];
    }
    await audit(tx, ctx, id ? "update" : "create",
      "storefront_calendar_exceptions", row.id,
      { exceptionDate: input.exceptionDate, kind: input.kind });
    return { id: row.id };
  });
}

export async function saveStorefrontZone(
  db: Database, ctx: Ctx, rawInput: unknown, id?: string,
) {
  const input = parseOrThrow(storefrontZoneSchema, rawInput);
  const neighborhoods = [...new Map(input.neighborhoods
    .map((n) => [n.toLowerCase(), n])).values()];
  if (neighborhoods.length === 0 && input.cepRanges.length === 0)
    throw new ApiError(400, "zona_sem_cobertura",
      "A zona precisa de pelo menos um bairro ou faixa de CEP.");
  const cepError = validateCepRanges(input.cepRanges);
  if (cepError) throw new ApiError(400, "zona_cep_invalida", cepError);
  return adminTx(db, ctx, async (tx) => {
    const existing = (await tx.query(
      `select id, name, neighborhoods, cep_ranges, is_active
         from public.storefront_delivery_zones
        where company_id=$1 and deleted_at is null`,
      [ctx.companyId])).rows.map((r: any) => ({ id: r.id,
        name: r.name, neighborhoods: r.neighborhoods ?? [],
        cepRanges: r.cep_ranges ?? [], isActive: r.is_active }));
    const overlap = findZoneOverlap(
      { ...input, neighborhoods, id }, existing);
    if (overlap)
      throw new ApiError(409, "zona_sobreposta",
        `Zona sobreposta a “${overlap.name}” (mesmo bairro ou `
        + "CEP): a taxa ficaria ambígua.");
    let row: any;
    const params = [ctx.companyId, input.name, neighborhoods,
      JSON.stringify(input.cepRanges), input.deliveryFee,
      input.minOrderAmount, input.freeShippingFrom ?? null,
      input.extraLeadTimeHours, input.isActive, input.sortOrder];
    if (id) {
      row = (await tx.query(
        `update public.storefront_delivery_zones set name=$3,
           neighborhoods=$4, cep_ranges=$5::jsonb,
           delivery_fee=$6, min_order_amount=$7,
           free_shipping_from=$8, extra_lead_time_hours=$9,
           is_active=$10, sort_order=$11
          where company_id=$1 and id=$2 and deleted_at is null
          returning *`, [ctx.companyId, id, ...params.slice(1)]))
        .rows[0];
      if (!row) throw new ApiError(404, "nao_encontrado");
    } else {
      row = (await tx.query(
        `insert into public.storefront_delivery_zones(company_id,
           name, neighborhoods, cep_ranges, delivery_fee,
           min_order_amount, free_shipping_from,
           extra_lead_time_hours, is_active, sort_order)
         values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10)
         returning *`, params)).rows[0];
    }
    await audit(tx, ctx, id ? "update" : "create",
      "storefront_delivery_zones", row.id, { name: input.name });
    return { id: row.id };
  });
}

async function softDelete(
  db: Database, ctx: Ctx, table: string, entity: string,
  id: string,
) {
  return adminTx(db, ctx, async (tx) => {
    const row = (await tx.query(
      `update public.${table}
          set deleted_at=now(), is_active=false
        where company_id=$1 and id=$2 and deleted_at is null
        returning id`, [ctx.companyId, id])).rows[0];
    if (!row) throw new ApiError(404, "nao_encontrado");
    await audit(tx, ctx, "delete", entity, id, {});
    return { ok: true };
  });
}
export const deleteStorefrontHour = (
  db: Database, ctx: Ctx, id: string) =>
  softDelete(db, ctx, "storefront_hours", "storefront_hours", id);
export const deleteStorefrontException = (
  db: Database, ctx: Ctx, id: string) => softDelete(db, ctx,
  "storefront_calendar_exceptions",
  "storefront_calendar_exceptions", id);
export const deleteStorefrontZone = (
  db: Database, ctx: Ctx, id: string) => softDelete(db, ctx,
  "storefront_delivery_zones", "storefront_delivery_zones", id);
export const deleteStorefrontAddonGroup = (
  db: Database, ctx: Ctx, id: string) => softDelete(db, ctx,
  "storefront_addon_groups", "storefront_addon_groups", id);
export const deleteStorefrontAddonOption = (
  db: Database, ctx: Ctx, id: string) => softDelete(db, ctx,
  "storefront_addon_options", "storefront_addon_options", id);

// ------------------------------------------------------------ publicação
export async function saveStorefrontProductPublication(
  db: Database, ctx: Ctx, productId: string, rawInput: unknown,
) {
  const input = parseOrThrow(
    storefrontProductPublicationSchema, rawInput);
  if (input.maxQty !== null && input.maxQty !== undefined
      && input.maxQty < input.minQty)
    throw new ApiError(400, "quantidade_invalida",
      "Quantidade máxima não pode ser menor que a mínima.");
  return adminTx(db, ctx, async (tx, role) => {
    const product = (await tx.query(
      `select p.id, p.name, p.status, p.category_id,
              case when p.category_id is null then null
                   else (c.id is not null and c.is_active
                         and c.deleted_at is null
                         and c.scope='produto') end
                as category_active
         from public.products p
         left join public.categories c
           on c.company_id=p.company_id and c.id=p.category_id
        where p.company_id=$1 and p.id=$2 and p.deleted_at is null`,
      [ctx.companyId, productId])).rows[0] as any;
    if (!product) throw new ApiError(404, "nao_encontrado");
    if (input.isPublished) {
      const settings = (await tx.query(
        `select is_enabled from public.storefront_settings
          where company_id=$1`, [ctx.companyId])).rows[0] as any;
      const issues = productPublicationIssues({
        storeEnabled: Boolean(settings?.is_enabled),
        productStatus: product.status,
        categoryActive: product.category_active });
      if (issues.length)
        throw new ApiError(409, "publicacao_com_pendencia",
          "Produto não pode ser publicado ainda: "
          + issues.map((i) => i.message).join(" "), { issues });
    }
    await tx.query(
      `insert into public.storefront_products(company_id,
         product_id, is_published, is_featured, sort_order,
         display_title, display_description, min_qty, max_qty,
         lead_time_hours_override, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (company_id, product_id) do update set
         is_published=excluded.is_published,
         is_featured=excluded.is_featured,
         sort_order=excluded.sort_order,
         display_title=excluded.display_title,
         display_description=excluded.display_description,
         min_qty=excluded.min_qty, max_qty=excluded.max_qty,
         lead_time_hours_override=
           excluded.lead_time_hours_override,
         updated_by=excluded.updated_by`,
      [ctx.companyId, productId, input.isPublished, input.isFeatured,
        input.sortOrder, input.displayTitle ?? null,
        input.displayDescription ?? null, input.minQty,
        input.maxQty ?? null, input.leadTimeHoursOverride ?? null,
        ctx.userId]);
    await audit(tx, ctx, input.isPublished ? "publish" : "update",
      "storefront_products", productId,
      { name: product.name, isPublished: input.isPublished,
        isFeatured: input.isFeatured });
    return loadAdminTx(tx, ctx, role);
  });
}

export async function saveStorefrontVariantPublication(
  db: Database, ctx: Ctx, variantId: string, rawInput: unknown,
) {
  const input = parseOrThrow(
    storefrontVariantPublicationSchema, rawInput);
  return adminTx(db, ctx, async (tx, role) => {
    const admin = await loadAdminTx(tx, ctx, role);
    const product = admin.products.find((p: any) =>
      p.variants.some((v: any) => v.id === variantId));
    const variant = product?.variants
      .find((v: any) => v.id === variantId);
    if (!product || !variant)
      throw new ApiError(404, "nao_encontrado");
    if (input.stockLocationId) {
      const loc = admin.locations
        .find((l: any) => l.id === input.stockLocationId);
      if (!loc || !loc.isActive)
        throw new ApiError(400, "local_estoque_invalido",
          "Local de estoque inexistente, inativo ou de outra "
          + "empresa.");
    }
    if (input.isPublished) {
      // Reconfere com o modo/local que estão sendo salvos agora,
      // não só com o que já estava gravado.
      const stockControlled = input.saleMode === "pronta_entrega"
        ? Boolean(((await tx.query(
          `select exists (select 1 from public.stock_items si
                    where si.company_id=$1
                      and si.product_variant_id=$2
                      and si.track_stock and si.is_active
                      and si.deleted_at is null
                      and si.item_kind in
                        ('revenda','produto_acabado')
                      and exists (
                        select 1 from public.stock_locations loc
                         where loc.company_id=si.company_id
                           and loc.deleted_at is null
                           and loc.is_active
                           and loc.id = coalesce($3::uuid,
                             (select d.id
                                from public.stock_locations d
                               where d.company_id=si.company_id
                                 and d.is_default
                                 and d.deleted_at is null
                                 and d.is_active limit 1))))
             as ok`,
          [ctx.companyId, variantId,
            input.stockLocationId ?? null])).rows[0] as any)?.ok)
        : variant.stockControlled;
      const issues = variantPublicationIssues({
        storeEnabled: admin.summary.storeEnabled,
        productPublished: product.isPublished,
        productStatus: product.status,
        variantActive: variant.isActive,
        price: variant.price,
        categoryActive: product.categoryId
          ? !variant.issues.some(
            (i: any) => i.code === "categoria_inativa")
          : null,
        flavorActive: variant.flavorId
          ? !variant.issues.some(
            (i: any) => i.code === "sabor_inativo")
          : null,
        saleMode: input.saleMode,
        stockControlled,
        hasPublishedRecipe: variant.hasPublishedRecipe,
        hasKnownLeadTime: variant.hasKnownLeadTime
          || product.leadTimeHoursOverride !== null,
      });
      const maxQty = effectiveMaxQty(product.maxQty,
        input.maxQty ?? null);
      if (maxQty !== null && maxQty < product.minQty)
        issues.push({ code: "quantidade_incompativel",
          message: `Quantidade máxima por pedido (${maxQty}) é `
            + `menor que a mínima do produto (${product.minQty}).`,
          action: "Ajuste mínimo/máximo do produto ou da variação." });
      if (issues.length)
        throw new ApiError(409, "publicacao_com_pendencia",
          "Variação não pode ser publicada ainda: "
          + issues.map((i) => i.message).join(" "), { issues });
    }
    await tx.query(
      `insert into public.storefront_variants(company_id,
         product_variant_id, product_id, is_published, sort_order,
         sale_mode, stock_location_id, max_qty, show_low_stock,
         low_stock_threshold, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (company_id, product_variant_id) do update set
         product_id=excluded.product_id,
         is_published=excluded.is_published,
         sort_order=excluded.sort_order,
         sale_mode=excluded.sale_mode,
         stock_location_id=excluded.stock_location_id,
         max_qty=excluded.max_qty,
         show_low_stock=excluded.show_low_stock,
         low_stock_threshold=excluded.low_stock_threshold,
         updated_by=excluded.updated_by`,
      [ctx.companyId, variantId, product.id, input.isPublished,
        input.sortOrder, input.saleMode,
        input.stockLocationId ?? null, input.maxQty ?? null,
        input.showLowStock, input.lowStockThreshold ?? null,
        ctx.userId]);
    await audit(tx, ctx, input.isPublished ? "publish" : "update",
      "storefront_variants", variantId,
      { productName: product.name, variantName: variant.name,
        isPublished: input.isPublished, saleMode: input.saleMode });
    return loadAdminTx(tx, ctx, role);
  });
}

// ------------------------------------------------------------ adicionais
export async function saveStorefrontAddonGroup(
  db: Database, ctx: Ctx, rawInput: unknown, id?: string,
) {
  const input = parseOrThrow(storefrontAddonGroupSchema, rawInput);
  const error = validateAddonGroupConfig(input);
  if (error) throw new ApiError(400, "adicional_invalido", error);
  return adminTx(db, ctx, async (tx) => {
    let row: any;
    if (id) {
      row = (await tx.query(
        `update public.storefront_addon_groups set name=$3,
           description=$4, min_choices=$5, max_choices=$6,
           sort_order=$7, is_active=$8
          where company_id=$1 and id=$2 and deleted_at is null
          returning *`,
        [ctx.companyId, id, input.name, input.description ?? null,
          input.minChoices, input.maxChoices, input.sortOrder,
          input.isActive])).rows[0];
      if (!row) throw new ApiError(404, "nao_encontrado");
    } else {
      row = (await tx.query(
        `insert into public.storefront_addon_groups(company_id,
           name, description, min_choices, max_choices, sort_order,
           is_active) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
        [ctx.companyId, input.name, input.description ?? null,
          input.minChoices, input.maxChoices, input.sortOrder,
          input.isActive])).rows[0];
    }
    await audit(tx, ctx, id ? "update" : "create",
      "storefront_addon_groups", row.id, { name: input.name,
        minChoices: input.minChoices,
        maxChoices: input.maxChoices });
    return { id: row.id };
  });
}

export async function saveStorefrontAddonOption(
  db: Database, ctx: Ctx, groupId: string, rawInput: unknown,
  optionId?: string,
) {
  const input = parseOrThrow(storefrontAddonOptionSchema, rawInput);
  return adminTx(db, ctx, async (tx) => {
    const group = (await tx.query(
      `select id from public.storefront_addon_groups
        where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, groupId])).rows[0];
    if (!group) throw new ApiError(404, "nao_encontrado");
    if (input.linkedVariantId) {
      const linked = (await tx.query(
        `select id from public.product_variants
          where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, input.linkedVariantId])).rows[0];
      if (!linked)
        throw new ApiError(400, "vinculo_invalido",
          "Variação vinculada inexistente ou de outra empresa.");
    }
    let row: any;
    if (optionId) {
      row = (await tx.query(
        `update public.storefront_addon_options set name=$4,
           description=$5, price=$6, is_active=$7, sort_order=$8,
           linked_variant_id=$9, stock_qty_per_unit=$10
          where company_id=$1 and group_id=$2 and id=$3
            and deleted_at is null
          returning *`,
        [ctx.companyId, groupId, optionId, input.name,
          input.description ?? null, input.price, input.isActive,
          input.sortOrder, input.linkedVariantId ?? null,
          input.stockQtyPerUnit])).rows[0];
      if (!row) throw new ApiError(404, "nao_encontrado");
    } else {
      row = (await tx.query(
        `insert into public.storefront_addon_options(company_id,
           group_id, name, description, price, is_active,
           sort_order, linked_variant_id, stock_qty_per_unit)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
        [ctx.companyId, groupId, input.name,
          input.description ?? null, input.price, input.isActive,
          input.sortOrder, input.linkedVariantId ?? null,
          input.stockQtyPerUnit])).rows[0];
    }
    await audit(tx, ctx, optionId ? "update" : "create",
      "storefront_addon_options", row.id,
      { name: input.name, groupId,
        linkedVariantId: input.linkedVariantId ?? null });
    return { id: row.id };
  });
}

export async function setStorefrontProductAddonGroups(
  db: Database, ctx: Ctx, productId: string, rawInput: unknown,
) {
  const input = parseOrThrow(
    storefrontProductAddonGroupsSchema, rawInput);
  const groupIds = [...new Set(input.groupIds)];
  return adminTx(db, ctx, async (tx, role) => {
    const product = (await tx.query(
      `select id, name from public.products
        where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, productId])).rows[0] as any;
    if (!product) throw new ApiError(404, "nao_encontrado");
    if (groupIds.length) {
      const found = (await tx.query(
        `select id from public.storefront_addon_groups
          where company_id=$1 and id = any($2::uuid[])
            and deleted_at is null`,
        [ctx.companyId, groupIds])).rows;
      if (found.length !== groupIds.length)
        throw new ApiError(400, "vinculo_invalido",
          "Grupo de adicionais inexistente ou de outra empresa.");
    }
    await tx.query(
      `delete from public.storefront_product_addon_groups
        where company_id=$1 and product_id=$2`,
      [ctx.companyId, productId]);
    for (const [i, groupId] of groupIds.entries()) {
      await tx.query(
        `insert into public.storefront_product_addon_groups(
           company_id, product_id, group_id, sort_order, is_active)
         values ($1,$2,$3,$4,true)`,
        [ctx.companyId, productId, groupId, i]);
    }
    await audit(tx, ctx, "update",
      "storefront_product_addon_groups", productId,
      { productName: product.name, groupIds });
    return loadAdminTx(tx, ctx, role);
  });
}
