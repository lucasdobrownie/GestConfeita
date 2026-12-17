import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// Fase 7, etapa 1 — rotas /api/finance/** com o contexto privado de
// desenvolvimento (owner do seed dev, rotulado como exemplo).

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";
delete process.env.GESTCONFEITA_SEED_DEV;

let overview: any, accounts: any, entries: any, settlements: any;
let reverse: any, cashFlow: any;
before(async () => {
  overview = await import("../app/api/finance/overview/route");
  accounts = await import("../app/api/finance/accounts/route");
  entries = await import("../app/api/finance/entries/route");
  settlements = await import("../app/api/finance/settlements/route");
  reverse = await import(
    "../app/api/finance/settlements/[id]/reverse/route");
  cashFlow = await import("../app/api/finance/cash-flow/route");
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

test("API financeira: conta, título, baixa, visão geral e estorno", async () => {
  const bad = await entries.POST(req("http://local/api/finance/entries", {
    kind: "errado", description: "", amount: -1,
  }));
  assert.equal(bad.status, 400);

  const overviewRes = await overview.GET();
  assert.equal(overviewRes.status, 200);
  const initial = await overviewRes.json();
  assert.equal(initial.role, "owner");
  assert.equal(initial.categories.length, 24);
  assert.equal(initial.accounts.length, 0);

  const accountRes = await accounts.POST(
    req("http://local/api/finance/accounts", {
      name: "Caixa API teste", kind: "caixa", openingBalance: 50,
    }));
  assert.equal(accountRes.status, 201);
  const account = await accountRes.json();
  assert.equal(account.balanceCents, 5000);

  const today = initial.today as string;
  const entryRes = await entries.POST(
    req("http://local/api/finance/entries", {
      kind: "receber", description: "Título via API",
      accrualDate: today, dueDate: today, amount: 200,
      idempotencyKey: "api-titulo-0001",
    }));
  assert.equal(entryRes.status, 201);
  const { entry } = await entryRes.json();

  const settlementRes = await settlements.POST(
    req("http://local/api/finance/settlements", {
      accountId: account.id, direction: "entrada", amount: 200,
      method: "pix",
      allocations: [{ entryId: entry.id, amount: 200 }],
      idempotencyKey: "api-baixa-0001",
    }));
  assert.equal(settlementRes.status, 201);
  const { settlement } = await settlementRes.json();
  assert.equal(settlement.advanceCents, 0);

  const after = await (await overview.GET()).json();
  assert.equal(after.totals.balanceCents, 25000);
  assert.equal(after.openEntries.length, 0);

  const flow = await (await cashFlow.GET(
    req("http://local/api/finance/cash-flow"))).json();
  assert.equal(flow.realizedTotals.inflowCents, 20000);
  assert.equal(flow.balanceCents, 25000);

  const reverseRes = await reverse.POST(
    req(`http://local/api/finance/settlements/${settlement.id}/reverse`, {
      reason: "Teste de estorno via API",
      idempotencyKey: "api-estorno-0001",
    }),
    { params: Promise.resolve({ id: settlement.id }) });
  assert.equal(reverseRes.status, 201);
  const final = await (await overview.GET()).json();
  assert.equal(final.totals.balanceCents, 5000);
  assert.equal(final.openEntries.length, 1);
});
