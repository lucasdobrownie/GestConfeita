import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AnalyticsError, DEFAULT_ANALYTICS_SETTINGS, GOAL_METRICS,
  GOAL_METRIC_KEYS, analyticsPermissions, goalProgress, ratio,
  resolveAnalyticsPeriod, validateAnalyticsSettings,
  validateGoalTarget, variation,
} from "../lib/domain/analytics";

// Fase 8, etapas 1–2 — domínio puro de período/comparativo/
// variação/permissões/metas (plano fase8 §2, §3.8, §4.1, §4.4).
// Datas fixas de teste; nenhum dado real.

test("hoje compara com ontem; comparação desligada devolve null", () => {
  const p = resolveAnalyticsPeriod({ period: "hoje" }, "2026-12-16");
  assert.deepEqual(p, {
    key: "hoje", label: "Hoje",
    from: "2026-12-16", to: "2026-12-16",
    comparison: { from: "2026-12-15", to: "2026-12-15",
      label: "Ontem" },
  });
  const off = resolveAnalyticsPeriod(
    { period: "hoje", compare: false }, "2026-12-16");
  assert.equal(off.comparison, null);
  // Virada de ano.
  const jan = resolveAnalyticsPeriod({ period: "hoje" }, "2027-01-01");
  assert.equal(jan.comparison?.from, "2026-12-31");
});

test("7 dias: hoje e os 6 anteriores contra os 7 anteriores", () => {
  const p = resolveAnalyticsPeriod({ period: "7dias" }, "2026-12-16");
  assert.equal(p.from, "2026-12-10");
  assert.equal(p.to, "2026-12-16");
  assert.deepEqual(
    [p.comparison?.from, p.comparison?.to],
    ["2026-12-03", "2026-12-09"]);
});

test("mês atual parcial compara com mês anterior até o mesmo dia", () => {
  const p = resolveAnalyticsPeriod({ period: "mes" }, "2026-12-16");
  assert.deepEqual([p.from, p.to], ["2026-12-01", "2026-12-16"]);
  assert.deepEqual(
    [p.comparison?.from, p.comparison?.to],
    ["2026-11-01", "2026-11-16"]);
  // 31/03 compara com fevereiro inteiro (limitado ao fim do mês),
  // nunca com dia inexistente nem mês completo contra parcial.
  const mar = resolveAnalyticsPeriod({ period: "mes" }, "2027-03-31");
  assert.deepEqual(
    [mar.comparison?.from, mar.comparison?.to],
    ["2027-02-01", "2027-02-28"]);
  const leap = resolveAnalyticsPeriod({ period: "mes" }, "2028-03-30");
  assert.equal(leap.comparison?.to, "2028-02-29");
  // Janeiro compara com dezembro do ano anterior.
  const jan = resolveAnalyticsPeriod({ period: "mes" }, "2027-01-15");
  assert.deepEqual(
    [jan.comparison?.from, jan.comparison?.to],
    ["2026-12-01", "2026-12-15"]);
  // Padrão do painel sem período: mês atual.
  assert.equal(resolveAnalyticsPeriod({}, "2026-12-16").key, "mes");
});

test("mês anterior completo compara com o anterior a ele completo", () => {
  const p = resolveAnalyticsPeriod(
    { period: "mes_anterior" }, "2026-12-16");
  assert.deepEqual([p.from, p.to], ["2026-11-01", "2026-11-30"]);
  assert.deepEqual(
    [p.comparison?.from, p.comparison?.to],
    ["2026-10-01", "2026-10-31"]);
  const jan = resolveAnalyticsPeriod(
    { period: "mes_anterior" }, "2027-01-10");
  assert.deepEqual([jan.from, jan.to], ["2026-12-01", "2026-12-31"]);
  assert.deepEqual(
    [jan.comparison?.from, jan.comparison?.to],
    ["2026-11-01", "2026-11-30"]);
});

