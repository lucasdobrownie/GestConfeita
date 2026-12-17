import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeDescription, parseCsvStatement, parseMoneyCents,
  parseOfxStatement, parseStatement, parseStatementDate,
  planInstallments, recurringOccurrences, suggestMatches,
} from "../lib/domain/finance-schedule";

// Fase 7, etapa 3 — domínio puro: plano de parcelas fechando em
// centavos, ocorrências de recorrência, parsers OFX/CSV brasileiros
// (exemplos rotulados, não são dados reais) e sugestão de conciliação
// correta/ambígua.

test("parcelas iguais fecham em centavos com diferença na última", () => {
  const plan = planInstallments({
    totalCents: 10000, count: 3, firstDueDate: "2027-01-31",
  });
  assert.deepEqual(plan.map((p) => p.amountCents), [3333, 3333, 3334]);
  assert.deepEqual(plan.map((p) => p.dueDate),
    ["2027-01-31", "2027-02-28", "2027-03-31"]);
  const custom = planInstallments({
    totalCents: 10000, count: 2, firstDueDate: "2027-01-10",
    amountsCents: [4000, 6000],
    dueDates: ["2027-01-10", "2027-02-15"],
  });
  assert.deepEqual(custom.map((p) => p.amountCents), [4000, 6000]);
  assert.throws(() => planInstallments({
    totalCents: 10000, count: 2, firstDueDate: "2027-01-10",
    amountsCents: [4000, 5000],
  }), /não fecha/);
  assert.throws(() => planInstallments({
    totalCents: 10000, count: 2, firstDueDate: "2027-01-10",
    dueDates: ["2027-02-10", "2027-01-10"],
  }), /crescentes/);
});

test("recorrência mensal prende dia 31, semanal/quinzenal/anual", () => {
  const mensal = recurringOccurrences({
    frequency: "mensal", intervalCount: 1, dayOfMonth: 31,
    weekday: null, startsOn: "2027-01-31", endsOn: null,
  }, "2027-04-30");
  assert.deepEqual(mensal.dates,
    ["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
  const bimestral = recurringOccurrences({
    frequency: "mensal", intervalCount: 2, dayOfMonth: 5,
    weekday: null, startsOn: "2027-01-05", endsOn: "2027-12-31",
  }, "2027-07-31");
  assert.deepEqual(bimestral.dates,
    ["2027-01-05", "2027-03-05", "2027-05-05", "2027-07-05"]);
  const semanal = recurringOccurrences({
    frequency: "semanal", intervalCount: 1, dayOfMonth: null,
    weekday: 1, startsOn: "2026-12-16", endsOn: null,
  }, "2027-01-11");
  // 16/12/2026 é quarta; segundas seguintes.
  assert.deepEqual(semanal.dates,
    ["2026-12-21", "2026-12-28", "2027-01-04", "2027-01-11"]);
  const quinzenal = recurringOccurrences({
    frequency: "quinzenal", intervalCount: 1, dayOfMonth: null,
    weekday: null, startsOn: "2027-01-01", endsOn: "2027-02-15",
  }, "2027-12-31");
  assert.deepEqual(quinzenal.dates,
    ["2027-01-01", "2027-01-15", "2027-01-29", "2027-02-12"]);
  const anual = recurringOccurrences({
    frequency: "anual", intervalCount: 1, dayOfMonth: 29,
    weekday: null, startsOn: "2028-02-29", endsOn: null,
  }, "2030-12-31");
  assert.deepEqual(anual.dates,
    ["2028-02-29", "2029-02-28", "2030-02-28"]);
});

test("valores e datas brasileiros exatos em centavos", () => {
  assert.equal(parseMoneyCents("1.234,56"), 123456);
  assert.equal(parseMoneyCents("-123,45"), -12345);
  assert.equal(parseMoneyCents("(123,45)"), -12345);
  assert.equal(parseMoneyCents("R$ 1.234,56"), 123456);
  assert.equal(parseMoneyCents("1234.56"), 123456);
  assert.equal(parseMoneyCents("1.234"), 123400);
  assert.equal(parseMoneyCents("0,10"), 10);
  assert.equal(parseMoneyCents("10,999"), null);
  assert.equal(parseMoneyCents("abc"), null);
  assert.equal(parseStatementDate("05/01/2027"), "2027-01-05");
  assert.equal(parseStatementDate("2027-01-05"), "2027-01-05");
  assert.equal(parseStatementDate("31/02/2027"), null);
  assert.equal(normalizeDescription("  Pix recebido — MARIA  "),
    "PIX RECEBIDO MARIA");
});

// Exemplo rotulado de OFX 1.x (SGML), como os bancos brasileiros
// exportam; valores fictícios de teste, não são extrato real.
const OFX_EXEMPLO = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
CHARSET:1252

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261210120000[-3:BRT]<TRNAMT>1500.00<FITID>PIX001<NAME>PIX RECEBIDO MARIA<MEMO>Pix recebido</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261211<TRNAMT>-250.75<FITID>ALUGUEL12<NAME>ALUGUEL LOJA</STMTTRN>
<STMTTRN><TRNTYPE>FEE<DTPOSTED>20261212<TRNAMT>12.90<FITID>TARIFA1<MEMO>Tarifa pacote</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

test("OFX de exemplo: sinal, data, descrição e id externo", () => {
  const result = parseOfxStatement(OFX_EXEMPLO);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.lines.map((l) => [
    l.postedDate, l.amountCents, l.externalId,
  ]), [
    ["2026-12-10", 150000, "PIX001"],
    ["2026-12-11", -25075, "ALUGUEL12"],
    // FEE sem sinal no arquivo vira saída pelo tipo.
    ["2026-12-12", -1290, "TARIFA1"],
  ]);
  assert.equal(result.lines[0].normalizedDescription,
    "PIX RECEBIDO MARIA PIX RECEBIDO");
  assert.throws(() => parseStatement("<OFX></OFX>", "ofx"),
    /sem lançamentos|Nenhuma linha/);
});

// Exemplo rotulado de CSV brasileiro com ; e vírgula decimal.
const CSV_EXEMPLO = [
  "Data;Histórico;Valor;Saldo",
  "10/12/2026;Pix recebido Maria;1.500,00;2.500,00",
  "11/12/2026;Aluguel loja;-250,75;2.249,25",
  '12/12/2026;"Compra; insumos";(300,00);1.949,25',
  "linha de rodapé do banco;;;",
].join("\n");

test("CSV brasileiro de exemplo: ; vírgula decimal e parênteses", () => {
  const result = parseCsvStatement(CSV_EXEMPLO);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.lines.map((l) => [
    l.postedDate, l.amountCents, l.balanceAfterCents,
  ]), [
    ["2026-12-10", 150000, 250000],
    ["2026-12-11", -25075, 224925],
    ["2026-12-12", -30000, 194925],
  ]);
  assert.equal(result.lines[2].description, "Compra; insumos");
});

