/**
 * Avaliações da loja (Fase 9, etapa 4; plano §2.5, §3.5).
 *
 * - Cliente: avalia pelo token de acompanhamento, só pedido
 *   ENTREGUE, uma avaliação por pedido, produto opcional entre os
 *   itens do próprio pedido. Nome de exibição derivado no
 *   servidor (primeiro nome + inicial); contato/endereço nunca
 *   entram. Moderação obrigatória (padrão) entra pendente e só
 *   aparece aprovada; média/contagem públicas só de aprovadas.
 * - Equipe: member+ modera (aprovar/recusar/ocultar com motivo) e
 *   responde avaliação aprovada; viewer só contagens, sem texto,
 *   nome ou motivo. Owner/admin ligam/desligam avaliações e
 *   moderação pela configuração da loja (etapa 1).
 * - Logo: upload owner/admin validado por conteúdo (JPG/PNG/
 *   WebP, 5 MB), caminho por empresa; exibição pública só com a
 *   loja ligada, bytes pela rota da loja (nunca o caminho).
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  canReviewOrder, displayFirstName, honeypotTriggered,
  initialReviewStatus, reviewStatusLabel,
  validateStorefrontSlug,
} from "@/lib/domain/storefront";
import {
  ApiError, parseOrThrow, storefrontReviewModerationSchema,
  storefrontReviewReplySchema, storefrontReviewSchema,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  assertStorefrontRateLimit, resolveStorefrontScope,
} from "@/lib/repositories/storefront-abuse";
import { upsertNotificationTx }
  from "@/lib/repositories/notifications-core";
import { insertEventTx, orderLabelOf }
  from "@/lib/repositories/sales";
import {
  readStorageFile, saveStorefrontLogoFile, validateImage,
} from "@/lib/storage/local";
import { removeAttachmentFile }
  from "@/lib/storage/attachments";
import {
  lockBaseRowTx, rereadRowTx,
} from "@/lib/repositories/permissions";

export interface StorefrontReviewsOpts {
  now?: Date;
  ip?: string | null;
}
const nowOf = (opts?: StorefrontReviewsOpts) =>
  opts?.now ?? new Date();
const sha256 = (v: string) =>
  createHash("sha256").update(v).digest("hex");
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString() : String(v);

function publicShape(row: any, replayed = false) {
  return {
    rating: Number(row.rating),
    text: row.review_text ?? null,
    displayName: row.display_name,
    productId: row.product_id ?? null,
    productTitle: row.product_title_snapshot ?? null,
    status: row.status,
    statusLabel: reviewStatusLabel(row.status),
    storeReply: row.status === "aprovada"
      ? row.store_reply ?? null : null,
    createdAt: iso(row.created_at),
    replayed,
  };
}

/**
 * Submissão pelo token. Token errado/de outra loja/revogado:
 * mesmo 404 do acompanhamento. Pedido não entregue: 409 claro
 * para o dono do token (é o pedido dele). Já avaliado: devolve a
 * avaliação existente em retry com a mesma chave/conteúdo;
 * tentativa nova de avaliar de novo é 409 sem duplicar.
 */