test("personalizado compara com período anterior de mesma duração", () => {
  const p = resolveAnalyticsPeriod(
    { period: "personalizado", from: "2026-12-10", to: "2026-12-16" },
    "2026-12-16");
  assert.deepEqual(
    [p.comparison?.from, p.comparison?.to],
    ["2026-12-03", "2026-12-09"]);
  // from/to sem period também é personalizado; um dia só compara
  // com o dia anterior.
  const one = resolveAnalyticsPeriod(
    { from: "2026-12-16", to: "2026-12-16" }, "2026-12-16");
  assert.equal(one.key, "personalizado");
  assert.equal(one.comparison?.from, "2026-12-15");
  // Ano bissexto inteiro cabe no teto de 366 dias.
  const year = resolveAnalyticsPeriod(
    { from: "2028-01-01", to: "2028-12-31" }, "2028-12-31");
  assert.deepEqual(
    [year.comparison?.from, year.comparison?.to],
    ["2026-12-31", "2027-12-31"]);
});

test("período inválido, futuro ou longo demais é erro com código", () => {
  const code = (fn: () => unknown) => {
    try { fn(); return null; }
    catch (e) {
      assert.ok(e instanceof AnalyticsError);
      assert.equal((e as AnalyticsError).status, 400);
      return (e as AnalyticsError).code;
    }
  };
  assert.equal(code(() => resolveAnalyticsPeriod(
    { period: "personalizado", from: "2026-12-16" }, "2026-12-16")),
    "periodo_invalido");
  assert.equal(code(() => resolveAnalyticsPeriod(
    { from: "2026-12-16", to: "2026-12-10" }, "2026-12-16")),
    "periodo_invalido");
  assert.equal(code(() => resolveAnalyticsPeriod(
    { from: "2026-12-10", to: "2026-12-20" }, "2026-12-16")),
    "periodo_invalido");
  assert.equal(code(() => resolveAnalyticsPeriod(
    { from: "2026-02-30", to: "2026-03-01" }, "2026-12-16")),
    "periodo_invalido");
  assert.equal(code(() => resolveAnalyticsPeriod(
    { from: "10/12/2026", to: "2026-12-16" }, "2026-12-16")),
    "periodo_invalido");
  assert.equal(code(() => resolveAnalyticsPeriod(
    { from: "2025-01-01", to: "2026-01-02" }, "2026-12-16")),
    "periodo_muito_longo");
  assert.equal(code(() => resolveAnalyticsPeriod(
    { period: "ano" as never }, "2026-12-16")), "periodo_invalido");
  assert.equal(code(() => resolveAnalyticsPeriod({}, "16/12/2026")),
    "periodo_invalido");
});

test("variação: percentual só com base positiva", () => {
  assert.deepEqual(variation(150, 100),
    { delta: 50, percent: 50, note: null });
  assert.deepEqual(variation(80, 100),
    { delta: -20, percent: -20, note: null });
  assert.deepEqual(variation(100, 100),
    { delta: 0, percent: 0, note: null });
  // Base zero: diferença absoluta, sem percentual inventado.
  const novo = variation(500, 0);
  assert.equal(novo.delta, 500);
  assert.equal(novo.percent, null);
  assert.match(novo.note ?? "", /sem base/);
  const negativoSemBase = variation(-500, 0);
  assert.equal(negativoSemBase.percent, null);
  assert.match(negativoSemBase.note ?? "", /sem base/);
  // Ambos zero.
  assert.deepEqual(variation(0, 0), {
    delta: 0, percent: null,
    note: "sem movimento nos dois períodos",
  });
  // Base negativa (lucro anterior negativo): percentual inverteria
  // o sentido, fica null com nota.
  const baseNegativa = variation(100, -50);
  assert.equal(baseNegativa.delta, 150);
  assert.equal(baseNegativa.percent, null);
  assert.equal(baseNegativa.note, "base anterior negativa");
  assert.throws(() => variation(Number.NaN, 1), AnalyticsError);
});

