import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "../lib/db/client";

// Etapa 2, subetapa 2.4 (migration 042): papéis e defaults no
// banco real — app_owner dono NOLOGIN, app_server/app_job logins
// mínimos sem grant de tabela e membership só SET ROLE
// (INHERIT FALSE), fechamento de grants herdados com matriz
// re-concedida (F1/F8), defaults fechados (F2), anon fora do
// schema app (F9) e head pela função definer. PGlite prova a
// lógica sequencial; provedor real (auto-expose, authenticator,
// Data API) é provado em PostgreSQL descartável com simulação
// do provedor, fora desta suíte.

process.env.GESTCONFEITA_SEED_DEV = "0";
let db: Database;

const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];

async function rejectsAs(
  role: "anon" | "server",
  sql: string,
  pattern: RegExp,
) {
  const run = role === "anon" ? db.asAnon.bind(db) : db.asServer.bind(db);
  await run(async (tx) => {
    await tx.query(`savepoint probe_042`);
    try {
      await tx.query(sql);
    } catch (e) {
      await tx.query(`rollback to savepoint probe_042`);
      assert.match(String((e as Error).message), pattern);
      return;
    }
    await tx.query(`rollback to savepoint probe_042`);
    assert.fail(`esperava rejeição ${pattern}: ${sql}`);
  });
}

before(async () => {
  db = new Database();
  await db.waitReady();
});
after(async () => {
  await db.close();
});

test("042: papéis mínimos com atributos impostos", async () => {
  const rows = await admin(
    `select rolname, rolcanlogin, rolinherit, rolsuper,
       rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
     from pg_roles
     where rolname in ('app_owner','app_server','app_job',
       'anon','authenticated','storefront_server')
     order by rolname`,
  );
  const byName = Object.fromEntries(rows.map((r) => [r.rolname, r]));
  assert.equal(byName.app_owner.rolcanlogin, false);
  assert.equal(byName.app_server.rolcanlogin, true);
  assert.equal(byName.app_job.rolcanlogin, true);
  for (const r of rows) {
    assert.equal(r.rolinherit, false, r.rolname);
    assert.equal(r.rolsuper, false, r.rolname);
    assert.equal(r.rolbypassrls, false, r.rolname);
    assert.equal(r.rolcreatedb, false, r.rolname);
    assert.equal(r.rolcreaterole, false, r.rolname);
    assert.equal(r.rolreplication, false, r.rolname);
  }
  for (const actor of ["anon", "authenticated", "storefront_server"]) {
    assert.equal(byName[actor].rolcanlogin, false, actor);
  }
});

test("042: membership só SET ROLE, sem herança nem privilégio", async () => {
  const rows = await admin(
    `select r.rolname as granted, m.rolname as member,
       am.inherit_option, am.set_option, am.admin_option
     from pg_auth_members am
     join pg_roles r on r.oid = am.roleid
     join pg_roles m on m.oid = am.member
     where m.rolname in ('app_server','app_job')
     order by m.rolname, r.rolname`,
  );
  assert.deepEqual(
    rows.map((r) => `${r.member}->${r.granted}`),
    [
      "app_job->authenticated",
      "app_job->storefront_server",
      "app_server->anon",
      "app_server->authenticated",
      "app_server->storefront_server",
    ],
  );
  for (const r of rows) {
    assert.equal(r.inherit_option, false);
    assert.equal(r.set_option, true);
    assert.equal(r.admin_option, false);
  }
});

