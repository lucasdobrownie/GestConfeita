import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../lib/db/client";
import {
  saveStorefrontAddonGroup, saveStorefrontAddonOption,
  saveStorefrontHour, saveStorefrontProductPublication,
  saveStorefrontSettings, saveStorefrontVariantPublication,
  setStorefrontProductAddonGroups, saveStorefrontZone,
} from "../lib/repositories/storefront";
import { saveStorefrontCoupon }
  from "../lib/repositories/storefront-coupons";
import {
  checkoutStorefrontOrder, createStorefrontQuote,
  getStorefrontTracking,
} from "../lib/repositories/storefront-checkout";
import {
  cancelStorefrontOrderByCustomer,
  cancelStorefrontOrderInternal, declareStorefrontPayment,
  expireStorefrontOrders, extendStorefrontDeadline,
  getStorefrontShare, getStorefrontTrackingWithPayment,
  listStorefrontOrderQueue, rejectStorefrontProof,
  revokeStorefrontTrackingToken, rotateStorefrontTrackingToken,
  uploadStorefrontProof, verifyStorefrontPayment,
} from "../lib/repositories/storefront-orders";
import { getPublicCatalog }
  from "../lib/repositories/storefront-public";
import {
  buildShareMessage, depositExpired,
  notConfiguredPaymentGateway, paymentGatewayStatus,
  proofRejectionDeadline,
} from "../lib/domain/storefront";

// Fase 9, etapa 3 — Pix manual, expiração, cancelamento e
// compartilhamento (plano §3.4/§3.5). Relógio fixo; prazo do
// sinal de 60 minutos a partir do checkout.

process.env.GESTCONFEITA_SEED_DEV = "0";
process.env.GESTCONFEITA_STORAGE_DIR =
  mkdtempSync(join(tmpdir(), "gestconfeita-loja-pix-"));
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
const SLUG = "loja-pix";
const NOW = new Date("2027-06-16T15:00:00.000Z");
const WINDOW = "2027-06-17T17:00:00.000Z";
const ADDRESS = {
  zipCode: "50010-000", street: "Rua de Teste", number: "100",
  district: "Centro", city: "Recife", state: "PE",
};
const PIX_KEY = "chave-pix-teste-1234";
const pngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const pdfBytes = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF");

let db: Database;
const ids: Record<string, any> = {};
const code = (e: any) => e?.code;
let seq = 0;
const key = (p = "tentativa") => `${p}-teste-${++seq}-00000000`;
const at = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000);

async function admin(sql: string, params: unknown[] = []) {
  return (await db.adminQuery(sql, params)).rows as any[];
}
async function insertOne(sql: string, params: unknown[]) {
  return ((await db.adminQuery(sql, params)).rows[0] as any).id;
}
async function storefrontRow(salesOrderId: string) {
  return (await admin(
    `select * from public.storefront_orders
     where company_id=$1 and sales_order_id=$2`,
    [A, salesOrderId]))[0];
}
async function salesRow(id: string) {
  return (await admin(
    `select * from public.sales_orders
     where company_id=$1 and id=$2`, [A, id]))[0];
}

