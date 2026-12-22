// GestConfeita — migrador de PostgreSQL real (Etapa 2, subetapa 2.2).
//
// Substitui, no caminho real, a aplicação de migrations no boot
// do cliente de desenvolvimento (PGlite, só development/test).
// Quem migra é este script, fora do boot, com credencial própria
// de migrador e conexão direta/session — nunca o pooler em modo
// transação (lock de sessão e DDL não sobrevivem a ele) e nunca
// a aplicação. A aplicação não ganha fallback: sem adaptador
// real (subetapa 2.3) ela continua recusando fora de dev/test.
//
// Garantias desta subetapa (plano §8, achados F3/F5/F12 da 2.1):
//   * histórico próprio fora de public: gestconfeita.schema_migrations
//     (version, name, sha256, applied_at, applied_by, duration_ms),
//     sem grant para PUBLIC/papéis da aplicação;
//   * checksum SHA-256 por arquivo: divergente, nome trocado,
//     arquivo sumido ou pendente fora de ordem = abortar antes de
//     aplicar qualquer coisa;
//   * lock de sessão (pg_advisory_lock) antes de ler o histórico:
//     segundo migrador espera com prazo ou falha, nunca migra em
//     paralelo;
//   * uma transação por migration (exceção só com a diretiva
//     explícita `-- gestconfeita:non-transactional` no cabeçalho,
//     para DDL que não roda em transação, ex.: CREATE INDEX
//     CONCURRENTLY — falha nesse modo pode deixar estado parcial
//     sem registro: correção é migration nova para frente);
//   * WARNING do servidor e NOTICE de privilégio são ERRO, não
//     sucesso silencioso (2.1: revoke sem poder vira WARNING e o
//     privilégio fica de pé; default privileges não aplicados
//     viram NOTICE). NOTICE desconhecido também reprova: quem
//     adicionar um precisa incluí-lo na allowlist com justificativa;
//   * inventário de privilégios antes (fotografia) e depois
//     (trava, scripts/db-inventory.mjs): invariante violada
//     reprova a rodada mesmo com exit 0 das migrations;
//   * falha segura: rollback da migration, sem registro dela,
//     fila para; as anteriores ficam registradas e a retomada é
//     reexecutar o migrador (idempotente no que já aplicou).
//     Correção é migration nova para frente — nunca editar
//     migration aplicada, nunca DDL manual.
//
// Uso:
//   MIGRATION_DATABASE_URL=postgres://... npm run migrate
//   npm run migrate -- --dry-run        valida e lista, sem tocar
//   npm run migrate -- --dry-run-apply  aplica em transação e
//                                       desfaz (prova do zero/cópia)
//   npm run migrate -- --status         histórico × arquivos
// A URL nunca é impressa (pode conter senha).

import pg from "pg";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  collectInventory,
  evaluateGate,
  formatGate,
  formatInventory,
} from "./db-inventory.mjs";
import {
  assertSupabaseTarget, explicitPgSsl,
} from "./supabase-target-guard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const HISTORY_SCHEMA = "gestconfeita";
export const HISTORY_TABLE = "schema_migrations";
const LOCK_KEY = "gestconfeita:migrator";

// ----------------------------------------------------------------
// Arquivos de migration (funções puras, testáveis sem banco)
// ----------------------------------------------------------------

export function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

const FILENAME_RE = /^(\d{3})_([a-z0-9][a-z0-9_]*)\.sql$/;

export function parseMigrationFilename(filename) {
  const m = FILENAME_RE.exec(filename);
  if (!m) return null;
  return { version: Number(m[1]), name: filename };
}

export function isNonTransactional(sql) {
  // Diretiva só vale no cabeçalho (primeiras linhas de comentário).
  const head = sql.split("\n").slice(0, 10).join("\n");
  return /--\s*gestconfeita:non-transactional\b/.test(head);
}

