/**
 * Motor de precificação profissional (Fase 3) — função pura, decimal exato
 * (Dec), sem float para dinheiro/percentual. Plano §2:
 *
 * - Custo de produção da ficha (recipe-cost): itens ajustados por perdas
 *   (divisão) + embalagem/gás/energia/água + mão de obra com encargos.
 * - Custo completo = produção + indiretos alocados (4 métodos). É a BASE do
 *   markup: o % do controle é lucro sobre o custo completo (0–500%).
 * - Impostos, taxa percentual de pagamento e comissões incidem sobre o
 *   PREÇO BRUTO: entram por gross-up (divisão por 1 − d), nunca somados
 *   sobre o custo. Taxa fixa entra no numerador, uma vez, fora do custo.
 * - preço mínimo = (custo completo + F) ÷ (1 − d)            [lucro = 0]
 *   preço sugerido = (custo completo × (1+m/100) + F) ÷ (1−d)
 * - Componente entra pelo custo de produção dele; indiretos, deduções e
 *   lucro são aplicados uma única vez, na variação final (sem cascata).
 * - Sem configuração ativa (config null) nada é inventado: premissas zero,
 *   alerta 'sem_configuracao' e aplicação oficial bloqueada — reproduz o
 *   comportamento da Fase 2 (só custo da ficha).
 * - Custo incompleto (ingrediente sem preço, tarifa/valor-hora faltante)
 *   calcula o parcial conhecido, sinaliza e bloqueia aplicar preço oficial.
 * - Deduções percentuais somando >= 100% => Error('deducoes_invalidas').
 * - Arredondamento (§2.8): interno exato; exibição half-up 2 casas
 *   (Dec.format(2)); mínimo aplicável para cima no centavo; sugerido mostra
 *   exato e arredondado pelo modo da configuração, com indicadores
 *   recalculados sobre o preço arredondado/confirmado.
 */
import { Dec, type DecimalInput } from "./decimal";
import {
  computeRecipeCost,
  type RecipeCostNode,
  type RecipeCostResult,
} from "./recipe-cost";

export type { DecimalInput } from "./decimal";

export type IndirectMethod =
  | "percentual_producao"
  | "valor_unidade"
  | "valor_hora"
  | "bolo_mensal";
export type RoundingMode = "half_up" | "para_cima" | "comercial";

export interface PricingDeductionItem {
  name?: string;
  /** % sobre o preço bruto. */
  ratePct: DecimalInput;
  isActive?: boolean;
}

export interface PricingIndirectItem {
  name?: string;
  /** Despesa indireta mensal em R$ (método bolo_mensal). */
  monthlyAmount: DecimalInput;
  isActive?: boolean;
}

export interface PaymentMethodInput {
  name?: string;
  /** Taxa % sobre o preço bruto. */
  ratePct: DecimalInput;
  /** Taxa fixa em R$ por transação. */
  fixedFee?: DecimalInput;
}

/** Configuração ativa da empresa (pricing_settings + itens), já resolvida. */
export interface PricingConfigInput {
  defaultMarkupPct?: DecimalInput | null;
  defaultLossPct?: DecimalInput | null;
  laborRateDefault?: DecimalInput | null;
  laborChargesPct?: DecimalInput | null;
  energyTariffPerKwh?: DecimalInput | null;
  gasTariffPerKg?: DecimalInput | null;
  waterTariffPerLiter?: DecimalInput | null;
  indirectMethod: IndirectMethod;
  indirectPct?: DecimalInput | null;
  indirectPerUnit?: DecimalInput | null;
  indirectPerHour?: DecimalInput | null;
  expectedMonthlyUnits?: DecimalInput | null;
  expectedMonthlyHours?: DecimalInput | null;
  /** Itens despesa_indireta ativos (bolo_mensal); ou monthlyIndirectTotal. */
  indirectItems?: PricingIndirectItem[];
  monthlyIndirectTotal?: DecimalInput | null;
  taxItems?: PricingDeductionItem[];
  commissionItems?: PricingDeductionItem[];
  roundingMode?: RoundingMode;
}

