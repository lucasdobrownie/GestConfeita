import { test } from "node:test";
import assert from "node:assert/strict";
import { Dec } from "../lib/domain/decimal";
import {
  computeRecipeCost,
  type RecipeCostNode,
} from "../lib/domain/recipe-cost";
import {
  applyRoundingMode,
  ceilToCent,
  commercialRound,
  computePricing,
  computePriceIndicators,
  resolveMarkupPct,
  roundMoneyHalfUp,
  type PricingConfigInput,
} from "../lib/domain/pricing-engine";

const ing = (
  ingredientId: string,
  qty: number | string,
  unitCostBase: string | null,
) => ({
  type: "ingrediente" as const,
  ingredientId,
  qty,
  unit: "g" as const,
  baseUnit: "g" as const,
  unitCostBase,
});

/** Brownie validado das Fases 1–2: itens 20,50 + diretos 21,19 = 41,69/15. */
const brownieLegado = (markupPct: number): RecipeCostNode => ({
  recipeId: "brownie-legado",
  name: "Brownie recheado",
  yieldQty: 15,
  yieldUnit: "un",
  packagingCost: "1.69",
  gasCost: 2,
  energyCost: "1.50",
  laborMinutes: 60,
  laborRate: 16,
  markupPct,
  sections: [
    { kind: "massa", items: [ing("massa-base", 900, "0.01")] }, // 9,00
    { kind: "recheio", items: [ing("recheio-base", 575, "0.02")] }, // 11,50
  ],
});

/** Brownie do exemplo §2.7: diretos 0,69+0,50+0,50+água 0,30+mão de obra 19,50. */
const brownieExemplo = (): RecipeCostNode => ({
  recipeId: "brownie-exemplo",
  name: "Brownie (exemplo §2.7)",
  yieldQty: 15,
  yieldUnit: "un",
  packagingCost: "0.69",
  gasCost: "0.50",
  energyCost: "0.50",
  waterCost: "0.30",
  laborMinutes: 60,
  laborRate: "19.50",
  sections: [
    { kind: "massa", items: [ing("massa-base", 900, "0.01")] },
    { kind: "recheio", items: [ing("recheio-base", 575, "0.02")] },
  ],
});

const configExemplo: PricingConfigInput = {
  defaultLossPct: 5,
  laborChargesPct: 20,
  indirectMethod: "percentual_producao",
  indirectPct: 10,
  taxItems: [{ name: "Imposto", ratePct: 6 }],
  commissionItems: [],
};

