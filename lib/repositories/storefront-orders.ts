/**
 * Pix manual, expiração, cancelamento e compartilhamento da
 * loja (Fase 9, etapa 3; plano §2.4, §2.6, §3.4, §3.5).
 *
 * - Cliente (token de acompanhamento): declara "já paguei",
 *   anexa comprovante privado e cancela antes da confirmação.
 *   Declaração/comprovante NÃO confirmam, não reservam definitivo
 *   e não viram receita — quem confirma é a equipe.
 * - Equipe (member+): verifica registrando o sinal pelo fluxo
 *   existente de pagamentos (idempotente, referência externa),
 *   que confirma uma única vez adotando a espera de estoque,
 *   gerando demanda e integrando o financeiro como adiantamento;
 *   aqui só reconciliam estado/cupom/notificações. Recusar
 *   comprovante devolve o prazo restante (piso 30 min) ou cancela,
 *   conforme a regra explícita; prorrogar é registrado.
 * - Expiração: rotina transacional idempotente acionável pela
 *   equipe e sincronizada na leitura da fila/acompanhamento
 *   (padrão existente de sincronização, sem fingir cron externo).
 *   Comprovante dentro do prazo pausa; declaração sem
 *   comprovante não pausa. Vencido cancela com motivo próprio e
 *   libera espera de estoque/janela/cupom, avisando a equipe.
 * - Cancelamento depois de confirmado é interno owner/admin e
 *   segue reembolso/retenção/crédito + disposição de produção
 *   existentes. Cupom consumido só volta se restore_use_on_cancel
 *   e houver reembolso; padrão é não devolver.
 * - Pix completo só owner/admin no interno (member máscara,
 *   viewer nem fila com valores) e só ao cliente dono do token
 *   com sinal pendente — nunca no catálogo.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { formatBrl } from "@/lib/domain/sales-messages";
import { summarizePayments } from "@/lib/domain/sales-payments";
import { fromCents, toCents } from "@/lib/domain/sales-totals";
import {
  buildShareMessage, canCustomerCancel, canDeclareOrUploadProof,
  depositExpired, maskPixKey, MAX_PAYMENT_DECLARATIONS,
  MAX_PROOF_UPLOADS, paymentGatewayStatus, paymentStateLabel,
  PAYMENT_METHOD_LABEL, proofRejectionDeadline,
  validateStorefrontSlug,
  type StorefrontPaymentMethod,
} from "@/lib/domain/storefront";
import {
  ApiError, parseOrThrow, storefrontCustomerCancelSchema,
  storefrontDeclarePaymentSchema, storefrontExtendDeadlineSchema,
  storefrontInternalCancelSchema, storefrontRejectProofSchema,
  storefrontShareQuerySchema, storefrontVerifyPaymentSchema,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  lockBaseRowTx, markInternal, readSource,
} from "@/lib/repositories/permissions";
import {
  resolveOrderNotificationsTx, upsertNotificationTx,
} from "@/lib/repositories/notifications-core";
import { integrateOrderCancelledTx }
  from "@/lib/repositories/finance-integrations";
import { syncProductionDemandsTx }
  from "@/lib/repositories/production";
import {
  insertEventTx, orderLabelOf, paymentTotalsTx,
  transitionSalesOrder,
} from "@/lib/repositories/sales";
import { registerSalesPayment, type ProofFile }
  from "@/lib/repositories/sales-payments";
import { releaseOrderStockTx }
  from "@/lib/repositories/sales-stock";
import { getStorefrontTracking }
  from "@/lib/repositories/storefront-checkout";
import {
  getPublicCatalog, getPublicProduct,
} from "@/lib/repositories/storefront-public";
import {
  removeAttachmentFile, sanitizeOriginalName, saveAttachmentFile,
  sha256Hex, validateAttachment,
} from "@/lib/storage/attachments";
import {
  assertStorefrontRateLimit, cleanupStorefrontAbuse,
  resolveStorefrontScope,
} from "@/lib/repositories/storefront-abuse";

export interface StorefrontOrdersOpts {
  now?: Date;
  ip?: string | null;
}
const nowOf = (opts?: StorefrontOrdersOpts) =>
  opts?.now ?? new Date();
const sha256 = (v: string) =>
  createHash("sha256").update(v).digest("hex");
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString() : String(v);
const centsOf = (v: unknown) => toCents(String(v ?? 0));

// GestConfeita 2.7: interno lê as views operacionais
// mascaradas; loja lê a base escopada do checkout (045/046).
const orderSelect = (ctx: Ctx) => `
  select so.*, o.status as order_status, o.customer_id,
    o.total_amount, o.deposit_required_amount, o.order_number,
    o.order_year, o.fulfillment, o.scheduled_start_at,
    o.scheduled_end_at, o.version as order_version,
    o.customer_snapshot, o.payment_status, o.stock_status
  from ${readSource(ctx, "storefront_orders")} so
  join ${readSource(ctx, "sales_orders")} o
    on o.company_id = so.company_id and o.id = so.sales_order_id`;

function factsOf(row: any, now: Date) {
  return {
    paymentMethod: row.payment_method,
    paymentState: row.payment_state,
    orderStatus: row.order_status,
    depositCents: centsOf(row.deposit_amount),
    deadlineAt: row.deposit_deadline_at
      ? new Date(row.deposit_deadline_at) : null,
    proofSubmittedAt: row.proof_submitted_at
      ? new Date(row.proof_submitted_at) : null,
    now,
  };
}

function publicShape(row: any, replayed = false) {
  return {
    orderLabel: orderLabelOf(row),
    status: row.order_status,
    paymentMethod: row.payment_method,
    paymentState: row.payment_state,
    paymentStateLabel: paymentStateLabel(row.payment_state),
    deposit: fromCents(centsOf(row.deposit_amount)),
    depositDeadlineAt: iso(row.deposit_deadline_at),
    declaredPaidAt: iso(row.declared_paid_at),
    proofSubmittedAt: iso(row.proof_submitted_at),
    replayed,
  };
}

async function findEventTx(
  tx: Tx, ctx: Ctx, companyId: string, storefrontOrderId: string,
  idempotencyKey: string,
) {
  return (await tx.query(
    `select * from ${readSource(ctx, "storefront_payment_events")}
     where company_id=$1 and storefront_order_id=$2
       and idempotency_key=$3`,
    [companyId, storefrontOrderId, idempotencyKey])).rows[0] as any;
}

async function insertPaymentEventTx(
  tx: Tx, ctx: Ctx, row: any, e: {
    eventType: string; actorKind: string;
    actorUserId?: string | null; fromState?: string | null;
    toState?: string | null; reason?: string | null;
    deadlineBeforeAt?: string | null;
    deadlineAfterAt?: string | null;
    attachmentId?: string | null; paymentId?: string | null;
    idempotencyKey: string; payloadHash?: string | null;
    metadata?: Record<string, unknown>;
  },
) {
  const existing = await findEventTx(
    tx, ctx, row.company_id, row.id, e.idempotencyKey);
  if (existing) return { event: existing, inserted: false };
  // 2.7: returning * quebraria sem SELECT sensível na base;
  // devolve o id e relê pela fonte do ator.
  const insertedId = (await tx.query(
    `insert into public.storefront_payment_events(
       company_id, storefront_order_id, sales_order_id, event_type,
       actor_kind, actor_user_id, from_state, to_state, reason,
       deadline_before_at, deadline_after_at, attachment_id,
       payment_id, idempotency_key, payload_hash, metadata)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
             $16::jsonb)
     returning id`,
    [row.company_id, row.id, row.sales_order_id, e.eventType,
      e.actorKind, e.actorUserId ?? null, e.fromState ?? null,
      e.toState ?? null, e.reason ?? null,
      e.deadlineBeforeAt ?? null, e.deadlineAfterAt ?? null,
      e.attachmentId ?? null, e.paymentId ?? null,
      e.idempotencyKey, e.payloadHash ?? null,
      JSON.stringify(e.metadata ?? {})])).rows[0] as any;
  const inserted = (await tx.query(
    `select * from ${readSource(ctx, "storefront_payment_events")}
     where company_id=$1 and id=$2`,
    [row.company_id, insertedId.id])).rows[0] as any;
  return { event: inserted, inserted: true };
}

async function releaseCouponTx(
  tx: Tx, row: any, reason: string,
  opts: { restoreConsumed?: boolean } = {},
) {
  const statuses = opts.restoreConsumed
    ? ["reservado", "consumido"] : ["reservado"];
  const updated = (await tx.query(
    `update public.storefront_coupon_redemptions
     set status='liberado', released_at=now(), release_reason=$3,
         consumed_at=null
     where company_id=$1 and sales_order_id=$2
       and status = any($4) returning id, status`,
    [row.company_id, row.sales_order_id, reason, statuses],
  )).rows as any[];
  return updated.length > 0;
}

async function consumeCouponTx(tx: Tx, row: any, now: Date) {
  await tx.query(
    `update public.storefront_coupon_redemptions
     set status='consumido', consumed_at=coalesce(consumed_at,$3)
     where company_id=$1 and sales_order_id=$2
       and status='reservado'`,
    [row.company_id, row.sales_order_id, now.toISOString()]);
}

/**
 * Núcleo transacional de cancelamento/expiração do pedido da
 * loja: libera espera de estoque (e reserva, se houver), cancela
 * demanda não iniciada, integra o financeiro, libera cupom
 * reservado e avisa a equipe — uma única vez por pedido.
 */
