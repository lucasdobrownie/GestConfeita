import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database, sealStorefrontScope } from "../lib/db/client";

// Correção obrigatória da Etapa 1 (038–040): matriz no banco,
// grants fechados, estoque derivado, auditoria com allowlist,
// loja mínima e contexto cruzado — provados por SQL direto sob
// os papéis reais. PGlite é uma conexão só: concorrência entre
// conexões exige PostgreSQL real.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a2222222-2222-4222-8222-222222222222";
const memberA = "a3333333-3333-4333-8333-333333333333";
const viewerA = "a4444444-4444-4444-8444-444444444444";
const auditMemberA = "a6666666-6666-4666-8666-666666666666";
const ownerB = "b1111111-1111-4111-8111-111111111111";

let db: Database;
let customerA: string, orderA: string, manualEntryA: string;
let linkedEntryA: string, proofId: string, referenceId: string;
let itemId: string, item2Id: string, locationId: string;
let lotId: string, blockedLotId: string, expiredLotId: string;
let ingredientId: string;

const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];
const asRows = async (uid: string, sql: string, params?: unknown[]) =>
  (await db.queryAs(uid, sql, params)).rows as any[];
async function rejectsInTx(
  tx: { query: (sql: string, params?: unknown[]) => Promise<any> },
  sql: string, params: unknown[], pattern: RegExp,
) {
  await tx.query(`savepoint corr_probe`);
  try {
    await tx.query(sql, params);
  } catch (e) {
    await tx.query(`rollback to savepoint corr_probe`);
    assert.match(String((e as Error).message), pattern);
    return;
  }
  await tx.query(`rollback to savepoint corr_probe`);
  assert.fail(`esperava rejeição ${pattern}: ${sql}`);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-corr'),
      ('${B}','Empresa B','empresa-b-corr');
    insert into public.profiles(id,display_name,email) values
      ('${ownerA}','Dona A','dona-a@example.com'),
      ('${adminA}','Admin A','admin-a@example.com'),
      ('${memberA}','Equipe A','equipe-a@example.com'),
      ('${viewerA}','Leitora A','leitora-a@example.com'),
      ('${auditMemberA}','Auditor A','auditor-a@example.com'),
      ('${ownerB}','Dona B','dona-b@example.com');
    insert into public.company_members(company_id,user_id,role)
    values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${A}','${auditMemberA}','member'),
      ('${B}','${ownerB}','owner');
    insert into public.analytics_settings(company_id) values ('${A}');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name) values
      ('${A}','loja-a-corr',true,'Loja A'),
      ('${B}','loja-b-corr',true,'Loja B');
    insert into public.storefront_private_settings(
      company_id,pix_key,pix_key_type,pix_receiver_name) values
      ('${A}','pix-a@example.com','email','Empresa A'),
      ('${B}','pix-b@example.com','email','Empresa B');
    insert into public.pricing_settings(
      company_id,version_number,default_markup_pct,indirect_pct)
    values ('${A}',1,120,10);
  `);
  customerA = (await admin(
    `insert into public.customers(company_id,name,document,source)
     values ($1,'Cliente Manual','52998224725','manual')
     returning id`, [A]))[0].id;
  orderA = (await admin(
    `insert into public.sales_orders(
       company_id,customer_id,document_kind,status,origin,
       subtotal_amount,total_amount,order_number,order_year)
     values ($1,$2,'encomenda','confirmado','pedido_rapido',200,200,7001,2026)
     returning id`, [A, customerA]))[0].id;
  manualEntryA = (await admin(
    `insert into public.financial_entries(
       company_id,kind,description,accrual_date,due_date,amount,
       origin,idempotency_key,payload_hash)
     values ($1,'pagar','Aluguel manual',current_date,current_date,
             5000,'manual','corr-entry-manual-1',$2) returning id`,
    [A, "a".repeat(64)]))[0].id;
  linkedEntryA = (await admin(
    `insert into public.financial_entries(
       company_id,kind,description,accrual_date,due_date,amount,
       origin,sales_order_id,integration_role,
       idempotency_key,payload_hash)
     values ($1,'receber','Título da encomenda',current_date,
             current_date,200,'encomenda',$2,'encomenda_titulo',
             'corr-entry-linked-1',$3) returning id`,
    [A, orderA, "b".repeat(64)]))[0].id;
  const att = async (purpose: string, name: string) =>
    (await admin(
      `insert into public.sales_attachments(
         company_id,sales_order_id,purpose,storage_path,
         original_name,mime_type,size_bytes,sha256,uploaded_by)
       values ($1,$2,$3,$4,$5,'application/pdf',100,$6,$7)
       returning id`,
      [A, orderA, purpose, `${A}/${name}`, name,
       "c".repeat(64), ownerA]))[0].id;
  proofId = await att("comprovante", "proof.pdf");
  referenceId = await att("referencia", "ref.pdf");

  ingredientId = (await admin(
    `insert into public.ingredients(company_id,name,base_unit_code)
     values ($1,'Chocolate corr','g') returning id`, [A]))[0].id;
  const ingredient2 = (await admin(
    `insert into public.ingredients(company_id,name,base_unit_code)
     values ($1,'Açúcar corr','g') returning id`, [A]))[0].id;
  itemId = (await admin(
    `select id from public.stock_items
      where company_id=$1 and ingredient_id=$2`,
    [A, ingredientId]))[0].id;
  item2Id = (await admin(
    `select id from public.stock_items
      where company_id=$1 and ingredient_id=$2`,
    [A, ingredient2]))[0].id;
  locationId = (await admin(
    `select id from public.stock_locations
      where company_id=$1 and is_default`, [A]))[0].id;
  const mkLot = async (item: string, status: string,
                       expires: string | null, qty: number) => {
    const lot = (await admin(
      `insert into public.stock_lots(
         company_id,stock_item_id,location_id,initial_qty,status,
         expires_at,acquisition_unit_cost)
       values ($1,$2,$3,$4,$5,$6,1) returning id`,
      [A, item, locationId, qty, status, expires]))[0];
    await admin(
      `insert into public.stock_lot_balances(
         company_id,lot_id,stock_item_id,location_id,
         qty_on_hand,qty_reserved)
       values ($1,$2,$3,$4,$5,0)`,
      [A, lot.id, item, locationId, qty]);
    return lot.id as string;
  };
  lotId = await mkLot(itemId, "ativo", null, 100);
  blockedLotId = await mkLot(itemId, "bloqueado", null, 50);
  expiredLotId = await mkLot(itemId, "ativo", "2020-01-01", 50);
  await admin(
    `insert into public.stock_item_balances(
       company_id,stock_item_id,location_id,qty_on_hand,
       qty_reserved,average_unit_cost,total_value)
     values ($1,$2,$3,200,0,1,200),($1,$4,$3,0,0,0,0)`,
    [A, itemId, locationId, item2Id]);
});
after(async () => { await db.close(); });

test("grants: trigger sem EXECUTE, listas fechadas, função nova fechada",
  async () => {
    const triggerExec = await admin(
      `select count(*)::int n from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app'
         and pg_get_function_result(p.oid) = 'trigger'
         and (has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('storefront_server', p.oid,
                                     'execute')
           or has_function_privilege('anon', p.oid, 'execute'))`);
    assert.equal(triggerExec[0].n, 0);
    const anonFns = await admin(
      `select p.proname from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app'
         and has_function_privilege('anon', p.oid, 'execute')
       order by 1`);
    // F9 (042): anon perdeu USAGE no schema app;
    // slug/imagem/logo são do app_server. 049: só o helper
    // booleano de escopo público (policy da vitrine), sem
    // USAGE inalcançável como chamada direta. 053: +
    // is_public_storefront_object (policy anon estreita
    // da vitrine, booleano sobre objeto já público).
    assert.deepEqual(anonFns.map((r) => r.proname),
      ["is_public_storefront_object", "owner_public_scope"]);
    // Anexar trigger definer a tabela temporária: negado.
    await assert.rejects(db.queryAs(viewerA,
      `create temp table zz_probe (id int)`),
      /permission denied/);
    await assert.rejects(db.asStorefrontServer(sealStorefrontScope(A, null), (tx) =>
      tx.query(`select app.post_stock_operation('{}'::jsonb)`)),
      /permission denied/);
    // Função nova nasce fechada (default privileges da 038).
    await db.adminExec(
      `create function app.zz_corr_new() returns int
       language sql as $$ select 1 $$`);
    try {
      const priv = await admin(
        `select has_function_privilege('anon', oid, 'execute') anon,
                has_function_privilege('authenticated', oid,
                                       'execute') auth,
                has_function_privilege('storefront_server', oid,
                                       'execute') loja
           from pg_proc where proname = 'zz_corr_new'`);
      assert.deepEqual(
        [priv[0].anon, priv[0].auth, priv[0].loja],
        [false, false, false]);
    } finally {
      await db.adminExec(`drop function app.zz_corr_new()`);
    }
    // TRUNCATE fora dos papéis da aplicação.
    const trunc = await admin(
      `select count(*)::int n
         from information_schema.role_table_grants
        where table_schema = 'public'
          and privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER')
          and grantee in ('anon', 'authenticated',
                          'storefront_server', 'PUBLIC')`);
    assert.equal(trunc[0].n, 0);
  });

test("matriz no banco: member/viewer sem financeiro, custo, Pix, comprovante",
  async () => {
    for (const uid of [memberA, viewerA]) {
      const manual = await asRows(uid,
        `select id from public.financial_entries where id = $1`,
        [manualEntryA]);
      assert.equal(manual.length, 0);
      const pricing = await asRows(uid,
        `select id from public.pricing_settings
          where company_id = $1`, [A]);
      assert.equal(pricing.length, 0);
      const pix = await asRows(uid,
        `select pix_key from public.storefront_private_settings
          where company_id = $1`, [A]);
      assert.equal(pix.length, 0);
      const proof = await asRows(uid,
        `select id from public.sales_attachments where id = $1`,
        [proofId]);
      assert.equal(proof.length, 0);
    }
    // Member opera o título vinculado à encomenda; viewer, não.
    assert.equal((await asRows(memberA,
      `select id from public.financial_entries where id = $1`,
      [linkedEntryA])).length, 1);
    assert.equal((await asRows(viewerA,
      `select id from public.financial_entries where id = $1`,
      [linkedEntryA])).length, 0);
    assert.equal((await asRows(memberA,
      `select id from public.sales_attachments where id = $1`,
      [referenceId])).length, 1);
    assert.equal((await asRows(viewerA,
      `select id from public.sales_attachments where id = $1`,
      [referenceId])).length, 0);
    // Owner/admin leem tudo.
    for (const uid of [ownerA, adminA]) {
      assert.equal((await asRows(uid,
        `select id from public.financial_entries where id = $1`,
        [manualEntryA])).length, 1);
      assert.equal((await asRows(uid,
        `select pix_key from public.storefront_private_settings
          where company_id = $1`, [A])).length, 1);
    }
    // Liberação financeira do member abre o liberado.
    await db.adminExec(
      `update public.analytics_settings set member_financial = true
        where company_id = '${A}'`);
    try {
      assert.equal((await asRows(memberA,
        `select id from public.financial_entries where id = $1`,
        [manualEntryA])).length, 1);
      assert.equal((await asRows(memberA,
        `select id from public.pricing_settings
          where company_id = $1`, [A])).length, 1);
      assert.equal((await asRows(memberA,
        `select id from public.sales_attachments where id = $1`,
        [proofId])).length, 1);
      // Documento/Pix integral seguem owner/admin.
      assert.equal((await asRows(memberA,
        `select pix_key from public.storefront_private_settings
          where company_id = $1`, [A])).length, 0);
      assert.equal((await asRows(viewerA,
        `select id from public.financial_entries where id = $1`,
        [manualEntryA])).length, 0);
    } finally {
      await db.adminExec(
        `update public.analytics_settings
            set member_financial = false where company_id = '${A}'`);
    }
  });

test("escrita financeira: member sem liberação e viewer negados",
  async () => {
    const insertEntry = (uid: string, key: string) =>
      db.queryAs(uid,
        `insert into public.financial_entries(
           company_id,kind,description,accrual_date,due_date,
           amount,origin,idempotency_key,payload_hash)
         values ($1,'pagar','Manual forjado',current_date,
                 current_date,10,'manual',$2,$3)`,
        [A, key, "d".repeat(64)]);
    await assert.rejects(insertEntry(memberA, "corr-write-member-1"),
      /row-level security/);
    await assert.rejects(insertEntry(viewerA, "corr-write-viewer-1"),
      /row-level security|sem_acesso_a_empresa/);
    await assert.rejects(db.queryAs(viewerA,
      `select app.ensure_financial_system_categories($1)`, [A]),
      /sem_acesso_a_empresa/);
    await assert.rejects(db.queryAs(viewerA,
      `select app.ensure_financial_integration_account($1)`, [A]),
      /sem_acesso_a_empresa/);
    await db.queryAs(memberA,
      `select app.ensure_financial_system_categories($1)`, [A]);
    // Viewer não escreve nem operacional.
    await assert.rejects(db.queryAs(viewerA,
      `insert into public.customers(company_id,name)
       values ($1,'Cliente Viewer')`, [A]),
      /row-level security/);
    // Oráculos escopados.
    await assert.rejects(db.queryAs(memberA,
      `select app.company_timezone($1)`, [B]),
      /sem_acesso_a_empresa/);
    await assert.rejects(db.queryAs(viewerA,
      `select app.financial_period_locked($1, current_date)`, [A]),
      /sem_acesso_a_empresa/);
  });

test("post_stock_operation deriva saldos/custo e ignora payload fabricado",
  async () => {
    const payload = JSON.stringify({
      companyId: A, operationKind: "entrada_manual",
      idempotencyKey: "corr-post-fabricado-1",
      payloadHash: "e".repeat(64),
      lines: [{ lineNumber: 1, stockItemId: itemId, lotId,
                locationId, qtyDelta: 10, unitCost: 2,
                totalCost: 99999, balanceQtyAfter: 9999,
                lotBalanceQtyAfter: 9999,
                averageCostBefore: 999, averageCostAfter: 999 }],
      itemBalances: [{ stockItemId: itemId, locationId,
                       qtyOnHand: 9999, qtyReserved: 0,
                       averageUnitCost: 999, totalValue: 999999 }],
      lotBalances: [{ lotId, stockItemId: itemId, locationId,
                      qtyOnHand: 9999, qtyReserved: 0 }],
    });
    await db.queryAs(memberA,
      `select app.post_stock_operation($1::jsonb)`, [payload]);
    const item = (await admin(
      `select qty_on_hand, qty_reserved, average_unit_cost,
              total_value
         from public.stock_item_balances
        where company_id = $1 and stock_item_id = $2
          and location_id = $3`, [A, itemId, locationId]))[0];
    assert.equal(Number(item.qty_on_hand), 210);
    assert.equal(Number(item.total_value), 220);
    assert.ok(Math.abs(Number(item.average_unit_cost)
      - 220 / 210) < 0.000001);
    const lot = (await admin(
      `select qty_on_hand from public.stock_lot_balances
        where company_id = $1 and lot_id = $2`, [A, lotId]))[0];
    assert.equal(Number(lot.qty_on_hand), 110);
    // Saída com custo fabricado sai pelo médio vigente.
    const out = JSON.stringify({
      companyId: A, operationKind: "saida_manual",
      idempotencyKey: "corr-post-saida-0001",
      payloadHash: "f".repeat(64),
      lines: [{ lineNumber: 1, stockItemId: itemId, lotId,
                locationId, qtyDelta: -10, unitCost: 999,
                totalCost: -9990 }],
      itemBalances: [], lotBalances: [],
    });
    await db.queryAs(memberA,
      `select app.post_stock_operation($1::jsonb)`, [out]);
    const after = (await admin(
      `select qty_on_hand, total_value
         from public.stock_item_balances
        where company_id = $1 and stock_item_id = $2
          and location_id = $3`, [A, itemId, locationId]))[0];
    assert.equal(Number(after.qty_on_hand), 200);
    assert.ok(Math.abs(Number(after.total_value) - 209.52381)
      < 0.001);
    // Lote de outro item é incompatível.
    const bad = JSON.stringify({
      companyId: A, operationKind: "entrada_manual",
      idempotencyKey: "corr-post-incompativel",
      payloadHash: "1".repeat(64),
      lines: [{ lineNumber: 1, stockItemId: item2Id, lotId,
                locationId, qtyDelta: 1, unitCost: 1 }],
    });
    await assert.rejects(db.queryAs(memberA,
      `select app.post_stock_operation($1::jsonb)`, [bad]),
      /lote_incompativel/);
  });

test("reserva rejeita lote bloqueado/vencido/incompatível/acima do saldo",
  async () => {
    const payload = (lot: string, item: string, qty: number,
                     key: string) => JSON.stringify({
      companyId: A, idempotencyKey: key,
      payloadHash: "2".repeat(64), sourceType: "encomenda",
      sourceId: orderA, sourceKind: "produtos",
      lines: [{ stockItemId: item, lotId: lot, locationId,
                qtyReserved: qty }],
    });
    await assert.rejects(db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb)`,
      [payload(blockedLotId, itemId, 1, "corr-res-bloqueado-1")]),
      /lote_incompativel/);
    await assert.rejects(db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb)`,
      [payload(expiredLotId, itemId, 1, "corr-res-vencido-001")]),
      /lote_incompativel/);
    await assert.rejects(db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb)`,
      [payload(lotId, item2Id, 1, "corr-res-incompativel")]),
      /lote_incompativel/);
    await assert.rejects(db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb)`,
      [payload(lotId, itemId, 100000, "corr-res-acima-saldo")]),
      /estoque_insuficiente/);
    const ok = await db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb) result`,
      [payload(lotId, itemId, 10, "corr-res-ok-00000001")]);
    assert.equal((ok.rows[0] as any).result.deduplicated, false);
  });

