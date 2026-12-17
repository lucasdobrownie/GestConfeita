import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveSupplier,
} from "../lib/repositories";
import {
  createGoodsReceipt, getGoodsReceipt, reverseGoodsReceipt,
  savePurchaseOrder, transitionPurchaseOrder,
} from "../lib/repositories/purchases";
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
  createFinanceEntry, createFinanceSettlement, getFinanceEntry,
  getFinanceOverview, listFinanceAccounts, listFinanceCategories,
  saveFinanceAccount, updateFinanceEntry,
} from "../lib/repositories/finance";
import {
  confirmReconciliationMatch, createInstallmentsForEntry,
  generateEntryFromStatementLine, generateRecurringEntries,
  getInstallmentGroup, getReconciliation, ignoreStatementLine,
  importStatement, listInstallmentGroups, listRecurringRules,
  renegotiateInstallmentGroup, saveRecurringRule,
  syncFinanceSchedule, undoReconciliationMatch,
  unignoreStatementLine,
} from "../lib/repositories/finance-schedule";
import { listNotifications }
  from "../lib/repositories/sales-notifications";
import { saveProductionSettings }
  from "../lib/repositories/production";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  customerSchema, financeAccountSchema, financeEntrySchema,
  financeEntryUpdateSchema, financeInstallmentsSchema,
  financeReconcileMatchSchema, financeReconcileUndoSchema,
  financeRecurringGenerateSchema, financeRecurringRuleSchema,
  financeSettlementSchema, financeStatementImportSchema,
  financeStatementLineEntrySchema, financeStatementLineIgnoreSchema,
  parseOrThrow, productionSettingsSchema, salesOrderSchema,
  salesPaymentSchema,
  salesTransitionSchema,
} from "../lib/validation";

// Fase 7, etapa 3 — parcelamento do saldo aberto (manual e
// espelhado de encomenda/compra), renegociação com histórico,
// recorrência idempotente/variável, importação OFX/CSV sem duplicar
// nem alterar saldo, conciliação com sugestão/confirmação/desfazer,
// linha órfã gerando lançamento, notificações deduplicadas, RLS de
// duas empresas e papéis. Exemplos de extrato são rotulados e não
// são dados reais.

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
const opts = { now: T0 };
const MONDAY = "2026-12-21T17:00:00.000Z";

let db: Database;
let seq = 0;
let customerId = "";
let bancoId = "";
let caixaId = "";
const key = (label: string) => `${label}-${++seq}-etapa3`;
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
  return Number((await one(sql, params)).total ?? 0);
}
async function categoryId(systemKey: string) {
  const categories = await listFinanceCategories(db, owner);
  return categories.items.find((c: any) =>
    c.systemKey === systemKey)!.id;
}
async function balanceOf(accountId: string) {
  const accounts = await listFinanceAccounts(db, owner);
  return accounts.items.find((a: any) => a.id === accountId)!
    .balanceCents!;
}
async function manualEntry(input: any, ctx: any = member) {
  const result = await createFinanceEntry(db, ctx,
    parseOrThrow(financeEntrySchema, {
      accrualDate: "2026-12-16", dueDate: "2026-12-20",
      idempotencyKey: key("titulo"), ...input,
    }));
  return result.entry!;
}
async function settle(input: any, ctx: any = member) {
  const result = await createFinanceSettlement(db, ctx,
    parseOrThrow(financeSettlementSchema, {
      accountId: bancoId, method: "pix",
      settledAt: T0.toISOString(),
      idempotencyKey: key("baixa"), ...input,
    }), opts);
  return result.settlement!;
}
const installments = (input: any) =>
  parseOrThrow(financeInstallmentsSchema, {
    count: 3, firstDueDate: "2027-01-10",
    idempotencyKey: key("parcelas"), ...input,
  });

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-etapa3'),
      ('${B}','Empresa B','empresa-b-etapa3');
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
    allowConfirmWithShortage: true, allowDeliveryWithBalance: true,
    quoteTerms: null, cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  });
  await saveProductionSettings(db, admin,
    parseOrThrow(productionSettingsSchema, {
      workingDays: [1, 2, 3, 4, 5], dailyCapacityMinutes: 480,
      defaultStartTime: "08:00", defaultEndTime: "18:00",
      leadTimeHours: 24, generationHorizonDays: 30,
      groupingWindowDays: 1, groupingMode: "sugestao",
      batchIncrement: "exato", surplusDestination: "nao_gerar",
      deliveryBufferMinutes: 60, requireChecklist: true,
      shortageCompletionAdminOnly: true,
    }), opts);
  const customer = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Maria Etapa Três",
      contacts: [{ kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true }],
    }));
  customerId = customer.id;
  const banco = await saveFinanceAccount(db, owner,
    parseOrThrow(financeAccountSchema, {
      name: "Banco", kind: "banco", openingBalance: 1000,
      openingDate: "2026-12-01", isActive: true, isDefault: true,
    }), undefined, opts);
  bancoId = banco.id;
  const caixa = await saveFinanceAccount(db, owner,
    parseOrThrow(financeAccountSchema, {
      name: "Caixa", kind: "caixa", openingBalance: 0,
      openingDate: "2026-12-01", isActive: true,
    }), undefined, opts);
  caixaId = caixa.id;
});
after(async () => { await db.close(); });

