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
  materialConsumptionTarget, materialPendingQty,
  productionShoppingShortage,
} from "../lib/domain/production";

// Fase 6, etapa 3 — materiais, compras, baixa e saída: necessário/
// reservado/pendente/consumido por ordem, baixa parcial da reserva
// existente + restante no pronto sem repetir, lista de compras sem
// dupla contagem, produto acabado manual/excedente, estorno,
// idempotência e RLS/papéis.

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
      ('${A}','Empresa A','empresa-a-materiais'),
      ('${B}','Empresa B','empresa-b-materiais');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
      -- Matriz (Etapa 1): member destes testes é operador com
    -- liberação comercial/financeira expressa; sem liberação a
    -- leitura sensível é coberta em security-matrix.test.ts.
    insert into public.analytics_settings(company_id,
      member_commercial, member_financial)
      values ('${A}', true, true);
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
      name: "Maria Materiais",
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

test("domínio: pendência, falta sem dupla contagem, alvo acumulado",
  () => {
    assert.equal(materialPendingQty({
      qtyRequired: 800, qtyConsumed: 100,
      qtyReservedOrders: 400, qtyReservedOwn: 50,
    }).toString(), "250");
    // Necessidade bruta 800, reservado 400: pendente 400, livre
    // 200 -> falta 200 (não 800-200). Compra utilizável abate.
    assert.equal(productionShoppingShortage({
      qtyPendingUnreserved: 400, qtyAvailableFree: 200,
      qtyOnOrderUsable: 0,
    }).toString(), "200");
    assert.equal(productionShoppingShortage({
      qtyPendingUnreserved: 400, qtyAvailableFree: 200,
      qtyOnOrderUsable: 150,
    }).toString(), "50");
    // Parcial 15/20 de 400 g = 300; restante fecha em 400.
    assert.equal(materialConsumptionTarget({
      qtyNeeded: 400, qtyAllocated: 20, qtyAccountedAfter: 15,
    }).toString(), "300");
    assert.equal(materialConsumptionTarget({
      qtyNeeded: 400, qtyAllocated: 20, qtyAccountedAfter: 20,
    }).toString(), "400");
    assert.equal(materialConsumptionTarget({
      qtyNeeded: 400, qtyAllocated: 20, qtyAccountedAfter: 0,
    }).toString(), "0");
  });

test("materiais agrupados, baixa parcial e restante no pronto",
  async () => {
    const bolo = await makeProduced("agrupados", 10000);
    const order1 = await confirmedOrder(
      [catalogItem(bolo.variantId, 10)]);
    const order2 = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand1] = await demandsOf(order1.id);
    const [demand2] = await demandsOf(order2.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand1.id },
        { demandId: demand2.id }] }), { now: T0 });
    const detail = created.items[0];
    const material = materialOf(detail);
    assert.equal(material.qtyRequired, 600);
    assert.equal(material.qtyReservedOrders, 600);
    assert.equal(material.qtyPending, 0);
    assert.equal(material.qtyConsumed, 0);
    // Snapshot persistido acompanha a visão ao vivo.
    const snapshot = await db.adminQuery(
      `select qty_required, qty_reserved_orders, qty_pending
       from public.production_material_requirements
       where company_id=$1 and production_order_id=$2`,
      [A, detail.item.id]);
    assert.equal(Number((snapshot.rows[0] as any).qty_required), 600);

    const ready = await startAndSteps(detail.item.id);
    const alloc1 = ready.allocations.find(
      (a: any) => a.demandId === demand1.id);
    const alloc2 = ready.allocations.find(
      (a: any) => a.demandId === demand2.id);
    // Parcial: 10 da primeira (200 g) + 5 da segunda (100 g).
    const partial = await actionProductionOrder(
      db, member, detail.item.id, actionInput({
        action: "concluir_parcial",
        allocations: [
          { allocationId: alloc1!.id, qtyGood: 10 },
          { allocationId: alloc2!.id, qtyGood: 5 },
        ],
      }), { now: at(30) }) as any;
    assert.equal(materialOf(partial).qtyConsumed, 300);
    assert.equal(materialOf(partial).qtyReservedOrders, 300);
    let bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 9700);
    assert.equal(bal.qtyReserved, 300);

    const finalKey = key("concluir-final");
    const concluded = await actionProductionOrder(
      db, member, detail.item.id, actionInput({
        action: "concluir", idempotencyKey: finalKey,
        allocations: [{ allocationId: alloc2!.id, qtyGood: 15 }],
      }), { now: at(40) }) as any;
    assert.equal(materialOf(concluded).qtyConsumed, 600);
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 9400);
    assert.equal(bal.qtyReserved, 0);
    // Retry da conclusão com a mesma chave não consome de novo.
    const replay = await actionProductionOrder(
      db, member, detail.item.id, actionInput({
        action: "concluir", idempotencyKey: finalKey,
        allocations: [{ allocationId: alloc2!.id, qtyGood: 15 }],
      }), { now: at(41) }) as any;
    assert.equal(replay.replayed, true);
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 9400);
    // Pronto das duas encomendas não baixa de novo.
    await transitionSalesOrder(db, member, order1.id,
      transition({ action: "pronto" }), { now: at(50) });
    await transitionSalesOrder(db, member, order2.id,
      transition({ action: "pronto" }), { now: at(51) });
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 9400);
    assert.equal(bal.qtyReserved, 0);
  });