export async function submitStorefrontReview(
  db: Database, slug: string, token: string, rawInput: unknown,
  opts?: StorefrontReviewsOpts,
) {
  const input = parseOrThrow(storefrontReviewSchema, rawInput);
  const now = nowOf(opts);
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope, "avaliacao",
    { now, ip: opts?.ip ?? null,
      contactHash: sha256(`gestconfeita-loja-token:${token}`) });
  if (honeypotTriggered(input.website))
    throw new ApiError(400, "dados_invalidos",
      "Não conseguimos registrar a avaliação. "
      + "Recarregue a página e tente de novo.");
  const notFound = () => new ApiError(404,
    "acompanhamento_nao_encontrado",
    "Acompanhamento não encontrado.");
  if (validateStorefrontSlug(slug)
      || !/^[A-Za-z0-9_-]{16,200}$/.test(token))
    throw notFound();
  const payloadHash = sha256(JSON.stringify({
    rating: input.rating, text: input.text ?? null,
    productId: input.productId ?? null,
  }));
  if (!scope) throw notFound();
  return db.asStorefrontServer(scope, async (tx) => {
    const settings = (await tx.query(
      `select s.company_id, s.slug, s.is_enabled, s.display_name, s.description, s.primary_color, s.background_color, s.whatsapp, s.instagram, s.pickup_address, s.min_lead_time_hours, s.booking_horizon_days, s.slot_interval_minutes, s.max_orders_per_slot, s.deposit_payment_deadline_minutes, s.accepts_pickup, s.accepts_delivery, s.accepts_pay_on_pickup, s.accepts_pay_on_delivery, s.accept_made_to_order_without_capacity, s.show_low_stock, s.low_stock_threshold, s.reviews_enabled, s.review_moderation_required, s.terms_text, s.cancellation_policy_text, s.created_at, s.updated_at, s.updated_by from public.storefront_settings s
       join public.companies co on co.id = s.company_id
         and co.status = 'ativa' and co.deleted_at is null
       where s.is_enabled and (s.slug = $1 or exists (
         select 1 from public.storefront_slug_aliases a
         where a.company_id = s.company_id and a.slug = $1))`,
      [slug])).rows[0] as any;
    if (!settings) throw notFound();
    const contextCompany = (await tx.query(
      `select app.current_storefront_company() as company_id`,
    )).rows[0] as any;
    if (contextCompany?.company_id !== settings.company_id)
      throw notFound();
    const row = (await tx.query(
      `select so.id as storefront_order_id, so.sales_order_id,
         so.company_id, o.status as order_status,
         o.order_number, o.order_year, o.customer_id,
         o.customer_snapshot
       from public.storefront_orders so
       join public.sales_orders o
         on o.company_id = so.company_id
        and o.id = so.sales_order_id
       where so.company_id = $1 and so.tracking_token_hash = $2
         and so.tracking_revoked_at is null
         and so.tracking_expires_at > $3
       for update of so`,
      [settings.company_id, sha256(token), now.toISOString()],
    )).rows[0] as any;
    if (!row) throw notFound();
    const ctx: Ctx = { userId: null,
      companyId: settings.company_id, actorKind: "loja" };

    const existing = (await tx.query(
      `select * from public.storefront_reviews
       where company_id = $1 and sales_order_id = $2`,
      [row.company_id, row.sales_order_id])).rows[0] as any;
    if (existing) {
      if (existing.idempotency_key === input.idempotencyKey
          && existing.payload_hash === payloadHash)
        return publicShape(existing, true);
      throw new ApiError(409, "avaliacao_ja_registrada",
        "Este pedido já foi avaliado. Obrigado pela avaliação!");
    }
    if (!settings.reviews_enabled)
      throw new ApiError(409, "avaliacoes_desligadas",
        "Esta loja não está recebendo avaliações no momento.");
    if (!canReviewOrder({
      orderStatus: row.order_status, reviewsEnabled: true,
      alreadyReviewed: false }))
      throw new ApiError(409, "avaliacao_indisponivel",
        "A avaliação fica disponível depois que o pedido "
        + "for entregue.");

    // Produto opcional: precisa ser item deste pedido.
    let productTitle: string | null = null;
    if (input.productId) {
      const item = (await tx.query(
        `select name_snapshot from public.sales_order_items
         where company_id = $1 and sales_order_id = $2
           and product_id = $3 and deleted_at is null
           and item_kind <> 'adicional'
         order by sort_order, created_at limit 1`,
        [row.company_id, row.sales_order_id, input.productId],
      )).rows[0] as any;
      if (!item)
        throw new ApiError(400, "produto_invalido",
          "Escolha um produto deste pedido para avaliar.");
      productTitle = item.name_snapshot;
    }

    const status = initialReviewStatus(
      Boolean(settings.review_moderation_required));
    const insertedId = (await tx.query(
      `insert into public.storefront_reviews(
         company_id, sales_order_id, storefront_order_id,
         product_id, product_title_snapshot, rating, review_text,
         display_name, status, idempotency_key, payload_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       returning id`,
      [row.company_id, row.sales_order_id,
        row.storefront_order_id, input.productId ?? null,
        productTitle, input.rating, input.text ?? null,
        displayFirstName(row.customer_snapshot?.name ?? "Cliente"),
        status, input.idempotencyKey, payloadHash],
    )).rows[0] as any;
    // 2.7: relê pela base escopada da loja.
    const inserted = await rereadRowTx(
      tx, ctx, "storefront_reviews", insertedId.id);
    await insertEventTx(tx, ctx, row.sales_order_id,
      "loja_avaliacao_recebida", row.order_status,
      row.order_status, {
        summary: { rating: input.rating, status,
          productId: input.productId ?? null } });
    await audit(tx, ctx, "storefront_review_received",
      "storefront_reviews", inserted.id, {
        orderLabel: orderLabelOf(row), rating: input.rating,
        status });
    if (status === "pendente")
      await upsertNotificationTx(tx, ctx, {
        type: "loja_avaliacao_pendente",
        dedupKey: `loja_avaliacao:${inserted.id}`,
        title: `Avaliação aguardando moderação · `
          + orderLabelOf(row),
        body: `Nota ${input.rating} de 5 recebida pelo link de `
          + "acompanhamento. Aprove, recuse ou oculte na fila de "
          + "avaliações da loja — pendente não aparece na vitrine.",
        salesOrderId: row.sales_order_id,
        customerId: row.customer_id,
      });
    return publicShape(inserted);
  });
}

