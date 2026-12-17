import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../lib/db/client";
import { bodyWithLimit } from "../lib/api-helpers";
import {
  canReviewOrder, honeypotTriggered, initialReviewStatus,
  rateWindowStart, reviewAverage, reviewSummaryLabel,
  STOREFRONT_RATE_LIMITS,
} from "../lib/domain/storefront";
import {
  saveStorefrontHour, saveStorefrontProductPublication,
  saveStorefrontSettings, saveStorefrontVariantPublication,
} from "../lib/repositories/storefront";
import {
  checkoutStorefrontOrder, createStorefrontQuote,
  getStorefrontTracking,
} from "../lib/repositories/storefront-checkout";
import {
  getPublicCatalog, getPublicProduct,
} from "../lib/repositories/storefront-public";
import {
  getPublicStorefrontLogo, listStorefrontReviews,
  moderateStorefrontReview, removeStorefrontLogo,
  replyStorefrontReview, submitStorefrontReview,
  uploadStorefrontLogo,
} from "../lib/repositories/storefront-reviews";
import {
  cleanupStorefrontAbuse, contactHashOf, ipHashOf, storeHashOf,
} from "../lib/repositories/storefront-abuse";
import { transitionSalesOrder }
  from "../lib/repositories/sales";
import { getAnalyticsDashboard, getAnalyticsReport }
  from "../lib/repositories/analytics";
import { completeProductionForSalesOrder }
  from "./production-helper";

// Fase 9, etapa 4 — avaliações moderadas, anti-abuso, origem
// loja nos relatórios/painel e logo. Relógio fixo; sinal zero e
// pagar na retirada confirmam na criação para entregar pelo
// fluxo real de transições.

process.env.GESTCONFEITA_SEED_DEV = "0";
process.env.GESTCONFEITA_STORAGE_DIR =
  mkdtempSync(join(tmpdir(), "gestconfeita-loja-etapa4-"));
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
const SLUG = "loja-etapa4";
const SLUG_B = "loja-etapa4-b";
const NOW = new Date("2027-06-16T15:00:00.000Z");
const WINDOW = "2027-06-17T17:00:00.000Z";
const pngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

let db: Database;
const ids: Record<string, any> = {};
const code = (e: any) => e?.code;
let seq = 0;
const key = (p = "tentativa") => `${p}-etapa4-${++seq}-00000000`;
const whatsapp = () => `(81) 97777-${String(1000 + ++seq)}`;

async function admin(sql: string, params: unknown[] = []) {
  return (await db.adminQuery(sql, params)).rows as any[];
}
async function insertOne(sql: string, params: unknown[]) {
  return ((await db.adminQuery(sql, params)).rows[0] as any).id;
}
async function rejects(p: Promise<any>, expected: string) {
  await assert.rejects(p, (e: any) => code(e) === expected);
}

async function makeOrder(over: any = {}) {
  const now = over.now ?? NOW;
  const q = await createStorefrontQuote(db, SLUG, {
    items: over.items ?? [{ variantId: ids.vBolo, quantity: 1 }],
    fulfillment: "retirada",
    couponCode: over.couponCode ?? null,
    whatsapp: over.whatsapp ?? null,
    windowStartAt: WINDOW,
  }, { now, ip: over.ip ?? null });
  assert.equal(q.canCheckout, true, JSON.stringify(q.issues));
  const result = await checkoutStorefrontOrder(db, SLUG, {
    quoteToken: q.quoteToken, idempotencyKey: key("checkout"),
    paymentMethod: "na_retirada",
    customer: { name: over.name ?? "Maria Teste Silva",
      whatsapp: over.whatsapp ?? whatsapp() },
    address: null, privacyAck: true,
    website: over.website ?? null,
  }, { now, ip: over.ip ?? null });
  const so = (await admin(
    `select so.id, so.sales_order_id
     from public.storefront_orders so
     join public.sales_orders o
       on o.company_id = so.company_id and o.id = so.sales_order_id
     where so.company_id = $1 and o.order_number = $2`,
    [A, Number(result.orderLabel.split("-")[2])]))[0];
  return { result, storefrontId: so.id,
    salesOrderId: so.sales_order_id, token: result.trackingToken };
}

