import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveProduct, saveSupplier,
} from "../lib/repositories";
import {
  publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import {
  createGoodsReceipt, savePurchaseOrder, transitionPurchaseOrder,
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
  createProductionOrders, getProductionOrder,
} from "../lib/repositories/production-orders";
import {
  createFinanceEntry, createFinanceSettlement,
  listFinanceCategories, saveFinanceAccount,
} from "../lib/repositories/finance";
import {
  closeFinancePeriod, correctFinanceSettlement,
  getFinanceReport, getFinanceReportCsv,
  listFinancePeriodClosings, reopenFinancePeriod,
} from "../lib/repositories/finance-reports";
import {
  getLegacyFinanceStatus, loadLegacyFinanceStaging,
  migrateLegacyFinance,
} from "../lib/migration/staging-finance";
import {
  activatePricingSetting, createPricingSetting,
} from "../lib/repositories/pricing";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  customerSchema, financeAccountSchema,
  financeClosePeriodSchema, financeCorrectionSchema,
  financeEntrySchema, financeLegacyImportSchema,
  financeLegacyMigrateSchema, financeReopenPeriodSchema,
  financeReportQuerySchema, financeSettlementSchema,
  parseOrThrow, pricingSettingSchema,
  productionDemandsQuerySchema, productionOrderActionSchema,
  productionOrderCreateSchema, productionSettingsSchema,
  productionStepActionSchema, salesOrderSchema,
  salesPaymentSchema, salesTransitionSchema,
} from "../lib/validation";

// Fase 7, etapa 4 — relatórios caixa × competência, resultado,
// margem por encomenda/produto, CSV, fechamento/correção/reabertura
// e migração antiga via staging. O exemplo do plano §3.8 é
// conferido centavo a centavo no relatório (premissas hipotéticas
// rotuladas): lucro do mês da entrega R$ 232, caixa acumulado
// +R$ 482 devendo a compra de R$ 300, margem da encomenda R$ 732.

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

const T0 = new Date("2026-12-16T15:00:00.000Z"); // 12h Recife
const JAN5 = new Date("2027-01-05T15:00:00.000Z");
const JAN6 = new Date("2027-01-06T15:00:00.000Z");
const JAN9 = new Date("2027-01-09T15:00:00.000Z");
const JAN10 = new Date("2027-01-10T15:00:00.000Z");
const FEB10 = new Date("2027-02-10T15:00:00.000Z");
const MAR10 = new Date("2027-03-10T15:00:00.000Z");

let db: Database;
let seq = 0;
let customerId = "";
let bancoId = "";
let exampleOrderId = "";
let rentSettlementId = "";

const key = (label: string) => `${label}-${++seq}-relatorio`;
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};
async function one(sql: string, params: unknown[] = []) {
  return (await db.adminQuery(sql, params)).rows[0] as any;
}
async function categoryId(systemKey: string, ctx: any = owner) {
  const categories = await listFinanceCategories(db, ctx);
  return categories.items.find((c: any) =>
    c.systemKey === systemKey)!.id;
}
async function report(month: string, ctx: any = owner,
  now: Date = JAN10) {
  return getFinanceReport(db, ctx,
    parseOrThrow(financeReportQuerySchema, { month }), { now });
}

