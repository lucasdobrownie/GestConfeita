import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import { saveSalesSettings } from "../lib/repositories/customers";
import {
  createFinanceEntry, createFinanceSettlement,
  listFinanceCategories, saveFinanceAccount,
} from "../lib/repositories/finance";
import { getFinanceReport } from
  "../lib/repositories/finance-reports";
import { operationsAnalytics } from
  "../lib/repositories/analytics-operations";
import {
  financeAccountSchema, financeEntrySchema,
  financeSettlementSchema, parseOrThrow,
} from "../lib/validation";

// Fase 8, etapas 4–5 — produção/estoque/compras/financeiro
// resumido. Cenário enxuto: fatos de produção/estoque/compras
// gravados por SQL administrativo (fluxo real completo seria
// pesado demais para este recorte; os valores são os fatos que
// os módulos gravariam), financeiro criado pelos repositórios
// reais da Fase 7 e conferido contra getFinanceReport.

process.env.GESTCONFEITA_SEED_DEV = "0";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const member = { userId: memberA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };

const NOW = new Date("2026-12-16T15:00:00.000Z"); // 12h Recife
const RANGE = { from: "2026-12-01", to: "2026-12-16" };
const COMPARISON = { from: "2026-11-01", to: "2026-11-30" };

let db: Database;
let seq = 0;
const id = (prefix: string) =>
  `${prefix}0000000-0000-4000-8000-`
  + String(++seq).padStart(12, "0");
const key = (label: string) => `${label}-${++seq}-analytics`;

const supplier1 = id("a");
const supplier2 = id("a");

async function insertOrder(o: {
  companyId?: string; kind?: string; status: string;
  name: string; unit?: string; planned: number;
  good?: number; lost?: number; plannedDate?: string | null;
  assignee?: string | null; estimated?: number | null;
  completedAt?: string | null; createdAt?: string;
}) {
  const orderId = id(o.companyId === B ? "b" : "a");
  await db.adminQuery(
    `insert into public.production_orders(
       id, company_id, order_number, order_year, kind, mode,
       status, name_snapshot, commercial_unit,
       qty_allocated_total, qty_planned, qty_completed_good,
       qty_lost, planned_date, assignee_user_id,
       estimated_active_minutes, completed_at, creation_key,
       idempotency_key, payload_hash, created_at)
     values ($1,$2,$3,2026,$4,'manual_sem_ficha',$5,$6,$7,
       $8,$8,$9,$10,$11,$12,$13,$14,$15,$16,'hash',$17)`,
    [orderId, o.companyId ?? A, seq, o.kind ?? "encomenda",
      o.status, o.name, o.unit ?? "un", o.planned,
      o.good ?? 0, o.lost ?? 0, o.plannedDate ?? null,
      o.assignee ?? null, o.estimated ?? null,
      o.completedAt ?? null, key("criacao"), key("ordem"),
      o.createdAt ?? "2026-12-01T15:00:00.000Z"]);
  return orderId;
}

async function insertOutput(
  orderId: string, destination: string, good: number,
  lost: number, unit: string, createdAt: string,
) {
  await db.adminQuery(
    `insert into public.production_outputs(
       id, company_id, production_order_id, destination,
       qty_good, qty_lost, commercial_unit, status,
       idempotency_key, payload_hash, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,'registrada',$8,'hash',$9)`,
    [id("a"), A, orderId, destination, good, lost, unit,
      key("saida"), createdAt]);
}

