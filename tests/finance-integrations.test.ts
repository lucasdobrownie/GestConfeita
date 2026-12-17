import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  advanceConversionCents, cardNetCents, cmvFromConsumptionCents,
  productionLossTargetCents, recifeDate, roundedCents,
  splitOrderRevenue,
} from "../lib/domain/finance-integrations";
import {
  saveIngredient, saveProduct, saveSupplier,
} from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import {
  getStockItemDetail, postStockOperation, reverseStockOperation,
} from "../lib/repositories/stock";
import {
  createGoodsReceipt, getGoodsReceipt, reverseGoodsReceipt,
  savePurchaseOrder, transitionPurchaseOrder,
} from "../lib/repositories/purchases";
import {
  createSalesOrder, getSalesOrder, transitionSalesOrder,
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
  createProductionOrders, getProductionOrder,
} from "../lib/repositories/production-orders";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  allocateFinanceAdvance, cancelFinanceEntry, createFinanceEntry,
  createFinanceSettlement, listFinanceCategories,
  reverseFinanceSettlement, saveFinanceAccount, updateFinanceEntry,
} from "../lib/repositories/finance";
import {
  getFinanceIntegrationsStatus, runFinanceBackfill,
} from "../lib/repositories/finance-integrations";
import {
  customerSchema, financeAccountSchema, financeAllocateAdvanceSchema,
  financeCancelEntrySchema, financeEntrySchema,
  financeEntryUpdateSchema, financeReverseSettlementSchema,
  financeSettlementSchema, parseOrThrow, productionDemandsQuerySchema,
  productionOrderActionSchema, productionOrderCreateSchema,
  productionSettingsSchema, productionStepActionSchema,
  salesOrderSchema, salesPaymentSchema, salesTransitionSchema,
} from "../lib/validation";

// Fase 7, etapa 2 — integrações financeiras idempotentes das
// encomendas, compras/estoque e produção, conta padrão das baixas
// espelhadas, proteções do financeiro manual, backfill conferido,
// RLS/papéis e o exemplo do plano §3.8 na parte desta etapa.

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

// 16/12/2026 12:00 em Recife (UTC-3).
const T0 = new Date("2026-12-16T15:00:00.000Z");
const MONDAY = "2026-12-21T17:00:00.000Z";
const JAN5 = new Date("2027-01-05T15:00:00.000Z");
const JAN6 = new Date("2027-01-06T15:00:00.000Z");
const JAN9 = new Date("2027-01-09T15:00:00.000Z");
const JAN10 = new Date("2027-01-10T15:00:00.000Z");

let db: Database;
let seq = 0;
let customerId = "";
let customerBId = "";
let bancoId = "";
let maquininhaId = "";
let caixaId = "";
let mirroredEntryId = "";
let mirroredSettlementId = "";

const key = (label: string) => `${label}-${++seq}-integracao`;
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};
const sqlRejects = async (p: Promise<unknown>, pattern: RegExp) => {
  await assert.rejects(p, (e: any) => pattern.test(e.message),
    `esperava SQL rejeitar ${pattern}`);
};

async function one(sql: string, params: unknown[] = []) {
  return (await db.adminQuery(sql, params)).rows[0] as any;
}
async function countSql(sql: string, params: unknown[] = []) {
  const row = await one(sql, params);
  return Number(row.total ?? row.count ?? 0);
}
async function sumCents(sql: string, params: unknown[] = []) {
  const row = await one(sql, params);
  return Math.round(Number(row.total ?? 0) * 100);
}
async function financeCounts(companyId = A) {
  const row = await one(
    `select
       (select count(*) from public.financial_integration_events
         where company_id=$1) as events,
       (select count(*) from public.financial_entries
         where company_id=$1) as entries,
       (select count(*) from public.financial_settlements
         where company_id=$1) as settlements,
       (select count(*) from public.financial_accrual_postings
         where company_id=$1) as postings`,
    [companyId]);
  return {
    events: Number(row.events), entries: Number(row.entries),
    settlements: Number(row.settlements),
    postings: Number(row.postings),
  };
}
async function postingSumCents(systemKey: string, orderId?: string) {
  return sumCents(
    `select coalesce(sum(p.amount),0) as total
     from public.financial_accrual_postings p
     join public.financial_categories c
       on c.company_id=p.company_id and c.id=p.category_id
     where p.company_id=$1 and c.system_key=$2
       and ($3::uuid is null or p.sales_order_id=$3)`,
    [A, systemKey, orderId ?? null]);
}
async function accountMap(ctx: any) {
  const status = await getFinanceIntegrationsStatus(db, ctx);
  return new Map(status.accounts.map((a: any) => [a.name, a]));
}
async function balanceByName(ctx: any, name: string) {
  return (await accountMap(ctx)).get(name)?.balanceCents ?? 0;
}
async function orderFinance(orderId: string, ctx: any = owner,
  now: Date = T0) {
  const detail = await getSalesOrder(db, ctx, orderId, { now });
  return detail.finance;
}
async function settlementForPayment(paymentId: string) {
  const row = await one(
    `select id from public.financial_settlements
     where company_id=$1 and sales_order_payment_id=$2
       and integration_role='pagamento_encomenda'`,
    [A, paymentId]);
  return row.id as string;
}
async function categoryId(systemKey: string, ctx: any = owner) {
  const categories = await listFinanceCategories(db, ctx);
  return categories.items.find((c: any) =>
    c.systemKey === systemKey)!.id;
}