test("perda, restante e fornada complementar com extra identificado",
  async () => {
    const bolo = await makeProduced("perda-extra", 10000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    const ready = await startAndSteps(orderId);
    const alloc = ready.allocations[0];
    const partial = await actionProductionOrder(
      db, member, orderId, actionInput({
        action: "concluir_parcial",
        allocations: [{ allocationId: alloc.id, qtyGood: 12,
          qtyLost: 3 }],
      }), { now: at(30) }) as any;
    assert.equal(materialOf(partial).qtyConsumed, 300);
    const concluded = await actionProductionOrder(
      db, member, orderId, actionInput({
        action: "concluir",
        allocations: [{ allocationId: alloc.id, qtyGood: 5 }],
      }), { now: at(40) }) as any;
    assert.equal(materialOf(concluded).qtyConsumed, 400);
    // Complementar das 3 perdidas: material extra do estoque livre.
    const [demandAfter] = await demandsOf(sales.id);
    assert.equal(demandAfter.qtyRemainingToAllocate, 3);
    const comp = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demandAfter.id }] }),
      { now: at(50) });
    const compId = comp.items[0].item.id;
    const compReady = await startAndSteps(compId, at(51));
    const compDone = await actionProductionOrder(
      db, member, compId, actionInput({
        action: "concluir",
        allocations: [{ allocationId: compReady.allocations[0].id,
          qtyGood: 3 }],
      }), { now: at(60) }) as any;
    assert.equal(materialOf(compDone).qtyConsumed, 60);
    assert.equal(materialOf(compDone).qtyExtraConsumed, 60);
    assert.ok(compDone.materialConsumptions.some(
      (c: any) => c.consumptionKind === "extra_perda"
        && c.source === "estoque_livre"));
    const bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 10000 - 460);
    await transitionSalesOrder(db, member, sales.id,
      transition({ action: "pronto" }), { now: at(70) });
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      10000 - 460);
  });

