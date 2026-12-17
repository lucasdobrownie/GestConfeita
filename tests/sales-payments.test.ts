import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../lib/db/client";
import {
  createSalesOrder, getSalesOrder, listSalesOrders,
  transitionSalesOrder, updateSalesOrder,
} from "../lib/repositories/sales";
import {
  addSalesAttachment, deleteSalesAttachment, getSalesAttachmentFile,
  prepareCustomerMessage, prepareOrderMessage,
  registerSalesPayment, updateMessageState,
} from "../lib/repositories/sales-payments";
import {
  getSalesAgenda, listNotifications, markAllNotificationsRead,
  markNotificationRead,
} from "../lib/repositories/sales-notifications";
import {
  getCustomer, saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  customerSchema, parseOrThrow, salesMessagePrepareSchema,
  salesOrderSchema, salesPaymentSchema, salesTransitionSchema,
} from "../lib/validation";
import {
  computePaymentTotals, summarizePayments,
} from "../lib/domain/sales-payments";
import {
  renderMessageTemplate, whatsappUrl,
} from "../lib/domain/sales-messages";
import {
  sniffAttachment, validateAttachment,
} from "../lib/storage/attachments";

// Fase 5, etapa 3 — pagamentos imutáveis/idempotentes (sinal, saldo,
// estorno, reembolso, retenção, crédito), comprovantes/anexos
// privados, agenda/filas, notificações deduplicadas, mensagens de
// WhatsApp apenas preparadas, RLS e papéis.

process.env.GESTCONFEITA_SEED_DEV = "0";
const storageDir = mkdtempSync(join(tmpdir(), "gestconfeita-anexos-"));
process.env.GESTCONFEITA_STORAGE_DIR = storageDir;

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const admin = { userId: adminA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
// 16/12/2026 12:00 em Recife (UTC-3).
const T0 = new Date("2026-12-16T15:00:00.000Z");

let db: Database;
let seq = 0;
let customerId = "";
const key = (label: string) => `${label}-${++seq}-idempotente`;
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};
const pay = (extra: any) => parseOrThrow(salesPaymentSchema, {
  kind: "sinal", method: "pix", idempotencyKey: key("pay"), ...extra,
});
const transition = (extra: any) =>
  parseOrThrow(salesTransitionSchema, extra);

/** Pedido rápido de R$ 200 com sinal de 50% (R$ 100). */
async function quickOrder(extra: any = {}) {
  return createSalesOrder(db, member, parseOrThrow(salesOrderSchema, {
    mode: "pedido_rapido", customerId,
    items: [{ clientKey: "bolo", itemKind: "personalizado",
      name: "Bolo", description: "Bolo de teste", quantity: 1,
      unitPrice: 200 }],
    scheduledStartAt: "2026-12-20T17:00:00.000Z",
    ...extra,
  }), { now: T0 });
}

const pngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
const pdfBytes = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n");

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-pagamentos'),
      ('${B}','Empresa B','empresa-b-pagamentos');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
      -- Matriz (Etapa 1): member destes testes é operador com
    -- liberação comercial/financeira expressa; sem liberação a
    -- leitura sensível é coberta em security-matrix.test.ts.
    insert into public.analytics_settings(company_id,
      member_commercial, member_financial)
      values ('${A}', true, true);
