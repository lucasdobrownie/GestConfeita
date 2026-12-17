// Migração dos lançamentos financeiros antigos (transactions do
// OrbeConfeitaria) via staging conferido.
// Uso: npm run migrate:orbe-finance -- <caminho-do-sqlite>
// Empresa/usuário: DEV_COMPANY_ID/DEV_USER_ID do ambiente ou os de
// desenvolvimento. Banco: GESTCONFEITA_DB_DIR ou data/pglite
// (GESTCONFEITA_DB=memory p/ memória). Conta das baixas pagas:
// LEGACY_FINANCE_ACCOUNT_ID (opcional; sem ela, regra da conta
// padrão/de sistema das integrações). Idempotente, exemplo nunca
// migra como dado real, relatório com somas conferidas em JSON.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Database, DEV_COMPANY_ID, DEV_USER_ID }
  from "../lib/db/client";
import {
  loadLegacyFinanceStaging, migrateLegacyFinance,
} from "../lib/migration/staging-finance";

async function main() {
  const sqlitePath = process.argv[2];
  if (!sqlitePath) {
    console.error(
      "Uso: npm run migrate:orbe-finance -- <caminho-do-sqlite>");
    process.exit(1);
  }
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const tables = src.prepare(
    `select name from sqlite_master where type='table'`,
  ).all().map((r: any) => r.name);
  const table = ["transactions", "financial_transactions",
    "finance_transactions", "lancamentos"]
    .find((t) => tables.includes(t));
  if (!table) {
    src.close();
    console.error("Tabela transactions não encontrada no SQLite "
      + `antigo (tabelas: ${tables.join(", ")}).`);
    process.exit(1);
  }
  const transactions = src.prepare(
    `select * from ${table}`).all() as any[];
  src.close();

  const dataDir = process.env.GESTCONFEITA_DB === "memory"
    ? undefined
    : (process.env.GESTCONFEITA_DB_DIR
      || join(process.cwd(), "data", "pglite"));
  const db = new Database(dataDir);
  try {
    await db.waitReady();
    const ctx = {
      userId: process.env.DEV_USER_ID || DEV_USER_ID,
      companyId: process.env.DEV_COMPANY_ID || DEV_COMPANY_ID,
    };
    const staging = await loadLegacyFinanceStaging(db, ctx, {
      transactions, batchKey: `sqlite:${table}`,
    });
    const report = await migrateLegacyFinance(db, ctx, {
      accountId: process.env.LEGACY_FINANCE_ACCOUNT_ID || null,
      batchKey: `sqlite:${table}`,
    });
    console.log(JSON.stringify({ staging, report }, null, 2));
  } finally {
    await db.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