let manualGroupId = "";

test("parcelamento manual fecha em centavos e cancela a origem", async () => {
  const entry = await manualEntry({
    kind: "pagar", description: "Forno novo",
    categoryId: await categoryId("outras_despesas"), amount: 100,
  });
  // Parcelar cancela título: owner/admin (matriz §2.4).
  await rejects(createInstallmentsForEntry(db, member, entry.id,
    installments({}), opts), "requer_administrador");
  await rejects(createInstallmentsForEntry(db, viewer, entry.id,
    installments({}), opts), "requer_administrador");
  const input = installments({});
  const result = await createInstallmentsForEntry(
    db, owner, entry.id, input, opts);
  manualGroupId = result.group!.id;
  assert.equal(result.replayed, false);
  assert.equal(result.group!.totalCents, 10000);
  assert.equal(result.group!.parcelsTotalCents, 10000);
  assert.deepEqual(result.group!.parcels.map((p: any) => p.amountCents),
    [3333, 3333, 3334]);
  assert.deepEqual(result.group!.parcels.map((p: any) => p.dueDate),
    ["2027-01-10", "2027-02-10", "2027-03-10"]);
  assert.equal(result.sourceEntry!.status, "cancelado");
  assert.match(result.sourceEntry!.cancellationReason, /Parcelado/);
  // Retry idempotente e conflito de chave.
  const replay = await createInstallmentsForEntry(
    db, owner, entry.id, input, opts);
  assert.equal(replay.replayed, true);
  assert.equal(replay.group!.id, manualGroupId);
  await rejects(createInstallmentsForEntry(db, owner, entry.id,
    installments({ count: 4, idempotencyKey: input.idempotencyKey }),
    opts), "chave_idempotencia_reutilizada");
  // Parcela não cancela nem muda valor sozinha (repo e SQL direto).
  const parcel2 = result.group!.parcels[1];
  await sqlRejects(db.queryAs(ownerA,
    `update public.financial_entries
     set cancelled_at=now(), cancelled_by=$3,
       cancellation_reason='tentativa'
     where company_id=$1 and id=$2`, [A, parcel2.id, ownerA]),
  /parcela_grupo_ativo/);
  await rejects(updateFinanceEntry(db, owner, parcel2.id,
    parseOrThrow(financeEntryUpdateSchema, { amount: 10 }), opts),
  "parcela_invalida");
  // Member baixa a primeira parcela.
  const parcel1 = result.group!.parcels[0];
  await settle({
    direction: "saida", amount: 33.33,
    description: "Parcela 1 do forno",
    allocations: [{ entryId: parcel1.id, amount: 33.33 }],
  });
  const group = await getInstallmentGroup(db, member, manualGroupId);
  assert.equal(group.openCents, 6667);
  assert.equal(group.parcels[0].status, "baixado");
});

test("renegociação cancela abertas, gera novas e mantém histórico", async () => {
  const result = await renegotiateInstallmentGroup(
    db, admin, manualGroupId, installments({
      count: 2, firstDueDate: "2027-04-10",
      reason: "fornecedor aceitou alongar",
    }), opts);
  assert.equal(result.group!.totalCents, 6667);
  assert.deepEqual(result.group!.parcels.map((p: any) => p.amountCents),
    [3333, 3334]);
  assert.equal(result.group!.renegotiatedFromGroupId, manualGroupId);
  assert.equal(result.previousGroup!.status, "renegociado");
  assert.equal(result.previousGroup!.parcels[0].status, "baixado");
  assert.equal(result.previousGroup!.parcels[1].status, "cancelado");
  assert.equal(result.previousGroup!.parcels[2].status, "cancelado");
  // Grupo antigo não renegocia de novo.
  await rejects(renegotiateInstallmentGroup(db, owner, manualGroupId,
    installments({ count: 2 }), opts), "grupo_nao_ativo");
  const groups = await listInstallmentGroups(db, member);
  assert.ok(groups.items.length >= 2);
});

