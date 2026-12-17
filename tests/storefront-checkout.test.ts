import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveStorefrontAddonGroup, saveStorefrontAddonOption,
  saveStorefrontException, saveStorefrontHour,
  saveStorefrontProductPublication, saveStorefrontSettings,
  saveStorefrontVariantPublication, saveStorefrontZone,
  setStorefrontProductAddonGroups,
} from "../lib/repositories/storefront";
import {
  deleteStorefrontCoupon, listStorefrontCoupons,
  saveStorefrontCoupon,
} from "../lib/repositories/storefront-coupons";
import {
  checkoutStorefrontOrder, createStorefrontQuote,
  getStorefrontTracking, listStorefrontWindows,
} from "../lib/repositories/storefront-checkout";
import { listSalesOrders, transitionSalesOrder }
  from "../lib/repositories/sales";

// Fase 9, etapa 2 — carrinho, cotação, checkout e conversão em
// encomenda (plano §2.3/§2.4/§3.2–§3.6). IDs/dados rotulados de
// teste; relógio fixo para janela/antecedência determinísticas.

process.env.GESTCONFEITA_SEED_DEV = "0";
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
const SLUG = "loja-checkout";
// Quarta 2027-06-16 12:00 em America/Recife (UTC-3).
const NOW = new Date("2027-06-16T15:00:00.000Z");
// Quinta 2027-06-17 14:00 Recife — fora da antecedência de 24h.
const WINDOW = "2027-06-17T17:00:00.000Z";
const ADDRESS = {
  zipCode: "50010-000", street: "Rua de Teste", number: "100",
  district: "Centro", city: "Recife", state: "PE",
};

let db: Database;
const ids: Record<string, string> = {};
const code = (e: any) => e?.code;
let keySeq = 0;
const key = () => `checkout-teste-${++keySeq}-0000000000`;

async function insertOne(sql: string, params: unknown[]) {
  return ((await db.adminQuery(sql, params)).rows[0] as any).id;
}
async function admin(sql: string, params: unknown[] = []) {
  return (await db.adminQuery(sql, params)).rows as any[];
}

async function quote(over: any = {}) {
  return createStorefrontQuote(db, SLUG, {
    items: [{ variantId: ids.vBolo, quantity: 2,
      addonOptionIds: [ids.addon] }],
    fulfillment: "entrega", neighborhood: "Centro",
    couponCode: "BEM10", windowStartAt: WINDOW,
    ...over,
  }, { now: NOW });
}
async function checkout(quoteToken: string, over: any = {}) {
  return checkoutStorefrontOrder(db, SLUG, {
    quoteToken, idempotencyKey: key(),
    paymentMethod: "pix_manual",
    customer: { name: "Maria Teste", whatsapp: "(81) 99999-0001" },
    address: ADDRESS, privacyAck: true,
    ...over,
  }, { now: NOW });
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-checkout'),
      ('${B}','Empresa B','empresa-b-checkout');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${viewerA}','Leitora A'),('${ownerB}','Dona B');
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
    values ('${A}', array[1,2,3,4,5,6], 480, 24, 60);
  `);
  await saveStorefrontSettings(db, owner, {
    slug: SLUG, displayName: "Loja Checkout de teste",
    isEnabled: true, pickupAddress: "Rua da Loja, 1",
    acceptsPickup: true, acceptsDelivery: true,
    acceptsPayOnPickup: true, acceptsPayOnDelivery: true,
    maxPayOnDeliveryAmount: 100,
    pixKey: "chave-pix-teste-1234", pixKeyType: "aleatoria",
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
  const addon = await saveStorefrontAddonOption(db, owner,
    group.id, { name: "Cobertura extra", price: 5 });
  ids.addon = addon.id;
  await setStorefrontProductAddonGroups(db, owner, ids.pBolo,
    { groupIds: [group.id] });

  // Pronta entrega: 1 unidade (última) no local padrão.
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
     values ($1,$2,$3,'LOTE-PRONT0',1,5,'ativo') returning id`,
    [A, ids.stockPronta, ids.location]);
  await admin(
    `insert into public.stock_lot_balances(
       company_id,lot_id,stock_item_id,location_id,
       qty_on_hand,qty_reserved) values ($1,$2,$3,$4,1,0)`,
    [A, ids.lotPronta, ids.stockPronta, ids.location]);
  await admin(
    `insert into public.stock_item_balances(
       company_id,stock_item_id,location_id,qty_on_hand,
       qty_reserved,average_unit_cost,total_value)
     values ($1,$2,$3,1,0,5,5)`,
    [A, ids.stockPronta, ids.location]);

  await saveStorefrontCoupon(db, owner, {
    code: "bem10", couponType: "percentual", value: 10,
    maxDiscountAmount: 8 });

  // Loja B mínima para isolamento.
  await saveStorefrontSettings(db, ctxB, {
    slug: "loja-checkout-b", displayName: "Loja B",
    isEnabled: true, pickupAddress: "Rua B, 2" });
  ids.pB = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,lead_time_hours,prep_minutes)
     values ($1,'Produto B','produto-b','ativo',24,30)
     returning id`, [B]);
  ids.vB = await insertOne(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Padrão',99) returning id`, [B, ids.pB]);
  await saveStorefrontProductPublication(db, ctxB, ids.pB,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, ctxB, ids.vB,
    { isPublished: true, saleMode: "sob_encomenda" });
});
after(async () => { await db.close(); });

