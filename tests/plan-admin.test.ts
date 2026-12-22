import { test } from "node:test";
import assert from "node:assert/strict";
import { listPlansForAdmin, updatePlan } from "../lib/domain/plan-admin";
import { DEFAULT_PLANS } from "../lib/domain/subscription";

const admin = { userId: "admin-1", isPlatformAdmin: true };
const comum = { userId: "user-1", isPlatformAdmin: false };
const now = new Date("2026-12-21T23:31:00Z");
const essencial = DEFAULT_PLANS[0];
const premium = DEFAULT_PLANS[2];

test("admin da plataforma consulta e altera com auditoria", () => {
  assert.equal(listPlansForAdmin(admin, DEFAULT_PLANS)?.length, 3);
  const r = updatePlan(admin, essencial, { priceCents: 3490 }, now);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.plan.priceCents, 3490);
  assert.equal(r.audit.before.priceCents, 2990);
  assert.equal(r.audit.after.priceCents, 3490);
  assert.equal(r.audit.adminUserId, "admin-1");
  assert.equal(r.audit.at, now);
});

test("usuário comum/admin de empresa não consulta nem escreve", () => {
  assert.equal(listPlansForAdmin(comum, DEFAULT_PLANS), null);
  assert.equal(updatePlan(comum, essencial, { priceCents: 1 }, now).ok, false);
});

test("Premium não ativa sem aprovação comercial", () => {
  assert.equal(updatePlan(admin, premium, { active: true }, now).ok, false);
  assert.equal(
    updatePlan(admin, premium, { active: true }, now,
      { premiumCommercialApproval: true }).ok, true);
});

test("preço inválido é recusado", () => {
  assert.equal(updatePlan(admin, essencial, { priceCents: -1 }, now).ok, false);
});
