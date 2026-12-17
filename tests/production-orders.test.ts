import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import { saveIngredient, saveProduct } from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import {
  getStockItemDetail, postStockOperation,
} from "../lib/repositories/stock";
import {
  createSalesOrder, getSalesOrder, transitionSalesOrder,
  updateSalesOrder,
} from "../lib/repositories/sales";
import { registerSalesPayment }
  from "../lib/repositories/sales-payments";
import {
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  getProductionCapacityOverview, listProductionDemands,
  saveProductionChecklistTemplate, saveProductionMemberCapacity,
  saveProductionSettings,
} from "../lib/repositories/production";
import {
  actionProductionOrder, actionProductionStep,
  createProductionOrders, getProductionAgenda,
  getProductionGroupingSuggestions, getProductionOrder,
  listProductionOrders, patchProductionOrder, syncProduction,
} from "../lib/repositories/production-orders";
import {
  customerSchema, parseOrThrow, productionAgendaQuerySchema,
  productionCapacityQuerySchema,
  productionChecklistTemplateSchema,
  productionDemandsQuerySchema, productionMemberCapacitySchema,
  productionOrderActionSchema, productionOrderCreateSchema,
  productionOrderPatchSchema, productionOrdersQuerySchema,
  productionSettingsSchema, productionStepActionSchema,
  salesOrderSchema, salesPaymentSchema, salesTransitionSchema,
} from "../lib/validation";
import {
  capacityLoad, elapsedSeconds, groupingCompatibility,
  productionBatchPlan, readyGateBlockers,
  splitQuantityIntoBatches,
} from "../lib/domain/production";

// Fase 6, etapa 2 — ordens, agrupamento, agenda e checklist:
// agrupar só itens realmente iguais, lote exato/fornadas/excedente
// explícito, alocações, responsável/capacidade, checklist com
// início/pausa/conclusão e tempos, gate do pronto, personalizado
// manual sem ingredientes inventados, idempotência e RLS/papéis.
// Sem baixa nova: a reserva continua da encomenda e o pronto
// continua baixando os insumos uma única vez.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const admin = { userId: adminA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
const T0 = new Date("2026-12-16T15:00:00.000Z"); // qua 12h Recife
const MONDAY = "2026-12-21T17:00:00.000Z";
const at = (minutes: number) =>
  new Date(T0.getTime() + minutes * 60_000);

let db: Database;
let seq = 0;
let customerId = "";
const key = (label: string) => `${label}-${++seq}-idempotente`;
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};
const transition = (extra: any) =>
  parseOrThrow(salesTransitionSchema, extra);
const createInput = (extra: any) => parseOrThrow(
  productionOrderCreateSchema, {
    idempotencyKey: key("ordem"), ...extra,
  });
const actionInput = (extra: any) =>
  parseOrThrow(productionOrderActionSchema, extra);
const stepInput = (extra: any) =>
  parseOrThrow(productionStepActionSchema, extra);

async function stockItemOf(column: string, id: string) {
  const r = await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and ${column}=$2`, [A, id]);
  return (r.rows[0] as any).id as string;
}
const recipeBase: any = {
  purpose: "final", prepMinutes: 30, ovenMinutes: 40,
  restMinutes: 20, packagingCost: 0, gasCost: 0, energyCost: 0,
  waterCost: 0, laborMinutes: 10, laborRate: 0, markupPct: 99,
  confirmPackagingDuplicate: false,
};
/** Produzido com ficha: rendimento 10 un, 200 g por lote. */
async function makeProduced(name: string, stockQty: number) {
  const ingredient = await saveIngredient(db, owner, {
    name: `Ingrediente ${name}`, kind: "ingrediente",
    baseUnitCode: "g", isActive: true,
  });
  const ingredientItemId = await stockItemOf(
    "ingredient_id", ingredient.id);
  if (stockQty > 0) {
    await postStockOperation(db, member, {
      operationKind: "entrada_manual",
      idempotencyKey: key("entrada"), reasonCode: "correcao_abertura",
      lines: [{ stockItemId: ingredientItemId, qty: stockQty,
        unitCode: "g", unitCost: 0.05 }],
    });
  }
  const recipe = await saveRecipe(db, owner, {
    ...recipeBase, name: `Ficha ${name}`, yieldQty: 10,
    yieldUnitCode: "un",
    sections: [
      { kind: "massa", title: "Massa", instructions: "Misturar.",
        items: [{ type: "ingrediente",
          ingredientId: ingredient.id, qty: 200, unitCode: "g" }] },
      { kind: "montagem", title: "Montagem",
        instructions: "Montar com cuidado.", items: [] },
    ],
  });
  const published = await publishRecipe(db, owner, recipe.id);
  const product = await saveProduct(db, owner, {
    name: `Bolo ${name}`, status: "ativo", productType: "produzido",
    flavors: [],
    variants: [{ name: "Padrão", isActive: true, priceOverride: 100 }],
  });
  const variantId = product.variants[0].id;
  await saveVariantLink(db, owner, recipe.id, {
    productVariantId: variantId,
    recipeVersionId: published.publishedVersionId,
    scaleFactor: 1, isPrimary: true,
  });
  return { variantId, ingredientItemId, recipeId: recipe.id };
}
async function makeResale(name: string, stockQty: number) {
  const product = await saveProduct(db, owner, {
    name: `Revenda ${name}`, status: "ativo", productType: "revenda",
    flavors: [],
    variants: [{ name: "Padrão", isActive: true, priceOverride: 50 }],
  });
  const variantId = product.variants[0].id;
  const itemId = await stockItemOf("product_variant_id", variantId);
  if (stockQty > 0) {
    await postStockOperation(db, member, {
      operationKind: "entrada_manual",
      idempotencyKey: key("entrada-revenda"),
      reasonCode: "correcao_abertura",
      lines: [{ stockItemId: itemId, qty: stockQty, unitCode: "un",
        unitCost: 20 }],
    });
  }
  return { variantId, itemId };
}
async function quickOrder(items: any[], extra: any = {}) {
  return createSalesOrder(db, member, parseOrThrow(salesOrderSchema, {
    mode: "pedido_rapido", customerId, items,
    scheduledStartAt: MONDAY, ...extra,
  }), { now: T0 });
}
const catalogItem = (variantId: string, quantity: number,
  clientKey = `item-${variantId}-${++seq}`) => ({
  clientKey, itemKind: "catalogo", productVariantId: variantId,
  quantity,
});
async function pay(order: any, amount: number) {
  return registerSalesPayment(db, member, order.id,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", amount,
      idempotencyKey: key("sinal"),
    }), null, { now: T0 });
}
async function confirmedOrder(items: any[], extra: any = {}) {
  const order = await quickOrder(items, extra);
  await pay(order, order.totalAmount);
  return order;
}
async function demandsOf(orderId: string) {
  return (await listProductionDemands(db, owner,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId: orderId, pageSize: 100,
    }), { now: T0 })).items;
}
async function completeSteps(orderId: string, now = T0) {
  let detail = await getProductionOrder(db, owner, orderId, { now });
  for (const step of detail.steps) {
    if (["concluida", "ignorada"].includes(step.status)) continue;
    detail = await actionProductionStep(db, member, orderId, step.id,
      stepInput({ action: "concluir", acknowledgeShortage: true }),
      { now }) as any;
  }
  return detail;
}
const settingsInput = (extra: any = {}) =>
  parseOrThrow(productionSettingsSchema, {
    workingDays: [1, 2, 3, 4, 5], dailyCapacityMinutes: 480,
    defaultStartTime: "08:00", defaultEndTime: "18:00",
    leadTimeHours: 24, generationHorizonDays: 30,
    groupingWindowDays: 1, groupingMode: "sugestao",
    batchIncrement: "exato", surplusDestination: "nao_gerar",
    deliveryBufferMinutes: 60, requireChecklist: true,
    shortageCompletionAdminOnly: true, ...extra,
  });

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-ordens'),
      ('${B}','Empresa B','empresa-b-ordens');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
  `);
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0,
    defaultDeliveryFee: 0, discountLimitPct: 10,
    allowConfirmWithShortage: true,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });
  const customer = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Maria Produção",
      contacts: [{ kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true }],
    }));
  customerId = customer.id;
  await saveProductionSettings(db, admin, settingsInput(),
    { now: T0 });
});
after(async () => { await db.close(); });

