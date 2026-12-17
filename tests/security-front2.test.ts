import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveStorefrontHour, saveStorefrontProductPublication,
  saveStorefrontSettings, saveStorefrontVariantPublication,
} from "../lib/repositories/storefront";
import {
  checkoutStorefrontOrder, createStorefrontQuote,
  getStorefrontTracking,
} from "../lib/repositories/storefront-checkout";
import {
  createFinanceEntry, listFinanceCategories,
} from "../lib/repositories/finance";
import { importStatement }
  from "../lib/repositories/finance-schedule";
import {
  activatePricingSetting, simulateVariantPricing,
} from "../lib/repositories/pricing";
import { saveCustomer } from "../lib/repositories/customers";
import { createSalesOrder, getSalesOrder }
  from "../lib/repositories/sales";
import {
  addSalesAttachment, getSalesAttachmentFile,
} from "../lib/repositories/sales-payments";
import {
  customerSchema, financeEntrySchema,
  financeStatementImportSchema, parseOrThrow, salesOrderSchema,
} from "../lib/validation";

// Frente 2 da correção da Etapa 1: cenários de aplicação que a
// matriz SQL (038–041) impõe e que ainda não tinham cobertura
// direta. PGlite é uma conexão só: capacidade/checkout aqui é
// reproduzível sequencial, NÃO prova concorrência entre
// conexões (script de PG real em scripts/, pendência declarada).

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
const SLUG = "loja-frente2";
const NOW = new Date("2027-06-16T15:00:00.000Z");
const WINDOW = "2027-06-17T17:00:00.000Z";
const PIX = "chave-pix-frente2-segredo";

let db: Database;
let variantId = "";
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-frente2'),
      ('${B}','Empresa B','empresa-b-frente2');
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
    -- Capacidade de um bolo (60 min) por dia.
    insert into public.company_production_settings(
      company_id, working_days, daily_capacity_minutes,
      lead_time_hours, delivery_buffer_minutes)
    values ('${A}', array[1,2,3,4,5,6], 60, 24, 60);
  `);
  await saveStorefrontSettings(db, owner, {
    slug: SLUG, displayName: "Loja Frente 2",
    isEnabled: true, pickupAddress: "Rua da Loja, 1",
    acceptsPickup: true, acceptsDelivery: false,
    pixKey: PIX, pixKeyType: "aleatoria",
    pixReceiverName: "Loja Frente 2",
    depositPaymentDeadlineMinutes: 60,
  });
  for (let weekday = 0; weekday <= 6; weekday++) {
    await saveStorefrontHour(db, owner, { weekday,
      opensAt: "08:00", closesAt: "20:00",
      allowsPickup: true, allowsDelivery: false });
  }
  const productId = ((await db.adminQuery(
    `insert into public.products(
       company_id,name,slug,status,product_type,
       lead_time_hours,prep_minutes)
     values ($1,'Bolo frente2','bolo-frente2','ativo',
             'produzido',24,60) returning id`, [A])).rows[0] as any).id;
  variantId = ((await db.adminQuery(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Grande',40) returning id`,
    [A, productId])).rows[0] as any).id;
  await saveStorefrontProductPublication(db, owner, productId,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, variantId,
    { isPublished: true, saleMode: "sob_encomenda" });
});
after(async () => { await db.close(); });

async function quote() {
  return createStorefrontQuote(db, SLUG, {
    items: [{ variantId, quantity: 1, addonOptionIds: [] }],
    fulfillment: "retirada", windowStartAt: WINDOW,
  }, { now: NOW });
}

test("loja: cotação sem Pix/custo; checkout retry idempotente; capacidade sequencial barra o segundo",
  async () => {
    const q1 = await quote();
    assert.equal(q1.canCheckout, true, JSON.stringify(q1.issues));
    assert.ok(!JSON.stringify(q1).includes(PIX),
      "cotação não pode carregar a chave Pix");
    assert.ok(!/custo|margem|markup/i.test(JSON.stringify(q1)),
      "cotação não pode carregar custo/margem");

    const input = {
      quoteToken: q1.quoteToken,
      idempotencyKey: "frente2-checkout-0001",
      paymentMethod: "pix_manual",
      customer: { name: "Maria Frente2",
        whatsapp: "(81) 99999-0002" },
      privacyAck: true,
    };
    const first = await checkoutStorefrontOrder(
      db, SLUG, input, { now: NOW });
    assert.ok(first.trackingToken);
    const retry = await checkoutStorefrontOrder(
      db, SLUG, input, { now: NOW });
    assert.equal(retry.trackingToken, first.trackingToken,
      "retry com a mesma chave devolve o mesmo pedido");
    const count = Number(((await db.adminQuery(
      `select count(*) as total from public.storefront_orders
       where company_id=$1`, [A])).rows[0] as any).total);
    assert.equal(count, 1, "retry não duplica pedido");

    // Capacidade do dia (60 min) já ocupada pelo primeiro:
    // a segunda cotação/checkout no mesmo dia é barrada.
    const q2 = await quote();
    if (q2.canCheckout) {
      await assert.rejects(checkoutStorefrontOrder(db, SLUG, {
        quoteToken: q2.quoteToken,
        idempotencyKey: "frente2-checkout-0002",
        paymentMethod: "pix_manual",
        customer: { name: "Joana Frente2",
          whatsapp: "(81) 99999-0003" },
        privacyAck: true,
      }, { now: NOW }),
      (e: any) => typeof e.code === "string");
    } else {
      assert.ok(q2.issues.length > 0);
    }
  });