async function purchaseReceipt(input: {
  name: string; qty: number; unitPrice: number;
}) {
  const supplier = await saveSupplier(db, owner, {
    name: `Fornecedor ${input.name}`, isActive: true,
    paymentTerms: "30 dias",
  });
  const ingredient = await saveIngredient(db, owner, {
    name: `Ingrediente ${input.name}`, kind: "ingrediente",
    baseUnitCode: "g", isActive: true,
  });
  const item = await one(
    `select id from public.stock_items
     where company_id=$1 and ingredient_id=$2`, [A, ingredient.id]);
  const order = await savePurchaseOrder(db, member, {
    supplierId: supplier.id, paymentTerms: "30 dias",
    freightAmount: 0, discountAmount: 0, otherCostsAmount: 0,
    items: [{
      stockItemId: item.id, orderedQty: input.qty,
      purchaseUnitCode: "g", unitPrice: input.unitPrice,
    }],
  });
  await transitionPurchaseOrder(db, member, order.id, "enviar");
  await transitionPurchaseOrder(db, member, order.id, "confirmar");
  const receipt = await createGoodsReceipt(db, member, {
    idempotencyKey: key("recebimento"), purchaseOrderId: order.id,
    receivedAt: T0.toISOString(),
    freightAmount: 0, discountAmount: 0, otherCostsAmount: 0,
    items: [{
      purchaseOrderItemId: order.items[0].id,
      acceptedQty: input.qty, unitPrice: input.unitPrice,
    }],
  });
  return { ingredient, receipt };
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
  return { variantId };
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

async function demandsOf(orderId: string, now: Date) {
  return (await listProductionDemands(db, owner,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId: orderId, pageSize: 100,
    }), { now })).items;
}
async function pay(orderId: string, extra: any, now: Date = T0) {
  return registerSalesPayment(db, member, orderId,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", idempotencyKey: key("pay"),
      ...extra,
    }), null, { now });
}
async function transitionOrder(orderId: string, extra: any,
  now: Date = T0) {
  return transitionSalesOrder(db, member, orderId,
    parseOrThrow(salesTransitionSchema, extra), { now });
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-relatorios'),
      ('${B}','Empresa B','empresa-b-relatorios');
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
  const salesSettings = (timezone: string) => ({
    timezone, quoteValidityDays: 7, depositRequiredPct: 50,
    depositMinAmount: 0, defaultDeliveryFee: 0,
    discountLimitPct: 10, allowConfirmWithShortage: true,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });
  await saveSalesSettings(db, owner, salesSettings("America/Recife"));
  // Empresa B em outro fuso: a trava do fechamento usa o da empresa.
  await saveSalesSettings(db, ctxB,
    salesSettings("America/Rio_Branco"));
  const customer = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Maria Relatórios",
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
  // Imposto estimado da precificação (rotulado, não fiscal).
  const pricing = await createPricingSetting(db, owner,
    parseOrThrow(pricingSettingSchema, {
      items: [{ kind: "imposto", name: "Imposto estimado",
        ratePct: 6 }],
    }));
  await activatePricingSetting(db, owner, pricing.id);
});
after(async () => { await db.close(); });