// ------------------------------------------------------------ domínio
test("domínio: agrupamento estrito, fornada/excedente, gate", () => {
  const base = {
    mode: "insumos", groupingKey: "rv1|v1|-|un|insumos",
    customization: null, commercialUnit: "un",
    plannedDate: "2026-12-18",
  };
  assert.equal(groupingCompatibility([base, { ...base }], 1).ok, true);
  assert.equal(groupingCompatibility(
    [base, { ...base, groupingKey: "rv1|v1|f2|un|insumos" }], 1).ok,
    false); // sabor diferente
  assert.equal(groupingCompatibility(
    [base, { ...base, customization: "nome à mão" }], 1).ok, false);
  assert.equal(groupingCompatibility(
    [base, { ...base, mode: "manual_sem_ficha",
      groupingKey: null }], 1).ok, false);
  assert.equal(groupingCompatibility(
    [base, { ...base, plannedDate: "2026-12-23" }], 1).ok, false);
  assert.equal(groupingCompatibility(
    [base, { ...base, plannedDate: null }], 1).ok, false);

  // Lote exato por padrão: 25 un / rende 10 = 2,5 lotes, sem excedente.
  assert.deepEqual(productionBatchPlan({
    qtyAllocated: 25, exactBatches: 2.5, batchIncrement: "exato",
  }), {
    exactBatches: "2.500000", plannedBatches: "2.500000",
    qtyAllocated: "25.000000", qtyPlanned: "25.000000",
    surplusQty: "0.000000",
  });
  // Incremento de 1 lote: 3 lotes, 30 un, excedente explícito de 5.
  const rounded = productionBatchPlan({
    qtyAllocated: 25, exactBatches: 2.5, batchIncrement: "1",
  });
  assert.equal(rounded.plannedBatches, "3.000000");
  assert.equal(rounded.qtyPlanned, "30.000000");
  assert.equal(rounded.surplusQty, "5.000000");
  assert.deepEqual(splitQuantityIntoBatches(30, 2),
    ["15.000000", "15.000000"]);
  assert.deepEqual(splitQuantityIntoBatches(10, 3),
    ["3.333333", "3.333333", "3.333334"]);

  assert.deepEqual(readyGateBlockers([
    { name: "Bolo", status: "concluida", qtyRequired: 10,
      qtyCompletedGood: 10 },
    { name: "Doce", status: "parcialmente_concluida",
      qtyRequired: 10, qtyCompletedGood: 8 },
  ]), [{ name: "Doce", missingQty: "2.000000" }]);
  assert.equal(elapsedSeconds({
    startedAt: T0, endedAt: at(60), pausedSeconds: 600,
  }), 3000);
  assert.equal(elapsedSeconds({
    startedAt: null, endedAt: at(60), pausedSeconds: 0,
  }), null);
  assert.equal(capacityLoad({
    loadMinutes: 600, unknownLoadCount: 0, capacityMinutes: 480,
  }).overCapacity, true);
  assert.equal(capacityLoad({
    loadMinutes: 600, unknownLoadCount: 1, capacityMinutes: null,
  }).utilizationPct, null);
});