export interface PricingEngineInput {
  /** Ficha (lote) já montada com custos vigentes dos ingredientes. */
  recipe: RecipeCostNode;
  /** null/ausente = sem configuração ativa (premissas zero, rotulado). */
  config?: PricingConfigInput | null;
  /** Markup desejado do simulador; hierarquia em resolveMarkupPct. */
  markupPct?: DecimalInput | null;
  /** Meta da variação (product_variants.target_markup_pct). */
  variantTargetMarkupPct?: DecimalInput | null;
  /** Método de pagamento escolhido (item taxa_pagamento). */
  paymentMethod?: PaymentMethodInput | null;
  /**
   * Unidades esperadas por transação p/ ratear a taxa fixa
   * (fixedFee ÷ expectedUnitsPerSale). Padrão 1 (taxa por venda da variação).
   */
  expectedUnitsPerSale?: DecimalInput;
  /** Escala da variação sobre a ficha (product_variant_recipes.scale_factor). */
  scaleFactor?: DecimalInput;
  /** Unidades vendáveis da variação; padrão: rendimento da ficha × escala. */
  variantYieldQty?: DecimalInput | null;
  /** Minutos de produção do lote; padrão: prep+oven da ficha. */
  productionMinutes?: DecimalInput | null;
  /** Preço vigente da variação (price_override); null = sem preço. */
  currentPrice?: DecimalInput | null;
  /** Preço confirmado p/ aplicar; indicadores recalculados sobre ele. */
  appliedPrice?: DecimalInput | null;
}

export interface PriceIndicators {
  price: Dec;
  unitPrice: Dec | null;
  taxAmount: Dec;
  paymentFeeAmount: Dec;
  commissionAmount: Dec;
  fixedFee: Dec;
  /** Soma das deduções sobre a venda (percentuais + fixa). */
  deductionsTotal: Dec;
  /** Preço − deduções − custo de produção (variável). */
  contributionMargin: Dec;
  contributionMarginPct: Dec | null;
  /** Contribuição − indiretos alocados. */
  profit: Dec;
  profitMarginPct: Dec | null;
  /** Lucro ÷ custo completo × 100; null se custo completo zero. */
  realizedMarkupPct: Dec | null;
}

export type PricingAlertCode =
  | "sem_configuracao"
  | "custo_incompleto"
  | "custo_zero"
  | "sem_preco"
  | "abaixo_do_custo"
  | "abaixo_da_meta";

export interface PricingResult {
  isComplete: boolean;
  hasConfig: boolean;
  /** Aplicar preço oficial exige completo + configuração + custo > 0. */
  canApplyPrice: boolean;
  missingIngredientIds: string[];
  missingPricingInputs: string[];
  alerts: PricingAlertCode[];
  markupPct: Dec;
  scaleFactor: Dec;
  variantYieldQty: Dec;
  productionMinutes: Dec | null;
  /** Custo da ficha no lote (antes da escala). */
  recipeCost: RecipeCostResult;
  // Custos da VARIAÇÃO (ficha × escala; indiretos já na escala da variação)
  itemsCost: Dec;
  lossCost: Dec;
  adjustedItemsCost: Dec;
  directCost: Dec;
  productionCost: Dec;
  indirectMethod: IndirectMethod | null;
  indirectCost: Dec;
  /** Bolo mensal somado (só bolo_mensal); null nos demais métodos. */
  monthlyIndirectTotal: Dec | null;
  fullCost: Dec;
  unitProductionCost: Dec;
  unitFullCost: Dec;
  // Deduções sobre o preço bruto
  taxPct: Dec;
  paymentFeePct: Dec;
  commissionPct: Dec;
  totalDeductionPct: Dec;
  /** Taxa fixa já rateada para a venda da variação. */
  fixedFee: Dec;
  // Preços da variação
  desiredProfit: Dec;
  minimumPrice: Dec;
  minimumUnitPrice: Dec;
  /** Mínimo aplicável: para cima no centavo (§2.8). */
  minimumApplicablePrice: Dec;
  suggestedPrice: Dec;
  suggestedUnitPrice: Dec;
  /** Sugerido arredondado pelo modo da configuração (padrão half-up). */
  suggestedRoundedPrice: Dec;
  roundingMode: RoundingMode;
  atMinimum: PriceIndicators;
  atSuggested: PriceIndicators;
  atSuggestedRounded: PriceIndicators;
  /** Indicadores do preço vigente; null se currentPrice ausente. */
  current: PriceIndicators | null;
  /** Indicadores do preço confirmado; null se appliedPrice ausente. */
  applied: PriceIndicators | null;
}

