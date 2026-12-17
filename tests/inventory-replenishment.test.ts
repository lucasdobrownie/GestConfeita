import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveCategory, saveIngredient, saveProduct, saveSupplier,
  saveSupplierItem,
} from "../lib/repositories";
import {
  getStockItemDetail, postStockOperation, updateStockPolicy,
} from "../lib/repositories/stock";
import {
  createInventoryCount, getInventoryCount, listInventoryCounts,
  postInventoryCount, transitionInventoryCount,
  updateInventoryCountLines,
} from "../lib/repositories/inventory";
import {
  createReplenishmentDrafts, getReplenishment,
} from "../lib/repositories/replenishment";
import {
  stockReport, stockReportCsvExport,
} from "../lib/repositories/stock-reports";
import { pricingReport } from "../lib/repositories/pricing";
import { publishRecipe, saveRecipe } from "../lib/repositories/recipes";
import {
  savePurchaseOrder, transitionPurchaseOrder,
} from "../lib/repositories/purchases";
import {
  replenishmentNeed, roundToPackage,
} from "../lib/domain/replenishment";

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
const key = () => `etapa3-${++keySeq}-${Date.now()}`;
const datePlus = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const sourceId = () =>
  `00000000-0000-4000-8000-${String(++keySeq).padStart(12, "0")}`;

async function stockItemIdOf(ingredientId: string): Promise<string> {
  const r = await db.adminQuery<{ id: string }>(
    `select id from public.stock_items
     where company_id=$1 and ingredient_id=$2`, [A, ingredientId]);
  return r.rows[0].id;
}
async function makeIngredient(name: string, extra: any = {}) {
  const ingredient = await saveIngredient(db, ownerCtx, {
    name, kind: "ingrediente", baseUnitCode: "g", isActive: true,
    ...extra,
  });
  return { ingredient, itemId: await stockItemIdOf(ingredient.id) };
}
async function entry(itemId: string, qty: number, unitCost: number,
                     extra: any = {}) {
  return postStockOperation(db, memberCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty, unitCode: "g", unitCost,
              ...extra }],
  });
}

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
});
after(async () => { await db.close(); });

test("domínio reposição: fórmula, mínimo, embalagem e compra mínima", () => {
  // alvo 1000 + previsto 500 − disponível 300 − já pedido 200 = 1000
  const need = replenishmentNeed({
    minQty: 400, targetQty: 1000, availableQty: 300,
    onOrderQty: 200, plannedConsumptionQty: 500,
  });
  assert.equal(need.neededQty.toString(), "1000");
  assert.equal(need.belowMinimum, true);
  assert.equal(need.include, true);
  // Sem alvo, alvo cai para o mínimo; abaixo do mínimo entra na lista.
  const belowOnly = replenishmentNeed({
    minQty: 500, targetQty: null, availableQty: 450,
    onOrderQty: 100, plannedConsumptionQty: 0,
  });
  assert.equal(belowOnly.neededQty.toString(), "0");
  assert.equal(belowOnly.include, true);
  const rounded = roundToPackage({
    neededPurchaseQty: "1.2", packageQty: 1, packagePrice: 30,
    minPurchaseQty: 3,
  });
  assert.equal(rounded.packages.toString(), "3");
  assert.equal(rounded.purchaseQty.toString(), "3");
  assert.equal(rounded.estimatedValue.toString(), "90");
  const forced = roundToPackage({
    neededPurchaseQty: 0, packageQty: 5, packagePrice: 50,
    forceAtLeastOne: true,
  });
  assert.equal(forced.packages.toString(), "1");
  assert.equal(forced.estimatedValue.toString(), "50");
});