// ------------------------------------------- agrupamento igual × diferente
test("agrupar iguais, checklist da ficha, concluir e gate do pronto",
  async () => {
    const bolo = await makeProduced("agrupar", 10000);
    const order1 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const order2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand1] = await demandsOf(order1.id);
    const [demand2] = await demandsOf(order2.id);
    assert.equal(demand1.groupingKey, demand2.groupingKey);

    const suggestions = await getProductionGroupingSuggestions(
      db, member, { now: T0 });
    const suggestion = suggestions.items.find((g) =>
      g.demands.some((d) => d.demandId === demand1.id));
    assert.ok(suggestion);
    assert.equal(suggestion.qtyRemainingTotal, 30);
    assert.equal(suggestion.salesOrderCount, 2);

    const input = createInput({
      allocations: [{ demandId: demand1.id },
        { demandId: demand2.id }],
      assigneeUserId: memberA,
    });
    const created = await createProductionOrders(db, member, input,
      { now: T0 });
    assert.equal(created.replayed, false);
    assert.equal(created.items.length, 1);
    const detail = created.items[0];
    const order = detail.item;
    assert.match(order.label, /^PRO-2026-\d{4}$/);
    assert.equal(order.kind, "agrupada");
    assert.equal(order.qtyAllocatedTotal, 30);
    assert.equal(order.qtyPlanned, 30);
    assert.equal(order.exactRecipeBatches, 3);
    assert.equal(order.plannedRecipeBatches, 3);
    assert.equal(order.surplusQty, 0);
    assert.equal(order.plannedDate, "2026-12-18");
    assert.equal(order.assigneeUserId, memberA);
    assert.equal(detail.allocations.length, 2);
    // Checklist das seções da ficha congelada.
    assert.equal(order.checklistSource, "secoes_ficha");
    assert.deepEqual(detail.steps.map((s: any) => s.title),
      ["Separar ingredientes", "Massa", "Montagem",
        "Conferir e separar para entrega"]);
    assert.ok(detail.recipe.instructions === null
      || typeof detail.recipe.instructions === "string");
    // Demandas alocadas por completo, sem segunda reserva.
    for (const demand of [demand1, demand2]) {
      const [afterDemand] = await demandsOf(demand.salesOrderId);
      assert.equal(afterDemand.qtyRemainingToAllocate, 0);
    }
    const reservedBefore = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item;
    assert.equal(reservedBefore.qtyReserved, 600);
    assert.equal(reservedBefore.qtyOnHand, 10000);

    // Idempotência: mesma chave/conteúdo repete sem duplicar;
    // mesma chave com outro conteúdo é conflito.
    const replay = await createProductionOrders(db, member, input,
      { now: T0 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.items[0].item.id, order.id);
    await rejects(createProductionOrders(db, member, createInput({
      idempotencyKey: input.idempotencyKey,
      allocations: [{ demandId: demand1.id, qty: 5 }],
    }), { now: T0 }), "chave_idempotencia_reutilizada");
    // Alocar além do restante é recusado.
    await rejects(createProductionOrders(db, member, createInput({
      allocations: [{ demandId: demand1.id, qty: 1 }],
    }), { now: T0 }), "alocacao_excede_demanda");

    // Gate: pronto antes de concluir a produção bloqueia.
    await rejects(transitionSalesOrder(db, member, order1.id,
      transition({ action: "pronto" }), { now: T0 }),
    "producao_incompleta");

    // Iniciar a primeira etapa move ordem e encomendas.
    const firstStep = detail.steps[0];
    let current = await actionProductionStep(
      db, member, order.id, firstStep.id,
      stepInput({ action: "iniciar" }), { now: at(0) }) as any;
    assert.equal(current.item.status, "em_andamento");
    assert.equal(
      (await getSalesOrder(db, owner, order1.id, { now: T0 })).status,
      "em_producao");
    assert.equal(
      (await getSalesOrder(db, owner, order2.id, { now: T0 })).status,
      "em_producao");
    // Pausa/retomada da etapa acumula tempo pausado.
    current = await actionProductionStep(
      db, member, order.id, firstStep.id,
      stepInput({ action: "pausar", reason: "esperando forno" }),
      { now: at(10) }) as any;
    assert.equal(current.steps[0].status, "pausada");
    current = await actionProductionStep(
      db, member, order.id, firstStep.id,
      stepInput({ action: "retomar" }), { now: at(25) }) as any;
    assert.equal(current.steps[0].pausedSeconds, 900);
    current = await actionProductionStep(
      db, member, order.id, firstStep.id,
      stepInput({ action: "concluir" }), { now: at(40) }) as any;
    // 40 min decorridos − 15 pausados = 25 min reais.
    assert.equal(current.steps[0].durationSeconds, 1500);
    assert.equal(current.steps[0].completedBy, memberA);

    // Concluir a ordem com checklist incompleto bloqueia.
    await rejects(actionProductionOrder(db, member, order.id,
      actionInput({
        action: "concluir",
        allocations: current.allocations.map((a: any) => ({
          allocationId: a.id, qtyGood: a.qtyRemaining,
        })),
      }), { now: at(41) }), "checklist_incompleto");

    current = await completeSteps(order.id, at(50));
    const concluded = await actionProductionOrder(
      db, member, order.id, actionInput({
        action: "concluir",
        allocations: current.allocations.map((a: any) => ({
          allocationId: a.id, qtyGood: a.qtyRemaining, qtyLost: 0,
        })),
      }), { now: at(60) }) as any;
    assert.equal(concluded.item.status, "concluida");
    assert.equal(concluded.item.qtyCompletedGood, 30);
    assert.ok(concluded.item.durationSeconds > 0);
    for (const salesId of [order1.id, order2.id]) {
      const [demand] = await demandsOf(salesId);
      assert.equal(demand.status, "concluida");
      assert.equal(demand.qtyCompletedGood, demand.qtyRequired);
    }
    // Etapa 3: concluir consome a reserva existente de cada
    // encomenda (200 + 400 g); o pronto não baixa de novo.
    let balance = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item;
    assert.equal(balance.qtyOnHand, 9400);
    assert.equal(balance.qtyReserved, 0);
    await transitionSalesOrder(db, member, order1.id,
      transition({ action: "pronto" }), { now: at(61) });
    balance = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item;
    assert.equal(balance.qtyOnHand, 9400);
    assert.equal(balance.qtyReserved, 0);
    await transitionSalesOrder(db, member, order2.id,
      transition({ action: "pronto" }), { now: at(62) });
    balance = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item;
    assert.equal(balance.qtyOnHand, 9400);
    assert.equal(balance.qtyReserved, 0);
    // Retry do pronto não baixa de novo.
    await transitionSalesOrder(db, member, order2.id,
      transition({ action: "pronto" }), { now: at(63) });
    balance = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item;
    assert.equal(balance.qtyOnHand, 9400);
  });

