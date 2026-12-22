import {
  isSealedPlatformAdmin, requirePlatformAdmin,
  type PlatformAdminIdentity,
} from "@/lib/auth/platform-admin";
import {
  applyPlanChange, validatePlanChange, type PlanAuditEntry,
} from "@/lib/domain/plan-admin";
import type { PlanDefinition } from "@/lib/domain/subscription";
import { ApiError } from "@/lib/validation";

/**
 * Operações administrativas protegidas dos planos.
 * Só invocáveis com identidade selada por requirePlatformAdmin
 * (sessão validada no servidor + configuração do servidor).
 * Objeto falsificado do cliente não tem o selo e é recusado.
 * Ativação do Premium exige aprovação registrada aqui, com
 * identidade, data e motivo — nunca um boolean do cliente.
 */
function assertSealed(admin: unknown): PlatformAdminIdentity {
  if (!isSealedPlatformAdmin(admin)) {
    throw new ApiError(403, "sem_permissao",
      "Somente administrador da plataforma.");
  }
  return admin;
}

export async function listPlansProtected(
  plans: PlanDefinition[],
): Promise<PlanDefinition[]> {
  await requirePlatformAdmin();
  return plans;
}

export function updatePlanProtected(
  admin: unknown,
  current: PlanDefinition,
  change: Partial<Pick<PlanDefinition, "priceCents" | "limits" | "active">>,
  now: Date,
  approval?: { reason: string },
): { plan: PlanDefinition; audit: PlanAuditEntry } {
  const sealed = assertSealed(admin);
  const invalid = validatePlanChange(current, change);
  if (invalid) throw new ApiError(400, "invalido", invalid);
  if (current.id === "premium" && change.active === true &&
      !approval?.reason?.trim()) {
    throw new ApiError(403, "sem_aprovacao",
      "Premium inativo até aprovação comercial registrada.");
  }
  const after = applyPlanChange(current, change);
  return {
    plan: after,
    audit: {
      adminUserId: sealed.userId, at: now, planId: current.id,
      before: current, after,
      reason: approval?.reason?.trim() ?? "alteração administrativa",
    },
  };
}
