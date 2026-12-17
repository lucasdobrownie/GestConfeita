import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";

let POSTrecipes: any, GETrecipes: any, POSTpreview: any;
let GETrecipe: any, POSTpublish: any, GETsnapshots: any, POSTsnapshot: any;
let POSTimage: any, GETimage: any, POSTlink: any, DELETElink: any;
let chocolateId: string, leiteId: string, recipeId: string;

const req = (url: string, body?: unknown) => new Request(url, {
  method: body === undefined ? "GET" : "POST",
  headers: { "content-type": "application/json", origin: new URL(url).origin },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const payload = (o: Record<string, unknown> = {}) => ({
  name: "Brownie API recheado", purpose: "final", yieldQty: 15, yieldUnitCode: "un",
  prepMinutes: 30, ovenMinutes: 25, restMinutes: 0,
  packagingCost: 0, gasCost: 0, energyCost: 0, laborMinutes: 30, laborRate: 20,
  markupPct: 99,
  sections: [
    { kind: "massa", items: [{ type: "ingrediente", ingredientId: chocolateId, qty: 350, unitCode: "g" }] },
    { kind: "recheio", items: [{ type: "ingrediente", ingredientId: leiteId, qty: 200, unitCode: "g" }] },
  ],
  ...o,
});

before(async () => {
  const recipes = await import("../app/api/recipes/route");
  POSTrecipes = recipes.POST; GETrecipes = recipes.GET;
  POSTpreview = (await import("../app/api/recipes/cost-preview/route")).POST;
  GETrecipe = (await import("../app/api/recipes/[id]/route")).GET;
  POSTpublish = (await import("../app/api/recipes/[id]/publish/route")).POST;
  const snapshots = await import("../app/api/recipes/[id]/snapshots/route");
  GETsnapshots = snapshots.GET; POSTsnapshot = snapshots.POST;
  POSTimage = (await import("../app/api/recipes/[id]/images/route")).POST;
  GETimage = (await import("../app/api/images/[id]/route")).GET;
  POSTlink = (await import("../app/api/recipes/[id]/variant-links/route")).POST;
  DELETElink = (await import("../app/api/recipes/[id]/variant-links/[linkId]/route")).DELETE;

  const { getDb } = await import("../lib/db/client");
  const { devContext } = await import("../lib/context/dev-context");
  const { saveIngredient } = await import("../lib/repositories");
  const ctx = devContext();
  chocolateId = (await saveIngredient(getDb(), ctx, {
    name: "Chocolate API", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 1000, purchaseUnitCode: "g", purchasePrice: 45, isActive: true,
  })).id;
  leiteId = (await saveIngredient(getDb(), ctx, {
    name: "Leite condensado API", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 7.9, isActive: true,
  })).id;
});
after(async () => {
  const { __resetDbForTests } = await import("../lib/db/client");
  await __resetDbForTests();
});

test("API cria ficha massa+recheio com subtotais e custo recalculados no servidor", async () => {
  // total inventado pelo navegador é ignorado
  const res = await POSTrecipes(req("http://local/api/recipes", { ...payload(), totalCost: 0.01 }));
  assert.equal(res.status, 201);
  const recipe = await res.json();
  recipeId = recipe.id;
  assert.equal(recipe.version.status, "rascunho");
  assert.equal(recipe.cost.sectionSubtotals[0].kind, "massa");
  assert.equal(recipe.cost.sectionSubtotals[0].subtotal, 15.75); // 350g × 0,045
  assert.equal(recipe.cost.sectionSubtotals[1].kind, "recheio");
  assert.equal(recipe.cost.sectionSubtotals[1].subtotal, 4); // 200g × 0,02
  assert.equal(recipe.cost.directCost, 10); // 30min × R$20/h
  assert.equal(recipe.cost.totalCost, 29.75);
  assert.equal(recipe.cost.totalCostFormatted, "29.75");
  assert.ok(Math.abs(recipe.cost.unitCost - 29.75 / 15) < 1e-9);

  const list = await (await GETrecipes(req("http://local/api/recipes?q=Brownie%20API&purpose=final"))).json();
  assert.equal(list.total, 1);
  assert.equal(list.items[0].sections.length, 2);
  const detail = await (await GETrecipe(req("http://local/api"), { params: Promise.resolve({ id: recipeId }) })).json();
  assert.equal(detail.version.sections[0].items[0].lineCost, 15.75);
  assert.equal(detail.version.sections[0].items[0].normalizedQty, 350);
});

test("cost-preview confere subtotais sem salvar", async () => {
  const res = await POSTpreview(req("http://local/api/recipes/cost-preview", payload({ name: "" })));
  assert.equal(res.status, 200);
  const cost = await res.json();
  assert.equal(cost.sectionSubtotals[0].subtotal, 15.75);
  assert.equal(cost.sectionSubtotals[1].subtotal, 4);
  assert.equal(cost.totalCost, 29.75);
  assert.equal(cost.isComplete, true);
  const list = await (await GETrecipes(req("http://local/api/recipes?q=Brownie%20API"))).json();
  assert.equal(list.total, 1); // prévia não criou outra ficha
});

test("validações 400: markup>500, qty negativa, XOR ingrediente+componente, rendimento zero", async () => {
  assert.equal((await POSTrecipes(req("http://local/api/recipes", payload({ markupPct: 501 })))).status, 400);
  assert.equal((await POSTrecipes(req("http://local/api/recipes", payload({
    sections: [{ kind: "massa", items: [{ type: "ingrediente", ingredientId: chocolateId, qty: -5, unitCode: "g" }] }],
  })))).status, 400);
  assert.equal((await POSTrecipes(req("http://local/api/recipes", payload({
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: chocolateId, qty: 10, unitCode: "g",
      componentRecipeId: recipeId, componentVersionId: recipeId,
    }] }],
  })))).status, 400);
  assert.equal((await POSTrecipes(req("http://local/api/recipes", payload({ yieldQty: 0 })))).status, 400);
});