test("log_audit: allowlist, papel, loja e volume", async () => {
    await assert.rejects(db.queryAs(viewerA,
      `select app.log_audit($1,'create','categories',$1,'{}'::jsonb)`,
      [A]), /sem_acesso_a_empresa/);
    await assert.rejects(db.queryAs(memberA,
      `select app.log_audit($1,'forjado','categories',$1,'{}'::jsonb)`,
      [A]), /auditoria_invalida/);
    await assert.rejects(db.queryAs(memberA,
      `select app.log_audit($1,'create','financial_entries',$1,
              '{}'::jsonb)`, [A]), /auditoria_nao_permitida/);
    await assert.rejects(db.asStorefrontServer(sealStorefrontScope(A, null), (tx) =>
      tx.query(
        `select app.log_audit($1,'create','categories',$1,
                '{}'::jsonb)`, [A])), /auditoria_nao_permitida/);
    await db.asStorefrontServer(sealStorefrontScope(A, null), (tx) =>
      tx.query(
        `select app.log_audit($1,'storefront_checkout',
                'sales_orders',$2,'{}'::jsonb)`, [A, orderA]));
    const huge = JSON.stringify({ blob: "x".repeat(20000) });
    await assert.rejects(db.queryAs(memberA,
      `select app.log_audit($1,'create','categories',$1,$2::jsonb)`,
      [A, huge]), /auditoria_invalida/);
    // Volume por ator: 300/min passa, o próximo bate no teto.
    await db.asUser(auditMemberA, async (tx) => {
      for (let i = 0; i < 300; i++) {
        await tx.query(
          `select app.log_audit($1,'create','categories',$1,
                  '{}'::jsonb)`, [A]);
      }
      await tx.query(`savepoint corr_vol`);
      await assert.rejects(tx.query(
        `select app.log_audit($1,'create','categories',$1,
                '{}'::jsonb)`, [A]), /auditoria_volume_excedido/);
      await tx.query(`rollback to savepoint corr_vol`);
    });
  });

