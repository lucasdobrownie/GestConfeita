// Migração das receitas em staging (OrbeConfeitaria) para fichas técnicas.
// Uso: npm run migrate:orbe-recipes [-- --incluir-exemplos]
// Empresa/usuário: DEV_COMPANY_ID/DEV_USER_ID do ambiente ou os de desenvolvimento.
// Banco: GESTCONFEITA_DB_DIR ou data/pglite (GESTCONFEITA_DB=memory p/ memória).
// Idempotente; imprime o relatório (migradas/pendências/exemplos) em JSON.
import { join } from "node:path";
import { Database, DEV_COMPANY_ID, DEV_USER_ID } from "../lib/db/client";
import { migrateStagingRecipes } from "../lib/migration/staging-recipes";

async function main() {
  const dataDir = process.env.GESTCONFEITA_DB === "memory"
    ? undefined
    : (process.env.GESTCONFEITA_DB_DIR || join(process.cwd(), "data", "pglite"));
  const db = new Database(dataDir);
  try {
    await db.waitReady();
    const ctx = {
      userId: process.env.DEV_USER_ID || DEV_USER_ID,
      companyId: process.env.DEV_COMPANY_ID || DEV_COMPANY_ID,
    };
    const report = await migrateStagingRecipes(db, ctx, {
      includeExamples: process.argv.includes("--incluir-exemplos"),
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await db.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