test("falta: ciência/admin, pendência registrada, completar reserva",
  async () => {
    const bolo = await makeProduced("falta-mat", 100);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]); // precisa 400, tem 100
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const detail = created.items[0];
    assert.equal(detail.item.status, "aguardando_material");
    // Sem parcial autorizado na confirmação, nada fica reservado:
    // pendente 400, livre 100, falta real 300.
    assert.equal(materialOf(detail).qtyReservedOrders, 0);
    assert.equal(materialOf(detail).qtyPending, 400);
    assert.equal(materialOf(detail).qtyShortage, 300);
    const ready = await startAndSteps(detail.item.id);
    const alloc = ready.allocations[0];
    await rejects(actionProductionOrder(db, member, detail.item.id,
      actionInput({ action: "concluir",
        allocations: [{ allocationId: alloc.id, qtyGood: 20 }] }),
      { now: at(30) }), "falta_material");
    await rejects(actionProductionOrder(db, member, detail.item.id,
      actionInput({ action: "concluir", acknowledgeShortage: true,
        allocations: [{ allocationId: alloc.id, qtyGood: 20 }] }),
      { now: at(31) }), "requer_administrador");
    const concluded = await actionProductionOrder(
      db, admin, detail.item.id, actionInput({
        action: "concluir", acknowledgeShortage: true,
        reason: "material comprado avulso",
        allocations: [{ allocationId: alloc.id, qtyGood: 20 }],
      }), { now: at(32) }) as any;
    assert.equal(materialOf(concluded).qtyConsumed, 100);
    assert.equal(materialOf(concluded).qtyPending, 300);
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand, 0);

    // Completar reserva quando o material chega.
    const bolo2 = await makeProduced("completar", 100);
    const sales2 = await confirmedOrder(
      [catalogItem(bolo2.variantId, 10)]); // precisa 200
    const [demand2] = await demandsOf(sales2.id);
    const created2 = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand2.id }] }),
      { now: T0 });
    assert.equal(materialOf(created2.items[0]).qtyPending, 200);
    await entry(bolo2.ingredientItemId, 200);
    await rejects(completeProductionReservation(db, viewer,
      created2.items[0].item.id,
      parseOrThrow(productionCompleteReservationSchema, {})),
    "somente_leitura");
    const completed = await completeProductionReservation(
      db, member, created2.items[0].item.id,
      parseOrThrow(productionCompleteReservationSchema, {}));
    assert.equal(completed.items[0].qtyReservedOrders, 200);
    assert.equal(completed.items[0].qtyPending, 0);
  });

