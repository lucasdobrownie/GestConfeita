import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SYSTEM_CATEGORIES, accountBalanceCents, addMonthsClamped,
  entryStatus, exactCents, forecastCashFlow, planAllocations,
  reversalRemainingCents, splitInstallments, suggestAllocations,
  summarizeCashFlow,
} from "../lib/domain/finance";

// Fase 7, etapa 1 — domínio financeiro puro: centavos exatos,
// alocação/adiantamento, estorno, transferência neutra, fluxo
// realizado/previsto e parcelamento fechando em centavos.

test("centavos exatos: rejeita fração de centavo", () => {
  assert.equal(exactCents(10.1), 1010);
  assert.equal(exactCents("0.07"), 7);
  assert.equal(exactCents(-2.5), -250);
  assert.throws(() => exactCents(10.005), /centavos exatos/);
  assert.throws(() => exactCents("1.234"), /centavos exatos/);
});

test("categorias do sistema: chaves únicas e mãe existente", () => {
  const keys = SYSTEM_CATEGORIES.map((c) => c.systemKey);
  assert.equal(new Set(keys).size, keys.length);
  for (const c of SYSTEM_CATEGORIES) {
    if (c.parentKey) assert.ok(keys.includes(c.parentKey), c.systemKey);
  }
  for (const key of ["venda_produtos", "taxa_entrega", "cmv", "perdas",
    "taxas_pagamento", "impostos", "frete_compra",
    "adiantamento_cliente", "outras_receitas", "outras_despesas"]) {
    assert.ok(keys.includes(key), key);
  }
});

test("status do título é derivado do alocado líquido", () => {
  assert.equal(entryStatus({ amountCents: 1000, allocatedCents: 0 }),
    "aberto");
  assert.equal(entryStatus({ amountCents: 1000, allocatedCents: 400 }),
    "parcial");
  assert.equal(entryStatus({ amountCents: 1000, allocatedCents: 1000 }),
    "baixado");
  assert.equal(entryStatus({
    amountCents: 1000, allocatedCents: 0, cancelled: true,
  }), "cancelado");
});

test("alocação múltipla com adiantamento quando sobra", () => {
  const plan = planAllocations({
    direction: "entrada", settlementCents: 70000,
    allocations: [
      { entryId: "b", amountCents: 30000 },
      { entryId: "c", amountCents: 20000 },
    ],
    entries: [
      { id: "b", kind: "receber", amountCents: 30000, allocatedCents: 0 },
      { id: "c", kind: "receber", amountCents: 25000, allocatedCents: 5000 },
    ],
  });
  assert.equal(plan.allocatedCents, 50000);
  assert.equal(plan.advanceCents, 20000);
});

test("alocação rejeita maior que título, maior que baixa e direção errada", () => {
  const entries = [{
    id: "a", kind: "receber" as const, amountCents: 10000,
    allocatedCents: 4000,
  }];
  assert.throws(() => planAllocations({
    direction: "entrada", settlementCents: 9000,
    allocations: [{ entryId: "a", amountCents: 6001 }], entries,
  }), /saldo aberto/);
  assert.throws(() => planAllocations({
    direction: "entrada", settlementCents: 5000,
    allocations: [{ entryId: "a", amountCents: 6000 }], entries,
  }), /saldo aberto|maior que o valor da baixa/);
  assert.throws(() => planAllocations({
    direction: "saida", settlementCents: 6000,
    allocations: [{ entryId: "a", amountCents: 6000 }], entries,
  }), /só quita título a pagar/);
  assert.throws(() => planAllocations({
    direction: "entrada", settlementCents: 6000,
    allocations: [
      { entryId: "a", amountCents: 3000 },
      { entryId: "a", amountCents: 3000 },
    ], entries,
  }), /repetido/);
});

test("sugestão de alocação quita por vencimento", () => {
  const plan = suggestAllocations(45000, [
    { id: "novo", dueDate: "2026-12-20", amountCents: 30000, allocatedCents: 0 },
    { id: "velho", dueDate: "2026-12-10", amountCents: 30000, allocatedCents: 10000 },
  ]);
  assert.deepEqual(plan.allocations, [
    { entryId: "velho", amountCents: 20000 },
    { entryId: "novo", amountCents: 25000 },
  ]);
  assert.equal(plan.advanceCents, 0);
});

test("saldo reconstruível e transferência neutra no fluxo", () => {
  const settlements = [
    { direction: "entrada" as const, settlementKind: "normal" as const, amountCents: 110000 },
    { direction: "saida" as const, settlementKind: "normal" as const, amountCents: 50000 },
    { direction: "saida" as const, settlementKind: "transferencia" as const, amountCents: 20000 },
    { direction: "entrada" as const, settlementKind: "estorno" as const, amountCents: 0 },
  ];
  assert.equal(accountBalanceCents(10000, settlements), 50000);
  const flow = summarizeCashFlow(settlements);
  assert.equal(flow.inflowCents, 110000);
  assert.equal(flow.outflowCents, 50000);
  assert.equal(flow.netCents, 60000);
  assert.equal(flow.transferOutCents, 20000);
  assert.equal(flow.transferInCents, 0);
  assert.equal(reversalRemainingCents(40000, 15000), 25000);
  assert.equal(reversalRemainingCents(40000, 40000), 0);
});

test("previsto destaca atrasados/hoje e projeta sobre o saldo", () => {
  const forecast = forecastCashFlow({
    balanceCents: 70000, today: "2026-12-16",
    entries: [
      { kind: "receber", dueDate: "2026-12-10", openCents: 10000 },
      { kind: "pagar", dueDate: "2026-12-16", openCents: 8000 },
      { kind: "receber", dueDate: "2026-12-20", openCents: 60000 },
      { kind: "receber", dueDate: "2026-12-22", openCents: 5000 },
    ],
  });
  assert.equal(forecast.overdueReceivableCents, 10000);
  assert.equal(forecast.dueTodayPayableCents, 8000);
  assert.deepEqual(forecast.buckets.map((b) => [
    b.date, b.projectedBalanceCents,
  ]), [
    ["2026-12-16", 72000],
    ["2026-12-20", 132000],
    ["2026-12-22", 137000],
  ]);
});

test("parcelamento fecha em centavos com diferença na última", () => {
  const parts = splitInstallments({
    totalCents: 10000, count: 3, firstDueDate: "2027-01-31",
  });
  assert.deepEqual(parts.map((p) => p.amountCents), [3333, 3333, 3334]);
  assert.equal(parts.reduce((a, p) => a + p.amountCents, 0), 10000);
  assert.deepEqual(parts.map((p) => p.dueDate),
    ["2027-01-31", "2027-02-28", "2027-03-31"]);
  assert.equal(addMonthsClamped("2026-12-31", 1), "2027-01-31");
  assert.throws(() => splitInstallments({
    totalCents: 100, count: 1, firstDueDate: "2027-01-01",
  }), /2 a 360/);
});
