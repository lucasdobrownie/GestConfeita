import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Database,
  assertEnvironmentAllowed,
  getDb,
  __resetDbForTests,
} from "../lib/db/client";

// Frente 1 — bloqueio de banco incorreto em produção.
// PGlite é exclusivo de desenvolvimento/testes; enquanto não
// existir adaptador PostgreSQL real (Etapa 2), produção falha
// explicitamente, mesmo com AUTH_PROVIDER=supabase e/ou
// DATABASE_URL presentes (variável não é prova de conexão),
// sem fallback silencioso para o banco de desenvolvimento.

const GUARD = /PGlite é exclusivo de desenvolvimento\/testes/;

const ENV_KEYS = [
  "NODE_ENV",
  "AUTH_PROVIDER",
  "DATABASE_URL",
  "GESTCONFEITA_DB",
  "GESTCONFEITA_DB_DIR",
  "GESTCONFEITA_SEED_DEV",
] as const;

function snapshotEnv(): Map<string, string | undefined> {
  return new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
}

function restoreEnv(snapshot: Map<string, string | undefined>) {
  for (const [k, v] of snapshot) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function setEnv(values: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test("produção sem AUTH_PROVIDER falha", () => {
  assert.throws(
    () => assertEnvironmentAllowed({ NODE_ENV: "production" } as NodeJS.ProcessEnv),
    GUARD,
  );
});

test("produção com AUTH_PROVIDER=supabase falha (não é prova de conexão)", () => {
  assert.throws(
    () => assertEnvironmentAllowed({
      NODE_ENV: "production", AUTH_PROVIDER: "supabase",
    } as NodeJS.ProcessEnv),
    GUARD,
  );
});

test("produção com DATABASE_URL presente falha (sem adaptador real)", () => {
  assert.throws(
    () => assertEnvironmentAllowed({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://usuario:senha@localhost:5432/gestconfeita",
    } as NodeJS.ProcessEnv),
    GUARD,
  );
  assert.throws(
    () => assertEnvironmentAllowed({
      NODE_ENV: "production",
      AUTH_PROVIDER: "supabase",
      DATABASE_URL: "postgres://usuario:senha@localhost:5432/gestconfeita",
    } as NodeJS.ProcessEnv),
    GUARD,
  );
});

test("ambiente desconhecido (ex.: staging) também falha fechado", () => {
  assert.throws(
    () => assertEnvironmentAllowed({
      NODE_ENV: "staging", AUTH_PROVIDER: "supabase",
    } as unknown as NodeJS.ProcessEnv),
    GUARD,
  );
});

test("só desenvolvimento e teste explícitos são permitidos", () => {
  assert.doesNotThrow(() => assertEnvironmentAllowed(
    { NODE_ENV: "development" } as NodeJS.ProcessEnv));
  assert.doesNotThrow(() => assertEnvironmentAllowed(
    { NODE_ENV: "test" } as NodeJS.ProcessEnv));
});

test("NODE_ENV ausente falha fechado (sem PGlite nem seed dev)", () => {
  assert.throws(
    () => assertEnvironmentAllowed({} as NodeJS.ProcessEnv),
    GUARD,
  );
  assert.throws(
    () => assertEnvironmentAllowed({
      AUTH_PROVIDER: "supabase",
    } as unknown as NodeJS.ProcessEnv),
    GUARD,
  );
});

test("NODE_ENV vazio falha fechado (sem PGlite nem seed dev)", () => {
  assert.throws(
    () => assertEnvironmentAllowed({ NODE_ENV: "" } as unknown as NodeJS.ProcessEnv),
    GUARD,
  );
});

test("construtor e getDb com NODE_ENV ausente/vazio não criam banco", async () => {
  const snapshot = snapshotEnv();
  const base = mkdtempSync(join(tmpdir(), "gestconfeita-guard-"));
  const dataDir = join(base, "pglite-nao-deve-existir");
  try {
    await __resetDbForTests();
    for (const nodeEnv of [undefined, ""]) {
      setEnv({
        NODE_ENV: nodeEnv,
        AUTH_PROVIDER: "supabase",
        GESTCONFEITA_DB: undefined,
        GESTCONFEITA_DB_DIR: dataDir,
      });
      assert.throws(() => new Database(dataDir), GUARD);
      assert.throws(() => getDb(), GUARD);
      assert.equal(existsSync(dataDir), false,
        "NODE_ENV ausente/vazio não pode criar o banco de desenvolvimento");
    }
  } finally {
    restoreEnv(snapshot);
    await __resetDbForTests();
    rmSync(base, { recursive: true, force: true });
  }
});

test("construtor em produção não instancia PGlite nem cria diretório", () => {
  const snapshot = snapshotEnv();
  const base = mkdtempSync(join(tmpdir(), "gestconfeita-guard-"));
  const dataDir = join(base, "pglite-nao-deve-existir");
  try {
    setEnv({
      NODE_ENV: "production",
      AUTH_PROVIDER: "supabase",
      DATABASE_URL: "postgres://usuario:senha@localhost:5432/gestconfeita",
    });
    assert.throws(() => new Database(dataDir), GUARD);
    assert.equal(existsSync(dataDir), false,
      "diretório do banco dev não pode ser criado em produção");
    assert.throws(() => new Database(), GUARD);
  } finally {
    restoreEnv(snapshot);
    rmSync(base, { recursive: true, force: true });
  }
});

test("getDb em produção falha sem criar diretório/banco", async () => {
  const snapshot = snapshotEnv();
  const base = mkdtempSync(join(tmpdir(), "gestconfeita-guard-"));
  const dataDir = join(base, "pglite-nao-deve-existir");
  try {
    await __resetDbForTests();
    setEnv({
      NODE_ENV: "production",
      AUTH_PROVIDER: "supabase",
      GESTCONFEITA_DB: undefined,
      GESTCONFEITA_DB_DIR: dataDir,
    });
    assert.throws(() => getDb(), GUARD);
    assert.equal(existsSync(dataDir), false,
      "getDb em produção não pode criar o banco de desenvolvimento");
  } finally {
    restoreEnv(snapshot);
    await __resetDbForTests();
    rmSync(base, { recursive: true, force: true });
  }
});

test("getDb não serve singleton dev se o ambiente virar produção", async () => {
  const snapshot = snapshotEnv();
  try {
    await __resetDbForTests();
    setEnv({
      NODE_ENV: "test",
      GESTCONFEITA_DB: "memory",
      GESTCONFEITA_SEED_DEV: "0",
    });
    const db = getDb();
    await db.waitReady();
    setEnv({ NODE_ENV: "production", AUTH_PROVIDER: "supabase" });
    assert.throws(() => getDb(), GUARD);
  } finally {
    restoreEnv(snapshot);
    await __resetDbForTests();
  }
});

test("construtor em teste instancia PGlite normalmente", async () => {
  const snapshot = snapshotEnv();
  let db: Database | undefined;
  try {
    setEnv({ NODE_ENV: "test", GESTCONFEITA_SEED_DEV: "0" });
    db = new Database();
    await db.waitReady();
    const result = await db.adminQuery<{ ok: number }>("select 1 as ok");
    assert.equal(result.rows[0].ok, 1);
  } finally {
    await db?.close().catch(() => {});
    restoreEnv(snapshot);
  }
});
