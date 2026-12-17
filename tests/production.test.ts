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
  completeSalesOrderStock, createSalesOrder, getSalesOrder,
  limitedEditSalesOrder, transitionSalesOrder, updateSalesOrder,
} from "../lib/repositories/sales";
import { registerSalesPayment }
  from "../lib/repositories/sales-payments";
import {
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  deleteProductionCapacityDay, getProductionCapacityOverview,
  getProductionDemand, getProductionSettings,
  listProductionChecklistTemplates, listProductionDemands,
  listProductionMemberCapacity, patchProductionDemandPriority,
  saveProductionCapacityDay, saveProductionChecklistTemplate,
  saveProductionMemberCapacity, saveProductionSettings,
  syncProductionDemands,
} from "../lib/repositories/production";
import {
  customerSchema, parseOrThrow, productionCapacityDaySchema,
  productionCapacityQuerySchema,
  productionChecklistTemplateSchema, productionDemandPatchSchema,
  productionDemandsQuerySchema, productionMemberCapacitySchema,
  productionSettingsSchema, salesOrderLimitedEditSchema,
  salesOrderSchema, salesPaymentSchema, salesTransitionSchema,
} from "../lib/validation";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  classifyDemandMode, demandDueAt, demandGroupingKey,
  demandPriorityScore, demandRecipeMath, plannedDateForDemand,
  DEFAULT_PRODUCTION_SETTINGS,
} from "../lib/domain/production";

// Fase 6, etapa 1 — base, configurações e geração de demandas:
// geração automática idempotente ao confirmar (sinal, dispensa,
// retry de pagamento/transição/edição/sincronização), item
// personalizado manual sem ingredientes inventados, revenda/
// acabado sem demanda, prioridade/data planejada no fuso com
// calendário, backfill por estado, edição/cancelamento
// reconciliados, configurações/capacidade/modelos e RLS/papéis.
// Nenhum efeito novo em estoque: a reserva continua da encomenda.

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
// Quarta 16/12/2026, 12h em America/Recife.
const T0 = new Date("2026-12-16T15:00:00.000Z");
// Segunda 21/12/2026, 14h em Recife.
const MONDAY = "2026-12-21T17:00:00.000Z";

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