async function quickOrder(amount: number, extra: any = {},
  ctx: any = member, cust: string = customerId, now: Date = T0) {
  return createSalesOrder(db, ctx, parseOrThrow(salesOrderSchema, {
    mode: "pedido_rapido", customerId: cust,
    items: [{
      clientKey: `item-${++seq}`, itemKind: "personalizado",
      name: "Bolo financeiro", quantity: 1, unitPrice: amount,
    }],
    scheduledStartAt: MONDAY, depositRequiredPct: 50,
    ...extra,
  }), { now });
}
async function pay(orderId: string, extra: any, ctx: any = member,
  now: Date = T0) {
  return registerSalesPayment(db, ctx, orderId,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", idempotencyKey: key("pay"),
      ...extra,
    }), null, { now });
}
async function transitionOrder(orderId: string, extra: any,
  ctx: any = member, now: Date = T0) {
  return transitionSalesOrder(db, ctx, orderId,
    parseOrThrow(salesTransitionSchema, extra), { now });
}
async function stockItemOf(column: string, id: string,
  companyId = A) {
  const row = await one(
    `select id from public.stock_items
     where company_id=$1 and ${column}=$2`, [companyId, id]);
  return row.id as string;
}
async function makeIngredient(name: string) {
  const ingredient = await saveIngredient(db, owner, {
    name, kind: "ingrediente", baseUnitCode: "g", isActive: true,
  });
  return {
    ingredient,
    itemId: await stockItemOf("ingredient_id", ingredient.id),
  };
}
async function purchaseReceipt(input: {
  name: string; qty: number; unitPrice: number;
  paymentTerms?: string; receivedAt?: string;
}) {
  const supplier = await saveSupplier(db, owner, {
    name: `Fornecedor ${input.name}`, isActive: true,
    paymentTerms: input.paymentTerms ?? null,
  });
  const { ingredient, itemId } = await makeIngredient(
    `Ingrediente ${input.name}`);
  const order = await savePurchaseOrder(db, member, {
    supplierId: supplier.id,
    paymentTerms: input.paymentTerms ?? null,
    freightAmount: 0, discountAmount: 0, otherCostsAmount: 0,
    items: [{
      stockItemId: itemId, orderedQty: input.qty,
      purchaseUnitCode: "g", unitPrice: input.unitPrice,
    }],
  });
  await transitionPurchaseOrder(db, member, order.id, "enviar");
  await transitionPurchaseOrder(db, member, order.id, "confirmar");
  const payload = {
    idempotencyKey: key("recebimento"), purchaseOrderId: order.id,
    receivedAt: input.receivedAt ?? T0.toISOString(),
    freightAmount: 0, discountAmount: 0, otherCostsAmount: 0,
    items: [{
      purchaseOrderItemId: order.items[0].id,
      acceptedQty: input.qty, unitPrice: input.unitPrice,
    }],
  };
  const receipt = await createGoodsReceipt(db, member, payload);
  return { supplier, ingredient, itemId, order, receipt, payload };
}
async function makeProduced(input: {
  name: string; ingredientId: string; yieldQty: number;
  ingredientQty: number; price: number;
}) {
  const recipe = await saveRecipe(db, owner, {
    purpose: "final", prepMinutes: 30, ovenMinutes: 40,
    restMinutes: 20, packagingCost: 0, gasCost: 0, energyCost: 0,
    laborMinutes: 10, laborRate: 0, markupPct: 99,
    confirmPackagingDuplicate: false,
    name: `Ficha ${input.name}`, yieldQty: input.yieldQty,
    yieldUnitCode: "un",
    sections: [
      { kind: "massa", title: "Massa", instructions: "Misturar.",
        items: [{ type: "ingrediente",
          ingredientId: input.ingredientId,
          qty: input.ingredientQty, unitCode: "g" }] },
      { kind: "montagem", title: "Montagem",
        instructions: "Montar.", items: [] },
    ],
  } as any);
  const published = await publishRecipe(db, owner, recipe.id);
  const product = await saveProduct(db, owner, {
    name: `Bolo ${input.name}`, status: "ativo",
    productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: input.price }],
  });
  const variantId = product.variants[0].id;
  await saveVariantLink(db, owner, recipe.id, {
    productVariantId: variantId,
    recipeVersionId: published.publishedVersionId,
    scaleFactor: 1, isPrimary: true,
  });
  return { variantId, recipeId: recipe.id };
}
async function demandsOf(orderId: string, now: Date = T0) {
  return (await listProductionDemands(db, owner,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId: orderId, pageSize: 100,
    }), { now })).items;
}
async function produceDemand(demandId: string, qtyGood: number,
  qtyLost: number, now: Date) {
  const created = await createProductionOrders(db, member,
    parseOrThrow(productionOrderCreateSchema, {
      idempotencyKey: key("ordem-producao"),
      allocations: [{ demandId }],
    }), { now });
  const productionOrderId = created.items[0].item.id;
  await actionProductionOrder(db, member, productionOrderId,
    parseOrThrow(productionOrderActionSchema, {
      action: "iniciar", acknowledgeShortage: true,
    }), { now });
  let detail = await getProductionOrder(db, owner,
    productionOrderId, { now });
  for (const step of detail.steps) {
    if (["concluida", "ignorada"].includes(step.status)) continue;
    detail = await actionProductionStep(db, member,
      productionOrderId, step.id,
      parseOrThrow(productionStepActionSchema, {
        action: "concluir", acknowledgeShortage: true,
      }), { now }) as any;
  }
  detail = await getProductionOrder(db, owner, productionOrderId,
    { now });
  return actionProductionOrder(db, member, productionOrderId,
    parseOrThrow(productionOrderActionSchema, {
      action: "concluir", acknowledgeShortage: true,
      idempotencyKey: key("concluir-producao"),
      allocations: [{
        allocationId: detail.allocations[0].id, qtyGood, qtyLost,
      }],
    }), { now });
}
async function createAccount(name: string, kind: string,
  isDefault = false) {
  return saveFinanceAccount(db, owner,
    parseOrThrow(financeAccountSchema, {
      name, kind, openingBalance: 0, openingDate: "2026-12-01",
      isActive: true, isDefault,
    }), undefined, { now: T0 });
}
async function markDefault(id: string, name: string, kind: string) {
  return saveFinanceAccount(db, owner,
    parseOrThrow(financeAccountSchema, {
      name, kind, openingBalance: 0, openingDate: "2026-12-01",
      isActive: true, isDefault: true,
    }), id, { now: T0 });
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-integracoes'),
      ('${B}','Empresa B','empresa-b-integracoes');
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
  const salesSettings = {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0,
    defaultDeliveryFee: 0, discountLimitPct: 10,
    allowConfirmWithShortage: true,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  };
  await saveSalesSettings(db, owner, salesSettings);
  await saveSalesSettings(db, ctxB, salesSettings);
  const customer = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Maria Integrações",
      contacts: [{ kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true }],
    }));
  customerId = customer.id;
  const customerB = await saveCustomer(db, ctxB,
    parseOrThrow(customerSchema, {
      name: "Maria Empresa B",
      contacts: [{ kind: "whatsapp", value: "81999997777",
        isPrimary: true, canMessage: true }],
    }));
  customerBId = customerB.id;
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