test("título com baixa parcial parcela só o saldo aberto", async () => {
  const entry = await manualEntry({
    kind: "receber", description: "Venda feira",
    categoryId: await categoryId("outras_receitas"), amount: 300,
  });
  await settle({
    direction: "entrada", amount: 100,
    allocations: [{ entryId: entry.id, amount: 100 }],
  });
  const result = await createInstallmentsForEntry(db, owner, entry.id,
    installments({ count: 2 }), opts);
  // Origem reduzida ao já baixado; alocação intacta; total fecha.
  assert.equal(result.sourceEntry!.amountCents, 10000);
  assert.equal(result.sourceEntry!.allocatedCents, 10000);
  assert.equal(result.sourceEntry!.status, "baixado");
  assert.equal(result.group!.totalCents, 20000);
  assert.equal(result.group!.allocatedBeforeCents, 10000);
  assert.equal(result.sourceEntry!.amountCents
    + result.group!.parcelsTotalCents, 30000);
  await rejects(createInstallmentsForEntry(db, owner, entry.id,
    installments({ count: 2 }), opts), "sem_saldo_aberto");
  await rejects(createInstallmentsForEntry(db, owner,
    result.group!.parcels[0].id, installments({ count: 2 }), opts),
  "ja_e_parcela");
});

async function quickOrder(amount: number) {
  return createSalesOrder(db, member, parseOrThrow(salesOrderSchema, {
    mode: "pedido_rapido", customerId,
    items: [{
      clientKey: `item-${++seq}`, itemKind: "personalizado",
      name: "Bolo parcelado", quantity: 1, unitPrice: amount,
    }],
    scheduledStartAt: MONDAY, depositRequiredPct: 50,
  }), opts);
}
async function pay(orderId: string, extra: any) {
  return registerSalesPayment(db, member, orderId,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", idempotencyKey: key("pay"),
      ...extra,
    }), null, opts);
}

test("encomenda parcelada: pagamento, edição de total e entrega no conjunto", async () => {
  const order = await quickOrder(1000);
  await pay(order.id, { amount: 500 });
  let detail = await getSalesOrder(db, owner, order.id, opts);
  assert.equal(detail.finance.entry.amountCents, 100000);
  assert.equal(detail.finance.entry.allocatedCents, 50000);
  assert.equal(detail.finance.advanceCents, 50000);
  const titleId = detail.finance.entry.id;
  const result = await createInstallmentsForEntry(db, owner, titleId,
    installments({ count: 2, firstDueDate: "2027-01-10" }), opts);
  assert.equal(result.sourceEntry!.amountCents, 50000);
  assert.equal(result.sourceEntry!.status, "baixado");
  assert.deepEqual(result.group!.parcels.map((p: any) => p.amountCents),
    [25000, 25000]);
  assert.ok(result.group!.parcels.every(
    (p: any) => p.salesOrderId === order.id && p.mirrored));
  // Baixa manual em parcela de encomenda é barrada.
  await rejects(settle({
    direction: "entrada", amount: 250,
    allocations: [{ entryId: result.group!.parcels[0].id, amount: 250 }],
  }), "lancamento_espelhado");
  // Total da encomenda sobe R$ 100: diferença cai na última parcela.
  await updateSalesOrder(db, admin, order.id,
    parseOrThrow(salesOrderSchema, {
      customerId, depositRequiredAmount: 500,
      scheduledStartAt: MONDAY,
      items: [{
        clientKey: "bolo", itemKind: "personalizado",
        name: "Bolo parcelado", quantity: 1, unitPrice: 1100,
        id: order.items[0].id,
      }],
    }), opts);
  let group = await getInstallmentGroup(db, owner, result.group!.id);
  assert.deepEqual(group.parcels.map((p: any) => p.amountCents),
    [25000, 35000]);
  assert.equal(group.totalCents, 60000);
  assert.equal(group.parcelsTotalCents, 60000);
  // Pagamento da encomenda aloca na parcela mais antiga.
  await pay(order.id, { kind: "saldo", amount: 250 });
  detail = await getSalesOrder(db, owner, order.id, opts);
  assert.equal(detail.finance.entry.amountCents, 110000);
  assert.equal(detail.finance.entry.allocatedCents, 75000);
  assert.equal(detail.finance.entry.openCents, 35000);
  assert.equal(detail.finance.advanceCents, 75000);
  assert.equal(detail.finance.revenueCents, 0);
  // Entrega converte categoria/competência do conjunto e receita.
  await completeProductionForSalesOrder(db, member, order.id, opts);
  await transitionSalesOrder(db, member, order.id,
    parseOrThrow(salesTransitionSchema, { action: "pronto" }), opts);
  await transitionSalesOrder(db, admin, order.id,
    parseOrThrow(salesTransitionSchema, {
      action: "entregar", idempotencyKey: key("entrega"),
      deliveryOverrideReason: "saldo parcelado combinado",
    }), opts);
  detail = await getSalesOrder(db, owner, order.id, opts);
  assert.equal(detail.finance.revenueCents, 110000);
  assert.equal(detail.finance.advanceCents, 0);
  group = await getInstallmentGroup(db, owner, result.group!.id);
  const vendaId = await categoryId("venda_produtos");
  assert.ok(group.parcels.every(
    (p: any) => p.categoryId === vendaId));
  await pay(order.id, { kind: "saldo", amount: 350 });
  detail = await getSalesOrder(db, owner, order.id, opts);
  assert.equal(detail.finance.entry.openCents, 0);
  assert.equal(detail.finance.entry.status, "baixado");
});

