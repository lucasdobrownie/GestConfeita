import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  deleteIngredient, deleteSupplier, getSupplier, listSuppliers,
  saveIngredient, saveProduct, saveSupplier, saveSupplierItem,
} from "../lib/repositories";
import {
  getStockItemDetail, listStockAlerts, listStockItems,
  postStockOperation, rebuildStockBalances, reverseStockOperation,
  setStockLotStatus, updateStockPolicy, verifyStockBalances,
} from "../lib/repositories/stock";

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
const key = () => `teste-${++keySeq}-${Date.now()}`;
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
async function itemView(itemId: string) {
  const detail = await getStockItemDetail(db, ownerCtx, itemId);
  return detail;
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a'),('${B}','Empresa B','empresa-b');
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

test("base: local padrão, item por ingrediente/variação e política inicial", async () => {
  const locations = await db.adminQuery(
    `select name, is_default from public.stock_locations
     where company_id=$1`, [A]);
  assert.deepEqual(locations.rows, [{ name: "Principal", is_default: true }]);

  const { itemId } = await makeIngredient("Base Chocolate");
  const revenda = await saveProduct(db, ownerCtx, {
    name: "Refrigerante lata", status: "ativo", productType: "revenda",
    flavors: [], variants: [{ name: "350 ml", sku: "REFRI-350", isActive: true }],
  });
  const produzido = await saveProduct(db, ownerCtx, {
    name: "Bolo de cenoura", status: "ativo", productType: "produzido",
    flavors: [], variants: [{ name: "Padrão", isActive: true }],
  });
  const list = await listStockItems(db, ownerCtx,
    { q: "", page: 1, pageSize: 100 });
  const byName = new Map(list.items.map((i) => [i.name, i]));
  assert.equal(byName.get("Base Chocolate")?.itemKind, "ingrediente");
  assert.equal(byName.get("Base Chocolate")?.trackStock, true);
  assert.equal(byName.get("Refrigerante lata — 350 ml")?.itemKind, "revenda");
  assert.equal(byName.get("Refrigerante lata — 350 ml")?.trackStock, true);
  assert.equal(byName.get("Bolo de cenoura")?.itemKind, "produto_acabado");
  // Produto acabado nasce sem controle até a empresa ativar (§2.1).
  assert.equal(byName.get("Bolo de cenoura")?.trackStock, false);
  assert.ok(itemId && revenda.id && produzido.id);
  // Postar em item sem controle é recusado com explicação.
  const boloItem = byName.get("Bolo de cenoura") as any;
  await assert.rejects(postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "producao_interna",
    lines: [{ stockItemId: boloItem.id, qty: 10, unitCode: "un", unitCost: 5 }],
  }), (e: any) => e.code === "item_sem_controle_estoque");
});

test("entrada/saída com custo médio do exemplo do plano (§3.3)", async () => {
  const { itemId } = await makeIngredient("Chocolate médio");
  await postStockOperation(db, memberCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 1000, unitCode: "g", unitCost: 0.02 }],
  });
  await postStockOperation(db, memberCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 2, unitCode: "kg", unitCost: 30 }],
  });
  let detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 3000);
  assert.match(detail.item.averageUnitCostFormatted, /0,026667$/);
  assert.equal(detail.item.totalValue, 80);

  const exit = await postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 350, unitCode: "g" }],
  });
  assert.match(exit.lines[0].totalCostFormatted, /9,33$/);
  detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 2650);
  assert.equal(detail.item.qtyAvailable, 2650);
  assert.match(detail.item.totalValueFormatted, /70,67$/);
  assert.match(detail.item.averageUnitCostFormatted, /0,026667$/);
});