test("domínio puro das integrações", () => {
  assert.equal(roundedCents("1.005"), 101);
  assert.equal(roundedCents("-1.005"), -101);
  assert.equal(roundedCents("2.674"), 267);
  assert.deepEqual(splitOrderRevenue({
    subtotalCents: 30000, itemDiscountCents: 2000,
    orderDiscountCents: 1000, deliveryFeeCents: 3000,
    totalCents: 30000,
  }), { productsCents: 27000, deliveryFeeCents: 3000,
    totalCents: 30000 });
  assert.throws(() => splitOrderRevenue({
    subtotalCents: 10000, itemDiscountCents: 0,
    orderDiscountCents: 0, deliveryFeeCents: 0, totalCents: 9999,
  }), /receita_nao_fecha_com_total/);
  assert.deepEqual(cardNetCents(60000, null),
    { netCents: 60000, feeCents: 0 });
  assert.deepEqual(cardNetCents(60000, 1800),
    { netCents: 58200, feeCents: 1800 });
  assert.throws(() => cardNetCents(10000, 10000),
    /taxa_cartao_invalida/);
  assert.equal(advanceConversionCents(120000, 100000), 100000);
  assert.equal(advanceConversionCents(40000, 100000), 40000);
  assert.equal(productionLossTargetCents({
    materialCost: "230", qtyGood: "21", qtyLost: "2",
  }), 2000);
  assert.equal(productionLossTargetCents({
    materialCost: "100", incidentExtraCost: "10",
    qtyGood: "9", qtyLost: "1",
  }), 1900);
  assert.equal(cmvFromConsumptionCents("250", 2000), 23000);
  assert.equal(cmvFromConsumptionCents("10", 2000), 0);
  assert.equal(recifeDate("2026-12-17T02:30:00.000Z"),
    "2026-12-16");
});

test("empresa nova sem conta: categorias ensure e conta a definir",
  async () => {
    assert.equal(await countSql(
      `select count(*) total from public.financial_categories
       where company_id=$1`, [B]), 0);
    const order = await quickOrder(200, {}, ctxB, customerBId);
    const paid = await pay(order.id, { amount: 100 }, ctxB);
    assert.equal(paid.order.status, "confirmado");
    assert.equal(await countSql(
      `select count(*) total from public.financial_categories
       where company_id=$1`, [B]), 24);
    const status = await getFinanceIntegrationsStatus(db, ctxB);
    const system = status.accounts.find((a: any) => a.isSystem);
    assert.equal(system?.name, "A definir (integrações)");
    assert.equal(system?.balanceCents, 10000);
    const account = await one(
      `select opening_balance from public.financial_accounts
       where company_id=$1 and is_system`, [B]);
    assert.equal(Number(account.opening_balance), 0);
    const finance = await orderFinance(order.id, ctxB);
    assert.equal(finance.entry.amountCents, 20000);
    assert.equal(finance.entry.allocatedCents, 10000);
    assert.equal(finance.entry.openCents, 10000);
    assert.equal(finance.advanceCents, 10000);
    assert.equal(finance.revenueCents, 0);
    // RLS: outra empresa não lê a encomenda nem os títulos.
    await rejects(getSalesOrder(db, owner, order.id, { now: T0 }),
      "nao_encontrado");
    const visible = await db.queryAs(ownerA,
      `select count(*) total from public.financial_entries
       where company_id=$1`, [B]);
    assert.equal(Number((visible.rows[0] as any).total), 0);
  });