test("cancelamento de encomenda parcelada cancela parcelas e gera reembolso", async () => {
  const order = await quickOrder(400);
  await pay(order.id, { amount: 200 });
  const detail = await getSalesOrder(db, owner, order.id, opts);
  const result = await createInstallmentsForEntry(
    db, owner, detail.finance.entry.id,
    installments({ count: 2 }), opts);
  await transitionSalesOrder(db, admin, order.id,
    parseOrThrow(salesTransitionSchema, {
      action: "cancelar", cancellationReasonCode: "cliente_desistiu",
      reason: "cliente desistiu do bolo parcelado",
    }), opts);
  const group = await getInstallmentGroup(db, owner, result.group!.id);
  assert.equal(group.status, "cancelado");
  assert.ok(group.parcels.every((p: any) => p.status === "cancelado"));
  const after = await getSalesOrder(db, owner, order.id, opts);
  assert.equal(after.finance.refundEntry.openCents, 20000);
  assert.equal(after.finance.revenueCents, 0);
  // Reembolso não parcela, com motivo claro.
  await rejects(createInstallmentsForEntry(db, owner,
    after.finance.refundEntry.id, installments({ count: 2 }), opts),
  "parcelamento_bloqueado");
});

async function purchaseReceipt(name: string, qty: number) {
  const supplier = await saveSupplier(db, owner, {
    name: `Fornecedor ${name}`, isActive: true,
    paymentTerms: "30/60 dias",
  });
  const ingredient = await saveIngredient(db, owner, {
    name: `Ingrediente ${name}`, kind: "ingrediente",
    baseUnitCode: "g", isActive: true,
  });
  const item = await one(
    `select id from public.stock_items
     where company_id=$1 and ingredient_id=$2`, [A, ingredient.id]);
  const order = await savePurchaseOrder(db, member, {
    supplierId: supplier.id, paymentTerms: "30/60 dias",
    freightAmount: 0, discountAmount: 0, otherCostsAmount: 0,
    items: [{
      stockItemId: item.id, orderedQty: qty,
      purchaseUnitCode: "g", unitPrice: 1,
    }],
  });
  await transitionPurchaseOrder(db, member, order.id, "enviar");
  await transitionPurchaseOrder(db, member, order.id, "confirmar");
  const receipt = await createGoodsReceipt(db, member, {
    idempotencyKey: key("recebimento"), purchaseOrderId: order.id,
    receivedAt: T0.toISOString(), freightAmount: 0,
    discountAmount: 0, otherCostsAmount: 0,
    items: [{
      purchaseOrderItemId: order.items[0].id,
      acceptedQty: qty, unitPrice: 1,
    }],
  });
  return receipt;
}

test("compra parcelada: baixa manual nas parcelas e estorno do recebimento", async () => {
  const receipt = await purchaseReceipt("parcelada", 300);
  const title = receipt.finance.entries[0];
  assert.equal(title.amountCents, 30000);
  const result = await createInstallmentsForEntry(db, owner, title.id,
    installments({ count: 3, firstDueDate: "2027-01-15" }), opts);
  assert.equal(result.sourceEntry!.status, "cancelado");
  assert.deepEqual(result.group!.parcels.map((p: any) => p.amountCents),
    [10000, 10000, 10000]);
  assert.ok(result.group!.parcels.every(
    (p: any) => p.goodsReceiptId === receipt.id));
  // Member paga a primeira parcela ao fornecedor.
  await settle({
    direction: "saida", amount: 100,
    description: "Parcela 1 fornecedor",
    allocations: [{ entryId: result.group!.parcels[0].id, amount: 100 }],
  });
  let view = await getGoodsReceipt(db, owner, receipt.id);
  assert.equal(view.finance.entries[0].amountCents, 30000);
  assert.equal(view.finance.entries[0].allocatedCents, 10000);
  assert.equal(view.finance.entries[0].openCents, 20000);
  // Estorno do recebimento cancela parcelas e gera crédito do pago.
  await reverseGoodsReceipt(db, admin, receipt.id, {
    idempotencyKey: key("estorno-recebimento"),
    reasonCode: "erro_conferencia",
    reasonNotes: "mercadoria devolvida ao fornecedor",
  });
  const group = await getInstallmentGroup(db, owner, result.group!.id);
  assert.equal(group.status, "cancelado");
  assert.ok(group.parcels.every((p: any) => p.status === "cancelado"));
  view = await getGoodsReceipt(db, owner, receipt.id);
  const byRole = new Map(view.finance.entries.map(
    (e: any) => [e.role, e]));
  assert.equal(byRole.get("compra_credito").openCents, 10000);
});

