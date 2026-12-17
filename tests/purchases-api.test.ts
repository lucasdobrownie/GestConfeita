import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveProduct, saveSupplier, saveSupplierItem,
} from "../lib/repositories";
import {
  cancelPurchaseOrder, createGoodsReceipt, getGoodsReceipt,
  getPurchaseOrder, listGoodsReceipts, listPurchaseOrders,
  reverseGoodsReceipt, savePurchaseOrder, transitionPurchaseOrder,
} from "../lib/repositories/purchases";
import {
  getStockItemDetail, postStockOperation, updateStockPolicy,
} from "../lib/repositories/stock";
import { publishRecipe, saveRecipe } from "../lib/repositories/recipes";
import { listPricingReviews } from "../lib/repositories/pricing";
import {
  allocatePurchaseCosts, purchaseTotals,
} from "../lib/domain/purchases";

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const ownerCtx = { userId: ownerA, companyId: A };
const adminCtx = { userId: adminA, companyId: A };
const memberCtx = { userId: memberA, companyId: A };
const viewerCtx = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };

let db: Database;
let keySeq = 0;
const key = () => `compra-${++keySeq}-${Date.now()}`;
const datePlus = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

async function stockItemIdOf(ingredientId: string): Promise<string> {
  const r = await db.adminQuery<{ id: string }>(
    `select id from public.stock_items
     where company_id=$1 and ingredient_id=$2`, [A, ingredientId]);
  return r.rows[0].id;
}
async function makeIngredient(name: string, extra: any = {}) {
  const ingredient = await saveIngredient(db, ownerCtx, {
    name, kind: "ingrediente", baseUnitCode: "g", isActive: true, ...extra,
  });
  return { ingredient, itemId: await stockItemIdOf(ingredient.id) };
}
async function makeSupplier(name: string, extra: any = {}) {
  return saveSupplier(db, ownerCtx, { name, isActive: true, ...extra });
}
async function makeOrder(supplierId: string, items: any[], extra: any = {}) {
  return savePurchaseOrder(db, memberCtx, {
    supplierId, items, freightAmount: 0, discountAmount: 0,
    otherCostsAmount: 0, ...extra,
  });
}
async function confirmOrder(orderId: string) {
  await transitionPurchaseOrder(db, memberCtx, orderId, "enviar");
  return transitionPurchaseOrder(db, memberCtx, orderId, "confirmar");
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-compras'),
      ('${B}','Empresa B','empresa-b-compras');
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
});
after(async () => { await db.close(); });

test("domínio: rateio proporcional confere centavo a centavo", () => {
  const { lines, totals } = allocatePurchaseCosts(
    [{ goodsAmount: 60, qtyBase: 2000 }, { goodsAmount: 40, qtyBase: 1000 }],
    { freight: 10, discount: 5, otherCosts: 2 });
  assert.equal(totals.subtotal.toString(), "100");
  assert.equal(totals.total.toString(), "107");
  assert.equal(lines[0].allocatedFreight.toString(), "6");
  assert.equal(lines[1].allocatedFreight.toString(), "4");
  assert.equal(lines[0].allocatedDiscount.toString(), "3");
  assert.equal(lines[0].acquisitionTotal.toString(), "64.2");
  assert.equal(lines[1].acquisitionTotal.toString(), "42.8");
  // Resíduo de arredondamento fica na última linha; soma exata.
  const odd = allocatePurchaseCosts(
    [{ goodsAmount: 1 }, { goodsAmount: 1 }, { goodsAmount: 1 }],
    { freight: "0.01" });
  const sum = odd.lines.reduce(
    (s, l) => s.add(l.allocatedFreight), odd.lines[0].allocatedFreight.mul(0));
  assert.equal(sum.toString(), "0.01");
  assert.throws(() => purchaseTotals([10], { discount: 11 }),
    /desconto_maior_que_total/);
});

