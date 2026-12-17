/**
 * Domínio de compras (Fase 4 etapa 2, plano §2.6/§3.4): totais do
 * pedido e rateio de frete/desconto/outros custos do recebimento,
 * proporcional ao valor dos itens aceitos, em decimal exato.
 *
 * O rateio é gravado linha a linha e a soma das parcelas confere
 * centavo a centavo (6 casas) com o custo da entrega: cada parcela é
 * arredondada half-up em 6 casas e a última linha absorve o resíduo.
 * Quantidade recusada não entra no valor nem no rateio. Se todos os
 * itens aceitos têm valor zero (doação/amostra com frete), o rateio
 * cai para a quantidade na unidade base; sem quantidade, divide igual.
 */
import { Dec, type DecimalInput } from "@/lib/domain/decimal";

export interface PurchaseTotals {
  subtotal: Dec;
  freight: Dec;
  discount: Dec;
  otherCosts: Dec;
  total: Dec;
}

/** Total = itens + frete + outros − desconto; nunca negativo. */
export function purchaseTotals(
  lineTotals: DecimalInput[],
  costs: { freight?: DecimalInput; discount?: DecimalInput;
           otherCosts?: DecimalInput },
): PurchaseTotals {
  const subtotal = lineTotals.reduce<Dec>(
    (sum, v) => sum.add(v), Dec.zero());
  const freight = Dec.from(costs.freight ?? 0);
  const discount = Dec.from(costs.discount ?? 0);
  const otherCosts = Dec.from(costs.otherCosts ?? 0);
  for (const [label, value] of [["frete", freight],
      ["desconto", discount], ["outros custos", otherCosts]] as const) {
    if (value.isNegative()) throw new Error(`custo_negativo:${label}`);
  }
  const total = subtotal.add(freight).add(otherCosts).sub(discount);
  if (total.isNegative()) throw new Error("desconto_maior_que_total");
  return { subtotal, freight, discount, otherCosts, total };
}

export interface AllocationLineInput {
  /** Valor dos itens aceitos (aceita × preço real), sem rateio. */
  goodsAmount: DecimalInput;
  /** Quantidade aceita na unidade base (peso reserva do rateio). */
  qtyBase?: DecimalInput;
}

export interface AllocationLine {
  goodsAmount: Dec;
  allocatedFreight: Dec;
  allocatedDiscount: Dec;
  allocatedOtherCosts: Dec;
  /** goods + frete + outros − desconto da linha (custo de aquisição). */
  acquisitionTotal: Dec;
}

function allocateProportional(
  weights: Dec[], amount: Dec,
): Dec[] {
  if (weights.length === 0) return [];
  if (amount.isZero()) return weights.map(() => Dec.zero());
  const totalWeight = weights.reduce((s, w) => s.add(w), Dec.zero());
  const shares = weights.map((w, index) => {
    if (index === weights.length - 1) return null;
    const raw = totalWeight.isPositive()
      ? amount.mul(w).div(totalWeight)
      : amount.div(weights.length);
    return Dec.from(raw.format(6));
  });
  const allocated = shares.reduce<Dec>(
    (s, v) => (v === null ? s : s.add(v)), Dec.zero());
  shares[shares.length - 1] = amount.sub(allocated);
  return shares as Dec[];
}

/**
 * Rateia frete, desconto e outros custos entre as linhas aceitas.
 * Linhas só com recusa (valor e quantidade zero) recebem zero quando
 * há peso nas demais. Desconto maior que itens+frete+outros é erro.
 */
export function allocatePurchaseCosts(
  lines: AllocationLineInput[],
  costs: { freight?: DecimalInput; discount?: DecimalInput;
           otherCosts?: DecimalInput },
): { lines: AllocationLine[]; totals: PurchaseTotals } {
  const goods = lines.map((l) => Dec.from(l.goodsAmount));
  const totals = purchaseTotals(goods, costs);
  const goodsWeight = goods.reduce((s, v) => s.add(v), Dec.zero());
  const qtyWeights = lines.map((l) => Dec.from(l.qtyBase ?? 0));
  const qtyWeight = qtyWeights.reduce((s, v) => s.add(v), Dec.zero());
  const weights = goodsWeight.isPositive() ? goods
    : qtyWeight.isPositive() ? qtyWeights
    : lines.map(() => Dec.one());
  const freightShares = allocateProportional(weights, totals.freight);
  const discountShares = allocateProportional(weights, totals.discount);
  const otherShares = allocateProportional(weights, totals.otherCosts);
  const allocated = lines.map((_, index) => {
    const acquisitionTotal = goods[index]
      .add(freightShares[index])
      .add(otherShares[index])
      .sub(discountShares[index]);
    if (acquisitionTotal.isNegative())
      throw new Error("desconto_maior_que_total");
    return {
      goodsAmount: goods[index],
      allocatedFreight: freightShares[index],
      allocatedDiscount: discountShares[index],
      allocatedOtherCosts: otherShares[index],
      acquisitionTotal,
    };
  });
  return { lines: allocated, totals };
}

/** Status do pedido a partir das quantidades conferidas dos itens. */
export function purchaseOrderStatusFromQuantities(
  items: { orderedQty: DecimalInput; receivedQty: DecimalInput;
           cancelledQty: DecimalInput }[],
  currentStatus: string,
): string {
  if (currentStatus === "cancelado" || currentStatus === "rascunho")
    return currentStatus;
  const ordered = items.reduce<Dec>(
    (s, i) => s.add(i.orderedQty), Dec.zero());
  const received = items.reduce<Dec>(
    (s, i) => s.add(i.receivedQty), Dec.zero());
  const cancelled = items.reduce<Dec>(
    (s, i) => s.add(i.cancelledQty), Dec.zero());
  if (received.isPositive()
    && received.add(cancelled).cmp(ordered) >= 0) return "recebido";
  if (received.isPositive()) return "parcialmente_recebido";
  // Sem nada recebido (ex.: estorno total): volta a confirmado/enviado.
  return currentStatus === "enviado" ? "enviado" : "confirmado";
}
