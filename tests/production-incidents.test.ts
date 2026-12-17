import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveProduct, saveSupplier, saveSupplierItem,
} from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import {
  getStockItemDetail, postStockOperation, updateStockPolicy,
} from "../lib/repositories/stock";
import {
  savePurchaseOrder, transitionPurchaseOrder,
} from "../lib/repositories/purchases";
import {
  createSalesOrder, transitionSalesOrder,
} from "../lib/repositories/sales";
import { registerSalesPayment }
  from "../lib/repositories/sales-payments";
import {
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  listProductionDemands, saveProductionSettings,
} from "../lib/repositories/production";
import {
  actionProductionOrder, actionProductionStep,
  createProductionManualOrder, createProductionOrders,
  getProductionManualOptions, getProductionOrder,
} from "../lib/repositories/production-orders";
import {
  actionProductionShoppingList, completeProductionReservation,
  createProductionShoppingList, getProductionMaterials,
  getProductionOrderMaterials, getProductionShoppingList,
  postProductionOutputToStock, reverseProductionConsumption,
  reverseProductionOutput,
} from "../lib/repositories/production-materials";
import {
  customerSchema, parseOrThrow, productionCompleteReservationSchema,
  productionDemandsQuerySchema, productionManualOrderSchema,
  productionOrderActionSchema, productionOrderCreateSchema,
  productionPostOutputSchema, productionReverseMaterialSchema,
  productionSettingsSchema, productionShoppingListActionSchema,
  productionShoppingListCreateSchema, productionStepActionSchema,
  salesOrderSchema, salesPaymentSchema, salesTransitionSchema,
} from "../lib/validation";
import {
  productionLossPct, productionOutputBalance,
} from "../lib/domain/production";
import {
  createProductionIncident, dispositionProductionOrder,
  getProductionReports, listProductionIncidents,
  resolveProductionIncident, syncProductionNotifications,
} from "../lib/repositories/production-incidents";
import { listNotifications }
  from "../lib/repositories/sales-notifications";
import { patchProductionOrder }
  from "../lib/repositories/production-orders";
import {
  productionDispositionSchema, productionIncidentCreateSchema,
  productionIncidentResolveSchema, productionIncidentsQuerySchema,
  productionOrderPatchSchema, productionReportsQuerySchema,
} from "../lib/validation";

// Fase 6, etapa 4 — perdas, retrabalho, disposição de WIP,
// notificações internas deduplicadas, relatórios operacionais,
// histórico completo, idempotência e RLS/papéis.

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
const T0 = new Date("2026-12-16T15:00:00.000Z");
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
async function entry(itemId: string, qty: number, unitCost = 0.05) {
  return postStockOperation(db, member, {
    operationKind: "entrada_manual",
    idempotencyKey: key("entrada"), reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty, unitCode: "g", unitCost }],
  });
}
async function balance(itemId: string) {
  return (await getStockItemDetail(db, owner, itemId)).item;
}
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
    purpose: "final", prepMinutes: 30, ovenMinutes: 40,
    restMinutes: 20, packagingCost: 0, gasCost: 0, energyCost: 0,
    laborMinutes: 10, laborRate: 0, markupPct: 99,
    confirmPackagingDuplicate: false,
    name: `Ficha ${name}`, yieldQty: 10, yieldUnitCode: "un",
    sections: [
      { kind: "massa", title: "Massa", instructions: "Misturar.",
        items: [{ type: "ingrediente",
          ingredientId: ingredient.id, qty: 200, unitCode: "g" }] },
      { kind: "montagem", title: "Montagem",
        instructions: "Montar.", items: [] },
    ],
  } as any);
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
  const variantItemId = await stockItemOf(
    "product_variant_id", variantId);
  return { variantId, variantItemId, ingredientItemId,
    recipeId: recipe.id };
}
const catalogItem = (variantId: string, quantity: number) => ({
  clientKey: `item-${variantId}-${++seq}`, itemKind: "catalogo",
  productVariantId: variantId, quantity,
});
async function confirmedOrder(items: any[]) {
  const order = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId, items,
      scheduledStartAt: MONDAY,
    }), { now: T0 });
  await registerSalesPayment(db, member, order.id,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", amount: order.totalAmount,
      idempotencyKey: key("sinal"),
    }), null, { now: T0 });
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
async function startAndSteps(orderId: string, now = T0) {
  await actionProductionOrder(db, member, orderId,
    actionInput({ action: "iniciar", acknowledgeShortage: true }),
    { now });
  return completeSteps(orderId, now);
}
const materialOf = (detail: any) => detail.materials.items[0];

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-ocorrencias'),
      ('${B}','Empresa B','empresa-b-ocorrencias');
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
      name: "Maria Ocorrências",
      contacts: [{ kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true }],
    }));
  customerId = customer.id;
  await saveProductionSettings(db, admin,
    parseOrThrow(productionSettingsSchema, {
      workingDays: [1, 2, 3, 4, 5], dailyCapacityMinutes: 480,
      defaultStartTime: "08:00", defaultEndTime: "18:00",
      leadTimeHours: 24, generationHorizonDays: 30,
      groupingWindowDays: 1, groupingMode: "sugestao",
      batchIncrement: "exato", surplusDestination: "nao_gerar",
      deliveryBufferMinutes: 60, requireChecklist: true,
      shortageCompletionAdminOnly: true,
    }), { now: T0 });
});
after(async () => { await db.close(); });


