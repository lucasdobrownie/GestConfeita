import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  createSalesOrder, getSalesOrder, listSalesOrders,
  transitionSalesOrder,
} from "../lib/repositories/sales";
import { saveCustomer } from "../lib/repositories/customers";
import {
  customerSchema, parseOrThrow, salesOrderSchema,
  salesTransitionSchema,
} from "../lib/validation";

// Fase 5, etapa 2 — isolamento entre empresas e matriz de papéis no
// recorte de orçamentos/encomendas (plano §2.9), inclusive por ID
// direto e SQL sob RLS.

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

let db: Database;
let customerA = "";
let customerB = "";
let variantA = "";
let variantB = "";
let orderA = "";

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-vendas-rls'),
      ('${B}','Empresa B','empresa-b-vendas-rls');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${viewerA}','Leitora A'),('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${memberA}','member'),
      ('${A}','${viewerA}','viewer'),('${B}','${ownerB}','owner');
  `);
  const mkCustomer = async (ctx: any, name: string, phone: string) =>
    (await saveCustomer(db, ctx, parseOrThrow(customerSchema, {
      name,
      contacts: [{ kind: "whatsapp", value: phone, isPrimary: true }],
    }))).id;
  customerA = await mkCustomer(owner, "Cliente A", "81911110001");
  customerB = await mkCustomer(ctxB, "Cliente B", "81922220002");
  const mkVariant = async (company: string, slug: string) => {
    const product = (await db.adminQuery(
      `insert into public.products(company_id,name,slug,status)
       values ($1,'Bolo',$2,'ativo') returning id`,
      [company, slug])).rows[0] as any;
    return ((await db.adminQuery(
      `insert into public.product_variants(
         company_id,product_id,name,price_override)
       values ($1,$2,'Padrão',50) returning id`,
      [company, product.id])).rows[0] as any).id;
  };
  variantA = await mkVariant(A, "bolo-rls-a");
  variantB = await mkVariant(B, "bolo-rls-b");
  const created = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      customerId: customerA,
      items: [{ clientKey: "b", itemKind: "catalogo",
        productVariantId: variantA, quantity: 1 }],
    }));
  orderA = created.id;
  await transitionSalesOrder(db, member, orderA,
    parseOrThrow(salesTransitionSchema, { action: "emitir" }));
});
after(async () => { await db.close(); });

test("RLS: outra empresa não lê, lista nem altera por ID direto", async () => {
  await assert.rejects(getSalesOrder(db, ctxB, orderA),
    (e: any) => e.code === "nao_encontrado");
  const listB = await listSalesOrders(db, ctxB,
    { q: "", page: 1, pageSize: 20 });
  assert.equal(listB.total, 0);
  // SQL direto sob RLS como usuária da empresa B.
  const seen = await db.queryAs(ownerB,
    `select id from public.sales_orders where id=$1`, [orderA]);
  assert.equal(seen.rows.length, 0);
  const items = await db.queryAs(ownerB,
    `select id from public.sales_order_items where sales_order_id=$1`,
    [orderA]);
  assert.equal(items.rows.length, 0);
  const events = await db.queryAs(ownerB,
    `select id from public.sales_order_events where sales_order_id=$1`,
    [orderA]);
  assert.equal(events.rows.length, 0);
  await db.asUser(ownerB, async (tx) => {
    const updated = await tx.query(
      `update public.sales_orders set notes='invasão', version=version+1
       where id=$1 returning id`, [orderA]);
    assert.equal(updated.rows.length, 0);
  });
  // Inserir documento na empresa A sendo da B viola a RLS.
  await assert.rejects(db.asUser(ownerB, async (tx) => {
    await tx.query(
      `insert into public.sales_orders(company_id, customer_id)
       values ($1,$2)`, [A, customerA]);
  }), /row-level security/i);
});

test("RLS: vínculos de outra empresa são recusados no servidor", async () => {
  await assert.rejects(createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      customerId: customerB,
      items: [{ clientKey: "b", itemKind: "catalogo",
        productVariantId: variantA, quantity: 1 }],
    })), (e: any) => e.code === "cliente_nao_encontrado");
  await assert.rejects(createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      customerId: customerA,
      items: [{ clientKey: "b", itemKind: "catalogo",
        productVariantId: variantB, quantity: 1 }],
    })), (e: any) => e.code === "variacao_invalida");
});

test("papéis: viewer lê, não escreve nem transiciona", async () => {
  const detail = await getSalesOrder(db, viewer, orderA);
  assert.equal(detail.status, "orcamento");
  await assert.rejects(createSalesOrder(db, viewer,
    parseOrThrow(salesOrderSchema, {
      customerId: customerA,
      items: [{ clientKey: "b", itemKind: "catalogo",
        productVariantId: variantA, quantity: 1 }],
    })), (e: any) => e.code === "somente_leitura");
  await assert.rejects(transitionSalesOrder(db, viewer, orderA,
    parseOrThrow(salesTransitionSchema, { action: "aprovar" })),
  (e: any) => e.code === "somente_leitura");
  // SQL direto como viewer também não escreve.
  await db.asUser(viewerA, async (tx) => {
    const updated = await tx.query(
      `update public.sales_orders set notes='x', version=version+1
       where id=$1 returning id`, [orderA]);
    assert.equal(updated.rows.length, 0);
  });
  await assert.rejects(db.asUser(viewerA, async (tx) => {
    await tx.query(
      `insert into public.sales_orders(company_id, customer_id)
       values ($1,$2)`, [A, customerA]);
  }), /row-level security/i);
});

test("guardas no banco: transição inválida, número e evento imutáveis", async () => {
  // Nem SQL direto sob RLS pula a máquina de status.
  await assert.rejects(db.asUser(ownerA, async (tx) => {
    await tx.query(
      `update public.sales_orders
       set status='entregue', delivered_at=now(), version=version+1
       where id=$1`, [orderA]);
  }), /transicao_invalida/);
  // Número emitido não troca.
  await assert.rejects(db.asUser(ownerA, async (tx) => {
    await tx.query(
      `update public.sales_orders
       set quote_number=9999, version=version+1 where id=$1`, [orderA]);
  }), /numero_documento_imutavel/);
  // Versão precisa incrementar exatamente 1.
  await assert.rejects(db.asUser(ownerA, async (tx) => {
    await tx.query(
      `update public.sales_orders set notes='x' where id=$1`, [orderA]);
  }), /versao_desatualizada/);
  // Evento é imutável (trigger, mesmo fora da RLS).
  await assert.rejects(db.adminExec(
    `update public.sales_order_events set reason='x'
     where sales_order_id='${orderA}'`), /registro_imutavel/);
  await assert.rejects(db.adminExec(
    `delete from public.sales_order_events
     where sales_order_id='${orderA}'`), /registro_imutavel/);
  // Totais que não fecham não entram (constraint).
  await assert.rejects(db.adminExec(
    `update public.sales_orders
     set total_amount=total_amount+1, version=version+1
     where id='${orderA}'`), /check/i);
});