test("diferente e personalizado não agrupam; manual tem checklist",
  async () => {
    const boloA = await makeProduced("diferente-a", 5000);
    const boloB = await makeProduced("diferente-b", 5000);
    const orderA = await confirmedOrder(
      [catalogItem(boloA.variantId, 10)]);
    const orderB = await confirmedOrder(
      [catalogItem(boloB.variantId, 10)]);
    const [demandA] = await demandsOf(orderA.id);
    const [demandB] = await demandsOf(orderB.id);
    await rejects(createProductionOrders(db, member, createInput({
      allocations: [{ demandId: demandA.id },
        { demandId: demandB.id }],
    }), { now: T0 }), "agrupamento_incompativel");

    // Personalizado: demanda manual, ordem individual com checklist
    // genérico e personalização visível, sem ingredientes inventados.
    const custom = await confirmedOrder([{
      clientKey: "bolo-custom", itemKind: "personalizado",
      name: "Bolo personalizado", description: "Bolo de 2 kg",
      customization: "Nome escrito à mão: Ana",
      quantity: 1, unitPrice: 200,
    }]);
    const [customDemand] = await demandsOf(custom.id);
    assert.equal(customDemand.mode, "manual_sem_ficha");
    assert.equal(customDemand.groupingKey, null);
    await rejects(createProductionOrders(db, member, createInput({
      allocations: [{ demandId: demandA.id },
        { demandId: customDemand.id }],
    }), { now: T0 }), "agrupamento_incompativel");

    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: customDemand.id }] }),
      { now: T0 });
    const detail = created.items[0];
    assert.equal(detail.item.mode, "manual_sem_ficha");
    assert.equal(detail.item.exactRecipeBatches, null);
    assert.equal(detail.item.checklistSource, "manual_generico");
    assert.equal(detail.recipe, null);
    assert.ok(detail.steps.some((s: any) =>
      s.instruction?.includes("Ana")));
    await rejects(transitionSalesOrder(db, member, custom.id,
      transition({ action: "pronto" }), { now: T0 }),
    "producao_incompleta");
    await actionProductionOrder(db, member, detail.item.id,
      actionInput({ action: "iniciar" }), { now: T0 });
    const ready = await completeSteps(detail.item.id, at(30));
    await actionProductionOrder(db, member, detail.item.id,
      actionInput({
        action: "concluir",
        allocations: ready.allocations.map((a: any) => ({
          allocationId: a.id, qtyGood: 1,
        })),
      }), { now: at(31) });
    const sales = await transitionSalesOrder(db, member, custom.id,
      transition({ action: "pronto" }), { now: at(32) });
    assert.equal(sales.status, "pronto");
  });

// ---------------------------------------------- fornadas e excedente
test("divisão em fornadas, lote exato e excedente explícito",
  async () => {
    const bolo = await makeProduced("fornadas", 20000);
    // Divisão: 30 un em 2 fornadas de 15 (1,5 lote cada).
    const divided = await confirmedOrder(
      [catalogItem(bolo.variantId, 30)]);
    const [dividedDemand] = await demandsOf(divided.id);
    const split = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: dividedDemand.id }], splitInto: 2,
      }), { now: T0 });
    assert.equal(split.items.length, 2);
    assert.deepEqual(split.items.map((i) => i.item.qtyPlanned),
      [15, 15]);
    assert.deepEqual(
      split.items.map((i) => i.item.exactRecipeBatches), [1.5, 1.5]);
    assert.deepEqual(split.items.map((i) => i.item.batchIndex),
      [1, 2]);
    assert.equal(
      (await demandsOf(divided.id))[0].qtyRemainingToAllocate, 0);

    // Lote exato por padrão: 25 un = 2,5 lotes, sem excedente.
    const exact = await confirmedOrder(
      [catalogItem(bolo.variantId, 25)]);
    const [exactDemand] = await demandsOf(exact.id);
    const exactOrder = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: exactDemand.id }] }),
      { now: T0 });
    assert.equal(exactOrder.items[0].item.plannedRecipeBatches, 2.5);
    assert.equal(exactOrder.items[0].item.qtyPlanned, 25);
    assert.equal(exactOrder.items[0].item.surplusQty, 0);

    // Arredondar sem destino é recusado; com destino, excedente
    // fica explícito. A variação não controla saldo, então a
    // entrada fica pendente explícita na conclusão (etapa 3).
    const rounded = await confirmedOrder(
      [catalogItem(bolo.variantId, 25)]);
    const [roundedDemand] = await demandsOf(rounded.id);
    await rejects(createProductionOrders(db, member, createInput({
      allocations: [{ demandId: roundedDemand.id }],
      batchIncrement: "1", surplusDestination: "nao_gerar",
    }), { now: T0 }), "excedente_sem_destino");
    const variantItemId = await stockItemOf(
      "product_variant_id", bolo.variantId);
    const finishedBefore = (await getStockItemDetail(
      db, owner, variantItemId)).item;
    const roundedOrder = await createProductionOrders(
      db, member, createInput({
        allocations: [{ demandId: roundedDemand.id }],
        batchIncrement: "1", surplusDestination: "estoque",
      }), { now: T0 });
    const item = roundedOrder.items[0].item;
    assert.equal(item.exactRecipeBatches, 2.5);
    assert.equal(item.plannedRecipeBatches, 3);
    assert.equal(item.qtyAllocatedTotal, 25);
    assert.equal(item.qtyPlanned, 30);
    assert.equal(item.surplusQty, 5);
    assert.equal(item.surplusDestination, "estoque");
    assert.equal(item.surplusStatus, "pendente_estoque");
    assert.ok(item.warnings.includes("excedente_para_estoque"));
    await actionProductionOrder(db, member, item.id,
      actionInput({ action: "iniciar" }), { now: T0 });
    const ready = await completeSteps(item.id, at(20));
    const concluded = await actionProductionOrder(
      db, member, item.id, actionInput({
        action: "concluir",
        allocations: ready.allocations.map((a: any) => ({
          allocationId: a.id, qtyGood: 25,
        })),
        surplusQtyGood: 5,
      }), { now: at(21) }) as any;
    assert.equal(concluded.item.qtyCompletedGood, 30);
    assert.equal(concluded.item.surplusQtyGood, 5);
    assert.equal(concluded.item.surplusStatus, "pendente_estoque");
    const surplusOutput = concluded.outputs.find(
      (o: any) => o.isSurplus && o.destination === "estoque");
    assert.equal(surplusOutput.status, "pendente_estoque");
    assert.ok(surplusOutput.pendingReason.includes("controle"));
    const finishedAfter = (await getStockItemDetail(
      db, owner, variantItemId)).item;
    assert.equal(finishedAfter.qtyOnHand, finishedBefore.qtyOnHand);
  });