test("exemplo conferível: 90 - cupom 8 + entrega 12 = 94, sinal 47",
  async () => {
    const q = await quote();
    assert.equal(q.canCheckout, true, JSON.stringify(q.issues));
    assert.equal(q.totals.subtotal, 90);
    assert.equal(q.totals.addons, 10);
    assert.equal(q.totals.discount, 8);
    assert.equal(q.totals.deliveryFee, 12);
    assert.equal(q.totals.total, 94);
    assert.equal(q.totals.deposit, 47);
    assert.equal(q.coupon?.code, "BEM10");
    assert.ok(q.quoteToken);
    assert.ok(q.paymentMethods.includes("pix_manual"));
    assert.ok(q.paymentMethods.includes("na_entrega"));
    // Nenhum dado sensível na cotação pública.
    const json = JSON.stringify(q).toLowerCase();
    for (const forbidden of ["chave-pix", "custo", "margem",
      "qty_on_hand", "company_id"])
      assert.equal(json.includes(forbidden), false, forbidden);
  });

test("preço adulterado e campo extra são recusados (schema estrito)",
  async () => {
    await assert.rejects(quote({ price: 0.01 }),
      (e: any) => code(e) === "dados_invalidos");
    await assert.rejects(createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1, price: 0.01 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
    }, { now: NOW }), (e: any) => code(e) === "dados_invalidos");
    await assert.rejects(createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
      companyId: B, total: 1,
    } as any, { now: NOW }),
      (e: any) => code(e) === "dados_invalidos");
  });