test("inventário: divergência para mais e para menos posta um ajuste idempotente", async () => {
  const choc = await makeIngredient("Chocolate inventário");
  const farinha = await makeIngredient("Farinha inventário");
  await entry(choc.itemId, 1000, 0.02,
    { lotCode: "CH-1", expiresAt: datePlus(60) });
  await entry(farinha.itemId, 500, 0.01);

  const count = await createInventoryCount(db, memberCtx, {
    scopeKind: "itens",
    stockItemIds: [choc.itemId, farinha.itemId],
    blindCount: false, recountTolerancePct: 0,
  });
  assert.equal(count.status, "rascunho");
  assert.equal(count.lines.length, 2);
  const chocLine: any = count.lines.find(
    (l: any) => l.stockItemId === choc.itemId);
  assert.equal(chocLine.expectedQty, 1000);
  assert.equal(chocLine.lotCode, "CH-1");

  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "iniciar" });
  // Sem motivo de divergência, aprovação é recusada.
  await updateInventoryCountLines(db, memberCtx, count.id, {
    lines: count.lines.map((l: any) => ({
      lineId: l.id,
      countedQty: l.stockItemId === choc.itemId ? 900 : 550,
    })),
  });
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "enviar_revisao" });
  await assert.rejects(
    transitionInventoryCount(db, adminCtx, count.id,
      { action: "aprovar" }),
    (e: any) => e.code === "motivo_divergencia_obrigatorio");
  // Member não aprova nem posta (matriz §2.10).
  await assert.rejects(
    transitionInventoryCount(db, memberCtx, count.id,
      { action: "aprovar" }),
    (e: any) => e.code === "requer_administrador");
  await assert.rejects(
    postInventoryCount(db, memberCtx, count.id,
      { idempotencyKey: key() }),
    (e: any) => e.code === "requer_administrador");

  await updateInventoryCountLines(db, memberCtx, count.id, {
    lines: count.lines.map((l: any) => ({
      lineId: l.id,
      divergenceReason: l.stockItemId === choc.itemId
        ? "quebra na pesagem" : "saco a mais conferido",
    })),
  });
  const reviewed = await getInventoryCount(db, adminCtx, count.id);
  assert.equal(reviewed.summary.divergences, 2);
  // -100g×0,02 + 50g×0,01 = -1,50
  assert.equal(reviewed.summary.divergenceValue, -1.5);

  // Postar sem aprovação é recusado.
  await assert.rejects(
    postInventoryCount(db, adminCtx, count.id,
      { idempotencyKey: key() }),
    (e: any) => e.code === "aprovacao_necessaria");

  await transitionInventoryCount(db, adminCtx, count.id,
    { action: "aprovar" });
  const postKey = key();
  const posted = await postInventoryCount(db, adminCtx, count.id,
    { idempotencyKey: postKey });
  assert.equal(posted.status, "postada");
  assert.ok(posted.postedOperationId);
  assert.equal(posted.deduplicated, false);

  const chocDetail = await getStockItemDetail(db, ownerCtx, choc.itemId);
  assert.equal(chocDetail.item.qtyOnHand, 900);
  const farinhaDetail = await getStockItemDetail(
    db, ownerCtx, farinha.itemId);
  assert.equal(farinhaDetail.item.qtyOnHand, 550);

  // Retry devolve a sessão postada sem ajustar de novo.
  const retry = await postInventoryCount(db, adminCtx, count.id,
    { idempotencyKey: postKey });
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.postedOperationId, posted.postedOperationId);
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, choc.itemId))
      .item.qtyOnHand, 900);

  // Sessão postada é imutável, inclusive via SQL direto.
  await assert.rejects(
    updateInventoryCountLines(db, memberCtx, count.id, {
      lines: [{ lineId: chocLine.id, countedQty: 1 }],
    }),
    (e: any) => ["contagem_nao_aberta", "registro_imutavel"]
      .includes(e.code));
  await assert.rejects(db.queryAs(ownerA,
    `update public.inventory_counts set notes='x' where id=$1`,
    [count.id]), /registro_imutavel/);
  await assert.rejects(db.queryAs(ownerA,
    `update public.inventory_count_lines set counted_qty=1 where id=$1`,
    [chocLine.id]), /registro_imutavel/);
});