let rentRuleId = "";
let energyRuleId = "";

test("recorrência fixa gera idempotente e member baixa ocorrência", async () => {
  const input = parseOrThrow(financeRecurringRuleSchema, {
    kind: "pagar", description: "Aluguel recorrente",
    categoryId: await categoryId("aluguel"), amount: 500,
    frequency: "mensal", dayOfMonth: 10, startsOn: "2027-01-10",
  });
  await rejects(saveRecurringRule(db, member, input, undefined, opts),
    "requer_administrador");
  const created = await saveRecurringRule(
    db, owner, input, undefined, opts);
  rentRuleId = created.rule!.id;
  // Horizonte padrão: hoje + 62 dias (16/12/2026 -> 16/02/2027).
  assert.equal(created.generation.createdTotal, 2);
  const again = await generateRecurringEntries(db, member,
    parseOrThrow(financeRecurringGenerateSchema, {
      ruleId: rentRuleId, horizonDate: "2027-02-16",
    }), opts);
  assert.equal(again.createdTotal, 0);
  assert.equal(again.rules[0].skipped, 2);
  const entries = (await db.adminQuery(
    `select id, due_date, amount, is_estimate
     from public.financial_entries
     where company_id=$1 and recurring_rule_id=$2 order by due_date`,
    [A, rentRuleId])).rows as any[];
  assert.equal(entries.length, 2);
  assert.equal(entries[0].is_estimate, false);
  await settle({
    direction: "saida", amount: 500,
    allocations: [{ entryId: entries[0].id, amount: 500 }],
  });
  // Estrutura não muda depois de gerar.
  await rejects(saveRecurringRule(db, owner,
    parseOrThrow(financeRecurringRuleSchema, {
      kind: "pagar", description: "Aluguel recorrente",
      categoryId: await categoryId("aluguel"), amount: 550,
      frequency: "mensal", dayOfMonth: 15, startsOn: "2027-01-15",
    }), rentRuleId, opts), "recorrencia_em_uso");
  // Valor novo vale só para ocorrências futuras.
  await saveRecurringRule(db, owner,
    parseOrThrow(financeRecurringRuleSchema, {
      kind: "pagar", description: "Aluguel recorrente",
      categoryId: await categoryId("aluguel"), amount: 550,
      frequency: "mensal", dayOfMonth: 10, startsOn: "2027-01-10",
    }), rentRuleId, opts);
  const future = await generateRecurringEntries(db, owner,
    parseOrThrow(financeRecurringGenerateSchema, {
      ruleId: rentRuleId, horizonDate: "2027-03-31",
    }), opts);
  assert.equal(future.createdTotal, 1);
  const march = await one(
    `select amount from public.financial_entries
     where company_id=$1 and recurring_rule_id=$2
       and occurrence_key='2027-03-10'`, [A, rentRuleId]);
  assert.equal(Number(march.amount), 550);
});

test("recorrência variável nasce previsão editável e nunca baixa sozinha", async () => {
  const created = await saveRecurringRule(db, admin,
    parseOrThrow(financeRecurringRuleSchema, {
      kind: "pagar", description: "Energia variável",
      categoryId: await categoryId("utilidades"),
      amountIsVariable: true, estimatedAmount: 180,
      frequency: "mensal", dayOfMonth: 20, startsOn: "2026-12-20",
    }), undefined, opts);
  energyRuleId = created.rule!.id;
  assert.ok(created.generation.createdTotal >= 2);
  const occurrence = await one(
    `select id from public.financial_entries
     where company_id=$1 and recurring_rule_id=$2
       and occurrence_key='2026-12-20'`, [A, energyRuleId]);
  let entry: any = await getFinanceEntry(db, owner, occurrence.id);
  assert.equal(entry.isEstimate, true);
  assert.equal(entry.amountCents, 18000);
  assert.equal(entry.allocatedCents, 0);
  // Edita a previsão antes do vencimento e confirma o valor real.
  entry = await updateFinanceEntry(db, member, occurrence.id,
    parseOrThrow(financeEntryUpdateSchema, { amount: 195.40 }), opts);
  assert.equal(entry.amountCents, 19540);
  assert.equal(entry.isEstimate, true);
  entry = await updateFinanceEntry(db, member, occurrence.id,
    parseOrThrow(financeEntryUpdateSchema, { isEstimate: false }),
    opts);
  assert.equal(entry.isEstimate, false);
  await rejects(updateFinanceEntry(db, member, occurrence.id,
    parseOrThrow(financeEntryUpdateSchema, { isEstimate: true }),
    opts), "previsao_invalida");
  // Variável sem estimativa não nasce.
  assert.throws(() => parseOrThrow(financeRecurringRuleSchema, {
    kind: "pagar", description: "Sem estimativa",
    amountIsVariable: true, frequency: "mensal",
    startsOn: "2027-01-01",
  }));
  await sqlRejects(db.queryAs(ownerA,
    `insert into public.financial_recurring_rules(
       company_id, kind, description, amount_is_variable,
       frequency, starts_on, created_by)
     values ($1,'pagar','Variável sem estimativa',true,'mensal',
       '2027-01-01',$2)`, [A, ownerA]),
  /recorrencia_variavel_sem_estimativa/);
});