// ---------------------------------------------------- equipe (interno)
function internalShape(row: any) {
  return {
    id: row.id,
    salesOrderId: row.sales_order_id,
    orderLabel: orderLabelOf(row),
    rating: Number(row.rating),
    text: row.review_text ?? null,
    displayName: row.display_name,
    productId: row.product_id ?? null,
    productTitle: row.product_title_snapshot ?? null,
    status: row.status,
    statusLabel: reviewStatusLabel(row.status),
    storeReply: row.store_reply ?? null,
    storeReplyAt: iso(row.store_reply_at),
    moderatedAt: iso(row.moderated_at),
    moderationReason: row.moderation_reason ?? null,
    createdAt: iso(row.created_at),
  };
}

const REVIEW_SELECT = `
  select r.*, o.order_number, o.order_year
  from public.storefront_reviews_operational r
  join public.sales_orders_operational o
    on o.company_id = r.company_id and o.id = r.sales_order_id`;

/**
 * Fila de moderação: member+ vê texto/nome/motivo; viewer só
 * contagens por estado e média aprovada, sem dado sensível.
 */
export async function listStorefrontReviews(
  db: Database, ctx: Ctx,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    // Contagens pela função que confere associação: viewer não
    // lê a tabela, mas vê o resumo sem texto/nome/motivo.
    const counts = (await tx.query(
      `select * from app.storefront_review_summary($1)`,
      [ctx.companyId])).rows as any[];
    const summary: Record<string, number> = {
      pendente: 0, aprovada: 0, recusada: 0, oculta: 0 };
    let approvedAverage: number | null = null;
    for (const c of counts) {
      summary[c.status] = Number(c.n);
      if (c.status === "aprovada" && c.approved_avg !== null)
        approvedAverage =
          Math.round(Number(c.approved_avg) * 100) / 100;
    }
    const settings = (await tx.query(
      `select reviews_enabled, review_moderation_required
       from public.storefront_settings_operational where company_id = $1`,
      [ctx.companyId])).rows[0] as any;
    const config = {
      reviewsEnabled: settings?.reviews_enabled ?? true,
      reviewModerationRequired:
        settings?.review_moderation_required ?? true,
    };
    if (role === "viewer")
      return { role, summary, approvedAverage, config,
        items: [] };
    const rows = (await tx.query(
      `${REVIEW_SELECT} where r.company_id = $1
       order by case when r.status = 'pendente' then 0 else 1 end,
         r.created_at desc limit 200`,
      [ctx.companyId])).rows as any[];
    return { role, summary, approvedAverage, config,
      items: rows.map(internalShape) };
  });
}

