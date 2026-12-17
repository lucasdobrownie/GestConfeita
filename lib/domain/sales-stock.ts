/**
 * Domínio do estoque da venda (Fase 5, etapa 4; plano §2.5, §3.5).
 *
 * Duas reservas por encomenda: `insumos` (folhas da ficha, baixa ao
 * ficar pronto) e `produtos` (revenda/produto acabado, baixa na
 * entrega). Falta é explícita: sem escolha autorizada de reserva
 * parcial, nada é reservado pela metade em silêncio — a necessidade
 * fica pendente e visível até "completar reserva".
 */
import { Dec } from "@/lib/domain/decimal";

export const REQUIREMENT_KINDS = [
  "insumo", "produto_acabado", "revenda", "embalagem",
] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];

/** Grupo da reserva/baixa: insumos baixam no pronto, produtos na entrega. */
export type StockGroup = "insumos" | "produtos";
export function groupOfKind(kind: string): StockGroup {
  return kind === "insumo" || kind === "embalagem"
    ? "insumos" : "produtos";
}

export const STOCK_STATUS_LABEL: Record<string, string> = {
  nao_aplicavel: "Sem controle de estoque",
  nao_reservado: "Aguardando confirmação para reservar",
  reservado: "Reservado",
  parcial: "Reserva parcial — falta estoque",
  pendente: "Falta estoque — nada reservado",
  consumido: "Baixado do estoque",
  liberado: "Reserva liberada",
  legado_baixado: "Baixado no sistema anterior (migração)",
};

export interface RequirementQty {
  qtyRequired: Dec;
  qtyReserved: Dec;
  qtyConsumed: Dec;
  qtyPending: Dec;
  releaseStatus: string;
}

/**
 * Status de estoque do documento, derivado das necessidades vigentes.
 * Cancelado com reserva liberada é `liberado` (o consumido anterior
 * continua no histórico); tudo consumido é `consumido`.
 */
export function deriveStockStatus(
  requirements: RequirementQty[],
  orderStatus: string,
  current: string,
): string {
  if (current === "legado_baixado") return "legado_baixado";
  if (requirements.length === 0) {
    return orderStatus === "cancelado" ? "nao_aplicavel" : current;
  }
  const sum = (pick: (r: RequirementQty) => Dec) =>
    requirements.reduce((acc, r) => acc.add(pick(r)), Dec.zero());
  const required = sum((r) => r.qtyRequired);
  const reserved = sum((r) => r.qtyReserved);
  const consumed = sum((r) => r.qtyConsumed);
  const pending = sum((r) => r.qtyPending);
  if (orderStatus === "cancelado") {
    if (consumed.cmp(required) >= 0 && required.isPositive()) {
      return "consumido";
    }
    return "liberado";
  }
  if (pending.isPositive()) {
    return reserved.isPositive() || consumed.isPositive()
      ? "parcial" : "pendente";
  }
  if (reserved.isPositive()) return "reservado";
  if (consumed.isPositive()) return "consumido";
  return "nao_aplicavel";
}

/**
 * Lotes da ficha para a quantidade comercial do item: mesma fórmula
 * da precificação/reposicao — rendimento da variação (próprio ou
 * rendimento da ficha × escala) e escala aplicada uma única vez.
 */
export function batchesForItem(input: {
  quantity: number | string;
  recipeScaleFactor: number | string | null;
  recipeYieldQty: number | string | null;
  variantYieldQty: number | string | null;
}): Dec {
  const scale = input.recipeScaleFactor === null
    ? Dec.one() : Dec.from(String(input.recipeScaleFactor));
  const recipeYield = input.recipeYieldQty === null
    ? Dec.one() : Dec.from(String(input.recipeYieldQty));
  const variantYield = input.variantYieldQty === null
    ? recipeYield.mul(scale)
    : Dec.from(String(input.variantYieldQty));
  if (!variantYield.isPositive() || !scale.isPositive()) {
    throw new Error("rendimento_invalido");
  }
  return Dec.from(String(input.quantity)).div(variantYield).mul(scale);
}