test("loja mínima: sem clientes/custos/financeiro/Pix geral nem outra empresa",
  async () => {
    await db.asStorefrontServer(sealStorefrontScope(A, null), async (tx) => {
      const manual = await tx.query(
        `select id from public.customers where id = $1`,
        [customerA]);
      assert.equal(manual.rows.length, 0);
      const entry = await tx.query(
        `select id from public.financial_entries where id = $1`,
        [manualEntryA]);
      assert.equal(entry.rows.length, 0);
      await rejectsInTx(tx,
        `select pix_key from public.storefront_private_settings
          where company_id = $1`, [A], /permission denied/);
      await rejectsInTx(tx,
        `select * from public.stock_item_balances limit 1`, [],
        /permission denied/);
      await rejectsInTx(tx,
        `select * from public.stock_lots limit 1`, [],
        /permission denied/);
      await rejectsInTx(tx,
        `select * from public.production_member_capacity limit 1`,
        [], /permission denied/);
      const pix = await tx.query(
        `select pix_key from app.storefront_pix_for_checkout($1)`,
        [A]);
      assert.equal((pix.rows[0] as any).pix_key,
        "pix-a@example.com");
      await tx.query(`savepoint corr_pix`);
      await assert.rejects(tx.query(
        `select pix_key from app.storefront_pix_for_checkout($1)`,
        [B]), /sem_acesso_a_empresa/);
      await tx.query(`rollback to savepoint corr_pix`);
      // Trava do checkout só na própria empresa.
      await tx.query(
        `select app.storefront_checkout_lock($1, now(), null, $2)`,
        [A, "corr-checkout-key-1"]);
      await tx.query(`savepoint corr_lock`);
      await assert.rejects(tx.query(
        `select app.storefront_checkout_lock($1, now(), null, $2)`,
        [B, "corr-checkout-key-1"]), /sem_acesso_a_empresa/);
      await tx.query(`rollback to savepoint corr_lock`);
    });
  });