test("compra completa vira encomenda da empresa certa aguardando sinal",
  async () => {
    const q = await quote();
    const idempotencyKey = key();
    const result = await checkout(q.quoteToken!, { idempotencyKey });
    assert.equal(result.status, "aguardando_sinal");
    assert.equal(result.total, 94);
    assert.equal(result.deposit, 47);
    assert.match(result.orderLabel, /^ENC-2027-/);
    assert.ok(result.trackingPath.includes("/acompanhamento/"));

    const orders = await admin(
      `select * from public.sales_orders
       where company_id=$1 and origin='loja'`, [A]);
    assert.equal(orders.length, 1);
    const order = orders[0];
    ids.order1 = order.id;
    assert.equal(order.approval_channel, "loja");
    assert.equal(order.document_kind, "encomenda");
    assert.equal(Number(order.subtotal_amount), 90);
    assert.equal(Number(order.order_discount_amount), 8);
    assert.match(order.order_discount_reason, /BEM10/);
    assert.equal(Number(order.delivery_fee_amount), 12);
    assert.equal(Number(order.total_amount), 94);
    assert.equal(Number(order.deposit_required_amount), 47);
    const items = await admin(
      `select * from public.sales_order_items
       where company_id=$1 and sales_order_id=$2
       order by sort_order`, [A, order.id]);
    assert.equal(items.length, 2);
    assert.equal(items[0].item_kind, "catalogo");
    assert.equal(Number(items[0].unit_price), 40);
    assert.equal(items[1].item_kind, "adicional");
    assert.equal(items[1].addon_option_id, ids.addon);
    assert.equal(items[1].parent_item_id, items[0].id);
    assert.equal(Number(items[1].gross_amount), 10);
    const redemption = await admin(
      `select * from public.storefront_coupon_redemptions
       where company_id=$1 and sales_order_id=$2`, [A, order.id]);
    assert.equal(redemption.length, 1);
    assert.equal(redemption[0].status, "reservado");
    assert.equal(Number(redemption[0].discount_amount), 8);
    // Cliente criado com origem loja, sem marketing.
    const customers = await admin(
      `select c.* from public.customers c
       join public.customer_contacts cc
         on cc.company_id=c.company_id and cc.customer_id=c.id
       where c.company_id=$1
         and cc.normalized_value='5581999990001'`, [A]);
    assert.equal(customers.length, 1);
    assert.equal(customers[0].source, "loja");
    assert.equal(customers[0].marketing_consent_at, null);
    assert.ok(customers[0].privacy_notice_ack_at);
    ids.customer1 = customers[0].id;
    // Painel existente enxerga a encomenda da loja.
    const panel = await listSalesOrders(db, owner,
      { q: "", page: 1, pageSize: 20, kind: "encomenda" } as any);
    assert.ok(panel.items.some(
      (o: any) => o.id === order.id && o.origin === "loja"));
    // Acompanhamento mínimo/mascarado.
    const tracking = await getStorefrontTracking(
      db, SLUG, result.trackingToken, { now: NOW });
    assert.equal(tracking.statusLabel, "Aguardando sinal");
    assert.equal(tracking.total, 94);
    assert.equal(tracking.deposit, 47);
    assert.equal(tracking.customerFirstName, "Maria T.");
    assert.match(tracking.deliveryAddressMasked!, /nº •••/);
    assert.equal(JSON.stringify(tracking).includes("99999"),
      false);
    ids.tracking1 = result.trackingToken;
    ids.idem1 = idempotencyKey;
    ids.quoteToken1 = q.quoteToken!;
  });

test("retry idempotente devolve mesmo pedido/link sem duplicar; "
  + "mesma chave com outro conteúdo é conflito", async () => {
    const retry = await checkout(ids.quoteToken1,
      { idempotencyKey: ids.idem1 });
    assert.equal(retry.replayed, true);
    assert.equal(retry.trackingToken, ids.tracking1);
    assert.equal((await admin(
      `select count(*)::int as n from public.sales_orders
       where company_id=$1 and origin='loja'`, [A]))[0].n, 1);
    assert.equal((await admin(
      `select count(*)::int as n
       from public.storefront_coupon_redemptions
       where company_id=$1`, [A]))[0].n, 1);
    await assert.rejects(checkout(ids.quoteToken1, {
      idempotencyKey: ids.idem1, paymentMethod: "na_entrega" }),
      (e: any) => code(e) === "chave_idempotencia_reutilizada");
  });

test("mudança de preço entre cotação e fechamento pede reconfirmação",
  async () => {
    const q = await quote({ couponCode: null });
    await admin(
      `update public.product_variants set price_override=45
       where company_id=$1 and id=$2`, [A, ids.vBolo]);
    try {
      await assert.rejects(checkout(q.quoteToken!),
        (e: any) => {
          assert.equal(code(e), "reconfirmacao_necessaria");
          assert.equal(e.details.quote.totals.subtotal, 100);
          assert.ok(e.details.quote.quoteToken);
          return true;
        });
      // Nenhum pedido novo nasceu da divergência.
      assert.equal((await admin(
        `select count(*)::int as n from public.sales_orders
         where company_id=$1 and origin='loja'`, [A]))[0].n, 1);
    } finally {
      await admin(
        `update public.product_variants set price_override=40
         where company_id=$1 and id=$2`, [A, ids.vBolo]);
    }
  });

test("cotação vencida devolve nova cotação sem criar pedido",
  async () => {
    const q = await quote({ couponCode: null });
    const later = new Date(NOW.getTime() + 16 * 60_000);
    await assert.rejects(
      checkoutStorefrontOrder(db, SLUG, {
        quoteToken: q.quoteToken, idempotencyKey: key(),
        paymentMethod: "pix_manual",
        customer: { name: "Maria Teste",
          whatsapp: "(81) 99999-0001" },
        address: ADDRESS, privacyAck: true,
      }, { now: later }),
      (e: any) => code(e) === "cotacao_expirada"
        && Boolean(e.details.quote.quoteToken));
  });