test("publicar via rota gera snapshot; snapshot manual e vínculo com variação", async () => {
  const res = await POSTpublish(new Request("http://local/api", { method: "POST", headers: { origin: "http://local" } }),
    { params: Promise.resolve({ id: recipeId }) });
  assert.equal(res.status, 200);
  const published = await res.json();
  assert.equal(published.status, "ativa");
  assert.equal(published.publishedVersionNumber, 1);

  const snapshots = await (await GETsnapshots(req("http://local/api"),
    { params: Promise.resolve({ id: recipeId }) })).json();
  assert.equal(snapshots.items[0].reason, "publicacao");
  assert.equal(snapshots.items[0].totalCost, 29.75);

  const manual = await POSTsnapshot(new Request("http://local/api", { method: "POST", headers: { origin: "http://local" } }),
    { params: Promise.resolve({ id: recipeId }) });
  assert.equal(manual.status, 201);
  assert.equal((await manual.json()).reason, "manual");

  const { getDb } = await import("../lib/db/client");
  const { devContext } = await import("../lib/context/dev-context");
  const { saveProduct } = await import("../lib/repositories");
  const product = await saveProduct(getDb(), devContext(), {
    name: "Brownie API", status: "ativo", productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", priceOverride: 82.96, isActive: true }],
  });
  const linkRes = await POSTlink(
    req("http://local/api", { productVariantId: product.variants[0].id, scaleFactor: 1, isPrimary: true }),
    { params: Promise.resolve({ id: recipeId }) });
  assert.equal(linkRes.status, 201);
  const link = await linkRes.json();
  assert.equal(link.productName, "Brownie API");
  const del = await DELETElink(new Request("http://local/api", { method: "DELETE", headers: { origin: "http://local" } }),
    { params: Promise.resolve({ id: recipeId, linkId: link.id }) });
  assert.equal(del.status, 200);
});