test("pedido rascunho/enviado/confirmado com número sequencial e totais do servidor", async () => {
  const supplier = await makeSupplier("Distribuidora Pedido", {
    paymentTerms: "30 dias", deliveryFee: 15,
  });
  const { itemId } = await makeIngredient("Chocolate pedido");
  const link = await saveSupplierItem(db, memberCtx, supplier.id, {
    stockItemId: itemId, supplierSku: "CHOC-5KG", purchaseQty: 5,
    purchaseUnitCode: "kg", purchasePrice: 150, isPreferred: true,
  });
  const order = await makeOrder(supplier.id, [{
    stockItemId: itemId, supplierItemId: link.id, orderedQty: 10,
    purchaseUnitCode: "kg", unitPrice: 30,
  }], { freightAmount: 20, discountAmount: 5, expectedDeliveryDate: datePlus(3) });
  assert.equal(order.status, "rascunho");
  assert.equal(order.orderNumber, 1);
  assert.equal(order.subtotalAmount, 300);
  assert.equal(order.totalAmount, 315);
  assert.equal(order.paymentTerms, "30 dias"); // snapshot do fornecedor
  assert.equal(order.items[0].packageQty, 5);
  assert.equal(order.items[0].supplierSku, "CHOC-5KG");
  assert.equal(order.items[0].remainingQty, 10);

  // Editar rascunho recalcula; receber rascunho é recusado.
  const edited = await savePurchaseOrder(db, memberCtx, {
    supplierId: supplier.id, freightAmount: 20, discountAmount: 0,
    otherCostsAmount: 0,
    items: [{ stockItemId: itemId, supplierItemId: link.id,
              orderedQty: 10, purchaseUnitCode: "kg", unitPrice: 28 }],
  }, order.id);
  assert.equal(edited.totalAmount, 300);
  await assert.rejects(createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: edited.items[0].id, acceptedQty: 1 }],
  }), (e: any) => e.code === "pedido_nao_recebivel");

  const sent = await transitionPurchaseOrder(db, memberCtx, order.id, "enviar");
  assert.equal(sent.status, "enviado");
  assert.ok(sent.sentAt);
  await assert.rejects(savePurchaseOrder(db, memberCtx, {
    supplierId: supplier.id,
    items: [{ stockItemId: itemId, orderedQty: 1,
              purchaseUnitCode: "kg", unitPrice: 28 }],
  }, order.id), (e: any) => e.code === "pedido_nao_editavel");
  const confirmed = await transitionPurchaseOrder(
    db, memberCtx, order.id, "confirmar");
  assert.equal(confirmed.status, "confirmado");
  assert.ok(confirmed.confirmedAt);

  const second = await makeOrder(supplier.id, [{
    stockItemId: itemId, orderedQty: 1, purchaseUnitCode: "kg",
    unitPrice: 28,
  }]);
  assert.equal(second.orderNumber, 2);
  const list = await listPurchaseOrders(db, viewerCtx,
    { q: "", page: 1, pageSize: 20, status: "confirmado" });
  assert.ok(list.items.some((o) => o.id === order.id));
  await assert.rejects(savePurchaseOrder(db, viewerCtx, {
    supplierId: supplier.id,
    items: [{ stockItemId: itemId, orderedQty: 1,
              purchaseUnitCode: "kg", unitPrice: 1 }],
  }), (e: any) => e.code === "somente_leitura");
});

