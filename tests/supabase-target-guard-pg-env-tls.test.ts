/**
 * Etapa 4.1, auditoria complementar — variáveis de ambiente
 * PostgreSQL não desviam o destino nem enfraquecem o TLS.
 * O `pg` lê PGSSLMODE quando a URI não fixa ssl e o
 * libpq/psql lê PGSSLMODE/PGSSL* como padrão herdado; para
 * alvo remoto, a URI validada é a única fonte da política.
 * Estes testes executam os CLIs reais em processo filho, sem
 * rede, e provam a recusa ANTES de qualquer conexão.
 * Senhas fictícias; nenhuma URL aqui é alcançada.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertSupabaseTarget, explicitPgSsl,
} from "../scripts/supabase-target-guard.mjs";

const DESCARTAVEL = "nvuqamxkdhytfybmuhfo";
const OFICIAL = "xpbwsekchkjckcqzpasf";
const root = process.cwd();
const gate = { GESTCONFEITA_EXPECTED_SUPABASE_REF: DESCARTAVEL };
const REMOTA =
  `postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co` +
  ":5432/postgres?sslmode=verify-full";

// [nome, env extra, URL, padrão da recusa]
const conflitos: Array<
  [string, Record<string, string>, string, RegExp]
> = [
  ["PGSSLMODE=disable com sslmode forte na URI",
   { PGSSLMODE: "disable" }, REMOTA, /PGSSLMODE/],
  ["PGSSLMODE=prefer com sslmode forte na URI",
   { PGSSLMODE: "prefer" }, REMOTA, /PGSSLMODE/],
  ["PGSSLMODE=require não substitui sslmode da URI",
   { PGSSLMODE: "require" },
   REMOTA.replace("?sslmode=verify-full", ""), /PGSSLMODE/],
  ["PGSSL herdado",
   { PGSSL: "disable" }, REMOTA, /PGSSL/],
  ["PGSSLROOTCERT troca a âncora de confiança",
   { PGSSLROOTCERT: "/tmp/ca-ficticia.pem" }, REMOTA,
   /PGSSLROOTCERT/],
  ["PGSSLCERT herdado",
   { PGSSLCERT: "/tmp/cert-ficticio.pem" }, REMOTA, /PGSSLCERT/],
  ["PGREQUIRESSL=0 herdado",
   { PGREQUIRESSL: "0" }, REMOTA, /PGREQUIRESSL/],
  ["NODE_TLS_REJECT_UNAUTHORIZED=0",
   { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, REMOTA,
   /NODE_TLS_REJECT_UNAUTHORIZED/],
  ["NODE_EXTRA_CA_CERTS troca a âncora",
   { NODE_EXTRA_CA_CERTS: "/tmp/ca-ficticia.pem" }, REMOTA,
   /NODE_EXTRA_CA_CERTS/],
  ["PGHOST oficial com URI descartável",
   { PGHOST: `db.${OFICIAL}.supabase.co` }, REMOTA, /PGHOST/],
  ["PGHOSTADDR herdado",
   { PGHOSTADDR: "192.0.2.10" }, REMOTA, /PGHOSTADDR/],
  ["PGSERVICE herdado",
   { PGSERVICE: "outro" }, REMOTA, /PGSERVICE/],
  ["PGSERVICEFILE herdado",
   { PGSERVICEFILE: "/tmp/pg_service.conf" }, REMOTA,
   /PGSERVICEFILE/],
  ["uselibpqcompat enfraquece sslmode=require no pg",
   {}, REMOTA.replace("sslmode=verify-full",
     "sslmode=require&uselibpqcompat=true"), /uselibpqcompat/],
  ["sslrootcert na URI troca a âncora",
   {}, `${REMOTA}&sslrootcert=/tmp/ca-ficticia.pem`,
   /sslrootcert/],
  ["dbname na URI desvia o banco",
   {}, `${REMOTA}&dbname=outro`, /dbname/],
];

function runNode(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test("ambiente PG/TLS: migrador recusa conflitos antes de conectar", () => {
  for (const [nome, extra, url, padrao] of conflitos) {
    const r = runNode(["scripts/migrate.mjs", "--dry-run"],
      { ...gate, ...extra, MIGRATION_DATABASE_URL: url });
    assert.notEqual(r.status, 0, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
  // Opt-in inseguro explícito não reabilita ambiente herdado.
  const r = runNode(["scripts/migrate.mjs", "--dry-run"], {
    ...gate, PGSSLMODE: "disable",
    GESTCONFEITA_MIGRATE_ALLOW_INSECURE: "1",
    MIGRATION_DATABASE_URL:
      REMOTA.replace("?sslmode=verify-full", ""),
  });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /PGSSLMODE/);
});

test("ambiente PG/TLS: db:inventory recusa conflitos antes de conectar", () => {
  for (const [nome, extra, url, padrao] of conflitos) {
    const r = runNode(["scripts/db-inventory.mjs"],
      { ...gate, ...extra, MIGRATION_DATABASE_URL: url });
    assert.equal(r.status, 2, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
});

test("ambiente PG/TLS: Storage --banco recusa conflitos antes de conectar", () => {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-pgenv-"));
  for (const [nome, extra, url, padrao] of conflitos) {
    const r = runNode(
      ["--import", "tsx", "scripts/storage-reconcile.ts",
       "--banco", "--disco", dir],
      { ...gate, ...extra, MIGRATION_DATABASE_URL: url });
    assert.notEqual(r.status, 0, nome);
    assert.match(r.out, padrao, nome);
    assert.doesNotMatch(r.out, /ficticia/, nome);
  }
});

test("ambiente PG/TLS: roteiro de concorrência recusa antes do psql", () => {
  for (const [nome, extra, url, padrao] of conflitos) {
    const r = spawnSync("bash",
      ["scripts/pg-real-concurrency/run.sh"], {
        cwd: root, encoding: "utf8", timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "", ...gate, ...extra,
          GESTCONFEITA_PG_DISPOSABLE: "1",
          GESTCONFEITA_PG_ALLOW_REMOTE: "1",
          DATABASE_URL: url.replace(
            ":5432/postgres", ":5432/gestconfeita_test"),
        } as unknown as NodeJS.ProcessEnv,
      });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 2, nome);
    assert.match(out, padrao, nome);
    assert.doesNotMatch(out, /ficticia/, nome);
  }
});

test("ambiente PG/TLS: precedência segura e TLS explícito", () => {
  const env = gate as unknown as NodeJS.ProcessEnv;
  // PGUSER/PGPORT com componente fixado na URI: pg e libpq
  // dão precedência à URI, o ambiente não desvia.
  const ok = assertSupabaseTarget(new URL(REMOTA), {
    ...gate, PGUSER: `postgres.${OFICIAL}`, PGPORT: "6543",
    PGDATABASE: "outro", PGPASSWORD: "ficticia",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(ok.ref, DESCARTAVEL);
  assert.equal(ok.effectivePort, "5432");
  // Componente ausente na URI + ambiente: recusa.
  for (const [url, extra] of [
    [`postgres://db.${DESCARTAVEL}.supabase.co:5432/postgres?sslmode=verify-full`,
     { PGUSER: "postgres" }],
    [`postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co/postgres?sslmode=verify-full`,
     { PGPORT: "6543" }],
    [`postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co:5432?sslmode=verify-full`,
     { PGDATABASE: "outro" }],
    [`postgres://postgres@db.${DESCARTAVEL}.supabase.co:5432/postgres?sslmode=verify-full`,
     { PGPASSWORD: "ficticia" }],
  ] as Array<[string, Record<string, string>]>) {
    assert.throws(
      () => assertSupabaseTarget(new URL(url),
        { ...gate, ...extra } as unknown as NodeJS.ProcessEnv),
      /RECUSADO/);
  }
  // Alvo local: PGSSLMODE herdado não enfraquece nada (sem
  // TLS a proteger) e segue aceito na trava.
  const local = assertSupabaseTarget(new URL(
    "postgres://postgres:ficticia@localhost:5432/postgres"),
    { PGSSLMODE: "disable" } as unknown as NodeJS.ProcessEnv);
  assert.equal(local.isLocal, true);
  // TLS explícito do cliente pg a partir do alvo validado.
  assert.deepEqual(explicitPgSsl(ok),
    { rejectUnauthorized: true });
  assert.equal(explicitPgSsl(local), undefined);
  // HTTPS remoto do provedor: ambiente não desliga a
  // verificação de certificado.
  assert.throws(
    () => assertSupabaseTarget(
      new URL(`https://${DESCARTAVEL}.supabase.co`),
      { ...gate, NODE_TLS_REJECT_UNAUTHORIZED: "0" } as
        unknown as NodeJS.ProcessEnv),
    /NODE_TLS_REJECT_UNAUTHORIZED/);
  assert.equal(env.GESTCONFEITA_EXPECTED_SUPABASE_REF, DESCARTAVEL);
});