test("lista de compras sem dupla contagem e conversão idempotente",
  async () => {
    const bolo = await makeProduced("compras", 800);
    const supplier = await saveSupplier(db, owner, {
      name: "Distribuidora Compras", isActive: true,
    });
    await saveSupplierItem(db, member, supplier.id, {
      stockItemId: bolo.ingredientItemId, supplierSku: "ING-500",
      purchaseQty: 500, purchaseUnitCode: "g", purchasePrice: 25,
      minPurchaseQty: 1000, isPreferred: true,
    });
    const orderIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const sales = await confirmedOrder(
        [catalogItem(bolo.variantId, 20)]); // 400 g cada
      const [demand] = await demandsOf(sales.id);
      const created = await createProductionOrders(db, member,
        createInput({
          allocations: [{ demandId: demand.id }],
          plannedDate: "2026-12-18",
        }), { now: T0 });
      orderIds.push(created.items[0].item.id);
    }
    // 800 reservados (2 encomendas), 400 pendentes, livre 0.
    await entry(bolo.ingredientItemId, 200); // livre 200
    // Compra utilizável (chega antes) abate; incerta não abate.
    const usable = await savePurchaseOrder(db, member, {
      supplierId: supplier.id, expectedDeliveryDate: "2026-12-17",
      items: [{ stockItemId: bolo.ingredientItemId, orderedQty: 100,
        purchaseUnitCode: "g", unitPrice: 0.05 }],
    });
    await transitionPurchaseOrder(db, member, usable.id, "enviar");
    await transitionPurchaseOrder(db, member, usable.id, "confirmar");
    const uncertain = await savePurchaseOrder(db, member, {
      supplierId: supplier.id,
      items: [{ stockItemId: bolo.ingredientItemId, orderedQty: 100,
        purchaseUnitCode: "g", unitPrice: 0.05 }],
    });
    await transitionPurchaseOrder(db, member, uncertain.id, "enviar");

    const listKey = key("lista");
    const listInput = parseOrThrow(
      productionShoppingListCreateSchema,
      { idempotencyKey: listKey, orderIds });
    const list = await createProductionShoppingList(
      db, member, listInput, { now: T0 });
    assert.equal(list.items.length, 1);
    const item = list.items[0];
    assert.equal(item.qtyPendingUnreserved, 400);
    assert.equal(item.qtyAvailableFree, 200);
    assert.equal(item.qtyOnOrderUsable, 100);
    assert.equal(item.qtyOnOrderUncertain, 100);
    assert.equal(item.qtyShortage, 100);
    assert.equal(item.supplierName, "Distribuidora Compras");
    assert.equal(item.packages, 2);
    assert.equal(item.purchaseQty, 1000);
    assert.equal(item.estimatedAmount, 50);
    // Gerar de novo com a mesma chave devolve a mesma lista.
    const replay = await createProductionShoppingList(
      db, member, listInput, { now: T0 });
    assert.equal(replay.id, list.id);
    assert.equal(replay.deduplicated, true);
    await rejects(createProductionShoppingList(db, member,
      parseOrThrow(productionShoppingListCreateSchema, {
        idempotencyKey: listKey, orderIds: [orderIds[0]],
      }), { now: T0 }), "chave_idempotencia_conflito");

    const converted = await actionProductionShoppingList(
      db, member, list.id,
      parseOrThrow(productionShoppingListActionSchema,
        { action: "converter" }), { now: T0 });
    assert.equal(converted.status, "convertida");
    assert.equal(converted.purchaseOrders.length, 1);
    assert.equal(converted.purchaseOrders[0].status, "rascunho");
    const draft = await db.adminQuery(
      `select origin_type, origin_id, status
       from public.purchase_orders where id=$1`,
      [converted.purchaseOrders[0].id]);
    assert.equal((draft.rows[0] as any).origin_type,
      "producao_lista_compras");
    assert.equal((draft.rows[0] as any).origin_id, list.id);
    // Converter de novo: mesmos rascunhos, sem duplicar.
    const again = await actionProductionShoppingList(
      db, member, list.id,
      parseOrThrow(productionShoppingListActionSchema,
        { action: "converter" }), { now: T0 });
    assert.equal(again.purchaseOrders[0].id,
      converted.purchaseOrders[0].id);
    assert.equal(again.purchaseOrders[0].deduplicated, true);

    // Sem fornecedor preferido: item fica pendente explícito.
    const semForn = await makeProduced("sem-fornecedor", 0);
    const salesSf = await confirmedOrder(
      [catalogItem(semForn.variantId, 10)]);
    const [demandSf] = await demandsOf(salesSf.id);
    const createdSf = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demandSf.id }] }),
      { now: T0 });
    const listSf = await createProductionShoppingList(db, member,
      parseOrThrow(productionShoppingListCreateSchema, {
        idempotencyKey: key("lista-sf"),
        orderIds: [createdSf.items[0].item.id],
      }), { now: T0 });
    assert.equal(listSf.summary.withoutSupplier, 1);
    assert.equal(listSf.items[0].supplierId, null);
    await rejects(actionProductionShoppingList(db, member, listSf.id,
      parseOrThrow(productionShoppingListActionSchema,
        { action: "converter" }), { now: T0 }),
    "lista_sem_itens_compraveis");
    const discarded = await actionProductionShoppingList(
      db, member, listSf.id,
      parseOrThrow(productionShoppingListActionSchema,
        { action: "descartar" }), { now: T0 });
    assert.equal(discarded.status, "descartada");
  });

