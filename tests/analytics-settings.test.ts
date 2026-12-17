import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database } from "../lib/db/client";
import {
  createAnalyticsGoal, deactivateAnalyticsGoal,
  getAnalyticsSettings, listAnalyticsGoals, updateAnalyticsGoal,
  updateAnalyticsSettings,
} from "../lib/repositories/analytics-settings";
import {
  createSalesOrder, duplicateSalesOrder, updateSalesOrder,
} from "../lib/repositories/sales";
import { parseOrThrow, salesOrderSchema } from "../lib/validation";

// Fase 8, etapas 1–2 — configurações/metas com RLS e papéis,
// isolamento entre empresas, unicidade de meta e snapshot de
// categoria na venda + backfill rotulado (plano fase8 §4.1/§4.4).
// IDs fixos e dados rotulados de teste, nunca dados reais.

process.env.GESTCONFEITA_SEED_DEV = "0";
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

let db: Database;
let categoryId = "";
let otherCategoryId = "";
let productId = "";
let variantId = "";
let customerId = "";

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-analytics'),
      ('${B}','Empresa B','empresa-b-analytics');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
  `);
  const cat = async (name: string, slug: string) =>
    ((await db.adminQuery(
      `insert into public.categories(company_id,scope,name,slug)
       values ($1,'produto',$2,$3) returning id`,
      [A, name, slug])).rows[0] as any).id;
  categoryId = await cat("Bolos", "bolos-analytics");
  otherCategoryId = await cat("Doces", "doces-analytics");
  productId = ((await db.adminQuery(
    `insert into public.products(company_id,category_id,name,slug,status)
     values ($1,$2,'Bolo de teste','bolo-analytics','ativo')
     returning id`, [A, categoryId])).rows[0] as any).id;
  variantId = ((await db.adminQuery(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Padrão',50) returning id`,
    [A, productId])).rows[0] as any).id;
  customerId = ((await db.adminQuery(
    `insert into public.customers(company_id,name)
     values ($1,'Cliente de teste') returning id`,
    [A])).rows[0] as any).id;
});
after(async () => { await db.close(); });

const code = (e: any) => e?.code;

test("sem linha gravada valem os padrões restritivos, sem escrever",
  async () => {
    const got = await getAnalyticsSettings(db, owner);
    assert.equal(got.isDefault, true);
    assert.deepEqual(
      [got.settings.recurrenceWindowDays,
        got.settings.inactivityWindowDays,
        got.settings.staleStockWindowDays,
        got.settings.birthdayNoticeDays,
        got.settings.memberCommercial, got.settings.memberFinancial,
        got.settings.viewerOperational],
      [90, 90, 90, 30, false, false, true]);
    assert.equal(got.permissions.financial, true);
    const memberGot = await getAnalyticsSettings(db, member);
    assert.equal(memberGot.permissions.operational, true);
    assert.equal(memberGot.permissions.commercial, false);
    assert.equal(memberGot.permissions.financial, false);
    assert.equal(memberGot.permissions.customerNames, true);
    const viewerGot = await getAnalyticsSettings(db, viewer);
    assert.equal(viewerGot.permissions.operational, true);
    assert.equal(viewerGot.permissions.customerNames, false);
    // Leitura não escreveu linha nenhuma.
    const rows = await db.adminQuery(
      `select count(*)::int total from public.analytics_settings`);
    assert.equal((rows.rows[0] as any).total, 0);
  });