test("exemplo §3.8 no relatório: caixa × competência centavo a centavo",
  async () => {
    const banco = await saveFinanceAccount(db, owner,
      parseOrThrow(financeAccountSchema, {
        name: "Banco", kind: "banco", openingBalance: 0,
        openingDate: "2026-12-01", isActive: true, isDefault: true,
      }), undefined, { now: T0 });
    bancoId = banco.id;
    await saveFinanceAccount(db, owner,
      parseOrThrow(financeAccountSchema, {
        name: "Maquininha", kind: "maquininha", openingBalance: 0,
        openingDate: "2026-12-01", isActive: true,
      }), undefined, { now: T0 });

    const purchase = await purchaseReceipt({
      name: "exemplo", qty: 300, unitPrice: 1,
    });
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
    exampleOrderId = order.id;
    assert.equal(order.totalAmount, 1000);
    await pay(order.id, { amount: 400 });

    // Dezembro: sinal é caixa + adiantamento, receita zero.
    const december = await report("2026-12", owner, T0);
    assert.equal(december.cash.inflowCents, 40000);
    assert.equal(december.cash.netCents, 40000);
    assert.equal(december.competence.faturamentoCents, 0);
    assert.equal(december.competence.lucroCents, 0);
    assert.equal(december.competence.advanceBalanceCents, 40000);
    assert.equal(december.openAtPeriodEnd.payableCents, 30000);
    assert.equal(december.openAtPeriodEnd.receivableCents, 60000);

    const [demand] = await demandsOf(order.id, JAN5);
    await produceDemand(demand.id, 21, 2, JAN5);
    const remaining = (await demandsOf(order.id, JAN6))
      .find((d: any) => d.qtyRemainingToAllocate > 0);
    await produceDemand(remaining!.id, 2, 0, JAN6);
    await pay(order.id, {
      kind: "saldo", method: "cartao_credito", amount: 600,
      feeAmount: 18, paidAt: JAN9.toISOString(),
    }, JAN9);
    await transitionOrder(order.id, { action: "pronto" }, JAN10);
    await transitionOrder(order.id, {
      action: "entregar", idempotencyKey: key("entrega"),
    }, JAN10);

    const rent = await createFinanceEntry(db, member,
      parseOrThrow(financeEntrySchema, {
        kind: "pagar", description: "Aluguel de janeiro",
        categoryId: await categoryId("aluguel"),
        counterpartyName: "Imobiliária",
        accrualDate: "2027-01-10", dueDate: "2027-01-10",
        amount: 500, idempotencyKey: key("aluguel"),
      }));
    const rentSettlement = await createFinanceSettlement(db, member,
      parseOrThrow(financeSettlementSchema, {
        accountId: bancoId, direction: "saida", amount: 500,
        settledAt: JAN10.toISOString(), method: "pix",
        description: "Pagamento do aluguel",
        allocations: [{ entryId: rent.entry!.id, amount: 500 }],
        idempotencyKey: key("baixa-aluguel"),
      }), { now: JAN10 });
    rentSettlementId = rentSettlement.settlement!.id;

    // Janeiro: lucro R$ 232, caixa do mês +R$ 82, acumulado +R$ 482.
    const january = await report("2027-01");
    assert.equal(january.competence.faturamentoCents, 100000);
    assert.equal(january.competence.cmvCents, 23000);
    assert.equal(january.competence.perdasCents, 2000);
    assert.equal(january.competence.taxasPagamentoCents, 1800);
    assert.equal(january.competence.custosCents, 25000);
    assert.equal(january.competence.despesasCents, 51800);
    assert.equal(january.competence.lucroCents, 23200);
    assert.equal(january.result.faturamentoCents, 100000);
    assert.equal(january.result.recebimentosCents, 60000);
    assert.equal(january.cash.inflowCents, 60000);
    assert.equal(january.cash.outflowCents, 51800);
    assert.equal(january.cash.netCents, 8200);
    assert.equal(january.cash.openingBalanceCents, 40000);
    assert.equal(january.cash.closingBalanceCents, 48200);
    assert.equal(january.openAtPeriodEnd.payableCents, 30000);
    assert.equal(january.competence.advanceBalanceCents, 0);
    // Imposto estimado rotulado: 6% do faturamento, fora do lucro.
    assert.equal(january.taxEstimate?.estimatedCents, 6000);
    assert.match(january.taxEstimate!.label, /não é apuração fiscal/);
    // Margem da encomenda e do produto.
    assert.equal(january.orders.length, 1);
    assert.equal(january.orders[0].marginCents, 73200);
    assert.equal(january.orders[0].costIncomplete, false);
    assert.equal(january.products.length, 1);
    assert.equal(january.products[0].quantity, 23);
    assert.equal(january.products[0].revenueCents, 100000);
    assert.equal(january.products[0].marginCents, 73200);
    // Previsto: compra vencida aparece como atrasada.
    assert.equal(january.forecast.overduePayableCents, 30000);

    const { csv, fileName } = await getFinanceReportCsv(
      db, member, parseOrThrow(financeReportQuerySchema,
        { month: "2027-01" }), { now: JAN10 });
    assert.equal(fileName, "financeiro-2027-01.csv");
    assert.ok(csv.includes("Lucro do período;;232,00"));
    assert.ok(csv.includes("Caixa líquido do período;;82,00"));
    assert.ok(csv.includes("Margem de contribuição"));
    assert.ok(csv.includes("732,00"));
  });

test("sinal sem entrega e custo incompleto fora de faturamento/margem",
  async () => {
    const order = await createSalesOrder(db, member,
      parseOrThrow(salesOrderSchema, {
        mode: "pedido_rapido", customerId,
        items: [{
          clientKey: "sem-controle", itemKind: "personalizado",
          name: "Bolo personalizado", quantity: 1, unitPrice: 300,
        }],
        scheduledStartAt: "2027-02-20T17:00:00.000Z",
        depositRequiredPct: 50,
      }), { now: FEB10 });
    await pay(order.id, { amount: 150 }, FEB10);
    let february = await report("2027-02", owner, FEB10);
    assert.equal(february.competence.faturamentoCents, 0);
    assert.equal(february.competence.lucroCents, 0);
    assert.equal(february.cash.inflowCents, 15000);
    assert.equal(february.competence.advanceBalanceCents, 15000);

    await pay(order.id, {
      kind: "saldo", amount: 150, paidAt: FEB10.toISOString(),
    }, FEB10);
    await completeProductionForSalesOrder(
      db, member, order.id, { now: FEB10 });
    await transitionOrder(order.id, { action: "pronto" }, FEB10);
    await transitionOrder(order.id, {
      action: "entregar", idempotencyKey: key("entrega-sc"),
    }, FEB10);
    february = await report("2027-02", owner, FEB10);
    assert.equal(february.competence.faturamentoCents, 30000);
    const margin = february.orders.find(
      (o: any) => o.orderId === order.id);
    assert.equal(margin.costIncomplete, true);
    assert.equal(margin.marginCents, null);
    assert.match(margin.marginLabel, /Custo incompleto/);
    const product = february.products.find(
      (p: any) => p.name === "Bolo personalizado");
    assert.equal(product.marginCents, null);
    assert.equal(february.pendencies.ordersCostIncomplete, 1);
  });

