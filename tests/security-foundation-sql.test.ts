import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database, sealStorefrontScope } from "../lib/db/client";
import { audit } from "../lib/repositories";

// Etapa 1 (frente SQL): governança, auditoria, companies,
// contadores, grants e escopo da loja provados por SQL sob os
// papéis reais (authenticated por papel, storefront_server com
// contexto de empresa, anon). PGlite é uma conexão só: a lógica
// das travas é provada aqui; concorrência entre conexões exige
// PostgreSQL real (Etapa 6).

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a2222222-2222-4222-8222-222222222222";
const memberA = "a3333333-3333-4333-8333-333333333333";
const viewerA = "a4444444-4444-4444-8444-444444444444";
const extraA = "a5555555-5555-4555-8555-555555555555";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const adminB = "b2222222-2222-4222-8222-222222222222";

let db: Database;
let customerA: string, customerB: string;
let entryB: string;

const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];

// Erro esperado dentro de transação aberta aborta o bloco;
// savepoint permite continuar conferindo na mesma transação.
async function rejectsInTx(
  tx: { query: (sql: string, params?: unknown[]) => Promise<any> },
  sql: string, params: unknown[], pattern: RegExp,
) {
  await tx.query(`savepoint seg_probe`);
  try {
    await tx.query(sql, params);
  } catch (e) {
    await tx.query(`rollback to savepoint seg_probe`);
    assert.match(String((e as Error).message), pattern);
    return;
  }
  await tx.query(`rollback to savepoint seg_probe`);
  assert.fail(`esperava rejeição ${pattern}: ${sql}`);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-seg'),
      ('${B}','Empresa B','empresa-b-seg');
    insert into public.profiles(id,display_name,email) values
      ('${ownerA}','Dona A','dona-a@example.com'),
      ('${adminA}','Admin A','admin-a@example.com'),
      ('${memberA}','Equipe A','equipe-a@example.com'),
      ('${viewerA}','Leitora A','leitora-a@example.com'),
      ('${extraA}','Extra A','extra-a@example.com'),
      ('${ownerB}','Dona B','dona-b@example.com'),
      ('${adminB}','Admin B','admin-b@example.com');
    insert into public.company_members(company_id,user_id,role)
    values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner'),('${B}','${adminB}','admin');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name) values
      ('${A}','loja-a-seg',true,'Loja A'),
      ('${B}','loja-b-seg',true,'Loja B');
    insert into public.storefront_private_settings(
      company_id,pix_key,pix_key_type,pix_receiver_name) values
      ('${A}','pix-a@example.com','email','Empresa A'),
      ('${B}','pix-b@example.com','email','Empresa B');
  `);
  customerA = (await admin(
    `insert into public.customers(company_id,name)
     values ($1,'Cliente A') returning id`, [A]))[0].id;
  customerB = (await admin(
    `insert into public.customers(company_id,name)
     values ($1,'Cliente B') returning id`, [B]))[0].id;
  entryB = (await admin(
    `insert into public.financial_entries(
       company_id,kind,description,accrual_date,due_date,amount,
       idempotency_key,payload_hash)
     values ($1,'receber','Título B',current_date,current_date,
             100,'seg-entry-b-0001',$2) returning id`,
    [B, "b".repeat(64)]))[0].id;
});
after(async () => { await db.close(); });

test("governança: admin não concede owner/admin nem a si mesmo",
  async () => {
    await assert.rejects(db.queryAs(adminA,
      `insert into public.company_members values ($1,$2,'owner')`,
      [A, extraA]), /somente_proprietario/);
    await assert.rejects(db.queryAs(adminA,
      `insert into public.company_members values ($1,$2,'admin')`,
      [A, extraA]), /somente_proprietario/);
    await assert.rejects(db.queryAs(adminA,
      `update public.company_members set role='owner'
        where company_id=$1 and user_id=$2`, [A, adminA]),
      /somente_proprietario/);
    await assert.rejects(db.queryAs(adminA,
      `update public.company_members set role='owner'
        where company_id=$1 and user_id=$2`, [A, memberA]),
      /somente_proprietario/);
    await assert.rejects(db.queryAs(memberA,
      `insert into public.company_members values ($1,$2,'viewer')`,
      [A, extraA]), /requer_administrador|row-level security/);
    const viewerDelete = await db.queryAs(viewerA,
      `delete from public.company_members
        where company_id=$1 and user_id=$2 returning user_id`,
      [A, memberA]);
    assert.equal(viewerDelete.rows.length, 0);
  });

test("governança: admin administra member/viewer; owner concede e remove owner havendo outro",
  async () => {
    await db.queryAs(adminA,
      `insert into public.company_members values ($1,$2,'viewer')`,
      [A, extraA]);
    await db.queryAs(adminA,
      `update public.company_members set role='member'
        where company_id=$1 and user_id=$2`, [A, extraA]);
    // Owner promove a owner (agora há dois) e depois remove.
    await db.queryAs(ownerA,
      `update public.company_members set role='owner'
        where company_id=$1 and user_id=$2`, [A, extraA]);
    await db.queryAs(ownerA,
      `delete from public.company_members
        where company_id=$1 and user_id=$2`, [A, extraA]);
    const rows = await admin(
      `select action from public.audit_logs
        where company_id=$1 and entity='company_members'
        order by created_at`, [A]);
    assert.deepEqual(rows.map((r) => r.action),
      ["member_created", "member_role_changed",
       "member_role_changed", "member_removed"]);
  });

test("governança: último owner não é removido nem rebaixado",
  async () => {
    await assert.rejects(db.queryAs(adminB,
      `update public.company_members set role='member'
        where company_id=$1 and user_id=$2`, [B, ownerB]),
      /somente_proprietario|ultimo_proprietario/);
    await assert.rejects(db.queryAs(adminB,
      `delete from public.company_members
        where company_id=$1 and user_id=$2`, [B, ownerB]),
      /somente_proprietario|ultimo_proprietario/);
    await assert.rejects(db.queryAs(ownerB,
      `update public.company_members set role='admin'
        where company_id=$1 and user_id=$2`, [B, ownerB]),
      /ultimo_proprietario/);
    await assert.rejects(db.queryAs(ownerB,
      `delete from public.company_members
        where company_id=$1 and user_id=$2`, [B, ownerB]),
      /ultimo_proprietario/);
    const owners = await admin(
      `select count(*)::int n from public.company_members
        where company_id=$1 and role='owner'`, [B]);
    assert.equal(owners[0].n, 1);
  });

test("audit_logs: sem escrita direta; log_audit valida ator/empresa",
  async () => {
    for (const uid of [ownerA, adminA, memberA, viewerA]) {
      await assert.rejects(db.queryAs(uid,
        `insert into public.audit_logs(
           company_id,actor_user_id,action,entity)
         values ($1,$2,'forjado','x')`, [A, uid]),
        /permission denied/);
      await assert.rejects(db.queryAs(uid,
        `update public.audit_logs set action='adulterado'
          where company_id=$1`, [A]), /permission denied/);
      await assert.rejects(db.queryAs(uid,
        `delete from public.audit_logs where company_id=$1`, [A]),
        /permission denied/);
    }
    await assert.rejects(db.queryAsAnon(
      `insert into public.audit_logs(company_id,action,entity)
       values ($1,'forjado','x')`, [A]), /permission denied/);
    // Membro registra na própria empresa, ator derivado.
    await db.queryAs(memberA,
      `select app.log_audit($1,'create','categories',$1,
              '{}'::jsonb)`, [A]);
    const row = (await admin(
      `select actor_user_id from public.audit_logs
        where company_id=$1 and action='create' and entity='categories'`, [A]))[0];
    assert.equal(row.actor_user_id, memberA);
    // Outra empresa, não.
    await assert.rejects(db.queryAs(memberA,
      `select app.log_audit($1,'create','categories',$1,
              '{}'::jsonb)`, [B]), /sem_acesso_a_empresa/);
    // Leitura continua owner/admin.
    const asMember = await db.queryAs(memberA,
      `select id from public.audit_logs where company_id=$1`, [A]);
    assert.equal(asMember.rows.length, 0);
    const asAdmin = await db.queryAs(adminA,
      `select id from public.audit_logs where company_id=$1`, [A]);
    assert.ok(asAdmin.rows.length > 0);
    // audit() do servidor: membro e loja.
    await db.asUser(memberA, (tx) => audit(tx,
      { userId: memberA, companyId: A },
      "update", "categories", A, {}));
    await db.asStorefrontServer(sealStorefrontScope(A, null), (tx) => audit(tx,
      { userId: null, companyId: A, actorKind: "loja" },
      "storefront_checkout", "sales_orders", A, {}));
    const loja = (await admin(
      `select actor_user_id, summary->>'actorKind' kind
         from public.audit_logs
        where company_id=$1 and action='storefront_checkout'`, [A]))[0];
    assert.equal(loja.actor_user_id, null);
    assert.equal(loja.kind, "loja");
    await assert.rejects(db.asStorefrontServer(sealStorefrontScope(A, null), (tx) => audit(tx,
      { userId: null, companyId: B, actorKind: "loja" },
      "storefront_checkout", "sales_orders", B, {})),
      /sem_acesso_a_empresa/);
  });

test("companies: status/slug só owner; admin altera nome; tudo auditado",
  async () => {
    await db.queryAs(adminA,
      `update public.companies set name='Empresa A Nova'
        where id=$1`, [A]);
    await assert.rejects(db.queryAs(adminA,
      `update public.companies set status='suspensa' where id=$1`,
      [A]), /somente_proprietario/);
    await assert.rejects(db.queryAs(adminA,
      `update public.companies set slug='outro-slug' where id=$1`,
      [A]), /somente_proprietario/);
    const asMember = await db.queryAs(memberA,
      `update public.companies set name='Invadida' where id=$1
        returning id`, [A]);
    assert.equal(asMember.rows.length, 0);
    await db.queryAs(ownerA,
      `update public.companies set slug='empresa-a-seg-2'
        where id=$1`, [A]);
    const audits = await admin(
      `select summary->'changed' changed from public.audit_logs
        where company_id=$1 and action='company_updated'
        order by created_at`, [A]);
    assert.ok(audits.length >= 2);
    // E-mail de co-membro fora da leitura comum.
    await assert.rejects(db.queryAs(memberA,
      `select email from public.profiles where id=$1`, [ownerA]),
      /permission denied/);
    const names = await db.queryAs(memberA,
      `select display_name from public.profiles where id=$1`,
      [ownerA]);
    assert.equal((names.rows[0] as any).display_name, "Dona A");
  });

test("contadores internalizados: sem grant, sem next_*, trigger numera",
  async () => {
    // 2.8/048: tabela contador sem grant de aplicação e
    // funções next_* removidas — ninguém queima número sem
    // emitir documento.
    for (const tbl of ["sales_document_counters",
                       "production_order_counters",
                       "purchase_order_counters"]) {
      await assert.rejects(db.queryAs(memberA,
        `select * from public.${tbl}`), /permission denied/);
      await assert.rejects(db.queryAs(ownerA,
        `delete from public.${tbl} where company_id=$1`, [A]),
        /permission denied/);
    }
    await assert.rejects(db.queryAs(memberA,
      `insert into public.sales_document_counters(
         company_id,document_kind,year,next_number)
       values ($1,'encomenda',2026,2)`, [A]),
      /permission denied/);
    await assert.rejects(db.queryAs(memberA,
      `select app.next_sales_document_number($1,'encomenda',2026)`,
      [A]), /does not exist|permission denied/);
    await assert.rejects(db.queryAs(memberA,
      `select app.next_production_order_number($1,2026)`, [A]),
      /does not exist|permission denied/);
    // Emissão aloca na sequência (member e loja), explícito e
    // rascunho numerado são rejeitados.
    const mk = async (uid: string) => (await db.queryAs(uid,
      `insert into public.sales_orders(
         company_id,customer_id,document_kind,status,origin,
         order_number,order_year,total_amount)
       values ($1,$2,'encomenda','confirmado','pedido_rapido',
               null,2026,0) returning order_number`,
      [A, customerA])).rows[0] as any;
    assert.equal(Number((await mk(memberA)).order_number), 1);
    const viaLoja = await db.asStorefrontServer(
      sealStorefrontScope(A, null), (tx) => tx.query(
        `insert into public.sales_orders(
           company_id,customer_id,document_kind,status,origin,
           approval_channel,order_number,order_year,total_amount)
         values ($1,$2,'encomenda','confirmado','loja','loja',
                 null,2026,0) returning order_number`,
        [A, customerA]));
    assert.equal(
      Number((viaLoja.rows[0] as any).order_number), 2);
    await assert.rejects(db.queryAs(memberA,
      `insert into public.sales_orders(
         company_id,customer_id,document_kind,status,origin,
         order_number,order_year,total_amount)
       values ($1,$2,'encomenda','confirmado','pedido_rapido',
               999,2026,0)`, [A, customerA]),
      /numero_explicito/);
    await assert.rejects(db.queryAs(memberA,
      `insert into public.sales_orders(
         company_id,customer_id,document_kind,status,origin,
         quote_number,quote_year,total_amount)
       values ($1,$2,'orcamento','orcamento_rascunho','orcamento',
               7,2026,0)`, [A, customerA]),
      /rascunho_numerado/);
  });

test("grants/EXECUTE: catálogo fechado para anon, PUBLIC e loja",
  async () => {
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
    const publicFns = await admin(
      `select count(*)::int n from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app'
         and exists (select 1 from aclexplode(p.proacl) a
                      where a.grantee = 0
                        and a.privilege_type = 'EXECUTE')`);
    assert.equal(publicFns[0].n, 0);
    const definerNoPath = await admin(
      `select count(*)::int n from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app' and p.prosecdef
         and not exists (
           select 1 from unnest(coalesce(p.proconfig, '{}')) c
            where c like 'search_path=%')`);
    assert.equal(definerNoPath[0].n, 0);
    // Loja sem DELETE (exceto janelas anti-abuso) e sem tabelas
    // de governança/IA.
    const lojaDelete = await admin(
      `select table_name from information_schema.role_table_grants
        where grantee = 'storefront_server'
          and privilege_type = 'DELETE' order by 1`);
    assert.deepEqual(lojaDelete.map((r) => r.table_name),
      ["storefront_rate_events"]);
    const lojaForbidden = await admin(
      `select count(*)::int n
         from information_schema.role_table_grants
        where grantee = 'storefront_server'
          and (table_name in ('audit_logs','company_members',
                              'profiles')
               or table_name like 'ai\\_%')`);
    assert.equal(lojaForbidden[0].n, 0);
    // Anon só views públicas.
    const anonTables = await admin(
      `select g.table_name, c.relkind
         from information_schema.role_table_grants g
         join pg_class c on c.relname = g.table_name
         join pg_namespace n on n.oid = c.relnamespace
          and n.nspname = 'public'
        where g.grantee = 'anon' and g.table_schema = 'public'`);
    assert.ok(anonTables.length > 0);
    assert.ok(anonTables.every((r) => r.relkind === "v"));
    // Tabela nova nasce sem grants para os papéis da aplicação.
    await db.adminExec(
      `create table public.zz_etapa1_probe (id int)`);
    try {
      const grants = await admin(
        `select count(*)::int n
           from information_schema.role_table_grants
          where table_name = 'zz_etapa1_probe'
            and grantee in ('anon','authenticated',
                            'storefront_server','PUBLIC')`);
      assert.equal(grants[0].n, 0);
    } finally {
      await db.adminExec(`drop table public.zz_etapa1_probe`);
    }
  });

test("loja escopada: empresa A não lê/escreve B nem altera governança/Pix/financeiro alheio",
  async () => {
    await db.asStorefrontServer(sealStorefrontScope(A, null), async (tx) => {
      const own = await tx.query(
        `select id from public.customers where id=$1`,
        [customerA]);
      // Cliente manual não é leitura geral da loja (038).
      assert.equal(own.rows.length, 0);
      const other = await tx.query(
        `select id from public.customers where id=$1`,
        [customerB]);
      assert.equal(other.rows.length, 0);
      // 2.7: loja só atualiza consentimento (grant de coluna);
      // nome nem na própria empresa — permission denied.
      await rejectsInTx(tx,
        `update public.customers set name='Invadido'
          where id=$1 returning id`, [customerB],
        /permission denied/);
      await rejectsInTx(tx,
        `insert into public.customers(company_id,name)
         values ($1,'Invasor')`, [B], /row-level security/);
      // Pix: lê o da própria empresa, não o da outra, não altera.
      const pixOwn = await tx.query(
        `select pix_key from app.storefront_pix_for_checkout($1)`,
        [A]);
      assert.equal((pixOwn.rows[0] as any).pix_key,
        "pix-a@example.com");
      await rejectsInTx(tx,
        `select pix_key from app.storefront_pix_for_checkout($1)`,
        [B], /sem_acesso_a_empresa/);
      await rejectsInTx(tx,
        `update public.storefront_private_settings
            set pix_key='invasor@example.com'
          where company_id=$1`, [A], /permission denied/);
      // Financeiro de outra empresa invisível e imutável; sem
      // DELETE nem na própria.
      const entryOther = await tx.query(
        `select id from public.financial_entries where id=$1`,
        [entryB]);
      assert.equal(entryOther.rows.length, 0);
      await rejectsInTx(tx,
        `delete from public.financial_entries
          where company_id=$1`, [A], /permission denied/);
      // Governança/auditoria/perfis: sem grant direto.
      for (const table of ["company_members", "profiles",
                           "audit_logs"]) {
        await rejectsInTx(tx,
          `select * from public.${table} limit 1`, [],
          /permission denied/);
      }
      // Papel operacional: member da própria, nada da outra,
      // nunca owner/admin.
      const roles = (await tx.query(
        `select app.is_company_member($1) member_a,
                app.is_company_member($2) member_b,
                app.has_company_role($1, array['member']) role_member,
                app.has_company_role($1, array['owner','admin'])
                  role_admin,
                app.current_storefront_company() ctx`,
        [A, B])).rows[0] as any;
      assert.equal(roles.member_a, true);
      assert.equal(roles.member_b, false);
      assert.equal(roles.role_member, true);
      assert.equal(roles.role_admin, false);
      assert.equal(roles.ctx, A);
    });
    // Sem escopo selado não abre transação da loja: UUID cru
    // (ou vazio) não é credencial (2.5).
    await assert.rejects(
      db.asStorefrontServer("" as never, async () => 1),
      /escopo selado/);
    await assert.rejects(
      db.asStorefrontServer(A as never, async () => 1),
      /escopo selado/);
    // Resolução slug -> empresa pelo login mínimo (F9/042);
    // anon não alcança o schema app.
    const resolved = await db.asServer(async (tx) =>
      (await tx.query(
        `select app.storefront_company_id_for_slug('loja-a-seg')
           as id`)).rows[0] as any);
    assert.equal(resolved.id, A);
    const unknown = await db.asServer(async (tx) =>
      (await tx.query(
        `select app.storefront_company_id_for_slug('nao-existe')
           as id`)).rows[0] as any);
    assert.equal(unknown.id, null);
    await assert.rejects(db.queryAsAnon(
      `select app.storefront_company_id_for_slug('loja-a-seg')`),
      /permission denied/);
  });

test("isolamento A×B básico para authenticated",
  async () => {
    const seen = await db.queryAs(memberA,
      `select id from public.customers where id=$1`, [customerB]);
    assert.equal(seen.rows.length, 0);
    const upd = await db.queryAs(ownerA,
      `update public.customers set name='Invadido'
        where id=$1 returning id`, [customerB]);
    assert.equal(upd.rows.length, 0);
    await assert.rejects(db.queryAs(ownerA,
      `insert into public.customers(company_id,name)
       values ($1,'Invasor')`, [B]), /row-level security/);
  });

test("estoque: reserva não passa do disponível do lote",
  async () => {
    const ingredient = (await admin(
      `insert into public.ingredients(
         company_id,name,base_unit_code)
       values ($1,'Chocolate seg','g') returning id`, [A]))[0];
    const item = (await admin(
      `select id from public.stock_items
        where company_id=$1 and ingredient_id=$2`,
      [A, ingredient.id]))[0];
    const location = (await admin(
      `select id from public.stock_locations
        where company_id=$1 and is_default`, [A]))[0];
    const lot = (await admin(
      `insert into public.stock_lots(
         company_id,stock_item_id,location_id,initial_qty)
       values ($1,$2,$3,100) returning id`,
      [A, item.id, location.id]))[0];
    await db.adminExec(`
      insert into public.stock_lot_balances(
        company_id,lot_id,stock_item_id,location_id,
        qty_on_hand,qty_reserved)
      values ('${A}','${lot.id}','${item.id}',
              '${location.id}',100,0);
      insert into public.stock_item_balances(
        company_id,stock_item_id,location_id,qty_on_hand,
        qty_reserved,average_unit_cost,total_value)
      values ('${A}','${item.id}','${location.id}',100,0,1,100);
    `);
    // 2.8/A3: origem encomenda precisa existir de verdade.
    const order = (await admin(
      `insert into public.sales_orders(
         company_id,customer_id,document_kind,status,
         subtotal_amount,total_amount,order_number,order_year)
       values ($1,$2,'encomenda','confirmado',0,0,9101,2026)
       returning id`, [A, customerA]))[0];
    const payload = (qty: number, key: string) => JSON.stringify({
      companyId: A, idempotencyKey: key,
      payloadHash: "a".repeat(64), sourceType: "encomenda",
      sourceId: order.id, sourceKind: "produtos",
      lines: [{ stockItemId: item.id, lotId: lot.id,
                locationId: location.id, qtyReserved: qty }],
    });
    await assert.rejects(db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb)`,
      [payload(150, "seg-reserva-excede-01")]),
      /estoque_insuficiente/);
    const ok = await db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb) result`,
      [payload(60, "seg-reserva-ok-00001")]);
    assert.equal((ok.rows[0] as any).result.deduplicated, false);
    await assert.rejects(db.queryAs(memberA,
      `select app.create_stock_reservation($1::jsonb)`,
      [payload(50, "seg-reserva-excede-02")]),
      /estoque_insuficiente/);
    // Loja de outra empresa não reserva aqui; a da empresa, sim
    // dentro do disponível restante (40).
    await assert.rejects(db.asStorefrontServer(sealStorefrontScope(B, null), (tx) =>
      tx.query(`select app.create_stock_reservation($1::jsonb)`,
        [payload(10, "seg-reserva-loja-b01")])),
      /sem_acesso_a_empresa/);
    const balance = (await admin(
      `select qty_reserved from public.stock_lot_balances
        where company_id=$1 and lot_id=$2`, [A, lot.id]))[0];
    assert.equal(Number(balance.qty_reserved), 60);
  });

test("pagamento: soma validada com a encomenda travada",
  async () => {
    const order = (await admin(
      `insert into public.sales_orders(
         company_id,customer_id,document_kind,status,
         subtotal_amount,total_amount,order_number,order_year)
       values ($1,$2,'encomenda','confirmado',100,100,9001,2026)
       returning id`, [A, customerA]))[0];
    const pay = (amount: number, key: string) =>
      db.queryAs(memberA,
        `insert into public.sales_order_payments(
           company_id,sales_order_id,kind,method,amount,
           idempotency_key,created_by,payload_hash)
         values ($1,$2,'sinal','pix',$3,$4,$5,$6) returning id`,
        [A, order.id, amount, key, memberA, "c".repeat(64)]);
    await pay(60, "seg-pagamento-0001");
    await assert.rejects(pay(50, "seg-pagamento-0002"),
      /pagamento_maior_que_saldo/);
    await pay(40, "seg-pagamento-0003");
    // Reembolso é owner/admin: member não, nem via SQL direto.
    await assert.rejects(db.queryAs(memberA,
      `insert into public.sales_order_payments(
         company_id,sales_order_id,kind,method,amount,
         idempotency_key,created_by,payload_hash)
       values ($1,$2,'reembolso','pix',10,'seg-pagamento-0004',$3,$4)`,
      [A, order.id, memberA, "c".repeat(64)]),
      /requer_administrador/);
  });

test("horários da loja: sobreposição recusada no banco",
  async () => {
    await db.queryAs(adminA,
      `insert into public.storefront_hours(
         company_id,weekday,opens_at,closes_at)
       values ($1,1,'09:00','12:00')`, [A]);
    await assert.rejects(db.queryAs(adminA,
      `insert into public.storefront_hours(
         company_id,weekday,opens_at,closes_at)
       values ($1,1,'11:00','13:00')`, [A]),
      /horario_sobreposto/);
    // Retirada × entrega podem coexistir (regra existente).
    await db.queryAs(adminA,
      `insert into public.storefront_hours(
         company_id,weekday,opens_at,closes_at,
         allows_pickup,allows_delivery)
       values ($1,1,'11:00','13:00',false,true)`, [A])
      .catch(async () => {
        // A faixa 09–12 aceita os dois; ajusta e tenta de novo.
        await db.adminExec(
          `update public.storefront_hours
              set allows_delivery=false
            where company_id='${A}' and weekday=1
              and opens_at='09:00'`);
        await db.queryAs(adminA,
          `insert into public.storefront_hours(
             company_id,weekday,opens_at,closes_at,
             allows_pickup,allows_delivery)
           values ($1,1,'11:00','13:00',false,true)`, [A]);
      });
  });