async function makeOrder(over: any = {}) {
  const now = over.now ?? NOW;
  const items = over.items ?? [{ variantId: ids.vBolo,
    quantity: 2, addonOptionIds: [ids.addon] }];
  const q = await createStorefrontQuote(db, SLUG, {
    items, fulfillment: over.fulfillment ?? "entrega",
    neighborhood: "Centro",
    couponCode: over.couponCode === undefined
      ? "BEM10" : over.couponCode,
    windowStartAt: WINDOW,
  }, { now });
  assert.equal(q.canCheckout, true, JSON.stringify(q.issues));
  const result = await checkoutStorefrontOrder(db, SLUG, {
    quoteToken: q.quoteToken, idempotencyKey: key("checkout"),
    paymentMethod: over.paymentMethod ?? "pix_manual",
    customer: { name: "Maria Teste",
      whatsapp: over.whatsapp
        ?? `(81) 99999-${String(1000 + ++seq)}` },
    address: (over.fulfillment ?? "entrega") === "entrega"
      ? ADDRESS : null,
    privacyAck: true,
  }, { now });
  const so = (await admin(
    `select so.id, so.sales_order_id
     from public.storefront_orders so
     join public.sales_orders o
       on o.company_id=so.company_id and o.id=so.sales_order_id
     where so.company_id=$1 and o.order_number=$2`,
    [A, Number(result.orderLabel.split("-")[2])]))[0];
  return { result, quote: q, storefrontId: so.id,
    salesOrderId: so.sales_order_id, token: result.trackingToken };
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-pix'),
      ('${B}','Empresa B','empresa-b-pix');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${viewerA}','Leitora A'),('${ownerB}','Dono B');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
    insert into public.company_sales_settings(
      company_id, timezone, deposit_required_pct,
      deposit_min_amount, default_delivery_fee)
    values ('${A}','America/Recife',50,0,0);
    insert into public.company_production_settings(
      company_id, working_days, daily_capacity_minutes,
      lead_time_hours, delivery_buffer_minutes)
    values ('${A}', array[1,2,3,4,5,6], 10080, 24, 60);
  `);
  await saveStorefrontSettings(db, owner, {
    slug: SLUG, displayName: "Loja Pix de teste",
    isEnabled: true, pickupAddress: "Rua da Loja, 1",
    acceptsPickup: true, acceptsDelivery: true,
    acceptsPayOnPickup: true, acceptsPayOnDelivery: true,
    maxPayOnDeliveryAmount: 100,
    pixKey: PIX_KEY, pixKeyType: "aleatoria",
    pixReceiverName: "Loja Teste",
    depositPaymentDeadlineMinutes: 60,
  });
  for (let weekday = 0; weekday <= 6; weekday++)
    await saveStorefrontHour(db, owner, { weekday,
      opensAt: "08:00", closesAt: "20:00",
      allowsPickup: true, allowsDelivery: true });
  await saveStorefrontZone(db, owner, { name: "Centro",
    neighborhoods: ["Centro"], deliveryFee: 12 });
  ids.cat = await insertOne(
    `insert into public.categories(company_id,scope,name,slug)
     values ($1,'produto','Bolos','bolos') returning id`, [A]);
  ids.pBolo = await insertOne(
    `insert into public.products(
       company_id,category_id,name,slug,status,product_type,
       lead_time_hours,prep_minutes)
     values ($1,$2,'Bolo de teste','bolo-teste','ativo',
             'produzido',24,60) returning id`, [A, ids.cat]);
  ids.vBolo = await insertOne(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Grande',40) returning id`, [A, ids.pBolo]);
  await saveStorefrontProductPublication(db, owner, ids.pBolo,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, ids.vBolo,
    { isPublished: true, saleMode: "sob_encomenda" });
  const group = await saveStorefrontAddonGroup(db, owner,
    { name: "Extras", minChoices: 0, maxChoices: 2 });
  ids.addon = (await saveStorefrontAddonOption(db, owner,
    group.id, { name: "Cobertura extra", price: 5 })).id;
  await setStorefrontProductAddonGroups(db, owner, ids.pBolo,
    { groupIds: [group.id] });

  ids.pPronta = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,product_type)
     values ($1,'Doce pronto','doce-pronto','ativo','revenda')
     returning id`, [A]);
  ids.vPronta = await insertOne(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Unidade',15) returning id`, [A, ids.pPronta]);
  await saveStorefrontProductPublication(db, owner, ids.pPronta,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, ids.vPronta,
    { isPublished: true, saleMode: "pronta_entrega" });
  ids.location = await insertOne(
    `select id from public.stock_locations
     where company_id=$1 and is_default`, [A]);
  ids.stockPronta = await insertOne(
    `select id from public.stock_items
     where company_id=$1 and product_variant_id=$2`,
    [A, ids.vPronta]);
  ids.lotPronta = await insertOne(
    `insert into public.stock_lots(
       company_id,stock_item_id,location_id,lot_code,initial_qty,
       acquisition_unit_cost,status)
     values ($1,$2,$3,'LOTE-PIX',3,5,'ativo') returning id`,
    [A, ids.stockPronta, ids.location]);
  await admin(
    `insert into public.stock_lot_balances(
       company_id,lot_id,stock_item_id,location_id,
       qty_on_hand,qty_reserved) values ($1,$2,$3,$4,3,0)`,
    [A, ids.lotPronta, ids.stockPronta, ids.location]);
  await admin(
    `insert into public.stock_item_balances(
       company_id,stock_item_id,location_id,qty_on_hand,
       qty_reserved,average_unit_cost,total_value)
     values ($1,$2,$3,3,0,5,15)`,
    [A, ids.stockPronta, ids.location]);

  await saveStorefrontCoupon(db, owner, {
    code: "bem10", couponType: "percentual", value: 10,
    maxDiscountAmount: 8 });
  await saveStorefrontCoupon(db, owner, {
    code: "volta10", couponType: "percentual", value: 10,
    maxDiscountAmount: 8, restoreUseOnCancel: true });

  await saveStorefrontSettings(db, ctxB, {
    slug: "loja-pix-b", displayName: "Loja B",
    isEnabled: true, pickupAddress: "Rua B, 2",
    pixKey: "chave-pix-b-9999", pixKeyType: "aleatoria",
    pixReceiverName: "Loja B" });
});
after(async () => { await db.close(); });