test("recebimento parcial/total: recusada fora, lote/validade, rateio, médio e histórico uma vez", async () => {
  const supplier = await makeSupplier("Distribuidora Recebimento");
  const { ingredient, itemId } = await makeIngredient("Chocolate recebimento", {
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 20,
    supplierId: supplier.id,
  });
  await updateStockPolicy(db, ownerCtx, itemId,
    { lotTracking: "obrigatorio" });
  // Saldo inicial: 1.000 g a R$ 0,020/g.
  await postStockOperation(db, memberCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 1000, unitCode: "g", unitCost: 0.02,
              lotCode: "INICIAL", expiresAt: datePlus(60) }],
  });
  const order = await makeOrder(supplier.id, [{
    stockItemId: itemId, orderedQty: 4, purchaseUnitCode: "kg",
    unitPrice: 30,
  }], { freightAmount: 12 });
  await confirmOrder(order.id);
  const orderItemId = order.items[0].id;

  const receiptKey = key();
  const payload = {
    idempotencyKey: receiptKey, purchaseOrderId: order.id,
    documentNumber: "NF-123", freightAmount: 6, discountAmount: 3,
    items: [{
      purchaseOrderItemId: orderItemId, acceptedQty: 2, rejectedQty: 0.5,
      rejectionReason: "embalagem avariada", unitPrice: 30,
      lotCode: "LOTE-A", expiresAt: datePlus(90),
    }],
  };
  const receipt = await createGoodsReceipt(db, memberCtx, payload);
  assert.equal(receipt.status, "postado");
  assert.equal(receipt.subtotalAmount, 60);
  assert.equal(receipt.totalAmount, 63); // 60 + 6 frete − 3 desconto
  assert.equal(receipt.items[0].acceptedQty, 2);
  assert.equal(receipt.items[0].rejectedQty, 0.5);
  assert.equal(receipt.items[0].allocatedFreight, 6);
  assert.equal(receipt.items[0].allocatedDiscount, 3);
  assert.equal(receipt.items[0].acquisitionTotalAmount, 63);
  assert.equal(receipt.items[0].acceptedQtyBase, 2000);
  assert.equal(receipt.items[0].acquisitionUnitCostBase, 0.0315);
  assert.ok(receipt.items[0].stockLotId);
  assert.ok(receipt.stockOperationId);

  let detail = await getStockItemDetail(db, ownerCtx, itemId);
  // Recusada fora: 1.000 + 2.000 aceitos; médio (20+63)/3.000.
  assert.equal(detail.item.qtyOnHand, 3000);
  assert.match(detail.item.averageUnitCostFormatted, /0,027667$/);
  const lot = detail.lots.find((l) => l.lotCode === "LOTE-A");
  assert.ok(lot);
  assert.equal(lot.qtyOnHand, 2000);
  assert.equal(lot.expiresAt, datePlus(90));
  assert.equal(lot.supplierId, supplier.id);

  let orderView = await getPurchaseOrder(db, ownerCtx, order.id);
  assert.equal(orderView.status, "parcialmente_recebido");
  assert.equal(orderView.items[0].receivedQty, 2);
  assert.equal(orderView.items[0].remainingQty, 2);

  // Histórico fonte compra uma única vez, mesmo com retry idempotente.
  const historyCount = async () => Number((await db.adminQuery(
    `select count(*) total from public.ingredient_price_history
     where company_id=$1 and ingredient_id=$2 and source='compra'`,
    [A, ingredient.id])).rows[0].total);
  assert.equal(await historyCount(), 1);
  const retry = await createGoodsReceipt(db, memberCtx, payload);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.id, receipt.id);
  assert.equal(await historyCount(), 1);
  detail = await getStockItemDetail(db, ownerCtx, itemId);
  assert.equal(detail.item.qtyOnHand, 3000);
  await assert.rejects(createGoodsReceipt(db, memberCtx, {
    ...payload, freightAmount: 7,
  }), (e: any) => e.code === "idempotencia_conflito");
  // Custo de reposição virou o da compra (com rateio), rotulado.
  assert.equal(detail.item.replacementUnitCost, 0.0315);

  // supplier_items: última compra/preço atualizados.
  const link = (await db.adminQuery(
    `select last_purchase_at, last_purchase_price
     from public.supplier_items
     where company_id=$1 and supplier_id=$2 and stock_item_id=$3`,
    [A, supplier.id, itemId])).rows[0] as any;
  assert.ok(link.last_purchase_at);
  assert.equal(Number(link.last_purchase_price), 30);

  // Recebe o restante e completa o pedido.
  const second = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    freightAmount: 6,
    items: [{ purchaseOrderItemId: orderItemId, acceptedQty: 2,
              lotCode: "LOTE-B", expiresAt: datePlus(120) }],
  });
  assert.equal(second.totalAmount, 66);
  orderView = await getPurchaseOrder(db, ownerCtx, order.id);
  assert.equal(orderView.status, "recebido");
  assert.equal(orderView.items[0].remainingQty, 0);
  detail = await getStockItemDetail(db, ownerCtx, itemId);
  assert.equal(detail.item.qtyOnHand, 5000);
  // Aceitar além do pedido é recusado (pedido já recebido).
  await assert.rejects(createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: orderItemId, acceptedQty: 1,
              lotCode: "LOTE-C", expiresAt: datePlus(120) }],
  }), (e: any) => e.code === "pedido_nao_recebivel");
});