test("inventário: contagem cega oculta esperado de quem conta", async () => {
  const item = await makeIngredient("Açúcar cego");
  await entry(item.itemId, 800, 0.01);
  const count = await createInventoryCount(db, memberCtx, {
    scopeKind: "itens", stockItemIds: [item.itemId],
    blindCount: true, recountTolerancePct: 5,
  });
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "iniciar" });
  const memberView = await getInventoryCount(db, memberCtx, count.id);
  assert.equal(memberView.blindForViewer, true);
  assert.equal(memberView.lines[0].expectedQty, null);
  assert.equal(memberView.lines[0].divergenceQty, null);
  assert.equal(memberView.divergenceCount, null);
  const adminView = await getInventoryCount(db, adminCtx, count.id);
  assert.equal(adminView.blindForViewer, false);
  assert.equal(adminView.lines[0].expectedQty, 800);
  // Viewer lê, não conta.
  const viewerView = await getInventoryCount(db, viewerCtx, count.id);
  assert.equal(viewerView.lines.length, 1);
  await assert.rejects(
    updateInventoryCountLines(db, viewerCtx, count.id, {
      lines: [{ lineId: count.lines[0].id, countedQty: 800 }],
    }), (e: any) => e.code === "somente_leitura");
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "cancelar", reason: "contagem refeita depois" });
});

test("inventário: movimento durante a contagem devolve linha à revisão e bloqueia", async () => {
  const item = await makeIngredient("Leite movimento");
  await entry(item.itemId, 1000, 0.01,
    { lotCode: "LT-1", expiresAt: datePlus(30) });
  const count = await createInventoryCount(db, memberCtx, {
    scopeKind: "itens", stockItemIds: [item.itemId],
    blindCount: false, recountTolerancePct: 0,
  });
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "iniciar" });
  await updateInventoryCountLines(db, memberCtx, count.id, {
    lines: [{ lineId: count.lines[0].id, countedQty: 950,
              divergenceReason: "uso na produção" }],
  });
  // Movimento no mesmo lote durante a contagem.
  await postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: item.itemId, qty: 100, unitCode: "g",
              lotId: count.lines[0].lotId }],
  });
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "enviar_revisao" });
  await transitionInventoryCount(db, adminCtx, count.id,
    { action: "aprovar" });
  await assert.rejects(
    postInventoryCount(db, adminCtx, count.id,
      { idempotencyKey: key() }),
    (e: any) => e.code === "movimento_durante_contagem"
      && e.details.lineIds.includes(count.lines[0].id));
  const after = await getInventoryCount(db, adminCtx, count.id);
  assert.equal(after.status, "em_revisao");
  assert.equal(after.lines[0].needsReview, true);
  assert.equal(after.approvedBy, null);
  // Nada postou por cima: saldo é o do movimento (900), não o contado.
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, item.itemId))
      .item.qtyOnHand, 900);
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "cancelar", reason: "recontar do zero" });
});

test("inventário: escopo categoria e sem divergência posta sem operação", async () => {
  const category = await saveCategory(db, ownerCtx, {
    scope: "ingrediente", name: "Secos inventário", isActive: true,
  });
  const item = await makeIngredient("Aveia categoria",
    { categoryId: category.id });
  await entry(item.itemId, 300, 0.02);
  const count = await createInventoryCount(db, memberCtx, {
    scopeKind: "categoria", categoryId: category.id,
    blindCount: false, recountTolerancePct: 0,
  });
  assert.ok(count.lines.some((l: any) => l.stockItemId === item.itemId));
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "iniciar" });
  await updateInventoryCountLines(db, memberCtx, count.id, {
    lines: count.lines.map((l: any) => ({
      lineId: l.id, countedQty: l.expectedQty,
    })),
  });
  await transitionInventoryCount(db, memberCtx, count.id,
    { action: "enviar_revisao" });
  await transitionInventoryCount(db, adminCtx, count.id,
    { action: "aprovar" });
  const posted = await postInventoryCount(db, adminCtx, count.id,
    { idempotencyKey: key() });
  assert.equal(posted.status, "postada");
  assert.equal(posted.postedOperationId, null);
});

