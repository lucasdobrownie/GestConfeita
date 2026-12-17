// Migração de clientes/encomendas/pagamentos antigos (OrbeConfeitaria).
// Uso: npm run migrate:orbe-sales -- <caminho-do-sqlite>
// Empresa/usuário: DEV_COMPANY_ID/DEV_USER_ID do ambiente ou os de
// desenvolvimento. Banco: GESTCONFEITA_DB_DIR ou data/pglite
// (GESTCONFEITA_DB=memory p/ memória). Carrega o staging e migra com
// relatório conferido em JSON; idempotente, exemplo nunca migra.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Database, DEV_COMPANY_ID, DEV_USER_ID }
  from "../lib/db/client";
import {
  loadLegacySalesStaging, migrateStagingSales,
} from "../lib/migration/staging-sales";

async function main() {
  const sqlitePath = process.argv[2];
  if (!sqlitePath) {
    console.error(
      "Uso: npm run migrate:orbe-sales -- <caminho-do-sqlite>");
    process.exit(1);
  }
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const tables = src.prepare(
    `select name from sqlite_master where type='table'`,
  ).all().map((r: any) => r.name);
  const get = (t: string) => (tables.includes(t)
    ? src.prepare(`select * from ${t}`).all() : []);
  const data = {
    clients: get("clients") as any[],
    orders: get("orders") as any[],
    orderItems: get("order_items") as any[],
    payments: get("payments") as any[],
  };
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
    const staging = await loadLegacySalesStaging(db, ctx, data);
    const report = await migrateStagingSales(db, ctx);
    console.log(JSON.stringify({ staging, report }, null, 2));
  } finally {
    await db.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