test("CSV com débito/crédito separados e sem cabeçalho", () => {
  const comColunas = parseCsvStatement([
    "data,descricao,debito,credito",
    "10/12/2026,Venda balcao,,800,00".replace(",800,00", ',"800,00"'),
    "11/12/2026,Energia,\"180,50\",",
  ].join("\n"));
  assert.deepEqual(comColunas.lines.map((l) => l.amountCents),
    [80000, -18050]);
  const semCabecalho = parseCsvStatement(
    "10/12/2026;Pix cliente;100,00\n11/12/2026;Mercado;-40,00");
  assert.deepEqual(semCabecalho.lines.map((l) => l.amountCents),
    [10000, -4000]);
  const comErro = parseCsvStatement([
    "Data;Descrição;Valor",
    "10/12/2026;Pix;100,00",
    "99/99/2026;Quebrada;50,00",
  ].join("\n"));
  assert.equal(comErro.lines.length, 1);
  assert.equal(comErro.errors.length, 1);
});

test("sugestão correta, ambígua e fora da janela", () => {
  const line = {
    postedDate: "2026-12-10", amountCents: 150000,
    description: "PIX RECEBIDO MARIA",
  };
  const certa = suggestMatches({
    line,
    settlements: [
      { id: "a", settledDate: "2026-12-10",
        signedAmountCents: 150000, description: "Pix Maria" },
      { id: "b", settledDate: "2026-12-09",
        signedAmountCents: 150000, description: "Outro pix" },
      { id: "c", settledDate: "2026-12-10",
        signedAmountCents: 99900, description: "Pix Maria" },
    ],
  });
  assert.equal(certa.ambiguous, false);
  assert.equal(certa.suggestedSettlementId, "a");
  const ambigua = suggestMatches({
    line,
    settlements: [
      { id: "a", settledDate: "2026-12-10",
        signedAmountCents: 150000, description: "Pix" },
      { id: "b", settledDate: "2026-12-10",
        signedAmountCents: 150000, description: "Pix" },
    ],
  });
  assert.equal(ambigua.ambiguous, true);
  assert.equal(ambigua.suggestedSettlementId, null);
  const longe = suggestMatches({
    line,
    settlements: [
      { id: "a", settledDate: "2026-11-01",
        signedAmountCents: 150000, description: "Pix Maria" },
    ],
  });
  assert.equal(longe.candidates.length, 0);
});

test("extrato grande/binário/vazio é recusado com motivo", () => {
  assert.throws(() => parseStatement("", "auto"), /vazio/);
  assert.throws(() => parseStatement("a\u0000b", "csv"), /binário/);
  assert.throws(
    () => parseStatement("x".repeat(2_000_001), "csv"), /2 MB/);
});