async function deliver(salesOrderId: string) {
  await completeProductionForSalesOrder(db, member, salesOrderId,
    { now: NOW });
  await transitionSalesOrder(db, member, salesOrderId,
    { action: "pronto" } as any, { now: NOW });
  await transitionSalesOrder(db, owner, salesOrderId,
    { action: "entregar",
      deliveryOverrideReason: "pago na retirada" } as any,
    { now: NOW });
}

async function seedRate(action: string, scope: string,
  hash: string, count: number) {
  const limit = (STOREFRONT_RATE_LIMITS as any)[action];
  const start = rateWindowStart(NOW, limit.windowSeconds);
  await admin(
    `insert into public.storefront_rate_events(
       company_id, action, scope, subject_hash, window_start_at,
       window_seconds, event_count)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (company_id, action, scope, subject_hash,
                  window_start_at, window_seconds)
     do update set event_count = excluded.event_count`,
    [A, action, scope, hash, start.toISOString(),
      limit.windowSeconds, count]);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-etapa4'),
      ('${B}','Empresa B','empresa-b-etapa4');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${viewerA}','Leitora A'),('${ownerB}','Dono B');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
    insert into public.company_sales_settings(
      company_id, timezone, deposit_required_pct,
      deposit_min_amount, default_delivery_fee,
      allow_delivery_with_balance)
    values ('${A}','America/Recife',0,0,0,true),
           ('${B}','America/Recife',0,0,0,true);
    insert into public.company_production_settings(
      company_id, working_days, daily_capacity_minutes,
      lead_time_hours, delivery_buffer_minutes)
    values ('${A}', array[1,2,3,4,5,6], 10080, 24, 60);
  `);
  for (const [ctx, slug] of [[owner, SLUG], [ctxB, SLUG_B]] as const) {
    await saveStorefrontSettings(db, ctx, {
      slug, displayName: `Loja ${slug}`, isEnabled: true,
      pickupAddress: "Rua da Loja, 1", acceptsPickup: true,
      acceptsDelivery: false, acceptsPayOnPickup: true,
    });
    for (let weekday = 0; weekday <= 6; weekday++)
      await saveStorefrontHour(db, ctx, { weekday,
        opensAt: "08:00", closesAt: "20:00",
        allowsPickup: true, allowsDelivery: false });
  }
  ids.pBolo = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,product_type,
       lead_time_hours,prep_minutes)
     values ($1,'Bolo de teste','bolo-teste','ativo',
             'produzido',24,60) returning id`, [A]);
  ids.vBolo = await insertOne(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Grande',40) returning id`, [A, ids.pBolo]);
  await saveStorefrontProductPublication(db, owner, ids.pBolo,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, ids.vBolo,
    { isPublished: true, saleMode: "sob_encomenda" });
  ids.pCaro = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,product_type,
       lead_time_hours,prep_minutes)
     values ($1,'Bolo de ouro','bolo-ouro','ativo',
             'produzido',24,60) returning id`, [A]);
  ids.vCaro = await insertOne(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Luxo',600000) returning id`, [A, ids.pCaro]);
  await saveStorefrontProductPublication(db, owner, ids.pCaro,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, ids.vCaro,
    { isPublished: true, saleMode: "sob_encomenda" });
});

after(async () => { await db.close(); });

test("domínio: média com contagem, sem nota inventada, honeypot",
  () => {
    assert.deepEqual(reviewAverage([]),
      { average: null, count: 0 });
    assert.deepEqual(reviewAverage([5, 4]), { average: 4.5, count: 2 });
    assert.equal(reviewSummaryLabel({ average: null, count: 0 }),
      null);
    assert.equal(
      reviewSummaryLabel({ average: 4.5, count: 2 }),
      "4,5 de 5 · 2 avaliações");
    assert.equal(initialReviewStatus(true), "pendente");
    assert.equal(initialReviewStatus(false), "aprovada");
    assert.equal(canReviewOrder({ orderStatus: "entregue",
      reviewsEnabled: true, alreadyReviewed: false }), true);
    assert.equal(canReviewOrder({ orderStatus: "pronto",
      reviewsEnabled: true, alreadyReviewed: false }), false);
    assert.equal(honeypotTriggered("http://spam"), true);
    assert.equal(honeypotTriggered(""), false);
    assert.equal(honeypotTriggered(null), false);
    assert.equal(
      rateWindowStart(NOW, 3600).toISOString(),
      "2027-06-16T15:00:00.000Z");
  });