test("fechamento congela, trava, correção no aberto, reabertura owner",
  async () => {
    // Papéis: member/viewer não fecham; admin fecha.
    await rejects(closeFinancePeriod(db, member,
      parseOrThrow(financeClosePeriodSchema, {
        month: "2027-01", idempotencyKey: key("fechar-member"),
      }), { now: FEB10 }), "requer_administrador");
    const closeKey = key("fechar-janeiro");
    const closed = await closeFinancePeriod(db, admin,
      parseOrThrow(financeClosePeriodSchema, {
        month: "2027-01", reason: "Conferência de janeiro",
        idempotencyKey: closeKey,
      }), { now: FEB10 });
    assert.equal(closed.closing.status, "fechado");
    assert.equal(
      closed.closing.balancesSnapshot.closingBalanceCents, 48200);
    const replay = await closeFinancePeriod(db, admin,
      parseOrThrow(financeClosePeriodSchema, {
        month: "2027-01", reason: "Conferência de janeiro",
        idempotencyKey: closeKey,
      }), { now: FEB10 });
    assert.equal(replay.replayed, true);
    await rejects(closeFinancePeriod(db, admin,
      parseOrThrow(financeClosePeriodSchema, {
        month: "2027-01", idempotencyKey: key("fechar-de-novo"),
      }), { now: FEB10 }), "periodo_ja_fechado");

    // Trava: título/baixa com data em janeiro não entram.
    await rejects(createFinanceEntry(db, member,
      parseOrThrow(financeEntrySchema, {
        kind: "pagar", description: "Despesa retroativa",
        accrualDate: "2027-01-15", dueDate: "2027-02-15",
        amount: 10, idempotencyKey: key("retroativo"),
      })), "periodo_fechado");
    await rejects(createFinanceSettlement(db, member,
      parseOrThrow(financeSettlementSchema, {
        accountId: bancoId, direction: "saida", amount: 10,
        settledAt: "2027-01-15T15:00:00.000Z", method: "pix",
        idempotencyKey: key("baixa-retroativa"),
      }), { now: FEB10 }), "periodo_fechado");

    // Relatório de janeiro é a versão congelada.
    const frozen = await report("2027-01", member, FEB10);
    assert.equal(frozen.frozen, true);
    assert.equal(frozen.competence.lucroCents, 23200);
    assert.equal(frozen.cash.closingBalanceCents, 48200);

    // Correção: aluguel de janeiro estava errado; estorno em
    // fevereiro referenciando o original + posting inverso.
    const correction = await correctFinanceSettlement(db, admin,
      parseOrThrow(financeCorrectionSchema, {
        settlementId: rentSettlementId,
        reason: "Aluguel lançado em duplicidade",
        settledAt: FEB10.toISOString(),
        idempotencyKey: key("correcao-aluguel"),
      }), { now: FEB10 });
    assert.equal(correction.postingsCreated, 1);
    assert.equal(
      correction.settlement!.reversalOfId, rentSettlementId);
    const february = await report("2027-02", owner, FEB10);
    // Fevereiro: receita 300 (custo incompleto) + correção +500.
    assert.equal(february.competence.despesasCents, -50000);
    assert.equal(february.competence.lucroCents, 80000);
    assert.equal(february.cash.inflowCents, 30000 + 50000);
    // Janeiro congelado não mudou.
    const frozenAfter = await report("2027-01", owner, FEB10);
    assert.equal(frozenAfter.competence.lucroCents, 23200);

    // Reabertura: admin não, owner com motivo sim, auditada.
    await rejects(reopenFinancePeriod(db, admin, closed.closing.id,
      parseOrThrow(financeReopenPeriodSchema, {
        reason: "tentativa admin",
      }), { now: FEB10 }), "requer_proprietario");
    const reopened = await reopenFinancePeriod(
      db, owner, closed.closing.id,
      parseOrThrow(financeReopenPeriodSchema, {
        reason: "Reabrir para conferir correção",
      }), { now: FEB10 });
    assert.equal(reopened.closing.status, "reaberto");
    const auditRow = await one(
      `select count(*) as total from public.audit_logs
       where company_id=$1 and action in
         ('finance_period_close','finance_period_reopen',
          'finance_period_correction')`, [A]);
    assert.equal(Number(auditRow.total), 3);
    const live = await report("2027-01", owner, FEB10);
    assert.equal(live.frozen, false);
    assert.equal(live.closing.status, "reaberto");
    const list = await listFinancePeriodClosings(db, member);
    assert.equal(list.items[0].month, "2027-01");
  });