async function cancelStorefrontOrderTx(
  tx: Tx, ctx: Ctx, row: any, input: {
    actorKind: "cliente" | "equipe" | "sistema";
    actorUserId?: string | null;
    reason: string;
    reasonCode: string;
    paymentState: "cancelado" | "expirado";
    idempotencyKey: string;
    now: Date;
    restoreConsumedCoupon?: boolean;
  },
) {
  const now = input.now;
  if (row.order_status === "cancelado") {
    // Reconcilia estado/cupom sem duplicar evento/notificação.
    if (!["cancelado", "expirado"].includes(row.payment_state)) {
      await tx.query(
        `update public.storefront_orders
         set payment_state=$3,
             cancelled_at=coalesce(cancelled_at,$4),
             expired_at=case when $3='expirado'
               then coalesce(expired_at,$4) else expired_at end,
             cancellation_actor_kind=
               coalesce(cancellation_actor_kind,$5),
             cancellation_reason=
               coalesce(cancellation_reason,$6),
             cancelled_by=coalesce(cancelled_by,$7)
         where company_id=$1 and id=$2`,
        [row.company_id, row.id, input.paymentState,
          now.toISOString(), input.actorKind, input.reason,
          input.actorUserId ?? null]);
    }
    await releaseCouponTx(tx, row, input.reason,
      { restoreConsumed: input.restoreConsumedCoupon });
    return { alreadyCancelled: true };
  }
  const totals = await paymentTotalsTx(
    tx, ctx, row.sales_order_id);
  const summary = summarizePayments({
    documentKind: "encomenda", status: "cancelado",
    totalCents: centsOf(row.total_amount),
    depositRequiredCents: centsOf(row.deposit_required_amount),
    totals,
  });
  await tx.query(
    `update public.sales_orders
     set status='cancelado', payment_status=$3, cancelled_at=$4,
         cancelled_by=$5, cancellation_reason_code=$6,
         cancellation_notes=$7, version=version+1, updated_by=$5
     where company_id=$1 and id=$2 returning id`,
    [row.company_id, row.sales_order_id, summary.paymentStatus,
      now.toISOString(), input.actorUserId ?? null,
      input.reasonCode, input.reason]);
  // 2.7: relê a encomenda pela fonte do ator (loja: base
  // escopada; interno: view operacional mascarada).
  const updated = (await tx.query(
    `select * from ${readSource(ctx, "sales_orders")}
     where company_id=$1 and id=$2`,
    [row.company_id, row.sales_order_id])).rows[0] as any;
  await releaseOrderStockTx(tx, ctx, updated,
    { reason: input.reason });
  await syncProductionDemandsTx(tx, ctx, {
    now, source: "cancelamento", salesOrderId: row.sales_order_id,
    reason: input.reason });
  await integrateOrderCancelledTx(tx, ctx, row.sales_order_id,
    { now });
  const couponReleased = await releaseCouponTx(
    tx, row, input.reason,
    { restoreConsumed: input.restoreConsumedCoupon });
  await tx.query(
    `update public.storefront_orders
     set payment_state=$3, cancelled_at=$4,
         expired_at=case when $3='expirado' then $4
           else expired_at end,
         cancelled_by=$5, cancellation_actor_kind=$6,
         cancellation_reason=$7
     where company_id=$1 and id=$2`,
    [row.company_id, row.id, input.paymentState,
      now.toISOString(), input.actorUserId ?? null,
      input.actorKind, input.reason]);
  const eventType = input.paymentState === "expirado"
    ? "expirado"
    : input.actorKind === "cliente"
      ? "cancelado_cliente" : "cancelado_equipe";
  await insertPaymentEventTx(tx, ctx, row, {
    eventType, actorKind: input.actorKind,
    actorUserId: input.actorUserId ?? null,
    fromState: row.payment_state, toState: input.paymentState,
    reason: input.reason,
    deadlineBeforeAt: iso(row.deposit_deadline_at),
    idempotencyKey: input.idempotencyKey,
    metadata: { reasonCode: input.reasonCode, couponReleased,
      refundPendingCents: summary.refundPendingCents },
  });
  await insertEventTx(tx, ctx, row.sales_order_id,
    input.paymentState === "expirado"
      ? "loja_sinal_expirado" : "loja_pedido_cancelado",
    row.order_status, "cancelado", {
      reason: input.reason,
      summary: { actorKind: input.actorKind,
        paymentState: input.paymentState, couponReleased,
        refundPendingAmount:
          fromCents(summary.refundPendingCents) },
    });
  await audit(tx, ctx,
    input.paymentState === "expirado"
      ? "storefront_order_expired" : "storefront_order_cancelled",
    "storefront_orders", row.id, {
      orderLabel: orderLabelOf(row), actorKind: input.actorKind,
      reason: input.reason, couponReleased });
  await resolveOrderNotificationsTx(tx, ctx, row.sales_order_id,
    ["sinal_pendente", "loja_comprovante_pendente"]);
  const label = orderLabelOf(row);
  await upsertNotificationTx(tx, ctx, {
    type: input.paymentState === "expirado"
      ? "loja_sinal_expirado" : "loja_pedido_cancelado",
    dedupKey: `${input.paymentState === "expirado"
      ? "loja_sinal_expirado" : "loja_pedido_cancelado"}:`
      + row.sales_order_id,
    title: input.paymentState === "expirado"
      ? `Sinal expirado · ${label}`
      : `Pedido da loja cancelado · ${label}`,
    body: input.reason
      + " Espera de estoque, janela e cupom foram liberados.",
    salesOrderId: row.sales_order_id,
    customerId: row.customer_id,
  });
  if (summary.refundPendingCents > 0)
    await upsertNotificationTx(tx, ctx, {
      type: "reembolso_pendente",
      dedupKey: `reembolso_pendente:${row.sales_order_id}`,
      title: `Reembolso pendente · ${label}`,
      body: `${formatBrl(summary.refundPendingCents)} pagos em `
        + "pedido da loja cancelado aguardando reembolso, "
        + "retenção ou crédito (owner/admin).",
      salesOrderId: row.sales_order_id,
      customerId: row.customer_id,
    });
  return { alreadyCancelled: false, couponReleased,
    refundPendingCents: summary.refundPendingCents };
}