// --------------------------------- alocações, desagrupar e cancelar
test("alocação parcial, desagrupar recalcula e cancelar libera",
  async () => {
    const bolo = await makeProduced("alocacoes", 20000);
    const order1 = await confirmedOrder(
      [catalogItem(bolo.variantId, 30)]);
    const order2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand1] = await demandsOf(order1.id);
    const [demand2] = await demandsOf(order2.id);

    const partial = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: demand1.id, qty: 10 }],
      }), { now: T0 });
    assert.equal(partial.items[0].item.qtyPlanned, 10);
    assert.equal(
      (await demandsOf(order1.id))[0].qtyRemainingToAllocate, 20);
    await rejects(createProductionOrders(db, member, createInput({
      allocations: [{ demandId: demand1.id, qty: 21 }],
    }), { now: T0 }), "alocacao_excede_demanda");

    // Agrupar o restante com outra encomenda e desagrupar uma
    // alocação: a ordem recalcula quantidades/lotes.
    const grouped = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: demand1.id, qty: 20 },
          { demandId: demand2.id }],
      }), { now: T0 });
    const groupedDetail = grouped.items[0];
    assert.equal(groupedDetail.item.qtyPlanned, 30);
    assert.equal(groupedDetail.item.kind, "agrupada");
    const allocation2 = groupedDetail.allocations.find(
      (a: any) => a.demandId === demand2.id);
    const ungrouped = await actionProductionOrder(
      db, member, groupedDetail.item.id, actionInput({
        action: "desagrupar", allocationId: allocation2!.id,
        reason: "produzir separado",
      }), { now: T0 }) as any;
    assert.equal(ungrouped.item.qtyPlanned, 20);
    assert.equal(ungrouped.item.kind, "encomenda");
    assert.equal(
      (await demandsOf(order2.id))[0].qtyRemainingToAllocate, 10);

    // Cancelar ordem não iniciada libera a alocação e a demanda
    // volta a ficar planejável.
    const cancelled = await actionProductionOrder(
      db, member, partial.items[0].item.id, actionInput({
        action: "cancelar", reason: "replanejar a fornada",
      }), { now: T0 }) as any;
    assert.equal(cancelled.item.status, "cancelada");
    const [demandAfter] = await demandsOf(order1.id);
    assert.equal(demandAfter.qtyRemainingToAllocate, 10);
    assert.equal(demandAfter.status, "planejada");
    // Ordem cancelada é imutável.
    await rejects(actionProductionOrder(
      db, member, partial.items[0].item.id,
      actionInput({ action: "iniciar" }), { now: T0 }),
    "transicao_invalida");
  });

// --------------------------- checklist, perda mínima e conclusão parcial
test("dispensa de etapa, conclusão parcial e perda libera restante",
  async () => {
    const bolo = await makeProduced("parcial", 20000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const detail = created.items[0];
    const orderId = detail.item.id;
    const requiredStep = detail.steps.find((s: any) => s.isRequired);
    // Member não dispensa etapa obrigatória; admin com motivo sim.
    await rejects(actionProductionStep(
      db, member, orderId, requiredStep!.id,
      stepInput({ action: "ignorar", reason: "pular" }),
      { now: T0 }), "requer_administrador");
    await rejects(actionProductionStep(
      db, admin, orderId, requiredStep!.id,
      stepInput({ action: "ignorar" }), { now: T0 }),
    "dispensa_sem_motivo");
    const ignored = await actionProductionStep(
      db, admin, orderId, requiredStep!.id,
      stepInput({ action: "ignorar",
        reason: "ingredientes já separados ontem" }),
      { now: T0 }) as any;
    assert.equal(ignored.steps[0].status, "ignorada");
    assert.equal(ignored.steps[0].ignoredBy, adminA);

    await actionProductionOrder(db, member, orderId,
      actionInput({ action: "iniciar" }), { now: T0 });
    const allocation = detail.allocations[0];
    // Parcial: 12 boas + 3 perdidas de 20; retry com a mesma chave
    // não conta duas vezes.
    const partialInput = actionInput({
      action: "concluir_parcial", idempotencyKey: key("parcial"),
      allocations: [{ allocationId: allocation.id,
        qtyGood: 12, qtyLost: 3 }],
    });
    const partial = await actionProductionOrder(
      db, member, orderId, partialInput, { now: at(30) }) as any;
    assert.equal(partial.item.status, "em_andamento");
    assert.equal(partial.item.qtyCompletedGood, 12);
    assert.equal(partial.item.qtyLost, 3);
    const retry = await actionProductionOrder(
      db, member, orderId, partialInput, { now: at(31) }) as any;
    assert.equal(retry.replayed, true);
    assert.equal(retry.item.qtyCompletedGood, 12);
    let [demandAfter] = await demandsOf(sales.id);
    assert.equal(demandAfter.status, "parcialmente_concluida");
    assert.equal(demandAfter.qtyCompletedGood, 12);
    assert.equal(demandAfter.qtyLost, 3);
    // Perda libera a parcela para fornada complementar; restam
    // 5 da alocação + 3 perdidas = 8 para produzir.
    assert.equal(demandAfter.qtyRemainingToAllocate, 3);
    assert.equal(demandAfter.qtyRemainingGood, 8);
    await rejects(transitionSalesOrder(db, member, sales.id,
      transition({ action: "pronto" }), { now: at(32) }),
    "producao_incompleta");

    const ready = await completeSteps(orderId, at(40));
    await actionProductionOrder(db, member, orderId, actionInput({
      action: "concluir",
      allocations: ready.allocations.map((a: any) => ({
        allocationId: a.id, qtyGood: a.qtyRemaining,
      })),
    }), { now: at(41) });
    [demandAfter] = await demandsOf(sales.id);
    assert.equal(demandAfter.qtyCompletedGood, 17);
    assert.equal(demandAfter.status, "parcialmente_concluida");
    // Complementar das 3 perdidas fecha a demanda e libera o gate.
    const complementary = await createProductionOrders(
      db, member, createInput({
        allocations: [{ demandId: demand.id }],
      }), { now: at(42) });
    const compId = complementary.items[0].item.id;
    await actionProductionOrder(db, member, compId,
      actionInput({ action: "iniciar" }), { now: at(42) });
    const compReady = await completeSteps(compId, at(50));
    await actionProductionOrder(db, member, compId, actionInput({
      action: "concluir",
      allocations: compReady.allocations.map((a: any) => ({
        allocationId: a.id, qtyGood: 3,
      })),
    }), { now: at(51) });
    [demandAfter] = await demandsOf(sales.id);
    assert.equal(demandAfter.status, "concluida");
    assert.equal(demandAfter.qtyCompletedGood, 20);
    const readySales = await transitionSalesOrder(
      db, member, sales.id, transition({ action: "pronto" }),
      { now: at(52) });
    assert.equal(readySales.status, "pronto");
  });

// --------------------------------------- responsável e capacidade
test("responsável entre membros, reagendar e capacidade da agenda",
  async () => {
    const bolo = await makeProduced("capacidade", 20000);
    await saveProductionMemberCapacity(db, admin,
      parseOrThrow(productionMemberCapacitySchema, {
        userId: memberA, dailyCapacityMinutes: 45,
        workingDays: [1, 2, 3, 4, 5], isActive: true,
      }));
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]); // ativo est. 60 min
    const [demand] = await demandsOf(sales.id);
    // Responsável de outra empresa é recusado.
    await rejects(createProductionOrders(db, member, createInput({
      allocations: [{ demandId: demand.id }],
      assigneeUserId: ownerB,
    }), { now: T0 }), "responsavel_invalido");
    const created = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: demand.id }],
        assigneeUserId: memberA,
      }), { now: T0 });
    const order = created.items[0].item;
    assert.equal(order.estimatedActiveMinutes, 60);
    assert.equal(order.plannedDate, "2026-12-18");

    const agenda = await getProductionAgenda(db, member,
      parseOrThrow(productionAgendaQuerySchema, {
        date: "2026-12-18", view: "dia",
      }), { now: T0 });
    assert.ok(agenda.orders.some((o) => o.id === order.id));
    const memberLoad = agenda.members.find(
      (m) => m.userId === memberA);
    assert.equal(memberLoad!.capacityMinutes, 45);
    assert.ok(memberLoad!.loadMinutes >= 60);
    assert.equal(memberLoad!.overCapacity, true);
    assert.equal(agenda.summary.capacityMinutes, 480);
    assert.ok(agenda.summary.loadMinutes >= 60);
    // Capacidade geral não conta a demanda alocada duas vezes:
    // carga do dia = ordens + restante não alocado.
    const overview = await getProductionCapacityOverview(
      db, viewer, parseOrThrow(productionCapacityQuerySchema, {
        from: "2026-12-18", to: "2026-12-18",
      }));
    assert.equal(overview.days[0].loadMinutes,
      agenda.summary.loadMinutes);
    assert.ok(overview.days[0].orderCount >= 1);

    // Reagendar/atribuir/prioridade com histórico.
    const patched = await patchProductionOrder(db, member, order.id,
      parseOrThrow(productionOrderPatchSchema, {
        plannedDate: "2026-12-17", assigneeUserId: adminA,
        manualPriorityAdjustment: 5,
        expectedVersion: order.version,
        reason: "antecipar para quinta",
      }), { now: T0 }) as any;
    assert.equal(patched.item.plannedDate, "2026-12-17");
    assert.equal(patched.item.assigneeUserId, adminA);
    assert.equal(patched.item.priorityEffective,
      patched.item.priorityScore + 5);
    assert.ok(patched.events.some(
      (e: any) => e.eventType === "reagendada"));
    assert.ok(patched.events.some(
      (e: any) => e.eventType === "responsavel_alterado"));
    const week = await getProductionAgenda(db, viewer,
      parseOrThrow(productionAgendaQuerySchema, {
        date: "2026-12-14", view: "semana",
      }), { now: T0 });
    assert.equal(week.days.length, 7);
    assert.ok(week.orders.some((o) => o.id === order.id));
  });