test("042: dono dos objetos é app_owner; login mínimo sem tabela", async () => {
  const owners = await admin(
    `select pg_get_userbyid(relowner) as owner, count(*)::int n
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r','v','m','S')
     group by 1`,
  );
  // 145 relações da aplicação + public.schema_migrations do
  // boot de desenvolvimento, também transferida.
  assert.equal(owners.length, 1);
  assert.equal(owners[0].owner, "app_owner");
  assert.ok(owners[0].n >= 145);
  const fnOwners = await admin(
    `select pg_get_userbyid(proowner) as owner, count(*)::int n
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app' group by 1`,
  );
  assert.equal(fnOwners.length, 1);
  assert.equal(fnOwners[0].owner, "app_owner");

  for (const role of ["app_server", "app_job"]) {
    const [counts] = await admin(
      `select
         count(*) filter (where has_table_privilege($1,c.oid,'SELECT')) sel,
         count(*) filter (where has_table_privilege($1,c.oid,'INSERT')) ins,
         count(*) filter (where has_table_privilege($1,c.oid,'UPDATE')) upd,
         count(*) filter (where has_table_privilege($1,c.oid,'DELETE')) del,
         count(*) filter (where has_table_privilege($1,c.oid,'TRUNCATE')) trunc,
         count(*) filter (where has_table_privilege($1,c.oid,'MAINTAIN')) maint
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r','v','m','S')`,
      [role],
    );
    assert.deepEqual(
      [counts.sel, counts.ins, counts.upd, counts.del, counts.trunc, counts.maint],
      [0, 0, 0, 0, 0, 0],
      role,
    );
  }
  // EXECUTE fechado: app_server slug/imagem/logo/head +
  // 11 helpers booleanos de escopo do dono (049; policy é
  // avaliada como quem consulta); app_job head + helpers;
  // anon owner_public_scope + is_public_storefront_object
  // (053, policy da vitrine; sem USAGE em app).
  const exec = await admin(
    `select r.rolname,
       count(*) filter (
         where has_function_privilege(r.rolname, p.oid, 'EXECUTE'))::int n
     from pg_roles r
     cross join pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where r.rolname in ('app_server','app_job','anon')
       and n.nspname = 'app'
     group by r.rolname order by r.rolname`,
  );
  assert.deepEqual(
    Object.fromEntries(exec.map((r) => [r.rolname, r.n])),
    { anon: 2, app_job: 12, app_server: 15 },
  );
});

