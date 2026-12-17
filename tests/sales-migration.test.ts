import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Database } from "../lib/db/client";
import {
  loadLegacySalesStaging, migrateStagingSales,
} from "../lib/migration/staging-sales";
import {
  completeSalesOrderStock, getSalesOrder,
} from "../lib/repositories/sales";
import {
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  saveIngredient, saveProduct,
} from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import { postStockOperation } from "../lib/repositories/stock";
import {
  customerSchema, parseOrThrow,
} from "../lib/validation";

// Fase 5, etapa 4 — migração antiga (clients/orders/order_items/
// payments do SQLite anterior): staging, exemplo fora, duplicidade
// vinculada, total conferido com divergência relatada, receita
// mapeada p/ produto/variação, stockDeducted sem baixar de novo,
// referência/comprovante base64 validados, idempotência e RLS.

process.env.GESTCONFEITA_SEED_DEV = "0";
const storageDir = mkdtempSync(join(tmpdir(), "gestconfeita-migracao-"));
process.env.GESTCONFEITA_STORAGE_DIR = storageDir;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const member = { userId: memberA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
const T0 = new Date("2026-12-16T15:00:00.000Z");
const pngBase64 = Buffer.from(new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
])).toString("base64");

let db: Database;
let legacyData: any;

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-migracao-venda'),
      ('${B}','Empresa B','empresa-b-migracao-venda');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${memberA}','member'),
      ('${B}','${ownerB}','owner');
  `);
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0,
    defaultDeliveryFee: 0, discountLimitPct: 10,
    allowConfirmWithShortage: true,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });

  // Receita antiga 1 já migrada nas fases anteriores: produto +
  // variação + ficha publicada + staging vinculado + estoque.
  const ingredient = await saveIngredient(db, owner, {
    name: "Chocolate migração venda", kind: "ingrediente",
    baseUnitCode: "g", isActive: true,
  });
  const ingredientItemId = ((await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and ingredient_id=$2`,
    [A, ingredient.id])).rows[0] as any).id;
  await postStockOperation(db, member, {
    operationKind: "entrada_manual",
    idempotencyKey: "entrada-migracao-venda-1",
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: ingredientItemId, qty: 1000,
      unitCode: "g", unitCost: 0.05 }],
  });
  const recipe = await saveRecipe(db, owner, {
    purpose: "final", prepMinutes: 0, ovenMinutes: 0,
    restMinutes: 0, packagingCost: 0, gasCost: 0, energyCost: 0,
    waterCost: 0, laborMinutes: 0, laborRate: 0, markupPct: 99,
    confirmPackagingDuplicate: false,
    name: "Brownie migrado", yieldQty: 10, yieldUnitCode: "un",
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: ingredient.id,
      qty: 200, unitCode: "g",
    }] }],
  } as any);
  const published = await publishRecipe(db, owner, recipe.id);
  const product = await saveProduct(db, owner, {
    name: "Brownie migrado", status: "ativo",
    productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: 10 }],
  });
  await saveVariantLink(db, owner, recipe.id, {
    productVariantId: product.variants[0].id,
    recipeVersionId: published.publishedVersionId,
    scaleFactor: 1, isPrimary: true,
  });
  await db.adminQuery(
    `insert into public.legacy_staging_recipes(
       company_id, legacy_id, product_id, payload)
     values ($1,'1',$2,'{"name":"Brownie migrado"}'::jsonb)`,
    [A, product.id]);

  // SQLite no formato exato do sistema anterior.
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-orbe-"));
  const sqlitePath = join(dir, "orbe.db");
  const src = new DatabaseSync(sqlitePath);
  src.exec(`
    create table clients (id integer primary key, name text,
      phone text, email text, birthday text, preferences text,
      notes text);
    create table orders (id integer primary key, clientId integer,
      status text, deliveryAt text, fulfillment text, address text,
      notes text, referenceText text, referenceFileName text,
      referenceFileData text, discount real, deliveryFee real,
      total real, stockDeducted integer, createdAt text);
    create table order_items (id integer primary key,
      orderId integer, recipeId integer, description text,
      qty real, unitPrice real);
    create table payments (id integer primary key, orderId integer,
      amount real, method text, kind text, proofText text,
      proofFileName text, proofFileData text, paidAt text);
    insert into clients values
      (1,'Maria Antiga','81999998888','maria@exemplo.com',
       '1990-05-10','Chocolate','Cliente fiel'),
      (2,'Cliente de exemplo','','',null,'Brownie','EXEMPLO — pode excluir'),
      (3,'Maria Duplicada','(81) 99999-8888','',null,'',''),
      (4,'Ana Sem Contato','','',null,'','');
    insert into orders values
      (10,1,'entregue','2026-12-01T14:00','retirada','',
       'Sem glúten','Foto do bolo','ref.png','${pngBase64}',
       10,0,95,1,'2026-11-28 10:00:00'),
      (11,1,'confirmado','2026-12-20T14:00','entrega',
       'Rua A, 10','','','','',0,0,100,0,'2026-12-10 09:00:00'),
      (12,2,'novo','2026-12-21T14:00','retirada','','','','','',
       0,0,50,0,'2026-12-10 09:00:00'),
      (13,4,'cancelado','2026-12-05T14:00','retirada','','','','','',
       0,0,80,0,'2026-12-01 09:00:00'),
      (14,null,'novo',null,'retirada','','','','','',
       0,0,50,0,'2026-12-10 09:00:00'),
      (15,1,'voando',null,'retirada','','','','','',
       0,0,50,0,'2026-12-10 09:00:00'),
      (16,1,'novo',null,'retirada','','','','','',
       0,0,50,0,'2026-12-10 09:00:00');
    insert into order_items values
      (100,10,1,'Brownie migrado',2,50),
      (101,11,1,'Brownie migrado',10,10),
      (102,12,1,'Brownie migrado',5,10),
      (103,13,null,'Bolo personalizado antigo',1,80),
      (104,14,null,'Item órfão',1,50),
      (105,15,null,'Item status ruim',1,50);
    insert into payments values
      (100,10,45,'Pix','sinal','Pix Maria','comprovante.png',
       '${pngBase64}','2026-11-28 11:00:00'),
      (101,10,45,'Dinheiro','saldo','','','','2026-12-01 14:00:00'),
      (102,11,50,'Pix','sinal','','','','2026-12-10 10:00:00'),
      (103,13,40,'Pix','sinal','','','','2026-12-01 10:00:00'),
      (104,10,0,'Pix','parcial','','','','2026-12-01 15:00:00'),
      (105,999,10,'Pix','sinal','','','','2026-12-01 15:00:00');
  `);
  const get = (t: string) =>
    src.prepare(`select * from ${t}`).all() as any[];
  legacyData = {
    clients: get("clients"), orders: get("orders"),
    orderItems: get("order_items"), payments: get("payments"),
  };
  src.close();
  rmSync(dir, { recursive: true, force: true });
});
after(async () => {
  await db.close();
  rmSync(storageDir, { recursive: true, force: true });
});

