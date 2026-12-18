/**
 * Pagamentos, anexos e mensagens da encomenda (Fase 5, etapa 3;
 * plano §2.6, §2.7, §2.9, §3.4, §3.6, §3.7, §4 etapa 3).
 *
 * - Lançamento imutável e idempotente: retry com a mesma chave devolve
 *   o lançamento original; mesma chave com outro conteúdo é conflito.
 *   Correção é estorno + novo lançamento, nunca edição/apagamento.
 * - Sinal/saldo são derivados dos lançamentos em centavos; pagar o
 *   sinal confirma a encomenda, estornar o sinal de confirmada volta
 *   para aguardando_sinal (salvo dispensa registrada).
 * - Comprovante/referência são anexos privados por empresa, validados
 *   por conteúdo, lidos só pela rota privada.
 * - WhatsApp é mensagem preparada com link manual: abrir o link não
 *   prova envio e nada é enviado automaticamente.
 * - Estoque (etapa 4): sinal que confirma reserva FEFO na mesma
 *   transação (falta explícita, sem parcial silenciosa — parcial só
 *   pela ação autorizada de completar reserva); estorno que volta a
 *   aguardar sinal mantém a reserva até cancelar/reconfirmar.
 * - Produção (Fase 6, etapa 1): sinal que confirma gera as demandas
 *   na mesma transação, uma única vez por item/revisão (retry do
 *   pagamento reconcilia sem duplicar); estorno que volta a aguardar
 *   sinal cancela a demanda não iniciada, com histórico.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  formatBrl, formatDateTimeTz, formatDateTz, renderMessageTemplate,
  whatsappUrl, MessageTemplateError,
} from "@/lib/domain/sales-messages";
import {
  summarizePayments,
} from "@/lib/domain/sales-payments";
import {
  centsToNumeric, fromCents, toCents,
} from "@/lib/domain/sales-totals";
import {
  ApiError, type SalesMessagePrepareInput,
  type SalesPaymentInput,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  capsOf, markInternal, rereadRowTx, requireAttachments,
  requireFinancialAttachments,
} from "@/lib/repositories/permissions";
import {
  detailTx, expireQuotesTx, insertEventTx, mapSalesDbError,
  orderLabelOf, paymentTotalsTx, requireOrderTx,
  resolveOrderNotificationsTx, settingsTx, shapeAttachment,
  shapeMessage, shapePayment, upsertNotificationTx, type SalesOpts,
} from "@/lib/repositories/sales";
import {
  readAttachmentFile, removeAttachmentFile, sanitizeOriginalName,
  saveAttachmentFile, sha256Hex, validateAttachment,
} from "@/lib/storage/attachments";
import { reserveOrderStockTx }
  from "@/lib/repositories/sales-stock";
import { syncProductionDemandsTx }
  from "@/lib/repositories/production";
import {
  integrateOrderConfirmedTx, integrateSalesPaymentTx,
} from "@/lib/repositories/finance-integrations";

const nowOf = (opts?: SalesOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : String(v));

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) =>
    `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
const payloadHash = (value: unknown) =>
  createHash("sha256").update(stableStringify(value)).digest("hex");

const EVENT_BY_KIND: Record<string, string> = {
  sinal: "pagamento_registrado", saldo: "pagamento_registrado",
  parcial: "pagamento_registrado", estorno: "pagamento_estornado",
  reembolso: "reembolso_registrado", retencao: "retencao_registrada",
  credito: "credito_registrado",
};

// ------------------------------------------------------------- pagamentos
export interface ProofFile {
  bytes: Uint8Array;
  declaredType: string;
  originalName: string;
}

export async function registerSalesPayment(
  db: Database, ctx: Ctx, orderId: string, input: SalesPaymentInput,
  proof?: ProofFile | null, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  let savedPath: string | null = null;
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const proofSha = proof ? sha256Hex(proof.bytes) : null;
      const hash = payloadHash({
        kind: input.kind, amountCents: toCents(input.amount),
        feeAmountCents: input.feeAmount === null
          || input.feeAmount === undefined
          ? null : toCents(input.feeAmount),
        method: input.method, paidAt: input.paidAt ?? null,
        receivedBy: input.receivedBy ?? null,
        externalReference: input.externalReference ?? null,
        notes: input.notes ?? null,
        proofAttachmentId: input.proofAttachmentId ?? null,
        proofSha256: proofSha,
        reversalOfId: input.reversalOfId ?? null,
        reversalReason: input.reversalReason ?? null,
        isCustomerCredit: input.isCustomerCredit,
        creditReason: input.creditReason ?? null,
      });
      const existing = (await tx.query(
        `select p.*, t.kind as reversal_of_kind
         from public.sales_order_payments_operational p
         left join public.sales_order_payments_operational t
           on t.company_id = p.company_id and t.id = p.reversal_of_id
         where p.company_id=$1 and p.sales_order_id=$2
           and p.idempotency_key=$3`,
        [ctx.companyId, orderId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        // Retry do pagamento reconcilia as demandas sem duplicar
        // (inclusive encomenda confirmada antes da Fase 6).
        await syncProductionDemandsTx(tx, ctx, {
          now, source: "pagamento_retry", salesOrderId: orderId,
        });
        await integrateSalesPaymentTx(tx, ctx, existing.id,
          { now });
        return {
          payment: shapePayment(existing), replayed: true,
          order: await detailTx(tx, ctx, orderId, now, { role }),
        };
      }

      const order = await requireOrderTx(tx, ctx, orderId);
      if (order.document_kind !== "encomenda") {
        throw new ApiError(409, "pagamento_documento_invalido",
          "Pagamento só existe em encomenda, não em orçamento.");
      }
      const amountCents = toCents(input.amount);
      const feeCents = input.feeAmount === null
        || input.feeAmount === undefined
        ? null : toCents(input.feeAmount);
      if (feeCents !== null && (feeCents < 0
        || feeCents >= amountCents
        || !["cartao_credito", "cartao_debito"].includes(input.method)
        || !["sinal", "saldo", "parcial"].includes(input.kind))) {
        throw new ApiError(400, "taxa_cartao_invalida",
          "Taxa real do cartão deve ser menor que o valor e só "
          + "existe em sinal/saldo/parcial no cartão.");
      }
      const totalCents = toCents(String(order.total_amount));
      const depositCents = toCents(String(order.deposit_required_amount));
      const before = await paymentTotalsTx(tx, ctx, orderId);
      const refundPendingBefore = Math.max(
        before.netPaidCents - before.settlementsCents, 0);
      const paidAt = input.paidAt ? new Date(input.paidAt) : now;
      if (paidAt.getTime() > now.getTime() + 24 * 3600 * 1000) {
        throw new ApiError(400, "pagamento_data_futura",
          "Data do pagamento não pode ser futura.");
      }

      // Regras por tipo (o trigger repete as guardas no banco).
      if (["sinal", "saldo", "parcial"].includes(input.kind)) {
        if (order.status === "cancelado") {
          throw new ApiError(409, "pagamento_encomenda_cancelada",
            "Encomenda cancelada não recebe pagamento; só reembolso, "
            + "retenção, crédito ou estorno.");
        }
        if (before.netPaidCents + amountCents > totalCents
          && !input.isCustomerCredit) {
          throw new ApiError(409, "pagamento_maior_que_saldo",
            "Pagamento maior que o saldo da encomenda. Para "
            + "registrar excedente, use crédito do cliente "
            + "(owner/admin, com motivo).",
            { balanceAmount: fromCents(Math.max(
              totalCents - before.netPaidCents, 0)) });
        }
        if (input.isCustomerCredit) requireAdmin(role);
      } else {
        requireAdmin(role);
      }
      if (input.kind === "reembolso") {
        const limit = order.status === "cancelado"
          ? refundPendingBefore : before.netPaidCents;
        if (amountCents > limit) {
          throw new ApiError(409, "valor_maior_que_pendente",
            "Reembolso maior que o pago líquido pendente.");
        }
      }
      if (["retencao", "credito"].includes(input.kind)) {
        if (order.status !== "cancelado") {
          throw new ApiError(409,
            "retencao_credito_exige_cancelamento",
            "Retenção/crédito de acerto só existe em encomenda "
            + "cancelada.");
        }
        if (amountCents > refundPendingBefore) {
          throw new ApiError(409, "valor_maior_que_pendente",
            "Valor maior que o pendente de devolução/acerto.");
        }
      }
      if (input.kind === "estorno") {
        const target = (await tx.query(
          `select * from public.sales_order_payments_operational
           where company_id=$1 and id=$2 and sales_order_id=$3`,
          [ctx.companyId, input.reversalOfId, orderId])).rows[0] as any;
        if (!target || target.kind === "estorno") {
          throw new ApiError(400, "vinculo_pagamento_invalido",
            "Lançamento original inválido para esta encomenda.");
        }
        const already = Number((await tx.query(
          `select coalesce(sum(amount),0) as total
           from public.sales_order_payments_operational
           where company_id=$1 and kind='estorno' and reversal_of_id=$2`,
          [ctx.companyId, target.id])).rows[0]?.total ?? 0);
        if (amountCents + toCents(String(already))
          > toCents(String(target.amount))) {
          throw new ApiError(409, "estorno_invalido",
            "Estorno maior que o lançamento original.");
        }
      }

      // Comprovante já anexado: vínculo conferido pela função
      // controlada (member sem liberação não lê o anexo direto).
      if (input.proofAttachmentId) {
        const ok = (await tx.query(
          `select app.sales_attachment_for_payment($1,$2,$3) as ok`,
          [ctx.companyId, input.proofAttachmentId, orderId],
        )).rows[0] as any;
        if (!ok?.ok) {
          throw new ApiError(400, "comprovante_invalido",
            "Comprovante não encontrado nesta encomenda/empresa.");
        }
      }
      // Comprovante enviado junto: anexo privado da encomenda.
      // Sem RETURNING: member sem liberação financeira não lê o
      // comprovante recém-criado (policy restritiva da 038).
      let proofAttachmentId = input.proofAttachmentId ?? null;
      if (proof) {
        const mime = validateAttachment(proof.bytes, proof.declaredType);
        savedPath = saveAttachmentFile(ctx.companyId, "encomenda",
          orderId, proof.bytes, mime);
        proofAttachmentId = randomUUID();
        await tx.query(
          `insert into public.sales_attachments(
             id, company_id, sales_order_id, purpose, storage_path,
             original_name, mime_type, size_bytes, sha256, uploaded_by)
           values ($1,$2,$3,'comprovante',$4,$5,$6,$7,$8,$9)`,
          [proofAttachmentId, ctx.companyId, orderId, savedPath,
            sanitizeOriginalName(proof.originalName, mime), mime,
            proof.bytes.length, proofSha, ctx.userId]);
      }

      const payment = (await tx.query(
        `insert into public.sales_order_payments(
           company_id, sales_order_id, kind, amount, fee_amount,
           method, paid_at,
           received_by, external_reference, notes, proof_attachment_id,
           reversal_of_id, reversal_reason, is_customer_credit,
           credit_reason, idempotency_key, payload_hash, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
           $16,$17,$18)
         returning id`,
        [ctx.companyId, orderId, input.kind,
          centsToNumeric(amountCents),
          feeCents === null ? null : centsToNumeric(feeCents),
          input.method,
          paidAt.toISOString(),
          input.receivedBy
            ?? (["retencao", "credito"].includes(input.kind)
              ? null : ctx.userId),
          input.externalReference?.trim() || null,
          input.notes?.trim() || null, proofAttachmentId,
          input.reversalOfId ?? null,
          input.reversalReason?.trim() || null,
          input.isCustomerCredit,
          input.creditReason?.trim() || null,
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;

      const after = await paymentTotalsTx(tx, ctx, orderId);
      // Sinal real confirma; estorno/reembolso que descobre o sinal de
      // encomenda confirmada (sem dispensa) volta a aguardar sinal.
      let nextStatus = order.status as string;
      let autoConfirmed = false;
      let revertedToDeposit = false;
      if (order.status === "aguardando_sinal"
        && after.netPaidCents > 0
        && after.netPaidCents >= depositCents) {
        nextStatus = "confirmado";
        autoConfirmed = true;
      } else if (order.status === "confirmado"
        && !order.deposit_waived_at
        && after.netPaidCents < depositCents) {
        nextStatus = "aguardando_sinal";
        revertedToDeposit = true;
      }
      const summary = summarizePayments({
        documentKind: order.document_kind, status: nextStatus,
        totalCents, depositRequiredCents: depositCents, totals: after,
      });
      const updatedId = (await tx.query(
        `update public.sales_orders
         set status=$3, payment_status=$4, version=version+1,
             updated_by=$5
         where company_id=$1 and id=$2 and version=$6
         returning id`,
        [ctx.companyId, orderId, nextStatus, summary.paymentStatus,
          ctx.userId, order.version])).rows[0] as any;
      if (!updatedId) {
        throw new ApiError(409, "versao_desatualizada",
          "O documento mudou desde a leitura. Tente de novo.");
      }
      // 2.7: relê pela view operacional mascarada.
      const updated = await rereadRowTx(
        tx, ctx, "sales_orders", orderId);
      await insertEventTx(tx, ctx, orderId, EVENT_BY_KIND[input.kind],
        order.status, nextStatus, {
          reason: input.reversalReason?.trim()
            || input.creditReason?.trim() || null,
          summary: {
            paymentId: payment.id, kind: input.kind,
            amount: fromCents(amountCents), method: input.method,
            netPaidAmount: fromCents(after.netPaidCents),
            balanceAmount: fromCents(summary.balanceCents),
            refundPendingAmount: fromCents(summary.refundPendingCents),
            paymentStatus: summary.paymentStatus,
            autoConfirmed, revertedToDeposit,
            proofAttachmentId,
          },
        });
      await audit(tx, ctx, `payment_${input.kind}`,
        "sales_order_payments", payment.id, {
          salesOrderId: orderId, kind: input.kind,
          amount: fromCents(amountCents), method: input.method,
          paymentStatus: summary.paymentStatus,
        });

      // Filas de atenção coerentes com o novo saldo/sinal.
      const label = orderLabelOf(updated);
      const customerName = updated.customer_snapshot?.name
        ?? order.live_customer_name ?? "";
      if (summary.depositPendingCents > 0
        && nextStatus === "aguardando_sinal") {
        await upsertNotificationTx(tx, ctx, {
          type: "sinal_pendente", dedupKey: `sinal_pendente:${orderId}`,
          title: `Sinal pendente · ${label}`,
          body: `${customerName}: faltam `
            + `${formatBrl(summary.depositPendingCents)} do sinal.`,
          salesOrderId: orderId, customerId: order.customer_id,
          dueAt: iso(order.scheduled_start_at),
        });
      } else {
        await resolveOrderNotificationsTx(tx, ctx, orderId,
          ["sinal_pendente"]);
      }
      if (summary.balanceCents > 0
        && ["pronto", "entregue"].includes(nextStatus)) {
        await upsertNotificationTx(tx, ctx, {
          type: "saldo_pendente", dedupKey: `saldo_pendente:${orderId}`,
          title: `Saldo pendente · ${label}`,
          body: `${customerName}: saldo de `
            + `${formatBrl(summary.balanceCents)} `
            + (nextStatus === "entregue"
              ? "após a entrega." : "para a entrega."),
          salesOrderId: orderId, customerId: order.customer_id,
          dueAt: iso(order.scheduled_start_at),
        });
      } else if (summary.balanceCents === 0) {
        await resolveOrderNotificationsTx(tx, ctx, orderId,
          ["saldo_pendente"]);
      }
      if (summary.refundPendingCents > 0) {
        await upsertNotificationTx(tx, ctx, {
          type: "reembolso_pendente",
          dedupKey: `reembolso_pendente:${orderId}`,
          title: `Reembolso pendente · ${label}`,
          body: `${customerName}: `
            + `${formatBrl(summary.refundPendingCents)} pagos em `
            + `encomenda cancelada aguardando reembolso, retenção `
            + `ou crédito.`,
          salesOrderId: orderId, customerId: order.customer_id,
        });
      } else {
        await resolveOrderNotificationsTx(tx, ctx, orderId,
          ["reembolso_pendente"]);
      }

      // Sinal real confirmou: reserva o estoque na mesma transação.
      // Falta não bloqueia o registro do pagamento (dinheiro real
      // recebido): fica pendente/parcial explícito + notificação,
      // sem reserva parcial silenciosa.
      if (autoConfirmed) {
        await reserveOrderStockTx(tx, ctx, updated, {});
        // Demandas de produção na mesma transação, depois da
        // reserva (falta vira alerta, sem segunda reserva).
        await syncProductionDemandsTx(tx, ctx, {
          now, source: "confirmacao_pagamento",
          salesOrderId: orderId,
        });
      }
      if (revertedToDeposit) {
        // Voltou a aguardar sinal: demanda não iniciada é
        // cancelada como planejamento, com histórico (plano §3.8);
        // a reserva segue a regra da Fase 5.
        await syncProductionDemandsTx(tx, ctx, {
          now, source: "estorno_sinal", salesOrderId: orderId,
          reason: input.reversalReason?.trim() || null,
        });
      }

      // Financeiro na mesma transação (Fase 7 etapa 2): sinal que
      // confirma cria o título antes da baixa alocada; os demais
      // pagamentos espelham caixa/adiantamento/reembolso/estorno.
      if (autoConfirmed) {
        await integrateOrderConfirmedTx(tx, ctx, orderId, { now });
      }
      await integrateSalesPaymentTx(tx, ctx, payment.id, { now });

      const withTarget = (await tx.query(
        `select p.*, t.kind as reversal_of_kind
         from public.sales_order_payments_operational p
         left join public.sales_order_payments_operational t
           on t.company_id = p.company_id and t.id = p.reversal_of_id
         where p.company_id=$1 and p.id=$2`,
        [ctx.companyId, payment.id])).rows[0] as any;
      return {
        payment: shapePayment(withTarget), replayed: false,
        order: await detailTx(tx, ctx, orderId, now, { role }),
      };
    });
  } catch (e) {
    if (savedPath) removeAttachmentFile(savedPath);
    mapSalesDbError(e);
  }
}

export async function listSalesPayments(
  db: Database, ctx: Ctx, orderId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    await requireOrderTx(tx, ctx, orderId);
    const rows = (await tx.query(
      `select p.*, t.kind as reversal_of_kind
       from public.sales_order_payments_operational p
       left join public.sales_order_payments_operational t
         on t.company_id = p.company_id and t.id = p.reversal_of_id
       where p.company_id=$1 and p.sales_order_id=$2
       order by p.paid_at, p.created_at, p.id`,
      [ctx.companyId, orderId])).rows as any[];
    return { items: rows.map(shapePayment), role };
  });
}

// ----------------------------------------------------------------- anexos
export interface AttachmentOwner {
  orderId?: string | null;
  customerId?: string | null;
  itemId?: string | null;
  paymentId?: string | null;
}

export interface PromotedAttachmentFile {
  storagePath: string; mimeType: string; sizeBytes: number;
  sha256: string; originalName: string;
}

export async function addSalesAttachment(
  db: Database, ctx: Ctx, owner: AttachmentOwner,
  input: { purpose: string; bytes: Uint8Array; declaredType: string;
    originalName: string },
  opts?: SalesOpts,
) {
  return addSalesAttachmentCore(db, ctx, owner, input, null, opts);
}

/** Confirmação da quarentena (3.4): bytes já validados. */
export async function addSalesAttachmentPromoted(
  db: Database, ctx: Ctx, owner: AttachmentOwner,
  input: { purpose: string } & PromotedAttachmentFile,
  opts?: SalesOpts,
) {
  return addSalesAttachmentCore(db, ctx, owner, null, input, opts);
}