test("domínio: expiração pausa com comprovante, recusa devolve " +
  "restante, gateway não configurado, mensagem de compartilhar",
  async () => {
    const base = { paymentMethod: "pix_manual",
      orderStatus: "aguardando_sinal", depositCents: 4700,
      deadlineAt: at(60), now: at(61) };
    assert.equal(depositExpired({ ...base,
      paymentState: "aguardando_pagamento",
      proofSubmittedAt: null }), true);
    assert.equal(depositExpired({ ...base,
      paymentState: "em_verificacao",
      proofSubmittedAt: null }), true);
    assert.equal(depositExpired({ ...base,
      paymentState: "comprovante_enviado",
      proofSubmittedAt: at(59) }), false);
    assert.equal(depositExpired({ ...base,
      paymentState: "comprovante_enviado",
      proofSubmittedAt: at(61) }), true);
    // Comprovante aos 50min, recusa aos 70min: restavam 10min,
    // piso de 30min a partir da recusa.
    assert.equal(proofRejectionDeadline({
      deadlineAt: at(60), proofSubmittedAt: at(50),
      now: at(70) }).getTime(), at(100).getTime());
    assert.equal(proofRejectionDeadline({
      deadlineAt: at(60), proofSubmittedAt: at(10),
      now: at(70) }).getTime(), at(120).getTime());
    const gw = await notConfiguredPaymentGateway.createCharge({
      companyId: A, salesOrderId: A, amountCents: 100,
      method: "pix", idempotencyKey: "x".repeat(16) });
    assert.equal(gw.configured, false);
    assert.equal(paymentGatewayStatus().configured, false);
    const share = buildShareMessage({
      storeName: "Loja", productTitle: "Bolo",
      priceLabel: "R$ 40,00", url: "https://exemplo/loja" });
    assert.match(share.text, /Bolo — R\$ 40,00/);
    assert.match(share.whatsappUrl, /^https:\/\/wa\.me\/\?text=/);
  });

test("Pix só no pedido/token: fora do catálogo/cotação, outra " +
  "loja e token errado não veem; member máscara, viewer sem fila",
  async () => {
    const order = await makeOrder();
    ids.order1 = order.salesOrderId;
    ids.storefront1 = order.storefrontId;
    ids.token1 = order.token;
    assert.equal(order.result.pix.key, PIX_KEY);
    assert.equal(order.result.pix.amount, 47);
    assert.equal(order.result.pix.receiverName, "Loja Teste");

    const catalog = await getPublicCatalog(db, SLUG, {});
    assert.equal(JSON.stringify(catalog).includes(PIX_KEY), false);
    assert.equal(JSON.stringify(order.quote).includes(PIX_KEY),
      false);
    const share = await getStorefrontShare(db, SLUG, {},
      { baseUrl: "http://localhost:3000" });
    assert.equal(JSON.stringify(share).includes(PIX_KEY), false);

    const tracking = await getStorefrontTracking(
      db, SLUG, order.token, { now: NOW });
    assert.equal(tracking.pix?.key, PIX_KEY);
    assert.equal(tracking.pix?.amount, 47);
    assert.equal(tracking.canDeclareOrUploadProof, true);
    assert.equal(tracking.canCancel, true);
    await assert.rejects(getStorefrontTracking(
      db, SLUG, "token-errado-0000000000", { now: NOW }),
      (e: any) => code(e) === "acompanhamento_nao_encontrado");
    await assert.rejects(getStorefrontTracking(
      db, "loja-pix-b", order.token, { now: NOW }),
      (e: any) => code(e) === "acompanhamento_nao_encontrado");

    const queueMember = await listStorefrontOrderQueue(
      db, member, { now: NOW });
    const item = queueMember.items.find(
      (i: any) => i.id === order.storefrontId);
    assert.equal(item!.pix.key, null);
    assert.equal(item!.pix.maskedKey, "••••1234");
    assert.equal(item!.deposit, 47);
    const queueOwner = await listStorefrontOrderQueue(
      db, owner, { now: NOW });
    assert.equal(queueOwner.items.find(
      (i: any) => i.id === order.storefrontId)!.pix.key, PIX_KEY);
    const queueViewer = await listStorefrontOrderQueue(
      db, viewer, { now: NOW });
    assert.deepEqual(queueViewer.items, []);
    assert.equal(JSON.stringify(queueViewer).includes(PIX_KEY),
      false);
    assert.equal(JSON.stringify(queueViewer).includes("47"),
      false);
    // SQL: anon não lê pedido; viewer não lê; member lê a fila.
    await assert.rejects(db.queryAsAnon(
      `select * from public.storefront_orders`));
    const viewerRows = await db.queryAs(viewerA,
      `select * from public.storefront_orders_operational
       where company_id=$1`, [A]);
    assert.equal(viewerRows.rows.length, 0);
    const memberRows = await db.queryAs(memberA,
      `select * from public.storefront_orders_operational
       where company_id=$1`, [A]);
    assert.ok(memberRows.rows.length >= 1);
    const otherRows = await db.queryAs(ownerB,
      `select * from public.storefront_orders_operational
       where company_id=$1`, [A]);
    assert.equal(otherRows.rows.length, 0);
  });