test("exemplo §2.7 centavo a centavo (gross-up, contribuição, mínimo)", () => {
  const r = computePricing({
    recipe: brownieExemplo(),
    config: configExemplo,
    markupPct: 99,
    paymentMethod: { name: "Cartão", ratePct: 3, fixedFee: "0.50" },
    currentPrice: "82.96",
  });
  assert.equal(r.isComplete, true);
  assert.equal(r.canApplyPrice, true);
  assert.equal(r.itemsCost.format(2), "20.50");
  assert.equal(r.adjustedItemsCost.format(6), "21.578947");
  assert.equal(r.lossCost.format(6), "1.078947");
  assert.equal(r.directCost.format(2), "25.39");
  assert.equal(r.productionCost.format(6), "46.968947");
  assert.equal(r.indirectCost.format(6), "4.696895");
  assert.equal(r.fullCost.format(6), "51.665842");
  assert.equal(r.unitFullCost.format(6), "3.444389");
  assert.equal(r.unitFullCost.format(2), "3.44");
  assert.equal(r.desiredProfit.format(6), "51.149184");
  assert.equal(r.suggestedPrice.format(6), "113.532995");
  assert.equal(r.suggestedPrice.format(2), "113.53");
  assert.equal(r.suggestedUnitPrice.format(6), "7.568866");
  assert.equal(r.suggestedUnitPrice.format(2), "7.57");
  // Deduções no preço sugerido: imposto 6,81 + taxa 3,41 + fixa 0,50
  assert.equal(r.atSuggested.taxAmount.format(2), "6.81");
  assert.equal(r.atSuggested.paymentFeeAmount.format(2), "3.41");
  assert.equal(r.atSuggested.fixedFee.format(2), "0.50");
  assert.equal(r.atSuggested.deductionsTotal.format(6), "10.717970");
  // Contribuição exata 55,846078 (tabela do plano arredonda p/ 55,846079)
  assert.equal(r.atSuggested.contributionMargin.format(6), "55.846078");
  assert.equal(r.atSuggested.contributionMarginPct?.format(2), "49.19");
  assert.equal(r.atSuggested.profit.format(6), "51.149184");
  assert.equal(r.atSuggested.profitMarginPct?.format(2), "45.05");
  assert.equal(r.atSuggested.realizedMarkupPct?.format(2), "99.00");
  assert.equal(r.minimumPrice.format(6), "57.325101");
  assert.equal(r.minimumPrice.format(2), "57.33");
  assert.equal(r.minimumUnitPrice.format(6), "3.821673");
  assert.equal(r.minimumUnitPrice.format(2), "3.82");
  assert.equal(r.minimumApplicablePrice.format(2), "57.33");
  // Leitura do preço atual de 82,96 com essas premissas (plano §2.7)
  assert.equal(r.current?.deductionsTotal.format(2), "7.97");
  assert.equal(r.current?.profit.format(2), "23.33");
  assert.equal(r.current?.realizedMarkupPct?.format(2), "45.15");
  assert.equal(r.current?.profitMarginPct?.format(2), "28.12");
  assert.equal(r.current?.contributionMarginPct?.format(2), "33.78");
  assert.deepEqual(r.alerts, ["abaixo_da_meta"]);
});

test("premissas zeradas reproduzem o brownie validado (sem configuração)", () => {
  const r99 = computePricing({ recipe: brownieLegado(99), config: null });
  assert.equal(r99.hasConfig, false);
  assert.equal(r99.canApplyPrice, false);
  assert.deepEqual(r99.alerts, ["sem_configuracao", "sem_preco"]);
  assert.equal(r99.productionCost.format(2), "41.69");
  assert.equal(r99.fullCost.format(2), "41.69");
  assert.equal(r99.unitFullCost.format(2), "2.78");
  assert.equal(r99.suggestedPrice.format(2), "82.96");
  assert.equal(r99.suggestedUnitPrice.format(2), "5.53");
  assert.equal(r99.atSuggested.profitMarginPct?.format(2), "49.75");
  assert.equal(r99.minimumPrice.format(2), "41.69");

  const r500 = computePricing({ recipe: brownieLegado(500), config: null });
  assert.equal(r500.suggestedUnitPrice.format(2), "16.68");

  // Configuração zerada explícita chega ao mesmo resultado, mas pode aplicar.
  const zerada = computePricing({
    recipe: brownieLegado(99),
    config: {
      indirectMethod: "percentual_producao",
      indirectPct: 0,
      defaultLossPct: 0,
      laborChargesPct: 0,
      taxItems: [],
      commissionItems: [],
    },
    paymentMethod: { ratePct: 0, fixedFee: 0 },
  });
  assert.equal(zerada.suggestedPrice.format(2), "82.96");
  assert.equal(zerada.canApplyPrice, true);
});

test("gross-up: imposto/taxa sobre o preço bruto, lucro = markup exato", () => {
  // Custo completo 100, markup 50%, deduções 10% + fixa 5:
  // sugerido = (150 + 5) / 0,9 = 172,222...; lucro continua 50.
  const recipe: RecipeCostNode = {
    recipeId: "simples",
    yieldQty: 1,
    yieldUnit: "un",
    sections: [{ kind: "massa", items: [ing("base", 100, "1")] }],
  };
  const r = computePricing({
    recipe,
    config: {
      indirectMethod: "percentual_producao",
      indirectPct: 0,
      taxItems: [{ ratePct: 10 }],
    },
    markupPct: 50,
    paymentMethod: { ratePct: 0, fixedFee: 5 },
  });
  assert.equal(r.suggestedPrice.format(6), "172.222222");
  assert.equal(r.atSuggested.profit.format(6), "50.000000");
  assert.equal(r.atSuggested.realizedMarkupPct?.format(2), "50.00");
  // Somar % sobre o custo (150 + 10% + 5 = 170) subestimaria o preço.
  assert.ok(r.suggestedPrice.cmp(170) > 0);
});