const ZERO = () => Dec.zero();

function nonNegative(
  value: DecimalInput | null | undefined,
  error: string,
): Dec {
  if (value === null || value === undefined) return ZERO();
  const d = Dec.from(value);
  if (d.isNegative()) throw new Error(error);
  return d;
}

function sumActiveRates(
  items: PricingDeductionItem[] | undefined,
): Dec {
  let total = ZERO();
  for (const item of items ?? []) {
    if (item.isActive === false) continue;
    total = total.add(nonNegative(item.ratePct, "deducao_invalida"));
  }
  return total;
}

/** Hierarquia do markup: simulador > variação > ficha > padrão da empresa. */
export function resolveMarkupPct(input: {
  markupPct?: DecimalInput | null;
  variantTargetMarkupPct?: DecimalInput | null;
  recipeMarkupPct?: DecimalInput | null;
  defaultMarkupPct?: DecimalInput | null;
}): Dec {
  const raw =
    input.markupPct ??
    input.variantTargetMarkupPct ??
    input.recipeMarkupPct ??
    input.defaultMarkupPct ??
    0;
  const markup = Dec.from(raw);
  if (markup.isNegative() || markup.cmp(500) > 0) {
    throw new Error("porcentagem_fora_da_faixa");
  }
  return markup;
}

/** Half-up em 2 casas como Dec exato (exibição/aplicação padrão). */
export function roundMoneyHalfUp(value: DecimalInput): Dec {
  return Dec.from(Dec.from(value).format(2));
}

/** Para cima no centavo (preço mínimo aplicável). */
export function ceilToCent(value: DecimalInput): Dec {
  const v = Dec.from(value);
  // cents = ceil(num*100/den), com divisão BigInt truncando p/ zero.
  const scaled = v.num * 100n;
  let cents = scaled / v.den;
  if (scaled % v.den !== 0n && scaled > 0n) cents += 1n;
  return Dec.from(cents.toString()).div(100);
}

/**
 * Arredondamento comercial opcional: menor valor >= preço terminando em
 * ,90 ou ,99 (nunca automático nem silencioso — só quando escolhido).
 */
export function commercialRound(value: DecimalInput): Dec {
  const v = Dec.from(value);
  if (v.isNegative()) throw new Error("preco_invalido");
  const ceil = ceilToCent(v);
  const cents = ceil.mul(100);
  // Trabalha em centavos inteiros exatos.
  const totalCents = BigInt(cents.format(0));
  const frac = totalCents % 100n;
  const base = totalCents - frac;
  let target: bigint;
  if (frac <= 90n) target = base + 90n;
  else if (frac <= 99n) target = base + 99n;
  else target = base + 190n;
  // Preço exato já comercial (ex.: 10,90) permanece.
  if (v.equals(ceil) && (frac === 90n || frac === 99n)) return v;
  return Dec.from(target.toString()).div(100);
}

export function applyRoundingMode(
  value: DecimalInput,
  mode: RoundingMode,
): Dec {
  if (mode === "para_cima") return ceilToCent(value);
  if (mode === "comercial") return commercialRound(value);
  return roundMoneyHalfUp(value);
}

