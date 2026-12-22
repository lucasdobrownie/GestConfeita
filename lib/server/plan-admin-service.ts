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
 * Só com identidade selada por requirePlatformAdmin.
 * Ativação do Premium exige aprovação comercial previamente
 * registrada e persistida (migration 056), consultada no
 * servidor e consumida na mesma transação da ativação e da
 * auditoria. Sem persistência transacional real ligada, a
 * ativação fica bloqueada — motivo digitado não aprova nada.
 */
export interface CommercialApproval {
  id: string;
  adminUserId: string;
  planId: string;
  decision: "aprovada" | "revogada";
  reason: string;
  expiresAt: Date | null;
  consumedAt: Date | null;
}

/** Persistência transacional real; sem ela, Premium não ativa. */
export interface ApprovalStore {
  register(a: Omit<CommercialApproval, "id" | "consumedAt">):
    Promise<CommercialApproval>;
  /** Consome e ativa atomicamente; false se já consumida. */
  consumeAndActivate(approvalId: string, planId: string,
    audit: PlanAuditEntry): Promise<boolean>;
  find(id: string): Promise<CommercialApproval | null>;
}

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

export async function registerCommercialApproval(
  admin: unknown, planId: string, reason: string,
  ): Promise<CommercialApproval> {
  const sealed = assertSealed(admin);
  if (!reason.trim()) throw new ApiError(400, "invalido", "Motivo obrigatório.");
  const store = internalApprovalStore();
  if (!store) throw new ApiError(503, "sem_persistencia",
    "Persistência de aprovações ainda não ligada.");
  return store.register({
    adminUserId: sealed.userId, planId,
    decision: "aprovada", reason: reason.trim(), expiresAt: null,
  });
}

export async function updatePlanProtected(
  admin: unknown,
  current: PlanDefinition,
  change: Partial<Pick<PlanDefinition, "priceCents" | "limits" | "active">>,
  now: Date,
  opts: { approvalId?: string } = {},
): Promise<{ plan: PlanDefinition; audit: PlanAuditEntry }> {
  const sealed = assertSealed(admin);
  const invalid = validatePlanChange(current, change);
  if (invalid) throw new ApiError(400, "invalido", invalid);
  const after = applyPlanChange(current, change);
  const audit: PlanAuditEntry = {
    adminUserId: sealed.userId, at: now, planId: current.id,
    before: current, after, reason: "alteração administrativa",
  };
  if (current.id === "premium" && change.active === true) {
    const store = internalApprovalStore();
    if (!store || !opts.approvalId) {
      throw new ApiError(403, "sem_aprovacao",
        "Premium exige aprovação comercial persistida.");
    }
    const approval = await store.find(opts.approvalId);
    if (!approval || approval.planId !== current.id ||
        approval.decision !== "aprovada" || approval.consumedAt ||
        (approval.expiresAt && approval.expiresAt <= now)) {
      throw new ApiError(403, "sem_aprovacao",
        "Aprovação inexistente, revogada, expirada ou de outro plano.");
    }
    audit.reason = `aprovação comercial ${approval.id}: ${approval.reason}`;
    const consumed = await store.consumeAndActivate(
      approval.id, current.id, audit);
    if (!consumed) {
      throw new ApiError(409, "aprovacao_consumida",
        "Aprovação já consumida.");
    }
  }
  return { plan: after, audit };
}

/**
 * Adaptador interno confiável: obtido da camada de banco do
 * projeto, nunca injetado pelo chamador/cliente. Sem conexão
 * transacional real configurada, devolve null e a ativação do
 * Premium permanece bloqueada. A transação real executa, numa
 * única transação: SELECT ... FOR UPDATE da aprovação, valida
 * plano/decisão/validade/consumo, consome condicionalmente,
 * atualiza plans e grava plan_audit_log com approval_id;
 * qualquer falha provoca rollback integral.
 */
function internalApprovalStore(): ApprovalStore | null {
  return null; // ligado somente com banco real autorizado
}