test("sem avaliação aprovada, vitrine não exibe nota", async () => {
  const catalog = await getPublicCatalog(db, SLUG, {});
  assert.equal(catalog.reviewSummary, null);
  assert.deepEqual(catalog.recentReviews, []);
  assert.equal(catalog.products[0].reviewSummary, null);
  assert.equal(catalog.store.logoUrl, null);
  assert.equal(catalog.store.reviewsEnabled, true);
});

test("avaliação só de entregue, uma por pedido, moderada",
  async () => {
    const order = await makeOrder();
    // Ainda não entregue: não avalia.
    await rejects(submitStorefrontReview(db, SLUG, order.token, {
      idempotencyKey: key("avaliacao"), rating: 5,
    }, { now: NOW }), "avaliacao_indisponivel");
    const trackingBefore = await getStorefrontTracking(
      db, SLUG, order.token, { now: NOW });
    assert.equal(trackingBefore.canReview, false);

    await deliver(order.salesOrderId);
    const tracking = await getStorefrontTracking(
      db, SLUG, order.token, { now: NOW });
    assert.equal(tracking.canReview, true);
    assert.equal(tracking.items[0].productId, ids.pBolo);

    // Token de outra loja: mesmo 404 genérico.
    await rejects(submitStorefrontReview(db, SLUG_B, order.token, {
      idempotencyKey: key("avaliacao"), rating: 5,
    }, { now: NOW }), "acompanhamento_nao_encontrado");
    // Campo extra (estado forjado) é recusado pelo schema estrito.
    await rejects(submitStorefrontReview(db, SLUG, order.token, {
      idempotencyKey: key("avaliacao"), rating: 5,
      status: "aprovada",
    } as any, { now: NOW }), "dados_invalidos");
    // Honeypot preenchido: recusa genérica, nada gravado.
    await rejects(submitStorefrontReview(db, SLUG, order.token, {
      idempotencyKey: key("avaliacao"), rating: 5,
      website: "http://spam.example",
    }, { now: NOW }), "dados_invalidos");

    const reviewKey = key("avaliacao");
    const review = await submitStorefrontReview(
      db, SLUG, order.token, {
        idempotencyKey: reviewKey, rating: 5,
        text: "Bolo maravilhoso, chegou no horário!",
        productId: ids.pBolo,
      }, { now: NOW });
    assert.equal(review.status, "pendente");
    assert.equal(review.displayName, "Maria S.");
    assert.equal(review.productTitle, "Bolo de teste");

    // Retry idempotente devolve a mesma; tentativa nova é 409.
    const replay = await submitStorefrontReview(
      db, SLUG, order.token, {
        idempotencyKey: reviewKey, rating: 5,
        text: "Bolo maravilhoso, chegou no horário!",
        productId: ids.pBolo,
      }, { now: NOW });
    assert.equal(replay.replayed, true);
    await rejects(submitStorefrontReview(db, SLUG, order.token, {
      idempotencyKey: key("avaliacao"), rating: 1,
    }, { now: NOW }), "avaliacao_ja_registrada");
    const rows = await admin(
      `select count(*)::int as n from public.storefront_reviews
       where company_id = $1`, [A]);
    assert.equal(rows[0].n, 1);

    // Pendente não aparece na vitrine nem na média.
    let catalog = await getPublicCatalog(db, SLUG, {});
    assert.equal(catalog.reviewSummary, null);
    assert.deepEqual(catalog.recentReviews, []);

    // Fila: viewer só contagens; member modera.
    const viewerQueue = await listStorefrontReviews(db, viewer);
    assert.equal(viewerQueue.summary.pendente, 1);
    assert.deepEqual(viewerQueue.items, []);
    const queue = await listStorefrontReviews(db, member);
    assert.equal(queue.items.length, 1);
    const reviewId = queue.items[0].id;
    ids.reviewId = reviewId;
    await rejects(moderateStorefrontReview(db, viewer, reviewId,
      { action: "aprovar" }), "somente_leitura");
    await rejects(moderateStorefrontReview(db, ctxB, reviewId,
      { action: "aprovar" }), "avaliacao_nao_encontrada");
    await rejects(replyStorefrontReview(db, member, reviewId,
      { reply: "Obrigado!" }), "resposta_invalida");

    const approved = await moderateStorefrontReview(
      db, member, reviewId, { action: "aprovar" }, { now: NOW });
    assert.equal(approved.status, "aprovada");
    const replied = await replyStorefrontReview(
      db, member, reviewId,
      { reply: "Obrigado pela preferência, Maria!" },
      { now: NOW });
    assert.equal(replied.storeReply,
      "Obrigado pela preferência, Maria!");

    catalog = await getPublicCatalog(db, SLUG, {});
    assert.deepEqual(catalog.reviewSummary,
      { average: 5, count: 1 });
    assert.equal(catalog.recentReviews.length, 1);
    assert.equal(catalog.recentReviews[0].displayName, "Maria S.");
    assert.equal(catalog.recentReviews[0].storeReply,
      "Obrigado pela preferência, Maria!");
    const bolo = catalog.products
      .find((p: any) => p.id === ids.pBolo);
    assert.deepEqual(bolo.reviewSummary, { average: 5, count: 1 });
    const product = await getPublicProduct(
      db, SLUG, "bolo-teste");
    assert.deepEqual(product.product.reviewSummary,
      { average: 5, count: 1 });

    // Ocultar exige motivo e tira da vitrine/média.
    await rejects(moderateStorefrontReview(db, member, reviewId,
      { action: "ocultar" }), "motivo_obrigatorio");
    await moderateStorefrontReview(db, member, reviewId,
      { action: "ocultar", reason: "Teste de moderação" },
      { now: NOW });
    catalog = await getPublicCatalog(db, SLUG, {});
    assert.equal(catalog.reviewSummary, null);
    // Reaprovar volta (resposta foi limpa ao ocultar).
    await moderateStorefrontReview(db, member, reviewId,
      { action: "aprovar" }, { now: NOW });
    catalog = await getPublicCatalog(db, SLUG, {});
    assert.deepEqual(catalog.reviewSummary,
      { average: 5, count: 1 });
    assert.equal(catalog.recentReviews[0].storeReply, null);
  });