test("reposição: fórmula com já pedido, embalagem, agrupamento e rascunhos", async () => {
  const supplier = await saveSupplier(db, ownerCtx, {
    name: "Distribuidora Reposição", isActive: true,
  });
  const choc = await makeIngredient("Chocolate reposição");
  await updateStockPolicy(db, ownerCtx, choc.itemId, {
    minQty: 500, targetQty: 2000,
  });
  await saveSupplierItem(db, memberCtx, supplier.id, {
    stockItemId: choc.itemId, supplierSku: "CH-1KG",
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 30,
    minPurchaseQty: 2, isPreferred: true,
  });
  await entry(choc.itemId, 300, 0.03,
    { lotCode: "REP-1", expiresAt: datePlus(5) });
  // Já pedido e não recebido: 1 kg confirmado conta; rascunho não.
  const confirmed = await savePurchaseOrder(db, memberCtx, {
    supplierId: supplier.id,
    items: [{ stockItemId: choc.itemId, orderedQty: 1,
              purchaseUnitCode: "kg", unitPrice: 30 }],
  });
  await transitionPurchaseOrder(db, memberCtx, confirmed.id, "enviar");
  await transitionPurchaseOrder(db, memberCtx, confirmed.id, "confirmar");
  await savePurchaseOrder(db, memberCtx, {
    supplierId: supplier.id,
    items: [{ stockItemId: choc.itemId, orderedQty: 10,
              purchaseUnitCode: "kg", unitPrice: 30 }],
  });

  // alvo 2000 + previsto 0 − disponível 300 − já pedido 1000 = 700g
  // -> 0,7kg arredonda p/ mínimo de compra 2 embalagens de 1kg = R$60
  const replenishment = await getReplenishment(db, memberCtx, {});
  const suggestion = replenishment.suggestions.find(
    (s: any) => s.stockItemId === choc.itemId);
  assert.ok(suggestion);
  assert.equal(suggestion.neededQty, 700);
  assert.equal(suggestion.onOrderQty, 1000);
  assert.equal(suggestion.belowMinimum, true);
  assert.equal(suggestion.packages, 2);
  assert.equal(suggestion.purchaseQty, 2);
  assert.equal(suggestion.estimatedValue, 60);
  assert.equal(suggestion.supplierName, "Distribuidora Reposição");
  assert.ok(suggestion.expiryAlerts.length >= 1);
  const group = replenishment.groups.find(
    (g: any) => g.supplierId === supplier.id);
  assert.ok(group.items.some((i: any) => i.stockItemId === choc.itemId));

  const draftKey = key();
  const drafts = await createReplenishmentDrafts(db, memberCtx, {
    idempotencyKey: draftKey, supplierIds: [supplier.id],
  });
  assert.equal(drafts.drafts.length, 1);
  assert.equal(drafts.drafts[0].status, "rascunho");
  assert.equal(drafts.drafts[0].totalAmount, 60);
  // Retry com a mesma chave não duplica rascunho.
  const retry = await createReplenishmentDrafts(db, memberCtx, {
    idempotencyKey: draftKey, supplierIds: [supplier.id],
  });
  assert.equal(retry.drafts[0].deduplicated, true);
  assert.equal(retry.drafts[0].orderId, drafts.drafts[0].orderId);
});

