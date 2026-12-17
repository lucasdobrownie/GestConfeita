import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveProduct,
} from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import {
  getStockItemDetail, postStockOperation, updateStockPolicy,
} from "../lib/repositories/stock";
import { reserveStock } from "../lib/repositories/stock-contract";
import {
  completeSalesOrderStock, createSalesOrder, getSalesOrder,
  transitionSalesOrder, updateSalesOrder,
} from "../lib/repositories/sales";
import { registerSalesPayment }
  from "../lib/repositories/sales-payments";
import {
  getSalesAgenda, listNotifications,
} from "../lib/repositories/sales-notifications";
import {
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  customerSchema, parseOrThrow, salesOrderSchema, salesPaymentSchema,
  salesTransitionSchema,
} from "../lib/validation";
import {
  batchesForItem, deriveStockStatus,
} from "../lib/domain/sales-stock";
import { Dec } from "../lib/domain/decimal";
import { completeProductionForSalesOrder }
  from "./production-helper";

// Fase 5, etapa 4 — estoque transacional da encomenda: reserva FEFO
// na confirmação (sinal ou manual), falta explícita e parcial só
// autorizado, completar reserva, liberação no cancelamento, baixa
// única de insumos no pronto e de revenda/acabado na entrega,
// notificação estoque_insuficiente, recálculo na edição, RLS/papéis.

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
const datePlus = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