test("042: matriz re-concedida sem resíduo destrutivo (F1)", async () => {
  const expected: Record<string, [number, number, number, number]> = {
    // SELECT, INSERT, UPDATE, DELETE — estado limpo 001–041.
    anon: [14, 0, 0, 0],
    authenticated: [124, 101, 98, 71], // 3.4 + tabelas comerciais recentes: somente SELECT adicional
    storefront_server: [60, 26, 17, 1], // 2.7/2.8; 3.4: +quarentena do comprovante, sem DELETE
  };
  for (const [role, want] of Object.entries(expected)) {
    const [counts] = await admin(
      `select
         count(*) filter (where has_table_privilege($1,c.oid,'SELECT'))::int sel,
         count(*) filter (where has_table_privilege($1,c.oid,'INSERT'))::int ins,
         count(*) filter (where has_table_privilege($1,c.oid,'UPDATE'))::int upd,
         count(*) filter (where has_table_privilege($1,c.oid,'DELETE'))::int del,
         count(*) filter (where has_table_privilege($1,c.oid,'MAINTAIN'))::int maint,
         count(*) filter (where has_table_privilege($1,c.oid,'TRUNCATE'))::int trunc,
         count(*) filter (where has_table_privilege($1,c.oid,'REFERENCES'))::int refs,
         count(*) filter (where has_table_privilege($1,c.oid,'TRIGGER'))::int trig
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r','v','m','S')`,
      [role],
    );
    assert.deepEqual(
      [counts.sel, counts.ins, counts.upd, counts.del],
      want,
      role,
    );
    assert.deepEqual(
      [counts.maint, counts.trunc, counts.refs, counts.trig],
      [0, 0, 0, 0],
      role,
    );
  }
  // Column ACLs: 4 públicas de profiles + 2.7 (045/046):
  // colunas não sensíveis das 37 mistas p/ authenticated e
  // colunas mínimas da loja. Nenhuma sensível A1 com ACL.
  const cols = await admin(
    `select c.relname, a.attname, a.attacl::text as acl
     from pg_attribute a
     join pg_class c on c.oid = a.attrelid
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public','app') and a.attacl is not null
     order by 1, 2`,
  );
  const names = cols.map((c) => `${c.relname}.${c.attname}`);
  assert.equal(names.length, 626);
  for (const p of ["profiles.created_at", "profiles.display_name",
    "profiles.id", "profiles.updated_at"])
    assert.ok(names.includes(p), p);
  // Sensível A1 sem SELECT de coluna p/ authenticated (a loja
  // tem grant próprio escopado em parte delas, 046).
  const authCols = new Set(cols
    .filter((c) => /authenticated=r\//.test(c.acl))
    .map((c) => `${c.relname}.${c.attname}`));
  for (const sensitive of ["customers.document",
    "sales_orders.total_amount",
    "stock_item_balances.average_unit_cost",
    "sales_attachments.storage_path",
    "financial_accounts.opening_balance"])
    assert.ok(!authCols.has(sensitive), sensitive);
});

test("042: anon fora de app (F9); resolução pública via app_server", async () => {
  const [usage] = await admin(
    `select has_schema_privilege('anon','app','USAGE') as anon_app,
       has_schema_privilege('anon','public','USAGE') as anon_public,
       has_schema_privilege('app_server','app','USAGE') as server_app`,
  );
  assert.equal(usage.anon_app, false);
  assert.equal(usage.anon_public, true);
  assert.equal(usage.server_app, true);

  // View pública continua legível como anon (defesa em profundidade).
  const views = await db.asAnon(async (tx) =>
    (await tx.query(`select count(*)::int n from public.public_storefronts`))
      .rows as any[]);
  assert.equal(typeof views[0].n, "number");
  await rejectsAs(
    "anon",
    `select app.storefront_company_id_for_slug('loja-x')`,
    /permission denied/,
  );
  // Slug resolve como app_server; tabela e função interna, não.
  const slug = await db.asServer(async (tx) =>
    (await tx.query(
      `select app.storefront_company_id_for_slug('loja-inexistente') v`,
    )).rows as any[]);
  assert.equal(slug[0].v, null);
  await rejectsAs(
    "server",
    `select count(*) from public.companies`,
    /permission denied/,
  );
  await rejectsAs(
    "server",
    `select app.log_audit(null,'x','y',null,'{}'::jsonb)`,
    /permission denied/,
  );
  // SET ROLE app_owner a partir do login real app_server é
  // provado em PostgreSQL descartável: no PGlite a sessão é
  // superusuário de desenvolvimento e pode assumir qualquer
  // papel, então aqui isso não provaria nada.
});

test("042: objeto novo nasce fechado (F2/F10)", async () => {
  await db.adminExec(`
    create table public.probe_042_nova(id int);
    create function app.probe_042_fn() returns int
      language sql as 'select 1';
  `);
  try {
    for (const role of [
      "anon", "authenticated", "storefront_server",
      "app_server", "app_job",
    ]) {
      const [row] = await admin(
        `select has_table_privilege($1,'public.probe_042_nova','SELECT') t,
           has_function_privilege($1,'app.probe_042_fn()','EXECUTE') f`,
        [role],
      );
      assert.equal(row.t, false, role);
      assert.equal(row.f, false, role);
    }
    const open = await admin(
      `select count(*)::int n from pg_default_acl d
       cross join lateral aclexplode(d.defaclacl) a
       left join pg_roles g on g.oid = a.grantee
       where d.defaclrole <> a.grantee
         and (g.rolname is null or g.rolname in (
           'anon','authenticated','storefront_server','service_role',
           'authenticator','app_server','app_job'))`,
    );
    assert.equal(open[0].n, 0);
  } finally {
    await db.adminExec(`
      drop function app.probe_042_fn();
      drop table public.probe_042_nova;
    `);
  }
});

test("042: head pela função definer, sem grant no histórico", async () => {
  const [row] = await admin(`select app.migration_head() as head`);
  // Boot de desenvolvimento não cria gestconfeita.schema_migrations.
  assert.equal(row.head, 0);
  const head = await db.asServer(async (tx) =>
    (await tx.query(`select app.migration_head() as head`)).rows as any[]);
  assert.equal(head[0].head, 0);
  await rejectsAs("anon", `select app.migration_head()`, /permission denied/);
});

test("042: config.toml mantém Data API fechada", () => {
  const config = readFileSync(
    join(process.cwd(), "supabase", "config.toml"),
    "utf8",
  );
  assert.match(config, /\[api\][\s\S]*enabled = false/);
  assert.match(config, /schemas = \[\]/);
  assert.doesNotMatch(config, /schemas = \[[^\]]*"(public|app)"/);
});
