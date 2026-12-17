import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  Database, sealStorefrontScope, sealVerifiedIdentity,
} from "../lib/db/client";

// Etapa 2, subetapa 2.5 (migration 043): identidade por claims.
// Testes de forja INVERTIDOS: os GUCs app.user_id/app.company_id/
// app.actor_kind não concedem mais nada; claims ausentes,
// malformadas ou expiradas falham fechado; papel/empresa vêm de
// company_members, nunca das claims. PGlite prova a lógica
// sequencial; PostgreSQL real descartável prova o caminho com
// app_server e múltiplas conexões, fora desta suíte. Auth/JWT
// real é a 2.6 — aqui a identidade é sintética atrás da trava.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const newcomer = "c1111111-1111-4111-8111-111111111111";

let db: Database;
const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];

const claims = (over: Record<string, unknown>) => JSON.stringify({
  role: "authenticated", aud: "authenticated",
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600, ...over,
});

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-claims'),
      ('${B}','Empresa B','empresa-b-claims');
    insert into public.profiles(id,display_name,email) values
      ('${ownerA}','Dona A','dona-a@example.com'),
      ('${memberA}','Equipe A','equipe-a@example.com'),
      ('${ownerB}','Dona B','dona-b@example.com');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),
           ('${A}','${memberA}','member'),
           ('${B}','${ownerB}','owner');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name) values
      ('${A}','loja-a-claims',true,'Loja A'),
      ('${B}','loja-b-claims',true,'Loja B');
  `);
});
after(async () => { await db.close(); });

test("claims de A não leem B; papel vem de company_members", async () => {
  const r = (await db.queryAs(sealVerifiedIdentity(memberA),
    `select app.current_user_id() uid,
            app.is_company_member($1) member_a,
            app.is_company_member($2) member_b,
            app.actor_role($1) role_a,
            app.actor_role($2) role_b`, [A, B])).rows[0] as any;
  assert.equal(r.uid, memberA);
  assert.equal(r.member_a, true);
  assert.equal(r.member_b, false);
  assert.equal(r.role_a, "member");
  assert.equal(r.role_b, null);
  const companies = (await db.queryAs(memberA,
    `select id from public.companies order by slug`)).rows as any[];
  assert.deepEqual(companies.map((c) => c.id), [A]);
});

test("forja de GUC app.* não concede identidade nem empresa", async () => {
  await db.asAnon(async (tx) => {
    // Mesmo assumindo authenticated por SQL direto e forjando
    // todos os GUCs antigos: sem claims válidas, sem identidade.
    await tx.query(
      `select set_config('app.user_id', $1, true),
              set_config('app.actor_kind', 'membro', true),
              set_config('app.company_id', $2, true)`,
      [ownerB, B]);
    await tx.query(`set local role authenticated`);
    const r = (await tx.query(
      `select app.current_user_id() uid,
              app.is_company_member($1) member_b,
              app.actor_role($1) role_b`, [B])).rows[0] as any;
    assert.equal(r.uid, null);
    assert.equal(r.member_b, false);
    assert.equal(r.role_b, null);
    const rows = (await tx.query(
      `select id from public.companies`)).rows;
    assert.equal(rows.length, 0);
  });
  await db.asUser(memberA, async (tx) => {
    await tx.query(
      `select set_config('app.user_id', $1, true),
              set_config('app.actor_kind', 'loja', true),
              set_config('app.company_id', $2, true)`,
      [ownerB, B]);
    const r = (await tx.query(
      `select app.current_user_id() uid,
              app.is_storefront_for($1) loja_b,
              app.is_company_member($1) member_b`, [B])).rows[0] as any;
    assert.equal(r.uid, memberA);
    assert.equal(r.loja_b, false);
    assert.equal(r.member_b, false);
  });
});

test("claims expiradas/malformadas/sem exp falham fechado", async () => {
  const cases: Array<[string, string]> = [
    ["expirada", claims({ sub: ownerA,
      exp: Math.floor(Date.now() / 1000) - 60 })],
    ["sem exp", JSON.stringify({ sub: ownerA,
      role: "authenticated", aud: "authenticated" })],
    ["malformada", "{nao-json"],
    ["sub inválido", claims({ sub: "nao-uuid" })],
    ["role divergente", claims({ sub: ownerA, role: "anon" })],
    ["aud divergente", claims({ sub: ownerA, aud: "outra" })],
    ["iat futuro", claims({ sub: ownerA,
      iat: Math.floor(Date.now() / 1000) + 86400 })],
  ];
  for (const [label, raw] of cases) {
    await db.asUser(ownerA, async (tx) => {
      await tx.query(
        `select set_config('request.jwt.claims', $1, true)`, [raw]);
      const r = (await tx.query(
        `select app.current_user_id() uid,
                app.is_company_member($1) member_a`, [A]))
        .rows[0] as any;
      assert.equal(r.uid, null, label);
      assert.equal(r.member_a, false, label);
    });
  }
});

test("loja escopada por claims não acessa outra empresa", async () => {
  await db.asStorefrontServer(
    sealStorefrontScope(A, "loja-a-claims"), async (tx) => {
      const r = (await tx.query(
        `select app.current_storefront_company() ctx,
                app.is_storefront_for($1) loja_a,
                app.is_storefront_for($2) loja_b,
                app.current_user_id() uid`, [A, B])).rows[0] as any;
      assert.equal(r.ctx, A);
      assert.equal(r.loja_a, true);
      assert.equal(r.loja_b, false);
      assert.equal(r.uid, null);
      // Forjar GUC de empresa/usuário não muda o escopo.
      await tx.query(
        `select set_config('app.company_id', $1, true),
                set_config('app.user_id', $2, true),
                set_config('app.actor_kind', 'membro', true)`,
        [B, ownerB]);
      const r2 = (await tx.query(
        `select app.current_storefront_company() ctx,
                app.is_storefront_for($1) loja_b,
                app.current_user_id() uid`, [B])).rows[0] as any;
      assert.equal(r2.ctx, A);
      assert.equal(r2.loja_b, false);
      assert.equal(r2.uid, null);
    });
  // UUID cru não abre transação da loja (tipo selado).
  await assert.rejects(
    db.asStorefrontServer(A as never, async () => 1),
    /escopo selado/);
});

test("anon sem identidade não acessa dado interno", async () => {
  await db.asAnon(async (tx) => {
    // F9 (042): anon nem alcança o schema app — helpers de
    // identidade e tabelas internas são permission denied.
    for (const sql of [
      `select app.current_user_id()`,
      `select company_id from public.company_members limit 1`,
      `select id from public.companies limit 1`,
    ]) {
      await tx.query(`savepoint claims_anon`);
      await assert.rejects(tx.query(sql), /permission denied/);
      await tx.query(`rollback to savepoint claims_anon`);
    }
  });
});

test("bootstrap: create_company cria empresa e primeiro owner", async () => {
  const created = (await db.queryAs(
    sealVerifiedIdentity(newcomer, { email: "nova@example.com" }),
    `select app.create_company('Doceria Nova','doceria-nova') id`))
    .rows[0] as any;
  assert.ok(created.id);
  const role = (await db.queryAs(newcomer,
    `select app.actor_role($1) role`, [created.id])).rows[0] as any;
  assert.equal(role.role, "owner");
  const profile = await admin(
    `select email from public.profiles where id = $1`, [newcomer]);
  assert.equal(profile[0].email, "nova@example.com");
  // Slug repetido: conflito explícito, sem duplicar.
  await assert.rejects(db.queryAs(newcomer,
    `select app.create_company('Outra','doceria-nova')`),
    /slug_em_uso/);
  // Segundo "primeiro owner" na mesma empresa: governança nega
  // (empresa já tem membro; exceção de bootstrap não se repete).
  await db.asUser(ownerB, async (tx) => {
    await tx.query(`savepoint claims_boot`);
    await assert.rejects(tx.query(
      `insert into public.company_members(company_id,user_id,role)
       values ($1,$2,'owner')`, [created.id, ownerB]),
      /requer_administrador|permission denied|row-level security/);
    await tx.query(`rollback to savepoint claims_boot`);
  });
  // Sem identidade, bootstrap nega.
  await db.asAnon(async (tx) => {
    await tx.query(`savepoint claims_boot2`);
    await assert.rejects(tx.query(
      `select app.create_company('Sem Dono','sem-dono')`),
      /permission denied|sem_identidade/);
    await tx.query(`rollback to savepoint claims_boot2`);
  });
});

test("is_internal_bootstrap sem amarra a nome de migrador", async () => {
  // A definição não reconhece nomes de papel do provedor:
  // capacidade (superusuário ou membro de app_owner), sem
  // papel de aplicação assumido e sem claims de ator.
  const def = await admin(
    `select prosrc from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'app'
        and p.proname = 'is_internal_bootstrap'`);
  assert.doesNotMatch(def[0].prosrc, /supabase_admin|'postgres'/);
  assert.match(def[0].prosrc, /app_owner/);
  // Membro não executa a função de bootstrap.
  await db.asUser(ownerA, async (tx) => {
    await tx.query(`savepoint claims_boot3`);
    await assert.rejects(
      tx.query(`select app.is_internal_bootstrap()`),
      /permission denied/);
    await tx.query(`rollback to savepoint claims_boot3`);
  });
});
