import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveIngredient, saveProduct, saveSupplier, saveSupplierItem,
} from "../lib/repositories";
import {
  getStockItemDetail, postStockOperation, updateStockPolicy,
  verifyStockBalances,
} from "../lib/repositories/stock";
import {
  deductRecipeLeaves, deductStock, expireStockReservations,
  getStockReservation, postFinishedGoodsEntry, releaseStockReservation,
  reserveStock, reverseStockContractOperation,
} from "../lib/repositories/stock-contract";
import { migrateStagingStock } from "../lib/migration/staging-stock";
import { publishRecipe, saveRecipe } from "../lib/repositories/recipes";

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
const key = () => `contrato-${++keySeq}-${Date.now()}`;
const datePlus = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const sourceId = () =>
  `11111111-2222-4333-8444-${String(++keySeq).padStart(12, "0")}`;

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
      ('${A}','Empresa A','empresa-a-contrato'),
      ('${B}','Empresa B','empresa-b-contrato');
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

test("contrato: reservar FEFO reduz disponível, liberar devolve, idempotente", async () => {
  const item = await makeIngredient("Chocolate reserva");
  await entry(item.itemId, 500, 0.02,
    { lotCode: "RES-A", expiresAt: datePlus(10) });
  await entry(item.itemId, 500, 0.03,
    { lotCode: "RES-B", expiresAt: datePlus(40) });
  const source = sourceId();
  const reserveKey = key();
  const reservation = await reserveStock(db, memberCtx, {
    sourceType: "encomenda_futura", sourceId: source,
    idempotencyKey: reserveKey,
    items: [{ stockItemId: item.itemId, qty: 600 }],
  });
  assert.equal(reservation.status, "ativa");
  // FEFO: 500 do lote que vence antes + 100 do seguinte.
  assert.equal(reservation.lines[0].lotCode, "RES-A");
  assert.equal(reservation.lines[0].qtyReserved, 500);
  assert.equal(reservation.lines[1].lotCode, "RES-B");
  assert.equal(reservation.lines[1].qtyReserved, 100);
  let detail = await getStockItemDetail(db, ownerCtx, item.itemId);
  assert.equal(detail.item.qtyOnHand, 1000);
  assert.equal(detail.item.qtyReserved, 600);
  assert.equal(detail.item.qtyAvailable, 400);

  // Retry mesma chave/conteúdo devolve a mesma reserva.
  const retry = await reserveStock(db, memberCtx, {
    sourceType: "encomenda_futura", sourceId: source,
    idempotencyKey: reserveKey,
    items: [{ stockItemId: item.itemId, qty: 600 }],
  });
  assert.equal(retry.id, reservation.id);
  assert.equal(retry.deduplicated, true);
  await assert.rejects(reserveStock(db, memberCtx, {
    sourceType: "encomenda_futura", sourceId: source,
    idempotencyKey: reserveKey,
    items: [{ stockItemId: item.itemId, qty: 601 }],
  }), (e: any) => e.code === "idempotencia_conflito");

  // Falta detalhada sem reserva parcial silenciosa.
  await assert.rejects(reserveStock(db, memberCtx, {
    sourceType: "encomenda_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    items: [{ stockItemId: item.itemId, qty: 401 }],
  }), (e: any) => e.code === "saldo_insuficiente"
    && e.details.shortages[0].available === "400"
    && e.details.shortages[0].shortage === "1");

  const released = await releaseStockReservation(
    db, memberCtx, reservation.id);
  assert.equal(released.status, "liberada");
  detail = await getStockItemDetail(db, ownerCtx, item.itemId);
  assert.equal(detail.item.qtyReserved, 0);
  assert.equal(detail.item.qtyAvailable, 1000);
  // Liberar de novo é idempotente no estado final.
  const releasedAgain = await releaseStockReservation(
    db, memberCtx, reservation.id);
  assert.equal(releasedAgain.deduplicated, true);
  const verify = await verifyStockBalances(db, ownerCtx);
  assert.equal(verify.ok, true);
});