async function addSalesAttachmentCore(
  db: Database, ctx: Ctx, owner: AttachmentOwner,
  input: { purpose: string; bytes: Uint8Array; declaredType: string;
    originalName: string } | null,
  promoted: ({ purpose: string } & PromotedAttachmentFile) | null,
  opts?: SalesOpts,
) {
  const purpose = (promoted ?? input)!.purpose;
  const originalName = (promoted ?? input)!.originalName;
  const now = nowOf(opts);
  let savedPath: string | null = null;
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const mime = promoted ? promoted.mimeType
        : validateAttachment(input!.bytes, input!.declaredType);
      // Resolve o dono (XOR) e o documento relacionado, se houver.
      let orderId: string | null = null;
      let customerId: string | null = null;
      let itemId: string | null = null;
      let paymentId: string | null = null;
      let ownerKind = "";
      let ownerId = "";
      if (owner.itemId) {
        const item = (await tx.query(
          `select i.id, i.sales_order_id from public.sales_order_items_operational i
           where i.company_id=$1 and i.id=$2 and i.deleted_at is null
             and ($3::uuid is null or i.sales_order_id=$3)`,
          [ctx.companyId, owner.itemId, owner.orderId ?? null],
        )).rows[0] as any;
        if (!item) {
          throw new ApiError(404, "item_nao_encontrado",
            "Item não encontrado neste documento/empresa.");
        }
        itemId = item.id;
        orderId = item.sales_order_id;
        ownerKind = "item";
        ownerId = item.id;
      } else if (owner.paymentId) {
        const payment = (await tx.query(
          `select id, sales_order_id from public.sales_order_payments_operational
           where company_id=$1 and id=$2
             and ($3::uuid is null or sales_order_id=$3)`,
          [ctx.companyId, owner.paymentId, owner.orderId ?? null],
        )).rows[0] as any;
        if (!payment) {
          throw new ApiError(404, "pagamento_nao_encontrado",
            "Pagamento não encontrado neste documento/empresa.");
        }
        paymentId = payment.id;
        orderId = payment.sales_order_id;
        ownerKind = "pagamento";
        ownerId = payment.id;
      } else if (owner.orderId) {
        const order = await requireOrderTx(tx, ctx, owner.orderId);
        orderId = order.id;
        ownerKind = "encomenda";
        ownerId = order.id;
      } else if (owner.customerId) {
        const customer = (await tx.query(
          `select id, anonymized_at from public.customers_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          [ctx.companyId, owner.customerId])).rows[0] as any;
        if (!customer) {
          throw new ApiError(404, "cliente_nao_encontrado",
            "Cliente não encontrado nesta empresa.");
        }
        if (customer.anonymized_at) {
          throw new ApiError(409, "cliente_anonimizado",
            "Cliente anonimizado não recebe anexo novo.");
        }
        customerId = customer.id;
        ownerKind = "cliente";
        ownerId = customer.id;
      } else {
        throw new ApiError(400, "anexo_sem_dono",
          "Anexo precisa de documento, item, pagamento ou cliente.");
      }
      if (purpose === "comprovante" && !paymentId
        && !(owner.orderId && !itemId)) {
        throw new ApiError(400, "comprovante_invalido",
          "Comprovante é anexo da encomenda ou do pagamento.");
      }
      if (purpose === "referencia" && paymentId) {
        throw new ApiError(400, "referencia_invalida",
          "Referência é anexo do documento, item ou cliente.");
      }
      if (promoted) {
        const priorId = (await tx.query(
          `select app.find_file_row_by_storage_path($1,$2,$3) as id`,
          [ctx.companyId, "attachment",
           promoted.storagePath])).rows[0] as any;
        if (priorId?.id) {
          return {
            attachment: shapeAttachment({
              id: priorId.id, customer_id: customerId,
              sales_order_id: itemId || paymentId ? null : orderId,
              sales_order_item_id: itemId, payment_id: paymentId,
              purpose, original_name: sanitizeOriginalName(
                originalName, mime),
              mime_type: mime, size_bytes: promoted.sizeBytes,
              sha256: promoted.sha256, uploaded_by: ctx.userId,
              created_at: now.toISOString(),
            }),
            role, replayed: true,
          };
        }
      }
      savedPath = promoted ? promoted.storagePath
        : saveAttachmentFile(ctx.companyId, ownerKind, ownerId,
            input!.bytes, mime, purpose);
      // Sem RETURNING do comprovante (member sem liberação não
      // o lê de volta); o shape nasce dos dados já validados.
      const attachmentId = randomUUID();
      const cleanName = sanitizeOriginalName(originalName, mime);
      const sha = promoted ? promoted.sha256
        : sha256Hex(input!.bytes);
      const sizeBytes = promoted ? promoted.sizeBytes
        : input!.bytes.length;
      await tx.query(
        `insert into public.sales_attachments(
           id, company_id, customer_id, sales_order_id,
           sales_order_item_id, payment_id, purpose, storage_path,
           original_name, mime_type, size_bytes, sha256, uploaded_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [attachmentId, ctx.companyId, customerId,
          itemId || paymentId ? null : orderId, itemId, paymentId,
          purpose, savedPath, cleanName, mime,
          sizeBytes, sha, ctx.userId]);
      const row = {
        id: attachmentId, customer_id: customerId,
        sales_order_id: itemId || paymentId ? null : orderId,
        sales_order_item_id: itemId, payment_id: paymentId,
        purpose, original_name: cleanName,
        mime_type: mime, size_bytes: sizeBytes,
        sha256: sha, uploaded_by: ctx.userId,
        created_at: now.toISOString(),
      };
      if (orderId) {
        const order = await requireOrderTx(tx, ctx, orderId);
        await insertEventTx(tx, ctx, orderId, "anexo_adicionado",
          order.status, order.status, {
            summary: { attachmentId: row.id, purpose,
              mimeType: mime, sizeBytes,
              itemId, paymentId },
          });
      }
      await audit(tx, ctx, "create", "sales_attachments", row.id, {
        purpose, mimeType: mime,
        sizeBytes, salesOrderId: orderId,
        customerId, itemId, paymentId,
      });
      void now;
      return { attachment: shapeAttachment(row), role };
    });
  } catch (e) {
    if (savedPath && !promoted) removeAttachmentFile(savedPath);
    mapSalesDbError(e);
  }
}