test("média/contagem só aprovadas; recusada fora; produto do pedido",
  async () => {
    const order2 = await makeOrder({ name: "João Souza" });
    await deliver(order2.salesOrderId);
    // Produto que não é item do pedido é recusado.
    await rejects(submitStorefrontReview(db, SLUG, order2.token, {
      idempotencyKey: key("avaliacao"), rating: 4,
      productId: ids.pCaro,
    }, { now: NOW }), "produto_invalido");
    const r2 = await submitStorefrontReview(
      db, SLUG, order2.token, {
        idempotencyKey: key("avaliacao"), rating: 4,
        text: "Muito bom.", productId: ids.pBolo,
      }, { now: NOW });
    assert.equal(r2.displayName, "João S.");
    let queue = await listStorefrontReviews(db, member);
    const r2Id = queue.items
      .find((i: any) => i.rating === 4)!.id;
    await moderateStorefrontReview(db, member, r2Id,
      { action: "aprovar" }, { now: NOW });
    let catalog = await getPublicCatalog(db, SLUG, {});
    assert.deepEqual(catalog.reviewSummary,
      { average: 4.5, count: 2 });

    const order3 = await makeOrder({ name: "Ana Lima" });
    await deliver(order3.salesOrderId);
    await submitStorefrontReview(db, SLUG, order3.token, {
      idempotencyKey: key("avaliacao"), rating: 1,
      text: "Não gostei.",
    }, { now: NOW });
    queue = await listStorefrontReviews(db, member);
    const r3Id = queue.items
      .find((i: any) => i.rating === 1)!.id;
    await rejects(moderateStorefrontReview(db, member, r3Id,
      { action: "recusar" }), "motivo_obrigatorio");
    await moderateStorefrontReview(db, member, r3Id,
      { action: "recusar", reason: "Linguagem inadequada" },
      { now: NOW });
    catalog = await getPublicCatalog(db, SLUG, {});
    assert.deepEqual(catalog.reviewSummary,
      { average: 4.5, count: 2 });
    // Recusada não libera nova avaliação do mesmo pedido.
    await rejects(submitStorefrontReview(db, SLUG, order3.token, {
      idempotencyKey: key("avaliacao"), rating: 5,
    }, { now: NOW }), "avaliacao_ja_registrada");
  });