const incidentInput = (extra: any) => parseOrThrow(
  productionIncidentCreateSchema, {
    idempotencyKey: key("ocorrencia"), ...extra,
  });
const dispositionInput = (extra: any) => parseOrThrow(
  productionDispositionSchema, {
    idempotencyKey: key("disposicao"), ...extra,
  });
async function notificationsOfType(type: string) {
  const list = await listNotifications(db, owner,
    { page: 1, pageSize: 100 }, { now: T0 });
  return list.items.filter((n: any) => n.type === type);
}

test("domínio: saída fecha e percentual de perda sem inventar", () => {
  assert.equal(productionOutputBalance({
    qtyPlanned: 20, qtyGood: 15, qtyLost: 3, qtyRework: 2,
  }).closes, true);
  assert.equal(productionOutputBalance({
    qtyPlanned: 20, qtyGood: 15, qtyLost: 3,
  }).missing.toString(), "2");
  assert.equal(productionLossPct({ qtyGood: 15, qtyLost: 5 }), 25);
  assert.equal(productionLossPct({ qtyGood: 0, qtyLost: 0 }), null);
});

test("perda na conclusão vira ocorrência e complementar completa",
  async () => {
    const bolo = await makeProduced("perda-complementar", 10000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    const ready = await startAndSteps(orderId);
    const concluded = await actionProductionOrder(
      db, member, orderId, actionInput({
        action: "concluir", idempotencyKey: key("concluir-perda"),
        allocations: [{ allocationId: ready.allocations[0].id,
          qtyGood: 15, qtyLost: 5 }],
        reason: "cinco unidades queimaram",
      }), { now: at(30) }) as any;
    assert.equal(concluded.item.status, "concluida");
    assert.equal(concluded.incidents.length, 1);
    assert.equal(concluded.incidents[0].kind, "perda_produto");
    assert.equal(concluded.incidents[0].qty, 5);
    let [currentDemand] = await demandsOf(sales.id);
    assert.equal(currentDemand.status, "parcialmente_concluida");
    assert.equal(currentDemand.qtyRemainingToAllocate, 5);
    // Pronto bloqueado: quantidade boa insuficiente.
    await rejects(transitionSalesOrder(db, member, sales.id,
      transition({ action: "pronto" }), { now: at(31) }),
    "producao_incompleta");

    const incidentKey = key("complementar");
    const incident = await createProductionIncident(
      db, member, orderId, incidentInput({
        idempotencyKey: incidentKey, kind: "perda_produto",
        qty: 5, createOrder: true,
        reason: "refazer as cinco queimadas",
      }), { now: at(32) });
    assert.ok(incident.generatedOrder);
    const replay = await createProductionIncident(
      db, member, orderId, incidentInput({
        idempotencyKey: incidentKey, kind: "perda_produto",
        qty: 5, createOrder: true,
        reason: "refazer as cinco queimadas",
      }), { now: at(33) });
    assert.equal(replay.replayed, true);
    assert.equal(replay.generatedOrder?.id,
      incident.generatedOrder!.id);
    await rejects(createProductionIncident(db, member, orderId,
      incidentInput({
        idempotencyKey: incidentKey, kind: "perda_produto",
        qty: 4, createOrder: true, reason: "outro conteúdo",
      }), { now: at(33) }), "chave_idempotencia_reutilizada");

    const childId = incident.generatedOrder!.id;
    const childReady = await startAndSteps(childId, at(40));
    assert.equal(childReady.parentOrder?.id, orderId);
    const childDone = await actionProductionOrder(
      db, member, childId, actionInput({
        action: "concluir",
        allocations: [{ allocationId: childReady.allocations[0].id,
          qtyGood: 5 }],
      }), { now: at(50) }) as any;
    // Material extra da complementar identificado, sem repetir a
    // reserva já consumida pela mãe (400 g) — extra de 100 g.
    assert.ok(childDone.materialConsumptions.some(
      (c: any) => c.consumptionKind === "extra_perda"
        && c.source === "estoque_livre" && c.qty === 100));
    [currentDemand] = await demandsOf(sales.id);
    assert.equal(currentDemand.status, "concluida");
    assert.equal(currentDemand.qtyCompletedGood, 20);
    const before = (await balance(bolo.ingredientItemId)).qtyOnHand;
    assert.equal(before, 9500);
    await transitionSalesOrder(db, member, sales.id,
      transition({ action: "pronto" }), { now: at(60) });
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      before);
  });