/** Varredura de expiração da empresa (idempotente). */
async function expireDueTx(
  tx: Tx, ctx: Ctx, now: Date,
): Promise<{ orderLabel: string; salesOrderId: string }[]> {
  const candidates = (await tx.query(
    `${orderSelect(ctx)}
     where so.company_id=$1 and o.status='aguardando_sinal'
       and so.deposit_amount > 0
       and so.deposit_deadline_at is not null
       and so.deposit_deadline_at < $2
       and (so.payment_state in
              ('aguardando_pagamento','em_verificacao')
            or (so.payment_state='comprovante_enviado'
              and (so.proof_submitted_at is null
                or so.proof_submitted_at
                   > so.deposit_deadline_at)))
     order by so.deposit_deadline_at`,
    [ctx.companyId, now.toISOString()])).rows as any[];
  const expired = [];
  for (const candidate of candidates) {
    // 2.7: trava a linha base por id e relê pela fonte do
    // ator, conferindo de novo o vencimento já travado.
    if (!await lockBaseRowTx(
      tx, ctx, "storefront_orders", candidate.id)) continue;
    const row = (await tx.query(
      `${orderSelect(ctx)} where so.company_id=$1 and so.id=$2`,
      [ctx.companyId, candidate.id])).rows[0] as any;
    if (!row || row.order_status !== "aguardando_sinal"
        || !depositExpired(factsOf(row, now))) continue;
    await cancelStorefrontOrderTx(tx, ctx, row, {
      actorKind: "sistema",
      reason: "Prazo de pagamento do sinal vencido sem "
        + "pagamento registrado; pedido cancelado e espera de "
        + "estoque, janela e cupom liberados.",
      reasonCode: "sinal_expirado",
      paymentState: "expirado",
      idempotencyKey: `loja-expiracao:${row.id}`,
      now,
    });
    expired.push({ orderLabel: orderLabelOf(row),
      salesOrderId: row.sales_order_id });
  }
  return expired;
}

// ------------------------------------------------- cliente (token)
async function resolveTrackingTx(
  tx: Tx, slug: string, token: string, now: Date,
) {
  const notFound = () => new ApiError(404,
    "acompanhamento_nao_encontrado",
    "Acompanhamento não encontrado.");
  if (validateStorefrontSlug(slug)
      || !/^[A-Za-z0-9_-]{16,200}$/.test(token))
    throw notFound();
  const settings = (await tx.query(
    `select s.company_id, s.slug, s.is_enabled, s.display_name, s.description, s.primary_color, s.background_color, s.whatsapp, s.instagram, s.pickup_address, s.min_lead_time_hours, s.booking_horizon_days, s.slot_interval_minutes, s.max_orders_per_slot, s.deposit_payment_deadline_minutes, s.accepts_pickup, s.accepts_delivery, s.accepts_pay_on_pickup, s.accepts_pay_on_delivery, s.accept_made_to_order_without_capacity, s.show_low_stock, s.low_stock_threshold, s.reviews_enabled, s.review_moderation_required, s.terms_text, s.cancellation_policy_text, s.created_at, s.updated_at, s.updated_by from public.storefront_settings s
     join public.companies co on co.id=s.company_id
       and co.status='ativa' and co.deleted_at is null
     where s.is_enabled and (s.slug=$1 or exists (
       select 1 from public.storefront_slug_aliases a
       where a.company_id=s.company_id and a.slug=$1))`,
    [slug])).rows[0] as any;
  if (!settings) throw notFound();
  // Empresa do slug revalidado = empresa do contexto da loja.
  const contextCompany = (await tx.query(
    `select app.current_storefront_company() as company_id`,
  )).rows[0] as any;
  if (contextCompany?.company_id !== settings.company_id)
    throw notFound();
  const ctx: Ctx = { userId: null, companyId: settings.company_id,
    actorKind: "loja" };
  const row = (await tx.query(
    `${orderSelect(ctx)}
     where so.company_id=$1 and so.tracking_token_hash=$2
       and so.tracking_revoked_at is null
       and so.tracking_expires_at > $3
     for update of so`,
    [settings.company_id, sha256(token), now.toISOString()],
  )).rows[0] as any;
  if (!row) throw notFound();
  return { settings, row, ctx };
}

const expiredError = () => new ApiError(409, "sinal_expirado",
  "O prazo do sinal venceu e o pedido foi cancelado. "
  + "Refaça o pedido na loja para gerar um novo prazo.");

/** "Já paguei": declaração do cliente, nunca confirmação. */
export async function declareStorefrontPayment(
  db: Database, slug: string, token: string, rawInput: unknown,
  opts?: StorefrontOrdersOpts,
) {
  const input = parseOrThrow(
    storefrontDeclarePaymentSchema, rawInput);
  const now = nowOf(opts);
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope,
    "acompanhamento", { now, ip: opts?.ip ?? null,
      contactHash: sha256(`gestconfeita-loja-token:${token}`) });
  if (!scope)
    throw new ApiError(404, "acompanhamento_nao_encontrado",
      "Acompanhamento não encontrado.");
  type Outcome = { kind: "ok"; result: any }
    | { kind: "expired" };
  const outcome: Outcome = await db.asStorefrontServer(
    scope, async (tx): Promise<Outcome> => {
      const { row, ctx } = await resolveTrackingTx(
        tx, slug, token, now);
      const prior = await findEventTx(
        tx, ctx, row.company_id, row.id, input.idempotencyKey);
      if (prior) {
        if (prior.event_type !== "declarado")
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave já usada em outra ação deste pedido.");
        return { kind: "ok", result: publicShape(row, true) };
      }
      if (depositExpired(factsOf(row, now))) {
        await expireDueTx(tx, ctx, now);
        return { kind: "expired" };
      }
      if (!canDeclareOrUploadProof(factsOf(row, now)))
        throw new ApiError(409, "declaracao_invalida",
          "Este pedido não está aguardando pagamento do sinal.");
      if (Number(row.declaration_count) >= MAX_PAYMENT_DECLARATIONS)
        throw new ApiError(429, "limite_declaracoes",
          "Limite de declarações deste pedido atingido. "
          + "Fale com a loja.");
      const nextState = row.payment_state === "comprovante_enviado"
        ? "comprovante_enviado" : "em_verificacao";
      await tx.query(
        `update public.storefront_orders
         set declared_paid_at=$3, payment_state=$4,
             declaration_count=declaration_count+1
         where company_id=$1 and id=$2 returning id`,
        [row.company_id, row.id, now.toISOString(), nextState]);
      const updated = (await tx.query(
        `select * from ${readSource(ctx, "storefront_orders")}
         where company_id=$1 and id=$2`,
        [row.company_id, row.id])).rows[0] as any;
      await insertPaymentEventTx(tx, ctx, row, {
        eventType: "declarado", actorKind: "cliente",
        fromState: row.payment_state, toState: nextState,
        deadlineBeforeAt: iso(row.deposit_deadline_at),
        idempotencyKey: input.idempotencyKey,
      });
      await insertEventTx(tx, ctx, row.sales_order_id,
        "loja_pagamento_declarado", row.order_status,
        row.order_status, {
          summary: { declaredPaidAt: now.toISOString() } });
      await audit(tx, ctx, "storefront_payment_declared",
        "storefront_orders", row.id,
        { orderLabel: orderLabelOf(row) });
      await upsertNotificationTx(tx, ctx, {
        type: "loja_comprovante_pendente",
        dedupKey: `loja_declarado:${row.sales_order_id}:`
          + `${Number(row.declaration_count) + 1}`,
        title: `Pagamento declarado · ${orderLabelOf(row)}`,
        body: "Cliente declarou que pagou o sinal via Pix. "
          + "Confira e registre o sinal para confirmar — a "
          + "declaração sozinha não confirma.",
        salesOrderId: row.sales_order_id,
        customerId: row.customer_id,
        dueAt: iso(row.deposit_deadline_at),
      });
      return { kind: "ok", result: publicShape(
        { ...row, ...updated, order_status: row.order_status }) };
    });
  if (outcome.kind === "expired") throw expiredError();
  return outcome.result;
}

/**
 * Comprovante do cliente: anexo privado validado por conteúdo,
 * ator de sistema `loja`, sem confirmar nada. Dentro do prazo,
 * pausa a expiração até a equipe decidir.
 */
/** Arquivo já validado/promovido da quarentena (3.4). */
export interface PromotedProofFile {
  storagePath: string; mimeType: string; sizeBytes: number;
  sha256: string; originalName: string;
}

export async function uploadStorefrontProof(
  db: Database, slug: string, token: string,
  file: ProofFile, idempotencyKey: string,
  opts?: StorefrontOrdersOpts,
) {
  return uploadStorefrontProofCore(
    db, slug, token, file, null, idempotencyKey, opts);
}