test("preço mínimo tem lucro zero; abaixo dele é abaixo do custo", () => {
  const r = computePricing({
    recipe: brownieExemplo(),
    config: configExemplo,
    markupPct: 99,
    paymentMethod: { ratePct: 3, fixedFee: "0.50" },
    currentPrice: "50.00",
  });
  assert.equal(r.atMinimum.profit.format(6), "0.000000");
  assert.equal(r.atMinimum.realizedMarkupPct?.format(2), "0.00");
  // Contribuição no mínimo = indiretos (cobre o fixo rateado, lucro zero)
  assert.equal(
    r.atMinimum.contributionMargin.format(6),
    r.indirectCost.format(6),
  );
  assert.ok(r.alerts.includes("abaixo_do_custo"));
  assert.ok(r.current!.profit.isNegative());
  assert.ok(r.current!.realizedMarkupPct!.isNegative());
});

test("contribuição × lucro × margens são indicadores distintos", () => {
  const ind = computePriceIndicators({
    price: 200,
    productionCost: 80,
    indirectCost: 20,
    fullCost: 100,
    taxPct: 5,
    paymentFeePct: 5,
    fixedFee: 0,
    variantYieldQty: 4,
  });
  assert.equal(ind.deductionsTotal.format(2), "20.00");
  assert.equal(ind.contributionMargin.format(2), "100.00"); // 200-20-80
  assert.equal(ind.contributionMarginPct?.format(2), "50.00");
  assert.equal(ind.profit.format(2), "80.00"); // 100-20
  assert.equal(ind.profitMarginPct?.format(2), "40.00");
  assert.equal(ind.realizedMarkupPct?.format(2), "80.00");
  assert.equal(ind.unitPrice?.format(2), "50.00");
});

test("perdas por divisão, não multiplicação; perda da ficha vence o padrão", () => {
  const node: RecipeCostNode = {
    recipeId: "perda",
    yieldQty: 10,
    yieldUnit: "un",
    sections: [{ kind: "massa", items: [ing("base", "20.50", "1")] }],
  };
  const padrao = computeRecipeCost(node, {
    pricingDefaults: { defaultLossPct: 5 },
  });
  assert.equal(padrao.adjustedItemsCost.format(2), "21.58"); // 20,50/0,95
  assert.equal(padrao.lossCost.format(2), "1.08");
  assert.notEqual(padrao.adjustedItemsCost.format(2), "21.53"); // ×1,05 errado

  const ficha = computeRecipeCost(
    { ...node, lossPct: 10 },
    { pricingDefaults: { defaultLossPct: 5 } },
  );
  assert.equal(ficha.lossPct.format(2), "10.00");
  assert.equal(ficha.adjustedItemsCost.format(6), "22.777778");

  assert.throws(
    () => computeRecipeCost({ ...node, lossPct: 100 }),
    /perda_invalida/,
  );
  assert.throws(
    () => computeRecipeCost({ ...node, lossPct: -1 }),
    /perda_invalida/,
  );
});