test("contrato: expirar reserva vencida devolve disponível", async () => {
  const item = await makeIngredient("Farinha expiração");
  await entry(item.itemId, 300, 0.01);
  const reservation = await reserveStock(db, memberCtx, {
    sourceType: "encomenda_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    items: [{ stockItemId: item.itemId, qty: 200 }],
  });
  const expired = await expireStockReservations(db, memberCtx);
  assert.ok(expired.expired >= 1);
  const after = await getStockReservation(db, ownerCtx, reservation.id);
  assert.equal(after.status, "expirada");
  const detail = await getStockItemDetail(db, ownerCtx, item.itemId);
  assert.equal(detail.item.qtyAvailable, 300);
  assert.equal(detail.item.qtyReserved, 0);
});

test("contrato: consumir reserva baixa nos lotes reservados pelo custo médio", async () => {
  const item = await makeIngredient("Leite consumo");
  await entry(item.itemId, 1000, 0.02,
    { lotCode: "CON-A", expiresAt: datePlus(5) });
  await entry(item.itemId, 1000, 0.04,
    { lotCode: "CON-B", expiresAt: datePlus(50) });
  // Médio = 0,03. Reserva 1200 (1000 A + 200 B), consome: sai 36,00.
  const source = sourceId();
  const reservation = await reserveStock(db, memberCtx, {
    sourceType: "producao_futura", sourceId: source,
    idempotencyKey: key(),
    items: [{ stockItemId: item.itemId, qty: 1200 }],
  });
  const deductKey = key();
  const result = await deductStock(db, memberCtx, {
    operationKind: "consumo_producao",
    sourceType: "producao_futura", sourceId: source,
    idempotencyKey: deductKey, reservationId: reservation.id,
  });
  assert.equal(result.operation.operationKind, "consumo_producao");
  assert.equal(result.reservation?.status, "consumida");
  const total = result.operation.lines.reduce(
    (s: number, l: any) => s + l.totalCost, 0);
  assert.equal(total, -36);
  let detail = await getStockItemDetail(db, ownerCtx, item.itemId);
  assert.equal(detail.item.qtyOnHand, 800);
  assert.equal(detail.item.qtyReserved, 0);
  assert.equal(detail.item.averageUnitCost, 0.03);

  // Retry do consumo devolve a operação original sem baixar de novo.
  const retry = await deductStock(db, memberCtx, {
    operationKind: "consumo_producao",
    sourceType: "producao_futura", sourceId: source,
    idempotencyKey: deductKey, reservationId: reservation.id,
  });
  assert.equal(retry.operation.id, result.operation.id);
  assert.equal(retry.operation.deduplicated, true);
  detail = await getStockItemDetail(db, ownerCtx, item.itemId);
  assert.equal(detail.item.qtyOnHand, 800);

  // Estorno devolve os mesmos lotes/custo; segundo estorno recusa.
  const reversed = await reverseStockContractOperation(
    db, adminCtx, result.operation.id, {
      idempotencyKey: key(), reasonCode: "cancelamento_producao",
    });
  assert.equal(reversed.operationKind, "estorno");
  detail = await getStockItemDetail(db, ownerCtx, item.itemId);
  assert.equal(detail.item.qtyOnHand, 2000);
  const lotA: any = detail.lots.find((l: any) => l.lotCode === "CON-A");
  const lotB: any = detail.lots.find((l: any) => l.lotCode === "CON-B");
  assert.equal(lotA.qtyOnHand, 1000);
  assert.equal(lotB.qtyOnHand, 1000);
  await assert.rejects(reverseStockContractOperation(
    db, adminCtx, result.operation.id, {
      idempotencyKey: key(), reasonCode: "de_novo",
    }), (e: any) => e.code === "estorno_invalido");
  // Member não estorna.
  await assert.rejects(reverseStockContractOperation(
    db, memberCtx, reversed.id, {
      idempotencyKey: key(), reasonCode: "tentativa",
    }), (e: any) => e.code === "requer_administrador");
});