test("FEFO, validade e quarentena limitam o disponível", async () => {
  const { itemId } = await makeIngredient("Leite FEFO", {
    baseUnitCode: "ml",
  });
  await updateStockPolicy(db, ownerCtx, itemId,
    { lotTracking: "obrigatorio", minQty: 100 });
  // Lote que vence antes entra depois: FEFO manda, não a ordem de entrada.
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 500, unitCode: "ml",
              unitCost: 0.01, lotCode: "LONGE", expiresAt: datePlus(60) }],
  });
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 300, unitCode: "ml",
              unitCost: 0.01, lotCode: "PERTO", expiresAt: datePlus(5) }],
  });
  const exit = await postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 400, unitCode: "ml" }],
  });
  assert.deepEqual(
    exit.lines.map((l: any) => [l.lotCode, l.qtyDelta]),
    [["PERTO", -300], ["LONGE", -100]]);

  // Lote vencido: entra no físico, sai do disponível, nunca é alocado.
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    reasonNotes: "Saldo antigo conferido na abertura.",
    lines: [{ stockItemId: itemId, qty: 200, unitCode: "ml",
              unitCost: 0.01, lotCode: "VENCIDO", expiresAt: datePlus(-2) }],
  });
  let detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 600);
  assert.equal(detail.item.qtyAvailable, 400);
  assert.equal(detail.item.expiredQty, 200);
  assert.ok(detail.item.alertKinds.includes("vencido"));

  // Baixa por vencimento: member não pode, admin pode, só do lote vencido.
  await assert.rejects(postStockOperation(db, memberCtx, {
    operationKind: "vencimento", idempotencyKey: key(),
    reasonCode: "validade_vencida",
    lines: [{ stockItemId: itemId, qty: 200, unitCode: "ml" }],
  }), (e: any) => e.code === "requer_administrador");
  const writeOff = await postStockOperation(db, adminCtx, {
    operationKind: "vencimento", idempotencyKey: key(),
    reasonCode: "validade_vencida",
    lines: [{ stockItemId: itemId, qty: 200, unitCode: "ml" }],
  });
  assert.deepEqual(writeOff.lines.map((l: any) => l.lotCode), ["VENCIDO"]);

  // Quarentena tira do disponível sem baixar o físico; desbloquear volta.
  detail = await itemView(itemId);
  const longe = detail.lots.find((l: any) => l.lotCode === "LONGE");
  await setStockLotStatus(db, memberCtx, longe!.id,
    { status: "quarentena", reason: "Suspeita de contaminação" });
  detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 400);
  assert.equal(detail.item.qtyAvailable, 0);
  await assert.rejects(postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 10, unitCode: "ml" }],
  }), (e: any) => e.code === "saldo_insuficiente"
    && e.details.available === "0");
  await setStockLotStatus(db, memberCtx, longe!.id,
    { status: "ativo", reason: "Liberado após inspeção" });
  detail = await itemView(itemId);
  assert.equal(detail.item.qtyAvailable, 400);
});

test("reserva reduz o disponível sem baixar o físico", async () => {
  const { itemId } = await makeIngredient("Farinha reserva");
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 1000, unitCode: "g", unitCost: 0.004 }],
  });
  const detail = await itemView(itemId);
  const lotId = detail.lots[0].id;
  const locationId = detail.lots[0].locationId;
  // Estrutura de reserva da etapa 1 (contrato de uso é a etapa 3).
  await db.adminExec(`
    insert into public.stock_reservations(
      id, company_id, status, source_type, source_id, source_kind,
      idempotency_key, created_by)
    values ('c1111111-1111-4111-8111-111111111111','${A}','ativa',
            'teste', 'c2222222-2222-4222-8222-222222222222', 'reserva',
            'reserva-teste-1', '${ownerA}');
    insert into public.stock_reservation_lines(
      company_id, reservation_id, stock_item_id, lot_id, location_id,
      qty_reserved)
    values ('${A}','c1111111-1111-4111-8111-111111111111',
            '${itemId}','${lotId}','${locationId}', 700);
  `);
  const after = await itemView(itemId);
  assert.equal(after.item.qtyOnHand, 1000);
  assert.equal(after.item.qtyReserved, 700);
  assert.equal(after.item.qtyAvailable, 300);
  await assert.rejects(postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 400, unitCode: "g" }],
  }), (e: any) => e.code === "saldo_insuficiente"
    && e.details.available === "300");
  await db.adminExec(
    `update public.stock_reservations set status='liberada'
     where id='c1111111-1111-4111-8111-111111111111'`);
  const released = await itemView(itemId);
  assert.equal(released.item.qtyAvailable, 1000);
});