test("indiretos nos 4 métodos", () => {
  const recipe: RecipeCostNode = {
    recipeId: "indireto",
    yieldQty: 10,
    yieldUnit: "un",
    prepMinutes: 30,
    ovenMinutes: 30,
    restMinutes: 120, // descanso não entra
    sections: [{ kind: "massa", items: [ing("base", 100, "1")] }],
  };
  const pct = computePricing({
    recipe,
    config: { indirectMethod: "percentual_producao", indirectPct: 10 },
  });
  assert.equal(pct.indirectCost.format(2), "10.00");
  assert.equal(pct.fullCost.format(2), "110.00");

  const unidade = computePricing({
    recipe,
    config: { indirectMethod: "valor_unidade", indirectPerUnit: "1.50" },
  });
  assert.equal(unidade.indirectCost.format(2), "15.00"); // 1,50 × 10

  const hora = computePricing({
    recipe,
    config: { indirectMethod: "valor_hora", indirectPerHour: 20 },
  });
  assert.equal(hora.productionMinutes?.format(0), "60");
  assert.equal(hora.indirectCost.format(2), "20.00"); // 20 × 60/60

  const boloUnidades = computePricing({
    recipe,
    config: {
      indirectMethod: "bolo_mensal",
      expectedMonthlyUnits: 1000,
      indirectItems: [
        { name: "Aluguel", monthlyAmount: 1200 },
        { name: "Internet", monthlyAmount: 300 },
        { name: "Inativa", monthlyAmount: 999, isActive: false },
      ],
    },
  });
  assert.equal(boloUnidades.monthlyIndirectTotal?.format(2), "1500.00");
  assert.equal(boloUnidades.indirectCost.format(2), "15.00"); // 1500/1000×10

  const boloHoras = computePricing({
    recipe,
    config: {
      indirectMethod: "bolo_mensal",
      expectedMonthlyHours: 100,
      monthlyIndirectTotal: 1500,
    },
  });
  assert.equal(boloHoras.indirectCost.format(2), "15.00"); // 1500/100×1h

  // Método sem o campo exigido / bolo com duas bases: configuração inválida
  assert.throws(
    () =>
      computePricing({
        recipe,
        config: { indirectMethod: "percentual_producao" },
      }),
    /configuracao_invalida/,
  );
  assert.throws(
    () =>
      computePricing({
        recipe,
        config: {
          indirectMethod: "bolo_mensal",
          expectedMonthlyUnits: 100,
          expectedMonthlyHours: 10,
          monthlyIndirectTotal: 100,
        },
      }),
    /configuracao_invalida/,
  );
  // valor_hora sem tempos na ficha: incompleto sinalizado, não zero mudo
  const semTempo = computePricing({
    recipe: { ...recipe, prepMinutes: null, ovenMinutes: null },
    config: { indirectMethod: "valor_hora", indirectPerHour: 20 },
  });
  assert.equal(semTempo.isComplete, false);
  assert.deepEqual(semTempo.missingPricingInputs, ["minutos_producao"]);
});

test("utilidade por consumo × tarifa, água inclusa; modos exclusivos", () => {
  const node: RecipeCostNode = {
    recipeId: "utilidades",
    yieldQty: 10,
    yieldUnit: "un",
    waterLiters: 20,
    energyKwh: "2.5",
    gasKg: "0.4",
    sections: [{ kind: "massa", items: [ing("base", 10, "1")] }],
  };
  const r = computeRecipeCost(node, {
    pricingDefaults: {
      waterTariffPerLiter: "0.015",
      energyTariffPerKwh: "0.80",
      gasTariffPerKg: "7.50",
    },
  });
  assert.equal(r.waterCost.format(2), "0.30"); // 20 × 0,015
  assert.equal(r.energyCost.format(2), "2.00"); // 2,5 × 0,80
  assert.equal(r.gasCost.format(2), "3.00"); // 0,4 × 7,50
  assert.equal(r.directCost.format(2), "5.30");
  assert.equal(r.totalCost.format(2), "15.30");

  // Consumo sem tarifa: parcial sinalizado
  const semTarifa = computeRecipeCost(node, { pricingDefaults: {} });
  assert.equal(semTarifa.isComplete, false);
  assert.deepEqual(semTarifa.missingPricingInputs, [
    "tarifa_gas",
    "tarifa_energia",
    "tarifa_agua",
  ]);
  assert.equal(semTarifa.totalCost.format(2), "10.00");

  // Manual + consumo ao mesmo tempo é erro
  assert.throws(
    () =>
      computeRecipeCost(
        { ...node, waterCost: "0.30" },
        { pricingDefaults: { waterTariffPerLiter: "0.015" } },
      ),
    /utilidade_duplicada/,
  );
});

