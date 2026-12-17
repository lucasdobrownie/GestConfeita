import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateByWeights, buildReportCsv, centsToCsvDecimal,
  estimatedTaxCents, legacyAmountCents,
  legacyCategorySystemKey, legacyIsExample, legacyKind,
  legacyMethod, legacyPaid, monthRange, orderMarginCents,
  summarizeCompetence,
} from "../lib/domain/finance-reports";

// Fase 7, etapa 4 — domínio puro dos relatórios/fechamento/
// migração antiga. Valores são do exemplo hipotético do plano
// §3.8 e de exemplos rotulados de teste, nunca dados reais.

test("mês: intervalo fechando no último dia, inválido recusado",
  () => {
    assert.deepEqual(monthRange("2027-01"), {
      month: "2027-01", from: "2027-01-01", to: "2027-01-31",
    });
    assert.equal(monthRange("2028-02").to, "2028-02-29");
    assert.equal(monthRange("2027-02").to, "2027-02-28");
    assert.throws(() => monthRange("2027-13"), /mes_invalido|Mês/);
    assert.throws(() => monthRange("jan/2027"));
  });

test("competência §3.8: lucro 232, adiantamento fora do resultado",
  () => {
    const summary = summarizeCompetence([
      { kind: "receita", systemKey: "venda_produtos",
        categoryName: "Venda de produtos", amountCents: 100000 },
      { kind: "custo", systemKey: "cmv",
        categoryName: "CMV", amountCents: 23000 },
      { kind: "custo", systemKey: "perdas",
        categoryName: "Perdas", amountCents: 2000 },
      { kind: "despesa", systemKey: "taxas_pagamento",
        categoryName: "Taxas de pagamento", amountCents: 1800 },
      { kind: "despesa", systemKey: "aluguel",
        categoryName: "Aluguel", amountCents: 50000 },
      // Conversão do sinal: passivo, não receita de novo.
      { kind: "adiantamento", systemKey: "adiantamento_cliente",
        categoryName: "Adiantamento de cliente",
        amountCents: -100000 },
      // Compra contra estoque: ativo, não despesa.
      { kind: "ativo", systemKey: "estoque_insumos",
        categoryName: "Estoque de insumos", amountCents: 30000 },
    ]);
    assert.equal(summary.faturamentoCents, 100000);
    assert.equal(summary.custosCents, 25000);
    assert.equal(summary.despesasCents, 51800);
    assert.equal(summary.lucroCents, 23200);
    assert.equal(summary.adiantamentoMovimentoCents, -100000);
    assert.equal(summary.ativoMovimentoCents, 30000);
  });

test("sinal sem entrega: só adiantamento, faturamento e lucro zero",
  () => {
    const summary = summarizeCompetence([
      { kind: "adiantamento", systemKey: "adiantamento_cliente",
        categoryName: "Adiantamento de cliente",
        amountCents: 40000 },
    ]);
    assert.equal(summary.faturamentoCents, 0);
    assert.equal(summary.receitasCents, 0);
    assert.equal(summary.lucroCents, 0);
  });

test("margem da encomenda §3.8 = 732; custo incompleto é nulo",
  () => {
    assert.equal(orderMarginCents({
      revenueCents: 100000, cmvCents: 23000, lossCents: 2000,
      feeCents: 1800, deliveryCostCents: 0,
      costIncomplete: false,
    }), 73200);
    assert.equal(orderMarginCents({
      revenueCents: 100000, cmvCents: 0, lossCents: 0,
      feeCents: 0, deliveryCostCents: 0, costIncomplete: true,
    }), null);
  });

test("rateio por produto fecha em centavos pelo maior resto", () => {
  assert.deepEqual(allocateByWeights(100, [1, 1, 1]),
    [34, 33, 33]);
  assert.deepEqual(allocateByWeights(26800, [60000, 40000]),
    [16080, 10720]);
  assert.deepEqual(allocateByWeights(-101, [50, 50]), [-51, -50]);
  assert.deepEqual(allocateByWeights(0, [0, 0]), [0, 0]);
  const shares = allocateByWeights(99991, [12345, 6789, 33333]);
  assert.equal(shares.reduce((a, v) => a + v, 0), 99991);
});

test("imposto estimado da precificação, half-up uma vez", () => {
  assert.equal(estimatedTaxCents(100000, "6"), 6000);
  assert.equal(estimatedTaxCents(99999, "4.5"), 4500);
  assert.equal(estimatedTaxCents(0, "6"), 0);
});

test("CSV brasileiro: ; vírgula decimal, escape e anti-fórmula",
  () => {
    assert.equal(centsToCsvDecimal(23200), "232,00");
    assert.equal(centsToCsvDecimal(-123456), "-1234,56");
    assert.equal(centsToCsvDecimal(null), "");
    const csv = buildReportCsv([
      { secao: "competencia", item: "Lucro do período",
        valorCents: 23200 },
      { secao: "produto", item: "=2+2; bolo \"x\"",
        detalhe: "linha\nquebrada", valorCents: null,
        quantidade: 3 },
    ]);
    assert.ok(csv.startsWith("﻿secao;item;detalhe;valor"));
    assert.ok(csv.includes("competencia;Lucro do período;;232,00;"));
    assert.ok(csv.includes("'=2+2; bolo"));
    assert.ok(csv.includes('""x""'));
  });

test("legado: float half-up, tipo, pago, exemplo, categoria, método",
  () => {
    assert.deepEqual(legacyAmountCents(19.999),
      { cents: 2000, rounded: true });
    assert.deepEqual(legacyAmountCents("123,45"),
      { cents: 12345, rounded: false });
    assert.equal(legacyAmountCents(0), null);
    assert.equal(legacyAmountCents(-10), null);
    assert.equal(legacyAmountCents("abc"), null);
    assert.equal(legacyKind("receber"), "receber");
    assert.equal(legacyKind("Despesa"), "pagar");
    assert.equal(legacyKind("transferencia"), null);
    assert.equal(legacyPaid("sim"), true);
    assert.equal(legacyPaid(0), false);
    assert.equal(legacyIsExample(
      { description: "Aluguel (exemplo)" }), true);
    assert.equal(legacyIsExample(
      { description: "Aluguel de janeiro" }), false);
    assert.equal(legacyCategorySystemKey("Aluguel", "pagar"),
      "aluguel");
    assert.equal(legacyCategorySystemKey("Entrega", "receber"),
      "taxa_entrega");
    assert.equal(legacyCategorySystemKey("Entrega", "pagar"),
      "custo_entrega");
    assert.equal(legacyCategorySystemKey("Ingredientes", "pagar"),
      "estoque_insumos");
    assert.equal(legacyCategorySystemKey("Diversos", "pagar"), null);
    assert.equal(legacyMethod("Cartão de crédito"),
      "cartao_credito");
    assert.equal(legacyMethod(""), "outro");
  });