// ------------------------------------------------ agenda e backfill
test("agenda: atrasada, sem data, backfill ao sincronizar e gate",
  async () => {
    const bolo = await makeProduced("agenda", 20000);
    // Ordem planejada no passado aparece como atrasada.
    const late = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [lateDemand] = await demandsOf(late.id);
    const lateOrder = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: lateDemand.id }],
        plannedDate: "2026-12-15",
      }), { now: T0 });
    // Personalizado sem data entra na fila sem data, sem inventar.
    const noDate = await confirmedOrder([{
      clientKey: "sem-data", itemKind: "personalizado",
      name: "Topo sem data", quantity: 1, unitPrice: 50,
    }], { scheduledStartAt: null });
    const [noDateDemand] = await demandsOf(noDate.id);
    assert.equal(noDateDemand.plannedDate, null);
    const noDateOrder = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: noDateDemand.id }],
        plannedDate: null,
      }), { now: T0 });
    assert.equal(noDateOrder.items[0].item.plannedDate, null);

    const agenda = await getProductionAgenda(db, member,
      parseOrThrow(productionAgendaQuerySchema, {
        date: "2026-12-16", view: "dia",
      }), { now: T0 });
    assert.ok(agenda.overdueOrders.some(
      (o) => o.id === lateOrder.items[0].item.id));
    assert.ok(agenda.withoutDateOrders.some(
      (o) => o.id === noDateOrder.items[0].item.id));
    assert.ok(agenda.summary.overdue >= 1);
    assert.ok(agenda.summary.withoutDate >= 1);

    // Encomenda confirmada antes da Fase 6 (sem demanda): pronto
    // bloqueia; sincronizar (o que /producao faz ao abrir) gera a
    // demanda uma única vez.
    const legacy = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    await db.adminExec(`
      alter table public.production_events
        disable trigger production_events_immutable;
      delete from public.production_events where demand_id in
        (select id from public.production_demands
         where sales_order_id='${legacy.id}');
      delete from public.production_demands
       where sales_order_id='${legacy.id}';
      alter table public.production_events
        enable trigger production_events_immutable;
    `);
    await rejects(transitionSalesOrder(db, member, legacy.id,
      transition({ action: "pronto" }), { now: T0 }),
    "producao_incompleta");
    const sync = await syncProduction(db, member, {}, { now: T0 });
    assert.ok(sync.sync.created >= 1);
    assert.equal((await demandsOf(legacy.id)).length, 1);
    const again = await syncProduction(db, member, {}, { now: T0 });
    assert.equal(again.sync.created, 0);
    assert.equal((await demandsOf(legacy.id)).length, 1);
    // Viewer não dispara sincronização.
    await rejects(syncProduction(db, viewer, {}, { now: T0 }),
      "somente_leitura");

    // Só revenda: sem demanda produzível, pronto não tem gate.
    const resale = await makeResale("gate", 5);
    const resaleOrder = await confirmedOrder(
      [catalogItem(resale.variantId, 2)]);
    assert.equal((await demandsOf(resaleOrder.id)).length, 0);
    const ready = await transitionSalesOrder(
      db, member, resaleOrder.id, transition({ action: "pronto" }),
      { now: T0 });
    assert.equal(ready.status, "pronto");
  });