test("pausar/encerrar regra não apaga títulos nem gera novos", async () => {
  const before = await countSql(
    `select count(*) total from public.financial_entries
     where company_id=$1 and recurring_rule_id=$2`, [A, energyRuleId]);
  const paused = await saveRecurringRule(db, owner,
    parseOrThrow(financeRecurringRuleSchema, {
      kind: "pagar", description: "Energia variável",
      categoryId: await categoryId("utilidades"),
      amountIsVariable: true, estimatedAmount: 180,
      frequency: "mensal", dayOfMonth: 20, startsOn: "2026-12-20",
      status: "pausada",
    }), energyRuleId, opts);
  assert.equal(paused.rule!.status, "pausada");
  const generation = await generateRecurringEntries(db, member,
    parseOrThrow(financeRecurringGenerateSchema, {
      ruleId: energyRuleId, horizonDate: "2027-12-31",
    }), opts);
  assert.equal(generation.createdTotal, 0);
  assert.match(generation.rules[0].pendencies[0], /pausada/);
  assert.equal(await countSql(
    `select count(*) total from public.financial_entries
     where company_id=$1 and recurring_rule_id=$2`,
    [A, energyRuleId]), before);
  const ended = await saveRecurringRule(db, owner,
    parseOrThrow(financeRecurringRuleSchema, {
      kind: "pagar", description: "Energia variável",
      categoryId: await categoryId("utilidades"),
      amountIsVariable: true, estimatedAmount: 180,
      frequency: "mensal", dayOfMonth: 20, startsOn: "2026-12-20",
      status: "encerrada",
    }), energyRuleId, opts);
  assert.equal(ended.rule!.status, "encerrada");
  await rejects(saveRecurringRule(db, owner,
    parseOrThrow(financeRecurringRuleSchema, {
      kind: "pagar", description: "Energia variável",
      amountIsVariable: true, estimatedAmount: 180,
      frequency: "mensal", dayOfMonth: 20, startsOn: "2026-12-20",
      status: "ativa",
    }), energyRuleId, opts), "transicao_invalida");
  const rules = await listRecurringRules(db, member);
  assert.ok(rules.items.some((r: any) => r.id === rentRuleId));
});

// Exemplos rotulados de extrato (valores fictícios de teste).
const OFX_EXEMPLO = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
CHARSET:1252

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261210120000[-3:BRT]<TRNAMT>1500.00<FITID>PIX001<NAME>PIX RECEBIDO MARIA</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261211<TRNAMT>-250.75<FITID>ALUGUEL12<NAME>ALUGUEL LOJA</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261212<TRNAMT>-89.90<FITID>MERCADO1<NAME>MERCADO INSUMOS</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

let pixSettlementId = "";
let rentSettlementId = "";

test("importar OFX não altera saldo e reimportar não duplica", async () => {
  // Baixas reais que o extrato vai conferir.
  const pix = await settle({
    direction: "entrada", amount: 1500,
    description: "Pix recebido Maria",
    settledAt: "2026-12-10T15:00:00.000Z",
  });
  pixSettlementId = pix.id;
  const rent = await settle({
    direction: "saida", amount: 250.75,
    description: "Aluguel loja",
    settledAt: "2026-12-11T15:00:00.000Z",
  });
  rentSettlementId = rent.id;
  const balanceBefore = await balanceOf(bancoId);
  const input = parseOrThrow(financeStatementImportSchema, {
    accountId: bancoId, format: "auto", fileName: "extrato.ofx",
    content: OFX_EXEMPLO,
  });
  await rejects(importStatement(db, viewer, input, opts),
    "somente_leitura");
  const imported = await importStatement(db, member, input, opts);
  assert.equal(imported.inserted, 3);
  assert.equal(imported.duplicates, 0);
  assert.equal(imported.import!.sourceFormat, "ofx");
  assert.equal(await balanceOf(bancoId), balanceBefore);
  assert.equal(imported.accountBalanceCents, balanceBefore);
  // Mesmo arquivo de novo: replay, nada duplica.
  const replay = await importStatement(db, member, input, opts);
  assert.equal(replay.replayed, true);
  assert.equal(replay.inserted, 0);
  assert.equal(replay.duplicates, 3);
  // Arquivo diferente com as mesmas linhas: hash barra duplicidade.
  const overlap = await importStatement(db, member,
    parseOrThrow(financeStatementImportSchema, {
      accountId: bancoId, format: "csv", fileName: "extrato.csv",
      content: [
        "Data;Histórico;Valor",
        "10/12/2026;Pix recebido Maria;1.500,00",
        "13/12/2026;Tarifa pacote;-12,90",
      ].join("\n"),
    }), opts);
  assert.equal(overlap.inserted, 1);
  assert.equal(overlap.duplicates, 1);
  assert.equal(await balanceOf(bancoId), balanceBefore);
  assert.equal(await countSql(
    `select count(*) total from public.bank_statement_lines
     where company_id=$1 and account_id=$2`, [A, bancoId]), 4);
});