test("pronta entrega: última unidade segurada impede venda dupla",
  async () => {
    const cart = { items: [{ variantId: ids.vPronta, quantity: 1 }],
      fulfillment: "retirada", couponCode: null,
      windowStartAt: "2027-06-16T19:00:00.000Z" };
    const q1 = await createStorefrontQuote(db, SLUG, cart,
      { now: NOW });
    assert.equal(q1.canCheckout, true, JSON.stringify(q1.issues));
    const q2 = await createStorefrontQuote(db, SLUG, cart,
      { now: NOW });
    const first = await checkoutStorefrontOrder(db, SLUG, {
      quoteToken: q1.quoteToken, idempotencyKey: key(),
      paymentMethod: "pix_manual",
      customer: { name: "João Teste", whatsapp: "(81) 99999-0002" },
      privacyAck: true,
    }, { now: NOW });
    assert.equal(first.status, "aguardando_sinal");
    ids.orderPronta = (await admin(
      `select id from public.sales_orders
       where company_id=$1 and origin='loja'
       order by created_at desc limit 1`, [A]))[0].id;
    // Espera com prazo do sinal segurando a unidade.
    const hold = await admin(
      `select * from public.stock_reservations
       where company_id=$1 and source_type='loja'
         and source_id=$2 and status='ativa'`,
      [A, ids.orderPronta]);
    assert.equal(hold.length, 1);
    assert.ok(hold[0].expires_at);
    // Segunda cotação/checkout não vende a mesma unidade.
    const q3 = await createStorefrontQuote(db, SLUG, cart,
      { now: NOW });
    assert.equal(q3.canCheckout, false);
    assert.ok(q3.issues.some(
      (i: any) => i.code === "estoque_insuficiente"));
    await assert.rejects(checkoutStorefrontOrder(db, SLUG, {
      quoteToken: q2.quoteToken, idempotencyKey: key(),
      paymentMethod: "pix_manual",
      customer: { name: "Ana Teste", whatsapp: "(81) 99999-0003" },
      privacyAck: true,
    }, { now: NOW }),
      (e: any) => code(e) === "reconfirmacao_necessaria");
    // Confirmar (dispensa interna) adota a espera sem duplicar.
    const before = await admin(
      `select qty_reserved from public.stock_lot_balances
       where company_id=$1 and lot_id=$2`, [A, ids.lotPronta]);
    assert.equal(Number(before[0].qty_reserved), 1);
    const orderRow = (await admin(
      `select version from public.sales_orders where id=$1`,
      [ids.orderPronta]))[0];
    await transitionSalesOrder(db, owner, ids.orderPronta, {
      action: "confirmar", expectedVersion: orderRow.version,
      waiveDeposit: true,
      reason: "Teste de adoção da espera da loja.",
    } as any, { now: NOW });
    const reservations = await admin(
      `select * from public.stock_reservations
       where company_id=$1 and source_id=$2 and status='ativa'`,
      [A, ids.orderPronta]);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].source_type, "encomenda");
    assert.equal(reservations[0].expires_at, null);
    const afterBal = await admin(
      `select qty_reserved from public.stock_lot_balances
       where company_id=$1 and lot_id=$2`, [A, ids.lotPronta]);
    assert.equal(Number(afterBal[0].qty_reserved), 1);
  });