async function insertIncident(
  orderId: string, kind: string, status: string,
  createdAt: string,
) {
  await db.adminQuery(
    `insert into public.production_incidents(
       id, company_id, production_order_id, kind, status,
       reason, idempotency_key, payload_hash, created_by,
       created_at)
     values ($1,$2,$3,$4,$5,'motivo de teste',$6,'hash',$7,$8)`,
    [id("a"), A, orderId, kind, status, key("ocorrencia"),
      ownerA, createdAt]);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-analytics-ops'),
      ('${B}','Empresa B','empresa-b-analytics-ops');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role)
      values ('${A}','${ownerA}','owner'),
             ('${A}','${memberA}','member'),
             ('${B}','${ownerB}','owner');
    insert into public.company_production_settings(
      company_id, working_days, daily_capacity_minutes)
      values ('${A}', array[1,2,3,4,5], 240);
    insert into public.suppliers(id,company_id,name) values
      ('${supplier1}','${A}','Fornecedor Um'),
      ('${supplier2}','${A}','Fornecedor Dois');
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

  // ---------------- produção (fatos via SQL administrativo)
  const bolo = await insertOrder({
    status: "concluida", name: "Bolo de cenoura", planned: 10,
    good: 9, lost: 1, plannedDate: "2026-12-10",
    assignee: ownerA, estimated: 120,
    completedAt: "2026-12-10T15:00:00.000Z",
  });
  await insertOutput(bolo, "encomenda", 9, 0, "un",
    "2026-12-10T15:00:00.000Z");
  await insertOutput(bolo, "perda", 0, 1, "un",
    "2026-12-10T15:00:00.000Z");
  const brigadeiro = await insertOrder({
    status: "concluida", kind: "manual_estoque",
    name: "Brigadeiro", unit: "cento", planned: 2,
    good: 1.8, lost: 0.2, plannedDate: "2026-12-12",
    assignee: ownerA, estimated: 60,
    completedAt: "2026-12-12T15:00:00.000Z",
  });
  await insertOutput(brigadeiro, "estoque", 1.8, 0, "cento",
    "2026-12-12T15:00:00.000Z");
  await insertOutput(brigadeiro, "perda", 0, 0.2, "cento",
    "2026-12-12T15:00:00.000Z");
  await insertOrder({ // atrasada e sem responsável
    status: "em_andamento", name: "Bolo de cenoura",
    planned: 5, plannedDate: "2026-12-14", estimated: 60,
  });
  await insertOrder({ // bloqueada, hoje
    status: "bloqueada", name: "Torta", planned: 3,
    plannedDate: "2026-12-16", assignee: ownerA, estimated: 30,
  });
  await insertOrder({ // aguardando material, sem responsável
    status: "aguardando_material", name: "Torta", planned: 3,
    plannedDate: "2026-12-17", estimated: 45,
  });
  await insertOrder({ // planejada hoje
    status: "planejada", name: "Bolo de cenoura", planned: 4,
    plannedDate: "2026-12-16", assignee: ownerA, estimated: 90,
  });
  await insertOrder({ // retrabalho criado no período
    status: "planejada", kind: "retrabalho", name: "Torta",
    planned: 1, plannedDate: "2026-12-18", assignee: ownerA,
    createdAt: "2026-12-11T15:00:00.000Z",
  });
  await insertOrder({ // concluída no período de comparação
    status: "concluida", name: "Bolo de cenoura", planned: 8,
    good: 8, plannedDate: "2026-11-20", assignee: ownerA,
    completedAt: "2026-11-20T15:00:00.000Z",
    createdAt: "2026-11-19T15:00:00.000Z",
  });
  await insertIncident(bolo, "perda_produto", "registrada",
    "2026-12-10T16:00:00.000Z");
  await insertIncident(bolo, "retrabalho", "registrada",
    "2026-12-11T15:00:00.000Z");
  await insertIncident(bolo, "falta_material", "aberta",
    "2026-12-12T15:00:00.000Z");
  await insertIncident(bolo, "retrabalho", "registrada",
    "2026-11-20T15:00:00.000Z");
  // Empresa B: uma concluída no período (isolamento).
  await insertOrder({
    companyId: B, status: "concluida", name: "Bolo B",
    planned: 2, good: 2, plannedDate: "2026-12-10",
    assignee: ownerB, completedAt: "2026-12-10T15:00:00.000Z",
  });

  // ---------------- estoque (fatos via SQL administrativo)
  const ingredients: Record<string, string> = {};
  for (const [name, unit] of [
    ["Farinha", "g"], ["Açúcar", "g"], ["Leite", "ml"],
    ["Chocolate", "g"], ["Manteiga", "g"],
  ] as const) {
    const ingredientId = id("a");
    ingredients[name] = ingredientId;
    await db.adminQuery(
      `insert into public.ingredients(
         id, company_id, name, kind, base_unit_code)
       values ($1,$2,$3,'ingrediente',$4)`,
      [ingredientId, A, name, unit]);
  }
  const location = (await db.adminQuery(
    `select id from public.stock_locations
     where company_id=$1 and is_default`, [A])).rows[0] as any;
  const stockItemOf = async (name: string) =>
    ((await db.adminQuery(
      `select id from public.stock_items
       where company_id=$1 and ingredient_id=$2`,
      [A, ingredients[name]])).rows[0] as any).id as string;

  async function stockFact(o: {
    name: string; minQty?: number | null;
    lot?: { status: string; expiresAt: string | null;
      qty: number };
    balance: { qty: number; avg: number; total: number;
      lastMovement: string | null };
    movements: { kind: string; occurredAt: string;
      delta: number; unitCost: number; total: number;
      balanceAfter: number }[];
  }) {
    const itemId = await stockItemOf(o.name);
    if (o.minQty !== undefined) {
      await db.adminQuery(
        `update public.stock_items set min_qty=$2 where id=$1`,
        [itemId, o.minQty]);
    }
    let lotId: string | null = null;
    if (o.lot) {
      lotId = id("a");
      await db.adminQuery(
        `insert into public.stock_lots(
           id, company_id, stock_item_id, location_id, lot_code,
           expires_at, initial_qty, acquisition_unit_cost, status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [lotId, A, itemId, location.id, `L-${o.name}`,
          o.lot.expiresAt, o.lot.qty, o.balance.avg,
          o.lot.status]);
      await db.adminQuery(
        `insert into public.stock_lot_balances(
           company_id, lot_id, stock_item_id, location_id,
           qty_on_hand, qty_reserved)
         values ($1,$2,$3,$4,$5,0)`,
        [A, lotId, itemId, location.id, o.lot.qty]);
    }
    await db.adminQuery(
      `insert into public.stock_item_balances(
         company_id, stock_item_id, location_id, qty_on_hand,
         qty_reserved, average_unit_cost, total_value,
         last_movement_at)
       values ($1,$2,$3,$4,0,$5,$6,$7)
       on conflict (company_id, stock_item_id, location_id)
       do update set qty_on_hand=excluded.qty_on_hand,
         average_unit_cost=excluded.average_unit_cost,
         total_value=excluded.total_value,
         last_movement_at=excluded.last_movement_at`,
      [A, itemId, location.id, o.balance.qty, o.balance.avg,
        o.balance.total, o.balance.lastMovement]);
    for (const m of o.movements) {
      const operationId = id("a");
      await db.adminQuery(
        `insert into public.stock_operations(
           id, company_id, operation_kind, status,
           idempotency_key, payload_hash, reason_code,
           occurred_at)
         values ($1,$2,$3,'postada',$4,'hash',$5,$6)`,
        [operationId, A, m.kind, key("estoque"),
          m.kind === "perda" ? "perda_teste" : null,
          m.occurredAt]);
      await db.adminQuery(
        `insert into public.stock_movement_lines(
           id, company_id, operation_id, stock_item_id, lot_id,
           location_id, qty_delta, unit_cost, total_cost,
           balance_qty_after, lot_balance_qty_after,
           average_cost_before, average_cost_after)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$8,$8)`,
        [id("a"), A, operationId, itemId, lotId, location.id,
          m.delta, m.unitCost, m.total, m.balanceAfter]);
    }
    return itemId;
  }

  const farinhaItem = await stockFact({
    name: "Farinha", minQty: 1000,
    lot: { status: "ativo", expiresAt: "2026-12-20", qty: 400 },
    balance: { qty: 400, avg: 0.01, total: 4,
      lastMovement: "2026-12-15T15:00:00.000Z" },
    movements: [
      { kind: "abertura", occurredAt: "2026-11-20T15:00:00.000Z",
        delta: 1000, unitCost: 0.01, total: 10,
        balanceAfter: 1000 },
      { kind: "consumo_producao",
        occurredAt: "2026-12-10T15:00:00.000Z",
        delta: -600, unitCost: 0.01, total: -6, balanceAfter: 400 },
    ],
  });
  const acucarItem = await stockFact({
    name: "Açúcar", minQty: 500,
    balance: { qty: 0, avg: 0, total: 0, lastMovement: null },
    movements: [],
  });
  await stockFact({
    name: "Leite",
    lot: { status: "quarentena", expiresAt: "2026-12-25",
      qty: 2000 },
    balance: { qty: 2000, avg: 0.005, total: 10,
      lastMovement: "2026-12-14T15:00:00.000Z" },
    movements: [
      { kind: "abertura", occurredAt: "2026-11-20T15:00:00.000Z",
        delta: 2000, unitCost: 0.005, total: 10,
        balanceAfter: 2000 },
    ],
  });
  await stockFact({
    name: "Chocolate",
    lot: { status: "ativo", expiresAt: "2026-12-10", qty: 300 },
    balance: { qty: 300, avg: 0.05, total: 15,
      lastMovement: "2026-08-01T15:00:00.000Z" },
    movements: [
      { kind: "abertura", occurredAt: "2026-07-01T15:00:00.000Z",
        delta: 500, unitCost: 0.05, total: 25, balanceAfter: 500 },
      { kind: "perda", occurredAt: "2026-12-05T15:00:00.000Z",
        delta: -200, unitCost: 0.05, total: -10,
        balanceAfter: 300 },
    ],
  });
  const manteigaItem = await stockFact({
    name: "Manteiga",
    lot: { status: "ativo", expiresAt: "2027-01-10", qty: 800 },
    balance: { qty: 800, avg: 0.04, total: 32,
      lastMovement: "2026-12-15T15:00:00.000Z" },
    movements: [
      { kind: "abertura", occurredAt: "2026-11-25T15:00:00.000Z",
        delta: 800, unitCost: 0.04, total: 32, balanceAfter: 800 },
    ],
  });

  // ---------------- compras (fatos via SQL administrativo)
  async function purchaseOrder(o: {
    supplierId: string; status: string;
    expected?: string | null; itemId: string;
    ordered: number; received?: number; unit: string;
    unitPrice: number;
  }) {
    const orderId = id("a");
    const total = o.ordered * o.unitPrice;
    // Item novo só em rascunho (guard); status/recebido depois.
    await db.adminQuery(
      `insert into public.purchase_orders(
         id, company_id, supplier_id, order_number, status,
         order_date, expected_delivery_date, subtotal_amount,
         total_amount)
       values ($1,$2,$3,1,'rascunho','2026-12-01',$4,$5,$5)`,
      [orderId, A, o.supplierId, o.expected ?? null, total]);
    const itemId = id("a");
    await db.adminQuery(
      `insert into public.purchase_order_items(
         id, company_id, purchase_order_id, stock_item_id,
         ordered_qty, purchase_unit_code, unit_price,
         line_total, received_qty)
       values ($1,$2,$3,$4,$5,$6,$7,$8,0)`,
      [itemId, A, orderId, o.itemId, o.ordered, o.unit,
        o.unitPrice, total]);
    await db.adminQuery(
      `update public.purchase_orders set status=$2 where id=$1`,
      [orderId, o.status]);
    if (o.received) {
      await db.adminQuery(
        `update public.purchase_order_items
         set received_qty=$2 where id=$1`,
        [itemId, o.received]);
    }
    return { orderId, itemId };
  }
  const po1 = await purchaseOrder({
    supplierId: supplier1, status: "parcialmente_recebido",
    expected: "2026-12-10", itemId: farinhaItem, ordered: 10,
    received: 6, unit: "kg", unitPrice: 12,
  });
  await purchaseOrder({
    supplierId: supplier2, status: "rascunho",
    itemId: acucarItem, ordered: 5000, unit: "g",
    unitPrice: 0.01,
  });
  await purchaseOrder({
    supplierId: supplier1, status: "enviado",
    expected: "2026-12-20", itemId: manteigaItem, ordered: 2,
    unit: "kg", unitPrice: 40,
  });

  async function receipt(o: {
    supplierId: string; orderId?: string | null;
    receivedAt: string; total: number; itemId: string;
    orderItemId?: string | null; accepted: number;
    rejected?: number; unit: string; unitPrice: number;
    acceptedBase: number; baseUnit: string;
    unitCostBase: number;
  }) {
    const receiptId = id("a");
    await db.adminQuery(
      `insert into public.goods_receipts(
         id, company_id, purchase_order_id, supplier_id, status,
         received_at, reason, subtotal_amount, total_amount,
         idempotency_key, payload_hash)
       values ($1,$2,$3,$4,'postado',$5,$6,$7,$7,$8,'hash')`,
      [receiptId, A, o.orderId ?? null, o.supplierId,
        o.receivedAt, o.orderId ? null : "compra avulsa de teste",
        o.total, key("recebimento")]);
    await db.adminQuery(
      `insert into public.goods_receipt_items(
         id, company_id, goods_receipt_id,
         purchase_order_item_id, stock_item_id, accepted_qty,
         rejected_qty, rejection_reason, purchase_unit_code,
         unit_price, goods_amount, acquisition_total_amount,
         accepted_qty_base, base_unit_code,
         acquisition_unit_cost_base)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$13,$14)`,
      [id("a"), A, receiptId, o.orderItemId ?? null, o.itemId,
        o.accepted, o.rejected ?? 0,
        (o.rejected ?? 0) > 0 ? "qualidade" : null, o.unit,
        o.unitPrice, o.total, o.acceptedBase, o.baseUnit,
        o.unitCostBase]);
  }
  await receipt({ // fora do prazo (esperado 10, recebido 12)
    supplierId: supplier1, orderId: po1.orderId,
    orderItemId: po1.itemId,
    receivedAt: "2026-12-12T15:00:00.000Z", total: 72,
    itemId: farinhaItem, accepted: 6, rejected: 1, unit: "kg",
    unitPrice: 12, acceptedBase: 6000, baseUnit: "g",
    unitCostBase: 0.012,
  });
  await receipt({ // avulso, sem data esperada
    supplierId: supplier2,
    receivedAt: "2026-12-05T15:00:00.000Z", total: 50,
    itemId: acucarItem, accepted: 5000, unit: "g",
    unitPrice: 0.01, acceptedBase: 5000, baseUnit: "g",
    unitCostBase: 0.01,
  });

  // Histórico de preço: farinha +20%, açúcar +25%, leite sem
  // conversão confiável (kg × ml sem densidade).
  async function priceHistory(o: {
    ingredient: string; supplierId: string; qty: number;
    unit: string; price: number; unitCostBase: number;
    validFrom: string;
  }) {
    await db.adminQuery(
      `insert into public.ingredient_price_history(
         id, company_id, ingredient_id, supplier_id,
         purchase_qty, purchase_unit_code, purchase_price,
         unit_cost_base, source, valid_from)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'cadastro',$9)`,
      [id("a"), A, ingredients[o.ingredient], o.supplierId,
        o.qty, o.unit, o.price, o.unitCostBase, o.validFrom]);
  }
  await priceHistory({ ingredient: "Farinha",
    supplierId: supplier1, qty: 10, unit: "kg", price: 100,
    unitCostBase: 0.01, validFrom: "2026-11-01T15:00:00.000Z" });
  await priceHistory({ ingredient: "Farinha",
    supplierId: supplier1, qty: 6, unit: "kg", price: 72,
    unitCostBase: 0.012, validFrom: "2026-12-12T15:00:00.000Z" });
  await priceHistory({ ingredient: "Açúcar",
    supplierId: supplier2, qty: 5000, unit: "g", price: 40,
    unitCostBase: 0.008, validFrom: "2026-11-01T15:00:00.000Z" });
  await priceHistory({ ingredient: "Açúcar",
    supplierId: supplier2, qty: 5000, unit: "g", price: 50,
    unitCostBase: 0.01, validFrom: "2026-12-05T15:00:00.000Z" });
  await priceHistory({ ingredient: "Leite",
    supplierId: supplier1, qty: 1, unit: "kg", price: 5,
    unitCostBase: 0.005, validFrom: "2026-11-01T15:00:00.000Z" });
  await priceHistory({ ingredient: "Leite",
    supplierId: supplier1, qty: 1000, unit: "ml", price: 6,
    unitCostBase: 0.006, validFrom: "2026-12-01T15:00:00.000Z" });

  // ---------------- financeiro real (Fase 7)
  const banco = await saveFinanceAccount(db, owner,
    parseOrThrow(financeAccountSchema, {
      name: "Banco", kind: "banco", openingBalance: 1000,
      openingDate: "2026-12-01", isActive: true, isDefault: true,
    }), undefined, { now: NOW });
  const categories = await listFinanceCategories(db, owner);
  const categoryId = (systemKey: string) =>
    categories.items.find((c: any) =>
      c.systemKey === systemKey)!.id;
  const sale = await createFinanceEntry(db, owner,
    parseOrThrow(financeEntrySchema, {
      kind: "receber", description: "Venda de teste",
      categoryId: categoryId("venda_produtos"),
      accrualDate: "2026-12-10", dueDate: "2026-12-20",
      amount: 800, idempotencyKey: key("venda"),
    }));
  await createFinanceSettlement(db, owner,
    parseOrThrow(financeSettlementSchema, {
      accountId: banco.id, direction: "entrada", amount: 300,
      settledAt: "2026-12-12T15:00:00.000Z", method: "pix",
      allocations: [{ entryId: sale.entry!.id, amount: 300 }],
      idempotencyKey: key("recebimento-venda"),
    }), { now: NOW });
  await createFinanceEntry(db, owner,
    parseOrThrow(financeEntrySchema, {
      kind: "pagar", description: "Aluguel",
      categoryId: categoryId("aluguel"),
      accrualDate: "2026-12-05", dueDate: "2026-12-05",
      amount: 200, idempotencyKey: key("aluguel"),
    }));
  await createFinanceSettlement(db, owner,
    parseOrThrow(financeSettlementSchema, {
      accountId: banco.id, direction: "saida", amount: 50,
      settledAt: "2026-12-11T15:00:00.000Z", method: "pix",
      categoryId: categoryId("aluguel"),
      idempotencyKey: key("saida-avulsa"),
    }), { now: NOW });
});

after(async () => { await db.close(); });

const run = (
  ctx: typeof owner, financial: boolean,
  supplierId?: string,
) => operationsAnalytics(db, ctx, {
  range: RANGE, comparison: COMPARISON,
  timezone: "America/Recife", now: NOW,
  permissions: {
    commercial: financial, financial, customerNames: financial,
  },
  filters: { supplierId },
  settings: { staleDays: 90 },
});
const card = (r: any, key: string) =>
  r.cards.find((c: any) => c.key === key);
const table = (r: any, key: string) =>
  r.tables.find((t: any) => t.key === key);

test("produção: status, atraso, perda por unidade sem somar "
  + "unidades, capacidade e ocorrências completas", async () => {
  const r = await run(owner, true);
  assert.equal(card(r, "producao_ordens_abertas").value, 5);
  assert.equal(card(r, "producao_atrasadas").value, 1);
  assert.equal(card(r, "producao_bloqueadas").value, 1);
  assert.equal(card(r, "producao_aguardando_material").value, 1);
  assert.equal(card(r, "producao_sem_responsavel").value, 2);
  const completed = card(r, "producao_concluidas_periodo");
  assert.equal(completed.value, 2);
  assert.deepEqual(completed.comparison,
    { delta: 1, percent: 100 });
  assert.equal(card(r, "producao_retrabalho_periodo").value, 1);
  assert.equal(card(r, "producao_ocorrencias_periodo").value, 3);
  const byUnit = table(r, "producao_boa_perdida_unidade");
  assert.equal(byUnit.rows.length, 2);
  const un = byUnit.rows.find((x: any) => x.unidade === "un");
  const cento = byUnit.rows.find(
    (x: any) => x.unidade === "cento");
  assert.deepEqual(
    { boa: un.boa, perdida: un.perdida, pct: un.perda_pct },
    { boa: 9, perdida: 1, pct: 10 });
  assert.deepEqual(
    { boa: cento.boa, perdida: cento.perdida,
      pct: cento.perda_pct },
    { boa: 1.8, perdida: 0.2, pct: 10 });
  // Capacidade: hoje 120/240; 7 dias 165/1200.
  assert.equal(card(r, "producao_capacidade_hoje").value, 50);
  assert.equal(card(r, "producao_capacidade_7dias").value, 13.8);
  const incidents = table(r, "producao_ocorrencias_tipo");
  assert.equal(incidents.rows.reduce(
    (a: number, x: any) => a + x.total, 0), 3);
  assert.ok(r.attention.some(
    (a) => a.key === "producao_atrasadas" && a.count === 1));
});

test("estoque: ruptura, vencimento, parado, valores e giro "
  + "reconstruído", async () => {
  const r = await run(owner, true);
  assert.equal(card(r, "estoque_abaixo_minimo").value, 2);
  assert.equal(card(r, "estoque_ruptura").value, 1);
  assert.equal(card(r, "estoque_vencidos_itens").value, 1);
  assert.equal(card(r, "estoque_quarentena_itens").value, 1);
  assert.equal(card(r, "estoque_parados").value, 1);
  assert.equal(card(r, "estoque_vencendo_7d").value, 1);
  assert.equal(card(r, "estoque_vencendo_15d").value, 1);
  assert.equal(card(r, "estoque_vencendo_30d").value, 1);
  assert.equal(card(r, "estoque_valor_total").value, 6100);
  assert.equal(card(r, "estoque_valor_disponivel").value, 3600);
  assert.equal(card(r, "estoque_valor_reservado").value, 0);
  assert.equal(
    card(r, "estoque_valor_vencido_quarentena").value, 2500);
  assert.equal(card(r, "estoque_valor_parado").value, 1500);
  assert.equal(
    card(r, "estoque_consumo_valor_periodo").value, 600);
  assert.equal(card(r, "estoque_perdas_valor_periodo").value,
    1000);
  // Giro: consumo R$ 6,00 ÷ valor médio reconstruído R$ 69,00.
  assert.equal(card(r, "estoque_giro_periodo").value, 0.087);
  const stale = table(r, "estoque_parados_top");
  assert.equal(stale.rows[0].item, "Chocolate");
  assert.equal(stale.rows[0].valor, 1500);
});

test("compras: abertos, recebido, prazo, recusa, fornecedor, "
  + "preço comparável e filtro", async () => {
  const r = await run(owner, true);
  assert.equal(card(r, "compras_pedidos_abertos").value, 2);
  assert.equal(card(r, "compras_valor_restante_aberto").value,
    12800);
  assert.equal(card(r, "compras_recebimentos_periodo").value, 2);
  assert.equal(card(r, "compras_recebido_valor_periodo").value,
    12200);
  const onTime = card(r, "compras_recebimento_no_prazo_pct");
  assert.equal(onTime.value, 0);
  assert.match(onTime.coverage, /1 recebimento\(s\) sem data/);
  assert.equal(card(r, "compras_recusas_periodo").value, 1);
  assert.equal(card(r, "compras_recusas_valor_periodo").value,
    1200);
  const bySupplier = table(r, "compras_por_fornecedor_top");
  assert.equal(bySupplier.rows[0].fornecedor, "Fornecedor Um");
  assert.equal(bySupplier.rows[0].valor, 7200);
  assert.equal(bySupplier.rows[0].participacao_pct, 59);
  const variation = table(r, "compras_variacao_preco_top");
  assert.deepEqual(
    variation.rows.map((x: any) =>
      [x.ingrediente, x.variacao_pct]),
    [["Açúcar", 25], ["Farinha", 20]]);
  assert.ok(r.warnings.some((w) => /sem conversão confiável/
    .test(w)));

  const filtered = await run(owner, true, supplier1);
  assert.equal(
    card(filtered, "compras_recebimentos_periodo").value, 1);
  assert.equal(
    card(filtered, "compras_recebido_valor_periodo").value,
    7200);
  assert.ok(filtered.warnings.some(
    (w) => /Filtro de fornecedor/.test(w)));
  // Filtro não vaza para produção.
  assert.equal(
    card(filtered, "producao_concluidas_periodo").value, 2);
});

test("member sem financial: nenhum valor monetário, "
  + "quantidades preservadas", async () => {
  const r = await run(member, false);
  assert.equal(
    r.cards.filter((c) => c.format === "money").length, 0);
  assert.ok(r.cards.every((c) => !c.key.startsWith("fin_")));
  assert.equal(card(r, "estoque_valor_total"), undefined);
  assert.equal(card(r, "estoque_giro_periodo"), undefined);
  assert.equal(table(r, "compras_variacao_preco_top"), undefined);
  for (const t of r.tables) {
    assert.ok(t.columns.every((c) => c.format !== "money"),
      `tabela ${t.key} vazou coluna monetária`);
  }
  assert.equal(card(r, "estoque_ruptura").value, 1);
  assert.equal(card(r, "compras_recebimentos_periodo").value, 2);
  assert.equal(card(r, "producao_atrasadas").value, 1);
  assert.ok(r.warnings.some((w) => /omitidos por permissão/
    .test(w)));
});

test("financeiro resumido bate centavo a centavo com a "
  + "Fase 7", async () => {
  const r = await run(owner, true);
  const report: any = await getFinanceReport(db, owner,
    { from: RANGE.from, to: RANGE.to }, { now: NOW });
  assert.equal(card(r, "fin_faturamento").value,
    report.result.faturamentoCents);
  assert.equal(card(r, "fin_faturamento").value, 80000);
  assert.equal(card(r, "fin_lucro").value,
    report.result.lucroCents);
  assert.equal(card(r, "fin_caixa_liquido").value,
    report.result.caixaLiquidoCents);
  assert.equal(card(r, "fin_caixa_liquido").value, 25000);
  assert.equal(card(r, "fin_entradas").value,
    report.result.recebimentosCents);
  assert.equal(card(r, "fin_saidas").value,
    report.result.pagamentosCents);
  assert.equal(card(r, "fin_saldo_atual").value,
    report.cash.currentBalanceCents);
  assert.equal(card(r, "fin_saldo_atual").value, 125000);
  assert.equal(card(r, "fin_a_receber_aberto").value, 50000);
  assert.equal(card(r, "fin_a_receber_vencido").value, 0);
  assert.equal(card(r, "fin_a_pagar_aberto").value, 20000);
  assert.equal(card(r, "fin_a_pagar_vencido").value,
    report.forecast.overduePayableCents);
  assert.equal(card(r, "fin_previsao_caixa_7d").value, 155000);
  assert.equal(card(r, "fin_previsao_caixa_30d").value, 155000);
  assert.equal(card(r, "fin_adiantamento_clientes").value,
    report.competence.advanceBalanceCents);
  const series = r.series.find(
    (s) => s.key === "fin_caixa_liquido_dia")!;
  assert.deepEqual(series.points, report.cash.byDay.map(
    (d: any) => ({ label: d.date, value: d.netCents })));
  // Comparação sem base: delta absoluto, percentual nulo.
  const faturamento = card(r, "fin_faturamento");
  assert.equal(faturamento.comparison.delta, 80000);
  assert.equal(faturamento.comparison.percent, null);
});

test("isolamento entre empresas", async () => {
  const rB = await run(ctxB, true);
  assert.equal(card(rB, "producao_concluidas_periodo").value, 1);
  assert.equal(card(rB, "producao_ordens_abertas").value, 0);
  assert.equal(card(rB, "estoque_ruptura").value, 0);
  assert.equal(card(rB, "compras_recebimentos_periodo").value, 0);
  assert.equal(card(rB, "fin_faturamento").value, 0);
  // Capacidade não configurada na empresa B: sem percentual.
  const capacity = card(rB, "producao_capacidade_hoje");
  assert.equal(capacity.value, null);
  assert.match(capacity.detail, /capacidade não configurada/);
});
