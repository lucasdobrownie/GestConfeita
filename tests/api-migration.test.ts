import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";

let POSTcat: any, POSTprod: any, GETprod: any, POSTimg: any;
before(async () => {
  POSTcat = (await import("../app/api/categories/route")).POST;
  const prod = await import("../app/api/products/route");
  POSTprod = prod.POST; GETprod = prod.GET;
  POSTimg = (await import("../app/api/products/[id]/images/route")).POST;
});
after(async () => { const { __resetDbForTests } = await import("../lib/db/client"); await __resetDbForTests(); });

const req = (url: string, body?: unknown) => new Request(url, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: new URL(url).origin }, body: body ? JSON.stringify(body) : undefined });

test("API valida entrada e cria categoria/produto com busca e paginação", async () => {
  const bad = await POSTcat(req("http://local/api/categories", { scope: "errado", name: "" }));
  assert.equal(bad.status, 400);
  const catRes = await POSTcat(req("http://local/api/categories", { scope: "produto", name: "Bolos de festa" }));
  assert.equal(catRes.status, 201);
  const cat = await catRes.json();
  const badProd = await POSTprod(req("http://local/api/products", { name: "Bolo", netWeightG: -5 }));
  assert.equal(badProd.status, 400);
  const prodRes = await POSTprod(req("http://local/api/products", {
    name: "Bolo de cenoura", categoryId: cat.id, status: "ativo", productType: "produzido",
    flavors: ["Chocolate"], variants: [{ name: "20 cm", sku: "BOLO-20", priceOverride: 120 }],
  }));
  assert.equal(prodRes.status, 201);
  const prod = await prodRes.json();
  assert.equal(prod.variants[0].sku, "BOLO-20");
  const list = await (await GETprod(req("http://local/api/products?q=cenoura&page=1&pageSize=10"))).json();
  assert.equal(list.total, 1);
  const empty = await (await GETprod(req("http://local/api/products?q=inexistente"))).json();
  assert.equal(empty.total, 0);

  // Foto inválida recusada; PNG válido aceito
  const badForm = new FormData();
  badForm.append("file", new File([new Uint8Array([1, 2, 3])], "x.png", { type: "image/png" }));
  const badImg = await POSTimg(new Request("http://local/api", { method: "POST", headers: { origin: "http://local" }, body: badForm }), { params: Promise.resolve({ id: prod.id }) });
  assert.equal(badImg.status, 400);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const okForm = new FormData();
  okForm.append("file", new File([png], "bolo.png", { type: "image/png" }));
  const okImg = await POSTimg(new Request("http://local/api", { method: "POST", headers: { origin: "http://local" }, body: okForm }), { params: Promise.resolve({ id: prod.id }) });
  assert.equal(okImg.status, 201);
  const img = await okImg.json();
  assert.equal(img.storage_path, undefined); // 2.7: caminho interno não sai no shape
  assert.ok(img.id);
});

test("migração assistida: contagens conferem e exemplo não vira dado real", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-migracao-"));
  const sqlitePath = join(dir, "orbe.db");
  const src = new DatabaseSync(sqlitePath);
  src.exec(`
    create table ingredients (id integer primary key, name text, kind text, unit text, stockQty real, minQty real, purchasePrice real, purchaseQty real, expiresAt text, supplier text);
    create table recipes (id integer primary key, name text, category text, description text, flavors text, yieldQty real, yieldUnit text, prepMinutes integer, inStore integer, salePrice real);
    create table recipe_items (id integer primary key, recipeId integer, ingredientId integer, qty real, section text);
    insert into ingredients values (1,'Chocolate meio amargo','ingrediente','g',1000,300,45,1000,null,'Distribuidora Central');
    insert into ingredients values (2,'Leite condensado (exemplo)','ingrediente','g',790,395,7.5,395,null,'Preço de exemplo — ajustar');
    insert into recipes values (1,'Brownie da casa','Brownies','desc','Brigadeiro',15,'unidades',75,1,82.96);
    insert into recipe_items values (1,1,1,350,'receita');
  `);
  src.close();
  const { Database } = await import("../lib/db/client");
  process.env.GESTCONFEITA_SEED_DEV = "0";
  const db = new Database();
  await db.waitReady();
  const { migrateOrbe } = await import("../scripts/migrate-orbe.mjs");
  const companyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const userId = "c1111111-1111-4111-8111-111111111111";
  const report = await migrateOrbe({ sqlitePath, pg: db.pg, companyId, userId });
  assert.equal(report.ingredients, 1);
  assert.equal(report.skippedExamples, 1);
  assert.equal(report.products, 1);
  assert.equal(report.stagingIngredients, 1);
  assert.equal(report.stagingRecipes, 1);
  const prod = await db.adminQuery(`select name, status from public.products where company_id=$1`, [companyId]);
  assert.equal(prod.rows[0].name, "Brownie da casa");
  assert.equal(prod.rows[0].status, "rascunho");
  const hist = await db.adminQuery(`select unit_cost_base, source from public.ingredient_price_history where company_id=$1`, [companyId]);
  assert.equal(Number(hist.rows[0].unit_cost_base), 0.045);
  assert.equal(hist.rows[0].source, "migracao");
  await db.close();
});