async function loadReviewTx(
  tx: Tx, ctx: Ctx, reviewId: string,
) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(reviewId))
    throw new ApiError(404, "avaliacao_nao_encontrada",
      "Avaliação não encontrada nesta empresa.");
  // 2.7: trava por id na base e relê pela view operacional.
  await lockBaseRowTx(tx, ctx, "storefront_reviews", reviewId);
  const row = (await tx.query(
    `${REVIEW_SELECT} where r.company_id = $1 and r.id = $2`,
    [ctx.companyId, reviewId],
  )).rows[0] as any;
  if (!row)
    throw new ApiError(404, "avaliacao_nao_encontrada",
      "Avaliação não encontrada nesta empresa.");
  return row;
}

/** Aprovar/recusar/ocultar (member+), com motivo quando exige. */
export async function moderateStorefrontReview(
  db: Database, ctx: Ctx, reviewId: string, rawInput: unknown,
  opts?: StorefrontReviewsOpts,
) {
  const input = parseOrThrow(
    storefrontReviewModerationSchema, rawInput);
  const now = nowOf(opts);
  const target = input.action === "aprovar" ? "aprovada"
    : input.action === "recusar" ? "recusada" : "oculta";
  if (target !== "aprovada" && !input.reason)
    throw new ApiError(400, "motivo_obrigatorio",
      "Recusar ou ocultar avaliação exige o motivo interno.");
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireWrite(role);
    const row = await loadReviewTx(tx, ctx, reviewId);
    if (row.status === target)
      return { ...internalShape(row), replayed: true };
    await tx.query(
      `update public.storefront_reviews
       set status = $3, moderated_by = $4, moderated_at = $5,
           moderation_reason = $6,
           store_reply = case when $3 = 'aprovada'
             then store_reply else null end,
           store_reply_at = case when $3 = 'aprovada'
             then store_reply_at else null end,
           store_reply_by = case when $3 = 'aprovada'
             then store_reply_by else null end
       where company_id = $1 and id = $2 returning id`,
      [ctx.companyId, reviewId, target, ctx.userId,
        now.toISOString(), input.reason ?? null]);
    const updated = await rereadRowTx(
      tx, ctx, "storefront_reviews", reviewId);
    await insertEventTx(tx, ctx, row.sales_order_id,
      "loja_avaliacao_moderada", null, null, {
        summary: { from: row.status, to: target,
          reason: input.reason ?? null } });
    await audit(tx, ctx, "storefront_review_moderated",
      "storefront_reviews", reviewId, {
        orderLabel: orderLabelOf(row), from: row.status,
        to: target, reason: input.reason ?? null });
    return { ...internalShape({ ...updated,
      order_number: row.order_number,
      order_year: row.order_year }), replayed: false };
  });
}

/** Resposta da loja (member+), só em avaliação aprovada. */
export async function replyStorefrontReview(
  db: Database, ctx: Ctx, reviewId: string, rawInput: unknown,
  opts?: StorefrontReviewsOpts,
) {
  const input = parseOrThrow(storefrontReviewReplySchema, rawInput);
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireWrite(role);
    const row = await loadReviewTx(tx, ctx, reviewId);
    if (row.status !== "aprovada")
      throw new ApiError(409, "resposta_invalida",
        "Só avaliação aprovada (visível na loja) recebe "
        + "resposta da loja.");
    await tx.query(
      `update public.storefront_reviews
       set store_reply = $3, store_reply_at = $4,
           store_reply_by = $5
       where company_id = $1 and id = $2 returning id`,
      [ctx.companyId, reviewId, input.reply.trim(),
        now.toISOString(), ctx.userId]);
    const updated = await rereadRowTx(
      tx, ctx, "storefront_reviews", reviewId);
    await audit(tx, ctx, "storefront_review_replied",
      "storefront_reviews", reviewId, {
        orderLabel: orderLabelOf(row) });
    return internalShape({ ...updated,
      order_number: row.order_number,
      order_year: row.order_year });
  });
}

// ------------------------------------------------------------- logo
/**
 * Upload do logo (owner/admin): imagem validada por conteúdo,
 * caminho por empresa. Trocar o logo não apaga o arquivo antigo
 * na hora (órfão inacessível sem a linha apontar para ele).
 */