/** Confirmação da quarentena: bytes já validados no servidor. */
export async function uploadStorefrontProofPromoted(
  db: Database, slug: string, token: string,
  promoted: PromotedProofFile, idempotencyKey: string,
  opts?: StorefrontOrdersOpts,
) {
  return uploadStorefrontProofCore(
    db, slug, token, null, promoted, idempotencyKey, opts);
}

async function uploadStorefrontProofCore(
  db: Database, slug: string, token: string,
  file: ProofFile | null, promoted: PromotedProofFile | null,
  idempotencyKey: string,
  opts?: StorefrontOrdersOpts,
) {
  if (!/^[^\s]{8,200}$/.test(idempotencyKey ?? ""))
    throw new ApiError(400, "dados_invalidos",
      "Chave de idempotência inválida.");
  const mime = promoted
    ? promoted.mimeType
    : validateAttachment(file!.bytes, file!.declaredType);
  const proofSha = promoted
    ? promoted.sha256 : sha256Hex(file!.bytes);
  const proofSize = promoted
    ? promoted.sizeBytes : file!.bytes.length;
  const proofName = promoted
    ? promoted.originalName : file!.originalName;
  const now = nowOf(opts);
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope,
    "comprovante", { now, ip: opts?.ip ?? null,
      contactHash: sha256(`gestconfeita-loja-token:${token}`) });
  if (!scope)
    throw new ApiError(404, "acompanhamento_nao_encontrado",
      "Acompanhamento não encontrado.");
  let savedPath: string | null = null;
  try {
    type Outcome = { kind: "ok"; result: any }
      | { kind: "expired" };
    const outcome: Outcome = await db.asStorefrontServer(
      scope, async (tx): Promise<Outcome> => {
        const { row, ctx } = await resolveTrackingTx(
          tx, slug, token, now);
        const prior = await findEventTx(
          tx, ctx, row.company_id, row.id, idempotencyKey);
        if (prior) {
          if (prior.event_type !== "comprovante_enviado"
              || prior.payload_hash !== proofSha)
            throw new ApiError(409,
              "chave_idempotencia_reutilizada",
              "Chave já usada com outro conteúdo neste pedido.");
          return { kind: "ok", result: publicShape(row, true) };
        }
        if (depositExpired(factsOf(row, now))) {
          await expireDueTx(tx, ctx, now);
          return { kind: "expired" };
        }
        if (!canDeclareOrUploadProof(factsOf(row, now)))
          throw new ApiError(409, "comprovante_invalido",
            "Este pedido não está aguardando comprovante.");
        if (Number(row.proof_upload_count) >= MAX_PROOF_UPLOADS)
          throw new ApiError(429, "limite_comprovantes",
            "Limite de comprovantes deste pedido atingido. "
            + "Fale com a loja.");
        savedPath = promoted
          ? promoted.storagePath
          : saveAttachmentFile(row.company_id, "encomenda",
              row.sales_order_id, file!.bytes, mime,
              "comprovante");
        // Sem RETURNING: a loja só lê o comprovante depois de
        // vinculado ao pedido (policy restritiva da 038).
        const attachment = { id: randomUUID() };
        await tx.query(
          `insert into public.sales_attachments(
             id, company_id, sales_order_id, purpose, storage_path,
             original_name, mime_type, size_bytes, sha256,
             uploaded_by, origin)
           values ($1,$2,$3,'comprovante',$4,$5,$6,$7,$8,null,'loja')`,
          [attachment.id, row.company_id, row.sales_order_id,
            savedPath,
            sanitizeOriginalName(proofName, mime), mime,
            proofSize, proofSha]);
        await tx.query(
          `update public.storefront_orders
           set proof_attachment_id=$3, proof_submitted_at=$4,
               declared_paid_at=coalesce(declared_paid_at,$4),
               payment_state='comprovante_enviado',
               proof_upload_count=proof_upload_count+1
           where company_id=$1 and id=$2 returning id`,
          [row.company_id, row.id, attachment.id,
            now.toISOString()]);
        const updated = (await tx.query(
          `select * from ${readSource(ctx, "storefront_orders")}
           where company_id=$1 and id=$2`,
          [row.company_id, row.id])).rows[0] as any;
        await insertPaymentEventTx(tx, ctx, row, {
          eventType: "comprovante_enviado", actorKind: "cliente",
          fromState: row.payment_state,
          toState: "comprovante_enviado",
          deadlineBeforeAt: iso(row.deposit_deadline_at),
          attachmentId: attachment.id,
          idempotencyKey, payloadHash: proofSha,
        });
        await insertEventTx(tx, ctx, row.sales_order_id,
          "loja_comprovante_enviado", row.order_status,
          row.order_status, {
            summary: { attachmentId: attachment.id } });
        await audit(tx, ctx, "storefront_proof_uploaded",
          "storefront_orders", row.id,
          { orderLabel: orderLabelOf(row),
            attachmentId: attachment.id });
        await upsertNotificationTx(tx, ctx, {
          type: "loja_comprovante_pendente",
          dedupKey: `loja_comprovante:${attachment.id}`,
          title: `Comprovante Pix · ${orderLabelOf(row)}`,
          body: "Cliente enviou comprovante do sinal. Confira "
            + "e registre o sinal para confirmar — o comprovante "
            + "sozinho não confirma nem vira receita.",
          salesOrderId: row.sales_order_id,
          customerId: row.customer_id,
        });
        return { kind: "ok", result: publicShape(
          { ...row, ...updated,
            order_status: row.order_status }) };
      });
    if (outcome.kind === "expired") throw expiredError();
    return outcome.result;
  } catch (e) {
    if (savedPath && !promoted && !(e instanceof ApiError
        && e.code === "sinal_expirado"))
      removeAttachmentFile(savedPath);
    throw e;
  }
}

/** Cancelamento pelo cliente, só antes da confirmação. */
export async function cancelStorefrontOrderByCustomer(
  db: Database, slug: string, token: string, rawInput: unknown,
  opts?: StorefrontOrdersOpts,
) {
  const input = parseOrThrow(
    storefrontCustomerCancelSchema, rawInput);
  const now = nowOf(opts);
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope,
    "acompanhamento", { now, ip: opts?.ip ?? null,
      contactHash: sha256(`gestconfeita-loja-token:${token}`) });
  if (!scope)
    throw new ApiError(404, "acompanhamento_nao_encontrado",
      "Acompanhamento não encontrado.");
  return db.asStorefrontServer(scope, async (tx) => {
    const { row, ctx } = await resolveTrackingTx(
      tx, slug, token, now);
    if (row.order_status === "cancelado")
      return { ...publicShape(row, true),
        status: "cancelado" };
    if (depositExpired(factsOf(row, now))) {
      await expireDueTx(tx, ctx, now);
      const fresh = (await tx.query(
        `${orderSelect(ctx)} where so.company_id=$1 and so.id=$2`,
        [row.company_id, row.id])).rows[0] as any;
      return publicShape(fresh, true);
    }
    if (!canCustomerCancel(row.order_status))
      throw new ApiError(409, "cancelamento_cliente_invalido",
        "Pedido já confirmado não cancela por este link. "
        + "Fale com a loja para cancelar.");
    const reason = input.reason?.trim()
      || "Cancelado pelo cliente pelo link de acompanhamento "
        + "antes da confirmação.";
    await cancelStorefrontOrderTx(tx, ctx, row, {
      actorKind: "cliente", reason,
      reasonCode: "cliente_loja", paymentState: "cancelado",
      idempotencyKey: input.idempotencyKey, now,
    });
    const fresh = (await tx.query(
      `${orderSelect(ctx)} where so.company_id=$1 and so.id=$2`,
      [row.company_id, row.id])).rows[0] as any;
    return publicShape(fresh);
  });
}

/**
 * Acompanhamento com expiração sincronizada: vencido sem
 * comprovante dentro do prazo já aparece cancelado/expirado,
 * com caminho para refazer (sem fingir cron externo).
 */
export async function getStorefrontTrackingWithPayment(
  db: Database, slug: string, token: string,
  opts?: StorefrontOrdersOpts,
) {
  const now = nowOf(opts);
  if (!validateStorefrontSlug(slug)
      && /^[A-Za-z0-9_-]{16,200}$/.test(token)) {
    const scope = await resolveStorefrontScope(db, slug);
    if (scope) {
      await db.asStorefrontServer(scope, async (tx) => {
        const ctx: Ctx = { userId: null,
          companyId: scope.companyId, actorKind: "loja" };
        await expireDueTx(tx, ctx, now);
      });
    }
  }
  return getStorefrontTracking(db, slug, token,
    { now, ip: opts?.ip ?? null });
}