test("contrato: baixar itens com falta detalhada, parcial explícito e venda_revenda", async () => {
  const a = await makeIngredient("Item falta A");
  const b = await makeIngredient("Item falta B");
  await entry(a.itemId, 100, 0.01);
  await entry(b.itemId, 50, 0.01);
  // Falta nos dois: erro detalhado, nada baixa.
  await assert.rejects(deductStock(db, memberCtx, {
    operationKind: "consumo_producao",
    sourceType: "producao_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    items: [{ stockItemId: a.itemId, qty: 150 },
            { stockItemId: b.itemId, qty: 80 }],
  }), (e: any) => e.code === "saldo_insuficiente"
    && e.details.shortages.length === 2);
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, a.itemId)).item.qtyOnHand,
    100);

  // Parcial explícito baixa o disponível e devolve a pendência.
  const partial = await deductStock(db, memberCtx, {
    operationKind: "consumo_producao",
    sourceType: "producao_futura", sourceId: sourceId(),
    idempotencyKey: key(), allowPartial: true,
    items: [{ stockItemId: a.itemId, qty: 150 }],
  });
  assert.equal(partial.partial, true);
  assert.equal(partial.shortages[0].shortage, "50");
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, a.itemId)).item.qtyOnHand, 0);

  // Revenda sai por venda_revenda; produto acabado entra por
  // saida_producao com custo informado (contrato, sem tela).
  const product = await saveProduct(db, ownerCtx, {
    name: "Suco revenda contrato", status: "ativo",
    productType: "revenda", flavors: [],
    variants: [{ name: "500 ml", sku: "SUCO-500", isActive: true }],
  });
  const revendaItem = (await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and product_variant_id=$2`,
    [A, product.variants[0].id])).rows[0] as any;
  await postStockOperation(db, memberCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: revendaItem.id, qty: 20, unitCode: "un",
              unitCost: 4, lotCode: "SUCO-L1",
              expiresAt: datePlus(20) }],
  });
  const sale = await deductStock(db, memberCtx, {
    operationKind: "venda_revenda",
    sourceType: "venda_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    items: [{ stockItemId: revendaItem.id, qty: 3, unitCode: "un" }],
  });
  assert.equal(sale.operation.operationKind, "venda_revenda");
  assert.equal(sale.operation.lines[0].totalCost, -12);

  const finished = await saveProduct(db, ownerCtx, {
    name: "Bolo acabado contrato", status: "ativo",
    productType: "produzido", flavors: [],
    variants: [{ name: "Padrão", isActive: true }],
  });
  const finishedItem = (await db.adminQuery(
    `select id from public.stock_items
     where company_id=$1 and product_variant_id=$2`,
    [A, finished.variants[0].id])).rows[0] as any;
  await updateStockPolicy(db, ownerCtx, finishedItem.id,
    { trackStock: true });
  const entryResult = await postFinishedGoodsEntry(db, memberCtx, {
    sourceType: "producao_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    items: [{ stockItemId: finishedItem.id, qty: 15, unitCode: "un",
              unitCost: 2.78 }],
  });
  assert.equal(entryResult.operation.operationKind, "saida_producao");
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, finishedItem.id))
      .item.qtyOnHand, 15);
});

test("contrato: baixar por explosão de ficha composta agrega folhas", async () => {
  const chocolate = await makeIngredient("Chocolate explosão", {
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 45,
  });
  const leite = await makeIngredient("Leite explosão", {
    purchaseQty: 395, purchaseUnitCode: "g", purchasePrice: 7.9,
  });
  await entry(chocolate.itemId, 1000, 0.045);
  await entry(leite.itemId, 1000, 0.02);
  const base: any = {
    purpose: "final", prepMinutes: 0, ovenMinutes: 0, restMinutes: 0,
    packagingCost: 0, gasCost: 0, energyCost: 0, waterCost: 0,
    laborMinutes: 0, laborRate: 0, markupPct: 99,
    confirmPackagingDuplicate: false,
  };
  const component = await saveRecipe(db, ownerCtx, {
    ...base, name: "Brigadeiro explosão", purpose: "componente",
    yieldQty: 400, yieldUnitCode: "g",
    sections: [{ kind: "massa", items: [{
      type: "ingrediente", ingredientId: leite.ingredient.id,
      qty: 395, unitCode: "g",
    }] }],
  });
  const publishedComponent = await publishRecipe(db, ownerCtx, component.id);
  const main = await saveRecipe(db, ownerCtx, {
    ...base, name: "Brownie explosão", yieldQty: 15,
    yieldUnitCode: "un",
    sections: [
      { kind: "massa", items: [{
        type: "ingrediente", ingredientId: chocolate.ingredient.id,
        qty: 350, unitCode: "g",
      }] },
      { kind: "recheio", items: [{
        type: "receita", componentRecipeId: component.id,
        componentVersionId: publishedComponent.publishedVersionId,
        qty: 200, unitCode: "g",
      }] },
    ],
  });
  const publishedMain = await publishRecipe(db, ownerCtx, main.id);
  // 2 lotes: chocolate 700g; leite 2×(200/400×395)=395g.
  const deductKey = key();
  const source = sourceId();
  const result = await deductRecipeLeaves(db, memberCtx, {
    sourceType: "producao_futura", sourceId: source,
    idempotencyKey: deductKey,
    recipeVersionId: publishedMain.publishedVersionId, batches: 2,
  });
  assert.equal(result.operation.operationKind, "consumo_producao");
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, chocolate.itemId))
      .item.qtyOnHand, 300);
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, leite.itemId))
      .item.qtyOnHand, 605);
  // Retry idempotente não baixa de novo.
  const retry = await deductRecipeLeaves(db, memberCtx, {
    sourceType: "producao_futura", sourceId: source,
    idempotencyKey: deductKey,
    recipeVersionId: publishedMain.publishedVersionId, batches: 2,
  });
  assert.equal(retry.operation.id, result.operation.id);
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, chocolate.itemId))
      .item.qtyOnHand, 300);
});

test("migração de abertura: conferida, idempotente, pendências e exemplo fora", async () => {
  const choc = await makeIngredient("Chocolate migração", {
    purchaseQty: 1, purchaseUnitCode: "kg", purchasePrice: 40,
  });
  const farinha = await makeIngredient("Farinha migração");
  const invalido = await makeIngredient("Item inválido migração");
  const exemplo = await makeIngredient("Exemplo migração");
  const semSaldo = await makeIngredient("Sem saldo migração");
  const insertStaging = async (
    legacyId: string, ingredientId: string | null,
    stockQty: number | null, minQty: number | null,
    expiresAt: string | null, payload: any,
  ) => {
    await db.adminQuery(
      `insert into public.legacy_staging_ingredients(
         company_id, legacy_id, ingredient_id, stock_qty, min_qty,
         expires_at, payload)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [A, legacyId, ingredientId, stockQty, minQty, expiresAt,
       JSON.stringify(payload)]);
  };
  await insertStaging("leg-1", choc.ingredient.id, 2, 0.5,
    datePlus(45), { name: "Chocolate migração", unit: "kg",
                    purchaseQty: 1, purchasePrice: 40 });
  await insertStaging("leg-2", farinha.ingredient.id, 3000, 1000,
    null, { name: "Farinha migração", unit: "g",
            purchaseQty: 1000, purchasePrice: 10 });
  await insertStaging("leg-3", invalido.ingredient.id, -5, null,
    null, { name: "Item inválido migração", unit: "g" });
  await insertStaging("leg-4", exemplo.ingredient.id, 999, null,
    null, { name: "Chocolate (exemplo)", unit: "g" });
  await insertStaging("leg-5", semSaldo.ingredient.id, 0, 250,
    null, { name: "Sem saldo migração", unit: "g" });
  await insertStaging("leg-6", null, 100, null, null,
    { name: "Órfão migração", unit: "g" });

  const report = await migrateStagingStock(db, ownerCtx);
  assert.equal(report.migrated, 3); // choc, farinha, sem saldo
  assert.equal(report.skippedExamples, 1);
  assert.ok(report.pending.some((p) => p.legacyId === "leg-3"));
  assert.ok(report.pending.some((p) => p.legacyId === "leg-4"));
  assert.ok(report.pending.some((p) => p.legacyId === "leg-6"));

  // Chocolate: 2kg -> 2000g, custo do histórico 0,04/g, mínimo 500g,
  // lote de migração com validade.
  const chocDetail = await getStockItemDetail(db, ownerCtx, choc.itemId);
  assert.equal(chocDetail.item.qtyOnHand, 2000);
  assert.equal(chocDetail.item.minQty, 500);
  assert.equal(chocDetail.item.totalValue, 80);
  assert.ok(chocDetail.lots.some(
    (l: any) => l.lotCode === "MIGRACAO-leg-1"
      && l.expiresAt === datePlus(45)));
  // Farinha: custo do payload 10/1000=0,01 -> valor 30.
  const farinhaDetail = await getStockItemDetail(
    db, ownerCtx, farinha.itemId);
  assert.equal(farinhaDetail.item.qtyOnHand, 3000);
  assert.equal(farinhaDetail.item.totalValue, 30);
  assert.equal(farinhaDetail.item.minQty, 1000);
  // Exemplo nunca vira saldo real.
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, exemplo.itemId))
      .item.qtyOnHand, 0);
  // Sem saldo: só política.
  const semSaldoDetail = await getStockItemDetail(
    db, ownerCtx, semSaldo.itemId);
  assert.equal(semSaldoDetail.item.qtyOnHand, 0);
  assert.equal(semSaldoDetail.item.minQty, 250);

  const staging = (await db.adminQuery(
    `select legacy_id, migration_status, migrated_operation_id
     from public.legacy_staging_ingredients
     where company_id=$1 order by legacy_id`, [A])).rows as any[];
  assert.equal(staging.find((s) => s.legacy_id === "leg-1")
    .migration_status, "migrado");
  assert.ok(staging.find((s) => s.legacy_id === "leg-1")
    .migrated_operation_id);
  assert.equal(staging.find((s) => s.legacy_id === "leg-4")
    .migration_status, "pendencia");

  // Reexecutar não duplica abertura.
  const again = await migrateStagingStock(db, ownerCtx);
  assert.equal(again.migrated, 0);
  assert.equal(again.alreadyMigrated, 3);
  assert.equal(
    (await getStockItemDetail(db, ownerCtx, choc.itemId))
      .item.qtyOnHand, 2000);
  const verify = await verifyStockBalances(db, ownerCtx);
  assert.equal(verify.ok, true);
  // Member não migra abertura (owner/admin).
  await assert.rejects(migrateStagingStock(db, memberCtx),
    (e: any) => e.code === "requer_administrador");
});

