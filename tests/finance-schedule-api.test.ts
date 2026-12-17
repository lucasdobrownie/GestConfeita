import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// Fase 7, etapa 3 — rotas de parcelamento, recorrência, extrato e
// conciliação com o contexto privado de desenvolvimento (owner do
// seed dev, rotulado como exemplo; extrato é exemplo de teste).

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";
delete process.env.GESTCONFEITA_SEED_DEV;

let accounts: any, entries: any, installmentsRoute: any, groups: any;
let rules: any, generate: any, imports: any, reconciliation: any;
let match: any, undo: any, sync: any, overview: any;
before(async () => {
  accounts = await import("../app/api/finance/accounts/route");
  entries = await import("../app/api/finance/entries/route");
  installmentsRoute = await import(
    "../app/api/finance/entries/[id]/installments/route");
  groups = await import("../app/api/finance/installment-groups/route");
  rules = await import("../app/api/finance/recurring-rules/route");
  generate = await import(
    "../app/api/finance/recurring-rules/generate/route");
  imports = await import("../app/api/finance/statement-imports/route");
  reconciliation = await import(
    "../app/api/finance/reconciliation/route");
  match = await import(
    "../app/api/finance/reconciliation/match/route");
  undo = await import("../app/api/finance/reconciliation/undo/route");
  sync = await import("../app/api/finance/notifications/sync/route");
  overview = await import("../app/api/finance/overview/route");
});
after(async () => {
  const { __resetDbForTests } = await import("../lib/db/client");
  await __resetDbForTests();
});

const req = (url: string, body?: unknown) => new Request(url, {
  method: body ? "POST" : "GET",
  headers: { "content-type": "application/json", origin: new URL(url).origin },
  body: body ? JSON.stringify(body) : undefined,
});

test("API etapa 3: parcelar, recorrência, extrato e conciliar", async () => {
  const initial = await (await overview.GET()).json();
  const today = initial.today as string;
  const account = await (await accounts.POST(
    req("http://local/api/finance/accounts", {
      name: "Banco API etapa3", kind: "banco", openingBalance: 0,
      isDefault: true,
    }))).json();

  const { entry } = await (await entries.POST(
    req("http://local/api/finance/entries", {
      kind: "pagar", description: "Equipamento API",
      accrualDate: today, dueDate: today, amount: 90,
      idempotencyKey: "api-etapa3-titulo",
    }))).json();
  const parcelRes = await installmentsRoute.POST(
    req(`http://local/api/finance/entries/${entry.id}/installments`, {
      count: 3, firstDueDate: "2027-01-10",
      idempotencyKey: "api-etapa3-parcelas",
    }), { params: Promise.resolve({ id: entry.id }) });
  assert.equal(parcelRes.status, 201);
  const parcelled = await parcelRes.json();
  assert.equal(parcelled.group.parcelsTotalCents, 9000);
  const groupList = await (await groups.GET()).json();
  assert.equal(groupList.items.length, 1);

  const ruleRes = await rules.POST(
    req("http://local/api/finance/recurring-rules", {
      kind: "pagar", description: "Internet API", amount: 120,
      frequency: "mensal", dayOfMonth: 15, startsOn: "2027-01-15",
    }));
  assert.equal(ruleRes.status, 201);
  const rule = await ruleRes.json();
  assert.equal(rule.rule.status, "ativa");
  const generated = await (await generate.POST(
    req("http://local/api/finance/recurring-rules/generate", {
      ruleId: rule.rule.id, horizonDate: "2027-03-31",
    }))).json();
  assert.ok(generated.createdTotal >= 1);
  const generatedAgain = await (await generate.POST(
    req("http://local/api/finance/recurring-rules/generate", {
      ruleId: rule.rule.id, horizonDate: "2027-03-31",
    }))).json();
  assert.equal(generatedAgain.createdTotal, 0);

  // Extrato de exemplo rotulado; importar não muda o saldo.
  const importRes = await imports.POST(
    req("http://local/api/finance/statement-imports", {
      accountId: account.id, format: "csv", fileName: "extrato.csv",
      content: [
        "Data;Histórico;Valor",
        "10/12/2026;Pix recebido exemplo;500,00",
      ].join("\n"),
    }));
  assert.equal(importRes.status, 201);
  const imported = await importRes.json();
  assert.equal(imported.inserted, 1);
  assert.equal(imported.accountBalanceCents, 0);
  const replay = await (await imports.POST(
    req("http://local/api/finance/statement-imports", {
      accountId: account.id, format: "csv", fileName: "extrato.csv",
      content: [
        "Data;Histórico;Valor",
        "10/12/2026;Pix recebido exemplo;500,00",
      ].join("\n"),
    }))).json();
  assert.equal(replay.replayed, true);

  let state = await (await reconciliation.GET(
    req(`http://local/api/finance/reconciliation?accountId=${account.id}`)))
    .json();
  assert.equal(state.totals.linesPending, 1);
  const line = state.lines[0];

  // Baixa correspondente via API de settlements e conciliação.
  const settlements = await import(
    "../app/api/finance/settlements/route");
  const { settlement } = await (await settlements.POST(
    req("http://local/api/finance/settlements", {
      accountId: account.id, direction: "entrada", amount: 500,
      method: "pix", description: "Pix recebido exemplo",
      settledAt: "2026-12-10T15:00:00.000Z",
      allocations: [], idempotencyKey: "api-etapa3-baixa",
    }))).json();
  const matchRes = await match.POST(
    req("http://local/api/finance/reconciliation/match", {
      statementLineId: line.id, settlementId: settlement.id,
    }));
  assert.equal(matchRes.status, 201);
  const matched = await matchRes.json();
  state = await (await reconciliation.GET(
    req(`http://local/api/finance/reconciliation?accountId=${account.id}`)))
    .json();
  assert.equal(state.totals.linesMatched, 1);
  const undoRes = await undo.POST(
    req("http://local/api/finance/reconciliation/undo", {
      matchId: matched.match.id, reason: "teste de desfazer",
    }));
  assert.equal(undoRes.status, 201);

  const syncRes = await sync.POST();
  assert.equal(syncRes.status, 200);
});
