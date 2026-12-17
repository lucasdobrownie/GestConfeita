import { test } from "node:test";
import assert from "node:assert/strict";
import { Dec } from "../lib/domain/decimal";
import {
  allocateFefo, applyMovementToBalance, averageAfterEntry,
  effectiveLotStatus, expiryBucket, formatDocument, stockAlertsForItem,
  stockTotals, validateDocument, type LotState,
} from "../lib/domain/stock";

const lot = (partial: Partial<LotState> & { id: string }): LotState => ({
  lotCode: partial.id, status: "ativo", expiresAt: null,
  receivedAt: "2026-12-01T00:00:00.000Z",
  qtyOnHand: "100", qtyReserved: "0", ...partial,
});
const TODAY = "2026-12-16";

test("custo médio ponderado: exemplo do plano §3.3 centavo a centavo", () => {
  // 1.000 g a R$ 0,020/g + compra de 2.000 g a R$ 0,030/g (frete rateado)
  let balance = { qtyOnHand: Dec.zero(), totalValue: Dec.zero(),
                  averageUnitCost: Dec.zero() };
  balance = applyMovementToBalance(balance, 1000, "0.020").balance;
  assert.equal(balance.totalValue.format(2), "20.00");
  const afterEntry = applyMovementToBalance(balance, 2000, "0.030");
  balance = afterEntry.balance;
  // Novo médio = 80 ÷ 3.000 = 0,026667/g
  assert.equal(afterEntry.averageAfter.format(6), "0.026667");
  assert.equal(
    averageAfterEntry(1000, "0.020", 2000, "0.030").format(6), "0.026667");
  assert.equal(balance.qtyOnHand.toString(), "3000");
  assert.equal(balance.totalValue.format(2), "80.00");
  // Baixa de 350 g pelo médio: 9,33; restam 2.650 g valendo 70,67.
  const exit = applyMovementToBalance(
    balance, -350, afterEntry.averageAfter);
  assert.equal(exit.totalCost.abs().format(2), "9.33");
  assert.equal(exit.balance.qtyOnHand.toString(), "2650");
  assert.equal(exit.balance.totalValue.format(2), "70.67");
  // Saída não altera o médio.
  assert.equal(exit.averageAfter.format(6), "0.026667");
  // Estorno da baixa devolve saldo e valor exatos.
  const back = applyMovementToBalance(
    exit.balance, 350, afterEntry.averageAfter);
  assert.equal(back.balance.qtyOnHand.toString(), "3000");
  assert.equal(back.balance.totalValue.format(2), "80.00");
});

test("saldo zerado preserva o médio como referência", () => {
  let balance = { qtyOnHand: Dec.from(100), totalValue: Dec.from(5),
                  averageUnitCost: Dec.from("0.05") };
  balance = applyMovementToBalance(balance, -100, "0.05").balance;
  assert.equal(balance.qtyOnHand.toString(), "0");
  assert.equal(balance.averageUnitCost.toString(), "0.05");
  balance = applyMovementToBalance(balance, 200, "0.06").balance;
  assert.equal(balance.averageUnitCost.format(6), "0.060000");
});

test("FEFO: menor validade primeiro, sem validade por último", () => {
  const lots = [
    lot({ id: "sem-validade", expiresAt: null, qtyOnHand: "500" }),
    lot({ id: "longe", expiresAt: "2027-06-01", qtyOnHand: "500" }),
    lot({ id: "perto", expiresAt: "2026-12-20", qtyOnHand: "300" }),
    lot({ id: "medio", expiresAt: "2027-01-15", qtyOnHand: "500" }),
  ];
  const { allocations, shortage } = allocateFefo(lots, 1000,
    { today: TODAY, mode: "consumo" });
  assert.equal(shortage.toString(), "0");
  assert.deepEqual(allocations.map((a) => [a.lotId, a.qty.toString()]),
    [["perto", "300"], ["medio", "500"], ["longe", "200"]]);
});

test("FEFO: empate de validade pelo recebimento mais antigo", () => {
  const lots = [
    lot({ id: "novo", expiresAt: "2027-01-01",
          receivedAt: "2026-12-10T00:00:00.000Z", qtyOnHand: "100" }),
    lot({ id: "velho", expiresAt: "2027-01-01",
          receivedAt: "2026-12-01T00:00:00.000Z", qtyOnHand: "100" }),
  ];
  const { allocations } = allocateFefo(lots, 50,
    { today: TODAY, mode: "consumo" });
  assert.equal(allocations[0].lotId, "velho");
});