test("conciliação sugere, confirma, desfaz e mostra órfãs", async () => {
  let state = await getReconciliation(db, member,
    { accountId: bancoId });
  const pixLine: any = state.lines.find(
    (l: any) => l.amountCents === 150000);
  assert.equal(pixLine.status, "pendente");
  assert.equal(pixLine.suggestions.ambiguous, false);
  assert.equal(pixLine.suggestions.suggestedSettlementId,
    pixSettlementId);
  // Baixa sem linha visível como não conciliada.
  assert.ok(state.unmatchedSettlements.some(
    (s: any) => s.id === rentSettlementId));
  const match = await confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: pixLine.id, settlementId: pixSettlementId,
    }));
  state = await getReconciliation(db, member, { accountId: bancoId });
  assert.equal(state.totals.linesMatched, 1);
  assert.ok(!state.unmatchedSettlements.some(
    (s: any) => s.id === pixSettlementId));
  // Confirmar de novo é barrado.
  await rejects(confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: pixLine.id, settlementId: pixSettlementId,
    })), "ja_conciliado");
  // Valor divergente e conta divergente são barrados no banco.
  const rentLine: any = state.lines.find(
    (l: any) => l.amountCents === -25075);
  await rejects(confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: rentLine.id, settlementId: pixSettlementId,
    })), "conciliacao_valor_divergente");
  const caixaSettlement = await createFinanceSettlement(db, member,
    parseOrThrow(financeSettlementSchema, {
      accountId: caixaId, direction: "saida", amount: 250.75,
      method: "dinheiro", settledAt: "2026-12-11T15:00:00.000Z",
      description: "Aluguel em dinheiro",
      idempotencyKey: key("baixa-caixa"),
    }), opts);
  await rejects(confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: rentLine.id,
      settlementId: caixaSettlement.settlement!.id,
    })), "conciliacao_conta_divergente");
  // Desfazer é registro novo; linha e baixa voltam a órfãs.
  const undone = await undoReconciliationMatch(db, member,
    parseOrThrow(financeReconcileUndoSchema, {
      matchId: match.match.id, reason: "par confirmado por engano",
    }));
  assert.equal(undone.match.matchKind, "desfazer");
  state = await getReconciliation(db, member, { accountId: bancoId });
  assert.equal(state.totals.linesMatched, 0);
  assert.ok(state.unmatchedSettlements.some(
    (s: any) => s.id === pixSettlementId));
  // Histórico preservado: match + desfazer.
  assert.equal(await countSql(
    `select count(*) total
     from public.financial_reconciliation_matches
     where company_id=$1 and statement_line_id=$2`,
    [A, pixLine.id]), 2);
  // Reconfirmar depois de desfazer funciona.
  await confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: pixLine.id, settlementId: pixSettlementId,
    }));
  await confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: rentLine.id, settlementId: rentSettlementId,
    }));
  state = await getReconciliation(db, member, { accountId: bancoId });
  assert.equal(state.totals.linesMatched, 2);
});

test("linha órfã gera título+baixa conciliados; ignorar é reversível", async () => {
  const balanceBefore: number = await balanceOf(bancoId);
  let state = await getReconciliation(db, member,
    { accountId: bancoId });
  const marketLine: any = state.lines.find(
    (l: any) => l.amountCents === -8990);
  assert.equal(marketLine.status, "pendente");
  assert.equal(marketLine.suggestions.candidates.length, 0);
  const generated = await generateEntryFromStatementLine(
    db, member, marketLine.id,
    parseOrThrow(financeStatementLineEntrySchema, {
      categoryId: await categoryId("outras_despesas"),
      method: "pix", idempotencyKey: key("linha-orfa"),
    }), opts);
  assert.equal(generated.entry!.kind, "pagar");
  assert.equal(generated.entry!.status, "baixado");
  assert.equal(generated.entry!.origin, "importacao");
  assert.equal(generated.line.status, "conciliada");
  // Saldo muda pela baixa gerada, não pela importação.
  assert.equal(await balanceOf(bancoId), balanceBefore - 8990);
  await rejects(generateEntryFromStatementLine(db, member,
    marketLine.id,
    parseOrThrow(financeStatementLineEntrySchema, {
      method: "pix", idempotencyKey: key("linha-orfa-2"),
    }), opts), "linha_ja_gerou_lancamento");
  // Tarifa órfã: ignorar com motivo e desfazer.
  state = await getReconciliation(db, member, { accountId: bancoId });
  const feeLine: any = state.lines.find(
    (l: any) => l.amountCents === -1290);
  const ignored = await ignoreStatementLine(db, member, feeLine.id,
    parseOrThrow(financeStatementLineIgnoreSchema, {
      reason: "tarifa já lançada em outra conta",
    }), opts);
  assert.equal(ignored.line.status, "ignorada");
  await rejects(confirmReconciliationMatch(db, member,
    parseOrThrow(financeReconcileMatchSchema, {
      statementLineId: feeLine.id, settlementId: rentSettlementId,
    })), "linha_ignorada");
  const restored = await unignoreStatementLine(db, member, feeLine.id);
  assert.equal(restored.line.status, "pendente");
});