test("migração antiga: conferida, exemplo fora, divergência relatada", async () => {
  const staging = await loadLegacySalesStaging(db, owner, legacyData);
  assert.deepEqual(staging, { customers: 4, orders: 7, payments: 6 });
  const report = await migrateStagingSales(db, owner);
  // Clientes: Maria + Ana migrados, duplicada vinculada, exemplo fora.
  assert.equal(report.customers.migrated, 3);
  assert.equal(report.customers.skippedExamples, 1);
  // Encomendas: 10, 11 e 13 migram; 12 exemplo; 14/15/16 pendência.
  assert.equal(report.orders.migrated, 3);
  assert.equal(report.orders.skippedExamples, 1);
  assert.deepEqual(report.orders.pending.map((p) => p.legacyId)
    .sort(), ["12", "14", "15", "16"]);
  assert.ok(report.orders.pending.some(
    (p) => /cliente_ausente/.test(p.reason)));
  assert.ok(report.orders.pending.some(
    (p) => /status_desconhecido/.test(p.reason)));
  assert.ok(report.orders.pending.some(
    (p) => /sem_itens/.test(p.reason)));
  // Pagamentos: 4 migram; valor zero e encomenda inexistente pendem.
  assert.equal(report.payments.migrated, 4);
  assert.deepEqual(report.payments.pending.map((p) => p.legacyId)
    .sort(), ["104", "105"]);
  // Total antigo 95 divergia do recalculado 90 (2×50 − 10 desconto).
  assert.deepEqual(report.totalsDivergences, [{
    legacyId: "10", legacyTotal: 95, computedTotal: 90 }]);
  // Referência + comprovante base64 validados viraram anexo privado.
  assert.equal(report.attachments.migrated, 2);
  assert.equal(report.attachments.pending.length, 0);

  const order10 = (await db.adminQuery(
    `select id from public.sales_orders
     where company_id=$1 and legacy_id='10'`, [A])).rows[0] as any;
  const detail10 = await getSalesOrder(db, owner, order10.id,
    { now: T0 });
  assert.equal(detail10.status, "entregue");
  assert.equal(detail10.totalAmount, 90);
  assert.equal(detail10.paymentStatus, "pago");
  assert.equal(detail10.paidAmount, 90);
  assert.equal(detail10.stockStatus, "legado_baixado");
  assert.equal(detail10.items[0].priceSource, "migracao");
  assert.equal(detail10.items[0].stockConsumptionMode, "insumos");
  assert.equal(detail10.attachments.length, 2);
  assert.ok(detail10.events.some(
    (e: any) => e.eventType === "migrado"));
  // Nenhuma baixa nova pela encomenda já baixada no antigo.
  const operations = await db.adminQuery(
    `select id from public.stock_operations
     where company_id=$1 and source_type='encomenda'
       and source_id=$2`, [A, order10.id]);
  assert.equal(operations.rows.length, 0);

  // Cancelada com sinal: histórico preservado, reembolso pendente.
  const order13 = (await db.adminQuery(
    `select id from public.sales_orders
     where company_id=$1 and legacy_id='13'`, [A])).rows[0] as any;
  const detail13 = await getSalesOrder(db, owner, order13.id,
    { now: T0 });
  assert.equal(detail13.status, "cancelado");
  assert.equal(detail13.paidAmount, 40);
  assert.equal(detail13.refundPendingAmount, 40);
  assert.equal(detail13.paymentStatus, "reembolso_pendente");

  // Ativa não baixada: nao_reservado e completar reserva funciona.
  const order11 = (await db.adminQuery(
    `select id from public.sales_orders
     where company_id=$1 and legacy_id='11'`, [A])).rows[0] as any;
  const detail11 = await getSalesOrder(db, owner, order11.id,
    { now: T0 });
  assert.equal(detail11.status, "confirmado");
  assert.equal(detail11.stockStatus, "nao_reservado");
  const reserved = await completeSalesOrderStock(db, member,
    order11.id, { idempotencyKey: "completar-migrada-11" },
    { now: T0 });
  assert.equal(reserved.stockStatus, "reservado");
  assert.equal(reserved.stockRequirements[0].qtyRequired, 200);
  assert.equal(reserved.stockRequirements[0].qtyReserved, 200);

  // Duplicada vinculada: um só cadastro com o telefone da Maria.
  const mariaCount = await db.adminQuery(
    `select count(distinct c.id) as total from public.customers c
     join public.customer_contacts cc
       on cc.company_id=c.company_id and cc.customer_id=c.id
     where c.company_id=$1 and cc.normalized_value='5581999998888'`,
    [A]);
  assert.equal(Number((mariaCount.rows[0] as any).total), 1);
});