test("declarar e anexar comprovante não confirmam, não reservam " +
  "definitivo e não viram receita; retry não duplica",
  async () => {
    const declareKey = key("declarar");
    const declared = await declareStorefrontPayment(
      db, SLUG, ids.token1, { idempotencyKey: declareKey },
      { now: at(10) });
    assert.equal(declared.paymentState, "em_verificacao");
    assert.ok(declared.declaredPaidAt);
    const replay = await declareStorefrontPayment(
      db, SLUG, ids.token1, { idempotencyKey: declareKey },
      { now: at(11) });
    assert.equal(replay.replayed, true);

    await assert.rejects(uploadStorefrontProof(
      db, SLUG, ids.token1,
      { bytes: pdfBytes, declaredType: "image/png",
        originalName: "falso.png" }, key("comprovante"),
      { now: at(12) }),
      (e: any) => code(e) === "anexo_tipo_invalido");
    await assert.rejects(uploadStorefrontProof(
      db, SLUG, ids.token1,
      { bytes: new Uint8Array(10 * 1024 * 1024 + 1),
        declaredType: "image/png", originalName: "grande.png" },
      key("comprovante"), { now: at(12) }),
      (e: any) => code(e) === "anexo_tamanho_invalido");

    const proofKey = key("comprovante");
    const uploaded = await uploadStorefrontProof(
      db, SLUG, ids.token1,
      { bytes: pngBytes, declaredType: "image/png",
        originalName: "comprovante.png" }, proofKey,
      { now: at(15) });
    assert.equal(uploaded.paymentState, "comprovante_enviado");
    const uploadedReplay = await uploadStorefrontProof(
      db, SLUG, ids.token1,
      { bytes: pngBytes, declaredType: "image/png",
        originalName: "comprovante.png" }, proofKey,
      { now: at(16) });
    assert.equal(uploadedReplay.replayed, true);
    await assert.rejects(uploadStorefrontProof(
      db, SLUG, ids.token1,
      { bytes: pdfBytes, declaredType: "application/pdf",
        originalName: "outro.pdf" }, proofKey, { now: at(16) }),
      (e: any) => code(e) === "chave_idempotencia_reutilizada");

    const order = await salesRow(ids.order1);
    assert.equal(order.status, "aguardando_sinal");
    const attachments = await admin(
      `select * from public.sales_attachments
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]);
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].origin, "loja");
    assert.equal(attachments[0].uploaded_by, null);
    assert.equal((await admin(
      `select count(*)::int as n from public.sales_order_payments
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0].n, 0);
    assert.equal((await admin(
      `select count(*)::int as n from public.production_demands
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0].n, 0);
    assert.equal((await admin(
      `select count(*)::int as n from public.financial_entries
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0].n, 0);
    const redemption = (await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0];
    assert.equal(redemption.status, "reservado");
    const notifs = await admin(
      `select * from public.internal_notifications
       where company_id=$1 and sales_order_id=$2
         and type='loja_comprovante_pendente'
         and resolved_at is null`, [A, ids.order1]);
    assert.ok(notifs.length >= 1);
    const tracking = await getStorefrontTracking(
      db, SLUG, ids.token1, { now: at(20) });
    assert.equal(tracking.pix, null);
    assert.match(tracking.paymentStateLabel, /Comprovante/);
  });

test("verificação member confirma uma vez: sinal idempotente, " +
  "demanda, financeiro adiantamento, cupom consumido",
  async () => {
    await assert.rejects(verifyStorefrontPayment(
      db, viewer, ids.storefront1,
      { idempotencyKey: key("verificar") }, { now: at(20) }),
      (e: any) => code(e) === "somente_leitura");
    const verified = await verifyStorefrontPayment(
      db, member, ids.storefront1, {
        idempotencyKey: key("verificar"),
        externalReference: "E2E-PIX-TESTE-1",
      }, { now: at(20) });
    assert.equal(verified.paymentState, "confirmado_manual");
    assert.equal(verified.status, "confirmado");
    // 2.7: referência externa é financeira; member sem
    // liberação verifica, mas não lê a referência no shape.
    assert.equal(verified.verificationExternalReference, null);
    const retry = await verifyStorefrontPayment(
      db, member, ids.storefront1, {
        idempotencyKey: key("verificar"),
        externalReference: "OUTRA-REF",
      }, { now: at(21) });
    assert.equal(retry.paymentState, "confirmado_manual");

    const payments = await admin(
      `select * from public.sales_order_payments
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].kind, "sinal");
    assert.equal(Number(payments[0].amount), 47);
    assert.equal(payments[0].method, "pix");
    assert.equal(payments[0].external_reference,
      "E2E-PIX-TESTE-1");
    assert.ok(payments[0].proof_attachment_id);
    assert.ok((await admin(
      `select count(*)::int as n from public.production_demands
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0].n >= 1);
    const financeEvents = await admin(
      `select event_key from public.financial_integration_events
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]);
    assert.ok(financeEvents.some(
      (e: any) => e.event_key.startsWith("encomenda_confirmada")));
    assert.ok((await admin(
      `select count(*)::int as n from public.financial_entries
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0].n >= 1);
    // Sinal é adiantamento (passivo), não receita reconhecida.
    const advance = await admin(
      `select coalesce(sum(p.amount),0) as total
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1 and p.sales_order_id=$2
         and c.system_key='adiantamento_cliente'`,
      [A, ids.order1]);
    assert.ok(Number(advance[0].total) !== 0);
    assert.equal((await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, ids.order1]))[0].status, "consumido");
    const tracking = await getStorefrontTracking(
      db, SLUG, ids.token1, { now: at(22) });
    assert.equal(tracking.status, "confirmado");
    assert.equal(tracking.pix, null);
    assert.equal(tracking.paid, 47);
    assert.equal(tracking.balance, 47);
    assert.equal(tracking.canCancel, false);
    // Cliente não cancela depois de confirmado.
    await assert.rejects(cancelStorefrontOrderByCustomer(
      db, SLUG, ids.token1, { idempotencyKey: key("cancelar") },
      { now: at(23) }),
      (e: any) => code(e) === "cancelamento_cliente_invalido");
  });

