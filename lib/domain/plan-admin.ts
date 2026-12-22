/**
 * Regras puras do catálogo de planos. Sem autorização aqui:
 * quem pode operar é decidido só na camada server-side
 * (lib/server/plan-admin-service.ts), após requirePlatformAdmin.
 * Nenhuma propriedade de objeto vinda do cliente concede nada.
 */
import type { PlanDefinition } from "./subscription";

export interface PlanAuditEntry {
  adminUserId: string;
  at: Date;
  planId: string;
  before: PlanDefinition;
  after: PlanDefinition;
  reason: string;
}

export function validatePlanChange(
  current: PlanDefinition,
  change: Partial<Pick<PlanDefinition, "priceCents" | "limits" | "active">>,
): string | null {
  if (change.priceCents !== undefined &&
      (!Number.isInteger(change.priceCents) || change.priceCents < 0)) {
    return "Preço inválido.";
  }
  return null;
}

export function applyPlanChange(
  current: PlanDefinition,
  change: Partial<Pick<PlanDefinition, "priceCents" | "limits" | "active">>,
): PlanDefinition {
  return { ...current, ...change };
}