test("retrabalho corrigir e refazer geram ordem filha rastreável",
  async () => {
    const bolo = await makeProduced("retrabalho", 10000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    await actionProductionOrder(db, member, orderId,
      actionInput({ action: "iniciar" }), { now: T0 });
    // Member não autoriza retrabalho com ordem filha.
    await rejects(createProductionIncident(db, member, orderId,
      incidentInput({
        kind: "retrabalho", qty: 2, createOrder: true,
        reworkMode: "corrigir", reason: "decoracao torta",
      }), { now: at(5) }), "requer_administrador");
    const incident = await createProductionIncident(
      db, admin, orderId, incidentInput({
        kind: "retrabalho", qty: 2, createOrder: true,
        reworkMode: "corrigir", reason: "decoracao torta",
      }), { now: at(6) });
    const childId = incident.generatedOrder!.id;
    const mother = await getProductionOrder(db, owner, orderId,
      { now: at(7) }) as any;
    assert.equal(mother.allocations[0].qtyLost, 2);
    assert.equal(mother.childOrders.length, 1);
    assert.ok(mother.outputs.some(
      (o: any) => o.destination === "retrabalho" && o.qtyLost === 2));
    const motherReady = await completeSteps(orderId, at(10));
    await actionProductionOrder(db, member, orderId,
      actionInput({
        action: "concluir",
        allocations: [{ allocationId: motherReady.allocations[0].id,
          qtyGood: 8 }],
      }), { now: at(20) });
    const childReady = await startAndSteps(childId, at(25));
    assert.equal(childReady.item.kind, "retrabalho");
    assert.equal(childReady.item.mode, "manual_sem_ficha");
    assert.equal(childReady.materials.items.length, 0);
    await actionProductionOrder(db, member, childId,
      actionInput({
        action: "concluir",
        allocations: [{ allocationId: childReady.allocations[0].id,
          qtyGood: 2 }],
      }), { now: at(30) });
    const [doneDemand] = await demandsOf(sales.id);
    assert.equal(doneDemand.status, "concluida");
    assert.equal(doneDemand.qtyCompletedGood, 10);

    // Refazer: ficha e material extra identificado como retrabalho.
    const sales2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand2] = await demandsOf(sales2.id);
    const created2 = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand2.id }] }),
      { now: T0 });
    const order2Id = created2.items[0].item.id;
    await actionProductionOrder(db, member, order2Id,
      actionInput({ action: "iniciar" }), { now: T0 });
    const incident2 = await createProductionIncident(
      db, admin, order2Id, incidentInput({
        kind: "retrabalho", qty: 5, createOrder: true,
        reworkMode: "refazer", reason: "massa crua, refazer",
      }), { now: at(6) });
    const ready2 = await completeSteps(order2Id, at(10));
    await actionProductionOrder(db, member, order2Id,
      actionInput({
        action: "concluir",
        allocations: [{ allocationId: ready2.allocations[0].id,
          qtyGood: 5 }],
      }), { now: at(20) });
    const child2Ready = await startAndSteps(
      incident2.generatedOrder!.id, at(25));
    const child2Done = await actionProductionOrder(
      db, member, incident2.generatedOrder!.id, actionInput({
        action: "concluir",
        allocations: [{ allocationId: child2Ready.allocations[0].id,
          qtyGood: 5 }],
      }), { now: at(30) }) as any;
    assert.ok(child2Done.materialConsumptions.some(
      (c: any) => c.consumptionKind === "retrabalho"
        && c.qty === 100));
    const [doneDemand2] = await demandsOf(sales2.id);
    assert.equal(doneDemand2.status, "concluida");
  });