export async function uploadStorefrontLogo(
  db: Database, ctx: Ctx,
  file: { bytes: Uint8Array; declaredType: string },
) {
  return uploadStorefrontLogoCore(db, ctx, file, null);
}

/** Confirmação da quarentena (3.4): logo já validado/promovido. */
export async function uploadStorefrontLogoPromoted(
  db: Database, ctx: Ctx,
  promoted: { storagePath: string; mimeType: string;
    sizeBytes: number },
) {
  return uploadStorefrontLogoCore(db, ctx, null, promoted);
}

async function uploadStorefrontLogoCore(
  db: Database, ctx: Ctx,
  file: { bytes: Uint8Array; declaredType: string } | null,
  promoted: { storagePath: string; mimeType: string;
    sizeBytes: number } | null,
) {
  const mime = promoted ? promoted.mimeType
    : validateImage(file!.bytes, file!.declaredType);
  const sizeBytes = promoted ? promoted.sizeBytes
    : file!.bytes.length;
  let savedPath: string | null = null;
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const settings = (await tx.query(
        `select slug from public.storefront_settings_operational
         where company_id = $1`, [ctx.companyId],
      )).rows[0] as any;
      if (!settings)
        throw new ApiError(409, "loja_nao_configurada",
          "Salve as configurações da loja antes de enviar "
          + "o logo.");
      savedPath = promoted ? promoted.storagePath
        : saveStorefrontLogoFile(
            ctx.companyId, file!.bytes, mime);
      await tx.query(
        `update public.storefront_settings
         set logo_storage_path = $2, updated_by = $3
         where company_id = $1`,
        [ctx.companyId, savedPath, ctx.userId]);
      await audit(tx, ctx, "storefront_logo_uploaded",
        "storefront_settings", ctx.companyId,
        { slug: settings.slug, mimeType: mime,
          sizeBytes });
      return { slug: settings.slug as string,
        logoUrl: `/api/loja/${settings.slug}/logo`,
        mimeType: mime };
    });
  } catch (e) {
    if (savedPath && !promoted) removeAttachmentFile(savedPath);
    throw e;
  }
}

/** Remove o logo (owner/admin); a vitrine volta ao nome em texto. */
export async function removeStorefrontLogo(
  db: Database, ctx: Ctx,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireAdmin(role);
    await tx.query(
      `update public.storefront_settings
       set logo_storage_path = null, updated_by = $2
       where company_id = $1`, [ctx.companyId, ctx.userId]);
    await audit(tx, ctx, "storefront_logo_removed",
      "storefront_settings", ctx.companyId, {});
    return { removed: true };
  });
}

/**
 * 3.5: descritor do logo público (loja ligada); caminho só
 * para o servidor montar a URL pública/rota local.
 */
export async function getPublicStorefrontLogoDescriptor(
  db: Database, slug: string,
) {
  if (validateStorefrontSlug(slug))
    throw new ApiError(404, "logo_nao_encontrado",
      "Logo não encontrado.");
  // Alias resolve para o slug canônico, como na vitrine (view
  // pública como anon); a função de logo é do login mínimo
  // (app_server, 042/F9).
  const canonical = await db.asAnon(async (tx) => {
    const alias = (await tx.query(
      `select canonical_slug from public.public_storefront_aliases
       where alias_slug = $1`, [slug])).rows[0] as any;
    return alias?.canonical_slug ?? slug;
  });
  const row = await db.asServer(async (tx) =>
    (await tx.query(
      `select * from app.public_storefront_logo($1)`,
      [canonical])).rows[0] as any);
  if (!row)
    throw new ApiError(404, "logo_nao_encontrado",
      "Logo não encontrado.");
  const mime = row.storage_path.endsWith(".png")
    ? "image/png" : row.storage_path.endsWith(".webp")
      ? "image/webp" : "image/jpeg";
  return { storagePath: row.storage_path as string,
    mimeType: mime };
}

/** Bytes do logo público (loja ligada); caminho nunca sai daqui. */
export async function getPublicStorefrontLogo(
  db: Database, slug: string,
) {
  const d = await getPublicStorefrontLogoDescriptor(db, slug);
  return { bytes: readStorageFile(d.storagePath),
    mimeType: d.mimeType };
}
