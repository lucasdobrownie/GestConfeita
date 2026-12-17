import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import { saveIngredient, saveProduct } from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink, deleteVariantLink,
} from "../lib/repositories/recipes";
import {
  activatePricingSetting, applyVariantPrice, clonePricingSetting,
  listPricingReviews, pricingReport, resolvePricingReview,
  simulateVariantPricing, updatePricingSetting, createPricingSetting,
} from "../lib/repositories/pricing";

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ctx = { userId: ownerA, companyId: A };
const memberCtx = { userId: memberA, companyId: A };
const viewerCtx = { userId: viewerA, companyId: A };

let db: Database;
let chocolateId: string;
let leiteId: string;
let componentId: string;
let componentVersionId: string;
let mainRecipeId: string;
let variantId: string;
let settingV1: string;

const recipePayload = (o: Record<string, unknown> = {}) => ({
  name: "Brownie impacto", purpose: "final" as const, yieldQty: 15,
  yieldUnitCode: "un" as const, prepMinutes: 30, ovenMinutes: 25,
  restMinutes: 0, packagingCost: 0, gasCost: 0, energyCost: 0, waterCost: 0,
  laborMinutes: 60, laborRate: 10, markupPct: 100,
  confirmPackagingDuplicate: false,
  sections: [
    { kind: "massa" as const, items: [{
      type: "ingrediente" as const, ingredientId: chocolateId, qty: 350, unitCode: "g" as const,
    }] },
    { kind: "recheio" as const, items: [{
      type: "receita" as const, componentRecipeId: componentId,
      componentVersionId, qty: 200, unitCode: "g" as const,
    }] },
  ],
  ...o,
});