/** Lê e valida o diretório; lança Error com todos os problemas. */
export function loadMigrations(dir) {
  const problems = [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const migrations = [];
  const seen = new Map();
  for (const filename of files) {
    const parsed = parseMigrationFilename(filename);
    if (!parsed) {
      problems.push(
        `arquivo fora do padrão NNN_nome.sql: ${filename}`,
      );
      continue;
    }
    if (seen.has(parsed.version)) {
      problems.push(
        `versão duplicada ${parsed.version}: ${seen.get(parsed.version)} ` +
          `e ${filename}`,
      );
      continue;
    }
    seen.set(parsed.version, filename);
    const content = readFileSync(join(dir, filename));
    migrations.push({
      ...parsed,
      path: join(dir, filename),
      sql: content.toString("utf8"),
      sha256: sha256Hex(content),
      nonTransactional: isNonTransactional(content.toString("utf8")),
    });
  }
  migrations.sort((a, b) => a.version - b.version);
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i].version !== migrations[i - 1].version + 1) {
      problems.push(
        `lacuna na sequência: ${migrations[i - 1].name} -> ` +
          `${migrations[i].name} (migration faltando?)`,
      );
    }
  }
  if (problems.length) {
    throw new Error(
      "diretório de migrations inválido:\n  - " + problems.join("\n  - "),
    );
  }
  if (!migrations.length) {
    throw new Error(`nenhuma migration em ${dir}`);
  }
  return migrations;
}

/**
 * Confere arquivos × histórico. Retorna { pending, applied } ou
 * lança com todos os problemas (checksum, sumida, fora de ordem).
 */
export function planMigrations(migrations, appliedRows) {
  const problems = [];
  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  const appliedVersions = new Set();
  let maxApplied = 0;
  for (const row of appliedRows) {
    const version = Number(row.version);
    appliedVersions.add(version);
    maxApplied = Math.max(maxApplied, version);
    const file = byVersion.get(version);
    if (!file) {
      problems.push(
        `migration aplicada ${version} (${row.name}) não existe mais ` +
          "nos arquivos — histórico e código divergiram",
      );
      continue;
    }
    if (file.name !== row.name) {
      problems.push(
        `versão ${version} aplicada como ${row.name}, arquivo atual ` +
          `é ${file.name} — renomear migration aplicada é proibido`,
      );
    }
    if (file.sha256 !== row.sha256) {
      problems.push(
        `checksum divergente em ${file.name}: histórico ` +
          `${row.sha256.slice(0, 12)}… ≠ arquivo ` +
          `${file.sha256.slice(0, 12)}… — migration aplicada foi ` +
          "editada; correção é migration nova para frente",
      );
    }
  }
  const pending = migrations.filter((m) => !appliedVersions.has(m.version));
  for (const m of pending) {
    if (m.version < maxApplied) {
      problems.push(
        `migration pendente fora de ordem: ${m.name} é anterior à ` +
          `última aplicada (${maxApplied}) — aplicar agora mudaria a ` +
          "ordem que os outros ambientes executaram",
      );
    }
  }
  if (problems.length) {
    throw new Error(
      "histórico incompatível, nada aplicado:\n  - " +
        problems.join("\n  - "),
    );
  }
  return { pending, maxApplied };
}

// ----------------------------------------------------------------
// Avisos do servidor: WARNING e NOTICE relevante são erro (F3)
// ----------------------------------------------------------------

const BENIGN_NOTICE = [
  /does not exist, skipping$/,
  /already exists, skipping$/,
  // 042: ajustar opções (INHERIT/SET) de membership que o
  // criador já tinha emite este NOTICE; o estado final é
  // conferido pela trava de inventário (memberships), então
  // ele não esconde privilégio de pé.
  /has already been granted membership in role/,
  // 051: sem schema storage (dev/test sem provedor) buckets/
  // políticas não são aplicados; o inventário declara a
  // ausência como warning e preview/production seguem
  // recusando operar arquivo até 3.4/3.5. Não esconde
  // privilégio: em projeto do provedor o schema existe e
  // o gate de catálogo da 051 aborta em divergência.
  /^GestConfeita 051: schema storage ausente/,
  // 053: idem para a política da vitrine (dev/test).
  /^GestConfeita 053: schema storage ausente/,
];
const PRIVILEGE_NOTICE =
  /não aplicados|não aplicado|sem privilégio|permission denied|insufficient privilege|no privileges|default privileges/i;

/**
 * Classifica um aviso do servidor durante uma migration.
 * Retorna "fatal" | "benign". WARNING é sempre fatal: é assim que
 * revoke/grant sem poder se manifesta (2.1 §7) — e qualquer outro
 * WARNING em migration merece revisão antes de virar sucesso.
 */
export function classifyNotice(severity, message) {
  if (severity === "WARNING") return "fatal";
  if (severity === "NOTICE") {
    if (PRIVILEGE_NOTICE.test(message)) return "fatal";
    if (BENIGN_NOTICE.some((re) => re.test(message))) return "benign";
    return "fatal"; // desconhecido: allowlist exige justificativa
  }
  return "benign"; // INFO/LOG/DEBUG não são sinal de privilégio
}