/**
 * Compartilhamento da loja/produto: link copiável e mensagem
 * pronta com nome/preço vigente/link, montados no servidor.
 * Quem envia é a pessoa (WhatsApp/Instagram), sem envio
 * automático declarado.
 */
export async function getStorefrontShare(
  db: Database, slug: string, rawQuery: unknown = {},
  opts: { baseUrl?: string | null } = {},
) {
  const query = parseOrThrow(storefrontShareQuerySchema, rawQuery);
  const base = (opts.baseUrl ?? "").replace(/\/+$/, "");
  if (query.produto) {
    const { store, canonicalSlug, product } =
      await getPublicProduct(db, slug, query.produto);
    const prices = product.variants
      .map((v: any) => v.price).filter((p: any) => p !== null);
    const minPrice = prices.length ? Math.min(...prices) : null;
    const path = `/loja/${canonicalSlug}/produto/${product.slug}`;
    const url = `${base}${path}`;
    const message = buildShareMessage({
      storeName: store.displayName ?? "Loja",
      productTitle: product.title,
      priceLabel: minPrice === null ? null
        : `${prices.length > 1 ? "a partir de " : ""}`
          + formatBrl(toCents(String(minPrice))),
      url,
    });
    return { storeSlug: canonicalSlug, path, url,
      product: { slug: product.slug, title: product.title,
        price: minPrice },
      message: message.text, whatsappUrl: message.whatsappUrl,
      instagramText: message.instagramText,
      shareOriginHint: "compartilhamento" };
  }
  const { store, canonicalSlug } = await getPublicCatalog(
    db, slug, {});
  const path = `/loja/${canonicalSlug}`;
  const url = `${base}${path}`;
  const message = buildShareMessage({
    storeName: store.displayName ?? "Loja", url });
  return { storeSlug: canonicalSlug, path, url, product: null,
    message: message.text, whatsappUrl: message.whatsappUrl,
    instagramText: message.instagramText,
    shareOriginHint: "compartilhamento" };
}

// ---------------------------------------------------- equipe (interno)
async function loadInternalTx(
  tx: Tx, ctx: Ctx, storefrontOrderId: string, lock = false,
) {
  // 2.7: trava por id na base e relê pela view operacional.
  if (lock) await lockBaseRowTx(
    tx, ctx, "storefront_orders", storefrontOrderId);
  const row = (await tx.query(
    `${orderSelect(ctx)} where so.company_id=$1 and so.id=$2`,
    [ctx.companyId, storefrontOrderId])).rows[0] as any;
  if (!row)
    throw new ApiError(404, "pedido_loja_nao_encontrado",
      "Pedido da loja não encontrado nesta empresa.");
  return row;
}

async function requireMemberPlus(tx: Tx, ctx: Ctx) {
  const role = await roleOf(tx, ctx);
  requireWrite(role);
  return role;
}

async function loadPixTx(tx: Tx, ctx: Ctx, role: string) {
  const admin = role === "owner" || role === "admin";
  if (admin) {
    const priv = (await tx.query(
      `select * from public.storefront_private_settings
       where company_id=$1`, [ctx.companyId])).rows[0] as any
      ?? null;
    return priv?.pix_key
      ? { configured: true, keyType: priv.pix_key_type,
          receiverName: priv.pix_receiver_name,
          key: priv.pix_key, maskedKey: maskPixKey(priv.pix_key) }
      : { configured: false, keyType: null,
          receiverName: null, key: null, maskedKey: null };
  }
  // Member: só a máscara, pela função que confere o papel.
  const masked = (await tx.query(
    `select * from app.storefront_pix_masked($1)`,
    [ctx.companyId])).rows[0] as any;
  return { configured: Boolean(masked?.pix_configured),
    keyType: masked?.pix_key_type ?? null,
    receiverName: masked?.pix_receiver_name ?? null,
    key: null, maskedKey: masked?.pix_masked ?? null };
}

function internalShape(row: any, role: string, pix: any) {
  return {
    id: row.id,
    salesOrderId: row.sales_order_id,
    orderLabel: orderLabelOf(row),
    customerName: row.customer_snapshot?.name ?? null,
    status: row.order_status,
    paymentMethod: row.payment_method,
    paymentMethodLabel: PAYMENT_METHOD_LABEL[
      row.payment_method as StorefrontPaymentMethod]
      ?? row.payment_method,
    paymentState: row.payment_state,
    paymentStateLabel: paymentStateLabel(row.payment_state),
    total: fromCents(centsOf(row.total_amount)),
    deposit: fromCents(centsOf(row.deposit_amount)),
    depositDeadlineAt: iso(row.deposit_deadline_at),
    declaredPaidAt: iso(row.declared_paid_at),
    proofSubmittedAt: iso(row.proof_submitted_at),
    proofAttachmentId: row.proof_attachment_id ?? null,
    proofRejectionReason: row.proof_rejection_reason ?? null,
    verifiedAt: iso(row.verified_at),
    verificationExternalReference:
      row.verification_external_reference ?? null,
    cancelledAt: iso(row.cancelled_at),
    cancellationReason: row.cancellation_reason ?? null,
    fulfillment: row.fulfillment,
    windowStartAt: iso(row.scheduled_start_at),
    windowEndAt: iso(row.scheduled_end_at),
    // Pix: completo só owner/admin; member vê máscara.
    pix,
    createdAt: iso(row.created_at),
  };
}

/**
 * Fila interna de pedidos da loja. Member+ vê a fila de
 * verificação (Pix mascarado para member); viewer só contagens,
 * sem Pix nem valores. A leitura sincroniza a expiração
 * (padrão existente), sem fingir cron externo.
 */
export async function listStorefrontOrderQueue(
  db: Database, ctx: Ctx, opts?: StorefrontOrdersOpts,
) {
  const now = nowOf(opts);
  // Exceção interna documentada ao contexto da loja: limpeza
  // anti-abuso roda como servidor da loja, mas só depois de
  // conferir que o usuário interno é membro desta empresa
  // (companyId do contexto do servidor, nunca do navegador).
  await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
  });
  await cleanupStorefrontAbuse(db,
    { now, companyId: ctx.companyId });
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const counts = (await tx.query(
      `select payment_state, count(*)::int as n
       from public.storefront_orders_operational where company_id=$1
       group by payment_state`, [ctx.companyId])).rows as any[];
    const summary = Object.fromEntries(
      counts.map((c) => [c.payment_state, Number(c.n)]));
    if (role === "viewer")
      return { role, summary, items: [],
        gateway: paymentGatewayStatus() };
    await expireDueTx(tx, ctx, now);
    const pix = await loadPixTx(tx, ctx, role);
    const rows = (await tx.query(
      `${orderSelect(ctx)} where so.company_id=$1
       order by case when so.payment_state in
           ('comprovante_enviado','em_verificacao',
            'aguardando_pagamento') then 0 else 1 end,
         so.deposit_deadline_at nulls last, so.created_at desc
       limit 200`, [ctx.companyId])).rows as any[];
    const events = rows.length ? (await tx.query(
      `select * from public.storefront_payment_events_operational
       where company_id=$1
         and storefront_order_id = any($2::uuid[])
       order by created_at`,
      [ctx.companyId, rows.map((r) => r.id)])).rows as any[] : [];
    return {
      role, summary, gateway: paymentGatewayStatus(),
      items: rows.map((row) => ({
        ...internalShape(row, role, pix),
        history: events
          .filter((e) => e.storefront_order_id === row.id)
          .map((e) => ({
            eventType: e.event_type, actorKind: e.actor_kind,
            reason: e.reason, fromState: e.from_state,
            toState: e.to_state,
            deadlineBeforeAt: iso(e.deadline_before_at),
            deadlineAfterAt: iso(e.deadline_after_at),
            createdAt: iso(e.created_at),
          })),
      })),
    };
  });
}

