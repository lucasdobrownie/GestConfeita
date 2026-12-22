import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Subetapa 2.2 — migrador e histórico: regras puras (arquivos,
// checksum, ordem, classificação de avisos, alvo). A prova em
// PostgreSQL real descartável (do zero, cópia, lock concorrente,
// aviso como erro) roda fora da suíte PGlite e está no relatório
// da subetapa; aqui ficam as regras que não precisam de banco.

// scripts/migrate.mjs é JS puro (CLI); import dinâmico sem tipos.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let migrator: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inventory: any;
before(async () => {
  migrator = await import("../scripts/migrate.mjs" as string);
  inventory = await import("../scripts/db-inventory.mjs" as string);
});

function tempMigrations(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-migrator-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test("migrador: carrega migrations reais 001-055 com checksum", () => {
  const migrations = migrator.loadMigrations(
    join(process.cwd(), "supabase", "migrations"),
  );
  assert.equal(migrations.length, 55);
  assert.equal(migrations[0].version, 1);
  assert.equal(migrations[54].version, 55);
  for (const m of migrations) {
    assert.match(m.sha256, /^[0-9a-f]{64}$/);
    assert.equal(m.nonTransactional, false);
  }
});

test("migrador: nome fora do padrão, duplicada e lacuna abortam", () => {
  const bad = tempMigrations({ "migration.sql": "select 1;" });
  assert.throws(() => migrator.loadMigrations(bad), /fora do padrão/);
  rmSync(bad, { recursive: true, force: true });

  const dup = tempMigrations({
    "001_a.sql": "select 1;",
    "001_b.sql": "select 2;",
  });
  assert.throws(() => migrator.loadMigrations(dup), /versão duplicada/);
  rmSync(dup, { recursive: true, force: true });

  const gap = tempMigrations({
    "001_a.sql": "select 1;",
    "003_c.sql": "select 3;",
  });
  assert.throws(() => migrator.loadMigrations(gap), /lacuna na sequência/);
  rmSync(gap, { recursive: true, force: true });
});

test("migrador: checksum divergente, sumida e fora de ordem abortam", () => {
  const dir = tempMigrations({
    "001_a.sql": "select 1;",
    "002_b.sql": "select 2;",
    "003_c.sql": "select 3;",
  });
  const migrations = migrator.loadMigrations(dir);
  const applied = (m: { version: number; name: string; sha256: string }) => ({
    version: m.version,
    name: m.name,
    sha256: m.sha256,
  });

  // Tudo aplicado e íntegro: nada pendente (reaplicação sem efeito).
  const plan = migrator.planMigrations(migrations, migrations.map(applied));
  assert.equal(plan.pending.length, 0);
  assert.equal(plan.maxApplied, 3);

  // Editada depois de aplicada: checksum denuncia.
  const edited = migrations.map(applied);
  edited[1] = { ...edited[1], sha256: "0".repeat(64) };
  assert.throws(
    () => migrator.planMigrations(migrations, edited),
    /checksum divergente/,
  );

  // Aplicada que sumiu dos arquivos.
  assert.throws(
    () =>
      migrator.planMigrations(migrations, [
        ...migrations.map(applied),
        { version: 4, name: "004_d.sql", sha256: "a".repeat(64) },
      ]),
    /não existe mais/,
  );

  // Pendente anterior à última aplicada: fora de ordem.
  assert.throws(
    () =>
      migrator.planMigrations(migrations, [
        applied(migrations[0]),
        applied(migrations[2]),
      ]),
    /fora de ordem/,
  );
  rmSync(dir, { recursive: true, force: true });
});

test("migrador: WARNING e NOTICE de privilégio são erro, skipping é benigno", () => {
  // Os dois NOTICEs reais da migration 038 (2.1 §6.3).
  assert.equal(
    migrator.classifyNotice(
      "NOTICE",
      "default privileges FOR ROLE supabase_admin não aplicados " +
        "por este migrador (permission denied to change default " +
        "privileges): conferir no PostgreSQL real",
    ),
    "fatal",
  );
  assert.equal(
    migrator.classifyNotice(
      "NOTICE",
      "sem privilégio para revogar TEMP/schema: conferir no " +
        "PostgreSQL real com o papel migrador",
    ),
    "fatal",
  );
  // WARNING de revoke sem poder (2.1 §7): privilégio fica de pé.
  assert.equal(
    migrator.classifyNotice(
      "WARNING",
      'no privileges could be revoked for "public"',
    ),
    "fatal",
  );
  assert.equal(
    migrator.classifyNotice(
      "WARNING",
      'no privileges were granted for "public"',
    ),
    "fatal",
  );
  // Defensivos esperados das migrations.
  assert.equal(
    migrator.classifyNotice(
      "NOTICE",
      'table "x" does not exist, skipping',
    ),
    "benign",
  );
  assert.equal(
    migrator.classifyNotice(
      "NOTICE",
      'relation "y" already exists, skipping',
    ),
    "benign",
  );
  // 042: ajuste de opções de membership do criador.
  assert.equal(
    migrator.classifyNotice(
      "NOTICE",
      'role "postgres" has already been granted membership in ' +
        'role "app_owner" by role "postgres"',
    ),
    "benign",
  );
  // NOTICE desconhecido reprova até entrar na allowlist justificada.
  assert.equal(
    migrator.classifyNotice("NOTICE", "algo novo aconteceu"),
    "fatal",
  );
});

test("migrador: alvo exige URL direta, recusa pooler transação e remoto sem TLS", () => {
  assert.throws(() => migrator.resolveTarget({}), /defina MIGRATION/);
  assert.throws(
    () =>
      migrator.resolveTarget({
        MIGRATION_DATABASE_URL:
          "postgres://u:p@host.exemplo:6543/postgres?sslmode=require",
      }),
    /pooler em modo transação/,
  );
  assert.throws(
    () =>
      migrator.resolveTarget({
        MIGRATION_DATABASE_URL: "postgres://u:p@host.exemplo:5432/postgres",
      }),
    /sem TLS/,
  );
  const ok = migrator.resolveTarget({
    MIGRATION_DATABASE_URL:
      "postgres://u:p@host.exemplo:5432/postgres?sslmode=verify-full",
  });
  assert.equal(ok.port, "5432");
  const local = migrator.resolveTarget({
    DATABASE_URL: "postgres://u:p@127.0.0.1:55431/gestconfeita_test",
  });
  assert.equal(local.isLocal, true);
});

test("migrador: diretiva não-transacional só vale no cabeçalho", () => {
  assert.equal(
    migrator.isNonTransactional(
      "-- gestconfeita:non-transactional\ncreate index concurrently x;",
    ),
    true,
  );
  assert.equal(
    migrator.isNonTransactional(
      Array(12).fill("-- comentário").join("\n") +
        "\n-- gestconfeita:non-transactional\nselect 1;",
    ),
    false,
  );
});

test("inventário: trava reprova resíduo e aprova fotografia limpa", () => {
  const base = {
    tablesWithoutRls: [] as string[],
    effective: {
      anon: {
        exists: true,
        destructive: { TRUNCATE: 0 },
        crud: { select: 14, insert: 0, update: 0, delete: 0, selectBaseTables: 0 },
        functionsApp: { execute: 0, executeTrigger: 0 },
        schemaDb: { public_create: false, app_create: false, db_temp: false, app_usage: false, public_usage: true },
      },
      authenticated: {
        exists: true,
        destructive: { TRUNCATE: 0, MAINTAIN: 0 },
        crud: { select: 128, insert: 102, update: 99, delete: 71, selectBaseTables: 101 },
        functionsApp: { execute: 51, executeTrigger: 0 },
        schemaDb: { public_create: false, app_create: false, db_temp: false, app_usage: true, public_usage: true },
      },
      storefront_server: {
        exists: true,
        destructive: { TRUNCATE: 0 },
        crud: { select: 70, insert: 27, update: 26, delete: 1, selectBaseTables: 60 },
        functionsApp: { execute: 41, executeTrigger: 0 },
        schemaDb: { public_create: false, app_create: false, db_temp: false, app_usage: true, public_usage: true },
      },
      service_role: {
        exists: true,
        destructive: { TRUNCATE: 0 },
        crud: { select: 0, insert: 0, update: 0, delete: 0, selectBaseTables: 0 },
        functionsApp: { execute: 0, executeTrigger: 0 },
        schemaDb: { public_create: false, app_create: false, db_temp: false, app_usage: false, public_usage: false },
      },
      authenticator: {
        exists: true,
        destructive: { TRUNCATE: 0 },
        crud: { select: 0, insert: 0, update: 0, delete: 0, selectBaseTables: 0 },
        functionsApp: { execute: 0, executeTrigger: 0 },
        schemaDb: { public_create: false, app_create: false, db_temp: false, app_usage: false, public_usage: false },
      },
    },
    publicSchema: {
      public_usage: false,
      public_create: false,
      app_usage: false,
      app_create: false,
      db_temp: false,
    },
    defaultAcl: [] as unknown[],
    definerWithoutSearchPath: [] as string[],
    historyGrants: [] as unknown[],
    // 3.3 (051)+3.5 (053): fotografia limpa inclui os três
    // buckets e as dez políticas do desenho (vitrine anon
    // estreita com o helper booleano).
    storage: {
      present: true,
      buckets: inventory.STORAGE_BUCKETS.map((b: any) => ({
        id: b.id, public: b.public, limit: b.limit,
        mimes: [...b.mimes],
      })),
      policies: inventory.STORAGE_POLICIES.map((name: string) =>
        name === "gestconfeita_vitrine_select"
          ? { name, cmd: "SELECT", roles: "{anon}",
              qual: "app.storage_bucket_kind(bucket_id) = "
                + "'midia-privada' and "
                + "app.is_public_storefront_object(name)",
              with_check: "" }
          : { name,
              cmd: name.endsWith("_select") ? "SELECT"
                : name.endsWith("_insert") ? "INSERT" : "DELETE",
              roles: "{authenticated}",
              qual: "app.storage_bucket_kind(bucket_id) is not null",
              with_check: "" }),
    },
  };
  const clean = inventory.evaluateGate(base);
  assert.deepEqual(clean.failures, []);
  assert.equal(clean.warnings.length, 0); // F9 fechado na 042

  // Resíduo da 2.1: MAINTAIN de authenticated + defaults abertos.
  const dirty = structuredClone(base);
  dirty.effective.authenticated.destructive.MAINTAIN = 122;
  dirty.defaultAcl = [
    {
      for_role: "supabase_admin",
      schema: "public",
      objtype: "r",
      grantee: "anon",
      privilege_type: "TRUNCATE",
    },
  ];
  const gate = inventory.evaluateGate(dirty);
  assert.equal(gate.failures.length, 2);
  assert.match(gate.failures.join(" "), /MAINTAIN/);
  assert.match(gate.failures.join(" "), /default privileges abertos/);
});