test("contexto cruzado: GUC forjado ignorado (claims mandam, 043)",
  async () => {
    await db.asStorefrontServer(sealStorefrontScope(A, null), async (tx) => {
      await tx.query(`select set_config('app.user_id', $1, true)`,
        [ownerB]);
      const r = (await tx.query(
        `select app.current_user_id() uid,
                app.is_company_member($1) member_b,
                app.has_company_role($1, array['owner']) owner_b,
                app.actor_role($1) role_b`, [B])).rows[0] as any;
      assert.equal(r.uid, null);
      assert.equal(r.member_b, false);
      assert.equal(r.owner_b, false);
      assert.equal(r.role_b, null);
    });
    await db.asUser(memberA, async (tx) => {
      await tx.query(
        `select set_config('app.actor_kind', 'loja', true)`);
      await tx.query(`select set_config('app.company_id', $1, true)`,
        [B]);
      const r = (await tx.query(
        `select app.is_storefront_for($1) loja_b,
                app.is_company_member($1) member_b,
                app.current_user_id() uid`, [B])).rows[0] as any;
      assert.equal(r.loja_b, false);
      assert.equal(r.member_b, false);
      // GUC forjado é ignorado (043): a identidade continua a
      // das claims afirmadas pelo servidor, não some nem troca.
      assert.equal(r.uid, memberA);
    });
  });