test("foto da ficha: inválida recusada, PNG válido aceito e servido", async () => {
  const badForm = new FormData();
  badForm.append("file", new File([new Uint8Array([1, 2, 3])], "x.png", { type: "image/png" }));
  const bad = await POSTimage(new Request("http://local/api", { method: "POST", headers: { origin: "http://local" }, body: badForm }),
    { params: Promise.resolve({ id: recipeId }) });
  assert.equal(bad.status, 400);

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const okForm = new FormData();
  okForm.append("file", new File([png], "ficha.png", { type: "image/png" }));
  const ok = await POSTimage(new Request("http://local/api", { method: "POST", headers: { origin: "http://local" }, body: okForm }),
    { params: Promise.resolve({ id: recipeId }) });
  assert.equal(ok.status, 201);
  const img = await ok.json();
  assert.equal(img.storage_path, undefined); // 2.7: caminho interno não sai no shape
  assert.ok(img.id);

  const served = await GETimage(req("http://local/api"), { params: Promise.resolve({ id: img.id }) });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
});

test("migração staging: massa+recheio vira ficha vinculada com snapshot; idempotente; pendências", async () => {
  process.env.GESTCONFEITA_SEED_DEV = "0";
  const { Database } = await import("../lib/db/client");
  const { migrateStagingRecipes } = await import("../lib/migration/staging-recipes");
  const { getRecipe } = await import("../lib/repositories/recipes");
  const db = new Database();
  await db.waitReady();
  const companyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const userId = "c1111111-1111-4111-8111-111111111111";
  const ctx = { userId, companyId };
  await db.adminExec(`
    insert into public.companies(id,name,slug) values ('${companyId}','Empresa migração','empresa-migracao');
    insert into public.profiles(id,display_name) values ('${userId}','Dona migração');
    insert into public.company_members(company_id,user_id,role) values ('${companyId}','${userId}','owner');
  `);
  const productId = (await db.adminQuery(
    `insert into public.products(company_id,name,slug,status) values ($1,'Brownie da casa','brownie-da-casa','rascunho') returning id`,
    [companyId])).rows[0].id as string;
  const variantId = (await db.adminQuery(
    `insert into public.product_variants(company_id,product_id,name,yield_qty,price_override)
     values ($1,$2,'Padrão',15,82.96) returning id`, [companyId, productId])).rows[0].id as string;
  const mkIngredient = async (name: string, price: number, qty: number) => {
    const id = (await db.adminQuery(
      `insert into public.ingredients(company_id,name,kind,base_unit_code) values ($1,$2,'ingrediente','g') returning id`,
      [companyId, name])).rows[0].id as string;
    await db.adminQuery(
      `insert into public.ingredient_price_history(company_id,ingredient_id,purchase_qty,purchase_unit_code,purchase_price,unit_cost_base,source)
       values ($1,$2,$3,'g',$4,$5,'migracao')`, [companyId, id, qty, price, price / qty]);
    return id;
  };
  const choc = await mkIngredient("Chocolate meio amargo", 45, 1000);
  const leite = await mkIngredient("Leite condensado", 7.9, 395);
  await db.adminQuery(
    `insert into public.legacy_staging_ingredients(company_id,legacy_id,ingredient_id,payload)
     values ($1,'1',$2,'{}'::jsonb),($1,'2',$3,'{}'::jsonb)`, [companyId, choc, leite]);
  const staging = async (legacyId: string, payload: unknown, prodId: string | null = productId) => {
    await db.adminQuery(
      `insert into public.legacy_staging_recipes(company_id,legacy_id,product_id,payload)
       values ($1,$2,$3,$4::jsonb)`, [companyId, legacyId, prodId, JSON.stringify(payload)]);
  };
  await staging("10", {
    name: "Brownie da casa", category: "Brownies", description: "Assar 25 min",
    flavors: "Brigadeiro", yieldQty: 15, yieldUnit: "unidades", prepMinutes: 75,
    inStore: 1, salePrice: 82.96, packagingCost: 1.5, markupPct: 99,
    items: [
      { ingredientId: 1, qty: 350, section: "receita" },
      { ingredientId: 2, qty: 200, section: "recheio" },
    ],
  });
  await staging("11", {
    name: "Receita quebrada", yieldQty: 1, yieldUnit: "unidades",
    items: [{ ingredientId: 999, qty: 10, section: "receita" }],
  });
  await staging("12", {
    name: "Bolo (exemplo)", yieldQty: 1, yieldUnit: "unidades",
    items: [{ ingredientId: 1, qty: 100, section: "receita" }],
  });
  await staging("13", {
    name: "Receita parcial", yieldQty: 10, yieldUnit: "unidades", markupPct: 600,
    items: [
      { ingredientId: 1, qty: 100, section: "receita" },
      { ingredientId: 999, qty: 10, section: "recheio" },
      { ingredientId: 2, qty: 0, section: "recheio" },
      { ingredientId: 2, qty: 50, section: "desconhecida" },
    ],
  }, null);

  const report = await migrateStagingRecipes(db, ctx);
  assert.equal(report.migrated, 2);
  assert.equal(report.pending, 1);
  assert.equal(report.skippedExamples, 1);
  const brownieDetail = report.details.find((d) => d.legacyId === "10")!;
  assert.equal(brownieDetail.status, "migrada");
  const parcial = report.details.find((d) => d.legacyId === "13")!;
  assert.equal(parcial.status, "migrada");
  assert.ok(parcial.notes.some((n) => /não migrado/.test(n)));
  assert.ok(parcial.notes.some((n) => /quantidade inválida/.test(n)));
  assert.ok(parcial.notes.some((n) => /desconhecida/.test(n)));
  assert.ok(parcial.notes.some((n) => /limitado a 500/.test(n)));
  assert.equal(report.details.find((d) => d.legacyId === "11")!.status, "pendencia");

  const recipe = await getRecipe(db, ctx, brownieDetail.recipeId!);
  assert.equal(recipe.status, "rascunho");
  assert.equal((recipe.version as any).yieldQty, 15);
  assert.equal((recipe.version as any).yieldUnitCode, "un");
  assert.equal((recipe.cost as any).sectionSubtotals[0].kind, "massa");
  assert.equal((recipe.cost as any).sectionSubtotals[0].subtotal, 15.75);
  assert.equal((recipe.cost as any).sectionSubtotals[1].kind, "recheio");
  assert.equal((recipe.cost as any).sectionSubtotals[1].subtotal, 4);
  assert.equal((recipe.variantLinks as any[])[0].productVariantId, variantId);
  assert.equal((recipe.variantLinks as any[])[0].isPrimary, true);
  assert.equal((recipe.snapshots as any[])[0].reason, "migracao");

  const stagingRow = (await db.adminQuery(
    `select migration_status, migrated_recipe_id, migrated_at from public.legacy_staging_recipes
     where company_id=$1 and legacy_id='10'`, [companyId])).rows[0] as any;
  assert.equal(stagingRow.migration_status, "migrada");
  assert.equal(stagingRow.migrated_recipe_id, brownieDetail.recipeId);
  assert.ok(stagingRow.migrated_at);
  // Preço de venda nunca é alterado pela migração
  const variant = (await db.adminQuery(
    `select price_override from public.product_variants where id=$1`, [variantId])).rows[0] as any;
  assert.equal(Number(variant.price_override), 82.96);

  // Idempotente: reexecutar não duplica ficha (pendência/exemplo reprocessam)
  const again = await migrateStagingRecipes(db, ctx);
  assert.equal(again.migrated, 0);
  assert.equal(again.pending, 1);
  assert.equal(again.skippedExamples, 1);
  const count = (await db.adminQuery(
    `select count(*) total from public.recipes where company_id=$1 and deleted_at is null`,
    [companyId])).rows[0] as any;
  assert.equal(Number(count.total), 2);
  await db.close();
});