test("cupons: vencido, escopo, mínimo, frete grátis, valor fixo",
  async () => {
    await saveStorefrontCoupon(db, owner, {
      code: "VENCIDO", couponType: "percentual", value: 10,
      endsAt: "2027-01-01T00:00:00.000Z" });
    let q = await quote({ couponCode: "VENCIDO" });
    assert.equal(q.coupon?.issue?.code, "cupom_invalido");
    assert.equal(q.totals.discount, 0);
    assert.equal(q.canCheckout, true);

    const outraCat = await insertOne(
      `insert into public.categories(company_id,scope,name,slug)
       values ($1,'produto','Doces','doces') returning id`, [A]);
    await saveStorefrontCoupon(db, owner, {
      code: "DOCES10", couponType: "percentual", value: 10,
      scopeType: "categoria", scopeCategoryId: outraCat });
    q = await quote({ couponCode: "DOCES10" });
    assert.equal(q.coupon?.issue?.code, "cupom_invalido");
    await saveStorefrontCoupon(db, owner, {
      code: "BOLOS10", couponType: "percentual", value: 10,
      scopeType: "categoria", scopeCategoryId: ids.cat });
    q = await quote({ couponCode: "BOLOS10" });
    assert.equal(q.totals.discount, 9);

    await saveStorefrontCoupon(db, owner, {
      code: "MINIMO", couponType: "valor_fixo", value: 20,
      minSubtotalAmount: 200 });
    q = await quote({ couponCode: "MINIMO" });
    assert.equal(q.coupon?.issue?.code, "cupom_invalido");

    await saveStorefrontCoupon(db, owner, {
      code: "FRETE0", couponType: "frete_gratis" });
    q = await quote({ couponCode: "FRETE0" });
    assert.equal(q.totals.deliveryFee, 0);
    assert.equal(q.totals.shippingDiscount, 12);
    assert.equal(q.totals.total, 90);
    q = await quote({ couponCode: "FRETE0",
      fulfillment: "retirada", neighborhood: null });
    assert.equal(q.coupon?.issue?.code, "cupom_invalido");

    await saveStorefrontCoupon(db, owner, {
      code: "FIXO15", couponType: "valor_fixo", value: 15 });
    q = await quote({ couponCode: "FIXO15" });
    assert.equal(q.totals.discount, 15);
    assert.equal(q.totals.total, 87);

    // Cupom inexistente e de outra loja: mesma resposta.
    q = await quote({ couponCode: "NAOEXISTE" });
    assert.equal(q.coupon?.issue?.code, "cupom_invalido");
  });

test("cupom esgotado, por cliente e primeira compra", async () => {
  await saveStorefrontCoupon(db, owner, {
    code: "UNICO", couponType: "valor_fixo", value: 5,
    maxUsesTotal: 1 });
  const q1 = await quote({ couponCode: "UNICO" });
  await checkout(q1.quoteToken!);
  const q2 = await quote({ couponCode: "UNICO" });
  assert.equal(q2.coupon?.issue?.code, "cupom_invalido");
  assert.match(q2.coupon!.issue!.message, /inválido ou não aplicável/); // genérico anti-enumeração (etapa 4)

  await saveStorefrontCoupon(db, owner, {
    code: "PORCLIENTE", couponType: "valor_fixo", value: 5,
    maxUsesPerCustomer: 1 });
  let q = await quote({ couponCode: "PORCLIENTE" });
  assert.equal(q.coupon?.issue?.code, "cupom_invalido"); // genérico: não revela que o cupom existe (etapa 4)
  q = await quote({ couponCode: "PORCLIENTE",
    whatsapp: "(81) 99999-0001" });
  assert.equal(q.coupon?.issue, null);
  await checkout(q.quoteToken!);
  q = await quote({ couponCode: "PORCLIENTE",
    whatsapp: "(81) 99999-0001" });
  assert.equal(q.coupon?.issue?.code, "cupom_invalido");
  q = await quote({ couponCode: "PORCLIENTE",
    whatsapp: "(81) 99999-7777" });
  assert.equal(q.coupon?.issue, null);

  await saveStorefrontCoupon(db, owner, {
    code: "PRIMEIRA", couponType: "valor_fixo", value: 5,
    firstPurchaseOnly: true });
  q = await quote({ couponCode: "PRIMEIRA",
    whatsapp: "(81) 99999-0001" });
  assert.equal(q.coupon?.issue?.code, "cupom_invalido");
  q = await quote({ couponCode: "PRIMEIRA",
    whatsapp: "(81) 99999-8888" });
  assert.equal(q.coupon?.issue, null);
});

