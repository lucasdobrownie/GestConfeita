import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// Fase 7, etapa 4 — rotas de relatórios/fechamento/migração antiga
// com o contexto privado de desenvolvimento (owner do seed dev,
// rotulado como exemplo). Dados lançados aqui são de teste.

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";
delete process.env.GESTCONFEITA_SEED_DEV;

let reports: any, closings: any, reopen: any, corrections: any;
let legacy: any, legacyImport: any, legacyMigrate: any;
let accounts: any, entries: any, settlements: any, overview: any;
before(async () => {
  reports = await import("../app/api/finance/reports/route");
  closings = await import(
    "../app/api/finance/period-closings/route");
  reopen = await import(
    "../app/api/finance/period-closings/[id]/reopen/route");
  corrections = await import(
    "../app/api/finance/period-closings/corrections/route");
  legacy = await import("../app/api/finance/legacy/route");
  legacyImport = await import(
    "../app/api/finance/legacy/import/route");
  legacyMigrate = await import(
    "../app/api/finance/legacy/migrate/route");
  accounts = await import("../app/api/finance/accounts/route");
  entries = await import("../app/api/finance/entries/route");
  settlements = await import("../app/api/finance/settlements/route");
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

test("API etapa 4: relatório, CSV, fechamento, correção, legado",
  async () => {
    const initial = await (await overview.GET()).json();
    const today = initial.today as string;
    const month = today.slice(0, 7);
    const account = await (await accounts.POST(
      req("http://local/api/finance/accounts", {
        name: "Caixa API etapa 4", kind: "caixa",
        openingBalance: 0, isDefault: true,
      }))).json();
    const { entry } = await (await entries.POST(
      req("http://local/api/finance/entries", {
        kind: "pagar", description: "Despesa API etapa 4",
        accrualDate: today, dueDate: today, amount: 120,
        idempotencyKey: "api-etapa4-titulo",
      }))).json();
    const { settlement } = await (await settlements.POST(
      req("http://local/api/finance/settlements", {
        accountId: account.id, direction: "saida", amount: 120,
        method: "pix",
        allocations: [{ entryId: entry.id, amount: 120 }],
        idempotencyKey: "api-etapa4-baixa",
      }))).json();

    const reportRes = await reports.GET(
      req(`http://local/api/finance/reports?month=${month}`));
    assert.equal(reportRes.status, 200);
    const report = await reportRes.json();
    assert.equal(report.period.month, month);
    assert.equal(report.cash.outflowCents, 12000);
    assert.equal(report.frozen, false);

    const csvRes = await reports.GET(req(
      `http://local/api/finance/reports?month=${month}&format=csv`));
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get("content-type") ?? "",
      /text\/csv/);
    const csv = await csvRes.text();
    assert.ok(csv.includes("secao;item;detalhe;valor"));
    assert.ok(csv.includes("120,00"));

    const badMonth = await reports.GET(
      req("http://local/api/finance/reports?month=2027-13"));
    assert.equal(badMonth.status, 400);

    // Fechar o mês corrente congela; relatório vira versão frozen.
    const closeRes = await closings.POST(
      req("http://local/api/finance/period-closings", {
        month, reason: "Fechamento API de teste",
        idempotencyKey: "api-etapa4-fechar",
      }));
    assert.equal(closeRes.status, 201);
    const { closing } = await closeRes.json();
    const frozen = await (await reports.GET(
      req(`http://local/api/finance/reports?month=${month}`))).json();
    assert.equal(frozen.frozen, true);
    const list = await (await closings.GET()).json();
    assert.equal(list.items[0].month, month);

    // Reabrir (owner do seed dev) com motivo.
    const reopenRes = await reopen.POST(
      req(`http://local/api/finance/period-closings/${closing.id}/reopen`,
        { reason: "Reabertura API de teste" }),
      { params: Promise.resolve({ id: closing.id }) });
    assert.equal(reopenRes.status, 200);

    // Correção por estorno referenciando a baixa original.
    const correctionRes = await corrections.POST(
      req("http://local/api/finance/period-closings/corrections", {
        settlementId: settlement.id,
        reason: "Correção API de teste",
        idempotencyKey: "api-etapa4-correcao",
      }));
    assert.equal(correctionRes.status, 201);
    const correction = await correctionRes.json();
    assert.equal(correction.settlement.reversalOfId, settlement.id);

    // Migração antiga via staging: exemplo fora, pago vira baixa.
    const importRes = await legacyImport.POST(
      req("http://local/api/finance/legacy/import", {
        batchKey: "api-legado",
        transactions: [
          { id: "api-tx-1", type: "pagar",
            description: "Aluguel antigo API", category: "Aluguel",
            amount: 300, dueDate: today, paid: true,
            paidAt: new Date().toISOString() },
          { id: "api-tx-2", type: "pagar",
            description: "Exemplo (exemplo)", category: "Aluguel",
            amount: 999, dueDate: today, paid: true },
        ],
      }));
    assert.equal(importRes.status, 201);
    const migrateRes = await legacyMigrate.POST(
      req("http://local/api/finance/legacy/migrate", {
        accountId: account.id, batchKey: "api-legado",
      }));
    assert.equal(migrateRes.status, 200);
    const migrated = await migrateRes.json();
    assert.equal(migrated.imported, 1);
    assert.equal(migrated.examplesSkipped, 1);
    assert.ok(migrated.checks.every((c: any) => c.ok));
    const status = await (await legacy.GET()).json();
    assert.ok(status.summary.some((s: any) =>
      s.status === "importado"));
  });