test("encargos e valor/hora padrão da empresa", () => {
  const node: RecipeCostNode = {
    recipeId: "mao-de-obra",
    yieldQty: 10,
    yieldUnit: "un",
    laborMinutes: 90,
    laborRate: null, // usa padrão da empresa
    sections: [{ kind: "massa", items: [ing("base", 10, "1")] }],
  };
  const r = computeRecipeCost(node, {
    pricingDefaults: { laborRateDefault: 20, laborChargesPct: 20 },
  });
  assert.equal(r.laborRateUsed?.format(2), "20.00");
  assert.equal(r.laborCostBase.format(2), "30.00"); // 1,5h × 20
  assert.equal(r.laborCost.format(2), "36.00"); // +20% encargos

  // Sem padrão e com minutos: incompleto sinalizado
  const semPadrao = computeRecipeCost(node);
  assert.equal(semPadrao.isComplete, false);
  assert.deepEqual(semPadrao.missingPricingInputs, ["valor_hora_mao_de_obra"]);
  assert.equal(semPadrao.laborCost.format(2), "0.00");

  // Legado: laborRate ausente continua 0 sem sinalizar (Fase 2)
  const legado = computeRecipeCost({ ...node, laborRate: undefined });
  assert.equal(legado.isComplete, true);
  assert.equal(legado.laborCost.format(2), "0.00");
});

test("componente sem cascatear indireto/taxa; perda da mãe sobre a linha", () => {
  const componente: RecipeCostNode = {
    recipeId: "brigadeiro",
    yieldQty: 400,
    yieldUnit: "g",
    laborMinutes: 60,
    laborRate: 10, // diretos do componente: 10,00
    sections: [{ kind: "massa", items: [ing("leite", 395, "0.02")] }], // 7,90
  };
  const mae: RecipeCostNode = {
    recipeId: "brownie-composto",
    yieldQty: 15,
    yieldUnit: "un",
    lossPct: 0,
    sections: [
      { kind: "massa", items: [ing("chocolate", 350, "0.045")] }, // 15,75
      {
        kind: "recheio",
        items: [
          {
            type: "receita",
            componentRecipeId: "brigadeiro",
            componentVersionId: "brigadeiro-v1",
            qty: 200,
            unit: "g",
            component: componente,
          },
        ],
      },
    ],
  };
  // Componente: (7,90 + 10,00) × 200/400 = 8,95 uma vez; produção = 24,70.
  // Indireto por unidade incide só nas 15 unidades da variação (não nas
  // 400 g do componente) e deduções incidem uma vez no preço final.
  const r = computePricing({
    recipe: mae,
    config: {
      indirectMethod: "valor_unidade",
      indirectPerUnit: 1,
      taxItems: [{ ratePct: 10 }],
    },
    markupPct: 100,
  });
  assert.equal(r.productionCost.format(2), "24.70");
  assert.equal(r.indirectCost.format(2), "15.00");
  assert.equal(r.fullCost.format(2), "39.70");
  assert.equal(r.suggestedPrice.format(6), "88.222222"); // 79,40/0,9
  assert.equal(r.atSuggested.profit.format(2), "39.70");

  // Perda da mãe (montagem) incide também sobre a linha do componente.
  const comPerda = computeRecipeCost({ ...mae, lossPct: 5 });
  assert.equal(comPerda.itemsCost.format(2), "24.70");
  assert.equal(comPerda.adjustedItemsCost.format(6), "26.000000");
});