test("janela: antecedência, exceção, lotação, capacidade e política",
  async () => {
    // Antecedência de 24h do sob encomenda.
    let q = await quote({ couponCode: null,
      windowStartAt: "2027-06-16T19:00:00.000Z" });
    assert.equal(q.canCheckout, false);
    assert.ok(q.issues.some(
      (i: any) => i.code === "antecedencia_insuficiente"));
    // Exceção fechada no dia da janela.
    const { saveStorefrontException, deleteStorefrontException } =
      await import("../lib/repositories/storefront");
    const ex = await saveStorefrontException(db, owner, {
      exceptionDate: "2027-06-17", kind: "fechado",
      publicMessage: "Feriado de teste" });
    q = await quote({ couponCode: null });
    assert.equal(q.canCheckout, false);
    assert.ok(q.issues.some(
      (i: any) => i.code === "janela_invalida"));
    await deleteStorefrontException(db, owner, ex.id);
    // Capacidade configurada insuficiente (estimativa 120min).
    await admin(
      `update public.company_production_settings
       set daily_capacity_minutes=60 where company_id=$1`, [A]);
    q = await quote({ couponCode: null });
    assert.ok(q.issues.some(
      (i: any) => i.code === "capacidade_esgotada"));
    // Capacidade desconhecida fecha sem política explícita.
    await admin(
      `update public.company_production_settings
       set daily_capacity_minutes=null where company_id=$1`, [A]);
    q = await quote({ couponCode: null });
    assert.ok(q.issues.some(
      (i: any) => i.code === "capacidade_nao_configurada"));
    // Com política explícita vende sem prometer prazo.
    await saveStorefrontSettings(db, owner,
      { acceptMadeToOrderWithoutCapacity: true });
    q = await quote({ couponCode: null });
    assert.equal(q.canCheckout, true, JSON.stringify(q.issues));
    assert.equal(q.capacity.checked, false);
    assert.equal(q.capacity.promise, false);
    await saveStorefrontSettings(db, owner,
      { acceptMadeToOrderWithoutCapacity: false });
    await admin(
      `update public.company_production_settings
       set daily_capacity_minutes=480 where company_id=$1`, [A]);
    // Janela lotada pelo limite por janela.
    await saveStorefrontSettings(db, owner,
      { maxOrdersPerSlot: 1 });
    q = await quote({ couponCode: null });
    assert.ok(q.issues.some(
      (i: any) => i.code === "janela_lotada"));
    await saveStorefrontSettings(db, owner,
      { maxOrdersPerSlot: null });
    // Lista de janelas: disponíveis no futuro, sem janela passada.
    const windows = await listStorefrontWindows(db, SLUG, {
      fulfillment: "entrega", neighborhood: "Centro",
      items: JSON.stringify([{ variantId: ids.vBolo,
        quantity: 1 }]),
    }, { now: NOW });
    assert.ok(windows.windows.some((w: any) => w.available));
    assert.ok(windows.windows.every(
      (w: any) => new Date(w.startAt) > NOW));
  });

test("zona fora de cobertura, pedido mínimo e item removido",
  async () => {
    let q = await quote({ couponCode: null,
      neighborhood: "Bairro Longe" });
    assert.equal(q.canCheckout, false);
    assert.ok(q.issues.some(
      (i: any) => i.code === "zona_nao_atendida"));
    await admin(
      `update public.storefront_delivery_zones
       set min_order_amount=200 where company_id=$1`, [A]);
    q = await quote({ couponCode: null });
    assert.ok(q.issues.some(
      (i: any) => i.code === "pedido_minimo_zona"));
    await admin(
      `update public.storefront_delivery_zones
       set min_order_amount=0 where company_id=$1`, [A]);
    // Item de outra loja no carrinho: removido com aviso.
    q = await quote({ couponCode: null, items: [
      { variantId: ids.vBolo, quantity: 1 },
      { variantId: ids.vB, quantity: 1 }] });
    assert.equal(q.lines.length, 1);
    assert.ok(q.warnings.some(
      (w: any) => w.code === "item_indisponivel"));
    // Adicional desconhecido/mínimo do grupo.
    await assert.rejects(quote({ items: [{
      variantId: ids.vBolo, quantity: 1,
      addonOptionIds: ["99999999-9999-4999-8999-999999999999"] }] }),
      (e: any) => code(e) === "adicional_invalido");
    await admin(
      `update public.storefront_addon_groups
       set min_choices=1 where company_id=$1`, [A]);
    await assert.rejects(quote({ items: [{
      variantId: ids.vBolo, quantity: 1, addonOptionIds: [] }] }),
      (e: any) => code(e) === "adicional_invalido");
    await admin(
      `update public.storefront_addon_groups
       set min_choices=0 where company_id=$1`, [A]);
  });