test("loja: tracking com token errado não expõe Pix nem cliente",
  async () => {
    await assert.rejects(getStorefrontTracking(db, SLUG,
      "token-errado-frente2-000000", { now: NOW }),
    (e: any) => e.code === "acompanhamento_nao_encontrado"
      && !JSON.stringify(e).includes(PIX));
  });

test("member sem liberação: financeiro manual, extrato e precificação negados com erro claro",
  async () => {
    await rejects(createFinanceEntry(db, member,
      parseOrThrow(financeEntrySchema, {
        kind: "pagar", description: "Despesa frente2",
        accrualDate: "2027-06-16", dueDate: "2027-06-20",
        amount: 10, idempotencyKey: "frente2-despesa-1",
      })), "financeiro_restrito");
    await rejects(importStatement(db, member,
      parseOrThrow(financeStatementImportSchema, {
        accountId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        format: "csv", fileName: "extrato.csv",
        content: "data;descricao;valor\n2027-06-16;Teste;10,00",
      })), "financeiro_restrito");
    await rejects(simulateVariantPricing(db, member, variantId, {}),
      "custos_restritos");
    await assert.rejects(
      activatePricingSetting(db, member,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
      (e: any) => e.status === 403);
  });

test("viewer não semeia financeiro; owner semeia e viewer lê",
  async () => {
    const beforeSeed = await listFinanceCategories(db, viewer);
    assert.equal(beforeSeed.items.length, 0,
      "viewer lê sem semear categorias");
    const seeded = await listFinanceCategories(db, owner);
    assert.equal(seeded.items.length, 24);
    const afterSeed = await listFinanceCategories(db, viewer);
    assert.equal(afterSeed.items.length, 24);
  });

test("member/viewer via repositório: comprovante restrito e viewer sem valores",
  async () => {
    const customer = await saveCustomer(db, owner,
      parseOrThrow(customerSchema, {
        name: "Cliente Frente2",
        contacts: [{ kind: "whatsapp", value: "81999990004",
          isPrimary: true, canMessage: true }],
        addresses: [],
      }));
    const order = await createSalesOrder(db, owner,
      parseOrThrow(salesOrderSchema, {
        mode: "pedido_rapido", customerId: customer.id,
        items: [{ clientKey: "bolo", itemKind: "personalizado",
          name: "Bolo", quantity: 1, unitPrice: 123.45 }],
        scheduledStartAt: "2027-06-20T17:00:00.000Z",
      }), { now: NOW });
    const proof = await addSalesAttachment(db, owner,
      { orderId: order.id },
      { purpose: "comprovante",
        bytes: new TextEncoder().encode("%PDF-1.4\n%%EOF\n"),
        declaredType: "application/pdf",
        originalName: "comprovante.pdf" });
    await rejects(
      getSalesAttachmentFile(db, member, proof.attachment.id),
      "anexo_financeiro_restrito");
    const viewerOrder = await getSalesOrder(db, viewer, order.id,
      { now: NOW });
    assert.ok(!JSON.stringify(viewerOrder).includes("123.45")
      && !JSON.stringify(viewerOrder).includes("12345"),
      "viewer não recebe valores da encomenda");
    assert.ok(!JSON.stringify(viewerOrder)
      .includes("Cliente Frente2"),
      "viewer não recebe nome do cliente");
  });

test("GUC cruzado: member de A não lê configuração/Pix de B via SQL",
  async () => {
    const settings = await db.queryAs(memberA,
      `select company_id from public.pricing_settings
       where company_id=$1`, [B]);
    assert.equal(settings.rows.length, 0);
    const pix = await db.queryAs(memberA,
      `select pix_key from public.storefront_private_settings
       where company_id in ($1,$2)`, [A, B]);
    assert.equal(pix.rows.length, 0,
      "member não lê Pix direto nem da própria empresa");
  });