test("pronta entrega: verificação adota a espera sem reservar " +
  "duas vezes", async () => {
    const order = await makeOrder({
      items: [{ variantId: ids.vPronta, quantity: 1 }],
      couponCode: null });
    const holds = await admin(
      `select * from public.stock_reservations
       where company_id=$1 and source_id=$2 and status='ativa'`,
      [A, order.salesOrderId]);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].source_type, "loja");
    assert.ok(holds[0].expires_at);
    const balanceBefore = (await admin(
      `select qty_reserved from public.stock_item_balances
       where company_id=$1 and stock_item_id=$2`,
      [A, ids.stockPronta]))[0];
    await verifyStorefrontPayment(db, member, order.storefrontId,
      { idempotencyKey: key("verificar") }, { now: at(5) });
    const after = await admin(
      `select * from public.stock_reservations
       where company_id=$1 and source_id=$2 and status='ativa'`,
      [A, order.salesOrderId]);
    assert.equal(after.length, 1);
    assert.equal(after[0].id, holds[0].id);
    assert.equal(after[0].source_type, "encomenda");
    assert.equal(after[0].expires_at, null);
    const balanceAfter = (await admin(
      `select qty_reserved from public.stock_item_balances
       where company_id=$1 and stock_item_id=$2`,
      [A, ids.stockPronta]))[0];
    assert.equal(Number(balanceAfter.qty_reserved),
      Number(balanceBefore.qty_reserved));
    ids.confirmedPronta = order;
  });

test("recusa devolve prazo restante e prorrogação evita " +
  "expiração; histórico registrado", async () => {
    const order = await makeOrder();
    await uploadStorefrontProof(db, SLUG, order.token,
      { bytes: pngBytes, declaredType: "image/png",
        originalName: "c.png" }, key("comprovante"),
      { now: at(50) });
    // Comprovante dentro do prazo pausa a expiração.
    const expired = await expireStorefrontOrders(
      db, member, { now: at(90) });
    assert.equal(expired.expired.some(
      (e: any) => e.salesOrderId === order.salesOrderId), false);
    const rejected = await rejectStorefrontProof(
      db, member, order.storefrontId, {
        idempotencyKey: key("recusar"),
        reason: "Valor divergente do sinal.",
      }, { now: at(90) });
    assert.equal(rejected.paymentState, "aguardando_pagamento");
    // Restavam 10min; piso de 30min a partir da recusa (90+30).
    assert.equal(new Date(rejected.depositDeadlineAt!).getTime(),
      at(120).getTime());
    const tracking = await getStorefrontTracking(
      db, SLUG, order.token, { now: at(95) });
    assert.equal(tracking.proofRejectionReason,
      "Valor divergente do sinal.");
    assert.equal(tracking.pix?.key, PIX_KEY);

    const extended = await extendStorefrontDeadline(
      db, member, order.storefrontId, {
        idempotencyKey: key("prorrogar"), minutes: 60,
        reason: "Cliente pediu mais tempo.",
      }, { now: at(95) });
    assert.equal(new Date(extended.depositDeadlineAt!).getTime(),
      at(180).getTime());
    const expired2 = await expireStorefrontOrders(
      db, member, { now: at(150) });
    assert.equal(expired2.expired.some(
      (e: any) => e.salesOrderId === order.salesOrderId), false);
    const history = await admin(
      `select event_type from public.storefront_payment_events
       where company_id=$1 and storefront_order_id=$2
       order by created_at`, [A, order.storefrontId]);
    assert.deepEqual(history.map((h: any) => h.event_type),
      ["comprovante_enviado", "comprovante_recusado",
        "prazo_prorrogado"]);
    await assert.rejects(extendStorefrontDeadline(
      db, viewer, order.storefrontId, {
        idempotencyKey: key("prorrogar"), minutes: 60,
        reason: "x" }, { now: at(96) }),
      (e: any) => code(e) === "somente_leitura");
    ids.rejectedOrder = order;
  });