test("ajuste e perda postam com motivo e papel certos", async () => {
  const { itemId } = await makeIngredient("Açúcar ajuste");
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 1000, unitCode: "g", unitCost: 0.005 }],
  });
  await assert.rejects(postStockOperation(db, memberCtx, {
    operationKind: "ajuste_inventario", idempotencyKey: key(),
    reasonCode: "contagem",
    lines: [{ stockItemId: itemId, qtyDelta: -100, unitCode: "g" }],
  }), (e: any) => e.code === "requer_administrador");
  await postStockOperation(db, adminCtx, {
    operationKind: "ajuste_inventario", idempotencyKey: key(),
    reasonCode: "contagem", reasonNotes: "Contagem da prateleira.",
    lines: [{ stockItemId: itemId, qtyDelta: -100, unitCode: "g" }],
  });
  await postStockOperation(db, adminCtx, {
    operationKind: "perda", idempotencyKey: key(),
    reasonCode: "quebra", reasonNotes: "Saco rasgou.",
    lines: [{ stockItemId: itemId, qty: 50, unitCode: "g" }],
  });
  await postStockOperation(db, adminCtx, {
    operationKind: "ajuste_inventario", idempotencyKey: key(),
    reasonCode: "contagem",
    lines: [{ stockItemId: itemId, qtyDelta: 30, unitCode: "g" }],
  });
  const detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 880);
  assert.match(detail.item.averageUnitCostFormatted, /0,005$/);
});

test("negativo bloqueado; exceção exige política + admin + motivo + alerta", async () => {
  const { itemId } = await makeIngredient("Manteiga negativo");
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 100, unitCode: "g", unitCost: 0.05 }],
  });
  // Sem autorização: bloqueado com detalhe necessário × disponível.
  await assert.rejects(postStockOperation(db, ownerCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 150, unitCode: "g" }],
  }), (e: any) => e.code === "saldo_insuficiente"
    && e.details.needed === "150" && e.details.available === "100");
  // Autorizando sem política do item: bloqueado.
  await assert.rejects(postStockOperation(db, ownerCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno", reasonNotes: "Produção urgente.",
    authorizeNegative: true,
    lines: [{ stockItemId: itemId, qty: 150, unitCode: "g" }],
  }), (e: any) => e.code === "negativo_nao_permitido_politica");
  await updateStockPolicy(db, ownerCtx, itemId, { allowNegative: true });
  // Member não autoriza negativo mesmo com política.
  await assert.rejects(postStockOperation(db, memberCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno", reasonNotes: "Produção urgente.",
    authorizeNegative: true,
    lines: [{ stockItemId: itemId, qty: 150, unitCode: "g" }],
  }), (e: any) => e.code === "requer_administrador");
  // Admin + política + motivo: posta, fica visível e alertado.
  const op = await postStockOperation(db, adminCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    reasonNotes: "Produção urgente, compra chega amanhã.",
    authorizeNegative: true,
    lines: [{ stockItemId: itemId, qty: 150, unitCode: "g" }],
  });
  assert.equal(op.negativeAuthorized, true);
  const detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, -50);
  assert.ok(detail.item.alertKinds.includes("negativo"));
  const alerts = await listStockAlerts(db, ownerCtx);
  assert.ok(alerts.items.some(
    (a) => a.kind === "negativo" && a.itemName === "Manteiga negativo"));
  // Estorno devolve o saldo ao positivo.
  await reverseStockOperation(db, adminCtx, op.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
    reasonNotes: "Produção cancelada.",
  });
  const after = await itemView(itemId);
  assert.equal(after.item.qtyOnHand, 100);
});