test("config: avaliações desligadas e moderação desligada",
  async () => {
    const order = await makeOrder({ name: "Bia Costa" });
    await deliver(order.salesOrderId);
    await saveStorefrontSettings(db, owner,
      { reviewsEnabled: false });
    await rejects(submitStorefrontReview(db, SLUG, order.token, {
      idempotencyKey: key("avaliacao"), rating: 5,
    }, { now: NOW }), "avaliacoes_desligadas");
    let catalog = await getPublicCatalog(db, SLUG, {});
    assert.equal(catalog.reviewSummary, null);
    assert.deepEqual(catalog.recentReviews, []);
    await saveStorefrontSettings(db, owner, {
      reviewsEnabled: true, reviewModerationRequired: false });
    const review = await submitStorefrontReview(
      db, SLUG, order.token, {
        idempotencyKey: key("avaliacao"), rating: 3,
      }, { now: NOW });
    assert.equal(review.status, "aprovada");
    catalog = await getPublicCatalog(db, SLUG, {});
    assert.deepEqual(catalog.reviewSummary,
      { average: 4, count: 3 });
    await saveStorefrontSettings(db, owner,
      { reviewModerationRequired: true });
  });

test("SQL anon: só views aprovadas, tabelas negadas", async () => {
  const approved = await db.queryAsAnon(
    `select rating, display_name from public.public_storefront_reviews
     where storefront_slug = $1`, [SLUG]);
  assert.equal(approved.rows.length, 3);
  await assert.rejects(db.queryAsAnon(
    `select * from public.storefront_reviews`));
  await assert.rejects(db.queryAsAnon(
    `select * from public.storefront_rate_events`));
  await assert.rejects(db.queryAsAnon(
    `select moderation_reason
     from public.public_storefront_reviews`));
  await assert.rejects(db.queryAsAnon(
    `insert into public.storefront_reviews(
       company_id, sales_order_id, storefront_order_id, rating,
       display_name, idempotency_key, payload_hash)
     values ($1,$2,$3,5,'X','chave-teste-1234',$4)`,
    [A, ids.pBolo, ids.pBolo, "0".repeat(64)]));
});

test("anti-abuso: limites por IP/contato/loja e legítimo passa",
  async () => {
    const ip = "203.0.113.10";
    // IP no teto de cotação: próxima tentativa é 429 genérico.
    await seedRate("cotacao", "ip", ipHashOf(ip),
      STOREFRONT_RATE_LIMITS.cotacao.ip);
    await assert.rejects(createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
    }, { now: NOW, ip }), (e: any) =>
      code(e) === "limite_tentativas" && e.status === 429
      && !/ip|contagem|escopo/i.test(e.message));
    // Outro IP passa (uso legítimo não é bloqueado).
    const okQuote = await createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
    }, { now: NOW, ip: "203.0.113.11" });
    assert.equal(okQuote.canCheckout, true);

    // Contato no teto de checkout.
    const contact = "5581988887777";
    await seedRate("checkout", "contato", contactHashOf(contact),
      STOREFRONT_RATE_LIMITS.checkout.contato);
    const q = await createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
    }, { now: NOW, ip: "203.0.113.12" });
    await rejects(checkoutStorefrontOrder(db, SLUG, {
      quoteToken: q.quoteToken, idempotencyKey: key("checkout"),
      paymentMethod: "na_retirada",
      customer: { name: "Abusador Teste",
        whatsapp: "(81) 98888-7777" },
      address: null, privacyAck: true,
    }, { now: NOW, ip: "203.0.113.12" }), "limite_tentativas");

    // Loja no teto de cupom: varredura de código para.
    await seedRate("cupom", "loja", storeHashOf(A),
      STOREFRONT_RATE_LIMITS.cupom.loja);
    await rejects(createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", couponCode: "TENTATIVA1",
      windowStartAt: WINDOW,
    }, { now: NOW, ip: "203.0.113.13" }), "limite_tentativas");
    // Sem cupom, a cotação legítima continua.
    const ok2 = await createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
    }, { now: NOW, ip: "203.0.113.13" });
    assert.equal(ok2.canCheckout, true);

    // Acompanhamento: token errado repetido também conta.
    const order = await makeOrder({ ip: "203.0.113.14" });
    await seedRate("acompanhamento", "ip", ipHashOf("203.0.113.99"),
      STOREFRONT_RATE_LIMITS.acompanhamento.ip);
    await rejects(getStorefrontTracking(
      db, SLUG, order.token,
      { now: NOW, ip: "203.0.113.99" }), "limite_tentativas");
    const tracking = await getStorefrontTracking(
      db, SLUG, order.token, { now: NOW, ip: "203.0.113.14" });
    assert.equal(tracking.orderLabel, order.result.orderLabel);

    // Nenhum IP/telefone bruto gravado nos eventos.
    const raw = await admin(
      `select count(*)::int as n from public.storefront_rate_events
       where subject_hash !~ '^[0-9a-f]{64}$'`);
    assert.equal(raw[0].n, 0);
  });