test("excedente entra em estoque; pendente posta depois; estornos",
  async () => {
    const bolo = await makeProduced("excedente", 20000);
    await updateStockPolicy(db, owner, bolo.variantItemId, {
      trackStock: true, lotTracking: "obrigatorio",
    });
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 25)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: demand.id }],
        batchIncrement: "1", surplusDestination: "estoque",
      }), { now: T0 });
    const detail = created.items[0];
    assert.equal(materialOf(detail).qtyRequired, 600);
    assert.equal(materialOf(detail).qtyReservedOrders, 500);
    assert.equal(materialOf(detail).qtyPending, 100);
    const ready = await startAndSteps(detail.item.id);
    // Lote/validade obrigatórios bloqueiam antes de baixar.
    await rejects(actionProductionOrder(db, member, detail.item.id,
      actionInput({
        action: "concluir",
        allocations: [{ allocationId: ready.allocations[0].id,
          qtyGood: 25 }],
        surplusQtyGood: 5,
      }), { now: at(30) }), "lote_validade_obrigatorios");
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      20000);
    const concluded = await actionProductionOrder(
      db, member, detail.item.id, actionInput({
        action: "concluir",
        allocations: [{ allocationId: ready.allocations[0].id,
          qtyGood: 25 }],
        surplusQtyGood: 5,
        outputLotCode: "LOTE-EXC-1", outputExpiresAt: "2026-12-25",
      }), { now: at(31) }) as any;
    assert.equal(concluded.item.surplusStatus, "em_estoque");
    assert.equal(materialOf(concluded).qtyConsumed, 600);
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      19400);
    const finished = await balance(bolo.variantItemId);
    assert.equal(finished.qtyOnHand, 5);
    const output = concluded.outputs.find(
      (o: any) => o.isSurplus && o.destination === "estoque");
    assert.equal(output.status, "em_estoque");
    assert.equal(output.lotCode, "LOTE-EXC-1");
    assert.equal(output.unitCost, 1); // 600 g × 0,05 / 30 un

    // Estorno do consumo livre do excedente devolve o material.
    const freeConsumption = concluded.materialConsumptions.find(
      (c: any) => c.source === "estoque_livre");
    await rejects(reverseProductionConsumption(db, member,
      detail.item.id, freeConsumption.id,
      parseOrThrow(productionReverseMaterialSchema, {
        idempotencyKey: key("estorno"), reason: "erro de baixa",
      })), "requer_administrador");
    const reversed = await reverseProductionConsumption(db, admin,
      detail.item.id, freeConsumption.id,
      parseOrThrow(productionReverseMaterialSchema, {
        idempotencyKey: key("estorno"), reason: "erro de baixa",
      }));
    assert.equal(reversed.items[0].qtyConsumed, 500);
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      19500);
    // Estorno da saída tira o produto acabado do estoque.
    const outReversed = await reverseProductionOutput(db, admin,
      detail.item.id, output.id,
      parseOrThrow(productionReverseMaterialSchema, {
        idempotencyKey: key("estorno-saida"),
        reason: "excedente descartado",
      }));
    assert.equal((await balance(bolo.variantItemId)).qtyOnHand, 0);
    assert.equal(outReversed.outputs.find(
      (o: any) => o.id === output.id)!.status, "estornada");

    // Sem controle de saldo: pendente explícito, posta depois.
    const bolo2 = await makeProduced("excedente-pend", 20000);
    const sales2 = await confirmedOrder(
      [catalogItem(bolo2.variantId, 25)]);
    const [demand2] = await demandsOf(sales2.id);
    const created2 = await createProductionOrders(db, member,
      createInput({
        allocations: [{ demandId: demand2.id }],
        batchIncrement: "1", surplusDestination: "estoque",
      }), { now: T0 });
    const ready2 = await startAndSteps(created2.items[0].item.id);
    const concluded2 = await actionProductionOrder(
      db, member, created2.items[0].item.id, actionInput({
        action: "concluir",
        allocations: [{ allocationId: ready2.allocations[0].id,
          qtyGood: 25 }],
        surplusQtyGood: 5,
      }), { now: at(40) }) as any;
    assert.equal(concluded2.item.surplusStatus, "pendente_estoque");
    const pending = concluded2.outputs.find(
      (o: any) => o.isSurplus && o.destination === "estoque");
    assert.equal(pending.status, "pendente_estoque");
    await rejects(postProductionOutputToStock(db, member,
      created2.items[0].item.id, pending.id,
      parseOrThrow(productionPostOutputSchema,
        { idempotencyKey: key("postar") })),
    "item_sem_controle_saldo");
    await updateStockPolicy(db, owner, bolo2.variantItemId, {
      trackStock: true,
    });
    const posted = await postProductionOutputToStock(db, member,
      created2.items[0].item.id, pending.id,
      parseOrThrow(productionPostOutputSchema,
        { idempotencyKey: key("postar") }));
    assert.equal(posted.outputs.find(
      (o: any) => o.id === pending.id)!.status, "em_estoque");
    assert.equal((await balance(bolo2.variantItemId)).qtyOnHand, 5);
    const repost = await postProductionOutputToStock(db, member,
      created2.items[0].item.id, pending.id,
      parseOrThrow(productionPostOutputSchema,
        { idempotencyKey: key("postar") }));
    assert.equal(repost.deduplicated, true);
    assert.equal((await balance(bolo2.variantItemId)).qtyOnHand, 5);
  });