test("rateio entre itens, conversão de embalagem e compra avulsa", async () => {
  const supplier = await makeSupplier("Distribuidora Rateio");
  const leite = await makeIngredient("Leite rateio", {
    baseUnitCode: "ml", densityGPerMl: 1.03,
  });
  const acucar = await makeIngredient("Açúcar rateio");
  // Avulsa: 2 l de leite (base ml) + 3 kg de açúcar, frete/desconto.
  const receipt = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), supplierId: supplier.id,
    reason: "compra urgente sem pedido", freightAmount: 10,
    discountAmount: 5, otherCostsAmount: 2,
    items: [
      { stockItemId: leite.itemId, acceptedQty: 2,
        purchaseUnitCode: "l", unitPrice: 30 },
      { stockItemId: acucar.itemId, acceptedQty: 3,
        purchaseUnitCode: "kg", unitPrice: 20 },
    ],
  });
  assert.equal(receipt.purchaseOrderId, null);
  assert.equal(receipt.subtotalAmount, 120);
  assert.equal(receipt.totalAmount, 127);
  const [leiteLine, acucarLine] = receipt.items;
  assert.equal(leiteLine.acceptedQtyBase, 2000);
  assert.equal(leiteLine.allocatedFreight, 5);
  assert.equal(acucarLine.allocatedFreight, 5);
  assert.equal(leiteLine.acquisitionTotalAmount, 63.5);
  assert.equal(acucarLine.acquisitionTotalAmount, 63.5);
  const leiteDetail = await getStockItemDetail(db, ownerCtx, leite.itemId);
  assert.equal(leiteDetail.item.qtyOnHand, 2000);
  assert.equal(leiteDetail.item.baseUnitCode, "ml");

  // Conversão massa -> volume com densidade: 1,03 kg de leite = 1.000 ml.
  const densityReceipt = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), supplierId: supplier.id,
    reason: "compra por peso",
    items: [{ stockItemId: leite.itemId, acceptedQty: 1.03,
              purchaseUnitCode: "kg", unitPrice: 30 }],
  });
  assert.equal(densityReceipt.items[0].acceptedQtyBase, 1000);
  // Avulsa sem motivo/fornecedor é recusada.
  await assert.rejects(createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), supplierId: supplier.id,
    items: [{ stockItemId: leite.itemId, acceptedQty: 1,
              purchaseUnitCode: "l", unitPrice: 30 }],
  }), (e: any) => e.code === "compra_avulsa_invalida");
  const receipts = await listGoodsReceipts(db, viewerCtx,
    { q: "Rateio", page: 1, pageSize: 20 });
  assert.equal(receipts.total, 2);
});

test("revisão de precificação gerada e preço de venda intacto", async () => {
  const supplier = await makeSupplier("Distribuidora Precificação");
  const { ingredient, itemId } = await makeIngredient("Chocolate precificação", {
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 20,
    supplierId: supplier.id,
  });
  const product = await saveProduct(db, ownerCtx, {
    name: "Brownie compra", status: "ativo", productType: "produzido",
    flavors: [], variants: [{ name: "Lote 15", yieldQty: 15,
                              priceOverride: 50, isActive: true }],
  });
  const variantId = product.variants[0].id;
  const recipe = await saveRecipe(db, ownerCtx, {
    name: "Brownie compra ficha", purpose: "final", yieldQty: 15,
    yieldUnitCode: "un", prepMinutes: 0, ovenMinutes: 0, restMinutes: 0,
    packagingCost: 0, gasCost: 0, energyCost: 0, waterCost: 0,
    laborMinutes: 0, laborRate: 0, markupPct: 100,
    confirmPackagingDuplicate: false,
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: ingredient.id, qty: 500,
      unitCode: "g",
    }] }],
    variantLink: { productVariantId: variantId, recipeVersionId: null,
                   scaleFactor: 1, isPrimary: true },
  });
  await publishRecipe(db, ownerCtx, recipe.id);
  const pendingBefore = (await listPricingReviews(db, ownerCtx, {
    page: 1, pageSize: 50, status: "pendente", variantId,
  })).total;

  const order = await makeOrder(supplier.id, [{
    stockItemId: itemId, orderedQty: 2, purchaseUnitCode: "kg",
    unitPrice: 40,
  }]);
  await confirmOrder(order.id);
  const receipt = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: order.items[0].id, acceptedQty: 2 }],
  });
  assert.equal(receipt.pricingReviewsCreated, 1);
  assert.equal(receipt.priceHistoryIds.length, 1);
  const pendingAfter = await listPricingReviews(db, ownerCtx, {
    page: 1, pageSize: 50, status: "pendente", variantId,
  });
  assert.equal(pendingAfter.total, pendingBefore + 1);
  const price = (await db.adminQuery(
    `select price_override from public.product_variants where id=$1`,
    [variantId])).rows[0] as any;
  assert.equal(Number(price.price_override), 50);
});