export async function deleteSalesAttachment(
  db: Database, ctx: Ctx, attachmentId: string,
  reason?: string | null,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const row = (await tx.query(
        `select * from public.sales_attachments_operational
         where company_id=$1 and id=$2`,
        [ctx.companyId, attachmentId])).rows[0] as any;
      const isAdmin = ["owner", "admin"].includes(role);
      if (!row) {
        // Comprovante invisível para member sem liberação:
        // excluir continua exigindo owner/admin (não é 404).
        const purpose = (await tx.query(
          `select app.sales_attachment_purpose($1,$2) as purpose`,
          [ctx.companyId, attachmentId])).rows[0] as any;
        if (purpose?.purpose === "comprovante" && !isAdmin) {
          throw new ApiError(403, "requer_administrador",
            "Excluir comprovante exige owner/admin.");
        }
        throw new ApiError(404, "anexo_nao_encontrado",
          "Anexo não encontrado nesta empresa.");
      }
      if (!isAdmin && (row.purpose === "comprovante"
        || row.uploaded_by !== ctx.userId)) {
        throw new ApiError(403, "requer_administrador",
          "Excluir comprovante ou anexo de outra pessoa exige "
          + "owner/admin.");
      }
      if (row.deleted_at) return { ok: true, alreadyDeleted: true };
      await tx.query(
        `update public.sales_attachments
         set deleted_at=now(), deleted_by=$3, delete_reason=$4
         where company_id=$1 and id=$2`,
        [ctx.companyId, attachmentId, ctx.userId,
          reason?.trim() || null]);
      // Documento relacionado (dono direto, item ou pagamento).
      let orderId: string | null = row.sales_order_id ?? null;
      if (!orderId && row.sales_order_item_id) {
        orderId = ((await tx.query(
          `select sales_order_id from public.sales_order_items_operational
           where company_id=$1 and id=$2`,
          [ctx.companyId, row.sales_order_item_id])).rows[0] as any)
          ?.sales_order_id ?? null;
      }
      if (!orderId && row.payment_id) {
        orderId = ((await tx.query(
          `select sales_order_id from public.sales_order_payments_operational
           where company_id=$1 and id=$2`,
          [ctx.companyId, row.payment_id])).rows[0] as any)
          ?.sales_order_id ?? null;
      }
      if (orderId) {
        const order = (await tx.query(
          `select status from public.sales_orders_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          [ctx.companyId, orderId])).rows[0] as any;
        if (order) {
          await insertEventTx(tx, ctx, orderId, "anexo_excluido",
            order.status, order.status, {
              reason: reason?.trim() || null,
              summary: { attachmentId, purpose: row.purpose },
            });
        }
      }
      await audit(tx, ctx, "delete", "sales_attachments", attachmentId,
        { purpose: row.purpose, salesOrderId: orderId });
      return { ok: true, alreadyDeleted: false };
    });
  } catch (e) { mapSalesDbError(e); }
}

/**
 * Leitura privada: empresa/papel conferidos no banco antes do
 * arquivo. Matriz: comprovante só com liberação financeira;
 * referência/outro só equipe operacional (viewer não baixa).
 */
/**
 * 3.5: descritor autorizado do anexo (matriz conferida;
 * comprovante só owner/admin ou liberação). Com
 * auditDownload, emissão auditada na mesma transação.
 */
export async function getSalesAttachmentDescriptor(
  db: Database, ctx: Ctx, attachmentId: string,
  opts?: { auditDownload?: boolean },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const row = (await tx.query(
      `select * from public.sales_attachments_operational
       where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, attachmentId])).rows[0] as any;
    if (!row) {
      // Restrito ≠ inexistente: a finalidade (só ela) vem da
      // função controlada; metadados do comprovante não vazam.
      const purpose = (await tx.query(
        `select app.sales_attachment_purpose($1,$2) as purpose`,
        [ctx.companyId, attachmentId])).rows[0] as any;
      if (purpose?.purpose === "comprovante") {
        requireFinancialAttachments(tx);
      } else if (purpose?.purpose) {
        requireAttachments(tx);
      }
      throw new ApiError(404, "anexo_nao_encontrado",
        "Anexo não encontrado nesta empresa.");
    }
    if (row.purpose === "comprovante") {
      requireFinancialAttachments(tx);
    } else {
      requireAttachments(tx);
    }
    // GestConfeita 2.7: caminho real do anexo só pela
    // função definer da 045 (view mascara storage_path).
    const pathRow = (await tx.query(
      `select app.sales_attachment_storage_path($1, $2)
         as storage_path`,
      [ctx.companyId, attachmentId])).rows[0] as any;
    if (!pathRow?.storage_path)
      throw new ApiError(404, "anexo_nao_encontrado",
        "Anexo não encontrado nesta empresa.");
    if (opts?.auditDownload) {
      await audit(tx, ctx, "download", "sales_attachments",
        attachmentId, { purpose: row.purpose });
    }
    return markInternal({
      attachment: shapeAttachment(row),
      storagePath: pathRow.storage_path as string,
      purpose: row.purpose as string,
      mimeType: row.mime_type as string,
      originalName: row.original_name as string,
    });
  });
}
export async function getSalesAttachmentFile(
  db: Database, ctx: Ctx, attachmentId: string,
) {
  const d = await getSalesAttachmentDescriptor(db, ctx, attachmentId);
  const { storagePath, purpose: _purpose, ...rest } = d;
  return { ...rest, bytes: readAttachmentFile(storagePath) };
}