async function stockItemOf(column: string, id: string) {
  const r = await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and ${column}=$2`, [A, id]);
  return (r.rows[0] as any).id as string;
}
async function entry(itemId: string, qty: number) {
  return postStockOperation(db, member, {
    operationKind: "entrada_manual", idempotencyKey: key("entrada"),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty, unitCode: "g",
      unitCost: 0.05 }],
  });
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
  if (stockQty > 0) await entry(ingredientItemId, stockQty);
  const recipe = await saveRecipe(db, owner, {
    ...recipeBase, name: `Ficha ${name}`, yieldQty: 10,
    yieldUnitCode: "un",
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: ingredient.id,
      qty: 200, unitCode: "g",
    }] }],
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
  clientKey = `item-${variantId}`) => ({
  clientKey, itemKind: "catalogo", productVariantId: variantId,
  quantity,
});
async function pay(order: any, amount: number,
  idempotencyKey = key("sinal")) {
  const result = await registerSalesPayment(db, member, order.id,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", amount, idempotencyKey,
    }), null, { now: T0 });
  return result;
}
async function demandsOf(orderId: string, extra: any = {}) {
  const result = await listProductionDemands(db, owner,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId: orderId, pageSize: 100, ...extra,
    }), { now: T0 });
  return result.items;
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
      ('${A}','Empresa A','empresa-a-producao'),
      ('${B}','Empresa B','empresa-b-producao');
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
});
after(async () => { await db.close(); });

// ------------------------------------------------------------ domínio
test("domínio: classificação, lotes exatos, tempos, agrupamento", () => {
  const base = {
    itemKind: "catalogo", productVariantId: "v1",
    recipeId: "r1", recipeVersionId: "rv1",
    stockConsumptionMode: "insumos", customization: null,
  };
  assert.equal(classifyDemandMode(base), "insumos");
  assert.equal(classifyDemandMode(
    { ...base, stockConsumptionMode: "revenda" }), null);
  assert.equal(classifyDemandMode(
    { ...base, stockConsumptionMode: "produto_acabado" }), null);
  assert.equal(classifyDemandMode({
    ...base, itemKind: "personalizado", productVariantId: null,
    recipeId: null, recipeVersionId: null,
    stockConsumptionMode: "sem_controle",
  }), "manual_sem_ficha");
  assert.equal(classifyDemandMode({
    ...base, recipeId: null, recipeVersionId: null,
    stockConsumptionMode: "sem_controle",
  }), "sem_controle");

  // 20 un, ficha rende 15, escala 1: 1,333333 lote, sem arredondar.
  const math = demandRecipeMath({
    mode: "insumos", quantity: 20, recipeScaleFactor: 1,
    recipeYieldQty: 15, variantYieldQty: null,
    prepMinutes: 30, ovenMinutes: 40, restMinutes: 20,
    laborMinutes: 45,
  });
  assert.equal(math.recipeBatches, "1.333333");
  assert.equal(math.estimatedActiveMinutes, 60);
  assert.equal(math.estimatedPassiveMinutes, 80);
  const manual = demandRecipeMath({
    mode: "manual_sem_ficha", quantity: 1, recipeScaleFactor: null,
    recipeYieldQty: null, variantYieldQty: null,
    prepMinutes: null, ovenMinutes: null, restMinutes: null,
    laborMinutes: null,
  });
  assert.deepEqual(manual, {
    recipeBatches: null, estimatedActiveMinutes: null,
    estimatedPassiveMinutes: null,
  });

  assert.ok(demandGroupingKey({
    mode: "insumos", recipeVersionId: "rv1",
    productVariantId: "v1", flavorId: null, commercialUnit: "un",
    customization: null,
  }));
  assert.equal(demandGroupingKey({
    mode: "insumos", recipeVersionId: "rv1",
    productVariantId: "v1", flavorId: null, commercialUnit: "un",
    customization: "nome escrito à mão",
  }), null);
  assert.equal(demandGroupingKey({
    mode: "manual_sem_ficha", recipeVersionId: null,
    productVariantId: null, flavorId: null, commercialUnit: "un",
    customization: null,
  }), null);
});

test("domínio: prazo, data planejada em dia útil e prioridade", () => {
  const settings = { ...DEFAULT_PRODUCTION_SETTINGS };
  const due = demandDueAt(MONDAY, settings);
  // Segunda 14h Recife − 24h − 60min = domingo 13h Recife.
  assert.equal(due?.toISOString(), "2026-12-20T16:00:00.000Z");
  const planned = plannedDateForDemand({
    dueAt: due, now: T0, timezone: "America/Recife",
    settings, capacityDays: new Map(),
  });
  // Domingo recua para sexta (dias úteis seg–sex).
  assert.equal(planned.plannedDate, "2026-12-18");
  const closedFriday = plannedDateForDemand({
    dueAt: due, now: T0, timezone: "America/Recife", settings,
    capacityDays: new Map([["2026-12-18", {
      dateKey: "2026-12-18", isOpen: false, capacityMinutes: null,
    }]]),
  });
  assert.equal(closedFriday.plannedDate, "2026-12-17");
  const noDate = plannedDateForDemand({
    dueAt: null, now: T0, timezone: "America/Recife",
    settings, capacityDays: new Map(),
  });
  assert.equal(noDate.plannedDate, null);
  const past = plannedDateForDemand({
    dueAt: new Date("2026-12-15T15:00:00.000Z"), now: T0,
    timezone: "America/Recife", settings,
    capacityDays: new Map(),
  });
  assert.equal(past.plannedDate, "2026-12-16");

  assert.equal(demandPriorityScore({
    dueAt: null, now: T0, orderStatus: "confirmado",
  }), 10);
  assert.equal(demandPriorityScore({
    dueAt: new Date("2026-12-16T16:00:00.000Z"), now: T0,
    orderStatus: "confirmado",
  }), 90);
  assert.equal(demandPriorityScore({
    dueAt: due, now: T0, orderStatus: "confirmado",
  }), 50);
  assert.equal(demandPriorityScore({
    dueAt: new Date("2026-12-15T15:00:00.000Z"), now: T0,
    orderStatus: "confirmado",
  }), 100);
});

// ------------------------------------------- configurações e modelos
test("configurações: padrão sem capacidade inventada e papéis",
  async () => {
    const initial = await getProductionSettings(db, viewer);
    assert.equal(initial.isDefault, true);
    assert.equal(initial.settings.dailyCapacityMinutes, null);
    assert.equal(initial.capacityConfigured, false);
    assert.equal(initial.timezone, "America/Recife");

    await rejects(saveProductionSettings(db, member,
      settingsInput()), "requer_administrador");
    await rejects(saveProductionSettings(db, viewer,
      settingsInput()), "requer_administrador");

    const saved = await saveProductionSettings(
      db, admin, settingsInput(), { now: T0 });
    assert.equal(saved.capacityConfigured, true);
    assert.equal(saved.settings.dailyCapacityMinutes, 480);
    const reread = await getProductionSettings(db, member);
    assert.equal(reread.isDefault, false);
    assert.deepEqual(reread.settings.workingDays, [1, 2, 3, 4, 5]);
  });

test("modelos de checklist e capacidade por membro", async () => {
  await rejects(saveProductionChecklistTemplate(db, member,
    parseOrThrow(productionChecklistTemplateSchema, {
      name: "Modelo member", steps: [],
    })), "requer_administrador");
  const created = await saveProductionChecklistTemplate(db, admin,
    parseOrThrow(productionChecklistTemplateSchema, {
      name: "Bolo padrão",
      steps: [
        { title: "Separar ingredientes", stepKind: "separacao",
          estimatedActiveMinutes: 10 },
        { title: "Assar", stepKind: "forno", isRequired: true,
          estimatedPassiveMinutes: 40 },
        { title: "Embalar", stepKind: "embalagem",
          isRequired: false, estimatedActiveMinutes: 5 },
      ],
    }));
  assert.equal(created.item.steps.length, 3);
  assert.equal(created.item.steps[1].stepKind, "forno");
  await rejects(saveProductionChecklistTemplate(db, admin,
    parseOrThrow(productionChecklistTemplateSchema, {
      name: "bolo padrão", steps: [],
    })), "registro_duplicado");

  const updated = await saveProductionChecklistTemplate(db, owner,
    parseOrThrow(productionChecklistTemplateSchema, {
      name: "Bolo padrão",
      steps: [{ title: "Separar e conferir",
        stepKind: "conferencia" }],
    }), created.item.id);
  assert.equal(updated.item.steps.length, 1);
  const listed = await listProductionChecklistTemplates(db, viewer);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].stepCount, 1);
  const listedB = await listProductionChecklistTemplates(db, ctxB);
  assert.equal(listedB.items.length, 0);

  await rejects(saveProductionMemberCapacity(db, member,
    parseOrThrow(productionMemberCapacitySchema, {
      userId: memberA, dailyCapacityMinutes: 360,
    })), "requer_administrador");
  await rejects(saveProductionMemberCapacity(db, admin,
    parseOrThrow(productionMemberCapacitySchema, {
      userId: ownerB, dailyCapacityMinutes: 360,
    })), "membro_invalido");
  const capacity = await saveProductionMemberCapacity(db, admin,
    parseOrThrow(productionMemberCapacitySchema, {
      userId: memberA, dailyCapacityMinutes: 360,
      workingDays: [1, 2, 3, 4, 5, 6],
    }));
  assert.equal(capacity.item.dailyCapacityMinutes, 360);
  assert.equal(capacity.item.displayName, "Equipe A");
  // Capacidade individual é configuração (038): viewer não
  // lê os itens; admin lê.
  const membersViewer = await listProductionMemberCapacity(db, viewer);
  assert.equal(membersViewer.items.length, 0);
  const members = await listProductionMemberCapacity(db, admin);
  assert.equal(members.items.length, 1);
  assert.equal(members.members.length, 4);
});

// ------------------------------------------------ geração automática
test("confirmar pelo sinal gera demandas uma única vez por item",
  async () => {
    const bolo = await makeProduced("geracao", 2000);
    const revenda = await makeResale("geracao", 10);
    const order = await quickOrder([
      catalogItem(bolo.variantId, 20, "bolo"),
      { clientKey: "pers", itemKind: "personalizado",
        name: "Bolo esculpido", description: "Formato de castelo",
        customization: "Nome da aniversariante em dourado",
        quantity: 1, unitPrice: 300 },
      catalogItem(revenda.variantId, 2, "revenda"),
      { clientKey: "add", parentClientKey: "bolo",
        itemKind: "adicional", name: "Topo personalizado",
        quantity: 1, unitPrice: 40 },
      { clientKey: "add-revenda", parentClientKey: "bolo",
        itemKind: "adicional",
        productVariantId: revenda.variantId, quantity: 1 },
    ]);
    // Aguardando sinal não gera demanda executável.
    assert.equal((await demandsOf(order.id)).length, 0);

    const paymentKey = key("sinal-geracao");
    const paid = await pay(order, order.depositRequiredAmount,
      paymentKey);
    assert.equal(paid.order.status, "confirmado");

    const demands = await demandsOf(order.id);
    assert.equal(demands.length, 3);
    const byMode = new Map(demands.map((d) => [d.mode, d]));
    const insumos = demands.find((d) => d.mode === "insumos")!;
    assert.equal(insumos.status, "planejada");
    assert.equal(insumos.qtyRequired, 20);
    assert.equal(insumos.recipeBatches, 2);
    assert.equal(insumos.estimatedActiveMinutes, 60);
    assert.equal(insumos.estimatedPassiveMinutes, 120);
    assert.equal(insumos.plannedDate, "2026-12-18");
    assert.equal(insumos.dueAt, "2026-12-20T16:00:00.000Z");
    assert.equal(insumos.priorityScore, 50);
    assert.ok(insumos.groupingKey);
    assert.deepEqual(insumos.warnings, []);

    const manuals = demands.filter(
      (d) => d.mode === "manual_sem_ficha");
    assert.equal(manuals.length, 2);
    const personalizado = manuals.find(
      (d) => d.itemKind === "personalizado")!;
    assert.equal(personalizado.recipeBatches, null);
    assert.equal(personalizado.recipeId, null);
    assert.equal(personalizado.groupingKey, null);
    assert.ok(personalizado.warnings.includes("sem_ficha"));
    assert.equal(personalizado.customization,
      "Nome da aniversariante em dourado");
    const adicional = manuals.find(
      (d) => d.itemKind === "adicional")!;
    assert.equal(adicional.parentSalesOrderItemId,
      insumos.salesOrderItemId);
    assert.equal(byMode.has("revenda"), false);

    // Reserva continua sendo só a da encomenda (400 g), sem
    // segunda reserva da produção.
    const ingredient = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item;
    assert.equal(ingredient.qtyReserved, 400);

    // Retry do pagamento, retry da confirmação e sincronização
    // repetida não duplicam demanda nem evento de geração.
    const retry = await pay(order, order.depositRequiredAmount,
      paymentKey);
    assert.equal(retry.replayed, true);
    const retryTransition = await transitionSalesOrder(
      db, member, order.id, transition({ action: "confirmar" }),
      { now: T0 });
    assert.equal(retryTransition.replayed, true);
    const sync1 = await syncProductionDemands(
      db, member, { salesOrderId: order.id }, { now: T0 });
    assert.equal(sync1.sync.created, 0);
    const sync2 = await syncProductionDemands(
      db, member, {}, { now: T0 });
    assert.equal(sync2.sync.created, 0);
    assert.equal((await demandsOf(order.id)).length, 3);
    const detail = await getProductionDemand(
      db, viewer, insumos.id, { now: T0 });
    assert.equal(detail.events.filter(
      (e) => e.eventType === "gerada").length, 1);
    await rejects(syncProductionDemands(db, viewer, {}),
      "somente_leitura");
  });

test("sem data e sem controle: fila sem data, alerta e prioridade",
  async () => {
    const product = await saveProduct(db, owner, {
      name: "Doce sem ficha", status: "ativo",
      productType: "produzido", flavors: [],
      variants: [{ name: "Padrão", isActive: true,
        priceOverride: 80 }],
    });
    const order = await quickOrder(
      [catalogItem(product.variants[0].id, 3, "sem-ficha")],
      { scheduledStartAt: null });
    await transitionSalesOrder(db, admin, order.id, transition({
      action: "confirmar", waiveDeposit: true,
      reason: "cliente conhecido",
    }), { now: T0 });
    const demands = await demandsOf(order.id);
    assert.equal(demands.length, 1);
    const demand = demands[0];
    assert.equal(demand.mode, "sem_controle");
    assert.equal(demand.status, "pendente");
    assert.equal(demand.plannedDate, null);
    assert.equal(demand.dueAt, null);
    assert.equal(demand.priorityScore, 10);
    assert.ok(demand.warnings.includes("sem_data"));
    assert.ok(demand.warnings.includes("sem_controle"));

    await rejects(patchProductionDemandPriority(db, viewer,
      demand.id, parseOrThrow(productionDemandPatchSchema, {
        manualPriorityAdjustment: 20,
      })), "somente_leitura");
    const patched = await patchProductionDemandPriority(db, member,
      demand.id, parseOrThrow(productionDemandPatchSchema, {
        manualPriorityAdjustment: 20,
        expectedVersion: demand.version, reason: "cliente pediu",
      }), { now: T0 });
    assert.equal(patched.item.priorityEffective, 30);
    await rejects(patchProductionDemandPriority(db, member,
      demand.id, parseOrThrow(productionDemandPatchSchema, {
        manualPriorityAdjustment: 5,
        expectedVersion: demand.version,
      })), "versao_desatualizada");
  });

test("falta de estoque vira alerta na demanda e some ao completar",
  async () => {
    const bolo = await makeProduced("falta", 0);
    const order = await quickOrder(
      [catalogItem(bolo.variantId, 10, "bolo-falta")]);
    await transitionSalesOrder(db, admin, order.id, transition({
      action: "confirmar", waiveDeposit: true,
      reason: "confirmar com falta conhecida",
      stockShortageMode: "sem_reserva",
    }), { now: T0 });
    let demands = await demandsOf(order.id);
    assert.equal(demands.length, 1);
    assert.ok(demands[0].warnings.includes("falta_estoque"));

    await entry(bolo.ingredientItemId, 500);
    await completeSalesOrderStock(db, member, order.id, {},
      { now: T0 });
    // Completar a reserva já atualiza o alerta da demanda.
    demands = await demandsOf(order.id);
    assert.equal(demands.length, 1);
    assert.equal(demands[0].warnings.includes("falta_estoque"),
      false);
  });

// ---------------------------------------------- edição e cancelamento
test("edição substitui revisão, remove item e não duplica",
  async () => {
    const bolo = await makeProduced("edicao", 5000);
    const order = await quickOrder([
      catalogItem(bolo.variantId, 10, "bolo"),
      { clientKey: "pers", itemKind: "personalizado",
        name: "Tema livre", description: "Tema a definir",
        quantity: 1, unitPrice: 100 },
    ]);
    const paid = await pay(order, order.totalAmount);
    const confirmed = paid.order;
    const boloItem = confirmed.items.find(
      (i: any) => i.itemKind === "catalogo");
    assert.equal((await demandsOf(order.id)).length, 2);

    const edited = await updateSalesOrder(db, admin, order.id,
      parseOrThrow(salesOrderSchema, {
        mode: "pedido_rapido", customerId,
        items: [{ clientKey: "bolo", id: boloItem.id,
          itemKind: "catalogo", productVariantId: bolo.variantId,
          quantity: 20, priceSource: "orcamento" }],
        scheduledStartAt: MONDAY,
        changeReason: "aumentou e tirou o personalizado",
        expectedVersion: confirmed.version,
      }), { now: T0 });
    assert.equal(edited.status, "confirmado");

    const current = await demandsOf(order.id);
    assert.equal(current.length, 1);
    assert.equal(current[0].demandRevision, 2);
    assert.equal(current[0].qtyRequired, 20);
    assert.equal(current[0].recipeBatches, 2);
    const all = await demandsOf(order.id, { onlyCurrent: false });
    assert.equal(all.length, 3);
    assert.equal(all.filter(
      (d) => d.status === "substituida").length, 1);
    assert.equal(all.filter(
      (d) => d.status === "cancelada").length, 1);
    const superseded = all.find((d) => d.status === "substituida")!;
    assert.equal(superseded.supersededById, current[0].id);

    const sync = await syncProductionDemands(
      db, member, { salesOrderId: order.id }, { now: T0 });
    assert.equal(sync.sync.created, 0);
    assert.equal((await demandsOf(order.id)).length, 1);
  });

test("cancelar cancela demanda aberta e preserva histórico",
  async () => {
    const bolo = await makeProduced("cancelamento", 1000);
    const order = await quickOrder(
      [catalogItem(bolo.variantId, 10, "bolo-cancel")]);
    await pay(order, order.depositRequiredAmount);
    assert.equal((await demandsOf(order.id)).length, 1);
    await transitionSalesOrder(db, admin, order.id, transition({
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "cliente desistiu",
    }), { now: T0 });
    assert.equal((await demandsOf(order.id)).length, 0);
    const all = await demandsOf(order.id, { onlyCurrent: false });
    assert.equal(all.length, 1);
    assert.equal(all[0].status, "cancelada");
    assert.equal(all[0].qtyCancelled, 10);
    const sync = await syncProductionDemands(
      db, member, { salesOrderId: order.id }, { now: T0 });
    assert.equal(sync.sync.created, 0);
    assert.equal(sync.sync.cancelled, 0);
  });

test("estorno do sinal cancela demanda e reconfirmar gera revisão",
  async () => {
    const bolo = await makeProduced("estorno", 1000);
    const order = await quickOrder(
      [catalogItem(bolo.variantId, 10, "bolo-estorno")]);
    const paid = await pay(order, order.depositRequiredAmount);
    assert.equal((await demandsOf(order.id)).length, 1);
    await registerSalesPayment(db, admin, order.id,
      parseOrThrow(salesPaymentSchema, {
        kind: "estorno", method: "pix",
        amount: order.depositRequiredAmount,
        reversalOfId: paid.payment.id,
        reversalReason: "pix devolvido",
        idempotencyKey: key("estorno"),
      }), null, { now: T0 });
    const reverted = await getSalesOrder(db, owner, order.id,
      { now: T0 });
    assert.equal(reverted.status, "aguardando_sinal");
    assert.equal((await demandsOf(order.id)).length, 0);

    await pay(order, order.depositRequiredAmount);
    const current = await demandsOf(order.id);
    assert.equal(current.length, 1);
    assert.equal(current[0].demandRevision, 2);
    assert.equal(current[0].status, "planejada");
  });

// ------------------------------------------- iniciar, pronto, entrega
test("iniciar reflete, produção conclui e pronto passa no gate",
  async () => {
    const bolo = await makeProduced("fluxo", 1000);
    const order = await quickOrder(
      [catalogItem(bolo.variantId, 10, "bolo-fluxo")]);
    const paid = await pay(order, order.totalAmount);
    await transitionSalesOrder(db, member, order.id,
      transition({ action: "iniciar_producao" }), { now: T0 });
    let demands = await demandsOf(order.id);
    assert.equal(demands[0].status, "em_producao");
    assert.equal(demands[0].startedAt, T0.toISOString());
    assert.equal(demands[0].startedUnknown, false);
    const plannedBefore = demands[0].plannedDate;

    const current = await getSalesOrder(db, owner, order.id,
      { now: T0 });
    await limitedEditSalesOrder(db, member, order.id,
      parseOrThrow(salesOrderLimitedEditSchema, {
        scheduledStartAt: "2026-12-28T17:00:00.000Z",
        expectedVersion: current.version,
      }), { now: T0 });
    demands = await demandsOf(order.id);
    assert.equal(demands[0].plannedDate, plannedBefore);
    assert.ok(demands[0].warnings
      .includes("data_alterada_apos_inicio"));
    void paid;

    // Gate da etapa 2: pronto manual sem produção concluída bloqueia.
    await rejects(transitionSalesOrder(db, member, order.id,
      transition({ action: "pronto" }), { now: T0 }),
    "producao_incompleta");
    await completeProductionForSalesOrder(db, member, order.id,
      { now: T0 });
    demands = await demandsOf(order.id);
    assert.equal(demands[0].status, "concluida");
    assert.equal(demands[0].qtyCompletedGood, 10);
    await transitionSalesOrder(db, member, order.id,
      transition({ action: "pronto" }), { now: T0 });
    await transitionSalesOrder(db, member, order.id,
      transition({ action: "entregar" }), { now: T0 });
    demands = await demandsOf(order.id, { onlyCurrent: false });
    assert.equal(demands.length, 1);
    assert.equal(demands[0].status, "concluida");
  });

// ------------------------------------------------------- backfill
test("backfill por estado, sem nova baixa e sem duplicar",
  async () => {
    const bolo = await makeProduced("backfill", 10000);
    const make = async () => {
      const order = await quickOrder(
        [catalogItem(bolo.variantId, 10, `bf-${++seq}`)]);
      await pay(order, order.totalAmount);
      return order;
    };
    const confirmado = await make();
    const emProducao = await make();
    await transitionSalesOrder(db, member, emProducao.id,
      transition({ action: "iniciar_producao" }), { now: T0 });
    const pronto = await make();
    await completeProductionForSalesOrder(db, member, pronto.id,
      { now: T0 });
    await transitionSalesOrder(db, member, pronto.id,
      transition({ action: "pronto" }), { now: T0 });
    const entregue = await make();
    await completeProductionForSalesOrder(db, member, entregue.id,
      { now: T0 });
    await transitionSalesOrder(db, member, entregue.id,
      transition({ action: "pronto" }), { now: T0 });
    await transitionSalesOrder(db, member, entregue.id,
      transition({ action: "entregar" }), { now: T0 });
    const cancelado = await make();
    await transitionSalesOrder(db, admin, cancelado.id,
      transition({
        action: "cancelar",
        cancellationReasonCode: "cliente_desistiu",
        reason: "desistiu",
      }), { now: T0 });
    const aguardando = await quickOrder(
      [catalogItem(bolo.variantId, 10, "bf-aguardando")]);

    const reservedBefore = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item.qtyReserved;
    // Simula encomendas anteriores à Fase 6: apaga as demandas
    // geradas e roda o backfill pela sincronização.
    const ids = [confirmado.id, emProducao.id, pronto.id,
      entregue.id, cancelado.id, aguardando.id];
    const idList = ids.map((i) => `'${i}'`).join(",");
    await db.adminExec(`
      alter table public.production_events
        disable trigger production_events_immutable;
      create temp table tmp_prod_orders as
        select distinct production_order_id as id
        from public.production_order_allocations
        where sales_order_id in (${idList});
      delete from public.production_events
       where demand_id in (select id from public.production_demands
         where sales_order_id in (${idList}))
          or production_order_id in (select id from tmp_prod_orders);
      alter table public.production_material_consumptions
        disable trigger production_consumptions_immutable;
      alter table public.production_outputs
        disable trigger production_outputs_no_delete;
      delete from public.production_material_consumptions
       where production_order_id in (select id from tmp_prod_orders);
      delete from public.production_outputs
       where production_order_id in (select id from tmp_prod_orders);
      delete from public.production_material_requirements
       where production_order_id in (select id from tmp_prod_orders);
      alter table public.production_material_consumptions
        enable trigger production_consumptions_immutable;
      alter table public.production_outputs
        enable trigger production_outputs_no_delete;
      delete from public.production_steps
       where production_order_id in (select id from tmp_prod_orders);
      delete from public.production_order_allocations
       where sales_order_id in (${idList});
      delete from public.production_orders
       where id in (select id from tmp_prod_orders);
      delete from public.production_demands
       where sales_order_id in (${idList});
      drop table tmp_prod_orders;
      alter table public.production_events
        enable trigger production_events_immutable;
    `);
    const sync = await syncProductionDemands(db, member, {},
      { now: T0 });
    assert.ok(sync.sync.created >= 4);

    const dConfirmado = await demandsOf(confirmado.id);
    assert.equal(dConfirmado[0].status, "planejada");
    const dEmProducao = await demandsOf(emProducao.id);
    assert.equal(dEmProducao[0].status, "em_producao");
    assert.equal(dEmProducao[0].startedAt, null);
    assert.equal(dEmProducao[0].startedUnknown, true);
    const dPronto = await demandsOf(pronto.id);
    assert.equal(dPronto[0].status, "concluida");
    const dEntregue = await demandsOf(entregue.id);
    assert.equal(dEntregue[0].status, "concluida");
    assert.equal((await demandsOf(cancelado.id,
      { onlyCurrent: false })).length, 0);
    assert.equal((await demandsOf(aguardando.id)).length, 0);

    // Backfill não movimenta estoque.
    const reservedAfter = (await getStockItemDetail(
      db, owner, bolo.ingredientItemId)).item.qtyReserved;
    assert.equal(reservedAfter, reservedBefore);

    const again = await syncProductionDemands(db, member, {},
      { now: T0 });
    assert.equal(again.sync.created, 0);
  });

// ------------------------------------------ calendário e capacidade
test("calendário fechado reagenda e capacidade mostra carga",
  async () => {
    const bolo = await makeProduced("calendario", 1000);
    const order = await quickOrder(
      [catalogItem(bolo.variantId, 20, "bolo-calendario")]);
    await pay(order, order.depositRequiredAmount);
    let demands = await demandsOf(order.id);
    assert.equal(demands[0].plannedDate, "2026-12-18");

    const closed = await saveProductionCapacityDay(db, admin,
      parseOrThrow(productionCapacityDaySchema, {
        capacityDate: "2026-12-18", isOpen: false,
        reason: "folga da equipe",
      }), { now: T0 });
    demands = await demandsOf(order.id);
    assert.equal(demands[0].plannedDate, "2026-12-17");

    const overview = await getProductionCapacityOverview(db, viewer,
      parseOrThrow(productionCapacityQuerySchema, {
        from: "2026-12-17", to: "2026-12-21",
      }));
    const byDate = new Map(overview.days.map((d) => [d.date, d]));
    assert.equal(byDate.get("2026-12-18")!.isOpen, false);
    assert.equal(byDate.get("2026-12-18")!.capacityMinutes, 0);
    assert.equal(byDate.get("2026-12-19")!.isWorkingDay, false);
    assert.equal(byDate.get("2026-12-21")!.capacityMinutes, 480);
    assert.ok(byDate.get("2026-12-17")!.loadMinutes >= 60);
    assert.equal(byDate.get("2026-12-17")!.capacityConfigured,
      true);

    await deleteProductionCapacityDay(db, admin, closed.item.id,
      { now: T0 });
    demands = await demandsOf(order.id);
    assert.equal(demands[0].plannedDate, "2026-12-18");

    // Antecedência maior reagenda as demandas vigentes.
    await saveProductionSettings(db, admin,
      settingsInput({ leadTimeHours: 96, deliveryBufferMinutes: 0 }),
      { now: T0 });
    demands = await demandsOf(order.id);
    assert.equal(demands[0].plannedDate, "2026-12-17");
    await saveProductionSettings(db, admin, settingsInput(),
      { now: T0 });
    demands = await demandsOf(order.id);
    assert.equal(demands[0].plannedDate, "2026-12-18");
  });

// ------------------------------------------------------------ RLS
test("RLS: duas empresas, papéis e histórico imutável", async () => {
  const queueA = await listProductionDemands(db, owner,
    parseOrThrow(productionDemandsQuerySchema, {
      onlyOpen: true, pageSize: 5,
    }), { now: T0 });
  assert.ok(queueA.total > 0);
  assert.ok(queueA.summary.open > 0);
  const queueB = await listProductionDemands(db, ctxB,
    parseOrThrow(productionDemandsQuerySchema, {}), { now: T0 });
  assert.equal(queueB.total, 0);
  const someDemand = queueA.items[0];
  await rejects(getProductionDemand(db, ctxB, someDemand.id),
    "nao_encontrado");
  const syncB = await syncProductionDemands(db, ctxB, {},
    { now: T0 });
  assert.equal(syncB.sync.created, 0);
  assert.equal(syncB.sync.ordersProcessed, 0);

  // SQL direto sob RLS: viewer não insere, empresa B não escreve
  // na A, histórico não se apaga nem se reescreve.
  await assert.rejects(db.queryAs(viewerA,
    `insert into public.production_demands(
       company_id, origin, generation_key, mode, name_snapshot,
       qty_required)
     values ($1,'manual_estoque','manual-viewer-1',
       'manual_sem_ficha','X',1)`, [A]));
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.production_demands(
       company_id, origin, generation_key, mode, name_snapshot,
       qty_required)
     values ($1,'manual_estoque','manual-cruzado-1',
       'manual_sem_ficha','X',1)`, [A]));
  await assert.rejects(db.queryAs(ownerA,
    `delete from public.production_demands where id=$1`,
    [someDemand.id]));
  await assert.rejects(db.queryAs(ownerA,
    `update public.production_events set reason='x'
     where demand_id=$1`, [someDemand.id]));
  // Member não altera configuração: RLS barra (0 linhas afetadas).
  const memberUpdate = await db.queryAs(memberA,
    `update public.company_production_settings
     set lead_time_hours=1 where company_id=$1
     returning company_id`, [A]);
  assert.equal(memberUpdate.rows.length, 0);
  // FK composta: modelo da empresa B apontando receita da A falha.
  const recipeA = (await db.adminQuery(
    `select id from public.recipes where company_id=$1 limit 1`,
    [A])).rows[0] as any;
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.production_checklist_templates(
       company_id, name, recipe_id) values ($1,'Cruzado',$2)`,
    [B, recipeA.id]));
  // Demanda encerrada não é reescrita nem por SQL direto.
  const cancelled = (await db.adminQuery(
    `select id, version from public.production_demands
     where company_id=$1 and status='cancelada' limit 1`,
    [A])).rows[0] as any;
  assert.ok(cancelled);
  await assert.rejects(db.queryAs(ownerA,
    `update public.production_demands
     set status='pendente', is_current=true, version=$2
     where id=$1`, [cancelled.id, cancelled.version + 1]));
});