test("exemplo §3.8: sinal, produção, perda, cartão, entrega e CMV",
  async () => {
    const banco = await createAccount("Banco", "banco", true);
    const maquininha = await createAccount(
      "Maquininha", "maquininha");
    bancoId = banco.id;
    maquininhaId = maquininha.id;

    const purchase = await purchaseReceipt({
      name: "exemplo", qty: 300, unitPrice: 1,
      paymentTerms: "30 dias",
    });
    assert.equal(purchase.receipt.totalAmount, 300);
    assert.equal(purchase.receipt.finance.entries.length, 1);
    assert.equal(purchase.receipt.finance.entries[0].role,
      "compra_titulo");
    assert.equal(purchase.receipt.finance.entries[0].amountCents,
      30000);
    assert.equal(purchase.receipt.finance.entries[0].openCents,
      30000);
    assert.equal(purchase.receipt.finance.entries[0].dueDate,
      "2026-12-16");
    const purchaseCategory = await one(
      `select c.system_key from public.financial_entries e
       join public.financial_categories c
         on c.company_id=e.company_id and c.id=e.category_id
       where e.company_id=$1 and e.id=$2`,
      [A, purchase.receipt.finance.entries[0].id]);
    assert.equal(purchaseCategory.system_key, "estoque_insumos");
    assert.equal((await financeCounts()).postings, 0);

    const produced = await makeProduced({
      name: "exemplo", ingredientId: purchase.ingredient.id,
      yieldQty: 23, ingredientQty: 230, price: 44,
    });
    const order = await createSalesOrder(db, member,
      parseOrThrow(salesOrderSchema, {
        mode: "pedido_rapido", customerId,
        items: [{
          clientKey: "exemplo", itemKind: "catalogo",
          productVariantId: produced.variantId, quantity: 23,
        }],
        scheduledStartAt: "2027-01-10T17:00:00.000Z",
        depositRequiredPct: 40,
        orderDiscountType: "valor", orderDiscountValue: 12,
        orderDiscountReason: "desconto combinado",
      }), { now: T0 });
    assert.equal(order.totalAmount, 1000);

    const deposit = await pay(order.id, { amount: 400 });
    assert.equal(deposit.order.status, "confirmado");
    let finance = await orderFinance(order.id);
    assert.equal(finance.entry.amountCents, 100000);
    assert.equal(finance.entry.allocatedCents, 40000);
    assert.equal(finance.entry.openCents, 60000);
    assert.equal(finance.advanceCents, 40000);
    assert.equal(finance.revenueCents, 0);
    assert.equal(await balanceByName(owner, "Banco"), 40000);
    assert.equal(await balanceByName(owner, "Maquininha"), 0);

    const [demand] = await demandsOf(order.id, JAN5);
    await produceDemand(demand.id, 21, 2, JAN5);
    finance = await orderFinance(order.id, owner, JAN5);
    assert.equal(finance.lossCents, 2000);
    assert.equal(finance.cmvCents, 0);
    assert.equal(finance.revenueCents, 0);
    assert.equal(finance.advanceCents, 40000);

    const remaining = (await demandsOf(order.id, JAN6))
      .find((d: any) => d.qtyRemainingToAllocate > 0);
    assert.ok(remaining);
    await produceDemand(remaining.id, 2, 0, JAN6);
    const stock = await getStockItemDetail(db, owner,
      purchase.itemId);
    assert.ok(Math.abs(stock.item.qtyOnHand - 50) < 0.001,
      `estoque restante esperado ~50g, veio ${stock.item.qtyOnHand}`);
    finance = await orderFinance(order.id, owner, JAN6);
    assert.equal(finance.lossCents, 2000);
    assert.equal(finance.cmvCents, 0);

    const balanceKey = key("saldo-cartao");
    const balanceInput = {
      kind: "saldo", method: "cartao_credito", amount: 600,
      feeAmount: 18, paidAt: JAN9.toISOString(),
      idempotencyKey: balanceKey,
    };
    const balance = await pay(order.id, balanceInput, member, JAN9);
    assert.equal(balance.payment.feeAmount, 18);
    assert.equal(balance.payment.netAmount, 582);
    finance = await orderFinance(order.id, owner, JAN9);
    assert.equal(finance.entry.allocatedCents, 100000);
    assert.equal(finance.entry.openCents, 0);
    assert.equal(finance.advanceCents, 100000);
    assert.equal(finance.feeCents, 1800);
    assert.equal(finance.revenueCents, 0);
    assert.equal(await balanceByName(owner, "Maquininha"), 58200);

    await transitionOrder(order.id, { action: "pronto" },
      member, JAN10);
    const deliveryKey = key("entrega-exemplo");
    const delivered = await transitionOrder(order.id, {
      action: "entregar", idempotencyKey: deliveryKey,
    }, member, JAN10);
    assert.equal(delivered.status, "entregue");
    finance = await orderFinance(order.id, owner, JAN10);
    assert.equal(finance.revenueCents, 100000);
    assert.equal(finance.advanceCents, 0);
    assert.equal(finance.cmvCents, 23000);
    assert.equal(finance.lossCents, 2000);
    assert.equal(finance.feeCents, 1800);
    assert.equal(finance.revenueCents - finance.cmvCents
      - finance.lossCents - finance.feeCents, 73200);

    const rentCategory = await categoryId("aluguel");
    const rent = await createFinanceEntry(db, member,
      parseOrThrow(financeEntrySchema, {
        kind: "pagar", description: "Aluguel de janeiro",
        categoryId: rentCategory, counterpartyName: "Imobiliária",
        accrualDate: "2027-01-10", dueDate: "2027-01-10",
        amount: 500, idempotencyKey: key("aluguel"),
      }));
    await createFinanceSettlement(db, member,
      parseOrThrow(financeSettlementSchema, {
        accountId: bancoId, direction: "saida", amount: 500,
        settledAt: JAN10.toISOString(), method: "pix",
        description: "Pagamento do aluguel",
        allocations: [{ entryId: rent.entry!.id, amount: 500 }],
        idempotencyKey: key("baixa-aluguel"),
      }), { now: JAN10 });
    assert.equal(await balanceByName(owner, "Banco"), -10000);
    assert.equal(await balanceByName(owner, "Maquininha"), 58200);
    assert.equal(await balanceByName(owner, "Banco")
      + await balanceByName(owner, "Maquininha"), 48200);
    const receiptView = await getGoodsReceipt(db, owner,
      purchase.receipt.id);
    assert.equal(receiptView.finance.entries[0].openCents, 30000);
    const january = await sumCents(
      `select coalesce(sum(case
          when c.kind='receita' then p.amount else -p.amount end),0)
          as total
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1 and c.kind in ('receita','custo','despesa')
         and p.accrual_date >= date '2027-01-01'
         and p.accrual_date < date '2027-02-01'`, [A]);
    assert.equal(january - 50000, 23200);

    const beforeRetry = await financeCounts();
    const replayPay = await pay(order.id, balanceInput, member,
      JAN10);
    assert.equal(replayPay.replayed, true);
    await transitionOrder(order.id, {
      action: "entregar", idempotencyKey: deliveryKey,
    }, member, JAN10);
    const replayReceipt = await createGoodsReceipt(db, member,
      purchase.payload);
    assert.equal(replayReceipt.deduplicated, true);
    assert.deepEqual(await financeCounts(), beforeRetry);
  });

