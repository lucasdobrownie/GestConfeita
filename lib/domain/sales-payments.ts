/**
 * Domínio de pagamentos de encomenda (Fase 5, etapa 3; plano §2.6,
 * §3.4, §3.6).
 *
 * Pagamento é registro operacional imutável de sinal/saldo — sem
 * gateway e sem financeiro completo. A contabilidade é em centavos:
 *
 *   pago líquido   = (sinal+saldo+parcial) − estornos de pagamentos
 *                    − reembolsos + estornos de reembolsos
 *   saldo          = total − pago líquido (nunca exibido negativo:
 *                    excedente autorizado é crédito do cliente)
 *   reembolso pendente (cancelada)
 *                  = pago líquido − retenções/créditos de cancelamento
 *                    líquidos de estorno
 *
 * `payment_status` é derivado daqui e materializado no documento pelo
 * repositório, na mesma transação do lançamento.
 */
import { toCents } from "@/lib/domain/sales-totals";

export const PAYMENT_KINDS = [
  "sinal", "saldo", "parcial", "reembolso", "estorno",
  "retencao", "credito",
] as const;
export type PaymentKind = (typeof PAYMENT_KINDS)[number];

export const POSITIVE_PAYMENT_KINDS: readonly PaymentKind[] = [
  "sinal", "saldo", "parcial",
];

export const PAYMENT_KIND_LABEL: Record<PaymentKind, string> = {
  sinal: "Sinal",
  saldo: "Saldo",
  parcial: "Pagamento parcial",
  reembolso: "Reembolso",
  estorno: "Estorno",
  retencao: "Retenção combinada",
  credito: "Crédito do cliente",
};

export const PAYMENT_METHODS = [
  "pix", "dinheiro", "cartao_credito", "cartao_debito",
  "transferencia", "outro",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = {
  pix: "Pix",
  dinheiro: "Dinheiro",
  cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito",
  transferencia: "Transferência",
  outro: "Outro",
};

export const PAYMENT_STATUSES = [
  "sem_pagamento", "parcial", "pago", "reembolso_pendente",
  "reembolsado", "credito_cliente",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_STATUS_LABEL: Record<PaymentStatus, string> = {
  sem_pagamento: "Sem pagamento",
  parcial: "Parcialmente pago",
  pago: "Pago",
  reembolso_pendente: "Reembolso pendente",
  reembolsado: "Reembolsado/encerrado",
  credito_cliente: "Crédito do cliente",
};

export interface PaymentEntryLike {
  kind: string;
  amount: number | string;
  /** Tipo do lançamento original, quando kind = 'estorno'. */
  reversalOfKind?: string | null;
}

export interface PaymentTotals {
  grossPaidCents: number;
  refundedCents: number;
  reversedCents: number;
  settlementsCents: number;
  creditSettlementsCents: number;
  netPaidCents: number;
}

/** Agrega lançamentos (valores em reais) em centavos exatos. */
export function computePaymentTotals(
  entries: PaymentEntryLike[],
): PaymentTotals {
  let gross = 0;
  let refunded = 0;
  let reversed = 0;
  let settlements = 0;
  let creditSettlements = 0;
  let net = 0;
  for (const entry of entries) {
    const cents = toCents(entry.amount);
    switch (entry.kind) {
      case "sinal":
      case "saldo":
      case "parcial":
        gross += cents;
        net += cents;
        break;
      case "reembolso":
        refunded += cents;
        net -= cents;
        break;
      case "retencao":
        settlements += cents;
        break;
      case "credito":
        settlements += cents;
        creditSettlements += cents;
        break;
      case "estorno":
        reversed += cents;
        if (entry.reversalOfKind === "reembolso") {
          refunded -= cents;
          net += cents;
        } else if (entry.reversalOfKind === "retencao") {
          settlements -= cents;
        } else if (entry.reversalOfKind === "credito") {
          settlements -= cents;
          creditSettlements -= cents;
        } else {
          gross -= cents;
          net -= cents;
        }
        break;
      default:
        break;
    }
  }
  return {
    grossPaidCents: gross, refundedCents: refunded,
    reversedCents: reversed, settlementsCents: settlements,
    creditSettlementsCents: creditSettlements,
    netPaidCents: net,
  };
}

export interface PaymentSummary {
  paymentStatus: PaymentStatus;
  netPaidCents: number;
  /** Saldo a receber (0 em cancelada/orçamento). */
  balanceCents: number;
  /** Excedente autorizado acima do total. */
  creditCents: number;
  /** Valor a devolver/encerrar em encomenda cancelada. */
  refundPendingCents: number;
  /** Quanto falta do sinal exigido (só aguardando_sinal). */
  depositPendingCents: number;
  depositCovered: boolean;
}

export function summarizePayments(input: {
  documentKind: string;
  status: string;
  totalCents: number;
  depositRequiredCents: number;
  totals: PaymentTotals;
}): PaymentSummary {
  const { totals } = input;
  const net = totals.netPaidCents;
  const isOrder = input.documentKind === "encomenda";
  const cancelled = input.status === "cancelado";
  const refundPendingCents = isOrder && cancelled
    ? Math.max(net - totals.settlementsCents, 0) : 0;
  const creditCents = isOrder && !cancelled
    ? Math.max(net - input.totalCents, 0) : 0;
  const balanceCents = isOrder && !cancelled
    ? Math.max(input.totalCents - net, 0) : 0;
  const depositCovered = net >= input.depositRequiredCents;
  const depositPendingCents = input.status === "aguardando_sinal"
    ? Math.max(input.depositRequiredCents - net, 0) : 0;

  let paymentStatus: PaymentStatus;
  if (!isOrder || (net === 0 && totals.refundedCents === 0
    && totals.settlementsCents === 0)) {
    paymentStatus = "sem_pagamento";
  } else if (cancelled) {
    if (refundPendingCents > 0) {
      paymentStatus = "reembolso_pendente";
    } else if (totals.creditSettlementsCents > 0) {
      paymentStatus = "credito_cliente";
    } else {
      paymentStatus = "reembolsado";
    }
  } else if (creditCents > 0) {
    paymentStatus = "credito_cliente";
  } else if (net > 0 && net >= input.totalCents) {
    paymentStatus = "pago";
  } else if (net > 0) {
    paymentStatus = "parcial";
  } else {
    // Líquido zero depois de reembolso integral em encomenda ativa.
    paymentStatus = "reembolsado";
  }
  return {
    paymentStatus, netPaidCents: net, balanceCents, creditCents,
    refundPendingCents, depositPendingCents, depositCovered,
  };
}