test("produção manual: reserva própria, entrada e cancelamento",
  async () => {
    const bolo = await makeProduced("manual", 20000);
    await rejects(createProductionManualOrder(db, member,
      parseOrThrow(productionManualOrderSchema, {
        idempotencyKey: key("manual"), productVariantId: bolo.variantId,
        qty: 10,
      }), { now: T0 }), "item_sem_controle_saldo");
    await updateStockPolicy(db, owner, bolo.variantItemId, {
      trackStock: true,
    });
    const options = await getProductionManualOptions(db, member);
    const option = options.items.find(
      (o: any) => o.productVariantId === bolo.variantId);
    assert.equal(option!.eligible, true);

    const manualKey = key("manual");
    const manualInput = parseOrThrow(productionManualOrderSchema, {
      idempotencyKey: manualKey, productVariantId: bolo.variantId,
      qty: 25, batchIncrement: "1", plannedDate: "2026-12-17",
      assigneeUserId: memberA,
    });
    const created = await createProductionManualOrder(
      db, member, manualInput, { now: T0 }) as any;
    assert.equal(created.item.kind, "manual_estoque");
    assert.equal(created.item.qtyPlanned, 30);
    assert.equal(materialOf(created).qtyRequired, 600);
    assert.equal(materialOf(created).qtyReservedOwn, 600);
    assert.equal(materialOf(created).qtyPending, 0);
    let bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyReserved, 600);
    const replay = await createProductionManualOrder(
      db, member, manualInput, { now: T0 }) as any;
    assert.equal(replay.replayed, true);
    assert.equal(replay.item.id, created.item.id);
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyReserved, 600);

    const ready = await startAndSteps(created.item.id);
    const concluded = await actionProductionOrder(
      db, member, created.item.id, actionInput({
        action: "concluir",
        allocations: [{ allocationId: ready.allocations[0].id,
          qtyGood: 25 }],
        surplusQtyGood: 5,
      }), { now: at(60) }) as any;
    assert.equal(materialOf(concluded).qtyConsumed, 600);
    assert.equal((await balance(bolo.variantItemId)).qtyOnHand, 30);
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 19400);
    assert.equal(bal.qtyReserved, 0);

    // Cancelar manual não iniciada libera só a reserva própria.
    const created2 = await createProductionManualOrder(db, member,
      parseOrThrow(productionManualOrderSchema, {
        idempotencyKey: key("manual"), productVariantId: bolo.variantId,
        qty: 10,
      }), { now: T0 }) as any;
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyReserved, 200);
    const cancelled = await actionProductionOrder(
      db, member, created2.item.id, actionInput({
        action: "cancelar", reason: "mudou o plano",
      }), { now: T0 }) as any;
    assert.equal(cancelled.item.status, "cancelada");
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyReserved, 0);
    assert.equal(cancelled.allocations[0].demand.status, "cancelada");
    await rejects(createProductionManualOrder(db, viewer,
      parseOrThrow(productionManualOrderSchema, {
        idempotencyKey: key("manual"), productVariantId: bolo.variantId,
        qty: 10,
      }), { now: T0 }), "somente_leitura");
  });