test("expiração tolerante, extend com teto e ensure idempotente",
  async () => {
    const mkReservation = async (key: string, status: string,
                                 expires: string) =>
      (await admin(
        `insert into public.stock_reservations(
           company_id,status,source_type,source_id,source_kind,
           idempotency_key,payload_hash,expires_at)
         values ($1,$2,'loja',$3,'espera',$4,$5,$6) returning id`,
        [A, status, orderA, key, "3".repeat(64), expires]))[0].id;
    const past = new Date(Date.now() - 3600_000).toISOString();
    const future = new Date(Date.now() + 3600_000).toISOString();
    await mkReservation("corr-exp-ativa-00001", "ativa", past);
    await mkReservation("corr-exp-liberada-001", "liberada", past);
    // 2.8: viewer não expira (deriva na leitura); writer sim.
    await assert.rejects(db.queryAs(viewerA,
      `select app.expire_stock_reservations($1) result`, [A]),
      /sem_acesso_a_empresa/);
    const first = await db.queryAs(memberA,
      `select app.expire_stock_reservations($1) result`, [A]);
    assert.equal(Number((first.rows[0] as any).result.expired), 1);
    const second = await db.queryAs(memberA,
      `select app.expire_stock_reservations($1) result`, [A]);
    assert.equal(Number((second.rows[0] as any).result.expired), 0);
    // Extend não ressuscita vencido nem passa do teto.
    await mkReservation("corr-ext-vencida-001", "ativa", past);
    const ext = await db.queryAs(memberA,
      `select app.extend_storefront_stock_hold($1,$2,$3) result`,
      [A, orderA, future]);
    assert.equal(Number((ext.rows[0] as any).result.extended), 0);
    await assert.rejects(db.queryAs(memberA,
      `select app.extend_storefront_stock_hold($1,$2,$3)`,
      [A, orderA,
       new Date(Date.now() + 40 * 86400_000).toISOString()]),
      /prazo_invalido/);
    // ensure_stock_item idempotente e fechado para viewer.
    const one = await db.queryAs(memberA,
      `select app.ensure_stock_item_for_ingredient($1,$2) id`,
      [A, ingredientId]);
    const two = await db.queryAs(memberA,
      `select app.ensure_stock_item_for_ingredient($1,$2) id`,
      [A, ingredientId]);
    assert.equal((one.rows[0] as any).id, itemId);
    assert.equal((two.rows[0] as any).id, itemId);
    await assert.rejects(db.queryAs(viewerA,
      `select app.ensure_stock_item_for_ingredient($1,$2)`,
      [A, ingredientId]), /sem_acesso_a_empresa/);
  });