test("expiração libera espera de estoque, janela e cupom, " +
  "avisa a equipe e acompanhamento mostra refazer",
  async () => {
    const order = await makeOrder({
      items: [{ variantId: ids.vPronta, quantity: 1 }] });
    const reservedBefore = Number((await admin(
      `select qty_reserved from public.stock_item_balances
       where company_id=$1 and stock_item_id=$2`,
      [A, ids.stockPronta]))[0].qty_reserved);
    // Declaração sem comprovante NÃO pausa a expiração.
    await declareStorefrontPayment(db, SLUG, order.token,
      { idempotencyKey: key("declarar") }, { now: at(30) });
    const result = await expireStorefrontOrders(
      db, member, { now: at(61) });
    assert.ok(result.expired.some(
      (e: any) => e.salesOrderId === order.salesOrderId));
    const retry = await expireStorefrontOrders(
      db, member, { now: at(62) });
    assert.equal(retry.expired.some(
      (e: any) => e.salesOrderId === order.salesOrderId), false);

    const sales = await salesRow(order.salesOrderId);
    assert.equal(sales.status, "cancelado");
    assert.equal(sales.cancellation_reason_code, "sinal_expirado");
    const so = await storefrontRow(order.salesOrderId);
    assert.equal(so.payment_state, "expirado");
    assert.ok(so.expired_at);
    assert.equal(so.cancellation_actor_kind, "sistema");
    const reservedAfter = Number((await admin(
      `select qty_reserved from public.stock_item_balances
       where company_id=$1 and stock_item_id=$2`,
      [A, ids.stockPronta]))[0].qty_reserved);
    assert.equal(reservedAfter, reservedBefore - 1);
    assert.equal((await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, order.salesOrderId]))[0].status, "liberado");
    const notif = await admin(
      `select * from public.internal_notifications
       where company_id=$1 and sales_order_id=$2
         and type='loja_sinal_expirado'`,
      [A, order.salesOrderId]);
    assert.equal(notif.length, 1);
    const tracking = await getStorefrontTrackingWithPayment(
      db, SLUG, order.token, { now: at(63) });
    assert.equal(tracking.paymentState, "expirado");
    assert.equal(tracking.pix, null);
    assert.equal(tracking.redoPath, `/loja/${SLUG}`);
    // Janela liberada: novo pedido na mesma janela fecha.
    const redo = await makeOrder({ now: at(63) });
    assert.equal(redo.result.status, "aguardando_sinal");
    await cancelStorefrontOrderByCustomer(db, SLUG, redo.token,
      { idempotencyKey: key("cancelar") }, { now: at(64) });
  });

test("cancelamento do cliente antes da confirmação libera " +
  "tudo e é idempotente; recusa com cancelamento também",
  async () => {
    const order = await makeOrder({
      items: [{ variantId: ids.vPronta, quantity: 1 }] });
    const cancelKey = key("cancelar");
    const cancelled = await cancelStorefrontOrderByCustomer(
      db, SLUG, order.token,
      { idempotencyKey: cancelKey, reason: "Mudei de ideia." },
      { now: at(10) });
    assert.equal(cancelled.status, "cancelado");
    assert.equal(cancelled.paymentState, "cancelado");
    const replay = await cancelStorefrontOrderByCustomer(
      db, SLUG, order.token, { idempotencyKey: cancelKey },
      { now: at(11) });
    assert.equal(replay.replayed, true);
    const sales = await salesRow(order.salesOrderId);
    assert.equal(sales.cancellation_reason_code, "cliente_loja");
    assert.equal((await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, order.salesOrderId]))[0].status, "liberado");
    assert.equal((await admin(
      `select count(*)::int as n from public.stock_reservations
       where company_id=$1 and source_id=$2 and status='ativa'`,
      [A, order.salesOrderId]))[0].n, 0);
    assert.equal((await admin(
      `select count(*)::int as n
       from public.internal_notifications
       where company_id=$1 and sales_order_id=$2
         and type='loja_pedido_cancelado'`,
      [A, order.salesOrderId]))[0].n, 1);

    const order2 = await makeOrder();
    await uploadStorefrontProof(db, SLUG, order2.token,
      { bytes: pngBytes, declaredType: "image/png",
        originalName: "c.png" }, key("comprovante"),
      { now: at(10) });
    const rejected = await rejectStorefrontProof(
      db, member, order2.storefrontId, {
        idempotencyKey: key("recusar"),
        reason: "Comprovante de outro pedido.",
        cancelOrder: true,
      }, { now: at(20) });
    assert.equal(rejected.paymentState, "cancelado");
    assert.equal(rejected.status, "cancelado");
    assert.equal((await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, order2.salesOrderId]))[0].status, "liberado");
  });