test("escala da variação e unidades da variação", () => {
  const r = computePricing({
    recipe: brownieExemplo(),
    config: configExemplo,
    markupPct: 99,
    paymentMethod: { ratePct: 3, fixedFee: "0.50" },
    scaleFactor: 2, // variação = 2 lotes = 30 unidades
  });
  assert.equal(r.variantYieldQty.format(0), "30");
  assert.equal(r.productionCost.format(6), "93.937895");
  assert.equal(r.fullCost.format(6), "103.331684");
  // Indireto percentual é invariante à escala; unitário igual ao do lote.
  assert.equal(r.unitFullCost.format(6), "3.444389");
  // Taxa fixa é por venda da variação (não dobra com a escala).
  assert.equal(r.fixedFee.format(2), "0.50");
  assert.equal(r.suggestedUnitPrice.format(2), "7.55");

  // Indireto por unidade escala com as unidades da variação.
  const porUnidade = computePricing({
    recipe: brownieExemplo(),
    config: { indirectMethod: "valor_unidade", indirectPerUnit: "0.10" },
    scaleFactor: 2,
  });
  assert.equal(porUnidade.indirectCost.format(2), "3.00"); // 0,10 × 30

  // variantYieldQty explícito (variação rende diferente da ficha × escala)
  const explicito = computePricing({
    recipe: brownieLegado(99),
    config: null,
    variantYieldQty: 30,
  });
  assert.equal(explicito.unitFullCost.format(6), "1.389667");
});

test("arredondamentos §2.8: half-up, mínimo para cima, comercial recalcula", () => {
  assert.equal(roundMoneyHalfUp("2.675").format(2), "2.68");
  assert.equal(roundMoneyHalfUp("2.674").format(2), "2.67");
  assert.equal(ceilToCent("57.325101").format(2), "57.33");
  assert.equal(ceilToCent("57.320001").format(2), "57.33");
  assert.equal(ceilToCent("57.32").format(2), "57.32");
  assert.equal(commercialRound("113.53").format(2), "113.90");
  assert.equal(commercialRound("113.95").format(2), "113.99");
  assert.equal(commercialRound("113.90").format(2), "113.90");
  assert.equal(commercialRound("113.99").format(2), "113.99");
  assert.equal(commercialRound("114.00").format(2), "114.90");
  assert.equal(applyRoundingMode("10.001", "para_cima").format(2), "10.01");

  // Modo comercial na configuração: sugerido arredondado + indicadores dele
  const r = computePricing({
    recipe: brownieExemplo(),
    config: { ...configExemplo, roundingMode: "comercial" },
    markupPct: 99,
    paymentMethod: { ratePct: 3, fixedFee: "0.50" },
  });
  assert.equal(r.suggestedPrice.format(2), "113.53"); // exato preservado
  assert.equal(r.suggestedRoundedPrice.format(2), "113.90");
  assert.ok(
    r.atSuggestedRounded.profit.cmp(r.atSuggested.profit) > 0,
    "indicadores recalculados sobre o preço arredondado",
  );
  // Preço confirmado pelo usuário recalcula indicadores (applied)
  const confirmado = computePricing({
    recipe: brownieExemplo(),
    config: configExemplo,
    markupPct: 99,
    paymentMethod: { ratePct: 3, fixedFee: "0.50" },
    appliedPrice: "120.00",
  });
  assert.equal(confirmado.applied?.price.format(2), "120.00");
  assert.ok(confirmado.applied!.realizedMarkupPct!.cmp(99) > 0);
});

test("deduções >= 100% e percentuais inválidos são erro", () => {
  assert.throws(
    () =>
      computePricing({
        recipe: brownieLegado(99),
        config: {
          indirectMethod: "percentual_producao",
          indirectPct: 0,
          taxItems: [{ ratePct: 60 }],
          commissionItems: [{ ratePct: 40 }],
        },
      }),
    /deducoes_invalidas/,
  );
  assert.throws(
    () =>
      computePricing({
        recipe: brownieLegado(99),
        config: {
          indirectMethod: "percentual_producao",
          indirectPct: 0,
          taxItems: [{ ratePct: -1 }],
        },
      }),
    /deducao_invalida/,
  );
  assert.throws(() => resolveMarkupPct({ markupPct: 501 }), /porcentagem_fora_da_faixa/);
  assert.throws(() => resolveMarkupPct({ markupPct: -1 }), /porcentagem_fora_da_faixa/);
});

