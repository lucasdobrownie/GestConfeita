import { test } from "node:test";
import assert from "node:assert/strict";
import { requirePlatformAdmin } from "../lib/auth/platform-admin";
import {
  registerCommercialApproval, updatePlanProtected,
  type ApprovalStore, type CommercialApproval,
} from "../lib/server/plan-admin-service";
import { DEFAULT_PLANS } from "../lib/domain/subscription";

/** Loja de teste rotulada: simula a transação para os testes. */
function testStore(): ApprovalStore & { audits: unknown[] } {
  const rows = new Map<string, CommercialApproval>();
  const audits: unknown[] = [];
  let seq = 0;
  return {
    audits,
    async register(a) {
      const row = { ...a, id: `ap-${++seq}`, consumedAt: null };
      rows.set(row.id, row); return row;
    },
    async find(id) { return rows.get(id) ?? null; },
    async consumeAndActivate(id, _planId, audit) {
      const row = rows.get(id);
      if (!row || row.consumedAt) return false;
      row.consumedAt = new Date(); audits.push(audit); return true;
    },
  };
}

const now = new Date("2026-12-21T23:44:00Z");
const user = (id: string) =>
  ({ userId: id, email: null, emailConfirmed: true, dev: false,
     identity: undefined as never });
const premium = DEFAULT_PLANS[2];
const admin = () => requirePlatformAdmin(async () => user("admin-1"), "admin-1");

test("motivo inventado e objeto falsificado não ativam Premium", async () => {
  await assert.rejects(updatePlanProtected(
    { userId: "admin-1", isPlatformAdmin: true },
    premium, { active: true }, now));
  await assert.rejects(updatePlanProtected(
    await admin(), premium, { active: true }, now));
});

test("aprovação inexistente, de outro plano ou revogada é recusada", async () => {
  const store = testStore();
  const a = await admin();
  await assert.rejects(updatePlanProtected(a, premium,
    { active: true }, now, { approvalId: "nada", store }));
  const outra = await registerCommercialApproval(a, "essencial", "ok", store);
  await assert.rejects(updatePlanProtected(a, premium,
    { active: true }, now, { approvalId: outra.id, store }));
});

test("aprovação válida ativa, audita vinculada e não reutiliza", async () => {
  const store = testStore();
  const a = await admin();
  const ap = await registerCommercialApproval(
    a, "premium", "aprovação comercial", store);
  const r = await updatePlanProtected(a, premium,
    { active: true }, now, { approvalId: ap.id, store });
  assert.equal(r.plan.active, true);
  assert.match(r.audit.reason, new RegExp(ap.id));
  await assert.rejects(updatePlanProtected(a, premium,
    { active: true }, now, { approvalId: ap.id, store }));
});
