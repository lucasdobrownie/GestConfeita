/**
 * Cadastro controlado de empresa (Etapa 6).
 *
 * Validação e associação empresa ↔ usuário responsável ↔
 * assinatura em teste, sem cobrança e sem simular persistência:
 * este módulo prepara o registro validado; quem salva é a camada
 * de repositório, quando houver banco autorizado. Cadastro só é
 * "concluído" depois de salvo — aqui ele é apenas "preparado".
 */
import {
  DEFAULT_PLANS, startTrial,
  type PlanDefinition, type SubscriptionState,
} from "./subscription";

export interface CompanyRegistrationInput {
  companyName: string;
  ownerName: string;
  ownerEmail: string;
  planId: string;
}

export interface PreparedRegistration {
  companyName: string;
  ownerName: string;
  ownerEmail: string;
  ownerRole: "owner";
  subscription: SubscriptionState;
  /** Nunca true aqui: persistência é da camada de repositório. */
  persisted: false;
}

export type RegistrationResult =
  | { ok: true; registration: PreparedRegistration }
  | { ok: false; errors: string[] };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function availablePlans(
  plans: PlanDefinition[] = DEFAULT_PLANS,
): PlanDefinition[] {
  return plans.filter((p) => p.active);
}

export function prepareRegistration(
  input: CompanyRegistrationInput,
  now: Date,
  plans: PlanDefinition[] = DEFAULT_PLANS,
): RegistrationResult {
  const errors: string[] = [];
  const companyName = input.companyName.trim();
  const ownerName = input.ownerName.trim();
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  if (companyName.length < 2) errors.push("Nome da empresa é obrigatório.");
  if (ownerName.length < 2) errors.push("Nome do responsável é obrigatório.");
  if (!EMAIL_RE.test(ownerEmail)) errors.push("E-mail do responsável inválido.");
  const plan = plans.find((p) => p.id === input.planId);
  if (!plan) errors.push("Plano inexistente.");
  else if (!plan.active) errors.push("Plano indisponível no momento.");
  if (errors.length > 0 || !plan) return { ok: false, errors };
  return {
    ok: true,
    registration: {
      companyName,
      ownerName,
      ownerEmail,
      ownerRole: "owner",
      subscription: startTrial(plan.id, now),
      persisted: false,
    },
  };
}