test("lote vencido/quarentena/bloqueado fora do disponível e da alocação", () => {
  const lots = [
    lot({ id: "vencido", expiresAt: "2026-12-15", qtyOnHand: "400" }),
    lot({ id: "quarentena", status: "quarentena", qtyOnHand: "200" }),
    lot({ id: "bloqueado", status: "bloqueado", qtyOnHand: "100" }),
    lot({ id: "ok", expiresAt: "2027-03-01", qtyOnHand: "250" }),
  ];
  const totals = stockTotals(lots, TODAY);
  assert.equal(totals.physical.toString(), "950");
  assert.equal(totals.available.toString(), "250");
  assert.equal(totals.expiredQty.toString(), "400");
  assert.equal(effectiveLotStatus(lots[0], TODAY), "vencido");
  // Consumo só aloca do lote ok; falta volta explícita.
  const consumo = allocateFefo(lots, 300, { today: TODAY, mode: "consumo" });
  assert.deepEqual(consumo.allocations.map((a) => a.lotId), ["ok"]);
  assert.equal(consumo.shortage.toString(), "50");
  // Vencimento só aloca do lote vencido.
  const venc = allocateFefo(lots, 400, { today: TODAY, mode: "vencimento" });
  assert.deepEqual(venc.allocations.map((a) => [a.lotId, a.qty.toString()]),
    [["vencido", "400"]]);
  // Lote manual vencido não fura o bloqueio de consumo.
  const manual = allocateFefo(lots, 10,
    { today: TODAY, mode: "consumo", manualLotId: "vencido" });
  assert.equal(manual.allocations.length, 0);
  assert.equal(manual.shortage.toString(), "10");
});

test("disponível desconta reserva ativa por lote", () => {
  const lots = [
    lot({ id: "a", qtyOnHand: "500", qtyReserved: "350" }),
    lot({ id: "b", qtyOnHand: "200", qtyReserved: "200" }),
  ];
  const totals = stockTotals(lots, TODAY);
  assert.equal(totals.physical.toString(), "700");
  assert.equal(totals.reserved.toString(), "550");
  assert.equal(totals.available.toString(), "150");
  const { allocations, shortage } = allocateFefo(lots, 200,
    { today: TODAY, mode: "consumo" });
  assert.deepEqual(allocations.map((a) => [a.lotId, a.qty.toString()]),
    [["a", "150"]]);
  assert.equal(shortage.toString(), "50");
});

test("faixas de validade: vencido, hoje, 7, 15, 30 dias", () => {
  assert.equal(expiryBucket("2026-12-15", TODAY), "vencido");
  assert.equal(expiryBucket("2026-12-16", TODAY), "hoje");
  assert.equal(expiryBucket("2026-12-23", TODAY), "ate_7");
  assert.equal(expiryBucket("2026-12-31", TODAY), "ate_15");
  assert.equal(expiryBucket("2027-01-15", TODAY), "ate_30");
  assert.equal(expiryBucket("2027-02-01", TODAY), "ok");
});

test("alertas: mínimo, esgotado, vencido, vencendo e quarentena", () => {
  const item = { id: "i1", name: "Chocolate", baseUnitCode: "g",
                 minQty: "500", expiryAlertDays: 30, trackStock: true };
  const alerts = stockAlertsForItem(item, [
    lot({ id: "v", expiresAt: "2026-12-10", qtyOnHand: "100" }),
    lot({ id: "q", status: "quarentena", qtyOnHand: "50" }),
    lot({ id: "ok", expiresAt: "2026-12-20", qtyOnHand: "300" }),
  ], TODAY);
  const kinds = alerts.map((a) => a.kind).sort();
  assert.deepEqual(kinds,
    ["abaixo_minimo", "quarentena", "vencendo", "vencido"]);
  const empty = stockAlertsForItem(item, [], TODAY);
  assert.deepEqual(empty.map((a) => a.kind), ["esgotado"]);
  const negative = stockAlertsForItem(item,
    [lot({ id: "n", qtyOnHand: "-20" })], TODAY);
  assert.deepEqual(negative.map((a) => a.kind), ["negativo"]);
  const untracked = stockAlertsForItem(
    { ...item, trackStock: false }, [], TODAY);
  assert.equal(untracked.length, 0);
});

test("CPF/CNPJ: dígitos verificadores, formato e tipo de pessoa", () => {
  const cpf = validateDocument("529.982.247-25");
  assert.equal(cpf.valid, true);
  assert.equal(cpf.normalized, "52998224725");
  assert.equal(cpf.personType, "fisica");
  assert.equal(formatDocument(cpf.normalized), "529.982.247-25");
  const cnpj = validateDocument("11.222.333/0001-81");
  assert.equal(cnpj.valid, true);
  assert.equal(cnpj.personType, "juridica");
  assert.equal(formatDocument(cnpj.normalized), "11.222.333/0001-81");
  assert.equal(validateDocument("529.982.247-24").valid, false);
  assert.equal(validateDocument("11.222.333/0001-82").valid, false);
  assert.equal(validateDocument("111.111.111-11").valid, false);
  assert.equal(validateDocument("123").valid, false);
  assert.equal(validateDocument("52998224725", "juridica").valid, false);
  assert.equal(validateDocument("").valid, true);
  assert.equal(validateDocument(null).normalized, null);
});