test("migração idempotente e RLS do staging", async () => {
  await loadLegacySalesStaging(db, owner, legacyData);
  const report = await migrateStagingSales(db, owner);
  assert.equal(report.customers.migrated, 0);
  assert.equal(report.customers.alreadyMigrated, 3);
  assert.equal(report.orders.migrated, 0);
  assert.equal(report.orders.alreadyMigrated, 3);
  assert.equal(report.payments.migrated, 0);
  assert.equal(report.payments.alreadyMigrated, 4);
  const counts = await db.adminQuery(
    `select
       (select count(*) from public.sales_orders
         where company_id=$1 and origin='migracao') as orders,
       (select count(*) from public.sales_order_payments
         where company_id=$1 and legacy_id is not null) as payments,
       (select count(*) from public.customers
         where company_id=$1 and source='migracao') as customers,
       (select count(*) from public.sales_attachments
         where company_id=$1 and legacy_id is not null) as attachments`,
    [A]);
  assert.deepEqual(counts.rows[0], {
    orders: 3, payments: 4, customers: 2, attachments: 2,
  });

  // Outra empresa não lê staging nem migra; member não migra.
  const cross = await db.queryAs(ownerB,
    `select id from public.legacy_staging_sales_orders
     where company_id=$1`, [A]);
  assert.equal(cross.rows.length, 0);
  // Empresa B migra só o staging dela (vazio): nada da A vaza.
  const reportB = await migrateStagingSales(db, ctxB);
  assert.equal(reportB.orders.migrated, 0);
  assert.equal(reportB.customers.migrated, 0);
  await assert.rejects(migrateStagingSales(db, member),
    (e: any) => e.code === "requer_administrador");
  await assert.rejects(
    loadLegacySalesStaging(db, member, legacyData),
    (e: any) => e.code === "requer_administrador");

  // Cliente migrado aparece com histórico derivado.
  const maria = (await db.adminQuery(
    `select id from public.customers
     where company_id=$1 and legacy_id='1'`, [A])).rows[0] as any;
  assert.ok(maria.id);
  const extra = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, { name: "Cliente Novo" }));
  assert.ok(extra.id);
});