test("cancelamento interno pós-confirmação: owner/admin, " +
  "reembolso devolve cupom só se configurado; retenção/crédito",
  async () => {
    // Cupom padrão (restore=false): reembolso NÃO devolve uso.
    const order = await makeOrder();
    await verifyStorefrontPayment(db, member, order.storefrontId,
      { idempotencyKey: key("verificar") }, { now: at(10) });
    await assert.rejects(cancelStorefrontOrderInternal(
      db, member, order.storefrontId, {
        idempotencyKey: key("cancelar-interno"),
        reason: "Cliente pediu pelo WhatsApp.",
      }, { now: at(20) }),
      (e: any) => code(e) === "requer_administrador");
    const cancelled = await cancelStorefrontOrderInternal(
      db, owner, order.storefrontId, {
        idempotencyKey: key("cancelar-interno"),
        reason: "Cliente pediu pelo WhatsApp.",
        settlement: { kind: "reembolso", amount: 47,
          reason: "Devolução integral do sinal." },
        productionDispositionNote:
          "Produção não iniciada; demanda cancelada.",
      }, { now: at(20) });
    assert.equal(cancelled.status, "cancelado");
    assert.equal(cancelled.paymentState, "cancelado");
    assert.equal(cancelled.couponRestored, false);
    assert.equal(cancelled.refundPending, 0);
    assert.equal((await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, order.salesOrderId]))[0].status, "consumido");
    const retry = await cancelStorefrontOrderInternal(
      db, owner, order.storefrontId, {
        idempotencyKey: key("cancelar-interno"),
        reason: "Cliente pediu pelo WhatsApp.",
        settlement: { kind: "reembolso", amount: 47,
          reason: "Devolução integral do sinal." },
      }, { now: at(21) });
    assert.equal(retry.status, "cancelado");
    assert.equal((await admin(
      `select count(*)::int as n from public.sales_order_payments
       where company_id=$1 and sales_order_id=$2
         and kind='reembolso'`, [A, order.salesOrderId]))[0].n, 1);

    // Cupom com restore=true + reembolso: uso volta.
    const order2 = await makeOrder({ couponCode: "VOLTA10" });
    await verifyStorefrontPayment(db, member, order2.storefrontId,
      { idempotencyKey: key("verificar") }, { now: at(10) });
    const cancelled2 = await cancelStorefrontOrderInternal(
      db, owner, order2.storefrontId, {
        idempotencyKey: key("cancelar-interno"),
        reason: "Loja não consegue atender.",
        settlement: { kind: "reembolso", amount: 47,
          reason: "Devolução integral do sinal." },
      }, { now: at(20) });
    assert.equal(cancelled2.couponRestored, true);
    assert.equal((await admin(
      `select status from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`,
      [A, order2.salesOrderId]))[0].status, "liberado");

    // Retenção: acerto sem devolver cupom nem dinheiro.
    const order3 = await makeOrder({ couponCode: "VOLTA10" });
    await verifyStorefrontPayment(db, member, order3.storefrontId,
      { idempotencyKey: key("verificar") }, { now: at(10) });
    const cancelled3 = await cancelStorefrontOrderInternal(
      db, owner, order3.storefrontId, {
        idempotencyKey: key("cancelar-interno"),
        reason: "Cancelamento tardio com retenção combinada.",
        settlement: { kind: "retencao", amount: 47,
          reason: "Retenção do sinal por cancelamento tardio." },
      }, { now: at(20) });
    assert.equal(cancelled3.couponRestored, false);
    assert.equal(cancelled3.refundPending, 0);
    assert.equal((await admin(
      `select count(*)::int as n from public.sales_order_payments
       where company_id=$1 and sales_order_id=$2
         and kind='retencao'`, [A, order3.salesOrderId]))[0].n, 1);

    // Crédito do cliente como acerto.
    const order4 = await makeOrder({ couponCode: null });
    await verifyStorefrontPayment(db, member, order4.storefrontId,
      { idempotencyKey: key("verificar") }, { now: at(10) });
    const deposit4 = order4.result.deposit;
    const cancelled4 = await cancelStorefrontOrderInternal(
      db, owner, order4.storefrontId, {
        idempotencyKey: key("cancelar-interno"),
        reason: "Cliente preferiu crédito para próxima compra.",
        settlement: { kind: "credito", amount: deposit4,
          reason: "Crédito do sinal para uso futuro." },
      }, { now: at(20) });
    assert.equal(cancelled4.refundPending, 0);
    assert.equal((await admin(
      `select count(*)::int as n from public.sales_order_payments
       where company_id=$1 and sales_order_id=$2
         and kind='credito'`, [A, order4.salesOrderId]))[0].n, 1);
  });

