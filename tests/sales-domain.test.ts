import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canTransition, documentNumberLabel, isOverdue, isQuoteExpired,
  quoteValidUntil, yearInTimezone,
} from "../lib/domain/sales";
import {
  SalesTotalsError, computeDepositRequiredCents, computeSalesTotals,
  toCents,
} from "../lib/domain/sales-totals";

// Fase 5, etapa 2 — domínio puro: totais em centavos, desconto, sinal,
// validade no fuso, transições (plano §3.1–§3.3).

test("totais: linhas, desconto de item/documento e entrega fecham em centavos", () => {
  const t = computeSalesTotals([
    { quantity: 3, unitPrice: "33.33", discountAmount: "9.99" },
    { quantity: 2, unitPrice: "10.005" },
    { quantity: "0.5", unitPrice: "41.69" },
  ], {
    orderDiscountType: "percentual", orderDiscountValue: 10,
    deliveryFee: "15.00", fulfillment: "entrega",
  });
  // 3×33,33=99,99; 2×10,005=20,01; 0,5×41,69=20,85 (half-up exato)
  assert.equal(t.subtotalCents, 9999 + 2001 + 2085);
  assert.equal(t.itemDiscountCents, 999);
  const base = t.subtotalCents - 999;
  assert.equal(t.orderDiscountCents, Math.round(base / 10));
  assert.equal(t.totalCents, base - t.orderDiscountCents + 1500);
  // Rateio por maior resto: soma das linhas fecha com o documento.
  const shareSum = t.lines.reduce(
    (s, l) => s + l.orderDiscountShareCents, 0);
  assert.equal(shareSum, t.orderDiscountCents);
  const finalSum = t.lines.reduce((s, l) => s + (l.finalNetCents ?? 0), 0);
  assert.equal(finalSum, base - t.orderDiscountCents);
});

test("totais: desconto em valor, item sem preço e erros de regra", () => {
  const t = computeSalesTotals([
    { quantity: 1, unitPrice: 100 },
    { quantity: 1, unitPrice: null },
  ], { orderDiscountType: "valor", orderDiscountValue: "25.50" });
  assert.equal(t.hasUnpricedItems, true);
  assert.equal(t.totalCents, 10000 - 2550);
  assert.throws(() => computeSalesTotals(
    [{ quantity: 1, unitPrice: 10, discountAmount: 11 }]),
  (e: any) => e instanceof SalesTotalsError
    && e.code === "desconto_maior_que_item");
  assert.throws(() => computeSalesTotals(
    [{ quantity: 1, unitPrice: 10 }],
    { orderDiscountType: "valor", orderDiscountValue: 11 }),
  (e: any) => e.code === "desconto_maior_que_total");
  assert.throws(() => computeSalesTotals(
    [{ quantity: 1, unitPrice: 10 }],
    { orderDiscountType: "percentual", orderDiscountValue: 101 }),
  (e: any) => e.code === "desconto_documento_invalido");
  assert.throws(() => computeSalesTotals(
    [{ quantity: 1, unitPrice: 10 }],
    { deliveryFee: 5, fulfillment: "retirada" }),
  (e: any) => e.code === "taxa_entrega_retirada");
  assert.throws(() => computeSalesTotals(
    [{ quantity: 0, unitPrice: 10 }]),
  (e: any) => e.code === "quantidade_invalida");
});

test("sinal: percentual com piso, teto no total e valor explícito", () => {
  assert.equal(computeDepositRequiredCents(20000, { pct: 50 }), 10000);
  assert.equal(computeDepositRequiredCents(20000,
    { pct: 10, minAmount: 50 }), 5000);
  assert.equal(computeDepositRequiredCents(3000,
    { pct: 50, minAmount: 50 }), 3000);
  assert.equal(computeDepositRequiredCents(20000,
    { pct: 50, explicitAmount: "75.25" }), 7525);
  assert.throws(() => computeDepositRequiredCents(20000,
    { explicitAmount: 201 }), (e: any) => e.code === "sinal_invalido");
  assert.equal(toCents("2.675"), 268);
  assert.equal(toCents(0.1 + 0.2), 30);
});

test("validade: fim do dia no fuso da empresa, ano e expiração", () => {
  // 16/12 12:00 em Recife (UTC-3), validade 7 dias -> fim de 23/12 local.
  const issued = new Date("2026-12-16T15:00:00.000Z");
  const until = quoteValidUntil(issued, 7, "America/Recife");
  assert.equal(until.toISOString(), "2026-12-24T02:59:59.999Z");
  assert.equal(isQuoteExpired("orcamento", until,
    new Date("2026-12-24T02:59:59.000Z")), false);
  assert.equal(isQuoteExpired("orcamento", until,
    new Date("2026-12-24T03:00:00.000Z")), true);
  assert.equal(isQuoteExpired("aguardando_sinal", until,
    new Date("2027-01-01T00:00:00.000Z")), false);
  // Virada de ano no fuso: 01/01 01:00 UTC ainda é 31/12 em Recife.
  assert.equal(yearInTimezone(new Date("2027-01-01T01:00:00.000Z"),
    "America/Recife"), 2026);
  assert.equal(documentNumberLabel("orcamento", 2026, 7),
    "ORC-2026-0007");
  assert.equal(documentNumberLabel("encomenda", 2026, 123),
    "ENC-2026-0123");
  assert.equal(documentNumberLabel("encomenda", null, null), null);
});

test("transições: máquina de status do plano §3.1", () => {
  assert.equal(canTransition("orcamento_rascunho", "orcamento"), true);
  assert.equal(canTransition("orcamento", "aguardando_sinal"), true);
  assert.equal(canTransition("orcamento", "confirmado"), false);
  assert.equal(canTransition("aguardando_sinal", "confirmado"), true);
  assert.equal(canTransition("confirmado", "pronto"), true);
  assert.equal(canTransition("confirmado", "aguardando_sinal"), true);
  assert.equal(canTransition("pronto", "entregue"), true);
  assert.equal(canTransition("entregue", "cancelado"), false);
  assert.equal(canTransition("cancelado", "confirmado"), false);
  assert.equal(canTransition("orcamento_recusado", "aguardando_sinal"),
    false);
  assert.equal(canTransition("orcamento_expirado", "orcamento"), false);
  // Atraso é derivado, não status.
  const now = new Date("2026-12-20T12:00:00.000Z");
  assert.equal(isOverdue("confirmado", "2026-12-19T12:00:00.000Z",
    null, now), true);
  assert.equal(isOverdue("entregue", "2026-12-19T12:00:00.000Z",
    null, now), false);
});