test("cliente reaproveitado, bloqueado e anonimizado sem vazamento",
  async () => {
    const q = await quote({ couponCode: null,
      windowStartAt: "2027-06-18T17:00:00.000Z" });
    await checkout(q.quoteToken!, {
      customer: { name: "Outro Nome",
        whatsapp: "+55 81 99999-0001" },
      marketingConsent: true, saveAddress: true });
    const customers = await admin(
      `select c.* from public.customers c
       join public.customer_contacts cc
         on cc.company_id=c.company_id and cc.customer_id=c.id
       where c.company_id=$1
         and cc.normalized_value='5581999990001'
         and cc.deleted_at is null`, [A]);
    assert.equal(customers.length, 1);
    assert.equal(customers[0].id, ids.customer1);
    assert.equal(customers[0].name, "Maria Teste");
    assert.ok(customers[0].marketing_consent_at);
    const addresses = await admin(
      `select * from public.customer_addresses
       where company_id=$1 and customer_id=$2
         and deleted_at is null`, [A, ids.customer1]);
    assert.equal(addresses.length, 1);

    // Bloqueado recusa sem devolver dado do cadastro.
    const blocked = await insertOne(
      `insert into public.customers(
         company_id,name,status,source)
       values ($1,'Cliente Bloqueado','bloqueado','manual')
       returning id`, [A]);
    await admin(
      `insert into public.customer_contacts(
         company_id,customer_id,kind,value,normalized_value,
         is_primary)
       values ($1,$2,'whatsapp','81999990009','5581999990009',true)`,
      [A, blocked]);
    const qb = await quote({ couponCode: null,
      windowStartAt: "2027-06-19T17:00:00.000Z" });
    await assert.rejects(checkout(qb.quoteToken!, {
      customer: { name: "Quem Tenta",
        whatsapp: "(81) 99999-0009" } }),
      (e: any) => code(e) === "pedido_recusado"
        && !e.message.includes("Bloqueado"));

    // Anonimizado não ressuscita: nasce cadastro novo.
    const { anonymizeCustomer } =
      await import("../lib/repositories/customers");
    const anon = await insertOne(
      `insert into public.customers(
         company_id,name,status,source)
       values ($1,'Cliente Antigo','ativo','manual')
       returning id`, [A]);
    await admin(
      `insert into public.customer_contacts(
         company_id,customer_id,kind,value,normalized_value,
         is_primary)
       values ($1,$2,'whatsapp','81999990010','5581999990010',true)`,
      [A, anon]);
    await anonymizeCustomer(db, owner, anon, "teste");
    const qa = await quote({ couponCode: null,
      windowStartAt: "2027-06-21T17:00:00.000Z" });
    await checkout(qa.quoteToken!, {
      customer: { name: "Cliente Novo",
        whatsapp: "(81) 99999-0010" } });
    const rows = await admin(
      `select c.id, c.name, c.anonymized_at
       from public.customers c
       join public.customer_contacts cc
         on cc.company_id=c.company_id and cc.customer_id=c.id
       where c.company_id=$1
         and cc.normalized_value='5581999990010'
         and cc.deleted_at is null`, [A]);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, anon);
    assert.equal(rows[0].name, "Cliente Novo");
    const old = await admin(
      `select name, anonymized_at from public.customers
       where id=$1`, [anon]);
    assert.ok(old[0].anonymized_at);
    assert.equal(old[0].name, "Cliente anonimizado");
  });