test("pagar na entrega/retirada: política da etapa 2, texto " +
  "claro sem aprovado, sinal via Pix quando exigido",
  async () => {
    const order = await makeOrder({
      paymentMethod: "na_entrega" });
    assert.equal(order.result.status, "aguardando_sinal");
    const tracking = await getStorefrontTracking(
      db, SLUG, order.token, { now: NOW });
    assert.match(tracking.payOnFulfillmentNote!,
      /Pagamento na entrega/);
    assert.match(tracking.payOnFulfillmentNote!,
      /Nenhum pagamento foi aprovado/);
    assert.equal(tracking.pix?.amount, 47);
    await cancelStorefrontOrderByCustomer(db, SLUG, order.token,
      { idempotencyKey: key("cancelar") }, { now: at(5) });

    // Fora da política (total acima do teto): método não oferecido.
    const q = await createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 4 }],
      fulfillment: "entrega", neighborhood: "Centro",
      windowStartAt: WINDOW,
    }, { now: NOW });
    assert.equal(q.paymentMethods.includes("na_entrega"), false);
  });

test("compartilhamento com preço vigente e link copiável",
  async () => {
    const share = await getStorefrontShare(db, SLUG,
      { produto: "bolo-teste" },
      { baseUrl: "http://localhost:3000" });
    assert.equal(share.path, `/loja/${SLUG}/produto/bolo-teste`);
    assert.equal(share.product?.price, 40);
    assert.match(share.message, /Bolo de teste/);
    assert.match(share.message, /R\$\s?40,00/);
    assert.match(share.message,
      /http:\/\/localhost:3000\/loja\/loja-pix\/produto\/bolo-teste/);
    assert.match(share.whatsappUrl, /^https:\/\/wa\.me\/\?text=/);
    assert.equal(share.instagramText, share.message);
    await admin(
      `update public.product_variants set price_override=45
       where company_id=$1 and id=$2`, [A, ids.vBolo]);
    try {
      const share2 = await getStorefrontShare(db, SLUG,
        { produto: "bolo-teste" },
        { baseUrl: "http://localhost:3000" });
      assert.equal(share2.product?.price, 45);
      assert.match(share2.message, /R\$\s?45,00/);
    } finally {
      await admin(
        `update public.product_variants set price_override=40
         where company_id=$1 and id=$2`, [A, ids.vBolo]);
    }
    const storeShare = await getStorefrontShare(db, SLUG, {},
      { baseUrl: "http://localhost:3000" });
    assert.equal(storeShare.path, `/loja/${SLUG}`);
    assert.match(storeShare.message, /Loja Pix de teste/);
    await assert.rejects(getStorefrontShare(db, SLUG,
      { produto: "nao-existe" }),
      (e: any) => code(e) === "produto_nao_encontrado");
  });

test("rotação/revogação de token owner/admin; link antigo morre",
  async () => {
    const order = await makeOrder({ couponCode: null });
    await assert.rejects(rotateStorefrontTrackingToken(
      db, member, order.storefrontId, { now: at(5) }),
      (e: any) => code(e) === "requer_administrador");
    const rotated = await rotateStorefrontTrackingToken(
      db, owner, order.storefrontId, { now: at(5) });
    assert.ok(rotated.trackingPath?.includes("/acompanhamento/"));
    await assert.rejects(getStorefrontTracking(
      db, SLUG, order.token, { now: at(6) }),
      (e: any) => code(e) === "acompanhamento_nao_encontrado");
    const tracking = await getStorefrontTracking(
      db, SLUG, rotated.trackingToken, { now: at(6) });
    assert.equal(tracking.pix?.key, PIX_KEY);
    const revoked = await revokeStorefrontTrackingToken(
      db, owner, order.storefrontId, { now: at(7) });
    assert.equal(revoked.revoked, true);
    await assert.rejects(getStorefrontTracking(
      db, SLUG, rotated.trackingToken, { now: at(8) }),
      (e: any) => code(e) === "acompanhamento_nao_encontrado");
    const history = await admin(
      `select event_type from public.storefront_payment_events
       where company_id=$1 and storefront_order_id=$2
       order by created_at`, [A, order.storefrontId]);
    assert.deepEqual(history.map((h: any) => h.event_type),
      ["token_rotacionado", "token_revogado"]);
  });

test("limites básicos de declaração/comprovante por pedido",
  async () => {
    const order = await makeOrder({ couponCode: null });
    for (let i = 0; i < 5; i++)
      await declareStorefrontPayment(db, SLUG, order.token,
        { idempotencyKey: key("declarar") }, { now: at(5 + i) });
    await assert.rejects(declareStorefrontPayment(
      db, SLUG, order.token,
      { idempotencyKey: key("declarar") }, { now: at(15) }),
      (e: any) => code(e) === "limite_declaracoes");
    await cancelStorefrontOrderByCustomer(db, SLUG, order.token,
      { idempotencyKey: key("cancelar") }, { now: at(16) });
  });