test("razão: denominador zero é null, nunca 0 silencioso", () => {
  assert.equal(ratio(1, 4), 0.25);
  assert.equal(ratio(0, 4), 0);
  assert.equal(ratio(5, 0), null);
  assert.equal(ratio(0, 0), null);
});

test("permissões: matriz restritiva por padrão (decisão do usuário)", () => {
  const defaults = { ...DEFAULT_ANALYTICS_SETTINGS };
  for (const role of ["owner", "admin"]) {
    assert.deepEqual(analyticsPermissions(role, defaults), {
      operational: true, commercial: true, financial: true,
      customerNames: true, canConfigure: true,
    });
  }
  // Member: operação + quantidades + nomes, sem valores sensíveis.
  assert.deepEqual(analyticsPermissions("member", defaults), {
    operational: true, commercial: false, financial: false,
    customerNames: true, canConfigure: false,
  });
  // Liberação opcional de owner/admin, bloco a bloco.
  const released = analyticsPermissions("member", {
    ...defaults, memberCommercial: true,
  });
  assert.equal(released.commercial, true);
  assert.equal(released.financial, false);
  assert.equal(analyticsPermissions("member", {
    ...defaults, memberFinancial: true,
  }).financial, true);
  // Viewer: só operacional resumido, sem nomes nem valores.
  assert.deepEqual(analyticsPermissions("viewer", defaults), {
    operational: true, commercial: false, financial: false,
    customerNames: false, canConfigure: false,
  });
  assert.equal(analyticsPermissions("viewer", {
    ...defaults, viewerOperational: false,
  }).operational, false);
  // Sem configurações gravadas valem os padrões; papel desconhecido
  // não vê nada.
  assert.equal(analyticsPermissions("member").financial, false);
  assert.deepEqual(analyticsPermissions("desconhecido", defaults), {
    operational: false, commercial: false, financial: false,
    customerNames: false, canConfigure: false,
  });
});

test("configurações: padrões e validação das janelas", () => {
  assert.deepEqual(DEFAULT_ANALYTICS_SETTINGS, {
    recurrenceWindowDays: 90, inactivityWindowDays: 90,
    staleStockWindowDays: 90, birthdayNoticeDays: 30,
    memberCommercial: false, memberFinancial: false,
    viewerOperational: true,
  });
  assert.equal(
    validateAnalyticsSettings(DEFAULT_ANALYTICS_SETTINGS), null);
  assert.match(validateAnalyticsSettings({
    ...DEFAULT_ANALYTICS_SETTINGS, recurrenceWindowDays: 0,
  }) ?? "", /recorrência/);
  assert.match(validateAnalyticsSettings({
    ...DEFAULT_ANALYTICS_SETTINGS, birthdayNoticeDays: 400,
  }) ?? "", /aniversário/);
  assert.match(validateAnalyticsSettings({
    ...DEFAULT_ANALYTICS_SETTINGS, inactivityWindowDays: 1.5,
  }) ?? "", /inatividade/);
});

test("metas: catálogo fechado com direção, unidade e sensibilidade", () => {
  assert.deepEqual([...GOAL_METRIC_KEYS].sort(), [
    "caixa_minimo", "clientes_recorrentes_90d",
    "encomendas_entregues_mes", "faturamento_mensal", "lucro_mensal",
    "margem_contribuicao_pct", "perda_producao_pct_max",
    "rupturas_max", "ticket_medio_mensal",
  ]);
  assert.equal(GOAL_METRICS.perda_producao_pct_max.direction,
    "menor_melhor");
  assert.equal(GOAL_METRICS.rupturas_max.direction, "menor_melhor");
  assert.equal(GOAL_METRICS.faturamento_mensal.direction,
    "maior_melhor");
  assert.equal(GOAL_METRICS.margem_contribuicao_pct.unit, "percentual");
  assert.equal(GOAL_METRICS.lucro_mensal.sensitivity, "financial");
  assert.equal(GOAL_METRICS.faturamento_mensal.sensitivity,
    "commercial");
  assert.equal(GOAL_METRICS.encomendas_entregues_mes.sensitivity,
    "operational");
  assert.deepEqual(GOAL_METRICS.clientes_recorrentes_90d.periodKinds,
    ["janela_movel"]);
});

