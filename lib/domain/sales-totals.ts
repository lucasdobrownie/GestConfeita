/**
 * Totais de orçamento/encomenda (Fase 5, etapa 2; plano §3.3).
 *
 * Dinheiro é inteiro em centavos depois do arredondamento da linha:
 * bruto da linha = round2(quantidade × preço unitário congelado), com
 * decimal exato (Dec) — nenhuma soma passa por ponto flutuante.
 *
 *   subtotal            = soma dos brutos
 *   desconto_itens      = soma dos descontos por item
 *   desconto_documento  = valor, ou % sobre (subtotal − desconto_itens)
 *   total               = subtotal − desconto_itens − desconto_documento
 *                         + taxa de entrega
 *
 * O desconto do documento é rateado entre as linhas por maior resto,
 * para a soma das linhas fechar em centavos com o total do documento.
 * Item sem preço (catálogo sem preço vigente, ainda em rascunho) não
 * entra nas somas e marca hasUnpricedItems — emitir exige preço.
 */
import { Dec } from "@/lib/domain/decimal";

export class SalesTotalsError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** Converte valor monetário (número ou string numeric) para centavos. */
export function toCents(value: number | string): number {
  const s = Dec.from(value).format(2);
  const negative = s.startsWith("-");
  const [int, frac = "00"] = (negative ? s.slice(1) : s).split(".");
  const cents = Number(int) * 100 + Number(frac.padEnd(2, "0"));
  return negative ? -cents : cents;
}

export function fromCents(cents: number): number {
  return cents / 100;
}

/** String numeric com 2 casas para gravar em numeric(14,2). */
export function centsToNumeric(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  const s = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
  return negative ? `-${s}` : s;
}

export interface TotalsLineInput {
  quantity: number | string;
  /** Preço unitário congelado; null = item ainda sem preço (rascunho). */
  unitPrice: number | string | null;
  discountAmount?: number | string | null;
}

export interface TotalsLine {
  grossCents: number | null;
  discountCents: number;
  netCents: number | null;
  /** Parcela do desconto do documento rateada nesta linha. */
  orderDiscountShareCents: number;
  /** net − parcela do desconto do documento (fecha com o total). */
  finalNetCents: number | null;
}

export interface SalesTotals {
  lines: TotalsLine[];
  subtotalCents: number;
  itemDiscountCents: number;
  orderDiscountCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  hasUnpricedItems: boolean;
  /** (desconto_itens + desconto_documento) / subtotal, em %. */
  totalDiscountPct: number;
}