test("idempotência: mesma chave/conteúdo devolve a original; divergente é 409", async () => {
  const { itemId } = await makeIngredient("Cacau idempotente");
  const payload = {
    operationKind: "entrada_manual" as const,
    idempotencyKey: "chave-fixa-teste-1",
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 500, unitCode: "g" as const,
              unitCost: 0.05 }],
  };
  const first = await postStockOperation(db, ownerCtx, payload);
  const retry = await postStockOperation(db, ownerCtx, payload);
  assert.equal(retry.id, first.id);
  assert.equal(retry.deduplicated, true);
  let detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 500);
  await assert.rejects(postStockOperation(db, ownerCtx, {
    ...payload,
    lines: [{ stockItemId: itemId, qty: 600, unitCode: "g", unitCost: 0.05 }],
  }), (e: any) => e.status === 409 && e.code === "idempotencia_conflito");
  detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 500);

  // Origem externa única: repetir a origem não baixa duas vezes.
  const sourceId = "d1111111-1111-4111-8111-111111111111";
  const bySource = {
    operationKind: "saida_manual" as const,
    reasonCode: "uso_interno",
    sourceType: "producao", sourceId, sourceKind: "consumo",
    lines: [{ stockItemId: itemId, qty: 100, unitCode: "g" as const }],
  };
  const s1 = await postStockOperation(db, ownerCtx,
    { ...bySource, idempotencyKey: key() });
  const s2 = await postStockOperation(db, ownerCtx,
    { ...bySource, idempotencyKey: key() });
  assert.equal(s2.id, s1.id);
  assert.equal(s2.deduplicated, true);
  detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 400);
});

test("estorno devolve lote/custo, é único e bloqueia entrada consumida", async () => {
  const { itemId } = await makeIngredient("Creme estorno");
  const entry = await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 1000, unitCode: "g",
              unitCost: 0.01, lotCode: "CE-1", expiresAt: datePlus(20) }],
  });
  const exit = await postStockOperation(db, ownerCtx, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 400, unitCode: "g" }],
  });
  // Entrada já consumida em parte: estorno bloqueado com explicação.
  await assert.rejects(reverseStockOperation(db, adminCtx, entry.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
  }), (e: any) => e.code === "estorno_sem_saldo");
  // Member não estorna.
  await assert.rejects(reverseStockOperation(db, memberCtx, exit.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
  }), (e: any) => e.code === "requer_administrador");
  const reversal = await reverseStockOperation(db, adminCtx, exit.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
    reasonNotes: "Baixa lançada no item errado.",
  });
  assert.equal(reversal.operationKind, "estorno");
  assert.equal(reversal.reversalOfId, exit.id);
  let detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 1000);
  assert.equal(detail.lots[0].qtyOnHand, 1000);
  // Segunda tentativa e estorno de estorno são recusados.
  await assert.rejects(reverseStockOperation(db, adminCtx, exit.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
  }), (e: any) => e.code === "estorno_invalido");
  await assert.rejects(reverseStockOperation(db, adminCtx, reversal.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
  }), (e: any) => e.code === "estorno_invalido");
  // Agora a entrada inteira pode ser estornada.
  await reverseStockOperation(db, adminCtx, entry.id, {
    idempotencyKey: key(), reasonCode: "correcao_erro",
  });
  detail = await itemView(itemId);
  assert.equal(detail.item.qtyOnHand, 0);
});

test("imutabilidade inclusive via SQL e insert direto revogado", async () => {
  const { itemId } = await makeIngredient("Ovos imutável", {
    baseUnitCode: "un",
  });
  const op = await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 60, unitCode: "un", unitCost: 0.25 }],
  });
  const lineId = op.lines![0].id;
  // Nem SQL direto (admin do banco) edita/apaga linha ou operação.
  await assert.rejects(db.adminQuery(
    `update public.stock_movement_lines set qty_delta=999 where id=$1`,
    [lineId]), /registro_imutavel/);
  await assert.rejects(db.adminQuery(
    `delete from public.stock_movement_lines where id=$1`, [lineId]),
    /registro_imutavel/);
  await assert.rejects(db.adminQuery(
    `update public.stock_operations set reason_code='x' where id=$1`,
    [op.id]), /registro_imutavel/);
  await assert.rejects(db.adminQuery(
    `delete from public.stock_operations where id=$1`, [op.id]),
    /registro_imutavel/);
  // Insert direto como authenticated é revogado (só a função de postagem).
  await assert.rejects(db.queryAs(ownerA,
    `insert into public.stock_operations(
       company_id, operation_kind, idempotency_key, payload_hash)
     values ($1,'entrada_manual','chave-direta-1','x')`, [A]),
    /permission denied/i);
  await assert.rejects(db.queryAs(ownerA,
    `insert into public.stock_movement_lines(
       company_id, operation_id, stock_item_id, lot_id, location_id,
       qty_delta, unit_cost, total_cost, balance_qty_after,
       lot_balance_qty_after, average_cost_before, average_cost_after)
     select $1, id, $2, lot_id, location_id, 1, 1, 1, 1, 1, 1, 1
     from public.stock_movement_lines where id=$3`,
    [A, itemId, lineId]), /permission denied/i);
  await assert.rejects(db.queryAs(ownerA,
    `update public.stock_item_balances set qty_on_hand=999
     where company_id=$1 and stock_item_id=$2`, [A, itemId]),
    /permission denied/i);
});