test("estorno de consumo da reserva e pronto sem repetir",
  async () => {
    const bolo = await makeProduced("estorno", 10000);
    const sales = await confirmedOrder(
      [catalogItem(bolo.variantId, 20)]);
    const [demand] = await demandsOf(sales.id);
    const created = await createProductionOrders(db, member,
      createInput({ allocations: [{ demandId: demand.id }] }),
      { now: T0 });
    const orderId = created.items[0].item.id;
    const ready = await startAndSteps(orderId);
    const alloc = ready.allocations[0];
    const partial = await actionProductionOrder(
      db, member, orderId, actionInput({
        action: "concluir_parcial",
        allocations: [{ allocationId: alloc.id, qtyGood: 10 }],
      }), { now: at(30) }) as any;
    assert.equal(materialOf(partial).qtyConsumed, 200);
    const consumption = partial.materialConsumptions[0];
    const reverseKey = key("estorno");
    const reversed = await reverseProductionConsumption(db, admin,
      orderId, consumption.id,
      parseOrThrow(productionReverseMaterialSchema, {
        idempotencyKey: reverseKey, reason: "baixa duplicada",
      }));
    assert.equal(reversed.items[0].qtyConsumed, 0);
    assert.equal(reversed.items[0].qtyReservedOrders, 400);
    let bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 10000);
    assert.equal(bal.qtyReserved, 400);
    const replay = await reverseProductionConsumption(db, admin,
      orderId, consumption.id,
      parseOrThrow(productionReverseMaterialSchema, {
        idempotencyKey: reverseKey, reason: "baixa duplicada",
      }));
    assert.equal(replay.deduplicated, true);
    await rejects(reverseProductionConsumption(db, admin,
      orderId, consumption.id,
      parseOrThrow(productionReverseMaterialSchema, {
        idempotencyKey: key("estorno"), reason: "de novo",
      })), "consumo_ja_estornado");
    // Concluir o restante consome o total uma vez; pronto não repete.
    await actionProductionOrder(db, member, orderId, actionInput({
      action: "concluir",
      allocations: [{ allocationId: alloc.id, qtyGood: 10 }],
    }), { now: at(40) });
    bal = await balance(bolo.ingredientItemId);
    assert.equal(bal.qtyOnHand, 9600);
    await transitionSalesOrder(db, member, sales.id,
      transition({ action: "pronto" }), { now: at(50) });
    assert.equal((await balance(bolo.ingredientItemId)).qtyOnHand,
      9600);
  });

test("RLS e papéis: outra empresa e viewer não escrevem", async () => {
  const bolo = await makeProduced("rls-mat", 10000);
  const sales = await confirmedOrder(
    [catalogItem(bolo.variantId, 10)]);
  const [demand] = await demandsOf(sales.id);
  const created = await createProductionOrders(db, member,
    createInput({ allocations: [{ demandId: demand.id }] }),
    { now: T0 });
  const orderId = created.items[0].item.id;
  const list = await createProductionShoppingList(db, member,
    parseOrThrow(productionShoppingListCreateSchema, {
      idempotencyKey: key("lista-rls"), orderIds: [orderId],
    }), { now: T0 });

  await rejects(getProductionOrderMaterials(db, ctxB, orderId),
    "nao_encontrado");
  await rejects(getProductionShoppingList(db, ctxB, list.id),
    "nao_encontrado");
  await rejects(actionProductionShoppingList(db, ctxB, list.id,
    parseOrThrow(productionShoppingListActionSchema,
      { action: "converter" })), "nao_encontrado");
  // Viewer lê, não escreve.
  const read = await getProductionOrderMaterials(db, viewer, orderId);
  assert.equal(read.items[0].qtyRequired, 200);
  await rejects(createProductionShoppingList(db, viewer,
    parseOrThrow(productionShoppingListCreateSchema, {
      idempotencyKey: key("lista-viewer"), orderIds: [orderId],
    })), "somente_leitura");
  const day = await getProductionMaterials(db, viewer,
    { date: "2026-12-18" });
  assert.ok(day.orderCount >= 0);

  // SQL direto cruzado e imutabilidade do consumo.
  const ready = await startAndSteps(orderId);
  const concluded = await actionProductionOrder(
    db, member, orderId, actionInput({
      action: "concluir",
      allocations: [{ allocationId: ready.allocations[0].id,
        qtyGood: 10 }],
    }), { now: at(30) }) as any;
  const consumption = concluded.materialConsumptions[0];
  await assert.rejects(db.asUser(ownerB, (tx) => tx.query(
    `insert into public.production_material_requirements(
       company_id, production_order_id, stock_item_id,
       item_name_snapshot, base_unit_code)
     values ($1,$2,$3,'x','g')`,
    [A, orderId, bolo.ingredientItemId])));
  await assert.rejects(db.asUser(ownerA, (tx) => tx.query(
    `update public.production_material_consumptions
     set qty = qty + 1 where id=$1`, [consumption.id])));
  await assert.rejects(db.asUser(ownerA, (tx) => tx.query(
    `delete from public.production_outputs
     where production_order_id=$1`, [orderId])));
});
