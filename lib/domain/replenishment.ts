/**
 * Domínio de reposição (Fase 4 etapa 3, plano §3.7) — puro, decimal exato.
 *
 * sugerido = max(0, alvo + consumo_previsto − disponível − já_pedido)
 * Abaixo do mínimo entra na lista mesmo sem consumo previsto (alvo cai
 * para o mínimo quando não há alvo). A sugestão arredonda para cima na
 * embalagem de compra do fornecedor preferido e respeita a quantidade
 * mínima de compra. Lote vencido/bloqueado nunca conta como disponível
 * (isso já vem calculado do saldo disponível do livro-razão).
 */
import { Dec, type DecimalInput } from "@/lib/domain/decimal";

export interface ReplenishmentInput {
  minQty: DecimalInput | null;
  targetQty: DecimalInput | null;
  /** Disponível (físico ativo não vencido − reservado), unidade base. */
  availableQty: DecimalInput;
  /** Já pedido e não recebido (pedidos enviados/confirmados), base. */
  onOrderQty: DecimalInput;
  /** Consumo previsto da simulação informada, unidade base. */
  plannedConsumptionQty: DecimalInput;
}

export interface ReplenishmentSuggestion {
  /** Necessidade bruta antes de embalagem, unidade base (≥ 0). */
  neededQty: Dec;
  belowMinimum: boolean;
  /** Entra na lista: necessidade > 0 ou abaixo do mínimo. */
  include: boolean;
}

export function replenishmentNeed(
  input: ReplenishmentInput,
): ReplenishmentSuggestion {
  const available = Dec.from(input.availableQty);
  const onOrder = Dec.from(input.onOrderQty);
  const planned = Dec.from(input.plannedConsumptionQty);
  const min = input.minQty === null ? null : Dec.from(input.minQty);
  const target = input.targetQty === null
    ? (min ?? Dec.zero()) : Dec.from(input.targetQty);
  const raw = target.add(planned).sub(available).sub(onOrder);
  const neededQty = raw.isPositive() ? raw : Dec.zero();
  const belowMinimum = min !== null && available.cmp(min) < 0;
  return {
    neededQty,
    belowMinimum,
    include: neededQty.isPositive() || belowMinimum,
  };
}

export interface PackageRounding {
  /** Embalagens inteiras a comprar (0 quando não precisa). */
  packages: Dec;
  /** Quantidade na unidade de compra após arredondar. */
  purchaseQty: Dec;
  /** Valor estimado: embalagens × preço da embalagem. */
  estimatedValue: Dec;
}

/**
 * Arredonda a necessidade (já convertida para a unidade de compra)
 * para embalagens inteiras do fornecedor, respeitando a compra mínima
 * (também na unidade de compra). Necessidade zero não compra — exceto
 * item abaixo do mínimo, que entra com ao menos uma embalagem/mínimo.
 */
export function roundToPackage(args: {
  neededPurchaseQty: DecimalInput;
  packageQty: DecimalInput;
  packagePrice: DecimalInput;
  minPurchaseQty?: DecimalInput | null;
  forceAtLeastOne?: boolean;
}): PackageRounding {
  const needed = Dec.from(args.neededPurchaseQty);
  const packageQty = Dec.from(args.packageQty);
  const packagePrice = Dec.from(args.packagePrice);
  if (!packageQty.isPositive()) throw new Error("embalagem_invalida");
  const minPurchase = args.minPurchaseQty === null
    || args.minPurchaseQty === undefined
    ? Dec.zero() : Dec.from(args.minPurchaseQty);
  let target = needed;
  if (target.cmp(minPurchase) < 0 && (needed.isPositive()
    || args.forceAtLeastOne)) {
    target = minPurchase;
  }
  if (!target.isPositive()) {
    if (!args.forceAtLeastOne) {
      return { packages: Dec.zero(), purchaseQty: Dec.zero(),
               estimatedValue: Dec.zero() };
    }
    target = packageQty;
  }
  const packages = target.div(packageQty).ceil();
  const purchaseQty = packages.mul(packageQty);
  return {
    packages,
    purchaseQty,
    estimatedValue: packages.mul(packagePrice),
  };
}
