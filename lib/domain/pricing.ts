/**
 * Regras de precificação validadas com o usuário (não regredir):
 * - custo unitário = custo total da receita ÷ rendimento
 * - a porcentagem do controle é LUCRO SOBRE O CUSTO (markup): preço = custo × (1 + %)
 * - margem sobre a venda é indicador separado, rotulado: margem = lucro ÷ preço
 * A precificação profissional completa é a Fase 3; aqui ficam as regras puras e a regressão.
 *
 * Fase 2: cálculo interno em decimal exato (Dec), mantendo a API numérica.
 * Dec.from(number) lê a representação decimal curta (2.675 -> "2.675"), então
 * round2 arredonda half-up de verdade: round2(2.675) === 2.68 (o float cru
 * 2.6749999... não vaza). Negativos: half-up simétrico, meio para longe de
 * zero (round2(-2.675) === -2.68); dinheiro aqui é >= 0 de qualquer forma.
 */
import { Dec } from "./decimal";

export const MARKUP_MIN_PCT = 0;
export const MARKUP_MAX_PCT = 500;
export function unitCost(totalCost: number, yieldQty: number): number {
  if (yieldQty <= 0) throw new Error("rendimento_invalido");
  return Dec.from(totalCost).div(Dec.from(yieldQty)).toNumber();
}
export function priceFromMarkupPct(cost: number, markupPct: number): number {
  if (markupPct < MARKUP_MIN_PCT || markupPct > MARKUP_MAX_PCT) throw new Error("porcentagem_fora_da_faixa");
  return Dec.from(cost)
    .mul(Dec.one().add(Dec.from(markupPct).div(100)))
    .toNumber();
}
export function marginPctFromMarkupPct(markupPct: number): number {
  // margem sobre a venda equivalente: ex. markup 99% → margem 49,75%
  const markup = Dec.from(markupPct);
  return markup.div(Dec.from(100).add(markup)).mul(100).toNumber();
}
export function markupPctFromPrice(cost: number, price: number): number {
  if (cost <= 0) throw new Error("custo_invalido");
  return Dec.from(price).sub(Dec.from(cost)).div(Dec.from(cost)).mul(100).toNumber();
}
export function marginPctFromPrice(cost: number, price: number): number {
  if (price <= 0) throw new Error("preco_invalido");
  return Dec.from(price).sub(Dec.from(cost)).div(Dec.from(price)).mul(100).toNumber();
}
export const round2 = (v: number) => Number(Dec.from(v).format(2));