test("cancelamento de restante e estorno de recebimento recalculando pedido/médio", async () => {
  const supplier = await makeSupplier("Distribuidora Cancelamento");
  const { itemId } = await makeIngredient("Farinha cancelamento");
  const order = await makeOrder(supplier.id, [{
    stockItemId: itemId, orderedQty: 10, purchaseUnitCode: "kg",
    unitPrice: 5,
  }]);
  await confirmOrder(order.id);
  const receipt = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: order.items[0].id, acceptedQty: 4,
              lotCode: "FAR-1", expiresAt: datePlus(60) }],
  });
  let detail = await getStockItemDetail(db, ownerCtx, itemId);
  assert.equal(detail.item.qtyOnHand, 4000);
  assert.equal(detail.item.averageUnitCost, 0.005);

  // Member não cancela com recebimento; admin cancela o restante.
  await assert.rejects(cancelPurchaseOrder(db, memberCtx, order.id,
    { reason: "fornecedor atrasou" }),
    (e: any) => e.code === "requer_administrador");
  const cancelled = await cancelPurchaseOrder(db, adminCtx, order.id,
    { reason: "fornecedor atrasou o restante" });
  assert.equal(cancelled.status, "cancelado");
  assert.equal(cancelled.items[0].receivedQty, 4);
  assert.equal(cancelled.items[0].cancelledQty, 6);
  assert.equal(cancelled.items[0].remainingQty, 0);

  // Estorno do recebimento (admin): saldo e médio voltam, pedido
  // continua cancelado com recebido zerado, recebimento preservado.
  await assert.rejects(reverseGoodsReceipt(db, memberCtx, receipt.id, {
    idempotencyKey: key(), reasonCode: "erro_conferencia",
  }), (e: any) => e.code === "requer_administrador");
  const reverseKey = key();
  const reversed = await reverseGoodsReceipt(db, adminCtx, receipt.id, {
    idempotencyKey: reverseKey, reasonCode: "erro_conferencia",
    reasonNotes: "quantidade conferida errada",
  });
  assert.equal(reversed.status, "estornado");
  assert.ok(reversed.reversalOperationId);
  detail = await getStockItemDetail(db, ownerCtx, itemId);
  assert.equal(detail.item.qtyOnHand, 0);
  const orderView = await getPurchaseOrder(db, ownerCtx, order.id);
  assert.equal(orderView.status, "cancelado");
  assert.equal(orderView.items[0].receivedQty, 0);
  assert.equal(orderView.items[0].cancelledQty, 6);
  const receiptView = await getGoodsReceipt(db, ownerCtx, receipt.id);
  assert.equal(receiptView.status, "estornado");
  assert.equal(receiptView.items[0].acceptedQty, 4);
  // Retry do mesmo estorno é idempotente; outro estorno é recusado.
  const retry = await reverseGoodsReceipt(db, adminCtx, receipt.id, {
    idempotencyKey: reverseKey, reasonCode: "erro_conferencia",
    reasonNotes: "quantidade conferida errada",
  });
  assert.equal(retry.deduplicated, true);
  await assert.rejects(reverseGoodsReceipt(db, adminCtx, receipt.id, {
    idempotencyKey: key(), reasonCode: "outro",
  }), (e: any) => e.code === "recebimento_estornado");

  // Cancelar sem recebimento: member pode, restante inteiro cancela.
  const order2 = await makeOrder(supplier.id, [{
    stockItemId: itemId, orderedQty: 2, purchaseUnitCode: "kg",
    unitPrice: 5,
  }]);
  const cancelled2 = await cancelPurchaseOrder(db, memberCtx, order2.id,
    { reason: "desisti da compra" });
  assert.equal(cancelled2.status, "cancelado");
  assert.equal(cancelled2.items[0].cancelledQty, 2);
});