test("RLS contrato/migração: B não reserva nem lê staging de A; viewer não baixa", async () => {
  const item = await makeIngredient("Item RLS contrato");
  await entry(item.itemId, 100, 0.01);
  await assert.rejects(reserveStock(db, ctxB, {
    sourceType: "encomenda_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    items: [{ stockItemId: item.itemId, qty: 10 }],
  }), (e: any) => e.code === "item_nao_encontrado");
  await assert.rejects(deductStock(db, viewerCtx, {
    operationKind: "consumo_producao",
    sourceType: "producao_futura", sourceId: sourceId(),
    idempotencyKey: key(),
    items: [{ stockItemId: item.itemId, qty: 10 }],
  }), (e: any) => e.code === "somente_leitura");
  const stagingB = await db.queryAs(ownerB,
    `select * from public.legacy_staging_ingredients
     where company_id=$1`, [A]);
  assert.equal(stagingB.rows.length, 0);
  const reservationsB = await db.queryAs(ownerB,
    `select * from public.stock_reservations where company_id=$1`, [A]);
  assert.equal(reservationsB.rows.length, 0);
  // FK cruzada: linha de reserva de B apontando item de A falha.
  const supplierB = await saveSupplier(db, ctxB, {
    name: "Fornecedor B contrato", isActive: true,
  });
  assert.ok(supplierB.id);
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.supplier_items(
       company_id, supplier_id, stock_item_id, purchase_qty,
       purchase_unit_code, purchase_price)
     values ($1,$2,$3,1,'un',10)`,
    [B, supplierB.id, item.itemId]));
  assert.ok(saveSupplierItem);
});