test("honeypot, tetos de quantidade/valor e payload", async () => {
  const q = await createStorefrontQuote(db, SLUG, {
    items: [{ variantId: ids.vBolo, quantity: 1 }],
    fulfillment: "retirada", windowStartAt: WINDOW,
  }, { now: NOW });
  await rejects(checkoutStorefrontOrder(db, SLUG, {
    quoteToken: q.quoteToken, idempotencyKey: key("checkout"),
    paymentMethod: "na_retirada",
    customer: { name: "Robô Teste", whatsapp: whatsapp() },
    address: null, privacyAck: true,
    website: "http://spam.example",
  }, { now: NOW }), "dados_invalidos");

  const bigQty = await createStorefrontQuote(db, SLUG, {
    items: [{ variantId: ids.vBolo, quantity: 1001 }],
    fulfillment: "retirada", windowStartAt: WINDOW,
  }, { now: NOW });
  assert.equal(bigQty.canCheckout, false);
  assert.ok(bigQty.issues.some(
    (i: any) => i.code === "quantidade_excedida"));

  const bigValue = await createStorefrontQuote(db, SLUG, {
    items: [{ variantId: ids.vCaro, quantity: 1 }],
    fulfillment: "retirada", windowStartAt: WINDOW,
  }, { now: NOW });
  assert.equal(bigValue.canCheckout, false);
  assert.ok(bigValue.issues.some(
    (i: any) => i.code === "valor_excedido"));

  await assert.rejects(bodyWithLimit(new Request(
    "http://local/api", { method: "POST",
      body: JSON.stringify({ x: "a".repeat(70_000) }) })),
    (e: any) => code(e) === "payload_muito_grande"
      && e.status === 413);
  assert.deepEqual(await bodyWithLimit(new Request(
    "http://local/api", { method: "POST",
      body: JSON.stringify({ ok: true }) })), { ok: true });
});

test("limpeza idempotente de janelas e cotações vencidas",
  async () => {
    await admin(
      `insert into public.storefront_rate_events(
         company_id, action, scope, subject_hash, window_start_at,
         window_seconds, event_count)
       values ($1,'cotacao','ip',$2,$3,3600,5)`,
      [A, ipHashOf("198.51.100.1"),
        // 2.7: DELETE da loja só de janela vencida pelo relógio
        // do banco (antiabuso); fixture usa o relógio real.
        new Date(Date.now() - 3 * 24 * 3600_000).toISOString()]);
    const q = await createStorefrontQuote(db, SLUG, {
      items: [{ variantId: ids.vBolo, quantity: 1 }],
      fulfillment: "retirada", windowStartAt: WINDOW,
    }, { now: NOW });
    assert.ok(q.quoteToken);
    const tokenHash = createHash("sha256")
      .update(q.quoteToken!).digest("hex");
    await admin(
      `update public.storefront_checkout_quotes
       set expires_at = $2 where token_hash = $1`,
      [tokenHash, new Date(NOW.getTime() - 60_000).toISOString()]);
    const first = await cleanupStorefrontAbuse(db,
      { now: NOW, companyId: A });
    assert.ok(first.rateWindowsRemoved >= 1);
    assert.ok(first.quotesExpired >= 1);
    const second = await cleanupStorefrontAbuse(db,
      { now: NOW, companyId: A });
    assert.deepEqual(second,
      { rateWindowsRemoved: 0, quotesExpired: 0 });
    const quoteRow = (await admin(
      `select status from public.storefront_checkout_quotes
       where token_hash = $1`, [tokenHash]))[0];
    assert.equal(quoteRow.status, "expirada");
  });

