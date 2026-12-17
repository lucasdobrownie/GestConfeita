/**
 * Configurações, cotas e custo estimado do assistente (Fase 10,
 * etapa 1; plano fase10 §2.4).
 *
 * Cota mensal por empresa preparada para os planos futuros, sem
 * cobrança nesta fase: estourar pausa o assistente com aviso.
 * O fluxo é reserva -> consome/libera (molde do cupom da
 * Fase 9), idempotente por chave no repositório. Sem provedor
 * real, custo é zero e rotulado como modo de teste/sem
 * provedor — nunca apresentado como fatura.
 */
import { estimateTokens } from "@/lib/domain/ai-provider";

export interface AiSettings {
  /** Assistente ligado (nasce desligado). */
  isEnabled: boolean;
  /** Modo de teste determinístico rotulado (nasce ligado). */
  testMode: boolean;
  monthlyCallQuota: number;
  monthlyTokenQuota: number;
  maxQuestionChars: number;
  maxMessagesPerConversation: number;
  maxTokensPerCall: number;
  historyRetentionDays: number;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  isEnabled: false,
  testMode: true,
  monthlyCallQuota: 200,
  monthlyTokenQuota: 200000,
  maxQuestionChars: 2000,
  maxMessagesPerConversation: 100,
  maxTokensPerCall: 2000,
  historyRetentionDays: 180,
};

/** Mesmos limites dos checks da migração 033. */
export function validateAiSettings(
  settings: AiSettings,
): string | null {
  const ranges: [keyof AiSettings, number, number, string][] = [
    ["monthlyCallQuota", 0, 100000, "cota mensal de chamadas"],
    ["monthlyTokenQuota", 0, 100000000, "cota mensal de tokens"],
    ["maxQuestionChars", 100, 10000, "teto de caracteres da pergunta"],
    ["maxMessagesPerConversation", 2, 1000,
      "teto de mensagens por conversa"],
    ["maxTokensPerCall", 100, 32000, "teto de tokens por chamada"],
    ["historyRetentionDays", 1, 3650, "retenção do histórico (dias)"],
  ];
  for (const field of ["isEnabled", "testMode"] as const) {
    if (typeof settings[field] !== "boolean") {
      return "Ligar/desligar o assistente e o modo de teste "
        + "devem ser sim ou não.";
    }
  }
  for (const [field, min, max, label] of ranges) {
    const value = settings[field];
    if (typeof value !== "number" || !Number.isInteger(value)
        || value < min || value > max) {
      return `O campo ${label} deve ser um número inteiro `
        + `entre ${min} e ${max}.`;
    }
  }
  return null;
}

/**
 * Primeiro dia do mês civil no fuso da empresa (AAAA-MM-01):
 * a cota é mensal no calendário da empresa, não em UTC.
 */
export function aiPeriodStart(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  return `${year}-${month}-01`;
}

export interface AiQuotaUsage {
  /** Consumido + reservado vigente no período. */
  callsUsed: number;
  tokensUsed: number;
}

export interface AiReserveDecision {
  ok: boolean;
  reason: "cota_chamadas" | "cota_tokens" | null;
  callsRemaining: number;
  tokensRemaining: number;
}

/**
 * Tokens reservados antes da chamada: pergunta + histórico
 * reenviado estimados, mais uma folga de saída, sem passar do
 * teto por chamada. No sucesso consome os tokens reais.
 */
export function estimateReservationTokens(input: {
  question: string;
  historyChars?: number;
  maxTokensPerCall: number;
  outputAllowance?: number;
}): number {
  const estimated = estimateTokens(input.question)
    + Math.ceil((input.historyChars ?? 0) / 4)
    + (input.outputAllowance ?? 512);
  return Math.min(input.maxTokensPerCall, Math.max(1, estimated));
}

export function canReserveAiQuota(
  usage: AiQuotaUsage,
  settings: Pick<AiSettings,
    "monthlyCallQuota" | "monthlyTokenQuota">,
  estimatedTokens: number,
): AiReserveDecision {
  const callsRemaining = Math.max(
    0, settings.monthlyCallQuota - usage.callsUsed);
  const tokensRemaining = Math.max(
    0, settings.monthlyTokenQuota - usage.tokensUsed);
  if (callsRemaining < 1) {
    return { ok: false, reason: "cota_chamadas",
      callsRemaining, tokensRemaining };
  }
  if (tokensRemaining < estimatedTokens) {
    return { ok: false, reason: "cota_tokens",
      callsRemaining, tokensRemaining };
  }
  return { ok: true, reason: null, callsRemaining, tokensRemaining };
}

/**
 * Percentual da cota já usado (o maior entre chamadas e
 * tokens). Cota zero = 100% (nada liberado), nunca divisão
 * por zero disfarçada de 0%.
 */
export function aiQuotaPercent(
  usage: AiQuotaUsage,
  settings: Pick<AiSettings,
    "monthlyCallQuota" | "monthlyTokenQuota">,
): number {
  const calls = settings.monthlyCallQuota === 0
    ? 100 : (usage.callsUsed / settings.monthlyCallQuota) * 100;
  const tokens = settings.monthlyTokenQuota === 0
    ? 100 : (usage.tokensUsed / settings.monthlyTokenQuota) * 100;
  return Math.max(calls, tokens);
}

/** Limiar de alerta cruzado entre antes/depois (80 ou 100). */
export function aiQuotaThresholdCrossed(
  beforePercent: number, afterPercent: number,
): 80 | 100 | null {
  if (beforePercent < 100 && afterPercent >= 100) return 100;
  if (beforePercent < 80 && afterPercent >= 80) return 80;
  return null;
}

export type AiReservationStatus =
  | "reservado" | "consumido" | "liberado";

/** Transições válidas da reserva (espelho da guarda SQL). */
export function canTransitionAiReservation(
  from: AiReservationStatus, to: AiReservationStatus,
): boolean {
  return from === "reservado"
    && (to === "reservado" || to === "consumido" || to === "liberado");
}

export interface AiPriceTable {
  /** Centavos por milhão de tokens de entrada. */
  inputCentsPerMillion: number;
  /** Centavos por milhão de tokens de saída. */
  outputCentsPerMillion: number;
}

export interface AiEstimatedCost {
  cents: number;
  /** Sempre estimativa rotulada, nunca fatura. */
  isEstimate: true;
  label: string;
}

/**
 * Custo estimado a partir da tabela de preços configurada no
 * servidor (camada comercial). Sem tabela/provedor real, zero
 * rotulado — o modo de teste não gera custo.
 */
export function estimateAiCostCents(
  usage: { inputTokens: number; outputTokens: number },
  priceTable: AiPriceTable | null,
): AiEstimatedCost {
  if (!priceTable) {
    return {
      cents: 0,
      isEstimate: true,
      label: "Modo de teste/sem provedor — custo zero (estimativa).",
    };
  }
  const cents = Math.round(
    (usage.inputTokens * priceTable.inputCentsPerMillion
      + usage.outputTokens * priceTable.outputCentsPerMillion)
    / 1_000_000);
  return {
    cents,
    isEstimate: true,
    label: "Custo estimado pela tabela do provedor; não é fatura.",
  };
}
