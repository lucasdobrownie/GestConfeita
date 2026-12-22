import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PgDatabase,
  assertEnvironmentAllowed,
  getDb,
  resolveDbMode,
  validatePgConfig,
  __resetDbForTests,
} from "../lib/db/client";

// Etapa 2, subetapa 2.3 — adaptador PostgreSQL atrás da trava.
// Regras puras de modo/configuração fail-closed (sem banco):
// preview/production nunca caem para PGlite; configuração
// inválida reprova com erro específico. Desde a 2.6,
// configuração válida de banco + Auth real libera o caminho
// (sem conectar aqui); sem Auth, recusa sem fallback.

const env = (v: Record<string, string | undefined>) =>
  v as unknown as NodeJS.ProcessEnv;

const VALID_REMOTE = {
  GESTCONFEITA_ENV: "production",
  NODE_ENV: "production",
  DATABASE_URL: "postgres://app_server.ref:segredo@db.exemplo.com:6543/postgres?sslmode=require",
};

test("modo: GESTCONFEITA_ENV explícito manda; desconhecido falha", () => {
  assert.equal(resolveDbMode(env({ GESTCONFEITA_ENV: "preview", NODE_ENV: "production" })), "preview");
  assert.equal(resolveDbMode(env({ NODE_ENV: "test" })), "test");
  assert.throws(() => resolveDbMode(env({ GESTCONFEITA_ENV: "staging" })), /desconhecido/);
  assert.throws(() => resolveDbMode(env({ NODE_ENV: "production" })), /PGlite é exclusivo/);
  assert.throws(() => resolveDbMode(env({})), /PGlite é exclusivo/);
});

test("preview/production sem DATABASE_URL: erro explícito, sem fallback", () => {
  assert.throws(
    () => assertEnvironmentAllowed(env({ GESTCONFEITA_ENV: "preview", NODE_ENV: "production" })),
    /DATABASE_URL ausente.*sem fallback para PGlite/,
  );
});

test("DATABASE_URL inválida ou protocolo errado reprova", () => {
  assert.throws(
    () => validatePgConfig(env({ DATABASE_URL: "não é url" })),
    /DATABASE_URL inválida/,
  );
  assert.throws(
    () => validatePgConfig(env({ DATABASE_URL: "mysql://u:p@host/db" })),
    /protocolo/,
  );
});

test("usuário privilegiado na DATABASE_URL reprova (postgres/service_role)", () => {
  for (const user of ["postgres", "postgres.ref", "service_role", "supabase_admin", "authenticator"]) {
    assert.throws(
      () => validatePgConfig(env({
        DATABASE_URL: `postgres://${user}:x@db.exemplo.com:6543/postgres?sslmode=require`,
      })),
      /usuário privilegiado/,
      user,
    );
  }
});

test("remoto sem TLS verificado reprova; localhost é a única exceção", () => {
  assert.throws(
    () => validatePgConfig(env({
      DATABASE_URL: "postgres://app_server:x@db.exemplo.com:6543/postgres",
    })),
    /sem TLS verificado/,
  );
  assert.throws(
    () => validatePgConfig(env({
      DATABASE_URL: "postgres://app_server:x@db.exemplo.com:6543/postgres?sslmode=disable",
    })),
    /sem TLS verificado/,
  );
  const local = validatePgConfig(env({
    DATABASE_URL: "postgres://app_server_sim:x@127.0.0.1:55442/gestconfeita_test",
  }));
  assert.equal(local.ssl, false);
  const remote = validatePgConfig(env(VALID_REMOTE));
  assert.deepEqual(remote.ssl, { rejectUnauthorized: true, ca: undefined });
});

test("pool fora da faixa 1–5 reprova; padrão é 3", () => {
  assert.equal(validatePgConfig(env(VALID_REMOTE)).poolMax, 3);
  assert.equal(validatePgConfig(env({ ...VALID_REMOTE, GESTCONFEITA_DB_POOL_MAX: "5" })).poolMax, 5);
  for (const bad of ["0", "6", "abc", "2.5"]) {
    assert.throws(
      () => validatePgConfig(env({ ...VALID_REMOTE, GESTCONFEITA_DB_POOL_MAX: bad })),
      /POOL_MAX fora da faixa/,
      bad,
    );
  }
});

test("variável de desenvolvimento em production é recusada, não ignorada", () => {
  for (const key of ["DEV_USER_ID", "DEV_COMPANY_ID", "GESTCONFEITA_SEED_DEV"]) {
    assert.throws(
      () => validatePgConfig(env({ ...VALID_REMOTE, [key]: "1" })),
      /variável de desenvolvimento/,
      key,
    );
  }
});

test("production com banco válido mas sem Auth real recusa, sem fallback", () => {
  assert.throws(
    () => assertEnvironmentAllowed(env(VALID_REMOTE)),
    /NEXT_PUBLIC_SUPABASE_URL.*Auth real é obrigatório.*sem fallback/,
  );
});

test("production com banco + Auth + Storage configurados passa na trava (2.6/3.1)", () => {
  assert.doesNotThrow(() => assertEnvironmentAllowed(env({
    ...VALID_REMOTE,
    NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "chave-publica-de-teste",
    GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
    GESTCONFEITA_STORAGE_BUCKET_MEDIA: "company-media-private",
    GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS: "company-attachments-private",
  })));
});

test("modo development sem NODE_ENV explícito continua recusando o PGlite", () => {
  assert.throws(
    () => assertEnvironmentAllowed(env({ GESTCONFEITA_ENV: "development" })),
    /PGlite é exclusivo/,
  );
  assert.doesNotThrow(() =>
    assertEnvironmentAllowed(env({ GESTCONFEITA_ENV: "test", NODE_ENV: "test" })));
});

test("getDb em preview sem Auth recusa sem servir PGlite nem singleton dev", async () => {
  const keys = [
    "GESTCONFEITA_ENV", "NODE_ENV", "DATABASE_URL", "GESTCONFEITA_DB",
    "GESTCONFEITA_SEED_DEV", "DEV_USER_ID", "DEV_COMPANY_ID",
  ];
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  try {
    await __resetDbForTests();
    process.env.GESTCONFEITA_ENV = "preview";
    (process.env as Record<string,string>).NODE_ENV = "production";
    process.env.DATABASE_URL = VALID_REMOTE.DATABASE_URL;
    // O workflow de smoke injeta seed/identidade de desenvolvimento
    // globalmente; removê-las neste caso isola o gate específico de Auth.
    delete process.env.GESTCONFEITA_SEED_DEV;
    delete process.env.DEV_USER_ID;
    delete process.env.DEV_COMPANY_ID;
    assert.throws(() => getDb(), /Auth real é obrigatório/);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await __resetDbForTests();
  }
});

test("adaptador pg: adminExec/adminQuery recusam (fora da interface de produção)", async () => {
  const db = PgDatabase.fromEnv(env({
    DATABASE_URL: "postgres://app_server_sim:x@127.0.0.1:55442/gestconfeita_test",
  }));
  await assert.rejects(() => db.adminExec("select 1"), /adminExec não existe/);
  await assert.rejects(() => db.adminQuery("select 1"), /adminQuery não existe/);
  await db.close();
});