test("fluxo com desconto/entrega, conta padrão, cartão sem taxa e proteções",
  async () => {
    const caixa = await createAccount("Caixa", "caixa");
    caixaId = caixa.id;
    const bancoBefore = await balanceByName(owner, "Banco");
    const maqBefore = await balanceByName(owner, "Maquininha");
    const order = await quickOrder(300, {
      fulfillment: "entrega", deliveryFee: 30,
      deliveryAddress: {
        label: "Casa", street: "Rua A", number: "1",
        city: "Recife", state: "PE",
      },
      items: [{
        clientKey: "fluxo", itemKind: "personalizado",
        name: "Bolo com entrega", quantity: 1, unitPrice: 300,
        discountAmount: 20,
      }],
      orderDiscountType: "valor", orderDiscountValue: 10,
      orderDiscountReason: "cliente fiel",
    });
    assert.equal(order.totalAmount, 300);

    await pay(order.id, { kind: "parcial", amount: 100 });
    let finance = await orderFinance(order.id);
    assert.equal(finance.entry, null);
    assert.equal(finance.advanceCents, 10000);
    assert.equal(finance.revenueCents, 0);
    assert.equal(await balanceByName(owner, "Banco"),
      bancoBefore + 10000);

    const deposit = await pay(order.id, { amount: 50 });
    assert.equal(deposit.order.status, "confirmado");
    finance = await orderFinance(order.id);
    assert.equal(finance.entry.amountCents, 30000);
    assert.equal(finance.entry.allocatedCents, 15000);
    assert.equal(finance.entry.openCents, 15000);
    assert.equal(finance.advanceCents, 15000);
    assert.equal(finance.revenueCents, 0);
    mirroredEntryId = finance.entry.id;
    mirroredSettlementId = await settlementForPayment(
      deposit.payment.id);

    await rejects(updateFinanceEntry(db, admin, mirroredEntryId,
      parseOrThrow(financeEntryUpdateSchema, { amount: 301 })),
    "lancamento_espelhado");
    await rejects(cancelFinanceEntry(db, admin, mirroredEntryId,
      parseOrThrow(financeCancelEntrySchema, {
        reason: "tentativa manual",
      }), { now: T0 }), "lancamento_espelhado");
    await rejects(createFinanceSettlement(db, member,
      parseOrThrow(financeSettlementSchema, {
        accountId: bancoId, direction: "entrada", amount: 1,
        method: "pix",
        allocations: [{ entryId: mirroredEntryId, amount: 1 }],
        idempotencyKey: key("baixa-manual-espelhada"),
      }), { now: T0 }), "lancamento_espelhado");
    await rejects(reverseFinanceSettlement(db, admin,
      mirroredSettlementId,
      parseOrThrow(financeReverseSettlementSchema, {
        reason: "tentativa manual",
        idempotencyKey: key("estorno-manual-espelhado"),
      }), { now: T0 }), "lancamento_espelhado");
    await rejects(allocateFinanceAdvance(db, member,
      mirroredSettlementId,
      parseOrThrow(financeAllocateAdvanceSchema, {
        entryId: mirroredEntryId, amount: 1,
      })), "lancamento_espelhado");
    await rejects(pay(order.id, { amount: 1 }, viewer),
      "somente_leitura");
    await rejects(transitionOrder(order.id,
      { action: "pronto" }, viewer), "somente_leitura");
    await rejects(runFinanceBackfill(db, member,
      { idempotencyKey: key("backfill-member") }, { now: T0 }),
    "requer_administrador");
    // Matriz: status financeiro é restrito; viewer não lê.
    await rejects(getFinanceIntegrationsStatus(db, viewer),
      "financeiro_restrito");

    await markDefault(caixaId, "Caixa", "caixa");
    await pay(order.id, { kind: "parcial", amount: 50 });
    assert.equal(await balanceByName(owner, "Caixa"), 5000);
    await markDefault(bancoId, "Banco", "banco");

    await completeProductionForSalesOrder(db, member, order.id,
      { now: T0 });
    await transitionOrder(order.id, { action: "pronto" });
    const card = await pay(order.id, {
      kind: "saldo", method: "cartao_debito", amount: 100,
    });
    assert.equal(card.payment.feeAmount, null);
    assert.equal(card.payment.netAmount, 100);
    assert.equal(await balanceByName(owner, "Maquininha"),
      maqBefore + 10000);
    finance = await orderFinance(order.id);
    assert.equal(finance.feeCents, 0);
    assert.equal(finance.advanceCents, 30000);
    assert.ok((await getFinanceIntegrationsStatus(db, owner))
      .pending.cardFeeUnknown >= 1);

    await transitionOrder(order.id, { action: "entregar" });
    finance = await orderFinance(order.id);
    assert.equal(finance.revenueCents, 30000);
    assert.equal(finance.advanceCents, 0);
    assert.equal(finance.entry.openCents, 0);
    assert.equal(await postingSumCents("venda_produtos", order.id),
      27000);
    assert.equal(await postingSumCents("taxa_entrega", order.id),
      3000);
  });