test("perda de material extra, ocorrência aberta, bloqueio e resolução",
  async () => {
    const bolo = await makeProduced("ocorrencias", 10000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    await actionProductionOrder(db, member, orderId,
      actionInput({ action: "iniciar" }), { now: T0 });
    const before = (await balance(bolo.ingredientItemId)).qtyOnHand;
    await rejects(createProductionIncident(db, member, orderId,
      incidentInput({
        kind: "perda_material", qty: 50, unitCode: "g",
        consumeExtraMaterial: true,
        extraMaterials: [{ stockItemId: bolo.ingredientItemId,
          qty: 50 }],
        reason: "derramou na bancada",
      }), { now: at(5) }), "requer_administrador");
    const loss = await createProductionIncident(
      db, admin, orderId, incidentInput({
        kind: "perda_material", qty: 50, unitCode: "g",
        consumeExtraMaterial: true,
        extraMaterials: [{ stockItemId: bolo.ingredientItemId,
          qty: 50 }],
        reason: "derramou na bancada",
      }), { now: at(6) });
    assert.ok(loss.item.stockOperationId);
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      before - 50);
    const detail = await getProductionOrder(db, owner, orderId,
      { now: at(7) }) as any;
    assert.ok(detail.materialConsumptions.some(
      (c: any) => c.consumptionKind === "extra_perda"
        && c.qty === 50));

    const equipment = await createProductionIncident(
      db, member, orderId, incidentInput({
        kind: "equipamento", blockOrder: true,
        reason: "forno desligou",
      }), { now: at(8) });
    assert.equal(equipment.item.status, "aberta");
    let current = await getProductionOrder(db, owner, orderId,
      { now: at(9) }) as any;
    assert.equal(current.item.status, "bloqueada");
    assert.ok((await notificationsOfType("producao_bloqueada"))
      .some((n: any) => n.productionOrderId === orderId));
    const resolved = await resolveProductionIncident(
      db, member, equipment.item.id,
      parseOrThrow(productionIncidentResolveSchema,
        { reason: "forno religado e testado" }), { now: at(10) });
    assert.equal(resolved.item.status, "resolvida");
    await rejects(resolveProductionIncident(db, member,
      equipment.item.id,
      parseOrThrow(productionIncidentResolveSchema,
        { reason: "de novo" }), { now: at(11) }),
    "ocorrencia_encerrada");
    // Desbloquear continua decisão explícita na ordem.
    current = await actionProductionOrder(db, member, orderId,
      actionInput({ action: "desbloquear" }), { now: at(12) }) as any;
    assert.equal(current.item.status, "em_andamento");
    const list = await listProductionIncidents(db, viewer,
      parseOrThrow(productionIncidentsQuerySchema,
        { productionOrderId: orderId, pageSize: 50 }),
      { now: at(13) });
    assert.equal(list.total, 2);
  });

