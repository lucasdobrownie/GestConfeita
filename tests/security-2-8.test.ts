import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database, sealStorefrontScope } from "../lib/db/client";
import { getStockReservation } from "../lib/repositories/stock-contract";
import {
  rebuildStockBalances, verifyStockBalances,
} from "../lib/repositories/stock";

// Etapa 2, subetapa 2.8 (migrations 047/048): definer por ator
// positivo, A3 reserva/lote/rebuild, A4 log_audit, cupom por
// função e contadores internalizados — negativos por papel
// (owner/admin/member/viewer/outsider/loja) em SQL direto.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a2222222-2222-4222-8222-222222222222";
const memberA = "a3333333-3333-4333-8333-333333333333";
const viewerA = "a4444444-4444-4444-8444-444444444444";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const HASH = "c".repeat(64);

let db: Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inventory: any;
let customerA: string, orderManual: string, orderLoja: string;
let itemA: string, locationA: string, lotA: string;
let attachmentA: string, couponA: string;

const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];
const asRows = async (uid: string, sql: string, params?: unknown[]) =>
  (await db.queryAs(uid, sql, params)).rows as any[];
const one = async (uid: string, sql: string, params?: unknown[]) =>
  (await asRows(uid, sql, params))[0];
const lojaA = <T>(fn: (tx: any) => Promise<T>) =>
  db.asStorefrontServer(sealStorefrontScope(A, null), fn);
