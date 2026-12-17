/**
 * Domínio das integrações financeiras (Fase 7, etapa 2; plano
 * fase7 §3.1–§3.2, §3.8).
 *
 * Regras puras, em centavos inteiros, que o repositório de
 * integração aplica na mesma transação do fato operacional:
 *
 * - Sinal/saldo/parcial é caixa + adiantamento de cliente até a
 *   entrega; receita (produtos líquidos de desconto + taxa de
 *   entrega) só nasce na entrega, convertendo o adiantamento.
 * - Cartão com taxa real informada: caixa líquido = bruto − taxa,
 *   despesa de taxa separada; sem taxa informada, nada é presumido.
 * - Recebimento de compra é título a pagar contra estoque (ativo),
 *   nunca despesa; custo nasce em perda/CMV, uma única vez.
 * - Custo de estoque (precisão maior) converte para centavos uma
 *   única vez, half-up (meio para longe de zero), regra registrada
 *   no payload do evento de integração.
 * - Perda de produção é reconciliada por alvo acumulado da alocação:
 *   custo de material consumido × perdida/(boa+perdida), mais o
 *   material extra de perda de material já baixado; ajuste é posting
 *   de diferença, nunca reescrita.
 */
import { Dec } from "@/lib/domain/decimal";

/** Converte valor de precisão maior para centavos, half-up. */
export function roundedCents(value: number | string | Dec): number {
  const cents = Dec.from(value as any).mul(100).format(0);
  const n = Number(cents);
  if (!Number.isSafeInteger(n)) {
    throw new Error("valor_fora_da_faixa");
  }
  return n;
}

export interface OrderRevenueSplit {
  productsCents: number;
  deliveryFeeCents: number;
  totalCents: number;
}

/**
 * Receita da entrega: produtos líquidos dos descontos congelados
 * (subtotal − desconto de item − desconto do documento) + taxa de
 * entrega. Fecha com o total do documento em centavos.
 */
export function splitOrderRevenue(input: {
  subtotalCents: number;
  itemDiscountCents: number;
  orderDiscountCents: number;
  deliveryFeeCents: number;
  totalCents: number;
}): OrderRevenueSplit {
  const productsCents = input.subtotalCents
    - input.itemDiscountCents - input.orderDiscountCents;
  if (productsCents < 0 || input.deliveryFeeCents < 0
    || productsCents + input.deliveryFeeCents !== input.totalCents) {
    throw new Error("receita_nao_fecha_com_total");
  }
  return {
    productsCents,
    deliveryFeeCents: input.deliveryFeeCents,
    totalCents: input.totalCents,
  };
}

/** Líquido do cartão com taxa real; taxa ausente não vira percentual. */
export function cardNetCents(
  grossCents: number, feeCents: number | null,
): { netCents: number; feeCents: number } {
  if (feeCents === null || feeCents === 0) {
    return { netCents: grossCents, feeCents: 0 };
  }
  if (feeCents < 0 || feeCents >= grossCents) {
    throw new Error("taxa_cartao_invalida");
  }
  return { netCents: grossCents - feeCents, feeCents };
}

/**
 * Quanto do adiantamento se converte em receita na entrega: o saldo
 * de adiantamento da encomenda até o total; excedente (crédito do
 * cliente) permanece adiantamento.
 */
export function advanceConversionCents(
  advanceBalanceCents: number, totalCents: number,
): number {
  return Math.max(0, Math.min(advanceBalanceCents, totalCents));
}

/**
 * Alvo acumulado da perda de produção de uma alocação (ou do
 * excedente/manual): parcela do custo de material consumido
 * correspondente às unidades perdidas, mais o material extra de
 * perda de material (já é perda em si). Sem quantidade contabilizada
 * ou sem custo, alvo zero — custo incompleto vira pendência, nunca
 * número inventado.
 */
export function productionLossTargetCents(input: {
  materialCost: string;
  incidentExtraCost?: string;
  qtyGood: string;
  qtyLost: string;
}): number {
  const material = Dec.from(input.materialCost);
  const extra = Dec.from(input.incidentExtraCost ?? "0");
  const good = Dec.from(input.qtyGood);
  const lost = Dec.from(input.qtyLost);
  const accounted = good.add(lost);
  const base = material.sub(extra);
  let target = extra;
  if (accounted.isPositive() && lost.isPositive()
    && base.isPositive()) {
    target = target.add(base.mul(lost).div(accounted));
  }
  if (!target.isPositive()) return 0;
  return roundedCents(target);
}

/**
 * CMV dos insumos da encomenda: custo consumido menos a perda já
 * reconhecida da mesma encomenda — o mesmo real nunca é perda e CMV.
 */
export function cmvFromConsumptionCents(
  consumptionCost: string, recognizedLossCents: number,
): number {
  return Math.max(
    roundedCents(consumptionCost) - recognizedLossCents, 0);
}

/** Data (Recife) de um instante, para competência/vencimento. */
export function recifeDate(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Recife", year: "numeric", month: "2-digit",
    day: "2-digit",
  }).format(date);
}