test("migração antiga: staging, pago/aberto, exemplo, casamento Fase 5",
  async () => {
    // Pagamento real da Fase 5 para casar (sinal de março).
    const order = await createSalesOrder(db, member,
      parseOrThrow(salesOrderSchema, {
        mode: "pedido_rapido", customerId,
        items: [{
          clientKey: "legado", itemKind: "personalizado",
          name: "Bolo legado", quantity: 1, unitPrice: 400,
        }],
        scheduledStartAt: "2027-03-20T17:00:00.000Z",
        depositRequiredPct: 50,
      }), { now: MAR10 });
    await db.adminExec(
      `update public.sales_orders set legacy_id='pedido-77', version=version+1
       where id='${order.id}'`);
    await pay(order.id, { amount: 200 }, MAR10);
    const settlementsBefore = Number((await one(
      `select count(*) as total from public.financial_settlements
       where company_id=$1`, [A])).total);

    const transactions = [
      { id: "tx-1", type: "pagar", description: "Aluguel antigo",
        category: "Aluguel", amount: 800.0,
        dueDate: "2027-03-05", paid: true,
        paidAt: "2027-03-05T15:00:00.000Z", method: "pix" },
      { id: "tx-2", type: "receber", description: "Venda avulsa",
        category: "Venda", amount: 250.555,
        dueDate: "2027-03-20", paid: false },
      { id: "tx-3", type: "pagar", description: "Conta (exemplo)",
        category: "Aluguel", amount: 999,
        dueDate: "2027-03-01", paid: true },
      { id: "tx-4", type: "receber", description: "Sinal pedido 77",
        category: "Sinal", amount: 200,
        dueDate: "2027-03-10", paid: true,
        paidAt: MAR10.toISOString(), orderId: "pedido-77" },
      { id: "tx-5", type: "pagar", description: "Sem valor",
        category: "Diversos", amount: 0,
        dueDate: "2027-03-01", paid: false },
      { id: "tx-6", type: "pagar", description: "Fornecedor X",
        category: "Fornecedor X", amount: 120,
        dueDate: "2027-03-25", paid: false },
      { id: "tx-7", type: "transferencia", description: "Errada",
        amount: 10, dueDate: "2027-03-01", paid: false },
    ];
    const staging = await loadLegacyFinanceStaging(db, admin,
      parseOrThrow(financeLegacyImportSchema, {
        transactions, batchKey: "teste-legado",
      }));
    assert.equal(staging.staged, 6);
    assert.equal(staging.rejected.length, 1);

    const migrated = await migrateLegacyFinance(db, admin,
      parseOrThrow(financeLegacyMigrateSchema, {
        accountId: bancoId, batchKey: "teste-legado",
      }), { now: MAR10 });
    assert.equal(migrated.imported, 4);
    assert.equal(migrated.examplesSkipped, 1);
    assert.equal(migrated.matchedSalesPayment, 1);
    assert.equal(migrated.errors, 1);
    assert.equal(migrated.createdEntries, 3);
    assert.equal(migrated.createdSettlements, 1);
    assert.ok(migrated.checks.every((c: any) => c.ok),
      JSON.stringify(migrated.checks));
    assert.equal(migrated.sums.matchedCents, 20000);
    assert.equal(migrated.sums.settlementCents, 80000);
    // Casamento não duplicou baixa.
    const settlementsAfter = Number((await one(
      `select count(*) as total from public.financial_settlements
       where company_id=$1`, [A])).total);
    assert.equal(settlementsAfter, settlementsBefore + 1);
    // Exemplo fora; erro relatado.
    await rejects(getLegacyFinanceStatus(db, viewer),
      "financeiro_restrito");
    const status = await getLegacyFinanceStatus(db, admin);
    assert.ok(status.summary.some((s: any) =>
      s.status === "ignorado" && s.isExample));
    assert.ok(status.pendencies.some((p: any) =>
      p.legacyId === "tx-5"));

    // Março: aluguel legado na competência, venda aberta a receber.
    const march = await report("2027-03", owner, MAR10);
    assert.equal(march.competence.despesasCents, 80000 + 12000);
    assert.equal(march.competence.faturamentoCents, 25056);
    assert.equal(march.cash.outflowCents, 80000);
    assert.equal(march.cash.inflowCents, 20000);

    // Reexecutar: idempotente, nada duplica.
    const again = await migrateLegacyFinance(db, admin,
      parseOrThrow(financeLegacyMigrateSchema, {
        accountId: bancoId, batchKey: "teste-legado",
      }), { now: MAR10 });
    assert.equal(again.imported, 0);
    assert.equal(again.alreadyImported, 4);
    assert.equal(again.createdEntries, 0);
    assert.equal(again.createdSettlements, 0);
    const marchAfter = await report("2027-03", owner, MAR10);
    assert.equal(marchAfter.competence.lucroCents,
      march.competence.lucroCents);
    // Member não migra.
    await rejects(migrateLegacyFinance(db, member,
      parseOrThrow(financeLegacyMigrateSchema, {}),
      { now: MAR10 }), "requer_administrador");
  });