/** Expiração acionável pela equipe (idempotente). */
export async function expireStorefrontOrders(
  db: Database, ctx: Ctx, opts?: StorefrontOrdersOpts,
) {
  const now = nowOf(opts);
  const result = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await requireMemberPlus(tx, ctx);
    const expired = await expireDueTx(tx, ctx, now);
    return { expired, count: expired.length };
  });
  const cleanup = await cleanupStorefrontAbuse(db,
    { now, companyId: ctx.companyId });
  return { ...result, cleanup };
}

/**
 * Verificação do Pix pela equipe: registra o sinal pelo fluxo
 * existente (confirma/adota espera/demanda/financeiro uma única
 * vez) e reconcilia estado/cupom/notificações. Retry não
 * duplica pagamento, reserva, demanda, cupom nem financeiro.
 */
export async function verifyStorefrontPayment(
  db: Database, ctx: Ctx, storefrontOrderId: string,
  rawInput: unknown, opts?: StorefrontOrdersOpts,
) {
  const input = parseOrThrow(
    storefrontVerifyPaymentSchema, rawInput);
  const now = nowOf(opts);
  const pre = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await requireMemberPlus(tx, ctx);
    const row = await loadInternalTx(tx, ctx, storefrontOrderId);
    const totals = await paymentTotalsTx(
      tx, ctx, row.sales_order_id);
    const existingPayment = (await tx.query(
      `select id from public.sales_order_payments_operational
       where company_id=$1 and sales_order_id=$2
         and idempotency_key=$3`,
      [ctx.companyId, row.sales_order_id,
        `loja-verificacao:${row.id}`])).rows[0] as any;
    // Uso interno: vínculo do comprovante/sinal para registrar
    // o pagamento; não é shape exposto. Comprovante via
    // definer (2.7): member verifica sem ler o anexo financeiro.
    row.proof_attachment_id = (await tx.query(
      `select app.storefront_proof_attachment($1,$2) as id`,
      [ctx.companyId, row.id])).rows[0]?.id ?? null;
    return markInternal({ role, row,
      netPaidCents: totals.netPaidCents,
      existingPaymentId: existingPayment?.id ?? null });
  });
  const { row } = pre;
  if (row.order_status === "cancelado")
    throw new ApiError(409, "pedido_cancelado",
      "Pedido cancelado/expirado não verifica pagamento.");
  const depositCents = centsOf(row.deposit_amount);
  if (depositCents <= 0)
    throw new ApiError(409, "sem_sinal",
      "Pedido sem sinal exigido não tem Pix para verificar.");
  let paymentId: string | null = pre.existingPaymentId
    ?? row.verification_payment_id ?? null;
  let paymentReplayed = paymentId !== null;
  if (row.payment_state !== "confirmado_manual"
      && pre.netPaidCents < depositCents && !paymentId) {
    const result = await registerSalesPayment(
      db, ctx, row.sales_order_id, {
        kind: "sinal", amount: fromCents(depositCents),
        method: "pix", paidAt: input.paidAt ?? null,
        externalReference: input.externalReference ?? null,
        notes: input.notes?.trim()
          || "Sinal Pix da loja verificado pela equipe.",
        proofAttachmentId: row.proof_attachment_id ?? null,
        isCustomerCredit: false,
        idempotencyKey: `loja-verificacao:${row.id}`,
      } as any, null, { now });
    paymentId = result.payment.id;
    paymentReplayed = result.replayed;
  }
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await requireMemberPlus(tx, ctx);
    const fresh = await loadInternalTx(
      tx, ctx, storefrontOrderId, true);
    if (fresh.order_status === "cancelado")
      throw new ApiError(409, "pedido_cancelado",
        "Pedido cancelado/expirado não verifica pagamento.");
    const totals = await paymentTotalsTx(
      tx, ctx, fresh.sales_order_id);
    if (totals.netPaidCents < depositCents)
      throw new ApiError(409, "sinal_nao_registrado",
        "Sinal ainda não registrado; verificação não concluiu.");
    const already = fresh.payment_state === "confirmado_manual";
    // 2.7: já verificado não regrava (referência externa é
    // financeira/mascarada p/ member; autorrefência negada).
    if (!already) await tx.query(
      `update public.storefront_orders
       set payment_state='confirmado_manual',
           verified_at=$3, verified_by=$4,
           verification_payment_id=$5,
           verification_external_reference=$6
       where company_id=$1 and id=$2 returning id`,
      [ctx.companyId, fresh.id, now.toISOString(), ctx.userId,
        paymentId, input.externalReference ?? null]);
    const updated = (await tx.query(
      `select * from public.storefront_orders_operational
       where company_id=$1 and id=$2`,
      [ctx.companyId, fresh.id])).rows[0] as any;
    await consumeCouponTx(tx, fresh, now);
    const { inserted } = await insertPaymentEventTx(tx, ctx, fresh, {
      eventType: "verificado", actorKind: "equipe",
      actorUserId: ctx.userId, fromState: fresh.payment_state,
      toState: "confirmado_manual",
      reason: input.notes?.trim() || null,
      paymentId, idempotencyKey: input.idempotencyKey,
      metadata: {
        externalReference: input.externalReference ?? null,
        depositCents },
    });
    if (inserted && !already) {
      await insertEventTx(tx, ctx, fresh.sales_order_id,
        "loja_pedido_confirmado", "aguardando_sinal",
        fresh.order_status, {
          summary: { verifiedBy: ctx.userId, paymentId,
            externalReference: input.externalReference ?? null,
            depositCents } });
      await audit(tx, ctx, "storefront_payment_verified",
        "storefront_orders", fresh.id, {
          orderLabel: orderLabelOf(fresh), paymentId,
          depositCents });
    }
    await resolveOrderNotificationsTx(tx, ctx,
      fresh.sales_order_id,
      ["sinal_pendente", "loja_comprovante_pendente"]);
    const pix = await loadPixTx(tx, ctx, role);
    return {
      ...internalShape({ ...fresh, ...updated,
        order_status: fresh.order_status }, role, pix),
      paymentId, paymentReplayed,
      replayed: already && !inserted,
    };
  });
}

/**
 * Recusa do comprovante (member+): devolve o prazo restante
 * (piso 30 min) e a espera de estoque acompanha; ou cancela,
 * liberando tudo — regra explícita, sempre com motivo.
 */
