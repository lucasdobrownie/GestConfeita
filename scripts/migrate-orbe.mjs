// Migração assistida OrbeConfeitaria (SQLite) → GestConfeita (PostgreSQL/PGlite), Fase 1.
// Uso: node scripts/migrate-orbe.mjs <caminho-do-sqlite> [companyId] [userId]
// Ingredientes viram cadastro + histórico de preço (fonte 'migracao'); estoque/validade e
// receitas originais ficam em staging para as Fases 4 e 2. Receitas viram produtos em rascunho.
// Seed de exemplo NÃO é migrado como dado real: itens com "(exemplo)" são ignorados por padrão
// (use --incluir-exemplos para forçar, apenas em teste).
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const FACTOR = { g: ["massa", 1], kg: ["massa", 1000], ml: ["volume", 1], l: ["volume", 1000], un: ["contagem", 1] };
const slugify = (n) => n.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "item";
function unitCost(price, qty, unit) { const f = FACTOR[unit]; if (!f || qty <= 0) return 0; return price / (qty * f[1]); }

export async function migrateOrbe({ sqlitePath, pg, companyId, userId, includeExamples = false }) {
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const tables = src.prepare(`select name from sqlite_master where type='table'`).all().map((r) => r.name);
  const get = (t) => (tables.includes(t) ? src.prepare(`select * from ${t}`).all() : []);
  const isExample = (name) => /\(exemplo\)/i.test(String(name ?? ""));
  const report = { ingredients: 0, suppliers: 0, categories: 0, products: 0, flavors: 0, skippedExamples: 0, stagingIngredients: 0, stagingRecipes: 0 };

  // Garante empresa/usuário de destino (dev privado)
  await pg.query(`insert into public.companies(id,name,slug) values ($1,'Empresa migrada (desenvolvimento)','empresa-migrada-dev') on conflict (id) do nothing`, [companyId]);
  await pg.query(`insert into public.profiles(id,display_name) values ($1,'Usuário de desenvolvimento') on conflict (id) do nothing`, [userId]);
  await pg.query(`insert into public.company_members(company_id,user_id,role) values ($1,$2,'owner') on conflict do nothing`, [companyId, userId]);

  const supplierByName = new Map();
  for (const ing of get("ingredients")) {
    if (!includeExamples && isExample(ing.name)) { report.skippedExamples++; continue; }
    let supplierId = null;
    const supplierName = String(ing.supplier ?? "").trim();
    if (supplierName && !/exemplo/i.test(supplierName)) {
      if (!supplierByName.has(supplierName.toLowerCase())) {
        const r = await pg.query(`insert into public.suppliers(company_id,name) values ($1,$2)
          on conflict (company_id, lower(name)) where deleted_at is null do update set name=excluded.name returning id`, [companyId, supplierName]);
        supplierByName.set(supplierName.toLowerCase(), r.rows[0].id); report.suppliers++;
      }
      supplierId = supplierByName.get(supplierName.toLowerCase());
    }
    const baseUnit = FACTOR[ing.unit] ? ing.unit : "un";
    const kind = ing.kind === "embalagem" ? "embalagem" : "ingrediente";
    const cleanName = String(ing.name).replace(/\s*\(exemplo\)\s*/i, "").trim();
    const r = await pg.query(`insert into public.ingredients(company_id,name,kind,base_unit_code) values ($1,$2,$3,$4)
      on conflict (company_id, lower(name), kind) where deleted_at is null do update set base_unit_code=excluded.base_unit_code returning id`,
      [companyId, cleanName, kind, baseUnit]);
    const ingredientId = r.rows[0].id; report.ingredients++;
    if (Number(ing.purchaseQty) > 0 && Number(ing.purchasePrice) >= 0) {
      await pg.query(`insert into public.ingredient_price_history(company_id,ingredient_id,supplier_id,purchase_qty,purchase_unit_code,purchase_price,unit_cost_base,source)
        values ($1,$2,$3,$4,$5,$6,$7,'migracao')`,
        [companyId, ingredientId, supplierId, Number(ing.purchaseQty), baseUnit, Number(ing.purchasePrice), unitCost(Number(ing.purchasePrice), Number(ing.purchaseQty), baseUnit)]);
    }
    await pg.query(`insert into public.legacy_staging_ingredients(company_id,legacy_id,ingredient_id,stock_qty,min_qty,expires_at,payload)
      values ($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict (company_id,legacy_id) do update set ingredient_id=excluded.ingredient_id, payload=excluded.payload`,
      [companyId, String(ing.id), ingredientId, ing.stockQty ?? null, ing.minQty ?? null, ing.expiresAt ?? null, JSON.stringify(ing)]);
    report.stagingIngredients++;
  }

  const categoryByName = new Map();
  const flavorByName = new Map();
  for (const rec of get("recipes")) {
    if (!includeExamples && isExample(rec.name)) { report.skippedExamples++; continue; }
    let categoryId = null;
    const catName = String(rec.category ?? "").trim();
    if (catName) {
      if (!categoryByName.has(catName.toLowerCase())) {
        const r = await pg.query(`insert into public.categories(company_id,scope,name,slug) values ($1,'produto',$2,$3)
          on conflict (company_id, scope, lower(name)) where deleted_at is null do update set name=excluded.name returning id`,
          [companyId, catName, slugify(catName)]);
        categoryByName.set(catName.toLowerCase(), r.rows[0].id); report.categories++;
      }
      categoryId = categoryByName.get(catName.toLowerCase());
    }
    const cleanName = String(rec.name).replace(/\s*\(exemplo\)\s*/i, "").trim();
    const r = await pg.query(`insert into public.products(company_id,category_id,name,slug,description,status,yield_qty,yield_unit,prep_minutes,is_visible_in_store)
      values ($1,$2,$3,$4,$5,'rascunho',$6,$7,$8,$9)
      on conflict (company_id, slug) where deleted_at is null do update set name=excluded.name returning id`,
      [companyId, categoryId, cleanName, slugify(cleanName), rec.description ?? null, rec.yieldQty ?? null, rec.yieldUnit ?? null, rec.prepMinutes ?? null, Boolean(rec.inStore)]);
    const productId = r.rows[0].id; report.products++;
    await pg.query(`insert into public.product_variants(company_id,product_id,name,yield_qty,price_override)
      select $1,$2,'Padrão',$3,$4 where not exists (select 1 from public.product_variants where company_id=$1 and product_id=$2 and deleted_at is null)`,
      [companyId, productId, rec.yieldQty ?? null, rec.salePrice ?? null]);
    for (const fname of String(rec.flavors ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!flavorByName.has(fname.toLowerCase())) {
        const fr = await pg.query(`insert into public.flavors(company_id,name) values ($1,$2)
          on conflict (company_id, lower(name)) where deleted_at is null do update set name=excluded.name returning id`, [companyId, fname]);
        flavorByName.set(fname.toLowerCase(), fr.rows[0].id); report.flavors++;
      }
      await pg.query(`insert into public.product_flavors(company_id,product_id,flavor_id) values ($1,$2,$3) on conflict do nothing`,
        [companyId, productId, flavorByName.get(fname.toLowerCase())]);
    }
    const items = tables.includes("recipe_items") ? src.prepare(`select * from recipe_items where recipeId=?`).all(rec.id) : [];
    await pg.query(`insert into public.legacy_staging_recipes(company_id,legacy_id,product_id,payload)
      values ($1,$2,$3,$4::jsonb) on conflict (company_id,legacy_id) do update set product_id=excluded.product_id, payload=excluded.payload`,
      [companyId, String(rec.id), productId, JSON.stringify({ ...rec, items })]);
    report.stagingRecipes++;
  }
  src.close();
  return report;
}

async function main() {
  const [sqlitePath, companyId = "11111111-1111-4111-8111-111111111111", userId = "22222222-2222-4222-8222-222222222222"] = process.argv.slice(2);
  if (!sqlitePath) { console.error("Uso: node scripts/migrate-orbe.mjs <sqlite> [companyId] [userId] [--incluir-exemplos]"); process.exit(1); }
  const dataDir = process.env.GESTCONFEITA_DB_DIR || join(process.cwd(), "data", "pglite");
  mkdirSync(dataDir, { recursive: true });
  const pg = new PGlite(dataDir);
  const dir = join(process.cwd(), "supabase", "migrations");
  await pg.exec(`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const done = await pg.query(`select 1 from public.schema_migrations where name=$1`, [file]);
    if (!done.rows.length) { await pg.exec(readFileSync(join(dir, file), "utf8")); await pg.query(`insert into public.schema_migrations(name) values ($1)`, [file]); }
  }
  const report = await migrateOrbe({ sqlitePath, pg, companyId, userId, includeExamples: process.argv.includes("--incluir-exemplos") });
  console.log(JSON.stringify(report, null, 2));
  await pg.close();
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