export async function listCustomerAttachments(
  db: Database, ctx: Ctx, customerId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const rows = (await tx.query(
      `select * from public.sales_attachments_operational
       where company_id=$1 and customer_id=$2 and deleted_at is null
       order by created_at desc, id desc`,
      [ctx.companyId, customerId])).rows as any[];
    // Matriz: viewer não lista anexos; comprovante só com
    // liberação financeira.
    const caps = capsOf(tx);
    const visible = !caps?.attachments ? []
      : rows.filter((r) => caps.financialAttachments
          || r.purpose !== "comprovante");
    return { items: visible.map(shapeAttachment), role };
  });
}

// --------------------------------------------------------------- mensagens
async function resolveWhatsappPhoneTx(
  tx: Tx, ctx: Ctx, customerId: string, order: any | null,
): Promise<string> {
  const contacts = (await tx.query(
    `select * from public.customer_contacts_operational
     where company_id=$1 and customer_id=$2 and kind='whatsapp'
       and deleted_at is null
     order by is_primary desc, created_at`,
    [ctx.companyId, customerId])).rows as any[];
  const allowed = contacts.find((c) => c.can_message);
  if (allowed) return allowed.normalized_value;
  if (contacts.length) {
    throw new ApiError(409, "contato_sem_permissao",
      "Cliente não autorizou mensagens neste WhatsApp "
      + "(can_message desligado).");
  }
  const snapshot = order?.customer_snapshot;
  if (snapshot?.contactKind === "whatsapp"
    && snapshot?.contactNormalized
    && snapshot?.canMessage !== false) {
    return snapshot.contactNormalized;
  }
  throw new ApiError(409, "sem_whatsapp",
    "Cliente sem WhatsApp cadastrado para preparar a mensagem.");
}

