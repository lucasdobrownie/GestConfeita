import { test } from "node:test";
import assert from "node:assert/strict";
import { availablePlans, prepareRegistration } from "../lib/domain/registration";

const now = new Date("2026-12-19T12:00:00Z");
const valid = {
  companyName: "Doceria Exemplo",
  ownerName: "Maria Exemplo",
  ownerEmail: "Maria@Exemplo.com.br",
  planId: "essencial",
};

test("cadastro válido prepara empresa, owner e teste de 14 dias", () => {
  const r = prepareRegistration(valid, now);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.registration.ownerRole, "owner");
  assert.equal(r.registration.ownerEmail, "maria@exemplo.com.br");
  assert.equal(r.registration.subscription.status, "teste");
  assert.equal(r.registration.persisted, false);
});

test("Premium indisponível; Essencial e Profissional disponíveis", () => {
  assert.deepEqual(availablePlans().map((p) => p.id), ["essencial", "profissional"]);
  const r = prepareRegistration({ ...valid, planId: "premium" }, now);
  assert.equal(r.ok, false);
});

test("dados inválidos são recusados com erros claros", () => {
  const r = prepareRegistration(
    { companyName: "", ownerName: "", ownerEmail: "sem-arroba", planId: "x" }, now,
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.errors.length, 4);
});