test("member/viewer não escrevem configurações nem metas (repo e RLS)",
  async () => {
    await assert.rejects(
      updateAnalyticsSettings(db, member, { memberFinancial: true }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(
      updateAnalyticsSettings(db, viewer, { viewerOperational: false }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(
      createAnalyticsGoal(db, member,
        { metricKey: "faturamento_mensal", targetValue: 1000 }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(
      createAnalyticsGoal(db, viewer,
        { metricKey: "encomendas_entregues_mes", targetValue: 10 }),
      (e: any) => code(e) === "requer_administrador");
    // SQL direto sob RLS também não escreve.
    await assert.rejects(db.queryAs(memberA,
      `insert into public.analytics_settings(company_id) values ($1)`,
      [A]), /row-level security/);
    await assert.rejects(db.queryAs(viewerA,
      `insert into public.analytics_goals(
         company_id,metric_key,target_value,period_kind)
       values ($1,'encomendas_entregues_mes',10,'mensal')`, [A]),
      /row-level security/);
  });

test("owner/admin atualiza configurações com auditoria e validação",
  async () => {
    const updated = await updateAnalyticsSettings(db, admin, {
      memberCommercial: true, recurrenceWindowDays: 60,
    });
    assert.equal(updated.isDefault, false);
    assert.equal(updated.settings.memberCommercial, true);
    assert.equal(updated.settings.memberFinancial, false);
    assert.equal(updated.settings.recurrenceWindowDays, 60);
    assert.equal(updated.settings.inactivityWindowDays, 90);
    assert.equal(updated.settings.updatedBy, adminA);
    // Liberação vale para o member na leitura seguinte.
    const memberGot = await getAnalyticsSettings(db, member);
    assert.equal(memberGot.permissions.commercial, true);
    assert.equal(memberGot.permissions.financial, false);
    const audit = await db.adminQuery(
      `select action, entity from public.audit_logs
       where company_id=$1 and entity='analytics_settings'`, [A]);
    assert.equal(audit.rows.length, 1);
    assert.equal((audit.rows[0] as any).action, "create");
    await assert.rejects(
      updateAnalyticsSettings(db, owner, { inactivityWindowDays: 0 }),
      (e: any) => code(e) === "configuracao_invalida");
    await assert.rejects(
      updateAnalyticsSettings(db, owner, { birthdayNoticeDays: 366 }),
      (e: any) => code(e) === "configuracao_invalida");
  });

test("metas: CRUD, sensibilidade na listagem e unicidade", async () => {
  const faturamento = await createAnalyticsGoal(db, owner, {
    metricKey: "faturamento_mensal", targetValue: 10000,
  });
  assert.equal(faturamento.periodKind, "mensal");
  assert.equal(faturamento.sensitivity, "commercial");
  assert.equal(faturamento.isActive, true);
  await createAnalyticsGoal(db, admin, {
    metricKey: "encomendas_entregues_mes", targetValue: 40,
  });
  const lucro = await createAnalyticsGoal(db, owner, {
    metricKey: "lucro_mensal", targetValue: 2000,
  });

  const ownerList = await listAnalyticsGoals(db, owner);
  assert.deepEqual(ownerList.items.map((g) => g.metricKey).sort(), [
    "encomendas_entregues_mes", "faturamento_mensal", "lucro_mensal",
  ]);
  // Member com comercial liberado vê faturamento, não lucro.
  const memberList = await listAnalyticsGoals(db, member);
  assert.deepEqual(memberList.items.map((g) => g.metricKey).sort(), [
    "encomendas_entregues_mes", "faturamento_mensal",
  ]);
  // Viewer só vê meta operacional.
  const viewerList = await listAnalyticsGoals(db, viewer);
  assert.deepEqual(viewerList.items.map((g) => g.metricKey),
    ["encomendas_entregues_mes"]);

  // Duplicada ativa da mesma métrica/vigência: recusada.
  await assert.rejects(createAnalyticsGoal(db, owner, {
    metricKey: "faturamento_mensal", targetValue: 12000,
  }), (e: any) => code(e) === "meta_duplicada" && e.status === 409);
  // Vigências sobrepostas da mesma métrica também.
  const ticket = await createAnalyticsGoal(db, owner, {
    metricKey: "ticket_medio_mensal", targetValue: 150,
    startsOn: "2026-12-01", endsOn: "2026-12-31",
  });
  await assert.rejects(createAnalyticsGoal(db, owner, {
    metricKey: "ticket_medio_mensal", targetValue: 160,
    startsOn: "2026-12-15", endsOn: "2027-01-15",
  }), (e: any) => code(e) === "meta_duplicada");
  const ticketFev = await createAnalyticsGoal(db, owner, {
    metricKey: "ticket_medio_mensal", targetValue: 160,
    startsOn: "2027-02-01", endsOn: "2027-02-28",
  });

  // Validações de métrica/alvo/período/vigência.
  await assert.rejects(createAnalyticsGoal(db, owner, {
    metricKey: "meta_inventada" as never, targetValue: 1,
  }), (e: any) => code(e) === "meta_metrica_invalida");
  await assert.rejects(createAnalyticsGoal(db, owner, {
    metricKey: "caixa_minimo", targetValue: -1,
  }), (e: any) => code(e) === "meta_alvo_invalido");
  await assert.rejects(createAnalyticsGoal(db, owner, {
    metricKey: "faturamento_mensal", targetValue: 100,
    periodKind: "janela_movel",
  }), (e: any) => code(e) === "meta_periodo_invalido");
  await assert.rejects(createAnalyticsGoal(db, owner, {
    metricKey: "rupturas_max", targetValue: 2,
    startsOn: "2026-12-01",
  }), (e: any) => code(e) === "meta_vigencia_invalida");

  // Editar alvo; métrica é imutável; member não edita nem desativa.
  const edited = await updateAnalyticsGoal(db, admin, lucro.id,
    { targetValue: 2500 });
  assert.equal(edited.targetValue, 2500);
  assert.equal(edited.updatedBy, adminA);
  await assert.rejects(updateAnalyticsGoal(db, owner, lucro.id,
    { metricKey: "caixa_minimo" }),
    (e: any) => code(e) === "meta_metrica_imutavel");
  await assert.rejects(updateAnalyticsGoal(db, member, lucro.id,
    { targetValue: 1 }),
    (e: any) => code(e) === "requer_administrador");
  await assert.rejects(deactivateAnalyticsGoal(db, viewer, lucro.id),
    (e: any) => code(e) === "requer_administrador");

  // Desativar é soft e idempotente; some da lista padrão, fica no
  // histórico com includeInactive.
  const off = await deactivateAnalyticsGoal(db, owner, ticketFev.id);
  assert.equal(off.isActive, false);
  const offAgain = await deactivateAnalyticsGoal(db, owner, ticketFev.id);
  assert.equal(offAgain.isActive, false);
  const active = await listAnalyticsGoals(db, owner);
  assert.ok(!active.items.some((g) => g.id === ticketFev.id));
  const all = await listAnalyticsGoals(db, owner,
    { includeInactive: true });
  assert.ok(all.items.some(
    (g) => g.id === ticketFev.id && !g.isActive));
  assert.ok(all.items.some((g) => g.id === ticket.id && g.isActive));

  const audit = await db.adminQuery(
    `select count(*)::int total from public.audit_logs
     where company_id=$1 and entity='analytics_goals'`, [A]);
  assert.ok((audit.rows[0] as any).total >= 6);
});

test("isolamento: outra empresa não lê nem altera por ID direto",
  async () => {
    const settingsB = await getAnalyticsSettings(db, ctxB);
    assert.equal(settingsB.isDefault, true);
    assert.equal(settingsB.settings.memberCommercial, false);
    const goalsB = await listAnalyticsGoals(db, ctxB,
      { includeInactive: true });
    assert.equal(goalsB.items.length, 0);
    const goalA = (await listAnalyticsGoals(db, owner)).items[0];
    await assert.rejects(updateAnalyticsGoal(db, ctxB, goalA.id,
      { targetValue: 1 }), (e: any) => code(e) === "nao_encontrado");
    await assert.rejects(deactivateAnalyticsGoal(db, ctxB, goalA.id),
      (e: any) => code(e) === "nao_encontrado");
    // SQL direto sob RLS: nem leitura cruzada, nem escrita cruzada.
    const seen = await db.queryAs(ownerB,
      `select id from public.analytics_goals where company_id=$1`, [A]);
    assert.equal(seen.rows.length, 0);
    const seenSettings = await db.queryAs(ownerB,
      `select company_id from public.analytics_settings
       where company_id=$1`, [A]);
    assert.equal(seenSettings.rows.length, 0);
    await assert.rejects(db.queryAs(ownerB,
      `insert into public.analytics_goals(
         company_id,metric_key,target_value,period_kind)
       values ($1,'lucro_mensal',100,'mensal')`, [A]),
      /row-level security/);
  });

test("checks do banco: métrica fechada, alvo e unicidade parcial",
  async () => {
    await assert.rejects(db.adminQuery(
      `insert into public.analytics_goals(
         company_id,metric_key,target_value,period_kind)
       values ($1,'meta_inventada',100,'mensal')`, [A]),
      /check|violates/i);
    await assert.rejects(db.adminQuery(
      `insert into public.analytics_goals(
         company_id,metric_key,target_value,period_kind)
       values ($1,'margem_contribuicao_pct',101,'mensal')`, [A]),
      /check|violates/i);
    // Meta ativa duplicada sem vigência bate no índice parcial.
    await assert.rejects(db.adminQuery(
      `insert into public.analytics_goals(
         company_id,metric_key,target_value,period_kind)
       values ($1,'faturamento_mensal',999,'mensal')`, [A]),
      /unique|duplicate/i);
    await assert.rejects(db.adminQuery(
      `insert into public.analytics_settings(
         company_id, recurrence_window_days) values ($1, 0)`, [B]),
      /check|violates/i);
  });

test("snapshot de categoria gravado no item novo, com source venda",
  async () => {
    const created = await createSalesOrder(db, member,
      parseOrThrow(salesOrderSchema, {
        customerId,
        items: [
          { clientKey: "bolo", itemKind: "catalogo",
            productVariantId: variantId, quantity: 1 },
          { clientKey: "extra", itemKind: "personalizado",
            name: "Topo personalizado",
            description: "Topo personalizado de teste",
            quantity: 1, unitPrice: 20 },
        ],
      }));
    const items = (await db.adminQuery(
      `select item_kind, category_id_snapshot,
              category_name_snapshot, category_snapshot_source
       from public.sales_order_items
       where company_id=$1 and sales_order_id=$2
       order by sort_order`, [A, created.id])).rows as any[];
    assert.equal(items.length, 2);
    assert.equal(items[0].category_id_snapshot, categoryId);
    assert.equal(items[0].category_name_snapshot, "Bolos");
    assert.equal(items[0].category_snapshot_source, "venda");
    // Personalizado sem produto: sem categoria inventada.
    assert.equal(items[1].category_id_snapshot, null);
    assert.equal(items[1].category_name_snapshot, null);
    assert.equal(items[1].category_snapshot_source, null);

    // Categoria do produto muda depois: editar o rascunho não
    // reescreve o snapshot da venda, e duplicar copia o snapshot.
    await db.adminQuery(
      `update public.products set category_id=$2 where id=$1`,
      [productId, otherCategoryId]);
    const catalogItem = created.items.find(
      (i: any) => i.itemKind === "catalogo");
    await updateSalesOrder(db, member, created.id,
      parseOrThrow(salesOrderSchema, {
        customerId,
        items: [
          { id: catalogItem.id, clientKey: "bolo",
            itemKind: "catalogo", productVariantId: variantId,
            quantity: 2 },
        ],
      }));
    const afterEdit = (await db.adminQuery(
      `select category_id_snapshot, category_name_snapshot,
              category_snapshot_source
       from public.sales_order_items
       where company_id=$1 and id=$2`,
      [A, catalogItem.id])).rows[0] as any;
    assert.equal(afterEdit.category_id_snapshot, categoryId);
    assert.equal(afterEdit.category_name_snapshot, "Bolos");
    assert.equal(afterEdit.category_snapshot_source, "venda");

    const duplicated = await duplicateSalesOrder(db, member, created.id);
    const dupItem = (await db.adminQuery(
      `select category_id_snapshot, category_name_snapshot,
              category_snapshot_source
       from public.sales_order_items
       where company_id=$1 and sales_order_id=$2`,
      [A, duplicated.id])).rows[0] as any;
    assert.equal(dupItem.category_id_snapshot, categoryId);
    assert.equal(dupItem.category_snapshot_source, "venda");

    // Item novo depois da troca grava a categoria nova.
    const created2 = await createSalesOrder(db, member,
      parseOrThrow(salesOrderSchema, {
        customerId,
        items: [{ clientKey: "bolo", itemKind: "catalogo",
          productVariantId: variantId, quantity: 1 }],
      }));
    const newItem = (await db.adminQuery(
      `select category_id_snapshot, category_name_snapshot,
              category_snapshot_source
       from public.sales_order_items
       where company_id=$1 and sales_order_id=$2`,
      [A, created2.id])).rows[0] as any;
    assert.equal(newItem.category_id_snapshot, otherCategoryId);
    assert.equal(newItem.category_name_snapshot, "Doces");
    assert.equal(newItem.category_snapshot_source, "venda");
  });

test("backfill da migração 028 marca atual_backfill, sem fingir venda",
  async () => {
    // Item como os anteriores à Fase 8: sem snapshot. O produto está
    // hoje em "Doces" (teste anterior).
    const orderId = ((await db.adminQuery(
      `insert into public.sales_orders(company_id,customer_id)
       values ($1,$2) returning id`, [A, customerId])).rows[0] as any).id;
    const itemId = ((await db.adminQuery(
      `insert into public.sales_order_items(
         company_id,sales_order_id,item_kind,product_id,
         product_variant_id,name_snapshot,quantity,unit_price,
         gross_amount,net_amount)
       values ($1,$2,'catalogo',$3,$4,'Bolo de teste',1,50,50,50)
       returning id`, [A, orderId, productId, variantId]))
      .rows[0] as any).id;
    // Executa o próprio backfill da migração 028 sobre esse item.
    const migration = readFileSync(
      "supabase/migrations/028_analytics_goals_settings.sql", "utf8");
    const backfill = /update public\.sales_order_items i[\s\S]*?;/
      .exec(migration)?.[0];
    assert.ok(backfill, "backfill não encontrado na migração 028");
    await db.adminExec(backfill);
    const row = (await db.adminQuery(
      `select category_id_snapshot, category_name_snapshot,
              category_snapshot_source
       from public.sales_order_items where id=$1`,
      [itemId])).rows[0] as any;
    assert.equal(row.category_id_snapshot, otherCategoryId);
    assert.equal(row.category_name_snapshot, "Doces");
    assert.equal(row.category_snapshot_source, "atual_backfill");
    // Coerência do snapshot é constraint: origem sem categoria não
    // entra, nem categoria de outra empresa (FK composta).
    await assert.rejects(db.adminQuery(
      `update public.sales_order_items
       set category_id_snapshot=null where id=$1`, [itemId]),
      /check|violates/i);
  });