test("cancelar depois de iniciar: disposição mista estoque/perda",
  async () => {
    const bolo = await makeProduced("disposicao", 10000);
    await updateStockPolicy(db, owner, bolo.variantItemId, {
      trackStock: true,
    });
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    const ready = await startAndSteps(orderId);
    await actionProductionOrder(db, member, orderId,
      actionInput({
        action: "concluir_parcial",
        allocations: [{ allocationId: ready.allocations[0].id,
          qtyGood: 4 }],
      }), { now: at(20) });
    const ingredientBefore =
      (await balance(bolo.ingredientItemId)).qtyOnHand;
    await transitionSalesOrder(db, admin, sales.id, transition({
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "desistiu depois de iniciar",
    }), { now: at(30) });
    let detail = await getProductionOrder(db, owner, orderId,
      { now: at(31) }) as any;
    assert.equal(detail.item.status, "bloqueada");
    assert.equal(detail.item.dispositionStatus, "pendente");
    assert.equal(detail.disposition.totalToDispose, 10);
    assert.equal(detail.disposition.qtyGoodAlready, 4);
    assert.equal(detail.disposition.qtyWip, 6);
    assert.equal(detail.disposition.materialConsumedQty, 80);
    assert.ok((await notificationsOfType(
      "producao_disposicao_pendente"))
      .some((n: any) => n.productionOrderId === orderId));
    // Member não dispõe; exceder o WIP também não.
    await rejects(dispositionProductionOrder(db, member, orderId,
      dispositionInput({ reason: "aproveitar", qtyToStock: 6,
        qtyLost: 4 }), { now: at(32) }),
    "requer_administrador");
    await rejects(dispositionProductionOrder(db, admin, orderId,
      dispositionInput({ reason: "aproveitar", qtyToStock: 11 }),
      { now: at(32) }), "disposicao_excede_wip");
    // Parcial: fica pendente com o restante explícito.
    const partial = await dispositionProductionOrder(
      db, admin, orderId, dispositionInput({
        reason: "seis aproveitaveis para estoque", qtyToStock: 6,
      }), { now: at(33) });
    assert.equal(partial.context.remainingToDispose, 4);
    assert.equal(partial.context.dispositionStatus, "parcial");
    assert.equal((await balance(bolo.variantItemId)).qtyOnHand, 6);
    const done = await dispositionProductionOrder(
      db, admin, orderId, dispositionInput({
        reason: "restante descartado", qtyLost: 4,
      }), { now: at(34) });
    assert.equal(done.context.remainingToDispose, 0);
    assert.equal(done.context.dispositionStatus, "registrada");
    detail = await getProductionOrder(db, owner, orderId,
      { now: at(35) }) as any;
    assert.equal(detail.item.status, "cancelada");
    assert.equal(detail.incidents.filter(
      (i: any) => i.kind === "disposicao_wip").length, 2);
    assert.ok(detail.outputs.some(
      (o: any) => o.destination === "estoque"
        && o.status === "em_estoque" && o.qtyGood === 6));
    assert.ok(detail.outputs.some(
      (o: any) => o.destination === "perda" && o.qtyLost === 4));
    // Material consumido não voltou por cancelamento/disposição.
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      ingredientBefore);
    assert.ok(!(await notificationsOfType(
      "producao_disposicao_pendente"))
      .some((n: any) => n.productionOrderId === orderId));
  });

