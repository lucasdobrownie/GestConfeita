import { test } from "node:test";
import assert from "node:assert/strict";
import { requirePlatformAdmin } from "../lib/auth/platform-admin";
import {
  registerCommercialApproval, updatePlanProtected,
} from "../lib/server/plan-admin-service";
import { DEFAULT_PLANS } from "../lib/domain/subscription";

const now = new Date("2026-12-21T23:47:00Z");
const user = (id: string) =>
  ({ userId: id, email: null, emailConfirmed: true, dev: false,
     identity: undefined as never });
const [essencial, , premium] = DEFAULT_PLANS;
const admin = () => requirePlatformAdmin(async () => user("admin-1"), "admin-1");

test("sem adaptador real, Premium bloqueado e store falso não injeta", async () => {
  const a = await admin();
  await assert.rejects(updatePlanProtected(a, premium,
    { active: true }, now, { approvalId: "ap-1" }));
  await assert.rejects(registerCommercialApproval(a, "premium", "ok"));
  await assert.rejects(updatePlanProtected(
    { userId: "admin-1", isPlatformAdmin: true },
    premium, { active: true }, now));
});

test("alteração não-Premium preservada com auditoria", async () => {
  const a = await admin();
  const r = await updatePlanProtected(a, essencial, { priceCents: 3490 }, now);
  assert.equal(r.plan.priceCents, 3490);
  assert.equal(r.audit.before.priceCents, 2990);
});
