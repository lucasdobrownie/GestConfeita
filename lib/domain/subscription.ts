/**
 * Assinatura da plataforma (camada comercial, especificação
 * docs/especificacao-assinaturas.md aprovada em 2026-12-18).
 *
 * Núcleo puro de regras, sem banco, rede ou provedor: planos
 * configuráveis, teste gratuito de 14 dias sem cartão, tolerância
 * de 3 dias após o vencimento, cancelamento respeitando o período
 * pago e bloqueio de novas operações preservando consulta e
 * exportação. A cobrança em si (cartão recorrente, candidato
 * Asaas em sandbox) pluga depois; nada aqui cobra, ativa por
 * redirecionamento ou conhece credencial.
 *
 * Pagamentos da loja de cada confeitaria são outro domínio e não
 * são tocados por este módulo.
 */

export interface PlanDefinition {
  id: string;
  name: string;
  /** Preço mensal em centavos; configurável pelo administrador. */
  priceCents: number;
  /** Limites por recurso; null = sem limite definido. */
  limits: Record<string, number | null>;
  active: boolean;
}

/** Planos de referência da especificação; valores configuráveis. */
export const DEFAULT_PLANS: PlanDefinition[] = [
  { id: "essencial", name: "Essencial", priceCents: 2990, limits: {}, active: true },
  { id: "profissional", name: "Profissional", priceCents: 5990, limits: {}, active: true },
  // Premium existe como configuração, indisponível até aprovação comercial.
  { id: "premium", name: "Premium", priceCents: 9990, limits: {}, active: false },
];

export const TRIAL_DAYS = 14;
export const GRACE_DAYS = 3;

export type SubscriptionStatus =
  | "teste"        // dentro dos 14 dias gratuitos
  | "ativa"        // período pago vigente
  | "tolerancia"   // vencida, dentro dos 3 dias
  | "bloqueada"    // após a tolerância: só consulta/exportação
  | "cancelada";   // cancelada, acesso até o fim do período pago

export interface SubscriptionState {
  planId: string;
  status: SubscriptionStatus;
  /** Início do teste gratuito, se já utilizado. */
  trialStartedAt: Date | null;
  /** Fim do período pago vigente (ou do teste). */
  currentPeriodEndsAt: Date | null;
  /** Cancelamento solicitado: sem nova cobrança. */
  cancelAtPeriodEnd: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function trialEndsAt(startedAt: Date): Date {
  return new Date(startedAt.getTime() + TRIAL_DAYS * DAY_MS);
}

export function graceEndsAt(periodEndsAt: Date): Date {
  return new Date(periodEndsAt.getTime() + GRACE_DAYS * DAY_MS);
}

/** Uma utilização do teste por empresa. */
export function canStartTrial(state: SubscriptionState | null): boolean {
  return state === null || state.trialStartedAt === null;
}

export function startTrial(planId: string, now: Date): SubscriptionState {
  return {
    planId,
    status: "teste",
    trialStartedAt: now,
    currentPeriodEndsAt: trialEndsAt(now),
    cancelAtPeriodEnd: false,
  };
}

/**
 * Estado efetivo num instante, derivado das datas — nunca de
 * informação do navegador. Cancelada mantém acesso até o fim do
 * período pago; depois disso, bloqueada (consulta/exportação).
 */
export function effectiveStatus(
  state: SubscriptionState,
  now: Date,
): SubscriptionStatus {
  const end = state.currentPeriodEndsAt;
  if (state.cancelAtPeriodEnd) {
    return end !== null && now < end ? "cancelada" : "bloqueada";
  }
  if (end === null) return state.status;
  if (now < end) return state.status === "teste" ? "teste" : "ativa";
  if (now < graceEndsAt(end)) return "tolerancia";
  return "bloqueada";
}

/** Novas operações só fora do bloqueio; consulta/exportação sempre. */
export function canOperate(state: SubscriptionState, now: Date): boolean {
  return effectiveStatus(state, now) !== "bloqueada";
}

export function canReadAndExport(): boolean {
  return true;
}

/** Ativação só após confirmação válida do provedor (webhook). */
export function activateAfterProviderConfirmation(
  state: SubscriptionState,
  periodEndsAt: Date,
): SubscriptionState {
  return {
    ...state,
    status: "ativa",
    currentPeriodEndsAt: periodEndsAt,
    cancelAtPeriodEnd: false,
  };
}

export function requestCancellation(
  state: SubscriptionState,
): SubscriptionState {
  return { ...state, cancelAtPeriodEnd: true };
}

/** Limite do plano: uso abaixo do teto, ou teto nulo = sem limite. */
export function withinPlanLimit(
  plan: PlanDefinition,
  resource: string,
  usage: number,
): boolean {
  const limit = plan.limits[resource];
  return limit === null || limit === undefined || usage < limit;
}