test("reposição: consumo previsto por simulação de ficha explodida", async () => {
  const farinha = await makeIngredient("Farinha simulação", {
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 10,
  });
  await updateStockPolicy(db, ownerCtx, farinha.itemId, {
    minQty: 100, targetQty: 1000,
  });
  await entry(farinha.itemId, 1000, 0.01);
  const recipe = await saveRecipe(db, ownerCtx, {
    name: "Bolo simulação", purpose: "final", yieldQty: 10,
    yieldUnitCode: "un", prepMinutes: 0, ovenMinutes: 0,
    restMinutes: 0, packagingCost: 0, gasCost: 0, energyCost: 0,
    waterCost: 0, laborMinutes: 0, laborRate: 0, markupPct: 100,
    confirmPackagingDuplicate: false,
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: farinha.ingredient.id,
      qty: 400, unitCode: "g",
    }] }],
  });
  const published = await publishRecipe(db, ownerCtx, recipe.id);
  // 2 lotes × 400g = 800g previstos; 1000+800−1000−0 = 800g
  const replenishment = await getReplenishment(db, memberCtx, {
    simulation: [{
      recipeVersionId: published.publishedVersionId, qty: 2,
    }],
  });
  const suggestion = replenishment.suggestions.find(
    (s: any) => s.stockItemId === farinha.itemId);
  assert.ok(suggestion);
  assert.equal(suggestion.plannedConsumptionQty, 800);
  assert.equal(suggestion.neededQty, 800);
});

test("relatórios e CSV: posição, vencimento, movimentações, divergências, custo", async () => {
  const item = await makeIngredient("Cacau relatório", {
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 60,
  });
  await updateStockPolicy(db, ownerCtx, item.itemId, { minQty: 2000 });
  await entry(item.itemId, 1000, 0.03,
    { lotCode: "REL-1", expiresAt: datePlus(3) });
  await entry(item.itemId, 500, 0.03,
    { lotCode: "REL-VENCIDO", expiresAt: datePlus(-2) });

  const position = await stockReport(db, viewerCtx, { kind: "posicao" });
  const row: any = position.rows.find((r: any) => r.stockItemId === item.itemId);
  assert.equal(row.qtyOnHand, 1500);
  assert.equal(row.qtyAvailable, 1000); // vencido fora do disponível
  assert.equal(row.expiredQty, 500);
  // Matriz: viewer sem valor/custo; member liberado vê.
  assert.equal(row.totalValue, undefined);
  assert.equal(row.costDivergencePct, undefined);
  const memberPosition = await stockReport(db, memberCtx,
    { kind: "posicao" });
  const memberRow: any = memberPosition.rows.find(
    (r: any) => r.stockItemId === item.itemId);
  assert.equal(memberRow.totalValue, 45);
  // médio 0,03 × reposição 0,06 = -50%
  assert.equal(Math.round(memberRow.costDivergencePct), -50);

  const below = await stockReport(db, viewerCtx,
    { kind: "abaixo_minimo" });
  assert.ok(below.rows.some((r: any) => r.stockItemId === item.itemId));

  const expiry = await stockReport(db, viewerCtx,
    { kind: "vencimento" });
  assert.ok(expiry.rows.some(
    (r: any) => r.lotCode === "REL-VENCIDO"
      && r.expiryBucket === "vencido"));
  assert.ok(expiry.rows.some(
    (r: any) => r.lotCode === "REL-1" && r.daysToExpiry === 3));

  const movements = await stockReport(db, viewerCtx, {
    kind: "movimentacoes", stockItemId: item.itemId,
  });
  assert.equal(movements.rows.length, 2);
  const lotId = movements.rows[0].lotId;
  const trace = await stockReport(db, viewerCtx,
    { kind: "lote", lotId });
  assert.equal(trace.rows.length, 1);
  assert.equal(trace.rows[0].lotId, lotId);

  await assert.rejects(stockReport(db, viewerCtx,
    { kind: "divergencia_custo" }),
    (e: any) => e.code === "custos_restritos");
  const divergenceCost = await stockReport(db, memberCtx,
    { kind: "divergencia_custo" });
  assert.ok(divergenceCost.rows.some(
    (r: any) => r.stockItemId === item.itemId));

  const noMovement = await stockReport(db, viewerCtx,
    { kind: "sem_movimento", days: 3650 });
  assert.ok(!noMovement.rows.some(
    (r: any) => r.stockItemId === item.itemId));

  const inventoryDiv = await stockReport(db, viewerCtx,
    { kind: "divergencias_inventario" });
  assert.ok(inventoryDiv.rows.some(
    (r: any) => r.itemName === "Chocolate inventário"
      && r.divergenceQty === -100));

  const csv = await stockReportCsvExport(db, viewerCtx,
    { kind: "posicao" });
  assert.ok(csv.startsWith("\uFEFFItem;Tipo;"));
  assert.ok(csv.includes("Cacau relatório"));
  assert.ok(csv.includes("1.500,000000") || csv.includes("1500,000000"));
  const csvMovements = await stockReportCsvExport(db, viewerCtx,
    { kind: "movimentacoes", stockItemId: item.itemId });
  assert.ok(csvMovements.includes("REL-1"));
});