// ----------------------------------------------------------------
// Configuração / alvo
// ----------------------------------------------------------------

export function resolveStorageBucketPrefix(env = process.env) {
  const prefix = env.GESTCONFEITA_STORAGE_BUCKET_PREFIX || "";
  if (!["", "preview-"].includes(prefix)) {
    throw new Error(
      "GESTCONFEITA_STORAGE_BUCKET_PREFIX inválido: esperado " +
        "vazio (produção) ou preview- (preview). Sem fallback.",
    );
  }
  return prefix;
}

export function resolveTarget(env = process.env, mode = "") {
  const url = env.MIGRATION_DATABASE_URL || env.DATABASE_URL || "";
  if (!url) {
    throw new Error(
      "defina MIGRATION_DATABASE_URL (preferencial) ou DATABASE_URL " +
        "com a conexão direta/session do papel migrador. Sem alvo, " +
        "nada é executado.",
    );
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("URL de migração inválida (não é uma URI válida)");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("URL de migração fora do formato postgres://");
  }
  // 4.1 (host efetivo): alvo conferido pelo destino que o
  // cliente realmente usará (query vence a autoridade no
  // pg/libpq); oficial sempre recusado, divergência também.
  const target = assertSupabaseTarget(parsed, env, mode);
  const port = target.effectivePort || "5432";
  if (
    port === "6543" &&
    env.GESTCONFEITA_MIGRATE_ALLOW_POOLER !== "1"
  ) {
    throw new Error(
      "porta 6543 é o pooler em modo transação: lock de sessão e " +
        "DDL do migrador exigem conexão direta/session (5432). " +
        "Use a URL direta do migrador.",
    );
  }
  const host = target.effectiveHost;
  const isLocal = target.isLocal;
  const sslmode = target.sslmode;
  if (
    !isLocal &&
    !["require", "verify-ca", "verify-full"].includes(sslmode) &&
    env.GESTCONFEITA_MIGRATE_ALLOW_INSECURE !== "1"
  ) {
    throw new Error(
      "alvo remoto sem sslmode=require/verify-*: a conexão do " +
        "migrador carrega credencial com poder de DDL e não vai " +
        "sem TLS. Configure o TLS do provedor na URL.",
    );
  }
  return { url, host: host || "(socket)", port, isLocal, sslmode };
}

// ----------------------------------------------------------------
// Execução
// ----------------------------------------------------------------

async function ensureHistory(client) {
  await client.query(`create schema if not exists ${HISTORY_SCHEMA}`);
  await client.query(
    `create table if not exists ${HISTORY_SCHEMA}.${HISTORY_TABLE} (
       version integer primary key,
       name text not null unique,
       sha256 text not null,
       applied_at timestamptz not null default now(),
       applied_by text not null,
       duration_ms integer not null
     )`,
  );
  // Histórico é do migrador: nenhum grant para PUBLIC/aplicação.
  await client.query(
    `revoke all on schema ${HISTORY_SCHEMA} from public`,
  );
  await client.query(
    `revoke all on ${HISTORY_SCHEMA}.${HISTORY_TABLE} from public`,
  );
  const roles = (
    await client.query(
      `select rolname from pg_roles where rolname = any($1)`,
      [["anon", "authenticated", "storefront_server", "service_role",
        "authenticator"]],
    )
  ).rows.map((r) => r.rolname);
  for (const role of roles) {
    await client.query(
      `revoke all on schema ${HISTORY_SCHEMA} from "${role}"`,
    );
    await client.query(
      `revoke all on ${HISTORY_SCHEMA}.${HISTORY_TABLE} from "${role}"`,
    );
  }
}

async function readHistory(client) {
  const exists = (
    await client.query(
      `select to_regclass($1) is not null as e`,
      [`${HISTORY_SCHEMA}.${HISTORY_TABLE}`],
    )
  ).rows[0].e;
  if (!exists) return null;
  return (
    await client.query(
      `select version, name, sha256, applied_at, applied_by, duration_ms
       from ${HISTORY_SCHEMA}.${HISTORY_TABLE} order by version`,
    )
  ).rows;
}