async function prepareMessageTx(
  tx: Tx, ctx: Ctx, role: string,
  input: SalesMessagePrepareInput,
  target: { customerId: string; order: any | null },
  now: Date,
) {
  const hash = payloadHash({
    customerId: target.customerId,
    salesOrderId: target.order?.id ?? null,
    templateKey: input.templateKey,
    customText: input.customText ?? null,
  });
  const existing = (await tx.query(
    `select * from public.customer_message_log
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) {
    if (existing.payload_hash !== hash) {
      throw new ApiError(409, "chave_idempotencia_reutilizada",
        "Chave de idempotência já usada com outro conteúdo.");
    }
    return {
      message: shapeMessage(existing), replayed: true,
      whatsappUrl: whatsappUrl(existing.phone_snapshot,
        existing.message_text),
      role,
    };
  }
  const customer = (await tx.query(
    `select * from public.customers_operational
     where company_id=$1 and id=$2 and deleted_at is null`,
    [ctx.companyId, target.customerId])).rows[0] as any;
  if (!customer) {
    throw new ApiError(404, "cliente_nao_encontrado",
      "Cliente não encontrado nesta empresa.");
  }
  if (customer.anonymized_at) {
    throw new ApiError(409, "cliente_anonimizado",
      "Cliente anonimizado não recebe mensagem.");
  }
  if (input.templateKey === "aniversario"
    && !customer.marketing_consent_at) {
    throw new ApiError(409, "sem_consentimento_marketing",
      "Mensagem de aniversário exige consentimento de marketing "
      + "registrado do cliente.");
  }
  const settings = await settingsTx(tx, ctx);
  const tz = target.order?.timezone_snapshot ?? settings.timezone;
  const phone = await resolveWhatsappPhoneTx(tx, ctx,
    target.customerId, target.order);
  let text = input.customText?.trim() || null;
  if (!text) {
    const order = target.order;
    const totals = order
      ? await paymentTotalsTx(tx, ctx, order.id)
      : { netPaidCents: 0, settlementsCents: 0,
          grossPaidCents: 0, refundedCents: 0, reversedCents: 0,
          creditSettlementsCents: 0 };
    const summary = order ? summarizePayments({
      documentKind: order.document_kind, status: order.status,
      totalCents: toCents(String(order.total_amount)),
      depositRequiredCents:
        toCents(String(order.deposit_required_amount)),
      totals,
    }) : null;
    try {
      text = renderMessageTemplate(input.templateKey,
        settings.messageTemplates ?? {}, {
          nome: order?.customer_snapshot?.name ?? customer.name,
          numero: order ? orderLabelOf(order) : "",
          total: order
            ? formatBrl(toCents(String(order.total_amount))) : "",
          sinal: summary
            ? formatBrl(summary.depositPendingCents > 0
              ? summary.depositPendingCents
              : toCents(String(order.deposit_required_amount)))
            : "",
          saldo: summary ? formatBrl(summary.balanceCents) : "",
          data: formatDateTimeTz(order?.scheduled_start_at, tz),
          validade: formatDateTz(order?.valid_until, tz),
        });
    } catch (e) {
      if (e instanceof MessageTemplateError) {
        throw new ApiError(400, e.code, e.message);
      }
      throw e;
    }
  }
  const row = (await tx.query(
    `insert into public.customer_message_log(
       company_id, customer_id, sales_order_id, template_key,
       message_text, phone_snapshot, idempotency_key, payload_hash,
       created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [ctx.companyId, target.customerId, target.order?.id ?? null,
      input.templateKey, text, phone, input.idempotencyKey, hash,
      ctx.userId])).rows[0] as any;
  if (target.order) {
    await insertEventTx(tx, ctx, target.order.id, "mensagem_preparada",
      target.order.status, target.order.status, {
        summary: { messageId: row.id, templateKey: input.templateKey,
          state: "preparada" },
      });
  }
  // Auditoria sem texto nem telefone.
  await audit(tx, ctx, "prepare", "customer_message_log", row.id, {
    templateKey: input.templateKey,
    salesOrderId: target.order?.id ?? null,
  });
  void now;
  return {
    message: shapeMessage(row), replayed: false,
    whatsappUrl: whatsappUrl(phone, text), role,
  };
}

export async function prepareOrderMessage(
  db: Database, ctx: Ctx, orderId: string,
  input: SalesMessagePrepareInput, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      await expireQuotesTx(tx, ctx, now, orderId);
      const order = await requireOrderTx(tx, ctx, orderId);
      return prepareMessageTx(tx, ctx, role, input,
        { customerId: order.customer_id, order }, now);
    });
  } catch (e) { mapSalesDbError(e); }
}