export interface PriceIndicatorsInput {
  price: DecimalInput;
  productionCost: DecimalInput;
  indirectCost: DecimalInput;
  fullCost: DecimalInput;
  taxPct?: DecimalInput;
  paymentFeePct?: DecimalInput;
  commissionPct?: DecimalInput;
  fixedFee?: DecimalInput;
  variantYieldQty?: DecimalInput | null;
}

/** Indicadores de qualquer preço (atual, simulado ou aplicado) — plano §2.5. */
export function computePriceIndicators(
  input: PriceIndicatorsInput,
): PriceIndicators {
  const price = Dec.from(input.price);
  if (price.isNegative()) throw new Error("preco_invalido");
  const productionCost = Dec.from(input.productionCost);
  const indirectCost = Dec.from(input.indirectCost);
  const fullCost = Dec.from(input.fullCost);
  const taxAmount = price.mul(nonNegative(input.taxPct, "deducao_invalida")).div(100);
  const paymentFeeAmount = price
    .mul(nonNegative(input.paymentFeePct, "deducao_invalida"))
    .div(100);
  const commissionAmount = price
    .mul(nonNegative(input.commissionPct, "deducao_invalida"))
    .div(100);
  const fixedFee = nonNegative(input.fixedFee, "deducao_invalida");
  const deductionsTotal = taxAmount
    .add(paymentFeeAmount)
    .add(commissionAmount)
    .add(fixedFee);
  const contributionMargin = price.sub(deductionsTotal).sub(productionCost);
  const profit = contributionMargin.sub(indirectCost);
  const pctOfPrice = (v: Dec): Dec | null =>
    price.isPositive() ? v.div(price).mul(100) : null;
  const yieldQty =
    input.variantYieldQty === null || input.variantYieldQty === undefined
      ? null
      : Dec.from(input.variantYieldQty);
  return {
    price,
    unitPrice:
      yieldQty !== null && yieldQty.isPositive() ? price.div(yieldQty) : null,
    taxAmount,
    paymentFeeAmount,
    commissionAmount,
    fixedFee,
    deductionsTotal,
    contributionMargin,
    contributionMarginPct: pctOfPrice(contributionMargin),
    profit,
    profitMarginPct: pctOfPrice(profit),
    realizedMarkupPct: fullCost.isPositive()
      ? profit.div(fullCost).mul(100)
      : null,
  };
}