test("alvo da meta validado conforme a métrica", () => {
  assert.equal(validateGoalTarget("faturamento_mensal", 10000), null);
  assert.match(validateGoalTarget("faturamento_mensal", 0) ?? "",
    /maior que zero/);
  assert.match(validateGoalTarget("lucro_mensal", -1) ?? "",
    /negativo/);
  assert.equal(validateGoalTarget("lucro_mensal", 0), null);
  assert.equal(validateGoalTarget("perda_producao_pct_max", 0), null);
  assert.match(
    validateGoalTarget("margem_contribuicao_pct", 101) ?? "", /100/);
  assert.match(
    validateGoalTarget("encomendas_entregues_mes", 10.5) ?? "",
    /inteiro/);
  assert.throws(() => validateGoalTarget("meta_inventada", 1),
    AnalyticsError);
});

test("progresso maior_melhor: ritmo linear, atingida, sem meta/base", () => {
  // Metade do mês, metade do alvo: no ritmo.
  assert.deepEqual(goalProgress("faturamento_mensal", 10000, 5000, 0.5),
    { progress: 0.5, state: "no_ritmo", paceTarget: 5000,
      remaining: 5000 });
  assert.equal(goalProgress("faturamento_mensal", 10000, 3000, 0.5)
    .state, "abaixo_do_ritmo");
  const done = goalProgress("faturamento_mensal", 10000, 12000, 0.5);
  assert.equal(done.state, "atingida");
  assert.equal(done.progress, 1.2);
  assert.equal(done.remaining, -2000);
  // Sem meta e realizado não calculado não viram zero.
  assert.deepEqual(goalProgress("faturamento_mensal", null, 5000, 0.5),
    { progress: null, state: "sem_meta", paceTarget: null,
      remaining: null });
  assert.deepEqual(
    goalProgress("margem_contribuicao_pct", 30, null, 0.5),
    { progress: null, state: "sem_base", paceTarget: 15,
      remaining: null });
  // Alvo zero (lucro/caixa): sem percentual, estado pelo sinal.
  assert.deepEqual(goalProgress("lucro_mensal", 0, 100, 1),
    { progress: null, state: "atingida", paceTarget: 0,
      remaining: -100 });
  assert.equal(goalProgress("lucro_mensal", 0, -100, 1).state,
    "abaixo_do_ritmo");
  // Fração decorrida fora de 0–1 é limitada.
  assert.equal(goalProgress("faturamento_mensal", 100, 10, 2)
    .paceTarget, 100);
});

test("progresso menor_melhor: teto, distância e acima do limite", () => {
  const dentro = goalProgress("perda_producao_pct_max", 5, 3, 0.5);
  assert.equal(dentro.state, "no_ritmo");
  assert.equal(dentro.progress, 0.6); // 60% do limite consumido
  assert.equal(dentro.paceTarget, 5); // limite vale o período todo
  assert.equal(dentro.remaining, 2); // folga até o teto
  const acima = goalProgress("perda_producao_pct_max", 5, 7, 0.5);
  assert.equal(acima.state, "acima_do_limite");
  assert.equal(acima.remaining, -2);
  // Fim do período dentro do teto: atingida.
  assert.equal(goalProgress("rupturas_max", 2, 1, 1).state, "atingida");
  assert.equal(goalProgress("rupturas_max", 0, 0, 1).state, "atingida");
  assert.equal(goalProgress("rupturas_max", 0, 1, 0.5).state,
    "acima_do_limite");
  assert.equal(goalProgress("rupturas_max", 0, 1, 0.5).progress, null);
});