test("confirmar com dispensa e retry não duplicam título", async () => {
  const order = await quickOrder(100);
  const confirmKey = key("confirmar-dispensa");
  const input = {
    action: "confirmar", waiveDeposit: true,
    reason: "cliente antigo, sinal dispensado",
    idempotencyKey: confirmKey,
  };
  const confirmed = await transitionOrder(order.id, input, admin);
  assert.equal(confirmed.status, "confirmado");
  const beforeRetry = await financeCounts();
  await transitionOrder(order.id, input, admin);
  assert.deepEqual(await financeCounts(), beforeRetry);
  const finance = await orderFinance(order.id);
  assert.equal(finance.entry.amountCents, 10000);
  assert.equal(finance.entry.openCents, 10000);
  assert.equal(finance.advanceCents, 0);
});

test("cancelamento com retenção parcial e reembolso restante",
  async () => {
    const order = await quickOrder(200);
    await pay(order.id, { amount: 100 });
    const cancelKey = key("cancelar-retencao");
    const cancelInput = {
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "cliente desistiu após o sinal",
      idempotencyKey: cancelKey,
    };
    await transitionOrder(order.id, cancelInput, admin);
    const beforeRetry = await financeCounts();
    await transitionOrder(order.id, cancelInput, admin);
    assert.deepEqual(await financeCounts(), beforeRetry);
    let finance = await orderFinance(order.id);
    assert.equal(finance.entry.status, "cancelado");
    assert.equal(finance.entry.openCents, 0);
    assert.equal(finance.refundEntry.amountCents, 10000);
    assert.equal(finance.refundEntry.openCents, 10000);
    assert.equal(finance.advanceCents, 10000);
    assert.equal(finance.revenueCents, 0);

    await pay(order.id, {
      kind: "retencao", method: "outro", amount: 30,
      reversalReason: "retenção combinada no cancelamento",
    }, admin);
    finance = await orderFinance(order.id);
    assert.equal(finance.revenueCents, 3000);
    assert.equal(finance.advanceCents, 7000);
    assert.equal(finance.refundEntry.openCents, 7000);

    const bancoBefore = await balanceByName(owner, "Banco");
    await pay(order.id, {
      kind: "reembolso", method: "pix", amount: 70,
      reversalReason: "devolução do restante",
    }, admin);
    finance = await orderFinance(order.id);
    assert.equal(finance.advanceCents, 0);
    assert.equal(finance.refundEntry.openCents, 0);
    assert.equal(await balanceByName(owner, "Banco"),
      bancoBefore - 7000);
  });

test("cancelamento com crédito e estorno do crédito", async () => {
  const order = await quickOrder(200);
  await pay(order.id, { amount: 100 });
  await transitionOrder(order.id, {
    action: "cancelar", cancellationReasonCode: "cliente_desistiu",
    reason: "cliente desistiu e preferiu crédito",
  }, admin);
  const credit = await pay(order.id, {
    kind: "credito", method: "outro", amount: 100,
    reversalReason: "cliente preferiu crédito",
  }, admin);
  let finance = await orderFinance(order.id);
  assert.equal(finance.advanceCents, 10000);
  assert.equal(finance.refundEntry.openCents, 0);
  assert.equal(finance.revenueCents, 0);

  await pay(order.id, {
    kind: "estorno", method: "outro", amount: 100,
    reversalOfId: credit.payment.id,
    reversalReason: "crédito lançado por engano",
  }, admin);
  finance = await orderFinance(order.id);
  assert.equal(finance.advanceCents, 10000);
  assert.equal(finance.refundEntry.openCents, 10000);

  await pay(order.id, {
    kind: "reembolso", method: "pix", amount: 100,
    reversalReason: "devolução após estorno do crédito",
  }, admin);
  finance = await orderFinance(order.id);
  assert.equal(finance.advanceCents, 0);
  assert.equal(finance.refundEntry.openCents, 0);
});

test("estorno de sinal no cartão reverte caixa, adiantamento e taxa",
  async () => {
    const maqBefore = await balanceByName(owner, "Maquininha");
    const order = await quickOrder(200);
    const deposit = await pay(order.id, {
      amount: 100, method: "cartao_credito", feeAmount: 10,
    });
    let finance = await orderFinance(order.id);
    assert.equal(finance.advanceCents, 10000);
    assert.equal(finance.feeCents, 1000);
    assert.equal(await balanceByName(owner, "Maquininha"),
      maqBefore + 9000);

    const reversalKey = key("estorno-sinal-cartao");
    const reversalInput = {
      kind: "estorno", method: "pix", amount: 40,
      reversalOfId: deposit.payment.id,
      reversalReason: "pix/cartão lançado em duplicidade",
      idempotencyKey: reversalKey,
    };
    const reversed = await pay(order.id, reversalInput, admin);
    assert.equal(reversed.order.status, "aguardando_sinal");
    finance = await orderFinance(order.id);
    assert.equal(finance.advanceCents, 6000);
    assert.equal(finance.feeCents, 600);
    assert.equal(finance.entry.allocatedCents, 6000);
    assert.equal(finance.entry.openCents, 14000);
    assert.equal(await balanceByName(owner, "Maquininha"),
      maqBefore + 5400);

    const beforeRetry = await financeCounts();
    const replay = await pay(order.id, reversalInput, admin);
    assert.equal(replay.replayed, true);
    assert.deepEqual(await financeCounts(), beforeRetry);
  });