test("hierarquia do markup: simulador > variação > ficha > padrão", () => {
  assert.equal(
    resolveMarkupPct({
      markupPct: 10,
      variantTargetMarkupPct: 20,
      recipeMarkupPct: 30,
      defaultMarkupPct: 40,
    }).format(0),
    "10",
  );
  assert.equal(
    resolveMarkupPct({
      variantTargetMarkupPct: 20,
      recipeMarkupPct: 30,
      defaultMarkupPct: 40,
    }).format(0),
    "20",
  );
  assert.equal(
    resolveMarkupPct({ recipeMarkupPct: 30, defaultMarkupPct: 40 }).format(0),
    "30",
  );
  assert.equal(resolveMarkupPct({ defaultMarkupPct: 40 }).format(0), "40");
  assert.equal(resolveMarkupPct({}).format(0), "0");
});

test("custo incompleto bloqueia oficial, simulação parcial sinalizada", () => {
  const recipe: RecipeCostNode = {
    recipeId: "incompleta",
    yieldQty: 10,
    yieldUnit: "un",
    sections: [
      {
        kind: "massa",
        items: [ing("conhecido", 100, "0.10"), ing("sem-preco", 50, null)],
      },
    ],
  };
  const r = computePricing({
    recipe,
    config: { indirectMethod: "percentual_producao", indirectPct: 10 },
    markupPct: 100,
  });
  assert.equal(r.isComplete, false);
  assert.equal(r.canApplyPrice, false);
  assert.deepEqual(r.missingIngredientIds, ["sem-preco"]);
  assert.ok(r.alerts.includes("custo_incompleto"));
  assert.equal(r.productionCost.format(2), "10.00"); // parcial conhecido
});

test("custo zero e preço ausente/zero sem divisão por zero", () => {
  const recipe: RecipeCostNode = {
    recipeId: "zerada",
    yieldQty: 10,
    yieldUnit: "un",
    sections: [{ kind: "massa", items: [ing("gratis", 100, "0")] }],
  };
  const r = computePricing({
    recipe,
    config: {
      indirectMethod: "percentual_producao",
      indirectPct: 0,
      taxItems: [{ ratePct: 10 }],
    },
    markupPct: 99,
    paymentMethod: { ratePct: 0, fixedFee: "0.50" },
    currentPrice: 0,
  });
  assert.equal(r.fullCost.format(2), "0.00");
  assert.equal(r.suggestedPrice.format(6), "0.555556"); // só cobre a fixa
  assert.equal(r.atSuggested.realizedMarkupPct, null); // indefinido, "—"
  assert.equal(r.current?.profitMarginPct, null);
  assert.equal(r.current?.contributionMarginPct, null);
  assert.ok(r.alerts.includes("custo_zero"));
  assert.ok(r.alerts.includes("sem_preco"));
  assert.ok(!r.alerts.includes("abaixo_do_custo"));
  assert.equal(r.canApplyPrice, false);

  const semPreco = computePricing({ recipe, config: null });
  assert.equal(semPreco.current, null);
  assert.ok(semPreco.alerts.includes("sem_preco"));
});

test("taxa fixa rateada pelas unidades esperadas por venda", () => {
  const r = computePricing({
    recipe: brownieLegado(0),
    config: { indirectMethod: "percentual_producao", indirectPct: 0 },
    paymentMethod: { ratePct: 0, fixedFee: "1.00" },
    expectedUnitsPerSale: 2,
  });
  assert.equal(r.fixedFee.format(2), "0.50");
  assert.equal(r.minimumPrice.format(2), "42.19"); // 41,69 + 0,50
});

test("decimal exato: nenhum float em dinheiro/percentual", () => {
  const r = computePricing({
    recipe: {
      recipeId: "decimos",
      yieldQty: 3,
      yieldUnit: "un",
      sections: [
        {
          kind: "massa",
          items: [ing("a", 1, "0.1"), ing("b", 1, "0.2")],
        },
      ],
    },
    config: null,
    markupPct: "33.33",
  });
  assert.equal(r.productionCost.toString(), "0.3");
  assert.ok(r.suggestedPrice instanceof Dec);
});