test("disposição para retrabalho e outra demanda; cancelar ordem iniciada",
  async () => {
    const bolo = await makeProduced("disposicao-filhas", 20000);
    await updateStockPolicy(db, owner, bolo.variantItemId, {
      trackStock: true,
    });
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    await actionProductionOrder(db, member, orderId,
      actionInput({ action: "iniciar" }), { now: T0 });
    await transitionSalesOrder(db, admin, sales.id, transition({
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "cancelou com WIP",
    }), { now: at(10) });
    const disposed = await dispositionProductionOrder(
      db, admin, orderId, dispositionInput({
        reason: "retrabalhar metade e descartar metade",
        qtyRework: 5, qtyLost: 5, reworkMode: "corrigir",
      }), { now: at(11) });
    assert.equal(disposed.generatedOrders.length, 1);
    assert.equal(disposed.generatedOrders[0].kind, "retrabalho");
    const childReady = await startAndSteps(
      disposed.generatedOrders[0].id, at(20));
    await actionProductionOrder(db, member,
      disposed.generatedOrders[0].id, actionInput({
        action: "concluir",
        allocations: [{ allocationId: childReady.allocations[0].id,
          qtyGood: 5 }],
      }), { now: at(30) });
    // Retrabalho de demanda cancelada entra como produto acabado.
    assert.equal((await balance(bolo.variantItemId)).qtyOnHand, 5);

    // Outra demanda aproveita o produto já produzido.
    const salesA = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const salesB = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demandA] = await demandsOf(salesA.id);
    const [demandB] = await demandsOf(salesB.id);
    const createdA = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demandA.id }] }),
      { now: T0 });
    await actionProductionOrder(db, member,
      createdA.items[0].item.id,
      actionInput({ action: "iniciar" }), { now: T0 });
    await transitionSalesOrder(db, admin, salesA.id, transition({
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "cancelou A",
    }), { now: at(10) });
    const reused = await dispositionProductionOrder(
      db, admin, createdA.items[0].item.id, dispositionInput({
        reason: "aproveitar na encomenda B",
        qtyOtherDemand: 10, targetDemandId: demandB.id,
      }), { now: at(11) });
    const reuseReady = await startAndSteps(
      reused.generatedOrders[0].id, at(20));
    await actionProductionOrder(db, member,
      reused.generatedOrders[0].id, actionInput({
        action: "concluir",
        allocations: [{ allocationId: reuseReady.allocations[0].id,
          qtyGood: 10 }],
      }), { now: at(30) });
    const [doneB] = await demandsOf(salesB.id);
    assert.equal(doneB.status, "concluida");

    // Cancelar a própria ordem iniciada com disposição na ação.
    const salesC = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demandC] = await demandsOf(salesC.id);
    const createdC = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demandC.id }] }),
      { now: T0 });
    await actionProductionOrder(db, member,
      createdC.items[0].item.id,
      actionInput({ action: "iniciar" }), { now: T0 });
    const cancelled = await actionProductionOrder(
      db, admin, createdC.items[0].item.id, actionInput({
        action: "cancelar", reason: "parar e descartar o WIP",
        disposition: "perda",
      }), { now: at(15) }) as any;
    assert.equal(cancelled.item.status, "cancelada");
    assert.equal(cancelled.item.dispositionStatus, "registrada");
    assert.equal(cancelled.disposition.remainingToDispose, 0);
  });

test("notificações deduplicadas: atraso, responsável, falta, capacidade",
  async () => {
    const bolo = await makeProduced("notificacoes", 100);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: demand.id }],
        plannedDate: "2026-12-15",
      }), { now: T0 });
    const orderId = created.items[0].item.id;
    const first = await syncProductionNotifications(db, member,
      { now: T0 });
    assert.ok(first.active > 0);
    await syncProductionNotifications(db, member, { now: T0 });
    for (const type of ["producao_atrasada",
      "producao_sem_responsavel", "producao_falta_material"]) {
      const rows = (await notificationsOfType(type))
        .filter((n: any) => n.productionOrderId === orderId);
      assert.equal(rows.length, 1, type);
    }
    // Atribuir responsável resolve só essa condição.
    await patchProductionOrder(db, member, orderId,
      parseOrThrow(productionOrderPatchSchema,
        { assigneeUserId: memberA }), { now: T0 });
    await syncProductionNotifications(db, member, { now: T0 });
    assert.ok(!(await notificationsOfType(
      "producao_sem_responsavel"))
      .some((n: any) => n.productionOrderId === orderId));
    // Capacidade excedida por data, sem inventar percentual.
    await saveProductionSettings(db, admin,
      parseOrThrow(productionSettingsSchema, {
        workingDays: [1, 2, 3, 4, 5, 6, 7],
        dailyCapacityMinutes: 10,
        defaultStartTime: "08:00", defaultEndTime: "18:00",
        leadTimeHours: 24, generationHorizonDays: 30,
        groupingWindowDays: 1, groupingMode: "sugestao",
        batchIncrement: "exato", surplusDestination: "nao_gerar",
        deliveryBufferMinutes: 60, requireChecklist: true,
        shortageCompletionAdminOnly: true,
      }), { now: T0 });
    const sales2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const [demand2] = await demandsOf(sales2.id);
    await createProductionOrders(db, member, createInput({
      allocations: [{ demandId: demand2.id }],
      plannedDate: "2026-12-17", assigneeUserId: memberA,
    }), { now: T0 });
    await syncProductionNotifications(db, member, { now: T0 });
    assert.ok((await notificationsOfType(
      "producao_capacidade_excedida")).length >= 1);
    await saveProductionSettings(db, admin,
      parseOrThrow(productionSettingsSchema, {
        workingDays: [1, 2, 3, 4, 5], dailyCapacityMinutes: 480,
        defaultStartTime: "08:00", defaultEndTime: "18:00",
        leadTimeHours: 24, generationHorizonDays: 30,
        groupingWindowDays: 1, groupingMode: "sugestao",
        batchIncrement: "exato", surplusDestination: "nao_gerar",
        deliveryBufferMinutes: 60, requireChecklist: true,
        shortageCompletionAdminOnly: true,
      }), { now: T0 });
    // Viewer não dispara sincronização.
    await rejects(syncProductionNotifications(db, viewer,
      { now: T0 }), "somente_leitura");
  });

