/**
 * Etapa 4.1 — trava de alvo Supabase dos scripts do operador.
 * Provas locais, sem rede e sem credencial real: URLs sintéticas
 * com senha fictícia; a trava decide antes de qualquer conexão.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertSupabaseTarget, supabaseRefFromUrl } from "../scripts/supabase-target-guard.mjs";
import * as migrator from "../scripts/migrate.mjs";

const DESCARTAVEL = "nvuqamxkdhytfybmuhfo";
const OFICIAL = "xpbwsekchkjckcqzpasf";
const envGate = { GESTCONFEITA_EXPECTED_SUPABASE_REF: DESCARTAVEL } as unknown as NodeJS.ProcessEnv;

test("trava 4.1: ref extraído de API, conexão direta e pooler", () => {
  assert.equal(
    supabaseRefFromUrl(new URL(`https://${DESCARTAVEL}.supabase.co`)),
    DESCARTAVEL,
  );
  assert.equal(
    supabaseRefFromUrl(
      new URL(`postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co:5432/postgres`),
    ),
    DESCARTAVEL,
  );
  assert.equal(
    supabaseRefFromUrl(
      new URL(`postgres://postgres.${DESCARTAVEL}:ficticia@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`),
    ),
    DESCARTAVEL,
  );
  assert.equal(
    supabaseRefFromUrl(new URL("postgres://u:p@localhost:5432/postgres")),
    null,
  );
});

test("trava 4.1: descartável declarado é aceito (só formato, sem rede)", () => {
  const ok = assertSupabaseTarget(
    new URL(`postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co:5432/postgres?sslmode=verify-full`),
    envGate,
  );
  assert.equal(ok.ref, DESCARTAVEL);
});

test("trava 4.1: oficial recusado sempre, mesmo declarado", () => {
  assert.throws(
    () =>
      assertSupabaseTarget(
        new URL(`postgres://postgres:ficticia@db.${OFICIAL}.supabase.co:5432/postgres?sslmode=require`),
        envGate,
      ),
    /projeto oficial/,
  );
  assert.throws(
    () =>
      assertSupabaseTarget(
        new URL(`https://${OFICIAL}.supabase.co`),
        { GESTCONFEITA_EXPECTED_SUPABASE_REF: OFICIAL } as unknown as NodeJS.ProcessEnv,
      ),
    /nunca é alvo/,
  );
});

test("trava 4.1: outro projeto e alvo sem declaração são recusados", () => {
  assert.throws(
    () =>
      assertSupabaseTarget(
        new URL("https://aaaaaaaaaaaaaaaaaaaa.supabase.co"),
        envGate,
      ),
    /difere do declarado/,
  );
  assert.throws(
    () =>
      assertSupabaseTarget(
        new URL(`https://${DESCARTAVEL}.supabase.co`),
        {} as unknown as NodeJS.ProcessEnv,
      ),
    /sem .*EXPECTED_SUPABASE_REF declarado/,
  );
  assert.throws(
    () =>
      assertSupabaseTarget(new URL("https://exemplo.com"), envGate),
    /não é identificável/,
  );
});

test("trava 4.1: migrador recusa oficial e divergente antes de conectar; TLS segue exigido", () => {
  assert.throws(
    () =>
      migrator.resolveTarget({
        ...envGate,
        MIGRATION_DATABASE_URL:
          `postgres://postgres:ficticia@db.${OFICIAL}.supabase.co:5432/postgres?sslmode=require`,
      }),
    /projeto oficial/,
  );
  assert.throws(
    () =>
      migrator.resolveTarget({
        ...envGate,
        MIGRATION_DATABASE_URL:
          `postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co:5432/postgres`,
      }),
    /sem TLS/,
  );
  const ok = migrator.resolveTarget({
    ...envGate,
    MIGRATION_DATABASE_URL:
      `postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co:5432/postgres?sslmode=verify-full`,
  });
  assert.equal(ok.port, "5432");
  // Local de desenvolvimento/teste não é afetado pela trava.
  const local = migrator.resolveTarget({
    DATABASE_URL: "postgres://u:p@localhost:5432/gestconfeita_dev",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(local.isLocal, true);
});
