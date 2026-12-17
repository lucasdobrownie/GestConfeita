import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../lib/db/client";
import {
  permissionsFor, scrubShape,
} from "../lib/domain/permissions";
import { analyticsPermissions } from "../lib/domain/analytics";
import {
  getProduct, getSupplier, listIngredients,
} from "../lib/repositories";
import {
  getCustomer, saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  createFinanceEntry, getFinanceOverview, listFinanceAccounts,
  listFinanceCategories, listFinanceEntries, saveFinanceAccount,
} from "../lib/repositories/finance";
import {
  getFinanceReport, getFinanceReportCsv,
} from "../lib/repositories/finance-reports";
import {
  pricingReport, pricingReportCsvExport, simulateVariantPricing,
} from "../lib/repositories/pricing";
import {
  getRecipe, publishRecipe, saveRecipe, saveVariantLink,
} from "../lib/repositories/recipes";
import {
  saveIngredient, saveProduct, saveSupplier, saveSupplierItem,
} from "../lib/repositories";
import {
  createSalesOrder, getSalesOrder,
} from "../lib/repositories/sales";
import {
  addSalesAttachment, getSalesAttachmentFile,
  registerSalesPayment,
} from "../lib/repositories/sales-payments";
import {
  getStockItemDetail, listStockItems, postStockOperation,
} from "../lib/repositories/stock";
import {
  getPurchaseOrder, savePurchaseOrder,
} from "../lib/repositories/purchases";
import {
  stockReport, stockReportCsvExport,
} from "../lib/repositories/stock-reports";
import { listProductionDemands }
  from "../lib/repositories/production";
import { createProductionOrders }
  from "../lib/repositories/production-orders";
import {
  createProductionShoppingList, getProductionShoppingList,
} from "../lib/repositories/production-materials";
import { updateAnalyticsSettings }
  from "../lib/repositories/analytics-settings";
import {
  customerSchema, financeAccountSchema, financeEntrySchema,
  financeReportQuerySchema, parseOrThrow,
  productionDemandsQuerySchema, productionOrderCreateSchema,
  productionShoppingListCreateSchema, salesOrderSchema,
  salesPaymentSchema,
} from "../lib/validation";

// Etapa 1, frente matriz: a mesma regra de leitura vale no shape
// retornado pelos repositórios (base das APIs), nos CSVs e nos
// downloads. Owner/admin completos; member operacional sem
// caixa/lucro/margem/custo/documento/anexo financeiro até liberação
// expressa; viewer resumido, sem valores/pessoal/anexos e sem escrita.

process.env.GESTCONFEITA_SEED_DEV = "0";
const storageDir = mkdtempSync(join(tmpdir(), "gestconfeita-matriz-"));
process.env.GESTCONFEITA_STORAGE_DIR = storageDir;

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
const T0 = new Date("2026-12-16T15:00:00.000Z");
const MONDAY = "2026-12-21T17:00:00.000Z";

let db: Database;
let seq = 0;
let customerId = "";
let supplierId = "";
let ingredientId = "";
let stockItemId = "";
let recipeId = "";
let productId = "";
let variantId = "";
let orderId = "";
let purchaseOrderId = "";
let financeEntryId = "";
let proofAttachmentId = "";
let referenceAttachmentId = "";
let productionListId = "";

const key = (label: string) => `${label}-${++seq}-matriz`;
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};
const has = (value: unknown, keyName: string): boolean => {
  if (Array.isArray(value)) return value.some((v) => has(v, keyName));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(
    ([k, v]) => k === keyName || has(v, keyName));
};
const lacks = (value: unknown, ...keys: string[]) => {
  for (const k of keys) {
    assert.equal(has(value, k), false, `chave sensível vazou: ${k}`);
  }
};
const jsonLacks = (value: unknown, ...texts: string[]) => {
  const json = JSON.stringify(value);
  for (const text of texts) {
    const at = json.indexOf(text);
    assert.equal(at, -1,
      `valor vazou: ${text} em ${json.slice(Math.max(0, at - 80), at + 80)}`);
  }
};

const pngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
const pdfBytes = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n");

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-matriz'),
      ('${B}','Empresa B','empresa-b-matriz');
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
      name: "Maria Matriz", legalName: "Maria Matriz Silva",
      document: "529.982.247-25",
      birthdayDay: 18, birthdayMonth: 12, birthdayYear: 1990,
      preferences: "Chocolate meio amargo",
      dietaryRestrictions: "Alergia a amendoim",
      notes: "Observação interna da cliente",
      contacts: [{
        kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true,
      }],
      addresses: [{
        label: "Casa", zipCode: "50000-000",
        street: "Rua das Flores", number: "123",
        district: "Centro", city: "Recife", state: "PE",
        isDefault: true,
      }],
    }));
  customerId = customer.id;

  const supplier = await saveSupplier(db, owner, {
    name: "Distribuidora Matriz",
    legalName: "Distribuidora Matriz LTDA",
    tradeName: "Matriz Doces", personType: "juridica",
    document: "11.222.333/0001-81",
    stateRegistration: "123456789",
    addressStreet: "Rua do Comércio", addressNumber: "456",
    addressDistrict: "Centro", addressCity: "Recife",
    addressState: "PE", addressZip: "50010-000",
    paymentTerms: "30 dias", leadTimeDays: 3,
    minOrderValue: 200, deliveryFee: 15,
    contacts: [{
      name: "Ana Vendas", roleLabel: "vendas",
      whatsapp: "81999990000", email: "ana@exemplo.local",
      isPrimary: true,
    }],
  });
  supplierId = supplier.id;

  const ingredient = await saveIngredient(db, owner, {
    name: "Chocolate Matriz", kind: "ingrediente",
    baseUnitCode: "g", purchaseQty: 1000,
    purchaseUnitCode: "g", purchasePrice: 45,
    supplierId, isActive: true,
  });
  ingredientId = ingredient.id;
  stockItemId = ((await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and ingredient_id=$2`,
    [A, ingredientId])).rows[0] as any).id;
  await saveSupplierItem(db, owner, supplierId, {
    stockItemId, supplierSku: "CHOC-MATRIZ", purchaseQty: 1000,
    purchaseUnitCode: "g", purchasePrice: 45, isPreferred: true,
  });
  await postStockOperation(db, owner, {
    operationKind: "entrada_manual",
    idempotencyKey: key("entrada-estoque"),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId, qty: 100, unitCode: "g", unitCost: 0.045 }],
  });

  const recipe = await saveRecipe(db, owner, {
    name: "Ficha Matriz", purpose: "final", yieldQty: 10,
    yieldUnitCode: "un", prepMinutes: 10, ovenMinutes: 20,
    restMinutes: 0, packagingCost: 0, gasCost: 0, energyCost: 0,
    waterCost: 0, laborMinutes: 0, laborRate: 0, markupPct: 99,
    confirmPackagingDuplicate: false,
    sections: [{ kind: "massa", title: "Massa", items: [{
      type: "ingrediente", ingredientId, qty: 350, unitCode: "g",
    }] }],
  } as any);
  recipeId = recipe.id;
  const published = await publishRecipe(db, owner, recipeId);
  const product = await saveProduct(db, owner, {
    name: "Bolo Matriz", status: "ativo", productType: "produzido",
    flavors: [], variants: [{
      name: "Padrão", sku: "BOLO-MATRIZ", priceOverride: 100,
      targetMarkupPct: 99, isActive: true,
    }],
  });
  productId = product.id;
  variantId = product.variants[0].id;
  await saveVariantLink(db, owner, recipeId, {
    productVariantId: variantId,
    recipeVersionId: published.publishedVersionId,
    scaleFactor: 1, isPrimary: true,
  });

  const purchase = await savePurchaseOrder(db, owner, {
    supplierId, freightAmount: 20, discountAmount: 5,
    otherCostsAmount: 0,
    items: [{
      stockItemId, orderedQty: 2, purchaseUnitCode: "kg",
      unitPrice: 30,
    }],
  });
  purchaseOrderId = purchase.id;

  await saveFinanceAccount(db, owner,
    parseOrThrow(financeAccountSchema, {
      name: "Caixa Matriz", kind: "caixa", openingBalance: 123.45,
      openingDate: "2026-12-01",
    }), undefined, { now: T0 });
  const categories = await listFinanceCategories(db, owner);
  const saleCategory = categories.items.find(
    (c: any) => c.systemKey === "venda_produtos");
  const entry = await createFinanceEntry(db, owner,
    parseOrThrow(financeEntrySchema, {
      kind: "receber", description: "Título matriz",
      categoryId: saleCategory!.id, customerId,
      accrualDate: "2026-12-16", dueDate: "2026-12-20",
      amount: 987.65, idempotencyKey: key("titulo"),
    }));
  financeEntryId = entry.entry!.id;

  const order = await createSalesOrder(db, owner,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId, fulfillment: "entrega",
      items: [{
        clientKey: "bolo", itemKind: "personalizado", name: "Bolo",
        description: "Bolo de teste", quantity: 1, unitPrice: 200,
      }],
      scheduledStartAt: MONDAY,
      internalNotes: "Nota interna da encomenda",
    }), { now: T0 });
  orderId = order.id;
  const proof = await addSalesAttachment(db, owner, { orderId }, {
    purpose: "comprovante", bytes: pdfBytes,
    declaredType: "application/pdf", originalName: "comprovante.pdf",
  });
  proofAttachmentId = proof.attachment.id;
  const reference = await addSalesAttachment(db, member, { orderId }, {
    purpose: "referencia", bytes: pngBytes,
    declaredType: "image/png", originalName: "referencia.png",
  });
  referenceAttachmentId = reference.attachment.id;
  await registerSalesPayment(db, member, orderId,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "cartao_credito", amount: 40,
      feeAmount: 1.25, externalReference: "ref-externa-secreta",
      proofAttachmentId, idempotencyKey: key("sinal"),
    }), null, { now: T0 });

  // Encomenda de catálogo confirmada gera demanda/ordem de produção
  // com falta de material para a lista de compras valorizada.
  const catalogOrder = await createSalesOrder(db, owner,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId,
      items: [{
        clientKey: "catalogo", itemKind: "catalogo",
        productVariantId: variantId, quantity: 10,
      }],
      scheduledStartAt: MONDAY,
    }), { now: T0 });
  await registerSalesPayment(db, member, catalogOrder.id,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", amount: 500,
      idempotencyKey: key("sinal-catalogo"),
    }), null, { now: T0 });
  const demands = await listProductionDemands(db, owner,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId: catalogOrder.id, pageSize: 100,
    }), { now: T0 });
  assert.ok(demands.items.length >= 1);
  const created = await createProductionOrders(db, member,
    parseOrThrow(productionOrderCreateSchema, {
      idempotencyKey: key("ordem-producao"),
      allocations: [{ demandId: demands.items[0].id }],
      plannedDate: "2026-12-18",
    }), { now: T0 });
  const list = await createProductionShoppingList(db, owner,
    parseOrThrow(productionShoppingListCreateSchema, {
      idempotencyKey: key("lista-producao"),
      orderIds: [created.items[0].item.id],
    }), { now: T0 });
  productionListId = list.id;
});

after(async () => {
  await db.close();
  rmSync(storageDir, { recursive: true, force: true });
});

test("domínio: matriz única e analytics derivam das mesmas liberações", () => {
  const ownerCaps = permissionsFor("owner");
  assert.equal(ownerCaps.governance, true);
  assert.equal(ownerCaps.financial, true);
  assert.equal(ownerCaps.personalData, true);

  const adminCaps = permissionsFor("admin");
  assert.equal(adminCaps.governance, false);
  assert.equal(adminCaps.financial, true);
  assert.equal(adminCaps.costs, true);
  assert.equal(adminCaps.personalData, true);

  const memberCaps = permissionsFor("member");
  assert.equal(memberCaps.operational, true);
  assert.equal(memberCaps.orderValues, true);
  assert.equal(memberCaps.contacts, true);
  assert.equal(memberCaps.commercial, false);
  assert.equal(memberCaps.financial, false);
  assert.equal(memberCaps.costs, false);
  assert.equal(memberCaps.personalData, false);
  assert.equal(memberCaps.financialAttachments, false);

  const released = permissionsFor("member", {
    memberCommercial: true, memberFinancial: true,
    viewerOperational: true,
  });
  assert.equal(released.commercial, true);
  assert.equal(released.financial, true);
  assert.equal(released.costs, true);
  assert.equal(released.financialAttachments, true);
  // Liberação comercial/financeira não libera documento pessoal.
  assert.equal(released.personalData, false);

  const viewerCaps = permissionsFor("viewer");
  assert.equal(viewerCaps.operational, true);
  assert.equal(viewerCaps.orderValues, false);
  assert.equal(viewerCaps.customerNames, false);
  assert.equal(viewerCaps.attachments, false);
  assert.equal(viewerCaps.canWrite, false);
  assert.deepEqual(
    permissionsFor("loja", {
      memberCommercial: true, memberFinancial: true,
      viewerOperational: true,
    }),
    permissionsFor("desconhecido"));

  assert.deepEqual(analyticsPermissions("member"), {
    operational: true, commercial: false, financial: false,
    customerNames: true, canConfigure: false,
  });
  assert.deepEqual(analyticsPermissions("member", {
    memberCommercial: true, memberFinancial: true,
    viewerOperational: true,
  } as any), {
    operational: true, commercial: true, financial: true,
    customerNames: true, canConfigure: false,
  });

  const shaped = scrubShape(memberCaps, {
    qtyPlanned: 10, materialCost: 15.75, directCost: 2,
    totalCost: 17.75, unitCost: 1.775, lossValue: 3,
    estimatedAmount: 45, document: "52998224725",
    nested: { marginPct: 40, qtyLost: 1 },
    customerName: "Maria", customization: "Nome no bolo",
    atMinimum: { price: 15.75 }, atSuggested: { price: 31.34 },
  });
  assert.equal(shaped.qtyPlanned, 10);
  assert.equal(shaped.document, "***.***.247-**");
  lacks(shaped, "materialCost", "directCost", "totalCost",
    "unitCost", "lossValue", "estimatedAmount", "marginPct");
  assert.equal(shaped.nested.qtyLost, 1);
  // "customer"/"customization" não são custo ("custo" ao normalizar).
  assert.equal(shaped.customerName, "Maria");
  assert.equal(shaped.customization, "Nome no bolo");
  lacks(shaped, "atMinimum", "atSuggested");
});

test("financeiro: owner/admin completos; member/viewer sem caixa nem relatório", async () => {
  for (const ctx of [owner, admin]) {
    const overview = await getFinanceOverview(db, ctx, { now: T0 });
    assert.equal(overview.totals.balanceCents, 66220);
    assert.ok(overview.openEntries.some(
      (e: any) => e.id === financeEntryId && e.amountCents === 98765));
    const report = await getFinanceReport(db, ctx,
      parseOrThrow(financeReportQuerySchema, { month: "2026-12" }),
      { now: T0 });
    assert.equal(report.cash.closingBalanceCents, 66220);
    assert.ok(has(report, "lucroCents") || has(report, "faturamentoCents"));
    const csv = await getFinanceReportCsv(db, ctx,
      parseOrThrow(financeReportQuerySchema, { month: "2026-12" }),
      { now: T0 });
    assert.match(csv.csv, /Caixa|Faturamento|Lucro/);
  }

  for (const ctx of [member, viewer]) {
    await rejects(getFinanceOverview(db, ctx, { now: T0 }),
      "financeiro_restrito");
    await rejects(listFinanceEntries(db, ctx), "financeiro_restrito");
    await rejects(getFinanceReport(db, ctx,
      parseOrThrow(financeReportQuerySchema, { month: "2026-12" }),
      { now: T0 }), "financeiro_restrito");
    await rejects(getFinanceReportCsv(db, ctx,
      parseOrThrow(financeReportQuerySchema, { month: "2026-12" }),
      { now: T0 }), "financeiro_restrito");

    // Contas/categorias operacionais não carregam saldo/total.
    const accounts = await listFinanceAccounts(db, ctx);
    const account = accounts.items.find(
      (a: any) => a.name === "Caixa Matriz");
    assert.ok(account);
    lacks(account, "balance", "balanceCents", "openingBalance",
      "openingBalanceCents", "totalInCents", "totalOutCents");
    jsonLacks(accounts, "12345", "123.45");
  }

  // Escrita financeira operacional do member continua, mas o retorno
  // não vira leitura do valor lançado.
  const created = await createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "pagar", description: "Despesa operacional matriz",
      accrualDate: "2026-12-16", dueDate: "2026-12-21",
      amount: 77.77, idempotencyKey: key("despesa-member"),
    }));
  assert.ok(created.entry!.id);
  lacks(created, "amount", "amountCents", "openCents",
    "allocatedCents");
  jsonLacks(created, "7777", "77.77");
});

test("precificação e receita: custo/margem omitidos sem liberação", async () => {
  const ownerRecipe = await getRecipe(db, owner, recipeId);
  assert.equal(ownerRecipe.cost.totalCost, 15.75);
  assert.ok(has(ownerRecipe, "sectionSubtotals"));
  const adminRecipe = await getRecipe(db, admin, recipeId);
  assert.equal(adminRecipe.cost.totalCost, 15.75);

  for (const ctx of [member, viewer]) {
    const recipe = await getRecipe(db, ctx, recipeId);
    assert.equal(recipe.name, "Ficha Matriz");
    lacks(recipe, "totalCost", "unitCost", "sectionSubtotals",
      "snapshots", "markupPct", "marginPct", "suggestedTotal",
      "suggestedUnit", "lineCost", "unitCostBase");
    jsonLacks(recipe, "15.75");
  }

  const ownerSim = await simulateVariantPricing(
    db, owner, variantId, {});
  assert.ok(has(ownerSim, "fullCost") || has(ownerSim, "recipeCost"));
  const memberSim = await simulateVariantPricing(
    db, member, variantId, {});
  lacks(memberSim, "fullCost", "unitFullCost", "minimumPrice",
    "suggestedPrice", "suggestedRoundedPrice", "estimatedProfit",
    "contributionMargin", "profitMarginPct", "realizedMarkupPct",
    "targetMarkupPct", "recipeCost");
  jsonLacks(memberSim, "15.75");

  const query = {
    q: "", page: 1, pageSize: 50, sort: "nome", order: "asc",
    includeInactive: "false", format: "json",
  } as any;
  const ownerReport = await pricingReport(db, owner, query);
  const ownerRow = ownerReport.items.find(
    (i: any) => i.productId === productId);
  assert.ok(ownerRow);
  assert.equal(ownerRow.currentPrice, 100);
  assert.ok(has(ownerRow, "fullCost"));

  const memberReport = await pricingReport(db, member, query);
  const memberRow = memberReport.items.find(
    (i: any) => i.productId === productId);
  assert.ok(memberRow);
  assert.equal(memberRow.currentPrice, 100);
  assert.deepEqual(memberReport.summary, {});
  lacks(memberRow, "fullCost", "unitFullCost", "minimumPrice",
    "suggestedRoundedPrice", "estimatedProfit",
    "contributionMargin", "state", "states", "stateLabel",
    "pendingReviews");

  const viewerReport = await pricingReport(db, viewer, query);
  const viewerRow = viewerReport.items.find(
    (i: any) => i.productId === productId);
  assert.ok(viewerRow);
  assert.deepEqual(viewerReport.summary, {});
  lacks(viewerRow, "currentPrice", "unitCurrentPrice", "fullCost",
    "minimumPrice", "suggestedRoundedPrice", "estimatedProfit",
    "state", "states", "stateLabel");

  const memberCsv = await pricingReportCsvExport(db, member, query);
  assert.match(memberCsv, /Bolo Matriz/);
  assert.match(memberCsv, /100,00/);
  assert.doesNotMatch(memberCsv, /Custo|Margem|Markup|Lucro/);
  await rejects(pricingReportCsvExport(db, viewer, query),
    "valores_restritos");
  const ownerCsv = await pricingReportCsvExport(db, owner, query);
  assert.match(ownerCsv, /Custo completo/);
});

test("cliente e fornecedor: documento mascarado e pessoal fora do viewer", async () => {
  for (const ctx of [owner, admin]) {
    const customer = await getCustomer(db, ctx, customerId);
    assert.equal(customer.document, "52998224725");
    assert.equal(customer.name, "Maria Matriz");
    assert.equal(customer.contacts[0].normalizedValue,
      "5581999998888");
    assert.equal(customer.addresses[0].street, "Rua das Flores");
    assert.ok(has(customer.history, "totalPaid"));
    const supplier = await getSupplier(db, ctx, supplierId);
    assert.equal(supplier.document, "11222333000181");
    assert.ok(has(supplier, "purchase_price")
      || has(supplier, "purchasePrice"));
  }

  const memberCustomer = await getCustomer(db, member, customerId);
  assert.equal(memberCustomer.name, "Maria Matriz");
  assert.equal(memberCustomer.document, "***.***.247-**");
  assert.equal(memberCustomer.documentFormatted, "***.***.247-**");
  assert.equal(memberCustomer.contacts[0].normalizedValue,
    "5581999998888");
  assert.equal(memberCustomer.addresses[0].street, "Rua das Flores");
  lacks(memberCustomer, "birthdayYear", "totalSpent", "totalPaid",
    "refundPending");
  assert.equal(typeof memberCustomer.history.openBalance, "number");
  assert.ok(memberCustomer.history.recentDocuments.some(
    (d: any) => d.totalAmount === 200));
  jsonLacks(memberCustomer, "52998224725", "529.982.247-25", "1990");

  const viewerCustomer = await getCustomer(db, viewer, customerId);
  assert.equal(viewerCustomer.document, "***.***.247-**");
  assert.equal(viewerCustomer.name, undefined);
  lacks(viewerCustomer, "legalName", "contacts", "addresses",
    "birthdayDay", "birthdayMonth", "birthdayYear", "preferences",
    "dietaryRestrictions", "notes", "totalSpent", "totalPaid",
    "refundPending", "openBalance", "totalAmount");
  jsonLacks(viewerCustomer, "Maria Matriz", "81999998888",
    "Rua das Flores", "52998224725");

  const memberSupplier = await getSupplier(db, member, supplierId);
  assert.equal(memberSupplier.document, "**.***.***/0001-**");
  assert.equal(memberSupplier.contacts.length, 1);
  lacks(memberSupplier, "state_registration", "stateRegistration",
    "purchase_price", "purchasePrice", "last_purchase_price",
    "lastPurchasePrice");
  jsonLacks(memberSupplier, "11222333000181", "123456789");

  const viewerSupplier = await getSupplier(db, viewer, supplierId);
  assert.equal(viewerSupplier.document, "**.***.***/0001-**");
  lacks(viewerSupplier, "legal_name", "legalName", "contacts",
    "address_street", "addressStreet", "address_zip", "addressZip",
    "primary_contact_name", "primary_contact_phone",
    "primary_contact_whatsapp", "primary_contact_email",
    "min_order_value", "minOrderValue", "delivery_fee",
    "deliveryFee", "purchase_price", "purchasePrice");
  jsonLacks(viewerSupplier, "11222333000181", "Ana Vendas",
    "81999990000", "Rua do Comércio");
});

test("estoque, compras e produção: quantidades sim, custos não", async () => {
  const ownerStock = await getStockItemDetail(db, owner, stockItemId);
  assert.equal(ownerStock.item.qtyOnHand, 100);
  assert.equal(ownerStock.item.averageUnitCost, 0.045);
  assert.equal(ownerStock.item.totalValue, 4.5);

  for (const ctx of [member, viewer]) {
    const detail = await getStockItemDetail(db, ctx, stockItemId);
    assert.equal(detail.item.qtyOnHand, 100);
    lacks(detail, "averageUnitCost", "totalValue",
      "replacementUnitCost", "costDivergencePct",
      "averageUnitCostFormatted", "totalValueFormatted",
      "unitCost", "totalCost", "acquisitionUnitCost");
    const list = await listStockItems(db, ctx,
      { q: "Chocolate Matriz", page: 1, pageSize: 20 });
    assert.equal(list.items[0].qtyOnHand, 100);
    lacks(list, "averageUnitCost", "totalValue",
      "replacementUnitCost");

    const report = await stockReport(db, ctx, { kind: "posicao" });
    const row = report.rows.find(
      (r: any) => r.stockItemId === stockItemId
        || r.itemName === "Chocolate Matriz");
    assert.ok(row);
    assert.equal(row.qtyOnHand, 100);
    lacks(report, "averageUnitCost", "replacementUnitCost",
      "costDivergencePct", "totalValue");
    const csv = await stockReportCsvExport(db, ctx,
      { kind: "posicao" });
    assert.match(csv, /Chocolate Matriz/);
    assert.doesNotMatch(csv, /Custo médio|Valor total|Custo reposição/);

    const purchase = await getPurchaseOrder(db, ctx, purchaseOrderId);
    assert.equal(purchase.supplierName, "Distribuidora Matriz");
    assert.equal(purchase.items[0].orderedQty, 2);
    lacks(purchase, "unitPrice", "totalAmount", "subtotalAmount",
      "freightAmount", "discountAmount", "otherCostsAmount",
      "lineTotal", "packagePrice");
    jsonLacks(purchase, "\"unitPrice\":30");
  }

  const ownerCsv = await stockReportCsvExport(db, owner,
    { kind: "posicao" });
  assert.match(ownerCsv, /Custo médio/);
  assert.match(ownerCsv, /Valor total/);

  const ownerList = await getProductionShoppingList(
    db, owner, productionListId);
  assert.ok(ownerList.items.length >= 1);
  assert.ok(has(ownerList, "estimatedAmount")
    || has(ownerList, "estimatedValue")
    || has(ownerList, "totalEstimatedValue"));
  for (const ctx of [member, viewer]) {
    const list = await getProductionShoppingList(
      db, ctx, productionListId);
    assert.ok(list.items.length >= 1);
    assert.ok(list.items[0].qtyShortage > 0);
    lacks(list, "estimatedAmount", "estimatedValue",
      "totalEstimatedValue", "unitCost", "materialCost",
      "directCost", "totalCost", "lossValue");
  }
});

test("encomenda: member opera valores; viewer resumido; anexo financeiro travado", async () => {
  const ownerOrder = await getSalesOrder(db, owner, orderId,
    { now: T0 });
  assert.equal(ownerOrder.totalAmount, 200);
  assert.equal(ownerOrder.customerName, "Maria Matriz");
  assert.equal(ownerOrder.attachments.length, 2);
  assert.ok(ownerOrder.payments.some(
    (p: any) => p.feeAmount === 1.25
      && p.externalReference === "ref-externa-secreta"
      && p.proofAttachmentId === proofAttachmentId));

  const memberOrder = await getSalesOrder(db, member, orderId,
    { now: T0 });
  assert.equal(memberOrder.totalAmount, 200);
  assert.equal(memberOrder.paidAmount, 40);
  assert.equal(memberOrder.balanceAmount, 160);
  assert.equal(memberOrder.customerName, "Maria Matriz");
  assert.equal(memberOrder.attachments.length, 1);
  assert.equal(memberOrder.attachments[0].purpose, "referencia");
  lacks(memberOrder, "feeAmount", "externalReference",
    "proofAttachmentId");
  lacks(memberOrder.payments[0], "feeAmount", "netAmount",
    "externalReference", "proofAttachmentId");
  jsonLacks(memberOrder, "ref-externa-secreta", proofAttachmentId);

  const viewerOrder = await getSalesOrder(db, viewer, orderId,
    { now: T0 });
  assert.equal(viewerOrder.status, ownerOrder.status);
  lacks(viewerOrder, "customerName", "customerSnapshot",
    "deliveryAddressSnapshot", "customerAddressId", "totalAmount",
    "subtotalAmount", "paidAmount", "balanceAmount",
    "depositRequiredAmount", "unitPrice", "amount", "feeAmount",
    "netAmount", "externalReference", "proofAttachmentId",
    "attachments", "messages", "notes", "internalNotes");
  jsonLacks(viewerOrder, "Maria Matriz", "81999998888",
    "Rua das Flores", "ref-externa-secreta", proofAttachmentId,
    referenceAttachmentId);

  const reference = await getSalesAttachmentFile(
    db, member, referenceAttachmentId);
  assert.equal(reference.mimeType, "image/png");
  assert.ok(reference.bytes.length > 0);
  await rejects(getSalesAttachmentFile(db, member, proofAttachmentId),
    "anexo_financeiro_restrito");
  await rejects(getSalesAttachmentFile(db, viewer, referenceAttachmentId),
    "anexos_restritos");
  await rejects(getSalesAttachmentFile(db, viewer, proofAttachmentId),
    "anexo_financeiro_restrito");
  const proof = await getSalesAttachmentFile(
    db, admin, proofAttachmentId);
  assert.equal(proof.mimeType, "application/pdf");
});

test("catálogo e ingrediente: preço de venda operacional, custo confidencial", async () => {
  const ownerProduct = await getProduct(db, owner, productId);
  assert.equal(ownerProduct.variants[0].price_override, 100);
  const memberProduct = await getProduct(db, member, productId);
  assert.equal(memberProduct.variants[0].price_override, 100);
  lacks(memberProduct, "target_markup_pct", "targetMarkupPct",
    "storage_path");
  const viewerProduct = await getProduct(db, viewer, productId);
  lacks(viewerProduct, "price_override", "priceOverride",
    "target_markup_pct", "targetMarkupPct", "storage_path");

  const ownerIngredients = await listIngredients(db, owner,
    { q: "Chocolate Matriz", page: 1, pageSize: 20 });
  assert.equal(ownerIngredients.items[0].purchase_price, 45);
  for (const ctx of [member, viewer]) {
    const ingredients = await listIngredients(db, ctx,
      { q: "Chocolate Matriz", page: 1, pageSize: 20 });
    assert.equal(ingredients.items[0].name, "Chocolate Matriz");
    lacks(ingredients, "purchase_price", "purchasePrice",
      "unit_cost_base", "unitCostBase");
  }
});

test("viewer não escreve em módulo operacional", async () => {
  await rejects(saveCustomer(db, viewer,
    parseOrThrow(customerSchema, {
      name: "Cliente Viewer",
      contacts: [{ kind: "whatsapp", value: "81988887777" }],
    })), "somente_leitura");
  await rejects(createSalesOrder(db, viewer,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId,
      items: [{
        clientKey: "viewer", itemKind: "personalizado",
        name: "Bolo Viewer", quantity: 1, unitPrice: 10,
      }],
      scheduledStartAt: MONDAY,
    }), { now: T0 }), "somente_leitura");
  await rejects(postStockOperation(db, viewer, {
    operationKind: "entrada_manual",
    idempotencyKey: key("entrada-viewer"),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId, qty: 1, unitCode: "g", unitCost: 0.045 }],
  }), "somente_leitura");
  await rejects(createProductionShoppingList(db, viewer,
    parseOrThrow(productionShoppingListCreateSchema, {
      idempotencyKey: key("lista-viewer"),
      orderIds: [],
    }), { now: T0 }), "somente_leitura");
});

test("liberação expressa: member recebe comercial/financeiro/custo, documento segue mascarado", async () => {
  await updateAnalyticsSettings(db, owner, {
    memberCommercial: true, memberFinancial: true,
    viewerOperational: true,
  });

  const overview = await getFinanceOverview(db, member, { now: T0 });
  assert.equal(overview.totals.balanceCents, 66220);
  const entries = await listFinanceEntries(db, member);
  assert.ok(entries.items.some(
    (e: any) => e.id === financeEntryId && e.amountCents === 98765));
  const report = await getFinanceReport(db, member,
    parseOrThrow(financeReportQuerySchema, { month: "2026-12" }),
    { now: T0 });
  assert.equal(report.cash.closingBalanceCents, 66220);
  const financeCsv = await getFinanceReportCsv(db, member,
    parseOrThrow(financeReportQuerySchema, { month: "2026-12" }),
    { now: T0 });
  assert.match(financeCsv.csv, /Caixa|Faturamento|Lucro/);

  const recipe = await getRecipe(db, member, recipeId);
  assert.equal(recipe.cost.totalCost, 15.75);
  const sim = await simulateVariantPricing(db, member, variantId, {});
  assert.ok(has(sim, "fullCost") || has(sim, "recipeCost"));
  const pricingCsv = await pricingReportCsvExport(db, member, {
    q: "", page: 1, pageSize: 50, sort: "nome", order: "asc",
    includeInactive: "false", format: "json",
  } as any);
  assert.match(pricingCsv, /Custo completo/);

  const stock = await getStockItemDetail(db, member, stockItemId);
  assert.equal(stock.item.averageUnitCost, 0.045);
  const purchase = await getPurchaseOrder(db, member, purchaseOrderId);
  assert.equal(purchase.items[0].unitPrice, 30);
  assert.equal(purchase.totalAmount, 75);
  const production = await getProductionShoppingList(
    db, member, productionListId);
  assert.ok(has(production, "estimatedAmount")
    || has(production, "estimatedValue")
    || has(production, "totalEstimatedValue"));

  const order = await getSalesOrder(db, member, orderId, { now: T0 });
  assert.equal(order.attachments.length, 2);
  assert.ok(order.payments.some(
    (p: any) => p.feeAmount === 1.25
      && p.proofAttachmentId === proofAttachmentId));
  const proof = await getSalesAttachmentFile(
    db, member, proofAttachmentId);
  assert.equal(proof.mimeType, "application/pdf");

  const customer = await getCustomer(db, member, customerId);
  assert.equal(customer.document, "***.***.247-**");
  assert.ok(has(customer.history, "totalPaid"));
  jsonLacks(customer, "52998224725", "529.982.247-25");
  const supplier = await getSupplier(db, member, supplierId);
  assert.equal(supplier.document, "**.***.***/0001-**");
  jsonLacks(supplier, "11222333000181");

  // Viewer não é afetado pela liberação do member.
  await rejects(getFinanceOverview(db, viewer, { now: T0 }),
    "financeiro_restrito");
  const viewerCustomer = await getCustomer(db, viewer, customerId);
  assert.equal(viewerCustomer.name, undefined);
  lacks(viewerCustomer, "contacts", "addresses",
    "totalPaid", "openBalance");
});