// ------------------------------------------- modelo de checklist
test("modelo de checklist é copiado como snapshot da ordem",
  async () => {
    const bolo = await makeProduced("modelo", 20000);
    const template = await saveProductionChecklistTemplate(
      db, admin, parseOrThrow(productionChecklistTemplateSchema, {
        name: "Modelo ficha modelo", recipeId: bolo.recipeId,
        isActive: true, sortOrder: 0,
        steps: [
          { title: "Separar tudo", stepKind: "separacao",
            isRequired: true, estimatedActiveMinutes: 5,
            estimatedPassiveMinutes: 0 },
          { title: "Assar", stepKind: "forno", isRequired: true,
            estimatedActiveMinutes: 0, estimatedPassiveMinutes: 40 },
          { title: "Foto do resultado", stepKind: "conferencia",
            isRequired: false, estimatedActiveMinutes: 2,
            estimatedPassiveMinutes: 0 },
        ],
      }));
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const detail = created.items[0];
    assert.equal(detail.item.checklistSource, "modelo");
    assert.equal(detail.item.checklistTemplateId, template.item.id);
    assert.deepEqual(detail.steps.map((s: any) => s.title),
      ["Separar tudo", "Assar", "Foto do resultado"]);
    // Alterar o modelo depois não muda a ordem planejada.
    await saveProductionChecklistTemplate(
      db, admin, parseOrThrow(productionChecklistTemplateSchema, {
        name: "Modelo ficha modelo", recipeId: bolo.recipeId,
        isActive: true, sortOrder: 0,
        steps: [{ title: "Etapa nova", stepKind: "outro",
          isRequired: true, estimatedActiveMinutes: 1,
          estimatedPassiveMinutes: 0 }],
      }), template.item.id);
    const after = await getProductionOrder(
      db, owner, detail.item.id, { now: T0 });
    assert.deepEqual(after.steps.map((s) => s.title),
      ["Separar tudo", "Assar", "Foto do resultado"]);
  });

// ------------------------------------------------ falta de material
test("falta de material: aguardando, ciência e conclusão admin",
  async () => {
    const bolo = await makeProduced("falta", 100); // precisa 400 g
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand] = await demandsOf(sales.id);
    assert.ok(demand.warnings.includes("falta_estoque"));
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const order = created.items[0].item;
    assert.equal(order.status, "aguardando_material");
    await rejects(actionProductionOrder(db, member, order.id,
      actionInput({ action: "iniciar" }), { now: T0 }),
    "falta_material_ciencia");
    const started = await actionProductionOrder(
      db, member, order.id, actionInput({
        action: "iniciar", acknowledgeShortage: true,
        reason: "restante comprado avulso",
      }), { now: T0 }) as any;
    assert.equal(started.item.status, "em_andamento");
    const ready = await completeSteps(order.id, at(20));
    // Concluir com falta: member não (configuração), admin sim.
    await rejects(actionProductionOrder(db, member, order.id,
      actionInput({
        action: "concluir", acknowledgeShortage: true,
        allocations: ready.allocations.map((a: any) => ({
          allocationId: a.id, qtyGood: 20,
        })),
      }), { now: at(21) }), "requer_administrador");
    const concluded = await actionProductionOrder(
      db, admin, order.id, actionInput({
        action: "concluir", acknowledgeShortage: true,
        reason: "produziu com material comprado avulso",
        allocations: ready.allocations.map((a: any) => ({
          allocationId: a.id, qtyGood: 20,
        })),
      }), { now: at(22) }) as any;
    assert.equal(concluded.item.status, "concluida");
  });

// ------------------------------- edição/cancelamento reconciliam
test("editar/cancelar encomenda reconcilia alocações da ordem",
  async () => {
    const bolo = await makeProduced("reconciliar", 30000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    const current = await getSalesOrder(db, owner, sales.id,
      { now: T0 });
    const itemId = current.items[0].id;
    await updateSalesOrder(db, admin, sales.id,
      parseOrThrow(salesOrderSchema, {
        mode: "pedido_rapido", customerId,
        items: [{ clientKey: "bolo", id: itemId,
          itemKind: "catalogo", productVariantId: bolo.variantId,
          quantity: 12, priceSource: "orcamento" }],
        scheduledStartAt: MONDAY,
        changeReason: "cliente aumentou",
        expectedVersion: current.version,
      }), { now: T0 });
    // Demanda antiga substituída, alocação substituída e ordem
    // não iniciada cancelada; demanda nova aguarda planejamento.
    const oldOrder = await getProductionOrder(db, owner, orderId,
      { now: T0 });
    assert.equal(oldOrder.item.status, "cancelada");
    assert.equal(oldOrder.allocations[0].status, "substituida");
    const [newDemand] = await demandsOf(sales.id);
    assert.equal(newDemand.demandRevision, 2);
    assert.equal(newDemand.qtyRequired, 12);
    assert.equal(newDemand.qtyRemainingToAllocate, 12);

    // Cancelar encomenda com ordem não iniciada cancela a ordem.
    const sales2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand2] = await demandsOf(sales2.id);
    const created2 = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand2.id }] }),
      { now: T0 });
    await transitionSalesOrder(db, admin, sales2.id, transition({
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "desistiu",
    }), { now: T0 });
    const cancelledOrder = await getProductionOrder(
      db, owner, created2.items[0].item.id, { now: T0 });
    assert.equal(cancelledOrder.item.status, "cancelada");
    assert.equal(cancelledOrder.allocations[0].status, "cancelada");

    // Cancelar depois de iniciar: ordem bloqueia para disposição
    // explícita (etapa 4), sem apagar o produzido.
    const sales3 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand3] = await demandsOf(sales3.id);
    const created3 = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand3.id }] }),
      { now: T0 });
    await actionProductionOrder(db, member,
      created3.items[0].item.id,
      actionInput({ action: "iniciar" }), { now: T0 });
    await transitionSalesOrder(db, admin, sales3.id, transition({
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "desistiu depois de iniciar",
    }), { now: T0 });
    const blocked = await getProductionOrder(
      db, owner, created3.items[0].item.id, { now: T0 });
    assert.equal(blocked.item.status, "bloqueada");
    assert.ok(blocked.item.blockReason);
  });