test("estorno bloqueado quando o lote já foi consumido", async () => {
  const supplier = await makeSupplier("Distribuidora Consumo");
  const { itemId } = await makeIngredient("Manteiga consumo");
  const receipt = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), supplierId: supplier.id,
    reason: "compra avulsa teste",
    items: [{ stockItemId: itemId, acceptedQty: 1,
              purchaseUnitCode: "kg", unitPrice: 40,
              lotCode: "MAN-1", expiresAt: datePlus(30) }],
  });
  await postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 400, unitCode: "g" }],
  });
  await assert.rejects(reverseGoodsReceipt(db, adminCtx, receipt.id, {
    idempotencyKey: key(), reasonCode: "erro",
  }), (e: any) => e.code === "estorno_sem_saldo"
    && /consumido/.test(e.message));
  const view = await getGoodsReceipt(db, ownerCtx, receipt.id);
  assert.equal(view.status, "postado");
});

test("RLS: duas empresas e papéis não cruzam compras", async () => {
  const supplier = await makeSupplier("Distribuidora Isolamento");
  const { itemId } = await makeIngredient("Item isolamento");
  const order = await makeOrder(supplier.id, [{
    stockItemId: itemId, orderedQty: 1, purchaseUnitCode: "kg",
    unitPrice: 10,
  }]);
  await confirmOrder(order.id);
  const receipt = await createGoodsReceipt(db, memberCtx, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: order.items[0].id, acceptedQty: 1 }],
  });
  // Empresa B não lê nem movimenta pedido/recebimento de A.
  await assert.rejects(getPurchaseOrder(db, ctxB, order.id),
    (e: any) => e.code === "nao_encontrado");
  await assert.rejects(getGoodsReceipt(db, ctxB, receipt.id),
    (e: any) => e.code === "nao_encontrado");
  const listB = await listPurchaseOrders(db, ctxB,
    { q: "", page: 1, pageSize: 20 });
  assert.equal(listB.total, 0);
  await assert.rejects(createGoodsReceipt(db, ctxB, {
    idempotencyKey: key(), purchaseOrderId: order.id,
    items: [{ purchaseOrderItemId: order.items[0].id, acceptedQty: 1 }],
  }), (e: any) => e.code === "pedido_nao_encontrado");
  // FK composta barra insert direto cruzado mesmo com IDs reais.
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.purchase_order_items(
       company_id, purchase_order_id, stock_item_id, ordered_qty,
       purchase_unit_code, unit_price, line_total)
     values ($1,$2,$3,1,'kg',1,1)`, [B, order.id, itemId]));
  const crossRead = await db.queryAs(viewerA,
    `select * from public.purchase_orders_operational where company_id=$1`, [B]);
  assert.equal(crossRead.rows.length, 0);
  // Viewer lê, mas não recebe nem cancela.
  const viewerList = await listGoodsReceipts(db, viewerCtx,
    { q: "", page: 1, pageSize: 5 });
  assert.ok(viewerList.total >= 1);
  await assert.rejects(createGoodsReceipt(db, viewerCtx, {
    idempotencyKey: key(), supplierId: supplier.id, reason: "teste",
    items: [{ stockItemId: itemId, acceptedQty: 1,
              purchaseUnitCode: "kg", unitPrice: 10 }],
  }), (e: any) => e.code === "somente_leitura");
  // Recebimento postado é imutável inclusive via SQL direto.
  await assert.rejects(db.adminExec(
    `update public.goods_receipt_items set accepted_qty = 99
     where id = '${receipt.items[0].id}'`));
  await assert.rejects(db.adminExec(
    `delete from public.goods_receipts where id = '${receipt.id}'`));
});