test("relatório operacional e histórico completo", async () => {
  const report = await getProductionReports(db, viewer,
    parseOrThrow(productionReportsQuerySchema,
      { from: "2026-12-16", to: "2026-12-16" }), { now: T0 });
  assert.equal(report.period.today, "2026-12-16");
  assert.ok(report.summary.completedOrders >= 1);
  assert.ok(report.summary.qtyLost > 0);
  assert.ok(report.summary.lossPct !== null);
  assert.ok(report.losses.length >= 1);
  assert.ok(report.days.length === 1);
  assert.ok(report.byAssignee.length >= 1);
  assert.ok(report.incidentsByKind.perda_produto.total >= 1);
  await rejects(getProductionReports(db, viewer,
    parseOrThrow(productionReportsQuerySchema,
      { from: "2026-01-01", to: "2026-12-16" }), { now: T0 }),
  "periodo_invalido");
});

test("RLS e papéis: outra empresa e viewer não escrevem", async () => {
  const bolo = await makeProduced("rls-ocorrencias", 10000);
  const sales = await confirmedOrder(
    [catalogItem(bolo.variantId, 10)]);
  const [demand] = await demandsOf(sales.id);
  const created = await createProductionOrders(db, member,
    createInput({ allocations: [{ demandId: demand.id }] }),
    { now: T0 });
  const orderId = created.items[0].item.id;
  await rejects(createProductionIncident(db, viewer, orderId,
    incidentInput({ kind: "outro", reason: "teste viewer" }),
    { now: T0 }), "somente_leitura");
  await rejects(createProductionIncident(db, ctxB, orderId,
    incidentInput({ kind: "outro", reason: "teste outra empresa" }),
    { now: T0 }), "nao_encontrado");
  await rejects(dispositionProductionOrder(db, ctxB, orderId,
    dispositionInput({ reason: "teste", qtyLost: 1 }),
    { now: T0 }), "nao_encontrado");
  const incident = await createProductionIncident(
    db, member, orderId, incidentInput({
      kind: "atraso", reason: "entrega do insumo atrasou",
    }), { now: T0 });
  // SQL direto sob RLS: empresa B não lê nem resolve; histórico
  // não se exclui nem se reescreve.
  const asB = await db.asUser(ownerB, async (tx) => {
    const rows = (await tx.query(
      `select id from public.production_incidents
       where id=$1`, [incident.item.id])).rows as any[];
    let updateError = "";
    try {
      await tx.query(
        `update public.production_incidents
         set status='resolvida', resolved_at=now(),
             resolved_by=$2, version=version+1
         where id=$1`, [incident.item.id, ownerB]);
    } catch (e: any) { updateError = e.message; }
    return { visible: rows.length, updateError };
  });
  assert.equal(asB.visible, 0);
  const immutable = await db.asUser(ownerA, async (tx) => {
    let deleteError = "";
    try {
      await tx.query(
        `delete from public.production_incidents where id=$1`,
        [incident.item.id]);
    } catch (e: any) { deleteError = e.message; }
    return deleteError;
  }).catch((e: any) => e.message);
  assert.ok(String(immutable).length > 0);
});