export function computePricing(input: PricingEngineInput): PricingResult {
  const config = input.config ?? null;
  const hasConfig = config !== null;

  const markupPct = resolveMarkupPct({
    markupPct: input.markupPct,
    variantTargetMarkupPct: input.variantTargetMarkupPct,
    recipeMarkupPct: input.recipe.markupPct ?? null,
    defaultMarkupPct: config?.defaultMarkupPct ?? null,
  });

  const scaleFactor =
    input.scaleFactor === undefined ? Dec.one() : Dec.from(input.scaleFactor);
  if (!scaleFactor.isPositive()) throw new Error("escala_invalida");

  const recipeCost = computeRecipeCost(input.recipe, {
    pricingDefaults: config
      ? {
          defaultLossPct: config.defaultLossPct ?? null,
          laborRateDefault: config.laborRateDefault ?? null,
          laborChargesPct: config.laborChargesPct ?? null,
          energyTariffPerKwh: config.energyTariffPerKwh ?? null,
          gasTariffPerKg: config.gasTariffPerKg ?? null,
          waterTariffPerLiter: config.waterTariffPerLiter ?? null,
        }
      : null,
  });

  const variantYieldQty =
    input.variantYieldQty === null || input.variantYieldQty === undefined
      ? recipeCost.yieldQty.mul(scaleFactor)
      : Dec.from(input.variantYieldQty);
  if (!variantYieldQty.isPositive()) throw new Error("rendimento_invalido");

  const productionMinutes =
    input.productionMinutes === null || input.productionMinutes === undefined
      ? recipeCost.productionMinutes
      : nonNegative(input.productionMinutes, "custo_invalido");
  const scaledMinutes =
    productionMinutes === null ? null : productionMinutes.mul(scaleFactor);

  const itemsCost = recipeCost.itemsCost.mul(scaleFactor);
  const lossCost = recipeCost.lossCost.mul(scaleFactor);
  const adjustedItemsCost = recipeCost.adjustedItemsCost.mul(scaleFactor);
  const directCost = recipeCost.directCost.mul(scaleFactor);
  const productionCost = recipeCost.totalCost.mul(scaleFactor);

  const missingPricingInputs = [...recipeCost.missingPricingInputs];
  const addMissing = (code: string) => {
    if (!missingPricingInputs.includes(code)) missingPricingInputs.push(code);
  };

  // ---------------------------------------------------------- indiretos
  let indirectCost = ZERO();
  let monthlyIndirectTotal: Dec | null = null;
  const indirectMethod = config?.indirectMethod ?? null;
  if (config) {
    if (config.indirectMethod === "percentual_producao") {
      if (config.indirectPct === null || config.indirectPct === undefined) {
        throw new Error("configuracao_invalida");
      }
      indirectCost = productionCost
        .mul(nonNegative(config.indirectPct, "configuracao_invalida"))
        .div(100);
    } else if (config.indirectMethod === "valor_unidade") {
      if (
        config.indirectPerUnit === null ||
        config.indirectPerUnit === undefined
      ) {
        throw new Error("configuracao_invalida");
      }
      indirectCost = nonNegative(
        config.indirectPerUnit,
        "configuracao_invalida",
      ).mul(variantYieldQty);
    } else if (config.indirectMethod === "valor_hora") {
      if (
        config.indirectPerHour === null ||
        config.indirectPerHour === undefined
      ) {
        throw new Error("configuracao_invalida");
      }
      if (scaledMinutes === null) {
        addMissing("minutos_producao");
      } else {
        indirectCost = nonNegative(
          config.indirectPerHour,
          "configuracao_invalida",
        )
          .mul(scaledMinutes)
          .div(60);
      }
    } else if (config.indirectMethod === "bolo_mensal") {
      monthlyIndirectTotal =
        config.monthlyIndirectTotal !== null &&
        config.monthlyIndirectTotal !== undefined
          ? nonNegative(config.monthlyIndirectTotal, "configuracao_invalida")
          : (config.indirectItems ?? [])
              .filter((i) => i.isActive !== false)
              .reduce(
                (acc, i) =>
                  acc.add(
                    nonNegative(i.monthlyAmount, "configuracao_invalida"),
                  ),
                ZERO(),
              );
      const units = config.expectedMonthlyUnits ?? null;
      const hours = config.expectedMonthlyHours ?? null;
      if ((units === null) === (hours === null)) {
        throw new Error("configuracao_invalida");
      }
      if (units !== null) {
        const expected = Dec.from(units);
        if (!expected.isPositive()) throw new Error("configuracao_invalida");
        indirectCost = monthlyIndirectTotal
          .div(expected)
          .mul(variantYieldQty);
      } else if (scaledMinutes === null) {
        addMissing("minutos_producao");
      } else {
        const expected = Dec.from(hours as DecimalInput);
        if (!expected.isPositive()) throw new Error("configuracao_invalida");
        indirectCost = monthlyIndirectTotal
          .div(expected)
          .mul(scaledMinutes)
          .div(60);
      }
    } else {
      throw new Error("configuracao_invalida");
    }
  }

  const fullCost = productionCost.add(indirectCost);

  // ---------------------------------------------------------- deduções
  const taxPct = config ? sumActiveRates(config.taxItems) : ZERO();
  const commissionPct = config ? sumActiveRates(config.commissionItems) : ZERO();
  const paymentFeePct = input.paymentMethod
    ? nonNegative(input.paymentMethod.ratePct, "deducao_invalida")
    : ZERO();
  const unitsPerSale =
    input.expectedUnitsPerSale === undefined
      ? Dec.one()
      : Dec.from(input.expectedUnitsPerSale);
  if (!unitsPerSale.isPositive()) throw new Error("deducao_invalida");
  const fixedFee = input.paymentMethod
    ? nonNegative(input.paymentMethod.fixedFee, "deducao_invalida").div(
        unitsPerSale,
      )
    : ZERO();
  const totalDeductionPct = taxPct.add(paymentFeePct).add(commissionPct);
  if (totalDeductionPct.cmp(100) >= 0) {
    throw new Error("deducoes_invalidas");
  }
  const grossUpDivisor = Dec.one().sub(totalDeductionPct.div(100));

  // ------------------------------------------------------------- preços
  const desiredProfit = fullCost.mul(markupPct).div(100);
  const minimumPrice = fullCost.add(fixedFee).div(grossUpDivisor);
  const suggestedPrice = fullCost
    .add(desiredProfit)
    .add(fixedFee)
    .div(grossUpDivisor);
  const roundingMode: RoundingMode = config?.roundingMode ?? "half_up";
  const suggestedRoundedPrice = applyRoundingMode(suggestedPrice, roundingMode);
  const minimumApplicablePrice = ceilToCent(minimumPrice);

  const indicators = (price: Dec): PriceIndicators =>
    computePriceIndicators({
      price,
      productionCost,
      indirectCost,
      fullCost,
      taxPct,
      paymentFeePct,
      commissionPct,
      fixedFee,
      variantYieldQty,
    });

  const currentPrice =
    input.currentPrice === null || input.currentPrice === undefined
      ? null
      : Dec.from(input.currentPrice);
  if (currentPrice !== null && currentPrice.isNegative()) {
    throw new Error("preco_invalido");
  }
  const appliedPrice =
    input.appliedPrice === null || input.appliedPrice === undefined
      ? null
      : Dec.from(input.appliedPrice);
  if (appliedPrice !== null && appliedPrice.isNegative()) {
    throw new Error("preco_invalido");
  }
  const current = currentPrice === null ? null : indicators(currentPrice);
  const applied = appliedPrice === null ? null : indicators(appliedPrice);

  const isComplete =
    recipeCost.missingIngredientIds.length === 0 &&
    missingPricingInputs.length === 0;

  const alerts: PricingAlertCode[] = [];
  if (!hasConfig) alerts.push("sem_configuracao");
  if (!isComplete) alerts.push("custo_incompleto");
  if (fullCost.isZero()) alerts.push("custo_zero");
  if (currentPrice === null || currentPrice.isZero()) {
    alerts.push("sem_preco");
  } else {
    if (currentPrice.cmp(minimumPrice) < 0) alerts.push("abaixo_do_custo");
    if (
      current?.realizedMarkupPct !== null &&
      current?.realizedMarkupPct !== undefined &&
      current.realizedMarkupPct.cmp(markupPct) < 0
    ) {
      alerts.push("abaixo_da_meta");
    }
  }

  return {
    isComplete,
    hasConfig,
    canApplyPrice: isComplete && hasConfig && fullCost.isPositive(),
    missingIngredientIds: recipeCost.missingIngredientIds,
    missingPricingInputs,
    alerts,
    markupPct,
    scaleFactor,
    variantYieldQty,
    productionMinutes,
    recipeCost,
    itemsCost,
    lossCost,
    adjustedItemsCost,
    directCost,
    productionCost,
    indirectMethod,
    indirectCost,
    monthlyIndirectTotal,
    fullCost,
    unitProductionCost: productionCost.div(variantYieldQty),
    unitFullCost: fullCost.div(variantYieldQty),
    taxPct,
    paymentFeePct,
    commissionPct,
    totalDeductionPct,
    fixedFee,
    desiredProfit,
    minimumPrice,
    minimumUnitPrice: minimumPrice.div(variantYieldQty),
    minimumApplicablePrice,
    suggestedPrice,
    suggestedUnitPrice: suggestedPrice.div(variantYieldQty),
    suggestedRoundedPrice,
    roundingMode,
    atMinimum: indicators(minimumPrice),
    atSuggested: indicators(suggestedPrice),
    atSuggestedRounded: indicators(suggestedRoundedPrice),
    current,
    applied,
  };
}
