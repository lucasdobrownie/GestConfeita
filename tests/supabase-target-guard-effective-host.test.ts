/**
 * Etapa 4.1, correção bloqueante — host EFETIVO da URI
 * PostgreSQL. No `pg` (pg-connection-string) e no libpq/psql,
 * parâmetros da query (host/user/port) vencem a autoridade:
 * validar só o hostname deixava a trava aprovar o descartável
 * e o cliente conectar no oficial. Estes testes executam os
 * CLIs reais em processo filho, sem rede, e provam a recusa
 * ANTES de qualquer tentativa de conexão. Senhas fictícias;
 * nenhuma URL aqui é alcançada.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertSupabaseTarget } from "../scripts/supabase-target-guard.mjs";

const DESCARTAVEL = "nvuqamxkdhytfybmuhfo";
const OFICIAL = "xpbwsekchkjckcqzpasf";
const OUTRO = "aaaaaaaaaaaaaaaaaaaa";
const root = process.cwd();
const gate = { GESTCONFEITA_EXPECTED_SUPABASE_REF: DESCARTAVEL };
const TLS = "sslmode=verify-full";
const db = (ref: string) => `db.${ref}.supabase.co`;

// Cenários de desvio: [nome, URL, padrão da recusa]
const desvios: Array<[string, string, RegExp]> = [
  ["autoridade descartável + host oficial",
   `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}&host=${db(OFICIAL)}`,
   /projeto oficial/],
  ["autoridade oficial + host descartável",
   `postgres://postgres:ficticia@${db(OFICIAL)}:5432/postgres?${TLS}&host=${db(DESCARTAVEL)}`,
   /projeto oficial/],
  ["autoridade descartável + host de terceiro",
   `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}&host=${db(OUTRO)}`,
   /diverge|difere/],
  ["autoridade descartável + hostaddr incompatível",
   `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}&hostaddr=192.0.2.10`,
   /hostaddr/],
  ["autoridade local + host remoto sem TLS",
   `postgres://postgres:ficticia@localhost:5432/postgres?host=${db(DESCARTAVEL)}`,
   /sslmode|TLS/],
  ["pooler com user desviando para o oficial",
   `postgres://postgres.${DESCARTAVEL}:ficticia@aws-0-sa-east-1.pooler.supabase.com:5432/postgres?${TLS}&user=postgres.${OFICIAL}`,
   /projeto oficial|diverge/],
  ["port divergente (pooler transacional disfarçado)",
   `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}&port=6543`,
   /port diverge/],
];

function runNode(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test("host efetivo: migrador recusa desvios antes de conectar", () => {
  for (const [nome, url, padrao] of desvios) {
    const r = runNode(["scripts/migrate.mjs", "--dry-run"],
      { ...gate, MIGRATION_DATABASE_URL: url });
    assert.notEqual(r.status, 0, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
});

test("host efetivo: db:inventory recusa desvios antes de conectar", () => {
  for (const [nome, url, padrao] of desvios) {
    const r = runNode(["scripts/db-inventory.mjs"],
      { ...gate, MIGRATION_DATABASE_URL: url });
    assert.equal(r.status, 2, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
});

test("host efetivo: Storage --banco recusa desvios antes de conectar", () => {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-host-"));
  for (const [nome, url, padrao] of desvios) {
    const r = runNode(
      ["--import", "tsx", "scripts/storage-reconcile.ts",
       "--banco", "--disco", dir],
      { ...gate, MIGRATION_DATABASE_URL: url });
    assert.notEqual(r.status, 0, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
});

test("host efetivo: roteiro de concorrência recusa desvios antes do psql", () => {
  const runSh = (url: string) => {
    const r = spawnSync("bash",
      ["scripts/pg-real-concurrency/run.sh"], {
        cwd: root, encoding: "utf8", timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "", ...gate,
          GESTCONFEITA_PG_DISPOSABLE: "1",
          GESTCONFEITA_PG_ALLOW_REMOTE: "1",
          DATABASE_URL: url.replace("/postgres?", "/gestconfeita_test?"),
        } as unknown as NodeJS.ProcessEnv,
      });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  for (const [nome, url, padrao] of desvios) {
    const r = runSh(url);
    assert.equal(r.status, 2, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
});

test("host efetivo: local + host remoto exige ref declarado", () => {
  const url =
    `postgres://postgres:ficticia@localhost:5432/postgres?${TLS}&host=${db(DESCARTAVEL)}`;
  const semDeclaracao = runNode(["scripts/db-inventory.mjs"],
    { MIGRATION_DATABASE_URL: url });
  assert.equal(semDeclaracao.status, 2);
  assert.match(semDeclaracao.out,
    /sem .*EXPECTED_SUPABASE_REF declarado/);
});

test("host efetivo: URI sem ambiguidade preserva o comportamento", () => {
  const env = gate as unknown as NodeJS.ProcessEnv;
  // Direta correta, sem parâmetros de desvio.
  const direta = assertSupabaseTarget(new URL(
    `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}`), env);
  assert.equal(direta.ref, DESCARTAVEL);
  assert.equal(direta.effectiveHost, db(DESCARTAVEL));
  assert.equal(direta.isLocal, false);
  // host repetindo a autoridade não é desvio.
  const repetido = assertSupabaseTarget(new URL(
    `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}&host=${db(DESCARTAVEL)}`), env);
  assert.equal(repetido.ref, DESCARTAVEL);
  // Autoridade local + host efetivo descartável com TLS:
  // destino validado por inteiro e aceito na trava.
  const viaLocal = assertSupabaseTarget(new URL(
    `postgres://postgres:ficticia@localhost:5432/postgres?${TLS}&host=${db(DESCARTAVEL)}`), env);
  assert.equal(viaLocal.ref, DESCARTAVEL);
  assert.equal(viaLocal.isLocal, false);
  // Socket Unix local segue local.
  const socket = assertSupabaseTarget(new URL(
    "postgres://postgres:ficticia@localhost:5432/postgres?host=/tmp"), env);
  assert.equal(socket.isLocal, true);
  // Ambiguidades recusadas também na função (duplicado,
  // service, fragmento, multi-host, PG* do ambiente).
  for (const url of [
    `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?sslmode=disable&sslmode=verify-full`,
    `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}&service=outro`,
    `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}#frag`,
    `postgres://postgres:ficticia@localhost:5432/postgres?${TLS}&host=${db(DESCARTAVEL)},${db(OFICIAL)}`,
  ]) {
    assert.throws(
      () => assertSupabaseTarget(new URL(url), env), /RECUSADO/);
  }
  assert.throws(
    () => assertSupabaseTarget(new URL(
      `postgres://postgres:ficticia@${db(DESCARTAVEL)}:5432/postgres?${TLS}`),
      { ...gate, PGHOST: db(OFICIAL) } as unknown as NodeJS.ProcessEnv),
    /PGHOST/);
});