async function rejectsLoja(sql: string, params: unknown[],
                           pattern: RegExp) {
  await assert.rejects(
    lojaA(async (tx) => { await tx.query(sql, params); }), pattern);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  inventory = await import("../scripts/db-inventory.mjs" as string);
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-28'),
      ('${B}','Empresa B','empresa-b-28');
    insert into public.profiles(id,display_name,email) values
      ('${ownerA}','Dona A','dona-a28@example.com'),
      ('${adminA}','Admin A','admin-a28@example.com'),
      ('${memberA}','Equipe A','equipe-a28@example.com'),
      ('${viewerA}','Leitora A','leitora-a28@example.com'),
      ('${ownerB}','Dona B','dona-b28@example.com');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
           ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
           ('${B}','${ownerB}','owner');
    insert into public.analytics_settings(company_id) values ('${A}');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name) values
      ('${A}','loja-a-28',true,'Loja A'),
      ('${B}','loja-b-28',true,'Loja B');
  `);
  customerA = (await admin(
    `insert into public.customers(company_id,name,source)
     values ($1,'Cliente A','loja') returning id`, [A]))[0].id;
  const mkOrder = async (origin: string, channel: string,
                         number: number) => (await admin(
    `insert into public.sales_orders(
       company_id,customer_id,document_kind,status,origin,
       approval_channel,order_number,order_year,subtotal_amount,total_amount)
     values ($1,$2,'encomenda','confirmado',$3,$4,$5,2026,100,100)
     returning id`, [A, customerA, origin, channel, number]))[0].id;
  orderManual = await mkOrder("pedido_rapido", "presencial", 2801);
  orderLoja = await mkOrder("loja", "loja", 2802);
  attachmentA = (await admin(
    `insert into public.sales_attachments(
       company_id,sales_order_id,purpose,storage_path,original_name,mime_type,
       size_bytes,sha256,uploaded_by)
     values ($1,$2,'comprovante','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/prova.pdf','prova.pdf','application/pdf',
             10,$3,$4) returning id`,
    [A, orderManual, HASH, ownerA]))[0].id;
  couponA = (await admin(
    `insert into public.storefront_coupons(
       company_id,code,coupon_type,value,min_subtotal_amount)
     values ($1,'BEMVINDO10','percentual',10,50) returning id`,
    [A]))[0].id;
  const ingredient = (await admin(
    `insert into public.ingredients(company_id,name,base_unit_code)
     values ($1,'Chocolate 28','g') returning id`, [A]))[0];
  itemA = (await admin(
    `select id from public.stock_items
      where company_id=$1 and ingredient_id=$2`,
    [A, ingredient.id]))[0].id;
  locationA = (await admin(
    `select id from public.stock_locations
      where company_id=$1 and is_default`, [A]))[0].id;
  lotA = (await admin(
    `insert into public.stock_lots(
       company_id,stock_item_id,location_id,initial_qty)
     values ($1,$2,$3,100) returning id`,
    [A, itemA, locationA]))[0].id;
  await admin(
    `insert into public.stock_lot_balances(
       company_id,lot_id,stock_item_id,location_id,
       qty_on_hand,qty_reserved)
     values ($1,$2,$3,$4,100,0)`, [A, lotA, itemA, locationA]);
  await admin(
    `insert into public.stock_item_balances(
       company_id,stock_item_id,location_id,qty_on_hand,
       qty_reserved,average_unit_cost,total_value)
     values ($1,$2,$3,100,0,1,100)`, [A, itemA, locationA]);
});
after(async () => { await db.close(); });

test("047: member_release só aninhado; helpers da loja fechados",
  async () => {
    await assert.rejects(asRows(memberA,
      `select app.member_release($1,'financial')`, [A]),
      /permission denied/);
    await rejectsLoja(
      `select app.member_release($1,'financial')`, [A],
      /permission denied/);
    // Aninhado continua: can_read_financial chama member_release.
    assert.equal((await one(memberA,
      `select app.can_read_financial($1) v`, [A])).v, false);
    assert.equal((await one(ownerA,
      `select app.can_read_financial($1) v`, [A])).v, true);
    for (const fn of ["can_read_personal", "can_read_commercial",
                      "can_write_financial", "company_timezone"]) {
      await rejectsLoja(`select app.${fn}($1)`, [A],
        /permission denied/);
    }
    await rejectsLoja(
      `select app.financial_period_locked($1,current_date)`, [A],
      /permission denied/);
    await rejectsLoja(
      `select app.financial_category_compatible($1,null,array['x'])`,
      [A], /permission denied/);
    // View operacional da loja não quebra (EXECUTE como dono).
    const view = await lojaA(async (tx) => (await tx.query(
      `select count(*)::int n from public.sales_orders_operational
        where company_id=$1`, [A])).rows);
    assert.ok(view[0].n >= 1); // só origin='loja' p/ loja
    // viewer_operational_allowed: membro/loja sim, outsider não.
    assert.equal((await one(viewerA,
      `select app.viewer_operational_allowed($1) v`, [A])).v, true);
    assert.equal((await one(ownerB,
      `select app.viewer_operational_allowed($1) v`, [A])).v, false);
    const lojaB = await lojaA(async (tx) => (await tx.query(
      `select app.viewer_operational_allowed($1) v`, [B])).rows);
    assert.equal(lojaB[0].v, false);
  });

test("047: production load/capacity W/L e anexo só writer",
  async () => {
    await assert.rejects(asRows(viewerA,
      `select app.storefront_production_load($1,current_date,now())`,
      [A]), /sem_acesso_a_empresa/);
    await assert.rejects(asRows(viewerA,
      `select * from app.storefront_production_capacity($1)`, [A]),
      /sem_acesso_a_empresa/);
    assert.equal(Number((await one(memberA,
      `select app.storefront_production_load($1,current_date,now()) v`,
      [A])).v), 0);
    const lojaLoad = await lojaA(async (tx) => (await tx.query(
      `select app.storefront_production_load($1,current_date,now()) v`,
      [A])).rows);
    assert.equal(Number(lojaLoad[0].v), 0);
    assert.equal((await one(viewerA,
      `select app.sales_attachment_purpose($1,$2) v`,
      [A, attachmentA])).v, null);
    assert.equal((await one(memberA,
      `select app.sales_attachment_purpose($1,$2) v`,
      [A, attachmentA])).v, "comprovante");
    assert.equal((await one(ownerB,
      `select app.sales_attachment_purpose($1,$2) v`,
      [A, attachmentA])).v, null);
  });

test("047: ai_quota_usage viewer/member só período corrente",
  async () => {
    const current = (await admin(
      `select date_trunc('month',
         now() at time zone 'America/Recife')::date::text d`))[0].d;
    const past = (await admin(
      `select (date_trunc('month',
         now() at time zone 'America/Recife')
         - interval '1 month')::date::text d`))[0].d;
    for (const [period, key] of [[current, "quota-28-atual-01"],
                                 [past, "quota-28-passado1"]]) {
      await admin(
        `insert into public.ai_quota_reservations(
           company_id,user_id,period_start,status,reserved_calls,
           reserved_tokens,consumed_calls,consumed_tokens,
           idempotency_key,payload_hash,expires_at,consumed_at)
         values ($1,$2,$3,'consumido',1,10,2,20,$4,$5,
                 now()+interval '1 day',now())`,
        [A, ownerA, period, key, HASH]);
    }
    for (const uid of [viewerA, memberA]) {
      assert.equal(Number((await one(uid,
        `select calls_used from app.ai_quota_usage($1,$2::date)`,
        [A, current])).calls_used), 2);
      assert.equal((await asRows(uid,
        `select * from app.ai_quota_usage($1,$2::date)`,
        [A, past])).length, 0);
    }
    assert.equal(Number((await one(ownerA,
      `select calls_used from app.ai_quota_usage($1,$2::date)`,
      [A, past])).calls_used), 2);
    assert.equal((await asRows(ownerB,
      `select * from app.ai_quota_usage($1,$2::date)`,
      [A, current])).length, 0);
  });

test("047/A3: reserva valida origem, kind, hash e dedup",
  async () => {
    const base = {
      companyId: A, sourceType: "encomenda",
      sourceId: orderManual, sourceKind: "produtos",
      payloadHash: "d".repeat(64),
      lines: [{ stockItemId: itemA, lotId: lotA,
                locationId: locationA, qtyReserved: 10 }],
    };
    const call = (uid: string, payload: unknown) =>
      asRows(uid, `select app.create_stock_reservation($1::jsonb) r`,
        [JSON.stringify(payload)]);
    await assert.rejects(call(memberA, { ...base,
      idempotencyKey: "res-28-sem-origem1", sourceId: null }),
      /reserva_invalida/);
    await assert.rejects(call(memberA, { ...base,
      idempotencyKey: "res-28-kind-vazio1", sourceKind: "" }),
      /reserva_invalida/);
    await assert.rejects(call(memberA, { ...base,
      idempotencyKey: "res-28-kind-longo1",
      sourceKind: "x".repeat(81) }), /reserva_invalida/);
    await assert.rejects(call(memberA, { ...base,
      idempotencyKey: "res-28-hash-ruim01", payloadHash: "xyz" }),
      /reserva_invalida/);
    await assert.rejects(call(memberA, { ...base,
      idempotencyKey: "res-28-origem-fake",
      sourceId: "99999999-9999-4999-8999-999999999999" }),
      /origem_reserva_invalida/);
    await assert.rejects(call(memberA, { ...base,
      idempotencyKey: "res-28-producao-fk",
      sourceType: "producao" }), /origem_reserva_invalida/);
    // Loja não reserva para pedido manual.
    await rejectsLoja(
      `select app.create_stock_reservation($1::jsonb)`,
      [JSON.stringify({ ...base, sourceType: "loja",
        sourceKind: "espera", sourceId: orderManual,
        idempotencyKey: "res-28-loja-manual",
        expiresAt: new Date(Date.now() + 3600_000).toISOString() })],
      /origem_reserva_invalida/);
    // Sintético *_futura continua aceito; dedup confere linhas.
    const fut = { ...base, sourceType: "encomenda_futura",
      sourceId: "88888888-8888-4888-8888-888888888888",
      idempotencyKey: "res-28-futura-0001" };
    const created = await call(memberA, fut);
    assert.equal(created[0].r.deduplicated, false);
    const replay = await call(memberA, fut);
    assert.equal(replay[0].r.deduplicated, true);
    assert.equal(replay[0].r.reservationId,
      created[0].r.reservationId);
    await assert.rejects(call(memberA, { ...fut,
      lines: [{ ...base.lines[0], qtyReserved: 5 }] }),
      /idempotencia_conflito/);
    await assert.rejects(call(memberA, { ...fut,
      sourceKind: "outro" }), /idempotencia_conflito/);
    // Viewer não reserva nem expira.
    await assert.rejects(call(viewerA, { ...base,
      idempotencyKey: "res-28-viewer-0001" }),
      /sem_acesso_a_empresa/);
    await assert.rejects(asRows(viewerA,
      `select app.expire_stock_reservations($1)`, [A]),
      /sem_acesso_a_empresa/);
  });

test("047: viewer deriva vencido na leitura sem escrever",
  async () => {
    const reservation = (await admin(
      `insert into public.stock_reservations(
         company_id,status,source_type,source_id,source_kind,
         idempotency_key,payload_hash,expires_at)
       values ($1,'ativa','encomenda',$2,'produtos',
               'res-28-vencida-001',$3,now()-interval '1 hour')
       returning id`, [A, orderManual, HASH]))[0];
    const detail = await getStockReservation(db,
      { userId: viewerA, companyId: A }, reservation.id);
    assert.equal(detail.status, "expirada");
    const stored = (await admin(
      `select status from public.stock_reservations where id=$1`,
      [reservation.id]))[0];
    assert.equal(stored.status, "ativa");
    // Writer expira de verdade.
    const expired = await one(memberA,
      `select app.expire_stock_reservations($1) r`, [A]);
    assert.ok(Number(expired.r.expired) >= 1);
  });

test("047/A3: lote reason≤500 e no-op sem auditoria", async () => {
  const audits = async () => Number((await admin(
    `select count(*)::int n from public.audit_logs
      where company_id=$1 and action='set_stock_lot_status'
        and entity_id=$2`, [A, lotA]))[0].n);
  const beforeCount = await audits();
  await assert.rejects(asRows(memberA,
    `select app.set_stock_lot_status($1,$2,'quarentena',$3)`,
    [A, lotA, "x".repeat(501)]), /motivo_muito_longo/);
  const noop = await one(memberA,
    `select app.set_stock_lot_status($1,$2,'ativo',null) r`,
    [A, lotA]);
  assert.equal(noop.r.noop, true);
  assert.equal(await audits(), beforeCount);
  await one(memberA,
    `select app.set_stock_lot_status($1,$2,'quarentena',$3) r`,
    [A, lotA, "suspeita de contaminação"]);
  assert.equal(await audits(), beforeCount + 1);
  await one(memberA,
    `select app.set_stock_lot_status($1,$2,'ativo',null) r`,
    [A, lotA]);
});

test("047/A3: rebuild recalcula reservado, órfão e lote ausente",
  async () => {
    // Corrompe: reservado errado, saldo órfão em outro local,
    // saldo do lote apagado. Verify acusa; rebuild corrige.
    await admin(
      `update public.stock_item_balances set qty_reserved=999
        where company_id=$1 and stock_item_id=$2`, [A, itemA]);
    const otherLocation = (await admin(
      `insert into public.stock_locations(company_id,name)
       values ($1,'Depósito 28') returning id`, [A]))[0].id;
    await admin(
      `insert into public.stock_item_balances(
         company_id,stock_item_id,location_id,qty_on_hand,
         qty_reserved,average_unit_cost,total_value)
       values ($1,$2,$3,7,7,1,7)`, [A, itemA, otherLocation]);
    await admin(
      `delete from public.stock_lot_balances
        where company_id=$1 and lot_id=$2`, [A, lotA]);
    const ownerCtx = { userId: ownerA, companyId: A };
    const broken = await verifyStockBalances(db, ownerCtx);
    assert.equal(broken.ok, false);
    assert.ok(broken.mismatches.some(
      (m: any) => m.kind === "reservado"));
    const rebuilt = await rebuildStockBalances(db, ownerCtx);
    assert.equal(rebuilt.ok, true);
    const fixed = await verifyStockBalances(db, ownerCtx);
    assert.equal(fixed.ok, true, JSON.stringify(fixed.mismatches));
    const orphan = await admin(
      `select count(*)::int n from public.stock_item_balances
        where company_id=$1 and location_id=$2`,
      [A, otherLocation]);
    assert.equal(orphan[0].n, 0);
    const lotBalance = (await admin(
      `select qty_reserved from public.stock_lot_balances
        where company_id=$1 and lot_id=$2`, [A, lotA]))[0];
    assert.ok(lotBalance);
    await assert.rejects(
      rebuildStockBalances(db, { userId: memberA, companyId: A }),
      /requer_administrador|administrador/);
  });

test("047/A4: log_audit entity, actorKind e denylist", async () => {
  await assert.rejects(asRows(memberA,
    `select app.log_audit($1,'create','categories',null,'{}'::jsonb)`,
    [A]), /auditoria_invalida/);
  // Exceções legítimas atuais continuam.
  await one(memberA,
    `select app.log_audit($1,'read_all','internal_notifications',
       null,'{}'::jsonb) id`, [A]);
  await one(ownerA,
    `select app.log_audit($1,'update','ai_settings',null,'{}'::jsonb) id`,
    [A]);
  const forged = await one(memberA,
    `select app.log_audit($1,'create','categories',$1,$2::jsonb) id`,
    [A, JSON.stringify({ actorKind: "loja", token: "segredo",
      document: "52998224725", pixKey: "x@y.z", name: "ok" })]);
  const row = (await admin(
    `select summary from public.audit_logs where id=$1`,
    [forged.id]))[0];
  assert.equal(row.summary.actorKind, undefined);
  assert.equal(row.summary.token, undefined);
  assert.equal(row.summary.document, undefined);
  assert.equal(row.summary.pixKey, undefined);
  assert.equal(row.summary.name, "ok");
  const legit = await one(memberA,
    `select app.log_audit($1,'create','categories',$1,$2::jsonb) id`,
    [A, JSON.stringify({ actorKind: "equipe" })]);
  assert.equal((await admin(
    `select summary from public.audit_logs where id=$1`,
    [legit.id]))[0].summary.actorKind, "equipe");
  // Loja: actorKind é sempre loja, mesmo forjando equipe.
  const lojaAudit = await lojaA(async (tx) => (await tx.query(
    `select app.log_audit($1,'storefront_checkout','sales_orders',
       $2,$3::jsonb) id`,
    [A, orderLoja, JSON.stringify({ actorKind: "equipe" })])).rows);
  assert.equal((await admin(
    `select summary from public.audit_logs where id=$1`,
    [lojaAudit[0].id]))[0].summary.actorKind, "loja");
});

test("047: cupom só por função escopada da loja", async () => {
  const found = await lojaA(async (tx) => (await tx.query(
    `select * from app.storefront_evaluate_coupon($1,$2,$3)`,
    [A, "BEMVINDO10", HASH])).rows);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, couponA);
  assert.equal(Number(found[0].uses_total), 0);
  assert.equal(found[0].code, undefined);
  const missing = await lojaA(async (tx) => (await tx.query(
    `select * from app.storefront_evaluate_coupon($1,$2,$3)`,
    [A, "NAOEXISTE1", HASH])).rows);
  assert.equal(missing.length, 0);
  await rejectsLoja(
    `select * from app.storefront_evaluate_coupon($1,$2,$3)`,
    [B, "BEMVINDO10", HASH], /sem_acesso_a_empresa/);
  await assert.rejects(asRows(memberA,
    `select * from app.storefront_evaluate_coupon($1,$2,$3)`,
    [A, "BEMVINDO10", HASH]), /permission denied/);
  await rejectsLoja(`select * from public.storefront_coupons`, [],
    /permission denied/);
  await rejectsLoja(
    `select contact_hash from public.storefront_coupon_redemptions`,
    [], /permission denied/);
  const cols = await lojaA(async (tx) => (await tx.query(
    `select id, company_id, storefront_order_id, sales_order_id,
            status from public.storefront_coupon_redemptions
      where company_id=$1`, [A])).rows);
  assert.ok(Array.isArray(cols));
});

test("048: produção numera no insert; explícito rejeitado",
  async () => {
    let seq = 0;
    const insert = (uid: string, number: unknown) => asRows(uid,
      `insert into public.production_orders(
         company_id,order_number,order_year,kind,mode,status,
         name_snapshot,qty_allocated_total,qty_planned,
         creation_key,idempotency_key,payload_hash)
       values ($1,$2,2026,'manual_estoque','manual_sem_ficha',
               'planejada','Fornada 28',1,1,$3,$3,$4)
       returning order_number, order_year`,
      [A, number, `prod-28-${++seq}-chave`, HASH]);
    const first = await insert(memberA, null);
    assert.ok(Number(first[0].order_number) >= 1);
    const second = await insert(adminA, null);
    assert.equal(Number(second[0].order_number),
      Number(first[0].order_number) + 1);
    await assert.rejects(insert(memberA, 999), /numero_explicito/);
    await assert.rejects(insert(viewerA, null),
      /row-level security|permission denied/);
  });

test("048: emissão/aprovação de vendas alocam na transição",
  async () => {
    const draft = (await asRows(memberA,
      `insert into public.sales_orders(
         company_id,customer_id,document_kind,status,origin,
         subtotal_amount,total_amount,version)
       values ($1,$2,'orcamento','orcamento_rascunho','orcamento',
               100,100,1) returning id, quote_number`,
      [A, customerA]))[0];
    assert.equal(draft.quote_number, null);
    const issued = (await asRows(memberA,
      `update public.sales_orders
          set status='orcamento', quote_number=null, quote_year=2026,
              issued_at=now(), valid_until=now()+interval '7 days',
              version=version+1
        where company_id=$1 and id=$2
        returning quote_number, quote_year`,
      [A, draft.id]))[0];
    assert.ok(Number(issued.quote_number) >= 1);
    const approved = (await asRows(memberA,
      `update public.sales_orders
          set document_kind='encomenda', status='aguardando_sinal',
              order_number=null, order_year=2026,
              approved_at=now(), converted_at=now(),
              approval_channel='presencial', version=version+1
        where company_id=$1 and id=$2
        returning order_number, quote_number`,
      [A, draft.id]))[0];
    assert.ok(Number(approved.order_number) >= 1);
    assert.equal(approved.quote_number, issued.quote_number);
    // Número emitido não muda nem por SQL direto.
    await assert.rejects(asRows(memberA,
      `update public.sales_orders set order_number=999,
              version=version+1
        where company_id=$1 and id=$2`, [A, draft.id]),
      /numero_documento_imutavel|numero_explicito/);
  });

test("048/047: trava de inventário aprova e reprova regressão",
  async () => {
    const client = {
      query: async (sql: string, params?: unknown[]) =>
        db.adminQuery(sql, params),
    };
    const inv = await inventory.collectInventory(client);
    const gate = inventory.evaluateGate(inv);
    assert.deepEqual(gate.failures, [],
      gate.failures.join("\n"));
    const regressed = structuredClone(inv);
    regressed.subetapa28.fnExecute.push({
      sig: "app.member_release(uuid,text)",
      role: "authenticated", fn_exists: true, can_execute: true,
    });
    regressed.subetapa28.counterGrants.push({
      tbl: "sales_document_counters", role: "authenticated",
      sel: true, ins: false, upd: false, del: false,
    });
    regressed.subetapa28.couponLoja.coupon_select = true;
    const bad = inventory.evaluateGate(regressed);
    assert.ok(bad.failures.length >= 3, bad.failures.join("\n"));
  });
