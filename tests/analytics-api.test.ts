import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  createAnalyticsGoal, getAnalyticsCsv, getAnalyticsDashboard,
  getAnalyticsReport, listAnalyticsGoals,
  updateAnalyticsSettings,
} from "../lib/repositories/analytics";
import { getFinanceReport }
  from "../lib/repositories/finance-reports";

// Fase 8 — integração do orquestrador: painel/relatórios/CSV com a
// mesma permissão (financeiro restrito a owner/admin por padrão,
// liberação opcional para member, viewer só operacional), metas com
// realizado, financeiro igual à Fase 7 e volume sem truncamento.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const owner = { userId: "a1111111-1111-4111-8111-111111111111",
  companyId: A };
const member = { userId: "a2222222-2222-4222-8222-222222222222",
  companyId: A };
const viewer = { userId: "a3333333-3333-4333-8333-333333333333",
  companyId: A };
const ctxB = { userId: "b1111111-1111-4111-8111-111111111111",
  companyId: B };
const NOW = new Date("2026-12-16T15:00:00.000Z");

let db: Database;
before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-analytics-api'),
      ('${B}','Empresa B','empresa-b-analytics-api');
    insert into public.profiles(id,display_name) values
      ('${owner.userId}','Dona'),('${member.userId}','Equipe'),
      ('${viewer.userId}','Leitora'),('${ctxB.userId}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${owner.userId}','owner'),
      ('${A}','${member.userId}','member'),
      ('${A}','${viewer.userId}','viewer'),
      ('${B}','${ctxB.userId}','owner');
    -- created_at fixo no NOW do teste: sem isso, rodar a suíte após a
    -- meia-noite joga os clientes para fora do período e o teste quebra.
    insert into public.customers(company_id,name,created_at)
      select '${A}', 'Cliente volume ' || g,
        '2026-12-16T15:00:00.000Z'::timestamptz
      from generate_series(1,300) g;
  `);
});
after(async () => { await db.close(); });

const moneyCards = (r: any) =>
  r.cards.filter((c: any) => c.format === "money");

test("painel owner tem meta/período/fuso; member/viewer sem money",
  async () => {
    const own = await getAnalyticsDashboard(db, owner,
      { period: "mes" }, { now: NOW });
    assert.equal(own.meta.timezone.length > 0, true);
    assert.equal(own.meta.permissions.financial, true);
    assert.ok(own.meta.periodLabel.length > 0);
    const mem = await getAnalyticsReport(db, member,
      { period: "mes", section: "financeiro" }, { now: NOW });
    assert.equal(mem.meta.permissions.financial, false);
    assert.equal(moneyCards(mem).length, 0,
      "member não recebe card monetário financeiro");
    const vie = await getAnalyticsDashboard(db, viewer,
      { period: "mes" }, { now: NOW });
    assert.equal(vie.meta.permissions.customerNames, false);
    assert.equal(moneyCards(vie).length, 0);
  });

test("CSV igual à tela e respeita permissão", async () => {
  const { csv } = await getAnalyticsCsv(db, member,
    { period: "mes", section: "financeiro" }, { now: NOW });
  assert.ok(csv.includes("Fuso"));
  assert.ok(!csv.includes("Lucro do período"),
    "CSV do member não vaza lucro");
  const own = await getAnalyticsCsv(db, owner,
    { period: "mes", section: "financeiro" }, { now: NOW });
  assert.ok(own.csv.includes("Lucro do período"));
});

test("financeiro do painel bate com a Fase 7", async () => {
  const report = await getAnalyticsReport(db, owner,
    { period: "personalizado", from: "2026-12-01",
      to: "2026-12-16", section: "financeiro" }, { now: NOW });
  const fin = await getFinanceReport(db, owner,
    { from: "2026-12-01", to: "2026-12-16" } as any, { now: NOW });
  const lucro = report.cards.find((c: any) =>
    c.key === "fin_lucro");
  assert.equal(lucro.value, fin!.competence.lucroCents);
  const fat = report.cards.find((c: any) =>
    c.key === "fin_faturamento");
  assert.equal(fat.value, fin!.competence.faturamentoCents);
});

test("meta money entra em centavos e volta em centavos; member não vê meta de lucro",
  async () => {
    const goal = await createAnalyticsGoal(db, owner, {
      metricKey: "lucro_mensal", targetValue: 500000,
      periodKind: "mensal",
    });
    assert.equal(goal.targetValue, 500000);
    const ownGoals = await listAnalyticsGoals(db, owner);
    assert.ok(ownGoals.items.some((g: any) =>
      g.metricKey === "lucro_mensal"));
    const memGoals = await listAnalyticsGoals(db, member);
    assert.ok(!memGoals.items.some((g: any) =>
      g.metricKey === "lucro_mensal"));
    const dash = await getAnalyticsDashboard(db, owner,
      { period: "mes" }, { now: NOW });
    const g = dash.goals.find((x: any) =>
      x.metricKey === "lucro_mensal");
    assert.ok(g);
    assert.equal(g.targetValue, 500000);
    assert.ok(g.state.length > 0);
  });

test("liberação opcional: member passa a ver financeiro", async () => {
  await updateAnalyticsSettings(db, owner,
    { memberFinancial: true, staleItemWindowDays: 45 });
  const mem = await getAnalyticsReport(db, member,
    { period: "mes", section: "financeiro" }, { now: NOW });
  assert.equal(mem.meta.permissions.financial, true);
  assert.ok(moneyCards(mem).length > 0);
  await updateAnalyticsSettings(db, owner,
    { memberFinancial: false });
});

test("volume sem truncamento e isolamento entre empresas",
  async () => {
    const report = await getAnalyticsReport(db, owner,
      { period: "mes", section: "clientes" }, { now: NOW });
    const novos = report.cards.find((c: any) =>
      c.key === "clientes_novos");
    assert.equal(novos.value, 300);
    const other = await getAnalyticsReport(db, ctxB,
      { period: "mes", section: "clientes" }, { now: NOW });
    const novosB = other.cards.find((c: any) =>
      c.key === "clientes_novos");
    assert.equal(novosB.value, 0);
  });

test("seção/período inválidos são recusados", async () => {
  await assert.rejects(
    getAnalyticsReport(db, owner, { section: "loja" },
      { now: NOW }),
    (e: any) => e.code === "secao_invalida");
  await assert.rejects(
    getAnalyticsReport(db, owner,
      { period: "personalizado", from: "2020-01-01",
        to: "2026-12-16" }, { now: NOW }),
    (e: any) => e.code === "periodo_muito_longo");
});