test("RLS duas empresas, papéis e trava no fuso da empresa",
  async () => {
    // B não vê relatório/fechamento/staging de A.
    const reportB = await report("2027-01", ctxB, FEB10);
    assert.equal(reportB.competence.faturamentoCents, 0);
    assert.equal(reportB.cash.inflowCents, 0);
    assert.equal(reportB.timezone, "America/Rio_Branco");
    const closingsB = await listFinancePeriodClosings(db, ctxB);
    assert.equal(closingsB.items.length, 0);
    const visible = await db.queryAs(ownerB,
      `select count(*) as total
       from public.legacy_staging_financial_entries
       where company_id=$1`, [A]);
    assert.equal(Number((visible.rows[0] as any).total), 0);
    // Matriz: viewer não lê relatório financeiro nem corrige.
    await rejects(report("2027-03", viewer, MAR10),
      "financeiro_restrito");
    await rejects(correctFinanceSettlement(db, viewer,
      parseOrThrow(financeCorrectionSchema, {
        settlementId: rentSettlementId, reason: "tentativa viewer",
        idempotencyKey: key("correcao-viewer"),
      }), { now: MAR10 }), "requer_administrador");

    // Trava no fuso da empresa B (Rio Branco, UTC-5): fechar
    // janeiro e lançar baixa 01/02 02:00Z = 31/01 21:00 local.
    const accountB = await saveFinanceAccount(db, ctxB,
      parseOrThrow(financeAccountSchema, {
        name: "Caixa B", kind: "caixa", openingBalance: 0,
        openingDate: "2026-12-01", isActive: true,
      }), undefined, { now: T0 });
    await closeFinancePeriod(db, ctxB,
      parseOrThrow(financeClosePeriodSchema, {
        month: "2027-01", idempotencyKey: key("fechar-b"),
      }), { now: FEB10 });
    await rejects(createFinanceSettlement(db, ctxB,
      parseOrThrow(financeSettlementSchema, {
        accountId: accountB.id, direction: "entrada", amount: 10,
        settledAt: "2027-02-01T02:00:00.000Z", method: "pix",
        idempotencyKey: key("baixa-fuso-b"),
      }), { now: FEB10 }), "periodo_fechado");
    // 01/02 06:00Z = 01/02 01:00 em Rio Branco: período aberto.
    const ok = await createFinanceSettlement(db, ctxB,
      parseOrThrow(financeSettlementSchema, {
        accountId: accountB.id, direction: "entrada", amount: 10,
        settledAt: "2027-02-01T06:00:00.000Z", method: "pix",
        idempotencyKey: key("baixa-fuso-b-ok"),
      }), { now: FEB10 });
    assert.equal(ok.settlement!.amountCents, 1000);
  });
