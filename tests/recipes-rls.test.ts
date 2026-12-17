import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveProduct, deleteIngredient, deleteProduct,
} from "../lib/repositories";
import {
  saveRecipe, getRecipe, listRecipes, publishRecipe, deleteRecipe,
  saveVariantLink, deleteVariantLink, createSnapshot,
} from "../lib/repositories/recipes";

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const ctxA = { userId: ownerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
let db: Database;
let chocolateId: string, leiteId: string;
let componentId: string, componentPublishedVersionId: string;
let mainId: string, mainPublishedVersionId: string;
let productAId: string, variantAId: string, mainLinkId: string;

const base = (o: Record<string, unknown> = {}): any => ({
  name: "Receita", purpose: "final", yieldQty: 1, yieldUnitCode: "un",
  prepMinutes: 0, ovenMinutes: 0, restMinutes: 0,
  packagingCost: 0, gasCost: 0, energyCost: 0, laborMinutes: 0, laborRate: 0,
  markupPct: 0, sections: [], ...o,
});

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values ('${A}','Empresa A','empresa-a'),('${B}','Empresa B','empresa-b');
    insert into public.profiles(id,display_name) values ('${ownerA}','Dona A'),('${memberA}','Equipe A'),('${viewerA}','Leitora A'),('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),('${B}','${ownerB}','owner');
  `);
});
after(async () => { await db.close(); });

test("composta: componente publicado entra uma vez no custo da mãe; publicar gera snapshot", async () => {
  const chocolate = await saveIngredient(db, ctxA, {
    name: "Chocolate", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 1000, purchaseUnitCode: "g", purchasePrice: 45, isActive: true,
  });
  chocolateId = chocolate.id;
  const leite = await saveIngredient(db, ctxA, {
    name: "Leite condensado", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 7.9, isActive: true,
  });
  leiteId = leite.id;

  const component = await saveRecipe(db, ctxA, base({
    name: "Brigadeiro cremoso", purpose: "componente", yieldQty: 400, yieldUnitCode: "g",
    sections: [{ kind: "massa", items: [
      { type: "ingrediente", ingredientId: leiteId, qty: 395, unitCode: "g" },
    ] }],
  }));
  componentId = component.id as string;
  const publishedComponent = await publishRecipe(db, ctxA, componentId);
  componentPublishedVersionId = publishedComponent.publishedVersionId as string;
  assert.equal((publishedComponent.cost as any).totalCost, 7.9);

  const product = await saveProduct(db, ctxA, {
    name: "Brownie A", status: "ativo", productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", priceOverride: 15, isActive: true }],
  });
  productAId = product.id;
  variantAId = product.variants[0].id;

  const main = await saveRecipe(db, ctxA, base({
    name: "Brownie recheado", yieldQty: 15, yieldUnitCode: "un", markupPct: 99,
    sections: [
      { kind: "massa", items: [
        { type: "ingrediente", ingredientId: chocolateId, qty: 350, unitCode: "g" },
      ] },
      { kind: "recheio", items: [
        { type: "receita", componentRecipeId: componentId,
          componentVersionId: componentPublishedVersionId, qty: 200, unitCode: "g" },
      ] },
    ],
    variantLink: { productVariantId: variantAId, recipeVersionId: null, scaleFactor: 1, isPrimary: true },
  }));
  mainId = main.id as string;
  mainLinkId = (main.variantLinks as any[])[0].id;
  // massa 350g×0,045=15,75; recheio 200/400×7,90=3,95; total 19,70
  assert.equal((main.cost as any).sectionSubtotals[0].subtotal, 15.75);
  assert.equal((main.cost as any).sectionSubtotals[1].subtotal, 3.95);
  assert.equal((main.cost as any).totalCost, 19.7);

  const published = await publishRecipe(db, ctxA, mainId);
  mainPublishedVersionId = published.publishedVersionId as string;
  assert.equal(published.status, "ativa");
  assert.equal(published.currentVersionNumber, 1);
  assert.equal((published.snapshots as any[])[0].reason, "publicacao");
  assert.equal((published.snapshots as any[])[0].totalCost, 19.7);
});

test("empresa B não lê nem edita receita de A, nem por ID direto", async () => {
  const listB = await listRecipes(db, ctxB, { q: "", page: 1, pageSize: 20 });
  assert.equal(listB.total, 0);
  await assert.rejects(getRecipe(db, ctxB, mainId), (e: any) => e.code === "nao_encontrado");
  await assert.rejects(
    saveRecipe(db, ctxB, base({ name: "Invadida" }), mainId),
    (e: any) => e.code === "nao_encontrado");
  const direct = await db.queryAs(ownerB, `select * from public.recipes where id=$1`, [mainId]);
  assert.equal(direct.rows.length, 0);
  const upd = await db.queryAs(ownerB, `update public.recipes set name='invadida' where id=$1 returning id`, [mainId]);
  assert.equal(upd.rows.length, 0);
});

test("item/vínculo de outra empresa falha (ingrediente, componente, variação)", async () => {
  const ingB = await saveIngredient(db, ctxB, {
    name: "Farinha B", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 1000, purchaseUnitCode: "g", purchasePrice: 5, isActive: true,
  });
  await assert.rejects(
    saveRecipe(db, ctxA, base({
      name: "Cruzada ingrediente",
      sections: [{ kind: "massa", items: [
        { type: "ingrediente", ingredientId: ingB.id, qty: 100, unitCode: "g" },
      ] }],
    })),
    (e: any) => e.code === "ingrediente_invalido");

  const compB = await saveRecipe(db, ctxB, base({
    name: "Componente B", purpose: "componente", yieldQty: 100, yieldUnitCode: "g",
    sections: [{ kind: "massa", items: [
      { type: "ingrediente", ingredientId: ingB.id, qty: 100, unitCode: "g" },
    ] }],
  }));
  const compBPublished = await publishRecipe(db, ctxB, compB.id as string);
  await assert.rejects(
    saveRecipe(db, ctxA, base({
      name: "Cruzada componente",
      sections: [{ kind: "recheio", items: [
        { type: "receita", componentRecipeId: compB.id,
          componentVersionId: compBPublished.publishedVersionId, qty: 50, unitCode: "g" },
      ] }],
    })),
    (e: any) => e.code === "componente_invalido");

  const productB = await saveProduct(db, ctxB, {
    name: "Produto B", status: "ativo", productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", isActive: true }],
  });
  await assert.rejects(
    saveVariantLink(db, ctxA, mainId, {
      productVariantId: productB.variants[0].id, recipeVersionId: null,
      scaleFactor: 1, isPrimary: false,
    }),
    (e: any) => e.code === "variacao_invalida");
  // FK composta também barra inserção direta cruzada
  await assert.rejects(
    db.queryAs(ownerB,
      `insert into public.product_variant_recipes(company_id, product_variant_id, recipe_id)
       values ($1,$2,$3)`, [B, productB.variants[0].id, mainId]),
    /foreign key/i);
});

test("ciclo rejeitado na API (com caminho) e pelo trigger via SQL direto", async () => {
  // Editar o componente clona a publicada para rascunho v2
  const draft = await saveRecipe(db, ctxA, base({
    name: "Brigadeiro cremoso", purpose: "componente", yieldQty: 400, yieldUnitCode: "g",
    versionId: componentPublishedVersionId,
    sections: [{ kind: "massa", items: [
      { type: "ingrediente", ingredientId: leiteId, qty: 395, unitCode: "g" },
    ] }],
  }), componentId);
  assert.equal((draft.version as any).versionNumber, 2);
  assert.equal((draft.version as any).status, "rascunho");

  // API: componente usando a mãe (que já usa o componente) fecha ciclo
  await assert.rejects(
    saveRecipe(db, ctxA, base({
      name: "Brigadeiro cremoso", purpose: "componente", yieldQty: 400, yieldUnitCode: "g",
      versionId: (draft.version as any).id,
      sections: [{ kind: "massa", items: [
        { type: "receita", componentRecipeId: mainId,
          componentVersionId: mainPublishedVersionId, qty: 1, unitCode: "un" },
      ] }],
    }), componentId),
    (e: any) => e.code === "receita_ciclo" && /Brigadeiro/.test(e.message) && /Brownie/.test(e.message));

  // SQL direto no rascunho: trigger anti-ciclo barra
  const section = (await db.adminQuery(
    `select s.id from public.recipe_sections s
     join public.recipe_versions v on v.company_id=s.company_id and v.id=s.recipe_version_id
     where s.company_id=$1 and v.recipe_id=$2 and v.status='rascunho'`,
    [A, componentId])).rows[0] as any;
  await assert.rejects(
    db.queryAs(ownerA,
      `insert into public.recipe_items(company_id, section_id, item_type, component_recipe_id,
         component_version_id, qty, unit_code, normalized_qty, normalized_unit_code)
       values ($1,$2,'receita',$3,$4,1,'un',1,'un')`,
      [A, section.id, mainId, mainPublishedVersionId]),
    /receita_ciclo/);
});

test("versão publicada imutável via SQL (versão, seção e item)", async () => {
  await assert.rejects(
    db.queryAs(ownerA, `update public.recipe_versions set yield_qty=99 where id=$1`, [mainPublishedVersionId]),
    /versao_imutavel/);
  const section = (await db.adminQuery(
    `select id from public.recipe_sections where company_id=$1 and recipe_version_id=$2 limit 1`,
    [A, mainPublishedVersionId])).rows[0] as any;
  await assert.rejects(
    db.queryAs(ownerA, `update public.recipe_sections set title='mudou' where id=$1`, [section.id]),
    /versao_imutavel/);
  await assert.rejects(
    db.queryAs(ownerA,
      `insert into public.recipe_items(company_id, section_id, item_type, ingredient_id,
         qty, unit_code, normalized_qty, normalized_unit_code)
       values ($1,$2,'ingrediente',$3,10,'g',10,'g')`,
      [A, section.id, chocolateId]),
    /versao_imutavel/);
});

test("papéis: viewer não escreve; member cria/publica mas não exclui receita", async () => {
  await assert.rejects(
    saveRecipe(db, { userId: viewerA, companyId: A }, base({ name: "Da leitora" })),
    (e: any) => e.code === "somente_leitura");
  const memberRecipe = await saveRecipe(db, { userId: memberA, companyId: A }, base({
    name: "Bolo da equipe",
    sections: [{ kind: "massa", items: [
      { type: "ingrediente", ingredientId: chocolateId, qty: 100, unitCode: "g" },
    ] }],
  }));
  const published = await publishRecipe(db, { userId: memberA, companyId: A }, memberRecipe.id as string);
  assert.equal(published.status, "ativa");
  await assert.rejects(
    deleteRecipe(db, { userId: memberA, companyId: A }, memberRecipe.id as string),
    (e: any) => e.code === "requer_administrador");
});

test("snapshot imutável: update/delete via SQL falham", async () => {
  const snapshot = await createSnapshot(db, ctxA, mainId);
  assert.equal(snapshot.reason, "manual");
  await assert.rejects(
    db.queryAs(ownerA, `update public.recipe_cost_snapshots set total_cost=0 where id=$1`, [snapshot.id]));
  await assert.rejects(
    db.queryAs(ownerA, `delete from public.recipe_cost_snapshots where id=$1`, [snapshot.id]));
});

test("exclusão em uso bloqueada: ingrediente, produto e receita componente/vinculada", async () => {
  await assert.rejects(deleteIngredient(db, ctxA, chocolateId),
    (e: any) => e.status === 409 && e.code === "ingrediente_em_uso");
  await assert.rejects(deleteProduct(db, ctxA, productAId),
    (e: any) => e.status === 409 && e.code === "produto_em_uso");
  await assert.rejects(deleteRecipe(db, ctxA, componentId),
    (e: any) => e.status === 409 && e.code === "receita_em_uso");
  await assert.rejects(deleteRecipe(db, ctxA, mainId),
    (e: any) => e.status === 409 && e.code === "receita_em_uso");
  // Desvinculando a variação, a mãe exclui (soft) e some da lista
  await deleteVariantLink(db, ctxA, mainId, mainLinkId);
  const ok = await deleteRecipe(db, ctxA, mainId);
  assert.equal(ok.ok, true);
  const list = await listRecipes(db, ctxA, { q: "Brownie recheado", page: 1, pageSize: 20 });
  assert.equal(list.total, 0);
});

test("member edita rascunho removendo item/seção e desvincula variação (migração 008)", async () => {
  const ctxMember = { userId: memberA, companyId: A };
  const draft = await saveRecipe(db, ctxMember, base({
    name: "Rascunho da equipe",
    sections: [
      { kind: "massa", items: [
        { type: "ingrediente", ingredientId: chocolateId, qty: 100, unitCode: "g" },
        { type: "ingrediente", ingredientId: leiteId, qty: 50, unitCode: "g" },
      ] },
      { kind: "cobertura", items: [
        { type: "ingrediente", ingredientId: chocolateId, qty: 20, unitCode: "g" },
      ] },
    ],
    variantLink: { productVariantId: variantAId, recipeVersionId: null, scaleFactor: 1, isPrimary: false },
  }));
  const edited = await saveRecipe(db, ctxMember, base({
    name: "Rascunho da equipe",
    sections: [{ kind: "massa", items: [
      { type: "ingrediente", ingredientId: chocolateId, qty: 100, unitCode: "g" },
    ] }],
    variantLink: null,
  }), draft.id as string);
  assert.equal((edited.version as any).sections.length, 1);
  assert.equal((edited.version as any).sections[0].items.length, 1);
  assert.equal((edited.variantLinks as any[]).length, 0);
});