test("saldos materializados reconstruíveis do livro-razão", async () => {
  const verify = await verifyStockBalances(db, ownerCtx);
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.ok(verify.itemsChecked > 0 && verify.lotsChecked > 0);
  // Corrompe um saldo por SQL direto e reconstrói.
  await db.adminExec(
    `update public.stock_item_balances
     set qty_on_hand = qty_on_hand + 777, total_value = 999
     where company_id='${A}'`);
  const broken = await verifyStockBalances(db, ownerCtx);
  assert.equal(broken.ok, false);
  await assert.rejects(rebuildStockBalances(db, memberCtx),
    (e: any) => e.code === "requer_administrador");
  const rebuilt = await rebuildStockBalances(db, adminCtx);
  assert.equal(rebuilt.ok, true);
  const fixed = await verifyStockBalances(db, ownerCtx);
  assert.equal(fixed.ok, true, JSON.stringify(fixed.mismatches));
});

test("RLS: empresa B não lê nem movimenta estoque de A; papéis da matriz", async () => {
  const { itemId } = await makeIngredient("Isolamento chocolate");
  await postStockOperation(db, ownerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 100, unitCode: "g", unitCost: 0.02 }],
  });
  const listB = await listStockItems(db, ctxB,
    { q: "Isolamento", page: 1, pageSize: 20 });
  assert.equal(listB.total, 0);
  const direct = await db.queryAs(ownerB,
    `select * from public.stock_items where id=$1`, [itemId]);
  assert.equal(direct.rows.length, 0);
  const directOps = await db.queryAs(ownerB,
    `select * from public.stock_operations_operational where company_id=$1`, [A]);
  assert.equal(directOps.rows.length, 0);
  await assert.rejects(postStockOperation(db, ctxB, {
    operationKind: "saida_manual", idempotencyKey: key(),
    reasonCode: "uso_interno",
    lines: [{ stockItemId: itemId, qty: 10, unitCode: "g" }],
  }), (e: any) => e.code === "item_nao_encontrado");
  // FK composta: item fornecido de B apontando para item de A falha.
  const supplierB = await saveSupplier(db, ctxB, { name: "Fornecedor B" });
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.supplier_items(
       company_id, supplier_id, stock_item_id, purchase_qty,
       purchase_unit_code, purchase_price)
     values ($1,$2,$3,1,'kg',10)`, [B, supplierB.id, itemId]),
    /foreign key/i);
  // Viewer lê, não movimenta nem altera política.
  const viewerList = await listStockItems(db, viewerCtx,
    { q: "Isolamento", page: 1, pageSize: 20 });
  assert.equal(viewerList.total, 1);
  await assert.rejects(postStockOperation(db, viewerCtx, {
    operationKind: "entrada_manual", idempotencyKey: key(),
    reasonCode: "correcao_abertura",
    lines: [{ stockItemId: itemId, qty: 10, unitCode: "g", unitCost: 0.02 }],
  }), (e: any) => e.code === "somente_leitura");
  await assert.rejects(updateStockPolicy(db, memberCtx, itemId,
    { minQty: 10 }), (e: any) => e.code === "requer_administrador");
  await assert.rejects(updateStockPolicy(db, viewerCtx, itemId,
    { minQty: 10 }), (e: any) => e.code === "requer_administrador");
});

test("fornecedores completos: documento, contatos, itens e exclusão em uso", async () => {
  await assert.rejects(saveSupplier(db, ownerCtx, {
    name: "Documento Ruim", document: "11.222.333/0001-82",
  }), (e: any) => e.code === "documento_invalido");
  const supplier = await saveSupplier(db, memberCtx, {
    name: "Distribuidora Central",
    legalName: "Distribuidora Central LTDA",
    tradeName: "Central Doces",
    personType: "juridica",
    document: "11.222.333/0001-81",
    addressStreet: "Rua das Flores", addressNumber: "123",
    addressDistrict: "Centro", addressCity: "Recife",
    addressState: "pe", addressZip: "50010-000",
    paymentTerms: "30 dias", leadTimeDays: 3,
    minOrderValue: 200, deliveryFee: 15,
    contacts: [
      { name: "Ana Vendas", roleLabel: "vendas", whatsapp: "81999990000",
        email: "ana@exemplo.local", isPrimary: true },
      { name: "Beto Entrega", phone: "8133330000", isPrimary: false },
    ],
  });
  // Matriz: member cadastra; documento volta mascarado.
  assert.equal(supplier.document, "**.***.***/0001-**");
  assert.equal(supplier.document_formatted, "**.***.***/0001-**");
  assert.equal(supplier.address_state, "PE");
  assert.equal(supplier.address_zip, "50010000");
  assert.equal(supplier.contacts.length, 2);
  assert.equal(supplier.contacts[0].is_primary, true);
  await assert.rejects(saveSupplier(db, ownerCtx, {
    name: "Cópia", document: "11222333000181",
  }), (e: any) => e.code === "documento_duplicado");
  const found = await listSuppliers(db, ownerCtx,
    { q: "11222333", page: 1, pageSize: 20 });
  assert.equal(found.total, 1);

  // Item fornecido com embalagem e preferido único por item.
  const { itemId } = await makeIngredient("Chocolate fornecido");
  const link = await saveSupplierItem(db, memberCtx, supplier.id, {
    stockItemId: itemId, supplierSku: "CHOC-5KG", purchaseQty: 5,
    purchaseUnitCode: "kg", purchasePrice: 150, minPurchaseQty: 2,
    leadTimeDays: 2, isPreferred: true,
  });
  assert.equal(link.item_name, "Chocolate fornecido");
  assert.equal(link.is_preferred, true);
  const other = await saveSupplier(db, ownerCtx, {
    name: "Outra Distribuidora", document: "529.982.247-25",
  });
  assert.equal(other.person_type, "fisica");
  await saveSupplierItem(db, ownerCtx, other.id, {
    stockItemId: itemId, purchaseQty: 1, purchaseUnitCode: "kg",
    purchasePrice: 35, isPreferred: true,
  });
  const detail = await getSupplier(db, ownerCtx, supplier.id);
  assert.equal(detail.document, "11222333000181");
  assert.equal(detail.items[0].is_preferred, false);
  const itemDetail = await itemView(itemId);
  assert.equal(itemDetail.item.preferredSupplierName, "Outra Distribuidora");

  // Fornecedor em uso não exclui; sem uso exclui (soft, só admin).
  await assert.rejects(deleteSupplier(db, adminCtx, supplier.id),
    (e: any) => e.code === "fornecedor_em_uso");
  const spare = await saveSupplier(db, ownerCtx, { name: "Sem Uso" });
  await assert.rejects(deleteSupplier(db, memberCtx, spare.id),
    (e: any) => e.code === "requer_administrador");
  assert.equal((await deleteSupplier(db, adminCtx, spare.id)).ok, true);
  // Viewer não cadastra fornecedor.
  await assert.rejects(saveSupplier(db, viewerCtx, { name: "Viewer" }),
    (e: any) => e.code === "somente_leitura");
});

test("ingrediente com preço vincula supplier_items e exclusão em uso bloqueia", async () => {
  const supplier = await saveSupplier(db, ownerCtx,
    { name: "Fornecedor do Preço" });
  const { ingredient, itemId } = await makeIngredient("Baunilha preço", {
    baseUnitCode: "ml",
    supplierId: supplier.id, purchaseQty: 1, purchaseUnitCode: "l",
    purchasePrice: 80,
  });
  const detail = await getSupplier(db, ownerCtx, supplier.id);
  assert.equal(detail.items.length, 1);
  assert.equal(detail.items[0].stock_item_id, itemId);
  assert.equal(detail.items[0].is_preferred, true);
  await assert.rejects(deleteIngredient(db, adminCtx, ingredient.id),
    (e: any) => e.code === "ingrediente_em_uso");
});