test("notificações de vencimento/atraso deduplicadas e resolvidas", async () => {
  const overdue = await manualEntry({
    kind: "pagar", description: "Conta atrasada etapa3",
    amount: 70, dueDate: "2026-12-10", accrualDate: "2026-12-01",
  });
  const dueSoon = await manualEntry({
    kind: "receber", description: "Receber em breve etapa3",
    amount: 80, dueDate: "2026-12-18",
  });
  await syncFinanceSchedule(db, member, opts);
  await syncFinanceSchedule(db, member, opts);
  let notifications = await listNotifications(db, owner,
    { page: 1, pageSize: 100 }, opts);
  const finance = notifications.items.filter(
    (n: any) => n.type.startsWith("financeiro_"));
  const overdueNotes = finance.filter(
    (n: any) => n.financialEntryId === overdue.id);
  assert.equal(overdueNotes.length, 1);
  assert.equal(overdueNotes[0].type, "financeiro_atrasado");
  assert.ok(finance.some((n: any) =>
    n.financialEntryId === dueSoon.id
    && n.type === "financeiro_vencendo"));
  // Baixar resolve a notificação na próxima sincronização.
  await settle({
    direction: "saida", amount: 70,
    allocations: [{ entryId: overdue.id, amount: 70 }],
  });
  await syncFinanceSchedule(db, member, opts);
  notifications = await listNotifications(db, owner,
    { page: 1, pageSize: 100 }, opts);
  assert.ok(!notifications.items.some(
    (n: any) => n.financialEntryId === overdue.id));
  // Visão geral de quem escreve também sincroniza sem duplicar.
  const overview = await getFinanceOverview(db, member, opts);
  assert.ok(overview.overdueEntries.length >= 0);
  notifications = await listNotifications(db, owner,
    { page: 1, pageSize: 100 }, opts);
  assert.equal(notifications.items.filter((n: any) =>
    n.financialEntryId === dueSoon.id).length, 1);
});

test("RLS duas empresas e papéis nas tabelas da etapa 3", async () => {
  for (const table of [
    "financial_installment_groups", "financial_recurring_rules",
    "bank_statement_imports", "bank_statement_lines",
    "financial_reconciliation_matches",
  ]) {
    const seen = await db.queryAs(ownerB,
      `select id from public.${table} where company_id=$1`, [A]);
    assert.equal(seen.rows.length, 0, table);
  }
  const groupsB = await listInstallmentGroups(db, ctxB);
  assert.equal(groupsB.items.length, 0);
  const rulesB = await listRecurringRules(db, ctxB);
  assert.equal(rulesB.items.length, 0);
  const reconciliationB = await getReconciliation(db, ctxB, {});
  assert.equal(reconciliationB.lines.length, 0);
  // Viewer lê, não escreve nem por SQL direto.
  await rejects(generateRecurringEntries(db, viewer,
    parseOrThrow(financeRecurringGenerateSchema, {}), opts),
  "somente_leitura");
  await sqlRejects(db.queryAs(viewerA,
    `insert into public.financial_recurring_rules(
       company_id, kind, description, amount, frequency, starts_on,
       created_by)
     values ($1,'pagar','Regra viewer',10,'mensal','2027-01-01',$2)`,
    [A, viewerA]), /row-level security|sem_acesso_a_empresa/);
  await sqlRejects(db.queryAs(memberA,
    `insert into public.financial_recurring_rules(
       company_id, kind, description, amount, frequency, starts_on,
       created_by)
     values ($1,'pagar','Regra member',10,'mensal','2027-01-01',$2)`,
    [A, memberA]), /row-level security|sem_acesso_a_empresa/);
  // Member concilia/importa, mas não parcela nem cadastra regra.
  const state = await getReconciliation(db, member,
    { accountId: bancoId });
  assert.ok(state.totals.linesMatched >= 2);
});