export async function rejectStorefrontProof(
  db: Database, ctx: Ctx, storefrontOrderId: string,
  rawInput: unknown, opts?: StorefrontOrdersOpts,
) {
  const input = parseOrThrow(
    storefrontRejectProofSchema, rawInput);
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await requireMemberPlus(tx, ctx);
    const row = await loadInternalTx(
      tx, ctx, storefrontOrderId, true);
    const prior = await findEventTx(
      tx, ctx, ctx.companyId, row.id, input.idempotencyKey);
    if (prior) {
      if (prior.event_type !== "comprovante_recusado"
          && prior.event_type !== "cancelado_equipe")
        throw new ApiError(409, "chave_idempotencia_reutilizada",
          "Chave já usada em outra ação deste pedido.");
      const pix = await loadPixTx(tx, ctx, role);
      return { ...internalShape(row, role, pix),
        replayed: true };
    }
    if (!["comprovante_enviado", "em_verificacao"]
        .includes(row.payment_state)
        || row.order_status !== "aguardando_sinal")
      throw new ApiError(409, "recusa_invalida",
        "Só comprovante/declaração aguardando verificação "
        + "pode ser recusado.");
    await tx.query(
      `update public.storefront_orders
       set proof_rejected_at=$3, proof_rejected_by=$4,
           proof_rejection_reason=$5
       where company_id=$1 and id=$2`,
      [ctx.companyId, row.id, now.toISOString(), ctx.userId,
        input.reason]);
    if (input.cancelOrder) {
      await cancelStorefrontOrderTx(tx, ctx, row, {
        actorKind: "equipe", actorUserId: ctx.userId,
        reason: `Comprovante recusado e pedido cancelado: `
          + input.reason,
        reasonCode: "outro", paymentState: "cancelado",
        idempotencyKey: input.idempotencyKey, now,
      });
    } else {
      const newDeadline = proofRejectionDeadline({
        deadlineAt: row.deposit_deadline_at
          ? new Date(row.deposit_deadline_at) : null,
        proofSubmittedAt: row.proof_submitted_at
          ? new Date(row.proof_submitted_at) : null,
        now,
      });
      await tx.query(
        `update public.storefront_orders
         set payment_state='aguardando_pagamento',
             deposit_deadline_at=$3, declared_paid_at=null
         where company_id=$1 and id=$2`,
        [ctx.companyId, row.id, newDeadline.toISOString()]);
      await tx.query(
        `select app.extend_storefront_stock_hold($1,$2,
           least($3::timestamptz,
             now() + interval '30 days' - interval '1 minute'))`,
        [ctx.companyId, row.sales_order_id,
          newDeadline.toISOString()]);
      await insertPaymentEventTx(tx, ctx, row, {
        eventType: "comprovante_recusado", actorKind: "equipe",
        actorUserId: ctx.userId, fromState: row.payment_state,
        toState: "aguardando_pagamento", reason: input.reason,
        deadlineBeforeAt: iso(row.deposit_deadline_at),
        deadlineAfterAt: newDeadline.toISOString(),
        attachmentId: row.proof_attachment_id ?? null,
        idempotencyKey: input.idempotencyKey,
      });
      await insertEventTx(tx, ctx, row.sales_order_id,
        "loja_comprovante_recusado", row.order_status,
        row.order_status, {
          reason: input.reason,
          summary: { newDeadlineAt: newDeadline.toISOString() } });
      await audit(tx, ctx, "storefront_proof_rejected",
        "storefront_orders", row.id, {
          orderLabel: orderLabelOf(row), reason: input.reason,
          newDeadlineAt: newDeadline.toISOString() });
      await resolveOrderNotificationsTx(tx, ctx,
        row.sales_order_id, ["loja_comprovante_pendente"]);
      await upsertNotificationTx(tx, ctx, {
        type: "sinal_pendente",
        dedupKey: `sinal_pendente:${row.sales_order_id}`,
        title: `Sinal pendente · ${orderLabelOf(row)}`,
        body: "Comprovante recusado; cliente recebeu o prazo "
          + "restante para pagar de novo.",
        salesOrderId: row.sales_order_id,
        customerId: row.customer_id,
        dueAt: newDeadline.toISOString(),
      });
    }
    const fresh = await loadInternalTx(tx, ctx, row.id);
    const pix = await loadPixTx(tx, ctx, role);
    return { ...internalShape(fresh, role, pix),
      replayed: false };
  });
}

/** Prorrogação do prazo do sinal (member+), registrada. */
export async function extendStorefrontDeadline(
  db: Database, ctx: Ctx, storefrontOrderId: string,
  rawInput: unknown, opts?: StorefrontOrdersOpts,
) {
  const input = parseOrThrow(
    storefrontExtendDeadlineSchema, rawInput);
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await requireMemberPlus(tx, ctx);
    const row = await loadInternalTx(
      tx, ctx, storefrontOrderId, true);
    const prior = await findEventTx(
      tx, ctx, ctx.companyId, row.id, input.idempotencyKey);
    const pix = await loadPixTx(tx, ctx, role);
    if (prior) {
      if (prior.event_type !== "prazo_prorrogado")
        throw new ApiError(409, "chave_idempotencia_reutilizada",
          "Chave já usada em outra ação deste pedido.");
      return { ...internalShape(row, role, pix),
        replayed: true };
    }
    if (row.order_status !== "aguardando_sinal"
        || !["aguardando_pagamento", "em_verificacao",
          "comprovante_enviado"].includes(row.payment_state))
      throw new ApiError(409, "prorrogacao_invalida",
        "Só pedido aguardando sinal tem prazo para prorrogar.");
    const current = row.deposit_deadline_at
      ? new Date(row.deposit_deadline_at) : now;
    const base = current.getTime() > now.getTime() ? current : now;
    const newDeadline = new Date(
      base.getTime() + input.minutes * 60_000);
    await tx.query(
      `update public.storefront_orders
       set deposit_deadline_at=$3 where company_id=$1 and id=$2`,
      [ctx.companyId, row.id, newDeadline.toISOString()]);
    await tx.query(
      `select app.extend_storefront_stock_hold($1,$2,
         least($3::timestamptz,
           now() + interval '30 days' - interval '1 minute'))`,
      [ctx.companyId, row.sales_order_id,
        newDeadline.toISOString()]);
    await insertPaymentEventTx(tx, ctx, row, {
      eventType: "prazo_prorrogado", actorKind: "equipe",
      actorUserId: ctx.userId, fromState: row.payment_state,
      toState: row.payment_state, reason: input.reason,
      deadlineBeforeAt: iso(row.deposit_deadline_at),
      deadlineAfterAt: newDeadline.toISOString(),
      idempotencyKey: input.idempotencyKey,
      metadata: { minutes: input.minutes },
    });
    await insertEventTx(tx, ctx, row.sales_order_id,
      "loja_prazo_prorrogado", row.order_status,
      row.order_status, {
        reason: input.reason,
        summary: { minutes: input.minutes,
          newDeadlineAt: newDeadline.toISOString() } });
    await audit(tx, ctx, "storefront_deadline_extended",
      "storefront_orders", row.id, {
        orderLabel: orderLabelOf(row), minutes: input.minutes,
        reason: input.reason });
    await upsertNotificationTx(tx, ctx, {
      type: "sinal_pendente",
      dedupKey: `sinal_pendente:${row.sales_order_id}`,
      title: `Sinal pendente · ${orderLabelOf(row)}`,
      body: "Prazo do sinal prorrogado pela equipe.",
      salesOrderId: row.sales_order_id,
      customerId: row.customer_id,
      dueAt: newDeadline.toISOString(),
    });
    const fresh = await loadInternalTx(tx, ctx, row.id);
    return { ...internalShape(fresh, role, pix),
      replayed: false };
  });
}

/**
 * Cancelamento interno. Antes da confirmação: member+ pelo
 * núcleo da loja. Depois de confirmado/em produção/pronto:
 * owner/admin, transição existente (estoque/produção/financeiro/
 * disposição), acerto reembolso/retenção/crédito pelo fluxo de
 * pagamentos e cupom consumido só volta com restore_use_on_cancel
 * + reembolso (padrão: não volta).
 */