async function stockItemOf(column: string, id: string) {
  const r = await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and ${column}=$2`, [A, id]);
  return (r.rows[0] as any).id as string;
}
async function entry(itemId: string, qty: number, unitCode: string,
  unitCost: number, extra: any = {}) {
  return postStockOperation(db, member, {
    operationKind: "entrada_manual", idempotencyKey: key("entrada"),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty, unitCode, unitCost,
      ...extra }],
  });
}
const recipeBase: any = {
  purpose: "final", prepMinutes: 0, ovenMinutes: 0, restMinutes: 0,
  packagingCost: 0, gasCost: 0, energyCost: 0, waterCost: 0,
  laborMinutes: 0, laborRate: 0, markupPct: 99,
  confirmPackagingDuplicate: false,
};

/**
 * Produzido com ficha: rendimento 10 un, 200 g do ingrediente por
 * lote. Pedido de 10 un consome 200 g; 20 un consome 400 g.
 */
async function makeProduced(name: string, stockQty: number,
  opts: { lots?: { qty: number; expiresInDays: number }[];
    price?: number } = {}) {
  const ingredient = await saveIngredient(db, owner, {
    name: `Ingrediente ${name}`, kind: "ingrediente",
    baseUnitCode: "g", isActive: true,
  });
  const ingredientItemId = await stockItemOf("ingredient_id",
    ingredient.id);
  if (opts.lots) {
    for (const [i, lot] of opts.lots.entries()) {
      await entry(ingredientItemId, lot.qty, "g", 0.05, {
        lotCode: `${name}-L${i + 1}`,
        expiresAt: datePlus(lot.expiresInDays),
      });
    }
  } else if (stockQty > 0) {
    await entry(ingredientItemId, stockQty, "g", 0.05);
  }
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
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: opts.price ?? 100 }],
  });
  const variantId = product.variants[0].id;
  await saveVariantLink(db, owner, recipe.id, {
    productVariantId: variantId,
    recipeVersionId: published.publishedVersionId,
    scaleFactor: 1, isPrimary: true,
  });
  return { variantId, ingredientItemId, ingredientId: ingredient.id,
    recipeId: recipe.id };
}

async function makeResale(name: string, stockQty: number,
  price = 50) {
  const product = await saveProduct(db, owner, {
    name: `Revenda ${name}`, status: "ativo",
    productType: "revenda", flavors: [],
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: price }],
  });
  const variantId = product.variants[0].id;
  const itemId = await stockItemOf("product_variant_id", variantId);
  if (stockQty > 0) await entry(itemId, stockQty, "un", 20);
  return { variantId, itemId };
}

async function quickOrder(items: any[], extra: any = {}) {
  return createSalesOrder(db, member, parseOrThrow(salesOrderSchema, {
    mode: "pedido_rapido", customerId, items,
    scheduledStartAt: "2026-12-20T17:00:00.000Z", ...extra,
  }), { now: T0 });
}
const catalogItem = (variantId: string, quantity: number) => ({
  clientKey: `item-${variantId}`, itemKind: "catalogo",
  productVariantId: variantId, quantity,
});
async function payDeposit(order: any) {
  const result = await registerSalesPayment(db, member, order.id,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix",
      amount: order.depositRequiredAmount,
      idempotencyKey: key("sinal"),
    }), null, { now: T0 });
  return result.order;
}
async function payBalance(order: any) {
  const current = await getSalesOrder(db, owner, order.id,
    { now: T0 });
  if (current.balanceAmount <= 0) return current;
  const result = await registerSalesPayment(db, member, order.id,
    parseOrThrow(salesPaymentSchema, {
      kind: "saldo", method: "pix", amount: current.balanceAmount,
      idempotencyKey: key("saldo"),
    }), null, { now: T0 });
  return result.order;
}
const balances = async (itemId: string) =>
  (await getStockItemDetail(db, owner, itemId)).item;

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-estoque-venda'),
      ('${B}','Empresa B','empresa-b-estoque-venda');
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
      name: "Maria Estoque",
      contacts: [{ kind: "whatsapp", value: "81999997777",
        isPrimary: true, canMessage: true }],
    }));
  customerId = customer.id;
});
after(async () => { await db.close(); });

test("domínio: lotes da ficha e status derivado", () => {
  // 20 un, rendimento da ficha 10, escala 1 -> 2 lotes.
  assert.equal(batchesForItem({ quantity: 20, recipeScaleFactor: 1,
    recipeYieldQty: 10, variantYieldQty: null }).toString(), "2");
  // Escala 2: rendimento da variação 20, 20 un -> 2 lotes da ficha
  // escalada (consumo dobra, como na precificação).
  assert.equal(batchesForItem({ quantity: 20, recipeScaleFactor: 2,
    recipeYieldQty: 10, variantYieldQty: null }).toString(), "2");
  // Rendimento próprio da variação 5, escala 1: 20 un -> 4 lotes.
  assert.equal(batchesForItem({ quantity: 20, recipeScaleFactor: 1,
    recipeYieldQty: 10, variantYieldQty: 5 }).toString(), "4");
  const req = (r: number, res: number, c: number) => ({
    qtyRequired: Dec.from(r), qtyReserved: Dec.from(res),
    qtyConsumed: Dec.from(c), qtyPending: Dec.from(r - res - c),
    releaseStatus: "x",
  });
  assert.equal(deriveStockStatus([req(10, 10, 0)], "confirmado",
    "nao_reservado"), "reservado");
  assert.equal(deriveStockStatus([req(10, 4, 0)], "confirmado",
    "nao_reservado"), "parcial");
  assert.equal(deriveStockStatus([req(10, 0, 0)], "confirmado",
    "nao_reservado"), "pendente");
  assert.equal(deriveStockStatus([req(10, 0, 10)], "entregue",
    "reservado"), "consumido");
  assert.equal(deriveStockStatus([req(10, 0, 0)], "cancelado",
    "reservado"), "liberado");
  assert.equal(deriveStockStatus([], "entregue", "legado_baixado"),
    "legado_baixado");
});

test("fluxo completo: sinal reserva FEFO, pronto baixa insumos, entrega baixa revenda", async () => {
  const bolo = await makeProduced("fluxo", 0, {
    lots: [{ qty: 300, expiresInDays: 5 },
      { qty: 500, expiresInDays: 30 }],
  });
  const revenda = await makeResale("fluxo", 10);
  const order = await quickOrder([
    catalogItem(bolo.variantId, 20), // 400 g de insumo
    catalogItem(revenda.variantId, 3),
  ]);
  assert.equal(order.stockStatus, "nao_reservado");
  assert.equal(order.stockRequirements.length, 0);

  const confirmed = await payDeposit(order);
  assert.equal(confirmed.status, "confirmado");
  assert.equal(confirmed.stockStatus, "reservado");
  assert.equal(confirmed.stockRequirements.length, 2);
  const insumo = confirmed.stockRequirements.find(
    (r: any) => r.requirementKind === "insumo");
  assert.equal(insumo.qtyRequired, 400);
  assert.equal(insumo.qtyReserved, 400);
  assert.equal(insumo.qtyPending, 0);
  // FEFO: lote que vence antes é reservado primeiro.
  const reservationLines = (await db.adminQuery(
    `select rl.qty_reserved, lot.lot_code
     from public.stock_reservation_lines rl
     join public.stock_lots lot
       on lot.company_id=rl.company_id and lot.id=rl.lot_id
     join public.stock_reservations r
       on r.company_id=rl.company_id and r.id=rl.reservation_id
     where rl.company_id=$1 and r.source_type='encomenda'
       and r.source_id=$2 and r.source_kind='insumos'
       and r.status='ativa'
     order by lot.expires_at`, [A, order.id])).rows as any[];
  assert.deepEqual(reservationLines.map((l) => [
    l.lot_code, Number(l.qty_reserved)]),
    [["fluxo-L1", 300], ["fluxo-L2", 100]]);
  let bal = await balances(bolo.ingredientItemId);
  assert.equal(bal.qtyOnHand, 800);
  assert.equal(bal.qtyReserved, 400);
  assert.equal(bal.qtyAvailable, 400);

  // Retry da confirmação não duplica reserva.
  const retry = await transitionSalesOrder(db, member, order.id,
    transition({ action: "confirmar",
      idempotencyKey: key("confirmar-retry") }), { now: T0 });
  assert.equal(retry.stockStatus, "reservado");
  bal = await balances(bolo.ingredientItemId);
  assert.equal(bal.qtyReserved, 400);

  await completeProductionForSalesOrder(db, member, order.id,
    { now: T0 });
  const ready = await transitionSalesOrder(db, member, order.id,
    transition({ action: "pronto",
      idempotencyKey: key("pronto") }), { now: T0 });
  assert.equal(ready.status, "pronto");
  // Insumos baixados; revenda continua reservada (física na loja).
  bal = await balances(bolo.ingredientItemId);
  assert.equal(bal.qtyOnHand, 400);
  assert.equal(bal.qtyReserved, 0);
  const revendaBal = await balances(revenda.itemId);
  assert.equal(revendaBal.qtyOnHand, 10);
  assert.equal(revendaBal.qtyReserved, 3);
  assert.equal(ready.stockStatus, "reservado");
  const insumoAfter = ready.stockRequirements.find(
    (r: any) => r.requirementKind === "insumo");
  assert.equal(insumoAfter.qtyConsumed, 400);
  assert.ok(insumoAfter.consumptionOperationId);

  // Retry do pronto não baixa de novo.
  await transitionSalesOrder(db, member, order.id,
    transition({ action: "pronto",
      idempotencyKey: key("pronto-retry") }), { now: T0 });
  bal = await balances(bolo.ingredientItemId);
  assert.equal(bal.qtyOnHand, 400);

  await payBalance(order);
  const delivered = await transitionSalesOrder(db, member, order.id,
    transition({ action: "entregar",
      idempotencyKey: key("entregar") }), { now: T0 });
  assert.equal(delivered.status, "entregue");
  assert.equal(delivered.stockStatus, "consumido");
  const revendaAfter = await balances(revenda.itemId);
  assert.equal(revendaAfter.qtyOnHand, 7);
  assert.equal(revendaAfter.qtyReserved, 0);
  // Retry da entrega não baixa de novo.
  await transitionSalesOrder(db, member, order.id,
    transition({ action: "entregar",
      idempotencyKey: key("entregar-retry") }), { now: T0 });
  assert.equal((await balances(revenda.itemId)).qtyOnHand, 7);
  // Etapa 3: insumos baixam na conclusão da produção (operação
  // ligada ao requisito); o pronto não cria baixa_insumos nova.
  const operations = (await db.adminQuery(
    `select operation_kind, source_kind from public.stock_operations
     where company_id=$1 and source_type='encomenda' and source_id=$2
     order by created_at`, [A, order.id])).rows as any[];
  assert.deepEqual(operations.map((o) => [
    o.operation_kind, o.source_kind]),
    [["venda_revenda", "baixa_produtos"]]);
  const consumptionOp = (await db.adminQuery(
    `select operation_kind from public.stock_operations
     where company_id=$1 and id=$2`,
    [A, insumoAfter.consumptionOperationId])).rows[0] as any;
  assert.equal(consumptionOp.operation_kind, "consumo_producao");
});

test("falta no sinal: pendente explícito, notificação, parcial autorizado e completar", async () => {
  const bolo = await makeProduced("falta", 100); // precisa 400
  const order = await quickOrder([catalogItem(bolo.variantId, 20)]);
  const confirmed = await payDeposit(order);
  assert.equal(confirmed.status, "confirmado");
  // Sem parcial silenciosa: nada reservado, falta detalhada.
  assert.equal(confirmed.stockStatus, "pendente");
  assert.equal(confirmed.stockShortages.length, 1);
  assert.equal(confirmed.stockShortages[0].pending, "400");
  assert.equal((await balances(bolo.ingredientItemId)).qtyReserved, 0);

  const notifications = await listNotifications(db, owner,
    { page: 1, pageSize: 50 }, { now: T0 });
  const shortage = notifications.items.find(
    (n: any) => n.type === "estoque_insuficiente"
      && n.salesOrderId === order.id);
  assert.ok(shortage, "notificação estoque_insuficiente");
  assert.match(shortage.body, /faltam 400 g/);
  const agenda = await getSalesAgenda(db, owner, {}, { now: T0 });
  assert.ok(agenda.queues.estoquePendente.some(
    (o: any) => o.id === order.id));

  // Member não autoriza parcial; admin sem motivo também não.
  await rejects(completeSalesOrderStock(db, member, order.id, {
    allowPartial: true, reason: "restante amanhã",
    idempotencyKey: key("parcial-member"),
  }, { now: T0 }), "requer_administrador");
  await rejects(completeSalesOrderStock(db, admin, order.id, {
    allowPartial: true, idempotencyKey: key("parcial-sem-motivo"),
  }, { now: T0 }), "parcial_sem_motivo");

  const partial = await completeSalesOrderStock(db, admin, order.id, {
    allowPartial: true, reason: "restante chega amanhã",
    idempotencyKey: key("parcial"),
  }, { now: T0 });
  assert.equal(partial.stockStatus, "parcial");
  assert.equal(partial.stockRequirements[0].qtyReserved, 100);
  assert.equal(partial.stockRequirements[0].qtyPending, 300);
  assert.ok(partial.events.some(
    (e: any) => e.eventType === "estoque_parcial"));

  // Chega a compra: completar reserva sem duplicar os 100 já reservados.
  await entry(bolo.ingredientItemId, 500, "g", 0.05);
  const completed = await completeSalesOrderStock(db, member,
    order.id, { idempotencyKey: key("completar") }, { now: T0 });
  assert.equal(completed.stockStatus, "reservado");
  assert.equal(completed.stockRequirements[0].qtyReserved, 400);
  assert.equal(completed.stockRequirements[0].qtyPending, 0);
  assert.equal((await balances(bolo.ingredientItemId)).qtyReserved,
    400);
  // Completar de novo é no-op idempotente.
  const again = await completeSalesOrderStock(db, member, order.id,
    { idempotencyKey: key("completar-retry") }, { now: T0 });
  assert.equal(again.stockStatus, "reservado");
  assert.equal((await balances(bolo.ingredientItemId)).qtyReserved,
    400);
  const after = await listNotifications(db, owner,
    { page: 1, pageSize: 50 }, { now: T0 });
  assert.ok(!after.items.some((n: any) =>
    n.type === "estoque_insuficiente"
    && n.salesOrderId === order.id));
});

test("confirmação manual com falta: bloqueia sem escolha, parcial/sem-reserva com ciência", async () => {
  const bolo = await makeProduced("manual", 100); // precisa 400
  const order = await quickOrder([catalogItem(bolo.variantId, 20)],
    { depositRequiredAmount: 0 });
  // Sem escolha: bloqueia com a falta detalhada, nada muda.
  await assert.rejects(
    transitionSalesOrder(db, admin, order.id,
      transition({ action: "confirmar", confirmZeroDeposit: true,
        idempotencyKey: key("confirmar-bloqueio") }), { now: T0 }),
    (e: any) => e.code === "estoque_insuficiente"
      && e.details.shortages[0].pending === "400");
  let current = await getSalesOrder(db, owner, order.id, { now: T0 });
  assert.equal(current.status, "aguardando_sinal");
  assert.equal(current.stockRequirements.length, 0);
  // Member não confirma com falta nem com escolha.
  await rejects(transitionSalesOrder(db, member, order.id,
    transition({ action: "confirmar", confirmZeroDeposit: true,
      stockShortageMode: "parcial", reason: "compra amanhã",
      idempotencyKey: key("confirmar-member") }), { now: T0 }),
    "requer_administrador");
  // Admin sem motivo: bloqueia.
  await rejects(transitionSalesOrder(db, admin, order.id,
    transition({ action: "confirmar", confirmZeroDeposit: true,
      stockShortageMode: "parcial",
      idempotencyKey: key("confirmar-sem-motivo") }), { now: T0 }),
    "falta_sem_ciencia");
  // Admin com ciência + parcial explícito: confirma reservando 100.
  const confirmed = await transitionSalesOrder(db, admin, order.id,
    transition({ action: "confirmar", confirmZeroDeposit: true,
      stockShortageMode: "parcial", reason: "compra chega amanhã",
      idempotencyKey: key("confirmar-parcial") }), { now: T0 });
  assert.equal(confirmed.status, "confirmado");
  assert.equal(confirmed.stockStatus, "parcial");
  assert.equal(confirmed.stockRequirements[0].qtyReserved, 100);

  // Política desligada: nem admin confirma com falta.
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0,
    defaultDeliveryFee: 0, discountLimitPct: 10,
    allowConfirmWithShortage: false,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });
  const bolo2 = await makeProduced("politica", 0);
  const order2 = await quickOrder(
    [catalogItem(bolo2.variantId, 10)],
    { depositRequiredAmount: 0 });
  await rejects(transitionSalesOrder(db, admin, order2.id,
    transition({ action: "confirmar", confirmZeroDeposit: true,
      stockShortageMode: "sem_reserva", reason: "produz depois",
      idempotencyKey: key("confirmar-politica") }), { now: T0 }),
    "confirmar_com_falta_nao_permitido");
  // Religa a política e confirma sem reservar o que falta.
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0,
    defaultDeliveryFee: 0, discountLimitPct: 10,
    allowConfirmWithShortage: true,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });
  const confirmed2 = await transitionSalesOrder(db, admin, order2.id,
    transition({ action: "confirmar", confirmZeroDeposit: true,
      stockShortageMode: "sem_reserva", reason: "produz depois",
      idempotencyKey: key("confirmar-sem-reserva") }), { now: T0 });
  assert.equal(confirmed2.stockStatus, "pendente");
  assert.equal(confirmed2.stockRequirements[0].qtyReserved, 0);
  current = await getSalesOrder(db, owner, order.id, { now: T0 });
  assert.equal(current.stockStatus, "parcial");
});

test("cancelamento libera reserva; pronto com falta bloqueia e override baixa o reservado", async () => {
  const bolo = await makeProduced("cancelar", 1000);
  const revenda = await makeResale("cancelar", 5);
  const order = await quickOrder([
    catalogItem(bolo.variantId, 10),
    catalogItem(revenda.variantId, 2),
  ]);
  await payDeposit(order);
  assert.equal((await balances(bolo.ingredientItemId)).qtyReserved,
    200);
  const cancelled = await transitionSalesOrder(db, admin, order.id,
    transition({ action: "cancelar",
      cancellationReasonCode: "cliente_desistiu",
      reason: "cliente desistiu", idempotencyKey: key("cancelar"),
    }), { now: T0 });
  assert.equal(cancelled.stockStatus, "liberado");
  assert.equal((await balances(bolo.ingredientItemId)).qtyReserved, 0);
  assert.equal((await balances(revenda.itemId)).qtyReserved, 0);
  assert.equal((await balances(bolo.ingredientItemId)).qtyOnHand,
    1000);
  assert.ok(cancelled.events.some(
    (e: any) => e.eventType === "estoque_liberado"));

  // Pronto com falta: bloqueia; override admin baixa o reservado.
  const bolo2 = await makeProduced("override", 100); // precisa 400
  const order2 = await quickOrder([catalogItem(bolo2.variantId, 20)]);
  await payDeposit(order2);
  await completeSalesOrderStock(db, admin, order2.id, {
    allowPartial: true, reason: "restante depois",
    idempotencyKey: key("override-parcial"),
  }, { now: T0 });
  await completeProductionForSalesOrder(db, admin, order2.id,
    { now: T0 });
  await rejects(transitionSalesOrder(db, member, order2.id,
    transition({ action: "pronto",
      idempotencyKey: key("pronto-bloqueio") }), { now: T0 }),
    "estoque_insuficiente");
  let current = await getSalesOrder(db, owner, order2.id,
    { now: T0 });
  // Produção concluída moveu a encomenda; o pronto segue bloqueado
  // pela falta de estoque até o override do admin.
  assert.equal(current.status, "em_producao");
  await rejects(transitionSalesOrder(db, member, order2.id,
    transition({ action: "pronto",
      stockOverrideReason: "produziu com o que tinha",
      idempotencyKey: key("pronto-override-member") }), { now: T0 }),
    "requer_administrador");
  const ready = await transitionSalesOrder(db, admin, order2.id,
    transition({ action: "pronto",
      stockOverrideReason: "produziu com o que tinha; restante "
        + "comprado avulso",
      idempotencyKey: key("pronto-override") }), { now: T0 });
  assert.equal(ready.status, "pronto");
  assert.equal(ready.stockRequirements[0].qtyConsumed, 100);
  assert.equal(ready.stockRequirements[0].qtyPending, 300);
  assert.equal((await balances(bolo2.ingredientItemId)).qtyOnHand, 0);
  current = await getSalesOrder(db, owner, order2.id, { now: T0 });
  assert.equal(current.stockStatus, "parcial");
});

test("edição de confirmada recalcula reserva; produto acabado baixa na entrega", async () => {
  const bolo = await makeProduced("edicao", 1000);
  const order = await quickOrder([catalogItem(bolo.variantId, 10)]);
  const confirmed = await payDeposit(order);
  assert.equal(confirmed.stockRequirements[0].qtyReserved, 200);
  const itemId = confirmed.items[0].id;
  const edited = await updateSalesOrder(db, admin, order.id,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId,
      items: [{ clientKey: "bolo", id: itemId,
        itemKind: "catalogo", productVariantId: bolo.variantId,
        quantity: 30, priceSource: "orcamento" }],
      scheduledStartAt: "2026-12-20T17:00:00.000Z",
      changeReason: "cliente aumentou a quantidade",
      expectedVersion: confirmed.version,
    }), { now: T0 });
  // 30 un -> 600 g reservados (revisão nova, sem duplicar).
  assert.equal(edited.stockStatus, "reservado");
  assert.equal(edited.stockRequirements.length, 1);
  assert.equal(edited.stockRequirements[0].qtyRequired, 600);
  assert.equal(edited.stockRequirements[0].qtyReserved, 600);
  assert.equal(edited.stockRequirements[0].revision, 2);
  assert.equal((await balances(bolo.ingredientItemId)).qtyReserved,
    600);
  assert.ok(edited.events.some(
    (e: any) => e.eventType === "estoque_recalculado"));

  // Produto acabado com controle (sem ficha): reserva e baixa na
  // entrega, não no pronto.
  const product = await saveProduct(db, owner, {
    name: "Bolo acabado estoque", status: "ativo",
    productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: 80 }],
  });
  const variantId = product.variants[0].id;
  const finishedItemId = await stockItemOf("product_variant_id",
    variantId);
  await updateStockPolicy(db, owner, finishedItemId,
    { trackStock: true });
  await entry(finishedItemId, 5, "un", 30);
  const order2 = await quickOrder([catalogItem(variantId, 2)]);
  const confirmed2 = await payDeposit(order2);
  assert.equal(confirmed2.stockStatus, "reservado");
  assert.equal(confirmed2.stockRequirements[0].requirementKind,
    "produto_acabado");
  const ready2 = await transitionSalesOrder(db, member, order2.id,
    transition({ action: "pronto",
      idempotencyKey: key("acabado-pronto") }), { now: T0 });
  assert.equal(ready2.stockStatus, "reservado");
  assert.equal((await balances(finishedItemId)).qtyOnHand, 5);
  await payBalance(order2);
  const delivered2 = await transitionSalesOrder(db, member, order2.id,
    transition({ action: "entregar",
      idempotencyKey: key("acabado-entregar") }), { now: T0 });
  assert.equal(delivered2.stockStatus, "consumido");
  assert.equal((await balances(finishedItemId)).qtyOnHand, 3);
});

test("personalizado sem controle alerta; RLS e papéis do estoque", async () => {
  const order = await quickOrder([{
    clientKey: "topo", itemKind: "personalizado",
    name: "Topo personalizado", description: "Topo com nome",
    quantity: 1, unitPrice: 100,
  }]);
  const confirmed = await payDeposit(order);
  assert.equal(confirmed.stockStatus, "nao_aplicavel");
  assert.equal(confirmed.stockRequirements.length, 0);
  assert.ok(confirmed.stockWarnings.some(
    (w: string) => /sem controle/.test(w)));

  // Viewer lê, não completa reserva; outra empresa não vê nada.
  const bolo = await makeProduced("rls", 1000);
  const order2 = await quickOrder([catalogItem(bolo.variantId, 10)]);
  await payDeposit(order2);
  const seen = await getSalesOrder(db, viewer, order2.id,
    { now: T0 });
  assert.equal(seen.stockStatus, "reservado");
  await rejects(completeSalesOrderStock(db, viewer, order2.id, {
    idempotencyKey: key("viewer-completar"),
  }, { now: T0 }), "somente_leitura");
  await rejects(getSalesOrder(db, ctxB, order2.id, { now: T0 }),
    "nao_encontrado");
  await rejects(completeSalesOrderStock(db, ctxB, order2.id, {
    idempotencyKey: key("empresa-b-completar"),
  }, { now: T0 }), "nao_encontrado");
  const cross = await db.queryAs(ownerB,
    `select id from public.sales_order_stock_requirements
     where sales_order_id=$1`, [order2.id]);
  assert.equal(cross.rows.length, 0);
  const crossReservations = await db.queryAs(ownerB,
    `select id from public.stock_reservations
     where source_type='encomenda' and source_id=$1`, [order2.id]);
  assert.equal(crossReservations.rows.length, 0);

  // Contrato: reserva parcial explícita direta também devolve falta.
  const direct = await reserveStock(db, member, {
    // 2.8/A3: encomenda concreta exige existência; o contrato
    // parcial direto usa o tipo sintético *_futura.
    sourceType: "encomenda_futura",
    sourceId: "11111111-2222-4333-8444-555555555555",
    sourceKind: "teste", idempotencyKey: key("contrato-parcial"),
    allowPartial: true,
    items: [{ stockItemId: bolo.ingredientItemId, qty: 5000 }],
  });
  assert.equal(direct.partial, true);
  assert.equal(direct.shortages.length, 1);
  assert.equal(direct.reserved[0].qty, "800");
});