`);
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0, defaultDeliveryFee: 0,
    discountLimitPct: 10, allowConfirmWithShortage: false,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });
  const customer = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Maria Pagamentos",
      birthdayMonth: 12, birthdayDay: 18,
      contacts: [{ kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true }],
      addresses: [{ label: "Casa", street: "Rua A", number: "1",
        city: "Recife", state: "PE", isDefault: true }],
    }));
  customerId = customer.id;
});
after(async () => {
  await db.close();
  rmSync(storageDir, { recursive: true, force: true });
});

test("domínio: contabilidade em centavos e status derivado", () => {
  const totals = computePaymentTotals([
    { kind: "sinal", amount: "100.00" },
    { kind: "parcial", amount: "50.25" },
    { kind: "estorno", amount: "10.00", reversalOfKind: "parcial" },
    { kind: "reembolso", amount: "20.00" },
  ]);
  assert.equal(totals.netPaidCents, 12025);
  assert.equal(totals.grossPaidCents, 14025);
  assert.equal(totals.refundedCents, 2000);
  const summary = summarizePayments({
    documentKind: "encomenda", status: "aguardando_sinal",
    totalCents: 20000, depositRequiredCents: 10000, totals,
  });
  assert.equal(summary.paymentStatus, "parcial");
  assert.equal(summary.balanceCents, 7975);
  assert.equal(summary.depositPendingCents, 0);
  assert.equal(summary.depositCovered, true);
  // Mensagem: variável desconhecida é erro; link é manual.
  assert.throws(() => renderMessageTemplate("sinal_pendente",
    { sinal_pendente: "Oi {foo}" }, {}),
  (e: any) => e.code === "modelo_mensagem_variavel_invalida");
  assert.match(whatsappUrl("5581999998888", "olá mundo"),
    /^https:\/\/wa\.me\/5581999998888\?text=/);
  // Anexo: conteúdo manda, não o tipo declarado.
  assert.equal(sniffAttachment(pdfBytes), "application/pdf");
  assert.equal(sniffAttachment(pngBytes), "image/png");
  assert.throws(() => validateAttachment(pdfBytes, "image/png"),
    (e: any) => e.code === "anexo_tipo_invalido");
  assert.throws(() => validateAttachment(
    new TextEncoder().encode("%PDF-1.4 sem fim"), "application/pdf"),
  (e: any) => e.code === "anexo_tipo_invalido");
});

test("sinal parcial não confirma; sinal suficiente confirma; retry não duplica", async () => {
  const order = await quickOrder();
  assert.equal(order.status, "aguardando_sinal");
  assert.equal(order.depositPendingAmount, 100);
  assert.equal(order.balanceAmount, 200);
  assert.equal(order.paymentStatus, "sem_pagamento");

  const partialKey = key("sinal-parcial");
  const partial = await registerSalesPayment(db, member, order.id,
    pay({ amount: 40, idempotencyKey: partialKey,
      externalReference: "pix-001" }), null, { now: T0 });
  assert.equal(partial.order.status, "aguardando_sinal");
  assert.equal(partial.order.paidAmount, 40);
  assert.equal(partial.order.depositPendingAmount, 60);
  assert.equal(partial.order.balanceAmount, 160);
  assert.equal(partial.order.paymentStatus, "parcial");

  // Retry idêntico devolve o lançamento; conteúdo divergente conflita;
  // mesma referência externa com outra chave também não duplica.
  const replay = await registerSalesPayment(db, member, order.id,
    pay({ amount: 40, idempotencyKey: partialKey,
      externalReference: "pix-001" }), null, { now: T0 });
  assert.equal(replay.replayed, true);
  assert.equal(replay.payment.id, partial.payment.id);
  assert.equal(replay.order.paidAmount, 40);
  await rejects(registerSalesPayment(db, member, order.id,
    pay({ amount: 41, idempotencyKey: partialKey }), null,
    { now: T0 }), "chave_idempotencia_reutilizada");
  await rejects(registerSalesPayment(db, member, order.id,
    pay({ amount: 40, externalReference: "pix-001" }), null,
    { now: T0 }), "referencia_externa_duplicada");

  // Confirmar ainda não: sinal pendente de R$ 60.
  await rejects(transitionSalesOrder(db, member, order.id,
    transition({ action: "confirmar" }), { now: T0 }),
  "sinal_pendente");

  const rest = await registerSalesPayment(db, member, order.id,
    pay({ amount: 60 }), null, { now: T0 });
  assert.equal(rest.order.status, "confirmado"); // sinal real confirma
  assert.equal(rest.order.depositPendingAmount, 0);
  assert.equal(rest.order.balanceAmount, 100);
  const events = rest.order.events.map((e: any) => e.eventType);
  assert.ok(events.includes("pagamento_registrado"));
  assert.equal(rest.order.events.at(-1).summary.autoConfirmed, true);

  // Saldo: acima do saldo bloqueia; exato quita e entrega libera.
  await rejects(registerSalesPayment(db, member, order.id,
    pay({ kind: "saldo", amount: 100.01 }), null, { now: T0 }),
  "pagamento_maior_que_saldo");
  const settled = await registerSalesPayment(db, member, order.id,
    pay({ kind: "saldo", amount: 100, method: "dinheiro" }), null,
    { now: T0 });
  assert.equal(settled.order.paymentStatus, "pago");
  assert.equal(settled.order.balanceAmount, 0);
  await completeProductionForSalesOrder(db, member, order.id,
    { now: T0 });
  await transitionSalesOrder(db, member, order.id,
    transition({ action: "pronto" }), { now: T0 });
  const delivered = await transitionSalesOrder(db, member, order.id,
    transition({ action: "entregar" }), { now: T0 });
  assert.equal(delivered.status, "entregue");
  assert.equal(delivered.balanceAmount, 0);
});

test("estorno descobre o sinal e volta a aguardar; imutável no banco", async () => {
  const order = await quickOrder();
  const deposit = await registerSalesPayment(db, member, order.id,
    pay({ amount: 100 }), null, { now: T0 });
  assert.equal(deposit.order.status, "confirmado");

  // Estorno é owner/admin com motivo; member não estorna.
  await rejects(registerSalesPayment(db, member, order.id,
    pay({ kind: "estorno", amount: 30,
      reversalOfId: deposit.payment.id,
      reversalReason: "pix de outra pessoa" }), null, { now: T0 }),
  "requer_administrador");
  const reversed = await registerSalesPayment(db, admin, order.id,
    pay({ kind: "estorno", amount: 30,
      reversalOfId: deposit.payment.id,
      reversalReason: "pix lançado em duplicidade" }), null,
    { now: T0 });
  assert.equal(reversed.order.status, "aguardando_sinal");
  assert.equal(reversed.order.paidAmount, 70);
  assert.equal(reversed.order.depositPendingAmount, 30);
  assert.equal(reversed.order.events.at(-1).eventType,
    "pagamento_estornado");
  // Estornar além do original não entra.
  await rejects(registerSalesPayment(db, admin, order.id,
    pay({ kind: "estorno", amount: 80,
      reversalOfId: deposit.payment.id, reversalReason: "de novo" }),
    null, { now: T0 }), "estorno_invalido");
  // Lançamento não se edita nem apaga, nem por SQL direto.
  await assert.rejects(db.adminExec(
    `update public.sales_order_payments set amount=1
     where id='${deposit.payment.id}'`), /registro_imutavel/);
  await assert.rejects(db.adminExec(
    `delete from public.sales_order_payments
     where id='${deposit.payment.id}'`), /registro_imutavel/);
  // Repagar o que faltou confirma de novo.
  const repaid = await registerSalesPayment(db, member, order.id,
    pay({ kind: "parcial", amount: 30 }), null, { now: T0 });
  assert.equal(repaid.order.status, "confirmado");
  assert.equal(repaid.order.paidAmount, 100);
});

test("cancelar com sinal: reembolso pendente, retenção e reembolso encerram", async () => {
  const order = await quickOrder();
  await registerSalesPayment(db, member, order.id, pay({ amount: 100 }),
    null, { now: T0 });
  // Member não cancela com sinal pago; admin com observação sim.
  await rejects(transitionSalesOrder(db, member, order.id,
    transition({ action: "cancelar",
      cancellationReasonCode: "cliente_desistiu",
      reason: "desistiu" }), { now: T0 }), "requer_administrador");
  const cancelled = await transitionSalesOrder(db, admin, order.id,
    transition({ action: "cancelar",
      cancellationReasonCode: "cliente_desistiu",
      reason: "desistiu; reter 30 e devolver 70" }), { now: T0 });
  assert.equal(cancelled.status, "cancelado");
  assert.equal(cancelled.paymentStatus, "reembolso_pendente");
  assert.equal(cancelled.refundPendingAmount, 100);
  assert.equal(cancelled.balanceAmount, 0);
  assert.equal(cancelled.paidAmount, 100); // pagamento não some

  // Cancelada não recebe pagamento novo.
  await rejects(registerSalesPayment(db, member, order.id,
    pay({ kind: "parcial", amount: 10 }), null, { now: T0 }),
  "pagamento_encomenda_cancelada");
  // Reembolso acima do pendente não entra; retenção + reembolso fecha.
  await rejects(registerSalesPayment(db, admin, order.id,
    pay({ kind: "reembolso", amount: 101, reversalReason: "devolver" }),
    null, { now: T0 }), "valor_maior_que_pendente");
  const retained = await registerSalesPayment(db, admin, order.id,
    pay({ kind: "retencao", amount: 30, method: "outro",
      reversalReason: "retenção combinada de 30" }), null, { now: T0 });
  assert.equal(retained.order.refundPendingAmount, 70);
  assert.equal(retained.order.paymentStatus, "reembolso_pendente");
  const refunded = await registerSalesPayment(db, admin, order.id,
    pay({ kind: "reembolso", amount: 70,
      reversalReason: "devolução via Pix" }), null, { now: T0 });
  assert.equal(refunded.order.refundPendingAmount, 0);
  assert.equal(refunded.order.paymentStatus, "reembolsado");
  assert.equal(refunded.order.paidAmount, 30);
  assert.equal(refunded.order.refundedAmount, 70);

  // Crédito do cliente como acerto de cancelamento.
  const order2 = await quickOrder();
  await registerSalesPayment(db, member, order2.id, pay({ amount: 100 }),
    null, { now: T0 });
  await transitionSalesOrder(db, admin, order2.id,
    transition({ action: "cancelar",
      cancellationReasonCode: "data_inviavel",
      reason: "data inviável; vira crédito" }), { now: T0 });
  const credit = await registerSalesPayment(db, admin, order2.id,
    pay({ kind: "credito", amount: 100, method: "outro",
      reversalReason: "crédito para próxima encomenda" }), null,
    { now: T0 });
  assert.equal(credit.order.paymentStatus, "credito_cliente");
  assert.equal(credit.order.refundPendingAmount, 0);

  // Histórico do cliente desconta pagamentos e mostra pendências.
  const customer = await getCustomer(db, owner, customerId);
  assert.ok(customer.history.totalPaid >= 200);
  assert.equal(customer.history.refundPending, 0);
});

test("crédito acima do saldo só owner/admin com motivo; entrega com saldo real", async () => {
  const order = await quickOrder();
  await registerSalesPayment(db, member, order.id, pay({ amount: 100 }),
    null, { now: T0 });
  // Excedente sem crédito explícito bloqueia; member não autoriza.
  await rejects(registerSalesPayment(db, member, order.id,
    pay({ kind: "saldo", amount: 150, isCustomerCredit: true,
      creditReason: "pagou a mais" }), null, { now: T0 }),
  "requer_administrador");
  const over = await registerSalesPayment(db, admin, order.id,
    pay({ kind: "saldo", amount: 150, isCustomerCredit: true,
      creditReason: "cliente pagou a mais e deixou de crédito" }),
    null, { now: T0 });
  assert.equal(over.order.paymentStatus, "credito_cliente");
  assert.equal(over.order.creditAmount, 50);
  assert.equal(over.order.balanceAmount, 0);

  // Entrega com saldo: política desligada bloqueia mesmo admin.
  const order2 = await quickOrder();
  await registerSalesPayment(db, member, order2.id, pay({ amount: 100 }),
    null, { now: T0 });
  await completeProductionForSalesOrder(db, member, order2.id,
    { now: T0 });
  await transitionSalesOrder(db, member, order2.id,
    transition({ action: "pronto" }), { now: T0 });
  await rejects(transitionSalesOrder(db, admin, order2.id,
    transition({ action: "entregar",
      deliveryOverrideReason: "combinado" }), { now: T0 }),
  "saldo_pendente");
  await registerSalesPayment(db, member, order2.id,
    pay({ kind: "saldo", amount: 100 }), null, { now: T0 });
  const delivered = await transitionSalesOrder(db, member, order2.id,
    transition({ action: "entregar" }), { now: T0 });
  assert.equal(delivered.status, "entregue");
  assert.equal(delivered.paymentStatus, "pago");
});

test("comprovante e referência privados: conteúdo, dono, leitura e exclusão", async () => {
  const order = await quickOrder();
  // Pagamento com comprovante PDF junto (multipart no repositório).
  const withProof = await registerSalesPayment(db, member, order.id,
    pay({ amount: 100 }), {
      bytes: pdfBytes, declaredType: "application/pdf",
      originalName: "../comprovante pix.pdf",
    }, { now: T0 });
  assert.ok(withProof.payment.proofAttachmentId);
  const proof = withProof.order.attachments.find(
    (a: any) => a.id === withProof.payment.proofAttachmentId);
  assert.equal(proof.purpose, "comprovante");
  assert.equal(proof.mimeType, "application/pdf");
  assert.equal(proof.originalName, "comprovante pix.pdf");
  assert.match(proof.sha256, /^[0-9a-f]{64}$/);

  // Referência no item e no documento.
  const itemId = withProof.order.items[0].id;
  const reference = await addSalesAttachment(db, member,
    { orderId: order.id, itemId }, {
      purpose: "referencia", bytes: pngBytes,
      declaredType: "image/png", originalName: "referencia.png",
    });
  assert.equal(reference.attachment.salesOrderItemId, itemId);
  // Tipo declarado divergente do conteúdo é recusado.
  await rejects(addSalesAttachment(db, member, { orderId: order.id }, {
    purpose: "referencia", bytes: pdfBytes,
    declaredType: "image/png", originalName: "falso.png",
  }), "anexo_tipo_invalido");
  await rejects(addSalesAttachment(db, member, { orderId: order.id }, {
    purpose: "referencia",
    bytes: new TextEncoder().encode("texto puro"),
    declaredType: "image/png", originalName: "x.png",
  }), "anexo_tipo_invalido");
  // Viewer não anexa; outra empresa não lê nem por ID direto.
  await rejects(addSalesAttachment(db, viewer, { orderId: order.id }, {
    purpose: "referencia", bytes: pngBytes,
    declaredType: "image/png", originalName: "v.png",
  }), "somente_leitura");
  await rejects(getSalesAttachmentFile(db, ctxB, proof.id),
    "anexo_nao_encontrado");
  const seenByB = await db.queryAs(ownerB,
    `select id from public.sales_attachments where id=$1`, [proof.id]);
  assert.equal(seenByB.rows.length, 0);
  // Matriz: viewer não baixa anexo; member liberado baixa.
  await rejects(getSalesAttachmentFile(db, viewer, proof.id),
    "anexo_financeiro_restrito");
  const file = await getSalesAttachmentFile(db, member, proof.id);
  assert.equal(file.mimeType, "application/pdf");
  assert.ok(file.bytes.length > 0);
  // Excluir comprovante é owner/admin; referência, quem enviou pode.
  await rejects(deleteSalesAttachment(db, member, proof.id),
    "requer_administrador");
  const deletedRef = await deleteSalesAttachment(
    db, member, reference.attachment.id, "referência trocada");
  assert.equal(deletedRef.ok, true);
  await rejects(getSalesAttachmentFile(db, owner,
    reference.attachment.id), "anexo_nao_encontrado");
  const detail = await getSalesOrder(db, owner, order.id, { now: T0 });
  assert.ok(!detail.attachments.some(
    (a: any) => a.id === reference.attachment.id));
  assert.ok(detail.events.some(
    (e: any) => e.eventType === "anexo_excluido"));
});

test("agenda, filas e notificações deduplicadas", async () => {
  // Encomenda de hoje (16/12) aguardando sinal + orçamento vencendo.
  const today = await quickOrder({
    scheduledStartAt: "2026-12-16T20:00:00.000Z",
    scheduledEndAt: "2026-12-16T21:00:00.000Z",
  });
  const overdue = await quickOrder({
    scheduledStartAt: "2026-12-15T17:00:00.000Z",
    scheduledEndAt: "2026-12-15T18:00:00.000Z",
  });
  const quote = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      customerId, validityDays: 1,
      items: [{ clientKey: "b", itemKind: "personalizado",
        name: "Bolo", description: "Bolo", quantity: 1,
        unitPrice: 100 }],
    }), { now: T0 });
  await transitionSalesOrder(db, member, quote.id,
    transition({ action: "emitir" }), { now: T0 });

  const agenda = await getSalesAgenda(db, member, {}, { now: T0 });
  assert.equal(agenda.timezone, "America/Recife");
  assert.equal(agenda.today, "2026-12-16");
  assert.equal(agenda.days.length, 7);
  assert.ok(agenda.days[0].items.some((i: any) => i.id === today.id));
  assert.ok(agenda.queues.hoje.some((i: any) => i.id === today.id));
  assert.ok(agenda.queues.atrasadas.some((i: any) => i.id === overdue.id));
  assert.ok(agenda.queues.aguardandoSinal.some(
    (i: any) => i.id === today.id));
  assert.ok(agenda.queues.orcamentosVencendo.some(
    (i: any) => i.id === quote.id));
  // Aniversário em 18/12: dentro da janela de 7 dias.
  assert.ok(agenda.queues.aniversarios.some(
    (a: any) => a.customerId === customerId && a.inDays === 2));

  const first = await listNotifications(db, member,
    { page: 1, pageSize: 100 }, { now: T0 });
  const types = first.items.map((n: any) => n.type);
  for (const expected of ["sinal_pendente", "entrega_hoje",
    "entrega_atrasada", "orcamento_vencendo", "aniversario_cliente"]) {
    assert.ok(types.includes(expected), `faltou ${expected}`);
  }
  // Sincronizar de novo não duplica.
  const second = await listNotifications(db, member,
    { page: 1, pageSize: 100 }, { now: T0 });
  assert.equal(second.total, first.total);
  const sinalHoje = first.items.filter((n: any) =>
    n.type === "sinal_pendente" && n.salesOrderId === today.id);
  assert.equal(sinalHoje.length, 1);

  // Marcar lida; pagar o sinal resolve a notificação.
  const marked = await markNotificationRead(db, member, sinalHoje[0].id);
  assert.ok(marked.notification.readAt);
  await registerSalesPayment(db, member, today.id, pay({ amount: 100 }),
    null, { now: T0 });
  const after = await listNotifications(db, member,
    { page: 1, pageSize: 100 }, { now: T0 });
  assert.ok(!after.items.some((n: any) =>
    n.type === "sinal_pendente" && n.salesOrderId === today.id));
  // Viewer lê, não marca; outra empresa não vê nada.
  await rejects(markNotificationRead(db, viewer, sinalHoje[0].id),
    "somente_leitura");
  const listB = await listNotifications(db, ctxB,
    { page: 1, pageSize: 100 }, { now: T0 });
  assert.equal(listB.total, 0);
  const all = await markAllNotificationsRead(db, member);
  assert.ok(all.marked >= 0);
  const unread = await listNotifications(db, member,
    { unreadOnly: true, page: 1, pageSize: 100 }, { now: T0 });
  assert.equal(unread.unreadCount, 0);
});

test("mensagem preparada com link manual, estados e consentimento", async () => {
  const order = await quickOrder();
  const messageKey = key("msg-sinal");
  const prepared = await prepareOrderMessage(db, member, order.id,
    parseOrThrow(salesMessagePrepareSchema, {
      templateKey: "sinal_pendente", idempotencyKey: messageKey,
    }), { now: T0 });
  assert.equal(prepared.message.state, "preparada");
  assert.match(prepared.message.text, /Maria Pagamentos/);
  assert.match(prepared.message.text, /R\$\s?100,00/);
  assert.match(prepared.whatsappUrl,
    /^https:\/\/wa\.me\/5581999998888\?text=/);
  // Retry não duplica o registro.
  const replay = await prepareOrderMessage(db, member, order.id,
    parseOrThrow(salesMessagePrepareSchema, {
      templateKey: "sinal_pendente", idempotencyKey: messageKey,
    }), { now: T0 });
  assert.equal(replay.replayed, true);
  assert.equal(replay.message.id, prepared.message.id);
  const opened = await updateMessageState(
    db, member, prepared.message.id, "aberta_no_whatsapp");
  assert.equal(opened.message.state, "aberta_no_whatsapp");
  assert.ok(opened.message.openedAt);
  assert.equal(opened.message.markedSentAt, null); // abrir não é enviar
  const sent = await updateMessageState(
    db, member, prepared.message.id, "marcada_enviada");
  assert.equal(sent.message.state, "marcada_enviada");
  assert.ok(sent.message.markedSentAt);
  await rejects(updateMessageState(
    db, member, prepared.message.id, "aberta_no_whatsapp"),
  "transicao_invalida");

  // Aniversário exige consentimento de marketing.
  await rejects(prepareCustomerMessage(db, member, customerId,
    parseOrThrow(salesMessagePrepareSchema, {
      templateKey: "aniversario", idempotencyKey: key("msg-aniv"),
    }), { now: T0 }), "sem_consentimento_marketing");
  // Outra empresa não prepara mensagem da encomenda alheia.
  await rejects(prepareOrderMessage(db, ctxB, order.id,
    parseOrThrow(salesMessagePrepareSchema, {
      templateKey: "sinal_pendente", idempotencyKey: key("msg-b"),
    }), { now: T0 }), "nao_encontrado");
  const detail = await getSalesOrder(db, owner, order.id, { now: T0 });
  assert.equal(detail.messages.length, 1);
  assert.ok(detail.events.some(
    (e: any) => e.eventType === "mensagem_preparada"));
});

test("RLS e papéis: pagamentos/anexos/mensagens isolados por empresa", async () => {
  const order = await quickOrder();
  const deposit = await registerSalesPayment(db, member, order.id,
    pay({ amount: 50 }), null, { now: T0 });
  // Outra empresa: não lê, não paga, não lista por ID direto.
  await rejects(getSalesOrder(db, ctxB, order.id, { now: T0 }),
    "nao_encontrado");
  await rejects(registerSalesPayment(db, ctxB, order.id,
    pay({ amount: 10 }), null, { now: T0 }), "nao_encontrado");
  for (const table of ["sales_order_payments", "sales_attachments",
    "customer_message_log", "internal_notifications"]) {
    const seen = await db.queryAs(ownerB,
      `select id from public.${table} where company_id=$1`, [A]);
    assert.equal(seen.rows.length, 0, table);
  }
  // Inserir pagamento na empresa A sendo da B viola a RLS.
  await assert.rejects(db.asUser(ownerB, async (tx) => {
    await tx.query(
      `insert into public.sales_order_payments(
         company_id, sales_order_id, kind, amount, method,
         idempotency_key, payload_hash, created_by)
       values ($1,$2,'sinal',10,'pix','chave-rls-123','hash',$3)`,
      [A, order.id, ownerB]);
  }), /row-level security|vinculo_invalido/i);
  // Viewer resumido sem valores, não registra pagamento.
  const seen = await getSalesOrder(db, viewer, order.id, { now: T0 });
  assert.equal(seen.paidAmount, undefined);
  await rejects(registerSalesPayment(db, viewer, order.id,
    pay({ amount: 10 }), null, { now: T0 }), "somente_leitura");
  // Filtros de saldo/sinal na lista.
  const balance = await listSalesOrders(db, owner,
    { q: "", page: 1, pageSize: 100, kind: "encomenda",
      balanceOnly: true }, { now: T0 });
  assert.ok(balance.items.some((o: any) => o.id === order.id));
  assert.ok(balance.items.every((o: any) => o.balanceAmount > 0));
  const depositPending = await listSalesOrders(db, owner,
    { q: "", page: 1, pageSize: 100, depositPendingOnly: true },
    { now: T0 });
  assert.ok(depositPending.items.every(
    (o: any) => o.depositPendingAmount > 0));
  assert.ok(deposit.payment.id);
});

test("edição com pagamentos: sinal coberto confirma, descoberto volta", async () => {
  const order = await quickOrder();
  await registerSalesPayment(db, member, order.id, pay({ amount: 60 }),
    null, { now: T0 });
  // Admin reduz o sinal exigido para o já pago: confirma na edição.
  const edited = await updateSalesOrder(db, admin, order.id,
    parseOrThrow(salesOrderSchema, {
      customerId, depositRequiredAmount: 60,
      scheduledStartAt: "2026-12-20T17:00:00.000Z",
      items: [{ clientKey: "bolo", itemKind: "personalizado",
        name: "Bolo", description: "Bolo de teste", quantity: 1,
        unitPrice: 200, id: order.items[0].id }],
    }), { now: T0 });
  assert.equal(edited.status, "confirmado");
  assert.equal(edited.events.at(-1).summary.autoConfirmed, true);
  // Admin aumenta total e sinal além do pago: volta a aguardar sinal.
  const grown = await updateSalesOrder(db, admin, order.id,
    parseOrThrow(salesOrderSchema, {
      customerId, depositRequiredPct: 50,
      scheduledStartAt: "2026-12-20T17:00:00.000Z",
      items: [{ clientKey: "bolo", itemKind: "personalizado",
        name: "Bolo", description: "Bolo de teste", quantity: 2,
        unitPrice: 200, id: order.items[0].id }],
    }), { now: T0 });
  assert.equal(grown.totalAmount, 400);
  assert.equal(grown.depositRequiredAmount, 200);
  assert.equal(grown.status, "aguardando_sinal");
  assert.equal(grown.depositPendingAmount, 140);
  assert.equal(grown.balanceAmount, 340);
});

test("pagamento em orçamento, anexo grande e contato sem permissão", async () => {
  const quote = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      customerId,
      items: [{ clientKey: "b", itemKind: "personalizado",
        name: "Bolo", description: "Bolo", quantity: 1,
        unitPrice: 100 }],
    }), { now: T0 });
  await rejects(registerSalesPayment(db, member, quote.id,
    pay({ amount: 50 }), null, { now: T0 }),
  "pagamento_documento_invalido");
  assert.throws(() => validateAttachment(
    new Uint8Array(10 * 1024 * 1024 + 1), "application/pdf"),
  (e: any) => e.code === "anexo_tamanho_invalido");

  const silent = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Sem Mensagem",
      contacts: [{ kind: "whatsapp", value: "81977776666",
        isPrimary: true, canMessage: false }],
    }));
  const order = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId: silent.id,
      items: [{ clientKey: "b", itemKind: "personalizado",
        name: "Bolo", description: "Bolo", quantity: 1,
        unitPrice: 100 }],
    }), { now: T0 });
  await rejects(prepareOrderMessage(db, member, order.id,
    parseOrThrow(salesMessagePrepareSchema, {
      templateKey: "sinal_pendente", idempotencyKey: key("msg-sem"),
    }), { now: T0 }), "contato_sem_permissao");
});
