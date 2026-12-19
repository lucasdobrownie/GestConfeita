import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PLANS, activateAfterProviderConfirmation, canOperate,
  canReadAndExport, canStartTrial, effectiveStatus, graceEndsAt,
  requestCancellation, startTrial, trialEndsAt, withinPlanLimit,
} from "../lib/domain/subscription";

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-12-19T12:00:00Z");

test("planos de referência da especificação, configuráveis", () => {
  assert.deepEqual(
    DEFAULT_PLANS.map((p) => [p.id, p.priceCents]),
    [["essencial", 2990], ["profissional", 5990], ["premium", 9990]],
  );
});

test("teste de 14 dias sem cartão, uma vez por empresa", () => {
  assert.equal(canStartTrial(null), true);
  const s = startTrial("essencial", t0);
  assert.equal(s.currentPeriodEndsAt?.getTime(), t0.getTime() + 14 * DAY);
  assert.equal(trialEndsAt(t0).getTime(), t0.getTime() + 14 * DAY);
  assert.equal(canStartTrial(s), false);
  assert.equal(effectiveStatus(s, new Date(t0.getTime() + 13 * DAY)), "teste");
});

test("tolerância de 3 dias e bloqueio preservando consulta/exportação", () => {
  const s = activateAfterProviderConfirmation(
    startTrial("profissional", t0), new Date(t0.getTime() + 30 * DAY),
  );
  const end = s.currentPeriodEndsAt!;
  assert.equal(graceEndsAt(end).getTime(), end.getTime() + 3 * DAY);
  assert.equal(effectiveStatus(s, new Date(end.getTime() + 2 * DAY)), "tolerancia");
  assert.equal(canOperate(s, new Date(end.getTime() + 2 * DAY)), true);
  assert.equal(effectiveStatus(s, new Date(end.getTime() + 4 * DAY)), "bloqueada");
  assert.equal(canOperate(s, new Date(end.getTime() + 4 * DAY)), false);
  assert.equal(canReadAndExport(), true);
});

test("cancelamento respeita o período pago, sem nova cobrança", () => {
  const s = requestCancellation(activateAfterProviderConfirmation(
    startTrial("premium", t0), new Date(t0.getTime() + 30 * DAY),
  ));
  assert.equal(effectiveStatus(s, new Date(t0.getTime() + 10 * DAY)), "cancelada");
  assert.equal(canOperate(s, new Date(t0.getTime() + 10 * DAY)), true);
  assert.equal(effectiveStatus(s, new Date(t0.getTime() + 31 * DAY)), "bloqueada");
});

test("limite do plano: teto nulo sem limite, uso abaixo do teto passa", () => {
  const plan = { ...DEFAULT_PLANS[0], limits: { produtos: 100, usuarios: null } };
  assert.equal(withinPlanLimit(plan, "produtos", 99), true);
  assert.equal(withinPlanLimit(plan, "produtos", 100), false);
  assert.equal(withinPlanLimit(plan, "usuarios", 100000), true);
});