test("compra paga manualmente e estorno gera crédito do fornecedor",
  async () => {
    const purchase = await purchaseReceipt({
      name: "paga", qty: 120, unitPrice: 1,
      paymentTerms: "30 dias",
    });
    const title = purchase.receipt.finance.entries[0];
    const updated = await updateFinanceEntry(db, member, title.id,
      parseOrThrow(financeEntryUpdateSchema, {
        dueDate: "2027-01-15",
        description: "Compra de insumos a prazo",
        notes: "Vencimento conferido com o fornecedor.",
      }));
    assert.equal(updated!.dueDate, "2027-01-15");
    await rejects(updateFinanceEntry(db, member, title.id,
      parseOrThrow(financeEntryUpdateSchema, { amount: 121 })),
    "lancamento_espelhado");
    await rejects(updateFinanceEntry(db, member, title.id,
      parseOrThrow(financeEntryUpdateSchema, {
        categoryId: await categoryId("venda_produtos"),
      })), "lancamento_espelhado");

    await createFinanceSettlement(db, member,
      parseOrThrow(financeSettlementSchema, {
        accountId: bancoId, direction: "saida", amount: 120,
        method: "pix", description: "Pagamento ao fornecedor",
        allocations: [{ entryId: title.id, amount: 120 }],
        idempotencyKey: key("pagamento-fornecedor"),
      }), { now: T0 });
    let receiptView = await getGoodsReceipt(db, owner,
      purchase.receipt.id);
    assert.equal(receiptView.finance.entries[0].openCents, 0);

    const reverseKey = key("estorno-recebimento-pago");
    const reverseInput = {
      idempotencyKey: reverseKey, reasonCode: "erro_conferencia",
      reasonNotes: "mercadoria devolvida após pagamento",
    };
    const reversed = await reverseGoodsReceipt(db, admin,
      purchase.receipt.id, reverseInput);
    assert.equal(reversed.status, "estornado");
    receiptView = await getGoodsReceipt(db, owner,
      purchase.receipt.id);
    const byRole = new Map(receiptView.finance.entries.map(
      (e: any) => [e.role, e]));
    assert.equal(byRole.get("compra_titulo").status, "cancelado");
    assert.equal(byRole.get("compra_credito").kind, "receber");
    assert.equal(byRole.get("compra_credito").amountCents, 12000);
    assert.equal(byRole.get("compra_credito").openCents, 12000);
    assert.equal(await sumCents(
      `select coalesce(sum(p.amount),0) as total
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1 and c.system_key='credito_fornecedor'
         and p.goods_receipt_id=$2`,
      [A, purchase.receipt.id]), 12000);

    const beforeRetry = await financeCounts();
    const replayReceipt = await createGoodsReceipt(db, member,
      purchase.payload);
    assert.equal(replayReceipt.deduplicated, true);
    const replayReverse = await reverseGoodsReceipt(db, admin,
      purchase.receipt.id, reverseInput);
    assert.equal(replayReverse.deduplicated, true);
    assert.deepEqual(await financeCounts(), beforeRetry);
  });

test("estorno de recebimento não pago cancela título sem crédito",
  async () => {
    const purchase = await purchaseReceipt({
      name: "nao-paga", qty: 50, unitPrice: 1,
    });
    await reverseGoodsReceipt(db, admin, purchase.receipt.id, {
      idempotencyKey: key("estorno-recebimento-nao-pago"),
      reasonCode: "erro_conferencia",
    });
    const receiptView = await getGoodsReceipt(db, owner,
      purchase.receipt.id);
    assert.equal(receiptView.finance.entries.length, 1);
    assert.equal(receiptView.finance.entries[0].role,
      "compra_titulo");
    assert.equal(receiptView.finance.entries[0].status,
      "cancelado");
    assert.equal(receiptView.finance.entries[0].openCents, 0);
  });

test("perdas de estoque/inventário uma vez e estorno da perda",
  async () => {
    const { itemId } = await makeIngredient("Ingrediente perdas");
    await postStockOperation(db, member, {
      operationKind: "entrada_manual",
      idempotencyKey: key("entrada-perdas"),
      reasonCode: "correcao_abertura",
      lines: [{ stockItemId: itemId, qty: 1000, unitCode: "g",
        unitCost: 0.1 }],
    });
    const lossesBefore = await postingSumCents("perdas");
    const gainsBefore = await postingSumCents("outras_receitas");
    const lossPayload = {
      operationKind: "perda" as const,
      idempotencyKey: key("perda-estoque"),
      reasonCode: "quebra", reasonNotes: "Saco rasgou.",
      lines: [{ stockItemId: itemId, qty: 100,
        unitCode: "g" as const }],
    };
    const loss = await postStockOperation(db, admin, lossPayload);
    assert.equal(await postingSumCents("perdas"),
      lossesBefore + 1000);
    const beforeRetry = await financeCounts();
    const replay = await postStockOperation(db, admin, lossPayload);
    assert.equal(replay.id, loss.id);
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(await financeCounts(), beforeRetry);

    await postStockOperation(db, admin, {
      operationKind: "ajuste_inventario",
      idempotencyKey: key("inventario-negativo"),
      reasonCode: "contagem",
      lines: [{ stockItemId: itemId, qtyDelta: -50,
        unitCode: "g" }],
    });
    assert.equal(await postingSumCents("perdas"),
      lossesBefore + 1500);
    await postStockOperation(db, admin, {
      operationKind: "ajuste_inventario",
      idempotencyKey: key("inventario-positivo"),
      reasonCode: "contagem",
      lines: [{ stockItemId: itemId, qtyDelta: 20,
        unitCode: "g" }],
    });
    assert.equal(await postingSumCents("outras_receitas"),
      gainsBefore + 200);

    const postingsBeforeManual = (await financeCounts()).postings;
    await postStockOperation(db, member, {
      operationKind: "saida_manual",
      idempotencyKey: key("saida-manual"),
      reasonCode: "uso_interno",
      lines: [{ stockItemId: itemId, qty: 10, unitCode: "g" }],
    });
    assert.equal((await financeCounts()).postings,
      postingsBeforeManual);
    assert.ok((await getFinanceIntegrationsStatus(db, owner))
      .pending.manualStockUnclassified > 0);

    const reverseKey = key("estorno-perda-estoque");
    const reverseInput = {
      idempotencyKey: reverseKey, reasonCode: "correcao_erro",
      reasonNotes: "perda lançada no item errado",
    };
    await reverseStockOperation(db, admin, loss.id, reverseInput);
    assert.equal(await postingSumCents("perdas"),
      lossesBefore + 500);
    const beforeReverseRetry = await financeCounts();
    const reverseReplay = await reverseStockOperation(db, admin,
      loss.id, reverseInput);
    assert.equal(reverseReplay.deduplicated, true);
    assert.deepEqual(await financeCounts(), beforeReverseRetry);
  });

