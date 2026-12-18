/**
 * Etapa 4.1, revisão complementar — trava de alvo provada nos
 * CLIs reais do operador (processo filho, sem rede): oficial,
 * divergente e sem declaração são recusados ANTES de conectar
 * ou chamar o provedor; TLS continua obrigatório. Senhas e
 * tokens fictícios; nenhuma URL aqui é alcançada.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DESCARTAVEL = "nvuqamxkdhytfybmuhfo";
const OFICIAL = "xpbwsekchkjckcqzpasf";
const OUTRO = "aaaaaaaaaaaaaaaaaaaa";
const root = process.cwd();

function run(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const dbUrl = (ref: string, ssl = "?sslmode=verify-full") =>
  `postgres://postgres:ficticia@db.${ref}.supabase.co:5432/postgres${ssl}`;
const gate = { GESTCONFEITA_EXPECTED_SUPABASE_REF: DESCARTAVEL };

test("revisão 4.1: db:inventory recusa oficial/divergente/sem declaração antes de conectar", () => {
  const oficial = run(["scripts/db-inventory.mjs"], {
    ...gate, MIGRATION_DATABASE_URL: dbUrl(OFICIAL),
  });
  assert.equal(oficial.status, 2);
  assert.match(oficial.out, /projeto oficial/);
  assert.doesNotMatch(oficial.out, /ficticia/);

  const divergente = run(["scripts/db-inventory.mjs"], {
    ...gate, MIGRATION_DATABASE_URL: dbUrl(OUTRO),
  });
  assert.equal(divergente.status, 2);
  assert.match(divergente.out, /difere do declarado/);

  const semDeclaracao = run(["scripts/db-inventory.mjs"], {
    MIGRATION_DATABASE_URL: dbUrl(DESCARTAVEL),
  });
  assert.equal(semDeclaracao.status, 2);
  assert.match(semDeclaracao.out, /sem .*EXPECTED_SUPABASE_REF declarado/);

  // DATABASE_URL como caminho alternativo também passa pela trava.
  const viaDatabaseUrl = run(["scripts/db-inventory.mjs"], {
    ...gate, DATABASE_URL: dbUrl(OFICIAL),
  });
  assert.equal(viaDatabaseUrl.status, 2);
  assert.match(viaDatabaseUrl.out, /projeto oficial/);
});

test("revisão 4.1: TLS obrigatório no inventário e no migrador (descartável sem sslmode)", () => {
  const inv = run(["scripts/db-inventory.mjs"], {
    ...gate, MIGRATION_DATABASE_URL: dbUrl(DESCARTAVEL, ""),
  });
  assert.equal(inv.status, 2);
  assert.match(inv.out, /sem sslmode|sem TLS/);

  const mig = run(["scripts/migrate.mjs", "--dry-run"], {
    ...gate, MIGRATION_DATABASE_URL: dbUrl(DESCARTAVEL, ""),
  });
  assert.notEqual(mig.status, 0);
  assert.match(mig.out, /sem sslmode|sem TLS/);

  const migOficial = run(["scripts/migrate.mjs", "--status"], {
    ...gate, MIGRATION_DATABASE_URL: dbUrl(OFICIAL),
  });
  assert.notEqual(migOficial.status, 0);
  assert.match(migOficial.out, /projeto oficial/);
});

function storageEnv(ref: string, extra: Record<string, string> = {}) {
  return {
    ...gate,
    NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "ficticia",
    GESTCONFEITA_STORAGE_JOB_TOKEN: "ficticio",
    GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "preview-publico",
    GESTCONFEITA_STORAGE_BUCKET_MEDIA: "preview-midia",
    GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS: "preview-anexos",
    ...extra,
  };
}

test("revisão 4.1: CLIs de Storage recusam oficial/divergente/sem declaração antes de qualquer chamada", () => {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-guard-"));
  const inv = join(dir, "inv.json");
  writeFileSync(inv, JSON.stringify({ arquivos: [] }));
  const manifesto = join(dir, "manifesto.json");
  writeFileSync(manifesto, JSON.stringify({ version: 1, files: [] }));
  const clis: Array<[string, string[]]> = [
    ["scripts/storage-reconcile.ts",
      ["--inventario", inv, "--disco", dir, "--destino", "provedor"]],
    ["scripts/storage-migrate.ts",
      ["--inventario", inv, "--disco", dir, "--destino", "provedor"]],
    ["scripts/storage-purge.ts",
      ["--inventario", inv, "--destino", "provedor"]],
    ["scripts/storage-restore.ts",
      ["--inventario", inv, "--destino", "provedor"]],
    ["scripts/storage-restore.ts",
      ["--inventario", inv, "--manifesto", manifesto,
       "--origem", "provedor", "--destino", `diretorio:${dir}/x`]],
  ];
  for (const [cli, args] of clis) {
    const oficial = run(["--import", "tsx", cli, ...args],
      storageEnv(OFICIAL));
    assert.notEqual(oficial.status, 0, cli);
    assert.match(oficial.out, /projeto oficial/, cli);
  }
  const divergente = run(
    ["--import", "tsx", "scripts/storage-reconcile.ts",
     "--inventario", inv, "--disco", dir, "--destino", "provedor"],
    storageEnv(OUTRO));
  assert.notEqual(divergente.status, 0);
  assert.match(divergente.out, /difere do declarado/);

  const semDeclaracao = run(
    ["--import", "tsx", "scripts/storage-reconcile.ts",
     "--inventario", inv, "--disco", dir, "--destino", "provedor"],
    storageEnv(DESCARTAVEL, { GESTCONFEITA_EXPECTED_SUPABASE_REF: "" }));
  assert.notEqual(semDeclaracao.status, 0);
  assert.match(semDeclaracao.out, /sem .*EXPECTED_SUPABASE_REF declarado/);

  // Inventário --banco apontando ao oficial também é recusado,
  // mesmo com destino local.
  const bancoOficial = run(
    ["--import", "tsx", "scripts/storage-reconcile.ts",
     "--banco", "--disco", dir],
    { ...gate, MIGRATION_DATABASE_URL: dbUrl(OFICIAL) });
  assert.notEqual(bancoOficial.status, 0);
  assert.match(bancoOficial.out, /projeto oficial/);

  // TLS: --banco remoto sem sslmode e provedor http são recusados.
  const bancoSemTls = run(
    ["--import", "tsx", "scripts/storage-reconcile.ts",
     "--banco", "--disco", dir],
    { ...gate, MIGRATION_DATABASE_URL: dbUrl(DESCARTAVEL, "") });
  assert.notEqual(bancoSemTls.status, 0);
  assert.match(bancoSemTls.out, /sslmode/);

  const provedorHttp = run(
    ["--import", "tsx", "scripts/storage-reconcile.ts",
     "--inventario", inv, "--disco", dir, "--destino", "provedor"],
    storageEnv(DESCARTAVEL, {
      NEXT_PUBLIC_SUPABASE_URL: `http://${DESCARTAVEL}.supabase.co`,
    }));
  assert.notEqual(provedorHttp.status, 0);
  assert.match(provedorHttp.out, /https/);
});

test("revisão 4.1: roteiro de concorrência recusa oficial e remoto sem TLS antes do psql", () => {
  const runSh = (env: Record<string, string>) => {
    const r = spawnSync("bash", ["scripts/pg-real-concurrency/run.sh"], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv,
    });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const base = {
    ...gate,
    GESTCONFEITA_PG_DISPOSABLE: "1",
    GESTCONFEITA_PG_ALLOW_REMOTE: "1",
  };
  const oficial = runSh({
    ...base,
    DATABASE_URL:
      `postgres://postgres:ficticia@db.${OFICIAL}.supabase.co:5432/gestconfeita_test?sslmode=verify-full`,
  });
  assert.equal(oficial.status, 2);
  assert.match(oficial.out, /projeto oficial/);
  assert.doesNotMatch(oficial.out, /ficticia/);

  const semTls = runSh({
    ...base,
    DATABASE_URL:
      `postgres://postgres:ficticia@db.${DESCARTAVEL}.supabase.co:5432/gestconfeita_test`,
  });
  assert.equal(semTls.status, 2);
  assert.match(semTls.out, /sem TLS|sslmode/);
});

test("revisão 4.1: .env.local protegido pelo .gitignore (git check-ignore)", () => {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-ignore-"));
  copyFileSync(join(root, ".gitignore"), join(dir, ".gitignore"));
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(git(["init", "-q"]).status, 0);
  for (const name of [".env.local", ".env", ".env.production"]) {
    const r = git(["check-ignore", "-v", name]);
    assert.equal(r.status, 0, `${name} deveria estar ignorado`);
    assert.match(r.stdout, /\.gitignore/);
  }
  // .env.example continua versionável (exceção explícita):
  // aparece como não rastreado; .env.local nem aparece.
  writeFileSync(join(dir, ".env.example"), "");
  writeFileSync(join(dir, ".env.local"), "");
  const status = git(["status", "--porcelain"]);
  assert.equal(status.status, 0);
  assert.match(status.stdout, /\?\? \.env\.example/);
  assert.doesNotMatch(status.stdout, /\.env\.local/);
});