// --------------------------------------- agrupamento automático
test("agrupamento automático só com a configuração da empresa",
  async () => {
    const bolo = await makeProduced("automatico", 30000);
    const sales1 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const sales2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    // Padrão sugestão: sincronizar não cria ordem silenciosamente.
    const syncSuggestion = await syncProduction(db, member, {},
      { now: T0 });
    assert.equal(syncSuggestion.autoGroup.created, 0);
    const [demand1] = await demandsOf(sales1.id);
    assert.equal(demand1.qtyRemainingToAllocate, 10);

    await saveProductionSettings(db, admin,
      settingsInput({ groupingMode: "automatico" }), { now: T0 });
    try {
      const syncAuto = await syncProduction(db, member, {},
        { now: T0 });
      assert.ok(syncAuto.autoGroup.created >= 1);
      const [after1] = await demandsOf(sales1.id);
      const [after2] = await demandsOf(sales2.id);
      assert.equal(after1.qtyRemainingToAllocate, 0);
      assert.equal(after2.qtyRemainingToAllocate, 0);
      const orders = await listProductionOrders(db, owner,
        parseOrThrow(productionOrdersQuerySchema, {
          onlyOpen: true, pageSize: 100,
        }), { now: T0 });
      const grouped = [];
      for (const order of orders.items) {
        const detail = await getProductionOrder(
          db, owner, order.id, { now: T0 });
        if (detail.allocations.some(
          (a) => a.demandId === after1.id)) grouped.push(detail);
      }
      assert.equal(grouped.length, 1);
      assert.equal(grouped[0].item.kind, "agrupada");
      assert.ok(grouped[0].allocations.some(
        (a) => a.demandId === after2.id));
      // Repetir a sincronização não duplica o agrupamento.
      const again = await syncProduction(db, member, {}, { now: T0 });
      assert.equal(again.autoGroup.created, 0);
    } finally {
      await saveProductionSettings(db, admin, settingsInput(),
        { now: T0 });
    }
  });

// ------------------------------------------------------------ RLS
test("RLS: duas empresas, papéis e histórico imutável", async () => {
  const bolo = await makeProduced("rls", 20000);
  const sales = await confirmedOrder(
    [catalogItem(bolo.variantId, 10)]);
  const [demand] = await demandsOf(sales.id);
  const created = await createProductionOrders(db, member,
    createInput({ allocations: [{ demandId: demand.id }] }),
    { now: T0 });
  const order = created.items[0].item;
  const step = created.items[0].steps[0];

  // Empresa B não lê, não cria com demanda da A e não executa.
  const listB = await listProductionOrders(db, ctxB,
    parseOrThrow(productionOrdersQuerySchema, {}), { now: T0 });
  assert.equal(listB.total, 0);
  await rejects(getProductionOrder(db, ctxB, order.id, { now: T0 }),
    "nao_encontrado");
  await rejects(createProductionOrders(db, ctxB, createInput({
    allocations: [{ demandId: demand.id }],
  }), { now: T0 }), "nao_encontrado");
  await rejects(actionProductionOrder(db, ctxB, order.id,
    actionInput({ action: "iniciar" }), { now: T0 }),
  "nao_encontrado");
  const agendaB = await getProductionAgenda(db, ctxB,
    parseOrThrow(productionAgendaQuerySchema, {}), { now: T0 });
  assert.equal(agendaB.summary.ordersInRange, 0);
  assert.equal(agendaB.unallocatedDemands.length, 0);

  // Viewer lê e não escreve.
  const viewerAgenda = await getProductionAgenda(db, viewer,
    parseOrThrow(productionAgendaQuerySchema, {
      date: "2026-12-18",
    }), { now: T0 });
  assert.ok(viewerAgenda.orders.some((o) => o.id === order.id));
  await rejects(createProductionOrders(db, viewer, createInput({
    allocations: [{ demandId: demand.id }],
  }), { now: T0 }), "somente_leitura");
  await rejects(actionProductionOrder(db, viewer, order.id,
    actionInput({ action: "iniciar" }), { now: T0 }),
  "somente_leitura");
  await rejects(actionProductionStep(db, viewer, order.id, step.id,
    stepInput({ action: "iniciar" }), { now: T0 }),
  "somente_leitura");
  await rejects(patchProductionOrder(db, viewer, order.id,
    parseOrThrow(productionOrderPatchSchema, {
      plannedDate: "2026-12-17",
    }), { now: T0 }), "somente_leitura");

  // Member executa, mas não cancela ordem iniciada; admin sim.
  await actionProductionOrder(db, member, order.id,
    actionInput({ action: "iniciar" }), { now: T0 });
  await rejects(actionProductionOrder(db, member, order.id,
    actionInput({ action: "cancelar", reason: "parar tudo" }),
    { now: T0 }), "requer_administrador");
  const cancelled = await actionProductionOrder(
    db, admin, order.id, actionInput({
      action: "cancelar", reason: "decisão da gestão",
    }), { now: T0 }) as any;
  assert.equal(cancelled.item.status, "cancelada");

  // SQL direto sob RLS: viewer não insere, empresa B não escreve
  // na A, alocação cruzada falha na FK composta e ordem encerrada
  // não é reescrita.
  await assert.rejects(db.queryAs(viewerA,
    `insert into public.production_orders(
       company_id, order_number, order_year, mode, name_snapshot,
       qty_allocated_total, qty_planned, creation_key,
       idempotency_key, payload_hash)
     values ($1, 9999, 2026, 'manual_sem_ficha', 'X', 1, 1,
       'viewer-cria-1', 'viewer-cria-1', 'hash')`, [A]));
  const crossUpdate = await db.queryAs(ownerB,
    `update public.production_orders set notes_snapshot='x',
       version=version+1 where id=$1 returning id`, [order.id]);
  assert.equal(crossUpdate.rows.length, 0);
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.production_order_allocations(
       company_id, production_order_id, demand_id, qty_allocated)
     values ($1,$2,$3,1)`, [B, order.id, demand.id]));
  await assert.rejects(db.queryAs(ownerA,
    `update public.production_orders
     set status='planejada', version=version+1 where id=$1`,
    [order.id]));
  await assert.rejects(db.queryAs(ownerA,
    `delete from public.production_orders where id=$1`, [order.id]));
  await assert.rejects(db.queryAs(ownerA,
    `update public.production_events set reason='x'
     where production_order_id=$1`, [order.id]));
  await assert.rejects(db.queryAs(ownerA,
    `delete from public.production_steps where id=$1`, [step.id]));
});
