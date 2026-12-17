import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";

// Seed de desenvolvimento: brownie de exemplo, variação lote 15 sem preço,
// ficha publicada (custo 41,69, markup 99%) vinculada como principal.
const DEV_COMPANY = "11111111-1111-4111-8111-111111111111";
const DEV_OWNER = "22222222-2222-4222-8222-222222222222";
const SEED_VARIANT = "c0000000-0000-4000-8000-000000000002";
const SEED_RECIPE = "d0000000-0000-4000-8000-000000000001";
const memberId = "a2222222-2222-4222-8222-222222222222";
const viewerId = "a3333333-3333-4333-8333-333333333333";
const companyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerB = "b1111111-1111-4111-8111-111111111111";

let db: any;
let pricing: any;
let repos: any;
let recipesRepo: any;
let routes: Record<string, any> = {};
let settingV1: string;
let paymentItemV1: string;
let appliedPrice: number;

const ownerCtx = { userId: DEV_OWNER, companyId: DEV_COMPANY };
const memberCtx = { userId: memberId, companyId: DEV_COMPANY };
const viewerCtx = { userId: viewerId, companyId: DEV_COMPANY };
const ctxB = { userId: ownerB, companyId: companyB };

const req = (url: string, body?: unknown, method = "POST") => new Request(url, {
  method: body === undefined ? "GET" : method,
  headers: { "content-type": "application/json", origin: new URL(url).origin },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const configPayload = (taxPct = 6) => ({
  defaultMarkupPct: 50,
  defaultLossPct: 5,
  laborChargesPct: 20,
  indirectMethod: "percentual_producao",
  indirectPct: 10,
  defaultPaymentMethodName: "Cartão",
  roundingMode: "half_up",
  items: [
    { kind: "imposto", name: "Imposto", ratePct: taxPct },
    { kind: "taxa_pagamento", name: "Cartão", ratePct: 3, fixedFee: 0.5 },
    { kind: "taxa_pagamento", name: "Pix", ratePct: 0, fixedFee: 0 },
  ],
});

before(async () => {
  routes.settings = await import("../app/api/pricing/settings/route");
  routes.setting = await import("../app/api/pricing/settings/[id]/route");
  routes.clone = (await import("../app/api/pricing/settings/[id]/clone/route")).POST;
  routes.activate = (await import("../app/api/pricing/settings/[id]/activate/route")).POST;
  routes.simulate = (await import("../app/api/pricing/variants/[id]/simulate/route")).POST;
  routes.simulateRecipe = (await import("../app/api/pricing/recipes/[id]/simulate/route")).POST;
  routes.saveSimulation = (await import("../app/api/pricing/variants/[id]/simulations/route")).POST;
  routes.apply = (await import("../app/api/pricing/variants/[id]/apply-price/route")).POST;
  routes.manual = (await import("../app/api/pricing/variants/[id]/manual-price/route")).POST;
  routes.preferences = (await import("../app/api/pricing/variants/[id]/preferences/route")).PUT;
  routes.history = (await import("../app/api/pricing/variants/[id]/price-history/route")).GET;
  routes.report = (await import("../app/api/pricing/report/route")).GET;
  routes.reviews = (await import("../app/api/pricing/reviews/route")).GET;
  routes.resolveReview = (await import("../app/api/pricing/reviews/[id]/resolve/route")).POST;
  routes.discardReview = (await import("../app/api/pricing/reviews/[id]/discard/route")).POST;

  const { getDb } = await import("../lib/db/client");
  db = getDb();
  await db.waitReady();
  pricing = await import("../lib/repositories/pricing");
  repos = await import("../lib/repositories");
  recipesRepo = await import("../lib/repositories/recipes");
  await db.adminExec(`
    insert into public.profiles(id,display_name) values
      ('${memberId}','Equipe'),('${viewerId}','Leitora'),('${ownerB}','Dona B')
    on conflict (id) do nothing;
    insert into public.company_members(company_id,user_id,role) values
      ('${DEV_COMPANY}','${memberId}','member'),
      ('${DEV_COMPANY}','${viewerId}','viewer')
    on conflict do nothing;
    insert into public.companies(id,name,slug) values
      ('${companyB}','Empresa B','empresa-b-pricing')
    on conflict (id) do nothing;
    insert into public.company_members(company_id,user_id,role) values
      ('${companyB}','${ownerB}','owner')
    on conflict do nothing;
      insert into public.analytics_settings(company_id,
      member_commercial, member_financial)
      values ('${DEV_COMPANY}', true, true)
    on conflict (company_id) do update set
      member_commercial=true, member_financial=true;
`);
});
after(async () => {
  const { __resetDbForTests } = await import("../lib/db/client");
  await __resetDbForTests();
});

test("sem configuração: simulação rotulada só custo da ficha e aplicar bloqueado", async () => {
  const res = await routes.simulate(
    req("http://local/api/pricing/simulate", { suggestedPrice: 0.01, totalCost: 0.01 }),
    params(SEED_VARIANT));
  assert.equal(res.status, 200);
  const sim = await res.json();
  // Total inventado pelo navegador é ignorado: 41,69 × 1,99 = 82,9631.
  assert.equal(sim.suggestedPriceFormatted, "82.96");
  assert.equal(sim.fullCostFormatted, "41.69");
  assert.equal(sim.hasConfig, false);
  assert.ok(sim.alerts.includes("sem_configuracao"));
  assert.equal(sim.canApplyPrice, false);
  assert.ok(sim.applyBlockers.includes("sem_configuracao_ativa"));

  const apply = await routes.apply(req("http://local/api", {
    expectedCurrentPrice: null, confirmedPrice: sim.suggestedRoundedPrice, confirm: true,
  }), params(SEED_VARIANT));
  assert.equal(apply.status, 409);
  assert.equal((await apply.json()).error, "preco_nao_aplicavel");
});

test("configuração: criar rascunho, ativar gera revisão e não muda preço", async () => {
  const created = await routes.settings.POST(
    req("http://local/api/pricing/settings", configPayload()));
  assert.equal(created.status, 201);
  const setting = await created.json();
  settingV1 = setting.id;
  assert.equal(setting.status, "rascunho");
  paymentItemV1 = setting.items.find((i: any) => i.name === "Cartão").id;
  assert.equal(setting.defaultPaymentMethodId, paymentItemV1);

  const activated = await routes.activate(req("http://local/api", {}), params(settingV1));
  assert.equal(activated.status, 200);
  const active = await activated.json();
  assert.equal(active.status, "ativa");
  assert.ok(active.pricingReviewsCreated >= 1);

  const variant = await db.adminQuery(
    `select price_override from public.product_variants where id=$1`, [SEED_VARIANT]);
  assert.equal(variant.rows[0].price_override, null); // impacto não altera preço

  const reviews = await (await routes.reviews(
    req(`http://local/api/pricing/reviews?variantId=${SEED_VARIANT}`))).json();
  assert.equal(reviews.total, 1);
  assert.equal(reviews.items[0].triggerKind, "configuracao");
  assert.ok(reviews.items[0].suggestedAfter > reviews.items[0].suggestedBefore);
});

test("papéis: member simula/salva/revisa, não aplica/configura; viewer só lê", async () => {
  const sim = await pricing.simulateVariantPricing(db, memberCtx, SEED_VARIANT, {});
  assert.equal(sim.canApplyPrice, true);
  const saved = await pricing.savePricingSimulation(db, memberCtx, SEED_VARIANT, {});
  assert.equal(saved.snapshot.reason, "simulacao_salva");
  assert.equal(saved.snapshot.isComplete, true);

  await assert.rejects(
    pricing.applyVariantPrice(db, memberCtx, SEED_VARIANT, {
      expectedCurrentPrice: null, confirmedPrice: sim.suggestedRoundedPrice, confirm: true,
    }), (e: any) => e.status === 403);
  await assert.rejects(
    pricing.createPricingSetting(db, memberCtx, configPayload()),
    (e: any) => e.status === 403);
  await assert.rejects(
    pricing.manualVariantPrice(db, memberCtx, SEED_VARIANT, {
      price: 90, reason: "teste member", expectedCurrentPrice: null,
    }), (e: any) => e.status === 403);

  await assert.rejects(
    pricing.simulateVariantPricing(db, viewerCtx, SEED_VARIANT, {}),
    (e: any) => e.status === 403);
  await assert.rejects(
    pricing.savePricingSimulation(db, viewerCtx, SEED_VARIANT, {}),
    (e: any) => e.status === 403);
  const report = await pricing.pricingReport(db, viewerCtx, {
    q: "", page: 1, pageSize: 50, sort: "nome", order: "asc",
    includeInactive: "false", format: "json",
  });
  assert.ok(report.total >= 1);
  // Revisão expõe custo/sugerido: viewer não lista (038);
  // member com liberação lista e resolve.
  await assert.rejects(
    pricing.listPricingReviews(db, viewerCtx, {
      page: 1, pageSize: 20, status: "pendente",
    }), (e: any) => e.code === "custos_restritos");
  const reviews = await pricing.listPricingReviews(db, memberCtx, {
    page: 1, pageSize: 20, status: "pendente",
  });
  assert.ok(reviews.total >= 1);
  await assert.rejects(
    pricing.resolvePricingReview(db, viewerCtx, reviews.items[0].id),
    (e: any) => e.status === 403);
  // Member resolve a revisão gerada pela ativação.
  const resolved = await pricing.resolvePricingReview(db, memberCtx, reviews.items[0].id);
  assert.equal(resolved.status, "revisada");
  await assert.rejects(
    pricing.discardPricingReview(db, memberCtx, reviews.items[0].id),
    (e: any) => e.status === 409 && e.code === "revisao_encerrada");
});

test("aplicar grava snapshot+histórico+auditoria e muda só a variação alvo", async () => {
  // Segunda variação vinculada à mesma ficha: não pode mudar.
  const product = await repos.saveProduct(db, ownerCtx, {
    name: "Brownie alvo pricing", status: "ativo", productType: "produzido",
    flavors: [], variants: [
      { name: "Lote A", yieldQty: 15, priceOverride: 70, isActive: true },
      { name: "Lote B", yieldQty: 15, priceOverride: 71, isActive: true },
    ],
  });
  const [variantA, variantB] = product.variants;
  for (const v of [variantA, variantB]) {
    await recipesRepo.saveVariantLink(db, ownerCtx, SEED_RECIPE, {
      productVariantId: v.id, recipeVersionId: null, scaleFactor: 1, isPrimary: true,
    });
  }
  const sim = await pricing.simulateVariantPricing(db, ownerCtx, variantA.id, {});
  const res = await routes.apply(req("http://local/api", {
    expectedCurrentPrice: 70,
    confirmedPrice: sim.suggestedRoundedPrice,
    confirm: true,
    suggestedPrice: 0.01, // ignorado: servidor recalcula
  }), params(variantA.id));
  assert.equal(res.status, 200);
  const applied = await res.json();
  appliedPrice = applied.newPrice;
  assert.equal(applied.oldPrice, 70);
  assert.equal(applied.snapshot.reason, "aplicacao");
  assert.equal(applied.snapshot.appliedPrice, appliedPrice);
  assert.equal(applied.snapshot.detail.config.id, settingV1);
  assert.ok(applied.snapshot.detail.priceSources.length >= 7);

  const prices = await db.adminQuery(
    `select id, price_override from public.product_variants where id = any($1::uuid[])`,
    [[variantA.id, variantB.id]]);
  const byId = Object.fromEntries(prices.rows.map((r: any) => [r.id, Number(r.price_override)]));
  assert.equal(byId[variantA.id], appliedPrice);
  assert.equal(byId[variantB.id], 71);

  const history = await (await routes.history(
    req("http://local/api"), params(variantA.id))).json();
  // Preço inicial no cadastro + aplicação do sugerido.
  assert.equal(history.total, 2);
  assert.equal(history.items[0].source, "aplicacao_sugerido");
  assert.equal(history.items[0].pricingSnapshotId, applied.snapshot.id);
  const auditRows = await db.adminQuery(
    `select action from public.audit_logs
     where company_id=$1 and entity='product_variants' and entity_id=$2
       and action='apply_price'`, [DEV_COMPANY, variantA.id]);
  assert.equal(auditRows.rows.length, 1);

  // Tela desatualizada e preço confirmado divergente são recusados.
  const stale = await routes.apply(req("http://local/api", {
    expectedCurrentPrice: 70, confirmedPrice: appliedPrice, confirm: true,
  }), params(variantA.id));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, "preco_desatualizado");
  const divergent = await routes.apply(req("http://local/api", {
    expectedCurrentPrice: appliedPrice, confirmedPrice: 1, confirm: true,
  }), params(variantA.id));
  assert.equal(divergent.status, 409);
  assert.equal((await divergent.json()).error, "preco_confirmado_divergente");
  const noConfirm = await routes.apply(req("http://local/api", {
    expectedCurrentPrice: appliedPrice, confirmedPrice: appliedPrice,
  }), params(variantA.id));
  assert.equal(noConfirm.status, 400);
});

test("preço manual exige motivo e owner/admin; grava snapshot/histórico/auditoria", async () => {
  const noReason = await routes.manual(req("http://local/api", {
    price: 99.9, expectedCurrentPrice: null,
  }), params(SEED_VARIANT));
  assert.equal(noReason.status, 400);

  const res = await routes.manual(req("http://local/api", {
    price: 99.9, reason: "Preço de lançamento", expectedCurrentPrice: null,
  }), params(SEED_VARIANT));
  assert.equal(res.status, 200);
  const manual = await res.json();
  assert.equal(manual.newPrice, 99.9);
  assert.equal(manual.snapshot.reason, "manual");
  const history = await pricing.listVariantPriceHistory(
    db, memberCtx, SEED_VARIANT, { page: 1, pageSize: 20 });
  assert.equal(history.items[0].source, "manual");
  assert.equal(history.items[0].reason, "Preço de lançamento");
  const auditRows = await db.adminQuery(
    `select action from public.audit_logs where company_id=$1
       and entity_id=$2 and action='manual_price'`, [DEV_COMPANY, SEED_VARIANT]);
  assert.equal(auditRows.rows.length, 1);

  const stale = await routes.manual(req("http://local/api", {
    price: 88, reason: "outro preço", expectedCurrentPrice: null,
  }), params(SEED_VARIANT));
  assert.equal(stale.status, 409);
});

test("desvio fechado: member não muda preço pelo cadastro; owner grava histórico", async () => {
  const product = await repos.saveProduct(db, ownerCtx, {
    name: "Produto cadastro pricing", status: "ativo", productType: "produzido",
    flavors: [], variants: [{ name: "Padrão", priceOverride: 30, isActive: true }],
  });
  const variant = product.variants[0];
  const payload = (priceOverride: number | null) => ({
    name: "Produto cadastro pricing", status: "ativo", productType: "produzido",
    flavors: [], variants: [{
      id: variant.id, name: "Padrão", priceOverride, isActive: true,
    }],
  });
  // Mesmo preço: member edita o cadastro normalmente.
  await repos.saveProduct(db, memberCtx, payload(30), product.id);
  // Preço diferente: bloqueado para member e viewer (viewer nem escreve).
  await assert.rejects(repos.saveProduct(db, memberCtx, payload(31), product.id),
    (e: any) => e.status === 403 && e.code === "preco_requer_administrador");
  await assert.rejects(repos.saveProduct(db, memberCtx, {
    name: "Produto member com preço", status: "ativo", productType: "produzido",
    flavors: [], variants: [{ name: "Padrão", priceOverride: 10, isActive: true }],
  }), (e: any) => e.status === 403);
  // Owner muda: histórico manual + auditoria.
  await repos.saveProduct(db, ownerCtx, {
    ...payload(32),
    variants: [{ id: variant.id, name: "Padrão", priceOverride: 32,
      priceChangeReason: "Reajuste no cadastro", isActive: true }],
  }, product.id);
  const history = await pricing.listVariantPriceHistory(
    db, ownerCtx, variant.id, { page: 1, pageSize: 20 });
  assert.equal(history.total, 2); // inicial + reajuste
  assert.equal(history.items[0].reason, "Reajuste no cadastro");
  // Remover preço pelo cadastro é recusado (histórico exige novo preço).
  await assert.rejects(repos.saveProduct(db, ownerCtx, payload(null), product.id),
    (e: any) => e.status === 409 && e.code === "remocao_preco_nao_suportada");
});

test("clonar/editar rascunho/ativar arquiva anterior; fallback de método arquivado", async () => {
  // Preferência da variação seed aponta para o Cartão da v1.
  const pref = await routes.preferences(req("http://local/api", {
    pricingPaymentMethodId: paymentItemV1,
  }, "PUT"), params(SEED_VARIANT));
  assert.equal(pref.status, 200);

  const cloneRes = await routes.clone(req("http://local/api", {}), params(settingV1));
  assert.equal(cloneRes.status, 201);
  const clone = await cloneRes.json();
  assert.equal(clone.status, "rascunho");
  assert.notEqual(clone.items.find((i: any) => i.name === "Cartão").id, paymentItemV1);

  const edited = await routes.setting.PUT(req("http://local/api", {
    items: [
      { kind: "imposto", name: "Imposto", ratePct: 7 },
      { kind: "taxa_pagamento", name: "Cartão", ratePct: 3, fixedFee: 0.5 },
      { kind: "taxa_pagamento", name: "Pix", ratePct: 0, fixedFee: 0 },
    ],
    defaultPaymentMethodName: "Pix",
  }, "PUT"), params(clone.id));
  assert.equal(edited.status, 200);

  const activated = await routes.activate(req("http://local/api", {}), params(clone.id));
  assert.equal(activated.status, 200);
  const active = await activated.json();
  assert.equal(active.archivedSettingId, settingV1);
  assert.ok(active.pricingReviewsCreated >= 1);

  const list = await (await routes.settings.GET()).json();
  assert.equal(list.activeSettingId, clone.id);
  assert.equal(list.items.find((s: any) => s.id === settingV1).status, "arquivada");

  // Editar ativa/arquivada é recusado.
  const editActive = await routes.setting.PUT(
    req("http://local/api", { defaultMarkupPct: 10 }, "PUT"), params(clone.id));
  assert.equal(editActive.status, 409);

  // Preferência antiga (v1 arquivada) cai para o padrão da ativa (Pix) e sinaliza.
  const sim = await pricing.simulateVariantPricing(db, ownerCtx, SEED_VARIANT, {});
  assert.equal(sim.paymentMethodFallback, true);
  assert.equal(sim.paymentMethod.name, "Pix");
  assert.ok(sim.warnings.some((w: any) => w.code === "metodo_pagamento_fallback"));

  // Descartar uma revisão pendente gerada pela ativação.
  const reviews = await pricing.listPricingReviews(db, memberCtx, {
    page: 1, pageSize: 20, status: "pendente", variantId: SEED_VARIANT,
  });
  assert.ok(reviews.total >= 1);
  const discardRes = await routes.discardReview(
    req("http://local/api", {}), params(reviews.items[0].id));
  assert.equal(discardRes.status, 200);
  assert.equal((await discardRes.json()).status, "descartada");
});

test("simular por ficha recalcula no servidor sem variação aplicável", async () => {
  const res = await routes.simulateRecipe(req("http://local/api", {
    markupPct: 100, suggestedPrice: 0.01,
  }), params(SEED_RECIPE));
  assert.equal(res.status, 200);
  const sim = await res.json();
  assert.equal(sim.variantId, null);
  assert.equal(sim.canApplyPrice, false);
  assert.ok(sim.applyBlockers.includes("sem_variacao"));
  assert.ok(sim.suggestedPrice > sim.fullCost);
});

test("relatório classifica estados, filtra, ordena e CSV confere com a API", async () => {
  const makeVariant = async (name: string, price: number | null, link = true) => {
    const product = await repos.saveProduct(db, ownerCtx, {
      name, status: "ativo", productType: "produzido", flavors: [],
      variants: [{ name: "Lote 15", yieldQty: 15, priceOverride: price, isActive: true }],
    });
    const variant = product.variants[0];
    if (link) {
      await recipesRepo.saveVariantLink(db, ownerCtx, SEED_RECIPE, {
        productVariantId: variant.id, recipeVersionId: null, scaleFactor: 1, isPrimary: true,
      });
    }
    return variant;
  };
  await makeVariant("Relatorio abaixo custo", 10);
  await makeVariant("Relatorio abaixo meta", 80);
  await makeVariant("Relatorio sem preco", null);
  await makeVariant("Relatorio sem ficha", 50, false);

  // Incompleto: ingrediente sem preço vigente em ficha publicada vinculada.
  const semPreco = await repos.saveIngredient(db, ownerCtx, {
    name: "Ingrediente sem preco pricing", kind: "ingrediente",
    baseUnitCode: "g", isActive: true,
  });
  const recipe = await recipesRepo.saveRecipe(db, ownerCtx, {
    name: "Ficha incompleta pricing", purpose: "final", yieldQty: 10,
    yieldUnitCode: "un", prepMinutes: 0, ovenMinutes: 0, restMinutes: 0,
    packagingCost: 0, gasCost: 0, energyCost: 0, waterCost: 0,
    laborMinutes: 0, laborRate: 0, markupPct: 100,
    confirmPackagingDuplicate: false,
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: semPreco.id, qty: 100, unitCode: "g",
    }] }],
  });
  await recipesRepo.publishRecipe(db, ownerCtx, recipe.id);
  const incompletoProduct = await repos.saveProduct(db, ownerCtx, {
    name: "Relatorio incompleto", status: "ativo", productType: "produzido",
    flavors: [], variants: [{ name: "Lote", yieldQty: 10, priceOverride: 100, isActive: true }],
  });
  await recipesRepo.saveVariantLink(db, ownerCtx, recipe.id, {
    productVariantId: incompletoProduct.variants[0].id,
    recipeVersionId: null, scaleFactor: 1, isPrimary: true,
  });
  // Aplicar com custo incompleto é bloqueado.
  await assert.rejects(pricing.applyVariantPrice(
    db, ownerCtx, incompletoProduct.variants[0].id, {
      expectedCurrentPrice: 100, confirmedPrice: 100, confirm: true,
    }), (e: any) => e.status === 409 && /incompleto/.test(e.message));

  // Vincular gera revisão (desatualizado); resolve para classificar o estado.
  const pending = await pricing.listPricingReviews(db, memberCtx, {
    page: 1, pageSize: 100, status: "pendente",
  });
  for (const review of pending.items) {
    if (String(review.productName).startsWith("Relatorio")) {
      await pricing.resolvePricingReview(db, memberCtx, review.id);
    }
  }
  const report = await (await routes.report(
    req("http://local/api/pricing/report?q=Relatorio&pageSize=50"))).json();
  const byName = Object.fromEntries(report.items.map((r: any) => [r.productName, r]));
  assert.equal(byName["Relatorio abaixo custo"].state, "abaixo_do_custo");
  assert.ok(byName["Relatorio abaixo custo"].states.includes("abaixo_da_meta"));
  assert.equal(byName["Relatorio abaixo meta"].state, "abaixo_da_meta");
  assert.equal(byName["Relatorio sem preco"].state, "sem_preco");
  assert.equal(byName["Relatorio sem ficha"].state, "sem_ficha");
  assert.equal(byName["Relatorio incompleto"].state, "incompleto");
  assert.ok(byName["Relatorio abaixo custo"].unitFullCost > 0);
  assert.ok(byName["Relatorio abaixo custo"].minimumUnitPrice > 0);

  const filtered = await (await routes.report(req(
    "http://local/api/pricing/report?q=Relatorio&state=abaixo_do_custo"))).json();
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].productName, "Relatorio abaixo custo");

  const sorted = await (await routes.report(req(
    "http://local/api/pricing/report?q=Relatorio&sort=preco_atual&order=desc"))).json();
  const prices = sorted.items.map((r: any) => r.currentPrice);
  const nonNull = prices.filter((v: any) => v !== null);
  assert.deepEqual(nonNull, [...nonNull].sort((a: number, b: number) => b - a));
  assert.equal(prices[prices.length - 1], null); // sem preço por último

  const csvRes = await routes.report(
    req("http://local/api/pricing/report?q=Relatorio&format=csv"));
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type"), /text\/csv/);
  const csv = (await csvRes.text()).replace(/^\uFEFF/, "");
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, report.total + 1);
  const abaixo = byName["Relatorio abaixo custo"];
  const line = lines.find((l: string) => l.includes("Relatorio abaixo custo"));
  assert.ok(line.includes(abaixo.suggestedRoundedPriceFormatted.replace(".", ",")));
  assert.ok(line.includes("Abaixo do custo"));
});

test("isolamento entre empresas nas rotas/repositórios de precificação", async () => {
  await assert.rejects(
    pricing.simulateVariantPricing(db, ctxB, SEED_VARIANT, {}),
    (e: any) => e.status === 404);
  await assert.rejects(
    pricing.applyVariantPrice(db, ctxB, SEED_VARIANT, {
      expectedCurrentPrice: 99.9, confirmedPrice: 100, confirm: true,
    }), (e: any) => e.status === 404);
  const settingsB = await pricing.listPricingSettings(db, ctxB);
  assert.equal(settingsB.total, 0);
  const reportB = await pricing.pricingReport(db, ctxB, {
    q: "", page: 1, pageSize: 50, sort: "nome", order: "asc",
    includeInactive: "false", format: "json",
  });
  assert.equal(reportB.total, 0);
  const reviewsB = await pricing.listPricingReviews(db, ctxB, {
    page: 1, pageSize: 20, status: "todas",
  });
  assert.equal(reviewsB.total, 0);
  await assert.rejects(pricing.getPricingSetting(db, ctxB, settingV1),
    (e: any) => e.status === 404);
});