export async function prepareCustomerMessage(
  db: Database, ctx: Ctx, customerId: string,
  input: SalesMessagePrepareInput, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      return prepareMessageTx(tx, ctx, role, input,
        { customerId, order: null }, now);
    });
  } catch (e) { mapSalesDbError(e); }
}

/**
 * Avança o estado do registro manual. Abrir o link não prova envio;
 * "marcada_enviada" é confirmação da pessoa, nunca automação.
 */
export async function updateMessageState(
  db: Database, ctx: Ctx, messageId: string, state: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const row = (await tx.query(
        `select * from public.customer_message_log
         where company_id=$1 and id=$2`,
        [ctx.companyId, messageId])).rows[0] as any;
      if (!row) {
        throw new ApiError(404, "mensagem_nao_encontrada",
          "Mensagem não encontrada nesta empresa.");
      }
      if (row.state === state) {
        return { message: shapeMessage(row), replayed: true, role };
      }
      const allowed = (row.state === "preparada"
          && ["aberta_no_whatsapp", "marcada_enviada"].includes(state))
        || (row.state === "aberta_no_whatsapp"
          && state === "marcada_enviada");
      if (!allowed) {
        throw new ApiError(409, "transicao_invalida",
          `Mensagem em ${row.state} não volta para ${state}.`);
      }
      const updated = (await tx.query(
        `update public.customer_message_log set state=$3,
           opened_at = case when $3='aberta_no_whatsapp'
             then coalesce(opened_at, now()) else opened_at end,
           marked_sent_at = case when $3='marcada_enviada'
             then now() else marked_sent_at end,
           marked_sent_by = case when $3='marcada_enviada'
             then $4 else marked_sent_by end
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, messageId, state, ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "update", "customer_message_log", messageId,
        { state });
      return { message: shapeMessage(updated), replayed: false, role };
    });
  } catch (e) { mapSalesDbError(e); }
}