test("logo: upload owner/admin, exibição pública, remoção",
  async () => {
    await rejects(uploadStorefrontLogo(db, member, {
      bytes: pngBytes, declaredType: "image/png",
    }), "requer_administrador");
    await rejects(uploadStorefrontLogo(db, owner, {
      bytes: new TextEncoder().encode("não é imagem"),
      declaredType: "image/png",
    }), "foto_tipo_invalido");
    const uploaded = await uploadStorefrontLogo(db, owner, {
      bytes: pngBytes, declaredType: "image/png" });
    assert.equal(uploaded.logoUrl, `/api/loja/${SLUG}/logo`);
    const catalog = await getPublicCatalog(db, SLUG, {});
    assert.equal(catalog.store.logoUrl, `/api/loja/${SLUG}/logo`);
    const logo = await getPublicStorefrontLogo(db, SLUG);
    assert.equal(logo.mimeType, "image/png");
    assert.ok(logo.bytes.length > 0);
    // Loja desligada: logo some junto com a vitrine.
    await saveStorefrontSettings(db, owner, { isEnabled: false });
    await rejects(getPublicStorefrontLogo(db, SLUG),
      "logo_nao_encontrado");
    await saveStorefrontSettings(db, owner, { isEnabled: true });
    await removeStorefrontLogo(db, owner);
    await rejects(getPublicStorefrontLogo(db, SLUG),
      "logo_nao_encontrado");
    const after = await getPublicCatalog(db, SLUG, {});
    assert.equal(after.store.logoUrl, null);
  });

test("origem loja: painel/relatório confere com financeiro",
  async () => {
    const query = { period: "personalizado",
      from: "2027-06-01", to: "2027-06-16", compare: "0",
      section: "vendas" };
    const delivered = (await admin(
      `select count(*)::int as n,
         coalesce(sum(total_amount),0) as total
       from public.sales_orders
       where company_id = $1 and origin = 'loja'
         and status = 'entregue' and deleted_at is null`, [A]))[0];
    const expectedCount = Number(delivered.n);
    const expectedRevenueCents =
      Math.round(Number(delivered.total) * 100);
    assert.ok(expectedCount >= 4);

    const report = await getAnalyticsReport(db, owner, query,
      { now: NOW });
    const card = (k: string) =>
      report.cards.find((c: any) => c.key === k);
    assert.equal(card("pedidos_loja_entregues")?.value,
      expectedCount);
    assert.equal(card("faturamento_loja")?.value,
      expectedRevenueCents);
    // Sem divergência: só há entregas da loja, então o recorte
    // fecha com o faturamento entregue total da Fase 7/8.
    assert.equal(card("faturamento_entregue")?.value,
      expectedRevenueCents);
    assert.equal(card("encomendas_entregues")?.value,
      expectedCount);
    const table = report.tables
      .find((t: any) => t.key === "vendas_origem");
    assert.ok(table);
    const lojaRow = table.rows
      .find((r: any) => r.origem === "Loja virtual");
    assert.equal(lojaRow.entregues, expectedCount);
    assert.equal(lojaRow.faturamento, expectedRevenueCents);
    const sumEntregues = table.rows
      .reduce((a: number, r: any) => a + r.entregues, 0);
    assert.equal(sumEntregues, expectedCount);

    const dashboard = await getAnalyticsDashboard(db, owner,
      { period: "personalizado", from: "2027-06-01",
        to: "2027-06-16", compare: "0" }, { now: NOW });
    assert.ok(dashboard.cards.some(
      (c: any) => c.key === "pedidos_loja_entregues"));
    assert.ok(dashboard.cards.some(
      (c: any) => c.key === "faturamento_loja"));

    // Permissões: member/viewer sem faturamento (padrão Fase 8),
    // contagem operacional continua visível.
    for (const ctx of [member, viewer]) {
      const restricted = await getAnalyticsReport(db, ctx, query,
        { now: NOW });
      assert.equal(restricted.cards.some(
        (c: any) => c.key === "faturamento_loja"), false);
      assert.equal(restricted.cards.some(
        (c: any) => c.key === "faturamento_entregue"), false);
      assert.equal(restricted.cards.find(
        (c: any) => c.key === "pedidos_loja_entregues")?.value,
        expectedCount);
      const restrictedTable = restricted.tables
        .find((t: any) => t.key === "vendas_origem");
      assert.equal(restrictedTable.columns.some(
        (c: any) => c.key === "faturamento"), false);
    }
  });