test("pagar na entrega dentro/fora da política; sem sinal confirma",
  async () => {
    // Fora do teto (100): método não é oferecido.
    let q = await createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 3 }],
      fulfillment: "entrega", neighborhood: "Centro",
      windowStartAt: "2027-06-18T17:00:00.000Z" },
      { now: NOW });
    assert.equal(q.totals.total, 132);
    assert.equal(q.paymentMethods.includes("na_entrega"), false);
    await assert.rejects(checkout(q.quoteToken!, {
      paymentMethod: "na_entrega" }),
      (e: any) => code(e) === "reconfirmacao_necessaria");

    // Sem sinal exigido (percentual zero): confirma na criação,
    // com produção e financeiro uma única vez.
    await admin(
      `update public.company_sales_settings
       set deposit_required_pct=0 where company_id=$1`, [A]);
    try {
      q = await quote({ couponCode: "BEM10",
        windowStartAt: "2027-06-22T17:00:00.000Z" });
      assert.equal(q.totals.deposit, 0);
      const result = await checkout(q.quoteToken!, {
        paymentMethod: "na_entrega" });
      assert.equal(result.status, "confirmado");
      assert.equal(result.paymentState, "aguardando_pagamento");
      const order = (await admin(
        `select * from public.sales_orders
         where company_id=$1 and origin='loja'
         order by created_at desc limit 1`, [A]))[0];
      const demands = await admin(
        `select * from public.production_demands
         where company_id=$1 and sales_order_id=$2 and is_current`,
        [A, order.id]);
      // Demanda do item e do adicional, geradas uma única vez.
      assert.equal(demands.length, 2);
      const entries = await admin(
        `select * from public.financial_entries
         where company_id=$1 and sales_order_id=$2
           and cancelled_at is null`, [A, order.id]);
      const receivables = entries.filter(
        (e: any) => e.kind === "receber");
      assert.equal(receivables.length, 1);
      assert.equal(Number(receivables[0].amount), 94);
      const redemption = await admin(
        `select status from public.storefront_coupon_redemptions
         where company_id=$1 and sales_order_id=$2`,
        [A, order.id]);
      assert.equal(redemption[0].status, "consumido");
    } finally {
      await admin(
        `update public.company_sales_settings
         set deposit_required_pct=50 where company_id=$1`, [A]);
    }
  });

test("isolamento entre lojas, anon sem cupom/pedido e papéis do cupom",
  async () => {
    // Token da loja A não vale na loja B; acompanhamento idem.
    const q = await quote({ couponCode: null,
      windowStartAt: "2027-06-23T17:00:00.000Z" });
    await assert.rejects(checkoutStorefrontOrder(
      db, "loja-checkout-b", {
        quoteToken: q.quoteToken, idempotencyKey: key(),
        paymentMethod: "na_retirada",
        customer: { name: "Maria Teste",
          whatsapp: "(81) 99999-0001" },
        privacyAck: true,
      }, { now: NOW }),
      (e: any) => code(e) === "cotacao_nao_encontrada");
    await assert.rejects(getStorefrontTracking(
      db, "loja-checkout-b", ids.tracking1, { now: NOW }),
      (e: any) => code(e) === "acompanhamento_nao_encontrado");
    await assert.rejects(getStorefrontTracking(
      db, SLUG, "token-errado-000000000000", { now: NOW }),
      (e: any) => code(e) === "acompanhamento_nao_encontrado");
    // SQL sob papel anon: cupom/cotação/pedido/cliente negados.
    for (const table of ["storefront_coupons",
      "storefront_coupon_redemptions",
      "storefront_checkout_quotes", "storefront_orders",
      "customers", "sales_orders"])
      await assert.rejects(
        db.queryAsAnon(`select * from public.${table} limit 1`),
        /permission denied/, table);
    // Papéis internos do cupom.
    const memberList = await listStorefrontCoupons(db, member);
    assert.ok(memberList.coupons.some(
      (c: any) => c.code === "BEM10"));
    const viewerList = await listStorefrontCoupons(db, viewer);
    assert.equal(viewerList.coupons.length, 0);
    assert.ok(viewerList.summary!.total >= 1);
    assert.equal(JSON.stringify(viewerList).includes("BEM10"),
      false);
    assert.equal((await db.queryAs(viewerA,
      `select * from public.storefront_coupons_operational
       where company_id=$1`, [A])).rows.length, 0);
    await assert.rejects(saveStorefrontCoupon(db, member, {
      code: "MEMBER10", couponType: "percentual", value: 10 }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(saveStorefrontCoupon(db, owner, {
      code: "bem10", couponType: "percentual", value: 5 }),
      (e: any) => code(e) === "cupom_codigo_duplicado");
    const temp = await saveStorefrontCoupon(db, owner, {
      code: "TEMPORARIO", couponType: "valor_fixo", value: 1 });
    await deleteStorefrontCoupon(db, owner, temp.id);
    const afterDelete = await listStorefrontCoupons(db, owner);
    assert.equal(afterDelete.coupons.some(
      (c: any) => c.code === "TEMPORARIO"), false);
  });
