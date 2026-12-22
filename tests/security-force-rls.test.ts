import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  Database, sealStorefrontScope, sealVerifiedIdentity,
} from "../lib/db/client";

// Etapa 2, subetapa 2.9 (migration 049): FORCE RLS seletivo
// com policies de dono espelhando o ator. Dono assumido sem
// contexto não lê/escreve dado de empresa; fluxos legítimos
// (membro, loja, anon na vitrine, definer, bootstrap de
// empresa/convite) continuam; exceções documentadas sem
// FORCE e sem policy de dono; trava reprova regressão.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const newcomer = "c1111111-1111-4111-8111-111111111111";
const invitee = "d1111111-1111-4111-8111-111111111111";
const EXCEPTIONS = [
  "analytics_settings", "companies", "company_members",
  "storefront_settings", "storefront_slug_aliases",
];

let db: Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inventory: any;
const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];

before(async () => {
  db = new Database();
  await db.waitReady();
  inventory = await import("../scripts/db-inventory.mjs" as string);
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-29'),
      ('${B}','Empresa B','empresa-b-29');
    insert into public.profiles(id,display_name,email) values
      ('${ownerA}','Dona A','dona-a29@example.com'),
      ('${memberA}','Equipe A','equipe-a29@example.com'),
      ('${ownerB}','Dona B','dona-b29@example.com');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),
           ('${A}','${memberA}','member'),
           ('${B}','${ownerB}','owner');
    insert into public.customers(company_id,name,document)
    values ('${A}','Cliente A','12345678901'),
           ('${B}','Cliente B','10987654321');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name) values
      ('${A}','loja-a-29',true,'Loja A'),
      ('${B}','loja-b-29',false,'Loja B');
    insert into public.storefront_private_settings(
      company_id,pix_key,pix_key_type,pix_receiver_name)
    values ('${A}','pix-a-29','aleatoria','Empresa A');
  `);
});
after(async () => { await db.close(); });

test("schema atual: FORCE RLS em todas as tabelas protegidas, exceções exatas",
  async () => {
    const rows = await admin(
      `select c.relname tbl, c.relforcerowsecurity forced,
         exists (select 1 from pg_policy p
                 where p.polrelid = c.oid
                   and exists (select 1 from pg_roles r
                               where r.oid = any (p.polroles)
                                 and r.rolname = 'app_owner'))
           as owner_policy
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
         and c.relname <> 'schema_migrations'
       order by 1`);
    // Inclui as quatro tabelas comerciais adicionadas após 052.
    assert.equal(rows.length, 126);
    assert.deepEqual(
      rows.filter((r) => !r.forced).map((r) => r.tbl),
      [...EXCEPTIONS].sort());
    assert.equal(rows.filter((r) => r.forced).length, 121);
    assert.ok(rows.filter((r) => r.forced)
      .every((r) => r.owner_policy));
    assert.ok(rows.filter((r) => !r.forced)
      .every((r) => !r.owner_policy));
    assert.deepEqual(
      [...inventory.FORCE_RLS_EXCEPTIONS].sort(),
      [...EXCEPTIONS].sort());
  });

test("049: dono assumido sem ator não lê nem escreve dado de empresa",
  async () => {
    // Transação de membro, mas papel assumido vira app_owner:
    // claims não viram identidade fora de authenticated/loja.
    await db.asUser(ownerA, async (tx) => {
      await tx.query(`set local role app_owner`);
      for (const tbl of ["customers", "sales_orders",
        "financial_entries", "storefront_private_settings",
        "audit_logs", "profiles"]) {
        const r = await tx.query(
          `select count(*)::int n from public.${tbl}`);
        assert.equal((r.rows[0] as any).n, 0, tbl);
      }
      const upd = await tx.query(
        `update public.customers set name = 'x'
          where company_id = $1 returning id`, [A]);
      assert.equal(upd.rows.length, 0);
      const del = await tx.query(
        `delete from public.customers
          where company_id = $1 returning id`, [A]);
      assert.equal(del.rows.length, 0);
      await tx.query(`savepoint sp29a`);
      await assert.rejects(tx.query(
        `insert into public.customers(company_id,name)
         values ($1,'Invasor')`, [A]),
        /row-level security/);
      await tx.query(`rollback to savepoint sp29a`);
      // Referência global continua legível; escrita negada.
      const units = await tx.query(
        `select count(*)::int n from public.units`);
      assert.ok((units.rows[0] as any).n > 0);
      await tx.query(`savepoint sp29b`);
      await assert.rejects(tx.query(
        `insert into public.units(code,dimension,factor_to_base,label)
         values ('zz29','massa',1,'ZZ')`),
        /row-level security/);
      await tx.query(`rollback to savepoint sp29b`);
    });
    const [still] = await admin(
      `select count(*)::int n from public.customers
        where company_id = $1 and name = 'Cliente A'`, [A]);
    assert.equal(still.n, 1);
  });

test("049: membro, loja e anon na vitrine continuam; A não lê B",
  async () => {
    const view = await db.queryAs(ownerA,
      `select name, document from public.customers_operational
        order by name`);
    assert.deepEqual(view.rows.map((r: any) => r.name),
      ["Cliente A"]);
    const other = await db.queryAs(ownerB,
      `select name from public.customers_operational`);
    assert.deepEqual(other.rows.map((r: any) => r.name),
      ["Cliente B"]);
    // Member lê Pix mascarado pela definer (writer), sem a chave.
    const pix = await db.queryAs(memberA,
      `select app.storefront_pix_masked($1) as pix`, [A]);
    assert.ok(!(pix.rows[0] as any).pix?.includes("pix-a-29"));
    // Loja audita checkout (insert + returning na definer).
    const log = await db.asStorefrontServer(
      sealStorefrontScope(A, null), (tx) => tx.query(
        `select app.log_audit($1,'storefront_checkout',
                'sales_orders',$1,'{}'::jsonb) as id`, [A]));
    assert.ok((log.rows[0] as any).id);
    // Anon só vitrine ligada.
    const pub = await db.queryAsAnon(
      `select slug from public.public_storefronts order by slug`);
    assert.deepEqual(pub.rows.map((r: any) => r.slug),
      ["loja-a-29"]);
    const catalog = await db.queryAsAnon(
      `select count(*)::int n from public.public_storefront_catalog`);
    assert.equal((catalog.rows[0] as any).n, 0);
  });

test("049: criar empresa e aceitar convite (pré-membro) funcionam",
  async () => {
    const created = await db.asUser(
      sealVerifiedIdentity(newcomer, {
        email: "nova29@example.com", emailVerified: true,
      }),
      (tx) => tx.query(
        `select app.create_company('Confeitaria Nova 29',
                'confeitaria-nova-29') as id`));
    const companyId = (created.rows[0] as any).id;
    assert.ok(companyId);
    const [loc] = await admin(
      `select count(*)::int n from public.stock_locations
        where company_id = $1 and is_default`, [companyId]);
    assert.equal(loc.n, 1);
    const [aud] = await admin(
      `select count(*)::int n from public.audit_logs
        where company_id = $1`, [companyId]);
    assert.ok(aud.n >= 1);

    const token = "token-convite-29";
    const hash = createHash("sha256").update(token).digest("hex");
    await admin(
      `insert into public.company_invites(
         company_id,email,role,token_hash,invited_by,expires_at)
       values ($1,'convidada29@example.com','member',$2,$3,
               now() + interval '7 days')`,
      [A, hash, ownerA]);
    const accepted = await db.asUser(
      sealVerifiedIdentity(invitee, {
        email: "convidada29@example.com", emailVerified: true,
      }),
      (tx) => tx.query(
        `select app.accept_company_invite($1) as id`, [hash]));
    assert.equal((accepted.rows[0] as any).id, A);
    const [member] = await admin(
      `select role from public.company_members
        where company_id = $1 and user_id = $2`, [A, invitee]);
    assert.equal(member.role, "member");
  });

test("049: trava aprova e reprova regressão de FORCE/policy",
  async () => {
    const client = {
      query: async (sql: string, params?: unknown[]) =>
        db.adminQuery(sql, params),
    };
    const inv = await inventory.collectInventory(client);
    const gate = inventory.evaluateGate(inv);
    assert.deepEqual(gate.failures, [], gate.failures.join("\n"));
    const regressed = structuredClone(inv);
    regressed.forceRls.find((t: any) => t.tbl === "customers")
      .forced = false;
    regressed.forceRls.find((t: any) => t.tbl === "sales_orders")
      .owner_policy = false;
    regressed.forceRls.find((t: any) => t.tbl === "companies")
      .owner_policy = true;
    const bad = inventory.evaluateGate(regressed);
    assert.ok(bad.failures.length >= 3, bad.failures.join("\n"));
  });