test("revenda com custo de compra precificável no relatório, sem quebrar ficha", async () => {
  const supplier = await saveSupplier(db, ownerCtx, {
    name: "Distribuidora Revenda", isActive: true,
  });
  const product = await saveProduct(db, ownerCtx, {
    name: "Refrigerante revenda", status: "ativo",
    productType: "revenda", flavors: [],
    variants: [{ name: "350 ml", sku: "REF-350", priceOverride: 8,
                 targetMarkupPct: 100, isActive: true }],
  });
  const variantId = product.variants[0].id;
  const itemRow = (await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and product_variant_id=$2`,
    [A, variantId])).rows[0] as any;
  await saveSupplierItem(db, memberCtx, supplier.id, {
    stockItemId: itemRow.id, purchaseQty: 12, purchaseUnitCode: "un",
    purchasePrice: 36, isPreferred: true,
  });
  await postStockOperation(db, memberCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemRow.id, qty: 24, unitCode: "un",
              unitCost: 2.5, lotCode: "REF-L1",
              expiresAt: datePlus(90) }],
  });

  const report = await pricingReport(db, ownerCtx, {
    q: "Refrigerante revenda", page: 1, pageSize: 20,
  } as any);
  const row = report.items.find((r: any) => r.variantId === variantId);
  assert.ok(row);
  assert.equal(row.productType, "revenda");
  assert.equal(row.costBasis, "revenda_compra");
  assert.equal(row.resaleUnitCost, 3); // 36 ÷ 12, reposição
  assert.equal(row.resaleAverageUnitCost, 2.5);
  assert.ok(!row.states.includes("sem_ficha"));
  assert.equal(row.productionCost, 3);
  // Preço de venda intacto: relatório nunca altera preço.
  assert.equal(row.currentPrice, 8);
});

test("RLS: empresa B não lê inventário de A; papéis no inventário", async () => {
  const list = await listInventoryCounts(db, ownerCtx,
    { page: 1, pageSize: 5 });
  assert.ok(list.items.length > 0);
  const countId = list.items[0].id;
  await assert.rejects(getInventoryCount(db, ctxB, countId),
    (e: any) => e.code === "nao_encontrado");
  const direct = await db.queryAs(ownerB,
    `select * from public.inventory_counts where id=$1`, [countId]);
  assert.equal(direct.rows.length, 0);
  const lines = await db.queryAs(ownerB,
    `select * from public.inventory_count_lines_operational
     where inventory_count_id=$1`, [countId]);
  assert.equal(lines.rows.length, 0);
  // Viewer não cria sessão.
  await assert.rejects(createInventoryCount(db, viewerCtx, {
    scopeKind: "local", blindCount: false, recountTolerancePct: 0,
    stockItemIds: [],
  }), (e: any) => e.code === "somente_leitura");
  assert.ok(sourceId());
});