async function variantPrice(): Promise<number | null> {
  const r = await db.adminQuery(
    `select price_override from public.product_variants where id=$1`, [variantId]);
  const v = (r.rows[0] as any).price_override;
  return v === null ? null : Number(v);
}
async function pendingReviews() {
  return listPricingReviews(db, ctx, {
    page: 1, pageSize: 50, status: "pendente", variantId,
  });
}
async function resolveAllPending() {
  const pending = await pendingReviews();
  for (const review of pending.items) {
    await resolvePricingReview(db, memberCtx, review.id as string);
  }
  return pending.total;
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values ('${A}','Empresa A','empresa-a-impacto');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona'),('${memberA}','Equipe'),('${viewerA}','Leitora');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${memberA}','member'),
      ('${A}','${viewerA}','viewer');
    -- Member resolve revisão com liberação financeira (038);
    -- sem liberação a negação é coberta na matriz.
    insert into public.analytics_settings(company_id,
      member_commercial, member_financial)
      values ('${A}', true, true);
  `);
  // Chocolate 350g × 0,02 = 7,00; leite condensado no componente.
  chocolateId = (await saveIngredient(db, ctx, {
    name: "Chocolate impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 20, isActive: true,
  })).id;
  leiteId = (await saveIngredient(db, ctx, {
    name: "Leite impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 7.9, isActive: true,
  })).id;
  // Componente: 200g de leite × 0,02 = 4,00 por lote de 200g.
  const component = await saveRecipe(db, ctx, {
    name: "Brigadeiro impacto", purpose: "componente", yieldQty: 200,
    yieldUnitCode: "g", prepMinutes: 10, ovenMinutes: 0, restMinutes: 0,
    packagingCost: 0, gasCost: 0, energyCost: 0, waterCost: 0,
    laborMinutes: 0, laborRate: 0, markupPct: 0,
    confirmPackagingDuplicate: false,
    sections: [{ kind: "recheio", items: [{
      type: "ingrediente", ingredientId: leiteId, qty: 200, unitCode: "g",
    }] }],
  });
  componentId = component.id as string;
  const publishedComponent = await publishRecipe(db, ctx, componentId);
  componentVersionId = publishedComponent.publishedVersionId as string;

  const product = await saveProduct(db, ctx, {
    name: "Brownie impacto", status: "ativo", productType: "produzido",
    flavors: [], variants: [{ name: "Lote 15", yieldQty: 15, priceOverride: 50, isActive: true }],
  });
  variantId = product.variants[0].id;
  // Mãe: 7,00 + componente 4,00 + mão de obra 10,00 = 21,00; markup 100%.
  const main = await saveRecipe(db, ctx, recipePayload({
    variantLink: {
      productVariantId: variantId, recipeVersionId: null, scaleFactor: 1, isPrimary: true,
    },
  }));
  mainRecipeId = main.id as string;
  await publishRecipe(db, ctx, mainRecipeId);
  // Publicar a primeira versão gera revisão (sem ficha -> precificável);
  // resolve para os testes partirem de fila vazia.
  await resolveAllPending();
});
after(async () => { await db.close(); });

test("ativação de configuração gera revisão única antes/depois sem mudar preço", async () => {
  const created = await createPricingSetting(db, ctx, {
    defaultMarkupPct: 100, defaultLossPct: 0, laborChargesPct: 0,
    indirectMethod: "percentual_producao", indirectPct: 0,
    defaultPaymentMethodName: "Pix",
    items: [{ kind: "taxa_pagamento", name: "Pix", ratePct: 0, fixedFee: 0 }],
  });
  settingV1 = created.id as string;
  const activated = await activatePricingSetting(db, ctx, settingV1);
  // Premissas zeradas: sugerido não muda (42,00), nenhuma revisão de ruído.
  assert.equal(activated.pricingReviewsCreated, 0);

  const clone = await clonePricingSetting(db, ctx, settingV1);
  await updatePricingSetting(db, ctx, clone.id as string, {
    items: [
      { kind: "imposto", name: "Imposto", ratePct: 10 },
      { kind: "taxa_pagamento", name: "Pix", ratePct: 0, fixedFee: 0 },
    ],
    defaultPaymentMethodName: "Pix",
  });
  const activatedV2 = await activatePricingSetting(db, ctx, clone.id as string);
  assert.equal(activatedV2.pricingReviewsCreated, 1);
  assert.equal(await variantPrice(), 50);
  const pending = await pendingReviews();
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].triggerKind, "configuracao");
  assert.equal(pending.items[0].suggestedBeforeFormatted, "42.00");
  assert.equal(pending.items[0].suggestedAfterFormatted, "46.67");
  assert.equal(pending.items[0].currentPrice, 50);
  await resolveAllPending();
});

test("aplicar e snapshot antigo imutável/reconstruível após mudança de ingrediente", async () => {
  const sim = await simulateVariantPricing(db, ctx, variantId, {});
  assert.equal(sim.suggestedRoundedPriceFormatted, "46.67");
  const applied = await applyVariantPrice(db, ctx, variantId, {
    expectedCurrentPrice: 50, confirmedPrice: sim.suggestedRoundedPrice as number, confirm: true,
  });
  assert.equal(await variantPrice(), 46.67);
  const snapshotBefore = await db.adminQuery(
    `select full_cost, suggested_price, detail from public.pricing_snapshots where id=$1`,
    [applied.snapshot.id]);
  assert.equal(Number((snapshotBefore.rows[0] as any).full_cost), 21);
  assert.ok((snapshotBefore.rows[0] as any).detail.priceSources
    .some((s: any) => s.ingredientId === leiteId));

  // Leite dobra de preço (via componente): revisão única, preço intacto.
  const saved = await saveIngredient(db, memberCtx, {
    name: "Leite impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 15.8, isActive: true,
  }, leiteId);
  assert.equal(saved.priceHistoryInserted, true);
  assert.equal(saved.pricingReviewsCreated, 1);
  assert.equal(await variantPrice(), 46.67);
  const pending = await pendingReviews();
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].triggerKind, "preco_ingrediente");
  assert.equal(pending.items[0].fullCostBeforeFormatted, "21.00");
  assert.equal(pending.items[0].fullCostAfterFormatted, "25.00");
  assert.equal(pending.items[0].suggestedAfterFormatted, "55.56");

  // Snapshot antigo não muda; simulação nova já reflete o custo novo.
  const snapshotAfter = await db.adminQuery(
    `select full_cost, suggested_price from public.pricing_snapshots where id=$1`,
    [applied.snapshot.id]);
  assert.deepEqual(snapshotAfter.rows[0], {
    full_cost: (snapshotBefore.rows[0] as any).full_cost,
    suggested_price: (snapshotBefore.rows[0] as any).suggested_price,
  });
  const simAfter = await simulateVariantPricing(db, ctx, variantId, {});
  assert.equal(simAfter.fullCostFormatted, "25.00");

  // Relatório marca desatualizado enquanto a revisão está pendente.
  const report = await pricingReport(db, ctx, {
    q: "Brownie impacto", page: 1, pageSize: 10, sort: "nome",
    order: "asc", includeInactive: "false", format: "json",
  });
  assert.ok(report.items[0].states.includes("desatualizado"));
  // Matriz: estado derivado de custo não vaza para viewer.
  const viewerReport = await pricingReport(db, viewerCtx, {
    q: "Brownie impacto", page: 1, pageSize: 10, sort: "nome",
    order: "asc", includeInactive: "false", format: "json",
  });
  assert.equal(viewerReport.items[0].states, undefined);
  await resolveAllPending();
});

test("compra sem mudança não grava histórico nem revisão; viewer não registra preço", async () => {
  const countBefore = Number((await db.adminQuery(
    `select count(*) total from public.ingredient_price_history
     where company_id=$1 and ingredient_id=$2`, [A, leiteId])).rows[0].total);
  const saved = await saveIngredient(db, memberCtx, {
    name: "Leite impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 15.8, isActive: true,
  }, leiteId);
  assert.equal(saved.priceHistoryInserted, false);
  assert.equal(saved.pricingReviewsCreated, 0);
  const countAfter = Number((await db.adminQuery(
    `select count(*) total from public.ingredient_price_history
     where company_id=$1 and ingredient_id=$2`, [A, leiteId])).rows[0].total);
  assert.equal(countAfter, countBefore);
  assert.equal((await pendingReviews()).total, 0);

  await assert.rejects(saveIngredient(db, viewerCtx, {
    name: "Leite impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 20, isActive: true,
  }, leiteId), (e: any) => e.status === 403);
});

test("correção auditável encerra vigência anterior e gera revisão", async () => {
  const current = (await db.adminQuery(
    `select id from public.ingredient_price_history
     where company_id=$1 and ingredient_id=$2 and deleted_at is null
       and valid_from <= now() and (valid_to is null or valid_to > now())
     order by valid_from desc, created_at desc limit 1`,
    [A, chocolateId])).rows[0] as any;
  const saved = await saveIngredient(db, ctx, {
    name: "Chocolate impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 30, isActive: true,
    priceCorrection: { supersedesId: current.id, reason: "Preço digitado errado" },
  }, chocolateId);
  assert.equal(saved.priceHistoryInserted, true);
  assert.equal(saved.pricingReviewsCreated, 1);
  const rows = (await db.adminQuery(
    `select source, valid_to, supersedes_id, notes, created_by
     from public.ingredient_price_history
     where company_id=$1 and ingredient_id=$2 order by created_at`,
    [A, chocolateId])).rows as any[];
  const correction = rows[rows.length - 1];
  assert.equal(correction.source, "correcao");
  assert.equal(correction.supersedes_id, current.id);
  assert.equal(correction.notes, "Preço digitado errado");
  assert.equal(correction.created_by, ownerA);
  assert.ok(rows[0].valid_to !== null);
  // Chocolate 350g × 0,03 = 10,50 (antes 7,00): custo completo 25 -> 28,50.
  const pending = await pendingReviews();
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].fullCostAfterFormatted, "28.50");
  await resolveAllPending();
});

test("preço futuro agendado não entra no custo vigente nem gera revisão", async () => {
  const future = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const saved = await saveIngredient(db, ctx, {
    name: "Leite impacto", kind: "ingrediente", baseUnitCode: "g",
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 31.6, isActive: true,
    priceValidFrom: future, priceNotes: "Reajuste agendado",
  }, leiteId);
  assert.equal(saved.priceHistoryInserted, true);
  assert.equal(saved.pricingReviewsCreated, 0);
  const sim = await simulateVariantPricing(db, ctx, variantId, {});
  assert.equal(sim.fullCostFormatted, "28.50"); // vigente continua o atual
});

test("nova versão publicada e troca de escala geram revisões sem mudar preço", async () => {
  const priceBefore = await variantPrice();
  // Editar publicada clona rascunho; publicar muda a resolução do vínculo.
  await saveRecipe(db, ctx, recipePayload({ laborMinutes: 120 }), mainRecipeId);
  const published = await publishRecipe(db, ctx, mainRecipeId);
  assert.equal(published.pricingReviewsCreated, 1);
  assert.equal(await variantPrice(), priceBefore);
  let pending = await pendingReviews();
  assert.equal(pending.items[0].triggerKind, "nova_versao_receita");
  await resolveAllPending();

  const link = await saveVariantLink(db, ctx, mainRecipeId, {
    productVariantId: variantId, recipeVersionId: null, scaleFactor: 2, isPrimary: true,
  });
  assert.equal(link.pricingReviewsCreated, 1);
  assert.equal(await variantPrice(), priceBefore);
  pending = await pendingReviews();
  assert.equal(pending.items[0].triggerKind, "vinculo_escala");
  await resolveAllPending();

  // Salvar o mesmo vínculo de novo não gera revisão de ruído.
  const same = await saveVariantLink(db, ctx, mainRecipeId, {
    productVariantId: variantId, recipeVersionId: null, scaleFactor: 2, isPrimary: true,
  });
  assert.equal(same.pricingReviewsCreated, 0);
  assert.equal((await pendingReviews()).total, 0);

  const removed = await deleteVariantLink(db, ctx, mainRecipeId, link.id as string);
  assert.equal(removed.pricingReviewsCreated, 1);
  const report = await pricingReport(db, ctx, {
    q: "Brownie impacto", page: 1, pageSize: 10, sort: "nome",
    order: "asc", includeInactive: "false", format: "json",
  });
  assert.ok(report.items[0].states.includes("sem_ficha"));
  assert.ok(report.items[0].states.includes("desatualizado"));
});