export async function cancelStorefrontOrderInternal(
  db: Database, ctx: Ctx, storefrontOrderId: string,
  rawInput: unknown, opts?: StorefrontOrdersOpts,
) {
  const input = parseOrThrow(
    storefrontInternalCancelSchema, rawInput);
  const now = nowOf(opts);
  const pre = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await requireMemberPlus(tx, ctx);
    const row = await loadInternalTx(tx, ctx, storefrontOrderId);
    return markInternal({ role, row }); // uso interno, não exposto
  });
  const { row } = pre;
  if (row.order_status === "entregue")
    throw new ApiError(409, "cancelamento_invalido",
      "Pedido entregue não cancela.");
  const confirmed = ["confirmado", "em_producao", "pronto"]
    .includes(row.order_status);
  if (confirmed) requireAdmin(pre.role);

  if (!confirmed && row.order_status !== "cancelado") {
    await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await requireMemberPlus(tx, ctx);
      const fresh = await loadInternalTx(
        tx, ctx, storefrontOrderId, true);
      await cancelStorefrontOrderTx(tx, ctx, fresh, {
        actorKind: "equipe", actorUserId: ctx.userId,
        reason: input.reason,
        reasonCode: input.cancellationReasonCode,
        paymentState: "cancelado",
        idempotencyKey: input.idempotencyKey, now,
      });
    });
  } else if (confirmed) {
    await transitionSalesOrder(db, ctx, row.sales_order_id, {
      action: "cancelar",
      cancellationReasonCode: input.cancellationReasonCode
        === "cliente_loja" ? "outro"
        : input.cancellationReasonCode,
      reason: input.reason,
      idempotencyKey: `loja-cancelamento:${input.idempotencyKey}`,
    } as any, { now });
  }

  // Acerto (reembolso/retenção/crédito) pelo fluxo existente;
  // chave por pedido+tipo torna o retry seguro.
  let settlementPaymentId: string | null = null;
  if (input.settlement) {
    requireAdmin(pre.role);
    const existing = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
      (await tx.query(
        `select id from public.sales_order_payments_operational
         where company_id=$1 and sales_order_id=$2
           and idempotency_key=$3`,
        [ctx.companyId, row.sales_order_id,
          `loja-acerto:${row.id}:${input.settlement!.kind}`],
      )).rows[0] as any);
    if (existing) settlementPaymentId = existing.id;
    else {
      const result = await registerSalesPayment(
        db, ctx, row.sales_order_id, {
          kind: input.settlement.kind,
          amount: input.settlement.amount,
          // Contrato existente: retenção/crédito são acertos
          // sem meio de pagamento (method='outro').
          method: input.settlement.kind === "reembolso"
            ? "pix" : "outro",
          externalReference:
            input.settlement.externalReference ?? null,
          reversalReason: input.settlement.reason,
          isCustomerCredit: false,
          idempotencyKey:
            `loja-acerto:${row.id}:${input.settlement.kind}`,
        } as any, null, { now });
      settlementPaymentId = result.payment.id;
    }
  }

  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await requireMemberPlus(tx, ctx);
    const fresh = await loadInternalTx(
      tx, ctx, storefrontOrderId, true);
    // Cupom consumido: só volta se a configuração permitir E
    // houver reembolso registrado (padrão é não devolver).
    const coupon = (await tx.query(
      `select r.status, c.restore_use_on_cancel
       from public.storefront_coupon_redemptions_operational r
       join public.storefront_coupons_operational c
         on c.company_id=r.company_id and c.id=r.coupon_id
       where r.company_id=$1 and r.sales_order_id=$2`,
      [ctx.companyId, fresh.sales_order_id])).rows[0] as any;
    const refunded = (await tx.query(
      `select coalesce(sum(amount),0) as total
       from public.sales_order_payments_operational
       where company_id=$1 and sales_order_id=$2
         and kind='reembolso'`,
      [ctx.companyId, fresh.sales_order_id])).rows[0] as any;
    const restoreCoupon = Boolean(coupon
      && coupon.status === "consumido"
      && coupon.restore_use_on_cancel
      && Number(refunded?.total ?? 0) > 0);
    let couponRestored = false;
    if (fresh.order_status === "cancelado"
        && !["cancelado", "expirado"]
          .includes(fresh.payment_state)) {
      await cancelStorefrontOrderTx(tx, ctx, fresh, {
        actorKind: "equipe", actorUserId: ctx.userId,
        reason: input.reason,
        reasonCode: input.cancellationReasonCode,
        paymentState: "cancelado",
        idempotencyKey: input.idempotencyKey, now,
        restoreConsumedCoupon: restoreCoupon,
      });
      couponRestored = restoreCoupon;
    } else if (restoreCoupon) {
      couponRestored = await releaseCouponTx(
        tx, fresh,
        "Cupom devolvido: cancelamento com reembolso e "
        + "configuração permite reutilizar.",
        { restoreConsumed: true });
    } else {
      await releaseCouponTx(tx, fresh, input.reason);
    }
    const { inserted } = await insertPaymentEventTx(tx, ctx, fresh, {
      eventType: "cancelado_equipe", actorKind: "equipe",
      actorUserId: ctx.userId, fromState: fresh.payment_state,
      toState: "cancelado", reason: input.reason,
      paymentId: settlementPaymentId,
      idempotencyKey: input.idempotencyKey,
      metadata: {
        settlementKind: input.settlement?.kind ?? null,
        couponRestored,
        productionDispositionNote:
          input.productionDispositionNote ?? null },
    });
    if (inserted) {
      await insertEventTx(tx, ctx, fresh.sales_order_id,
        "loja_pedido_cancelado", fresh.order_status, "cancelado",
        { reason: input.reason,
          summary: { actorKind: "equipe", couponRestored,
            settlementKind: input.settlement?.kind ?? null,
            productionDispositionNote:
              input.productionDispositionNote ?? null } });
      await audit(tx, ctx, "storefront_order_cancelled_internal",
        "storefront_orders", fresh.id, {
          orderLabel: orderLabelOf(fresh), reason: input.reason,
          couponRestored });
      await upsertNotificationTx(tx, ctx, {
        type: "loja_pedido_cancelado",
        dedupKey: `loja_pedido_cancelado:${fresh.sales_order_id}`,
        title: `Pedido da loja cancelado · `
          + orderLabelOf(fresh),
        body: input.reason,
        salesOrderId: fresh.sales_order_id,
        customerId: fresh.customer_id,
      });
    }
    const totals = await paymentTotalsTx(
      tx, ctx, fresh.sales_order_id);
    const disposition = (await tx.query(
      `select count(*)::int as n
       from public.production_order_allocations a
       join public.production_orders po
         on po.company_id=a.company_id
        and po.id=a.production_order_id
       where a.company_id=$1 and a.sales_order_id=$2
         and po.disposition_status in ('pendente','parcial')`,
      [ctx.companyId, fresh.sales_order_id])).rows[0] as any;
    const pix = await loadPixTx(tx, ctx, role);
    const finalRow = await loadInternalTx(tx, ctx, fresh.id);
    return {
      ...internalShape(finalRow, role, pix),
      settlementPaymentId, couponRestored,
      refundPending: fromCents(Math.max(
        totals.netPaidCents - totals.settlementsCents, 0)),
      productionDispositionPending:
        Number(disposition?.n ?? 0) > 0,
      replayed: !inserted,
    };
  });
}

/**
 * Rotação do token de acompanhamento (owner/admin): o link
 * antigo morre na hora, o novo é devolvido uma única vez e só o
 * hash fica no banco. Revogação idem, sem novo link.
 */
export async function rotateStorefrontTrackingToken(
  db: Database, ctx: Ctx, storefrontOrderId: string,
  opts?: StorefrontOrdersOpts,
) {
  const now = nowOf(opts);
  const token = randomBytes(32).toString("base64url");
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireAdmin(role);
    const row = await loadInternalTx(
      tx, ctx, storefrontOrderId, true);
    await tx.query(
      `update public.storefront_orders
       set tracking_token_hash=$3, tracking_revoked_at=null,
           token_rotated_at=$4,
           tracking_expires_at=$5
       where company_id=$1 and id=$2`,
      [ctx.companyId, row.id, sha256(token), now.toISOString(),
        new Date(now.getTime() + 365 * 86_400_000).toISOString()]);
    const slug = (await tx.query(
      `select slug from public.storefront_settings_operational
       where company_id=$1`, [ctx.companyId])).rows[0] as any;
    await insertPaymentEventTx(tx, ctx, row, {
      eventType: "token_rotacionado", actorKind: "equipe",
      actorUserId: ctx.userId, fromState: row.payment_state,
      toState: row.payment_state,
      idempotencyKey: `loja-token-rotacao:${row.id}:`
        + sha256(token).slice(0, 16),
    });
    await insertEventTx(tx, ctx, row.sales_order_id,
      "loja_token_rotacionado", row.order_status,
      row.order_status, { summary: { rotatedBy: ctx.userId } });
    await audit(tx, ctx, "storefront_token_rotated",
      "storefront_orders", row.id,
      { orderLabel: orderLabelOf(row) });
    return { trackingToken: token,
      trackingPath: slug
        ? `/loja/${slug.slug}/acompanhamento/${token}` : null };
  });
}

export async function revokeStorefrontTrackingToken(
  db: Database, ctx: Ctx, storefrontOrderId: string,
  opts?: StorefrontOrdersOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireAdmin(role);
    const row = await loadInternalTx(
      tx, ctx, storefrontOrderId, true);
    if (row.tracking_revoked_at)
      return { revoked: true, replayed: true };
    await tx.query(
      `update public.storefront_orders
       set tracking_revoked_at=$3 where company_id=$1 and id=$2`,
      [ctx.companyId, row.id, now.toISOString()]);
    await insertPaymentEventTx(tx, ctx, row, {
      eventType: "token_revogado", actorKind: "equipe",
      actorUserId: ctx.userId, fromState: row.payment_state,
      toState: row.payment_state,
      idempotencyKey: `loja-token-revogacao:${row.id}:`
        + now.toISOString(),
    });
    await audit(tx, ctx, "storefront_token_revoked",
      "storefront_orders", row.id,
      { orderLabel: orderLabelOf(row) });
    return { revoked: true, replayed: false };
  });
}
