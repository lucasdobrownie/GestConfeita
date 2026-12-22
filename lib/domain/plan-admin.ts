/**
 * Administração comercial dos planos (catálogo global).
 *
 * Somente administrador da plataforma, validado no servidor,
 * altera preço, limites e ativação. Usuário comum e admin de
 * empresa não escrevem. Toda alteração gera registro de
 * auditoria com valores anteriores e novos. Premium permanece
 * inativo até aprovação comercial explícita.
 */
import type { PlanDefinition } from "./subscription";

export interface PlatformAdmin { userId: string; isPlatformAdmin: boolean; }

export interface PlanAuditEntry {
  adminUserId: string;
  at: Date;
  planId: string;
  before: PlanDefinition;
  after: PlanDefinition;
}

export type PlanUpdateResult =
  | { ok: true; plan: PlanDefinition; audit: PlanAuditEntry }
  | { ok: false; error: string };

export function listPlansForAdmin(
  admin: PlatformAdmin, plans: PlanDefinition[],
): PlanDefinition[] | null {
  return admin.isPlatformAdmin ? plans : null;
}

export function updatePlan(
  admin: PlatformAdmin,
  current: PlanDefinition,
  change: Partial<Pick<PlanDefinition, "priceCents" | "limits" | "active">>,
  now: Date,
  opts: { premiumCommercialApproval?: boolean } = {},
): PlanUpdateResult {
  if (!admin.isPlatformAdmin) {
    return { ok: false, error: "Somente administrador da plataforma." };
  }
  if (change.priceCents !== undefined &&
      (!Number.isInteger(change.priceCents) || change.priceCents < 0)) {
    return { ok: false, error: "Preço inválido." };
  }
  if (current.id === "premium" && change.active === true &&
      !opts.premiumCommercialApproval) {
    return { ok: false, error: "Premium inativo até aprovação comercial." };
  }
  const after: PlanDefinition = { ...current, ...change };
  return {
    ok: true,
    plan: after,
    audit: {
      adminUserId: admin.userId, at: now, planId: current.id,
      before: current, after,
    },
  };
}
