import { test } from "node:test";
import assert from "node:assert/strict";
import { requirePlatformAdmin } from "../lib/auth/platform-admin";
import { updatePlanProtected } from "../lib/server/plan-admin-service";
import { DEFAULT_PLANS } from "../lib/domain/subscription";

const now = new Date("2026-12-21T23:37:00Z");
const user = (id: string) =>
  ({ userId: id, email: null, emailConfirmed: true, dev: false,
     identity: undefined as never });
const essencial = DEFAULT_PLANS[0];
const premium = DEFAULT_PLANS[2];

test("objeto falsificado não obtém privilégio", () => {
  for (const fake of [
    { userId: "admin-1", isPlatformAdmin: true },
    { userId: "admin-1", premiumCommercialApproval: true },
    null, "admin-1",
  ]) {
    assert.throws(
      () => updatePlanProtected(fake, essencial, { priceCents: 1 }, now));
  }
});

test("admin selado altera com auditoria completa", async () => {
  const admin = await requirePlatformAdmin(
    async () => user("admin-1"), "admin-1");
  const r = updatePlanProtected(admin, essencial, { priceCents: 3490 }, now);
  assert.equal(r.plan.priceCents, 3490);
  assert.equal(r.audit.before.priceCents, 2990);
  assert.equal(r.audit.adminUserId, "admin-1");
  assert.ok(r.audit.reason.length > 0);
});

test("Premium exige aprovação registrada com motivo", async () => {
  const admin = await requirePlatformAdmin(
    async () => user("admin-1"), "admin-1");
  assert.throws(
    () => updatePlanProtected(admin, premium, { active: true }, now));
  const r = updatePlanProtected(admin, premium, { active: true }, now,
    { reason: "aprovação comercial registrada" });
  assert.equal(r.plan.active, true);
  assert.equal(r.audit.reason, "aprovação comercial registrada");
});