test("backfill conferido repetido não duplica e expõe pendências",
  async () => {
    const backfillKey = key("backfill-a");
    const report = await runFinanceBackfill(db, owner,
      { idempotencyKey: backfillKey }, { now: T0 });
    assert.equal(report.replayed, false);
    assert.ok(report.scanned.salesOrders > 0);
    assert.ok(report.scanned.receipts > 0);
    assert.equal(report.created.entries, 0);
    assert.equal(report.created.settlements, 0);
    assert.equal(report.created.postings, 0);
    assert.ok(report.checks.every((c: any) => c.ok),
      JSON.stringify(report.checks));
    assert.equal(report.errors.length, 0);
    assert.ok(report.pendencyCounts.cartao_taxa_nao_informada >= 1);
    assert.ok(report.pendencyCounts.compra_vencimento_a_conferir >= 1);
    assert.ok(
      report.pendencyCounts.estoque_manual_sem_classificacao >= 1);

    const replay = await runFinanceBackfill(db, owner,
      { idempotencyKey: backfillKey }, { now: T0 });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.checks, report.checks);

    const again = await runFinanceBackfill(db, owner, {},
      { now: T0 });
    assert.equal(again.created.entries, 0);
    assert.equal(again.created.settlements, 0);
    assert.equal(again.created.postings, 0);
    assert.equal(again.created.events, 1);
    assert.ok(again.checks.every((c: any) => c.ok));
    const status = await getFinanceIntegrationsStatus(db, member);
    assert.ok(status.lastBackfill?.report);
    assert.ok(status.lastBackfill.report.checks.every(
      (c: any) => c.ok));
    await rejects(runFinanceBackfill(db, viewer,
      { idempotencyKey: key("backfill-viewer") }, { now: T0 }),
    "requer_administrador");
  });

test("backfill reconstrói histórico sem integração uma única vez",
  async () => {
    // Simula empresa antiga: fatos operacionais existem, financeiro
    // espelhado ainda não. Categorias ficam; vínculos financeiros
    // são removidos de forma controlada só neste banco de teste.
    const financeTables = [
      "financial_settlement_allocations",
      "financial_accrual_postings",
      "financial_integration_events", "financial_settlements",
      "financial_entries", "financial_accounts",
    ];
    try {
      for (const table of financeTables) {
        await db.adminExec(
          `alter table public.${table} disable trigger user`);
      }
      for (const table of financeTables) {
        await db.adminExec(
          `delete from public.${table} where company_id='${B}'`);
      }
    } finally {
      for (const table of financeTables) {
        await db.adminExec(
          `alter table public.${table} enable trigger user`);
      }
    }
    const report = await runFinanceBackfill(db, ctxB,
      { idempotencyKey: key("backfill-b") }, { now: T0 });
    assert.equal(report.replayed, false);
    assert.ok(report.created.entries >= 1);
    assert.ok(report.created.settlements >= 1);
    assert.ok(report.created.postings >= 1);
    assert.ok(report.checks.every((c: any) => c.ok),
      JSON.stringify(report.checks));
    assert.equal(report.advanceBalanceCents, 10000);
    const status = await getFinanceIntegrationsStatus(db, ctxB);
    const system = status.accounts.find((a: any) => a.isSystem);
    assert.equal(system?.balanceCents, 10000);

    const again = await runFinanceBackfill(db, ctxB, {},
      { now: T0 });
    assert.equal(again.created.entries, 0);
    assert.equal(again.created.settlements, 0);
    assert.equal(again.created.postings, 0);
    assert.ok(again.checks.every((c: any) => c.ok));
  });

test("RLS e guarda SQL protegem lançamento espelhado", async () => {
  const visible = await db.queryAs(ownerB,
    `select count(*) total from public.financial_entries
     where company_id=$1`, [A]);
  assert.equal(Number((visible.rows[0] as any).total), 0);
  await sqlRejects(db.queryAs(ownerA,
    `update public.financial_entries
     set amount = amount + 1
     where company_id=$1 and id=$2`, [A, mirroredEntryId]),
  /lancamento_espelhado|titulo_com_baixa|integracao|espelhado/);
});