export function computeSalesTotals(
  items: TotalsLineInput[],
  opts: {
    orderDiscountType?: "valor" | "percentual" | null;
    orderDiscountValue?: number | string | null;
    deliveryFee?: number | string | null;
    fulfillment?: "retirada" | "entrega";
  } = {},
): SalesTotals {
  const lines: TotalsLine[] = items.map((item) => {
    const qty = Dec.from(item.quantity);
    if (!qty.isPositive()) {
      throw new SalesTotalsError("quantidade_invalida",
        "Quantidade do item precisa ser maior que zero.");
    }
    const discountCents = toCents(item.discountAmount ?? 0);
    if (discountCents < 0) {
      throw new SalesTotalsError("desconto_invalido",
        "Desconto do item não pode ser negativo.");
    }
    if (item.unitPrice === null || item.unitPrice === undefined) {
      if (discountCents > 0) {
        throw new SalesTotalsError("desconto_sem_preco",
          "Item sem preço não pode ter desconto.");
      }
      return {
        grossCents: null, discountCents: 0, netCents: null,
        orderDiscountShareCents: 0, finalNetCents: null,
      };
    }
    const price = Dec.from(item.unitPrice);
    if (price.isNegative()) {
      throw new SalesTotalsError("preco_invalido",
        "Preço unitário não pode ser negativo.");
    }
    const grossCents = toCents(qty.mul(price).format(2));
    if (discountCents > grossCents) {
      throw new SalesTotalsError("desconto_maior_que_item",
        "Desconto do item não pode passar do valor bruto do item.");
    }
    return {
      grossCents, discountCents, netCents: grossCents - discountCents,
      orderDiscountShareCents: 0, finalNetCents: grossCents - discountCents,
    };
  });

  const subtotalCents = lines.reduce((s, l) => s + (l.grossCents ?? 0), 0);
  const itemDiscountCents = lines.reduce((s, l) => s + l.discountCents, 0);
  const baseCents = subtotalCents - itemDiscountCents;

  const discountType = opts.orderDiscountType ?? "valor";
  const discountValue = opts.orderDiscountValue ?? 0;
  let orderDiscountCents: number;
  if (discountType === "percentual") {
    const pct = Dec.from(discountValue);
    if (pct.isNegative() || pct.cmp(100) > 0) {
      throw new SalesTotalsError("desconto_documento_invalido",
        "Desconto percentual precisa ficar entre 0 e 100%.");
    }
    orderDiscountCents = toCents(
      Dec.from(centsToNumeric(baseCents)).mul(pct).div(100).format(2));
  } else {
    orderDiscountCents = toCents(discountValue);
    if (orderDiscountCents < 0) {
      throw new SalesTotalsError("desconto_documento_invalido",
        "Desconto do documento não pode ser negativo.");
    }
  }
  if (orderDiscountCents > baseCents) {
    throw new SalesTotalsError("desconto_maior_que_total",
      "Desconto não pode deixar o total negativo.");
  }

  const deliveryFeeCents = toCents(opts.deliveryFee ?? 0);
  if (deliveryFeeCents < 0) {
    throw new SalesTotalsError("taxa_entrega_invalida",
      "Taxa de entrega não pode ser negativa.");
  }
  if (opts.fulfillment === "retirada" && deliveryFeeCents > 0) {
    throw new SalesTotalsError("taxa_entrega_retirada",
      "Retirada não tem taxa de entrega; lance taxa de serviço como "
      + "item adicional.");
  }

  // Rateio do desconto do documento por maior resto sobre o líquido de
  // cada linha: a soma das parcelas é exatamente o desconto.
  if (orderDiscountCents > 0 && baseCents > 0) {
    const shares = lines.map((l, i) => {
      const net = l.netCents ?? 0;
      const exactNum = BigInt(orderDiscountCents) * BigInt(net);
      const floor = Number(exactNum / BigInt(baseCents));
      const remainder = exactNum % BigInt(baseCents);
      return { i, floor, remainder };
    });
    let distributed = shares.reduce((s, x) => s + x.floor, 0);
    const byRemainder = [...shares]
      .sort((a, b) => (a.remainder === b.remainder
        ? a.i - b.i
        : a.remainder > b.remainder ? -1 : 1));
    for (const share of byRemainder) {
      if (distributed >= orderDiscountCents) break;
      share.floor += 1;
      distributed += 1;
    }
    for (const share of shares) {
      lines[share.i].orderDiscountShareCents = share.floor;
      const net = lines[share.i].netCents;
      lines[share.i].finalNetCents =
        net === null ? null : net - share.floor;
    }
  }

  const totalCents = baseCents - orderDiscountCents + deliveryFeeCents;
  const totalDiscountPct = subtotalCents > 0
    ? Number(Dec.from(itemDiscountCents + orderDiscountCents)
      .mul(100).div(subtotalCents).format(4))
    : 0;
  return {
    lines, subtotalCents, itemDiscountCents, orderDiscountCents,
    deliveryFeeCents, totalCents,
    hasUnpricedItems: lines.some((l) => l.grossCents === null),
    totalDiscountPct,
  };
}

/**
 * Sinal exigido (plano §3.4): percentual do total com piso mínimo,
 * nunca acima do total; valor explícito informado vence o cálculo.
 */
export function computeDepositRequiredCents(
  totalCents: number,
  opts: {
    pct?: number | string | null;
    minAmount?: number | string | null;
    explicitAmount?: number | string | null;
  },
): number {
  if (opts.explicitAmount !== null && opts.explicitAmount !== undefined) {
    const explicit = toCents(opts.explicitAmount);
    if (explicit < 0 || explicit > totalCents) {
      throw new SalesTotalsError("sinal_invalido",
        "Sinal exigido precisa ficar entre zero e o total.");
    }
    return explicit;
  }
  const pct = Dec.from(opts.pct ?? 0);
  if (pct.isNegative() || pct.cmp(100) > 0) {
    throw new SalesTotalsError("sinal_invalido",
      "Percentual de sinal precisa ficar entre 0 e 100%.");
  }
  const byPct = toCents(
    Dec.from(centsToNumeric(totalCents)).mul(pct).div(100).format(2));
  const minCents = toCents(opts.minAmount ?? 0);
  return Math.min(totalCents, Math.max(byPct, minCents));
}