async function acquireLock(client, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = (
      await client.query(
        `select pg_try_advisory_lock(hashtext($1), 1) as got`,
        [LOCK_KEY],
      )
    ).rows[0].got;
    if (got) return;
    if (Date.now() >= deadline) {
      throw new Error(
        "outro migrador está com o lock (pg_advisory_lock) e o prazo " +
          `de espera (${timeoutMs} ms) acabou — nada aplicado. ` +
          "Dois deploys migrando em paralelo corrompem o histórico.",
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function releaseLock(client) {
  await client
    .query(`select pg_advisory_unlock(hashtext($1), 1)`, [LOCK_KEY])
    .catch(() => {});
}

/**
 * Um NOTICE de privilégio só deixa de ser erro se o catálogo
 * PROVAR, dentro da mesma transação, que o estado pretendido já
 * está fechado (ex.: admin já fechou os defaults FOR ROLE que o
 * migrador não tem poder de alterar — a 038 emite o NOTICE mesmo
 * assim, e ela é histórica, não editável). Aviso sem prova
 * continua fatal: nada de sucesso silencioso. WARNING nunca é
 * verificável aqui e continua sempre fatal.
 * Retorna os avisos fatais NÃO verificados.
 */
async function unverifiedFatalNotices(client, fatal) {
  const unverified = [];
  for (const n of fatal) {
    const m =
      /default privileges FOR ROLE (\w+) não aplicados/.exec(n.message);
    if (m && n.severity === "NOTICE") {
      const open = (
        await client.query(
          `select count(*)::int n from pg_default_acl d
           cross join lateral aclexplode(d.defaclacl) a
           left join pg_roles r on r.oid = a.grantee
           where pg_get_userbyid(d.defaclrole) = $1
             and (a.grantee = 0 or r.rolname = any($2))`,
          [
            m[1],
            ["anon", "authenticated", "storefront_server",
             "service_role", "authenticator"],
          ],
        )
      ).rows[0].n;
      if (open === 0) continue; // fechado de fato, provado no catálogo
    }
    if (
      n.severity === "NOTICE" &&
      /sem privilégio para revogar TEMP\/schema/.test(n.message)
    ) {
      const row = (
        await client.query(
          `select
             has_database_privilege('public', current_database(),
               'TEMPORARY') as public_temp,
             coalesce((select bool_or(
               has_database_privilege(rolname, current_database(),
                 'TEMPORARY'))
               from pg_roles where rolname = any($1)), false) as app_temp`,
          [["anon", "authenticated", "storefront_server", "service_role"]],
        )
      ).rows[0];
      if (!row.public_temp && !row.app_temp) continue;
    }
    unverified.push(n);
  }
  return unverified;
}

/**
 * Aplica uma migration. `notices` é o coletor ligado ao cliente;
 * aviso fatal não verificado dentro da transação aborta com
 * rollback e sem registro. Retorna { durationMs, benignNotices }.
 */
async function applyOne(client, migration, notices, opts) {
  const start = notices.length;
  const t0 = Date.now();
  const fatalIn = () =>
    notices
      .slice(start)
      .filter((n) => classifyNotice(n.severity, n.message) === "fatal");

  if (migration.nonTransactional) {
    // Sem transação: cada comando confirma sozinho. Falha aqui
    // pode deixar estado parcial SEM registro — runbook: corrigir
    // para frente com migration nova, nunca editar esta.
    await client.query(migration.sql);
    const fatal = fatalIn();
    if (fatal.length) {
      throw new Error(
        `${migration.name}: aviso(s) fatal(is) em migration ` +
          "não-transacional (estado parcial possível, sem registro): " +
          fatal.map((n) => `${n.severity}: ${n.message}`).join(" | "),
      );
    }
  } else {
    await client.query("begin");
    try {
      await client.query(
        `select set_config('search_path', 'public, pg_temp', true),
                set_config('timezone', 'UTC', true),
                set_config('lock_timeout', $1, true),
                set_config('statement_timeout', $2, true),
                set_config('idle_in_transaction_session_timeout', $3, true),
                set_config('app.storage_bucket_prefix', $4, true)`,
        [
          `${opts.lockTimeoutMs}ms`,
          `${opts.statementTimeoutMs}ms`,
          `${opts.idleTimeoutMs}ms`,
          opts.storageBucketPrefix || "",
        ],
      );
      await client.query(migration.sql);
      const fatal = await unverifiedFatalNotices(client, fatalIn());
      if (fatal.length) {
        throw new Error(
          `${migration.name}: aviso(s) de privilégio tratado(s) como ` +
            "erro (migration NÃO registrada, rollback feito): " +
            fatal.map((n) => `${n.severity}: ${n.message}`).join(" | ") +
            " — sucesso de migration não é fechamento aplicado; " +
            "resolva o poder do migrador/defaults e reexecute.",
        );
      }
      const durationMs = Date.now() - t0;
      await client.query(
        `insert into ${HISTORY_SCHEMA}.${HISTORY_TABLE}
           (version, name, sha256, applied_by, duration_ms)
         values ($1, $2, $3, session_user, $4)`,
        [migration.version, migration.name, migration.sha256, durationMs],
      );
      await client.query("commit");
      return {
        durationMs,
        benignNotices: notices.length - start - fatal.length,
      };
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    }
  }
  const durationMs = Date.now() - t0;
  await client.query(
    `insert into ${HISTORY_SCHEMA}.${HISTORY_TABLE}
       (version, name, sha256, applied_by, duration_ms)
     values ($1, $2, $3, session_user, $4)`,
    [migration.version, migration.name, migration.sha256, durationMs],
  );
  return { durationMs, benignNotices: notices.length - start };
}

export async function runMigrator({
  mode = "apply", // apply | dry-run | dry-run-apply | status
  migrationsDir = join(ROOT, "supabase", "migrations"),
  env = process.env,
  lockWaitMs = 60_000,
  lockTimeoutMs = 10_000,
  statementTimeoutMs = 120_000,
  idleTimeoutMs = 60_000,
  log = console.log,
} = {}) {
  const target = resolveTarget(env, mode);
  const storageBucketPrefix = resolveStorageBucketPrefix(env);
  const migrations = loadMigrations(migrationsDir);
  const client = new pg.Client({
    connectionString: target.url,
    // TLS explícito do alvo validado, nunca herdado de
    // PGSSLMODE (a trava recusa o ambiente em alvo remoto).
    ssl: explicitPgSsl(target),
    application_name: "gestconfeita-migrator",
  });
  const notices = [];
  client.on("notice", (n) =>
    notices.push({ severity: n.severity, message: n.message }),
  );
  await client.connect();
  let locked = false;
  try {
    const who = (
      await client.query(
        `select session_user, current_database() as db,
           current_setting('server_version') as server_version`,
      )
    ).rows[0];
    log(
      `== migrador GestConfeita (${mode}) alvo: banco=${who.db} ` +
        `session_user=${who.session_user} host=${target.host}:` +
        `${target.port} server=${who.server_version} ` +
        `migrations nos arquivos=${migrations.length}`,
    );

    await acquireLock(client, lockWaitMs);
    locked = true;

    const invBefore = await collectInventory(client);
    log(formatInventory(invBefore, "antes"));

    const history = await readHistory(client);
    const appliedRows = history ?? [];
    if (history === null) {
      log(
        "  histórico gestconfeita.schema_migrations ainda não existe" +
          (mode === "apply" ? " (será criado pelo migrador)" : ""),
      );
    }
    const { pending, maxApplied } = planMigrations(migrations, appliedRows);
    log(
      `  histórico: ${appliedRows.length} aplicada(s), ` +
        `head=${maxApplied || "(nenhuma)"}, pendente(s)=${pending.length}` +
        (pending.length
          ? `: ${pending.map((m) => m.name).join(", ")}`
          : ""),
    );

    if (mode === "status") {
      for (const row of appliedRows) {
        log(
          `  aplicada ${row.name} sha256=${row.sha256.slice(0, 12)}… ` +
            `por ${row.applied_by} em ${row.applied_at.toISOString()} ` +
            `(${row.duration_ms} ms)`,
        );
      }
      return { applied: [], pending, gate: null };
    }

    if (mode === "dry-run") {
      const gate = evaluateGate(invBefore);
      log(formatGate(gate, "antes — apenas informativo no dry-run"));
      log(
        "  dry-run: nada foi criado nem aplicado; checksums e ordem " +
          "validados contra o histórico atual.",
      );
      return { applied: [], pending, gate };
    }

    if (mode === "dry-run-apply") {
      // Aplica tudo que falta numa transação e desfaz: prova do
      // zero e de cópia sem deixar rastro. Migration
      // não-transacional não pode ser provada assim.
      const nonTx = pending.filter((m) => m.nonTransactional);
      if (nonTx.length) {
        throw new Error(
          "dry-run-apply não prova migration não-transacional: " +
            nonTx.map((m) => m.name).join(", "),
        );
      }
      await client.query("begin");
      try {
        await ensureHistory(client);
        const applied = [];
        for (const m of pending) {
          // Dentro da transação externa, applyOne abriria outra;
          // aqui executamos direto com a mesma classificação.
          const start = notices.length;
          await client.query(
            `select set_config('search_path', 'public, pg_temp', true),
                    set_config('timezone', 'UTC', true),
                    set_config('app.storage_bucket_prefix', $1, true)`,
            [storageBucketPrefix],
          );
          await client.query(m.sql);
          const fatal = await unverifiedFatalNotices(
            client,
            notices
              .slice(start)
              .filter(
                (n) => classifyNotice(n.severity, n.message) === "fatal",
              ),
          );
          if (fatal.length) {
            throw new Error(
              `${m.name}: aviso(s) fatal(is) no dry-run-apply: ` +
                fatal
                  .map((n) => `${n.severity}: ${n.message}`)
                  .join(" | "),
            );
          }
          applied.push(m.name);
          log(`  [dry-run-apply] aplicaria ${m.name}`);
        }
        const invAfter = await collectInventory(client);
        log(formatInventory(invAfter, "depois (dry-run-apply)"));
        const gate = evaluateGate(invAfter);
        log(formatGate(gate, "depois (dry-run-apply)"));
        await client.query("rollback");
        log("  dry-run-apply: rollback feito, nada persistiu.");
        if (gate.failures.length) {
          throw new Error(
            "trava de inventário reprovada no dry-run-apply " +
              "(nada persistiu)",
          );
        }
        return { applied, pending: [], gate };
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      }
    }

    // mode === "apply"
    await ensureHistory(client);
    const applied = [];
    for (const m of pending) {
      const { durationMs, benignNotices } = await applyOne(
        client,
        m,
        notices,
        { lockTimeoutMs, statementTimeoutMs, idleTimeoutMs,
          storageBucketPrefix },
      );
      applied.push(m.name);
      log(
        `  aplicada ${m.name} (${durationMs} ms` +
          (benignNotices ? `, ${benignNotices} NOTICE(s) benigno(s)` : "") +
          ")",
      );
    }
    if (!pending.length) {
      log("  nada pendente: reaplicação sem efeito (idempotente).");
    }

    const invAfter = await collectInventory(client);
    log(formatInventory(invAfter, "depois"));
    const gate = evaluateGate(invAfter);
    log(formatGate(gate, "depois"));
    if (gate.failures.length) {
      throw new Error(
        "migrations aplicadas e registradas, mas a trava de " +
          "inventário reprovou o estado final — deploy abortado. " +
          "Correção é migration nova para frente (nunca editar as " +
          "aplicadas) ou poder de admin sobre os defaults, conforme " +
          "as falhas acima.",
      );
    }
    log(
      `== migrador concluído: ${applied.length} aplicada(s) nesta ` +
        `rodada, head=${migrations[migrations.length - 1].version}.`,
    );
    return { applied, pending: [], gate };
  } finally {
    if (locked) await releaseLock(client);
    await client.end().catch(() => {});
  }
}

// ----------------------------------------------------------------
// CLI
// ----------------------------------------------------------------

function parseArgs(argv) {
  const opts = { mode: "apply" };
  for (const arg of argv) {
    if (arg === "--dry-run") opts.mode = "dry-run";
    else if (arg === "--dry-run-apply") opts.mode = "dry-run-apply";
    else if (arg === "--status") opts.mode = "status";
    else if (arg.startsWith("--migrations-dir=")) {
      opts.migrationsDir = arg.slice("--migrations-dir=".length);
    } else if (arg.startsWith("--lock-wait-ms=")) {
      opts.lockWaitMs = Number(arg.slice("--lock-wait-ms=".length));
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Uso: MIGRATION_DATABASE_URL=postgres://... node scripts/migrate.mjs\n" +
          "     [--dry-run | --dry-run-apply | --status]\n" +
          "     [--migrations-dir=DIR] [--lock-wait-ms=N]\n" +
          "Conexão direta/session do migrador (nunca pooler transação).\n" +
          "A URL nunca é impressa.",
      );
      process.exit(0);
    } else {
      console.error(`RECUSADO: argumento desconhecido: ${arg} (--help)`);
      process.exit(2);
    }
  }
  return opts;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runMigrator(parseArgs(process.argv.slice(2))).catch((err) => {
    console.error(`FALHA do migrador: ${err.message}`);
    process.exit(1);
  });
}
