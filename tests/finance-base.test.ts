import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  allocateFinanceAdvance, cancelFinanceEntry, createFinanceEntry,
  createFinanceSettlement, createFinanceTransfer, getFinanceCashFlow,
  getFinanceEntry, getFinanceOverview, getFinanceSettlement,
  listFinanceCategories, listFinanceEntries, reverseFinanceSettlement,
  saveFinanceAccount, saveFinanceCategory, updateFinanceEntry,
} from "../lib/repositories/finance";
import {
  financeAccountSchema, financeAllocateAdvanceSchema,
  financeCancelEntrySchema, financeCategorySchema, financeEntrySchema,
  financeEntryUpdateSchema, financeReverseSettlementSchema,
  financeSettlementSchema, financeTransferSchema, parseOrThrow,
} from "../lib/validation";

// Fase 7, etapa 1 — base financeira: contas/categorias, título
// manual, baixa parcial/total/múltipla, adiantamento, estorno sem
// apagar histórico, transferência neutra, saldo reconstruível,
// idempotência/conflito, RLS de duas empresas e matriz de papéis
// (member lança, viewer não, member não estorna/cancela nem via SQL),
// imutabilidade via SQL direto.

process.env.GESTCONFEITA_SEED_DEV = "0";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const admin = { userId: adminA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
// 16/12/2026 12:00 em Recife (UTC-3).
const T0 = new Date("2026-12-16T15:00:00.000Z");
const opts = { now: T0 };

let db: Database;
let seq = 0;
const key = (label: string) => `${label}-${++seq}-financeiro`;
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};
const sqlRejects = async (p: Promise<unknown>, pattern: RegExp) => {
  await assert.rejects(p, (e: any) => pattern.test(e.message),
    `esperava SQL rejeitar ${pattern}`);
};

let caixaId = "";
let bancoId = "";
let catVenda = "";
let catAluguel = "";
let mainEntryId = "";
let entryBId = "";
let entryDId = "";
let partialSettlementId = "";
let multiSettlementId = "";

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-financeiro'),
      ('${B}','Empresa B','empresa-b-financeiro');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
      -- Matriz (Etapa 1): member destes testes é operador com
    -- liberação comercial/financeira expressa; sem liberação a
    -- leitura sensível é coberta em security-matrix.test.ts.
    insert into public.analytics_settings(company_id,
      member_commercial, member_financial)
      values ('${A}', true, true);
`);
});
after(async () => { await db.close(); });

test("categorias do sistema semeadas por empresa, idempotentes e protegidas", async () => {
  // Semeadura é escrita: owner/admin (ou member liberado)
  // semeia; viewer só lê o que já existe (038/Frente 2).
  const seeded = await listFinanceCategories(db, owner);
  assert.equal(seeded.items.length, 24);
  const first = await listFinanceCategories(db, viewer);
  assert.equal(first.items.length, 24);
  const venda = first.items.find((c) => c.systemKey === "venda_produtos");
  assert.ok(venda?.isSystem);
  const parent = first.items.find((c) => c.id === venda!.parentId);
  assert.equal(parent?.systemKey, "receita_operacional");
  catVenda = venda!.id;
  catAluguel = first.items.find((c) => c.systemKey === "aluguel")!.id;
  const second = await listFinanceCategories(db, owner);
  assert.equal(second.items.length, 24);

  // Member/viewer não cadastram categoria (matriz §2.4).
  const input = parseOrThrow(financeCategorySchema, {
    name: "Feiras e eventos", kind: "despesa",
  });
  await rejects(saveFinanceCategory(db, member, input),
    "requer_administrador");
  await rejects(saveFinanceCategory(db, viewer, input),
    "requer_administrador");
  const custom = await saveFinanceCategory(db, admin, input);
  assert.equal(custom.isSystem, false);

  // Sistema não renomeia nem desativa — repositório e SQL direto.
  await rejects(saveFinanceCategory(db, owner,
    parseOrThrow(financeCategorySchema, {
      name: "Vendas renomeada", kind: "receita",
      parentId: venda!.parentId,
    }), catVenda), "categoria_sistema_protegida");
  await sqlRejects(db.queryAs(ownerA,
    `update public.financial_categories set is_active=false
     where company_id=$1 and id=$2`, [A, catVenda]),
  /categoria_sistema_protegida/);

  // Ciclo de hierarquia é barrado no banco.
  const mae = await saveFinanceCategory(db, admin,
    parseOrThrow(financeCategorySchema, {
      name: "Operação teste", kind: "despesa",
    }));
  const filha = await saveFinanceCategory(db, admin,
    parseOrThrow(financeCategorySchema, {
      name: "Operação teste filha", kind: "despesa", parentId: mae.id,
    }));
  await sqlRejects(db.queryAs(adminA,
    `update public.financial_categories set parent_id=$3
     where company_id=$1 and id=$2`, [A, mae.id, filha.id]),
  /categoria_ciclo/);
});

test("contas são de owner/admin e saldo nasce derivado", async () => {
  const input = parseOrThrow(financeAccountSchema, {
    name: "Caixa da loja", kind: "caixa", openingBalance: 100,
    openingDate: "2026-12-01",
  });
  await rejects(saveFinanceAccount(db, member, input, undefined, opts),
    "requer_administrador");
  await rejects(saveFinanceAccount(db, viewer, input, undefined, opts),
    "requer_administrador");
  const caixa = await saveFinanceAccount(db, owner, input, undefined, opts);
  caixaId = caixa.id;
  assert.equal(caixa.balanceCents, 10000);
  const banco = await saveFinanceAccount(db, admin,
    parseOrThrow(financeAccountSchema, {
      name: "Banco", kind: "banco", openingBalance: 0,
      openingDate: "2026-12-01",
    }), undefined, opts);
  bancoId = banco.id;
  await rejects(saveFinanceAccount(db, owner, input, undefined, opts),
    "registro_duplicado");
});

test("título manual: member lança, viewer não, idempotência e conflito", async () => {
  const input = parseOrThrow(financeEntrySchema, {
    kind: "receber", description: "Encomenda manual teste",
    categoryId: catVenda, counterpartyName: "Cliente Teste",
    accrualDate: "2026-12-16", dueDate: "2026-12-20", amount: 1000,
    idempotencyKey: key("titulo-principal"),
  });
  await rejects(createFinanceEntry(db, viewer, input), "somente_leitura");
  const created = await createFinanceEntry(db, member, input);
  assert.equal(created.replayed, false);
  mainEntryId = created.entry!.id;
  assert.equal(created.entry!.status, "aberto");
  assert.equal(created.entry!.openCents, 100000);

  const replay = await createFinanceEntry(db, member, input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.entry!.id, mainEntryId);
  await rejects(createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      ...input, amount: 999,
    })), "chave_idempotencia_reutilizada");

  // Categoria de despesa em título a receber e fração de centavo.
  await rejects(createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "receber", description: "Errada", categoryId: catAluguel,
      accrualDate: "2026-12-16", dueDate: "2026-12-20", amount: 10,
      idempotencyKey: key("titulo-errado"),
    })), "categoria_incompativel");
  await rejects(createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "receber", description: "Centavo quebrado",
      accrualDate: "2026-12-16", dueDate: "2026-12-20", amount: 10.005,
      idempotencyKey: key("titulo-centavo"),
    })), "valor_centavos");
});

test("baixa parcial atualiza título e saldo; retry não duplica", async () => {
  const input = parseOrThrow(financeSettlementSchema, {
    accountId: caixaId, direction: "entrada", amount: 400,
    method: "pix", description: "Sinal manual",
    allocations: [{ entryId: mainEntryId, amount: 400 }],
    idempotencyKey: key("baixa-parcial"),
  });
  await rejects(createFinanceSettlement(db, viewer, input, opts),
    "somente_leitura");
  const created = await createFinanceSettlement(db, member, input, opts);
  partialSettlementId = created.settlement!.id;
  assert.equal(created.settlement!.advanceCents, 0);
  const entry = await getFinanceEntry(db, member, mainEntryId);
  assert.equal(entry.status, "parcial");
  assert.equal(entry.allocatedCents, 40000);
  assert.equal(entry.openCents, 60000);
  // Matriz: caixa é financeiro; viewer não lê visão geral.
  await rejects(getFinanceOverview(db, viewer, opts),
    "financeiro_restrito");
  const overview = await getFinanceOverview(db, member, opts);
  assert.equal(overview.totals.balanceCents, 50000);

  const replay = await createFinanceSettlement(db, member, input, opts);
  assert.equal(replay.replayed, true);
  assert.equal(replay.settlement!.id, partialSettlementId);
  await rejects(createFinanceSettlement(db, member,
    parseOrThrow(financeSettlementSchema, { ...input, amount: 401 }),
    opts), "chave_idempotencia_reutilizada");
  // Alocar mais que o aberto do título é barrado antes de gravar.
  await rejects(createFinanceSettlement(db, member,
    parseOrThrow(financeSettlementSchema, {
      accountId: caixaId, direction: "entrada", amount: 700,
      allocations: [{ entryId: mainEntryId, amount: 700 }],
      idempotencyKey: key("baixa-excedente"),
    }), opts), "alocacao_maior_que_titulo");
});

test("baixa múltipla com sobra vira adiantamento identificado", async () => {
  const mk = async (description: string, amount: number,
    dueDate: string) => (await createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "receber", description, categoryId: catVenda,
      counterpartyName: "Cliente Adiantamento",
      accrualDate: "2026-12-16", dueDate, amount,
      idempotencyKey: key("titulo-multi"),
    }))).entry!;
  const b = await mk("Título B", 300, "2026-12-18");
  const c = await mk("Título C", 200, "2026-12-19");
  entryBId = b.id;
  const created = await createFinanceSettlement(db, member,
    parseOrThrow(financeSettlementSchema, {
      accountId: caixaId, direction: "entrada", amount: 700,
      method: "pix", description: "Recebimento agrupado",
      counterpartyName: "Cliente Adiantamento",
      allocations: [
        { entryId: b.id, amount: 300 },
        { entryId: c.id, amount: 200 },
      ],
      idempotencyKey: key("baixa-multipla"),
    }), opts);
  multiSettlementId = created.settlement!.id;
  assert.equal(created.settlement!.advanceCents, 20000);
  assert.equal((await getFinanceEntry(db, member, b.id)).status,
    "baixado");
  assert.equal((await getFinanceEntry(db, member, c.id)).status,
    "baixado");
  const overview = await getFinanceOverview(db, member, opts);
  assert.equal(overview.totals.balanceCents, 120000);
  assert.equal(overview.totals.advanceInCents, 20000);
  assert.ok(overview.advances.some((s) => s.id === multiSettlementId));
});

test("adiantamento aloca a título posterior sem novo caixa", async () => {
  const d = (await createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "receber", description: "Título D", categoryId: catVenda,
      counterpartyName: "Cliente Adiantamento",
      accrualDate: "2026-12-16", dueDate: "2026-12-22", amount: 250,
      idempotencyKey: key("titulo-d"),
    }))).entry!;
  entryDId = d.id;
  const result = await allocateFinanceAdvance(db, member,
    multiSettlementId, parseOrThrow(financeAllocateAdvanceSchema, {
      entryId: d.id, amount: 200,
    }));
  assert.equal(result.settlement!.advanceCents, 0);
  assert.equal(result.entry!.status, "parcial");
  assert.equal(result.entry!.openCents, 5000);
  await rejects(allocateFinanceAdvance(db, member, multiSettlementId,
    parseOrThrow(financeAllocateAdvanceSchema, {
      entryId: d.id, amount: 1,
    })), "adiantamento_insuficiente");
  const overview = await getFinanceOverview(db, member, opts);
  assert.equal(overview.totals.balanceCents, 120000);
});

test("pagar com baixa total e transferência neutra entre contas", async () => {
  const aluguel = (await createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "pagar", description: "Aluguel dezembro",
      categoryId: catAluguel, counterpartyName: "Imobiliária",
      accrualDate: "2026-12-01", dueDate: "2026-12-16", amount: 500,
      idempotencyKey: key("titulo-aluguel"),
    }))).entry!;
  await createFinanceSettlement(db, member,
    parseOrThrow(financeSettlementSchema, {
      accountId: caixaId, direction: "saida", amount: 500,
      method: "pix", allocations: [{ entryId: aluguel.id, amount: 500 }],
      idempotencyKey: key("baixa-aluguel"),
    }), opts);
  assert.equal((await getFinanceEntry(db, member, aluguel.id)).status,
    "baixado");

  const input = parseOrThrow(financeTransferSchema, {
    fromAccountId: caixaId, toAccountId: bancoId, amount: 200,
    description: "Depósito do caixa",
    idempotencyKey: key("transferencia"),
  });
  await rejects(createFinanceTransfer(db, viewer, input, opts),
    "somente_leitura");
  const created = await createFinanceTransfer(db, member, input, opts);
  assert.equal(created.replayed, false);
  const replay = await createFinanceTransfer(db, member, input, opts);
  assert.equal(replay.replayed, true);
  assert.equal(replay.transfer!.id, created.transfer!.id);
  await rejects(createFinanceTransfer(db, member,
    parseOrThrow(financeTransferSchema, { ...input, amount: 201 }),
    opts), "chave_idempotencia_reutilizada");

  const overview = await getFinanceOverview(db, member, opts);
  const caixa = overview.accounts.find((a) => a.id === caixaId)!;
  const banco = overview.accounts.find((a) => a.id === bancoId)!;
  assert.equal(caixa.balanceCents, 50000);
  assert.equal(banco.balanceCents, 20000);
  assert.equal(overview.totals.balanceCents, 70000);

  const flow = await getFinanceCashFlow(db, member, {}, opts);
  assert.equal(flow.realizedTotals.inflowCents, 110000);
  assert.equal(flow.realizedTotals.outflowCents, 50000);
  assert.equal(flow.realizedTotals.netCents, 60000);
  assert.equal(flow.realizedTotals.transferInCents, 20000);
  assert.equal(flow.realizedTotals.transferOutCents, 20000);
});

test("vencidos, vencendo hoje e previsto sobre o saldo", async () => {
  await createFinanceEntry(db, member, parseOrThrow(financeEntrySchema, {
    kind: "receber", description: "Título vencido",
    categoryId: catVenda, accrualDate: "2026-12-01",
    dueDate: "2026-12-10", amount: 100,
    idempotencyKey: key("titulo-vencido"),
  }));
  await createFinanceEntry(db, member, parseOrThrow(financeEntrySchema, {
    kind: "pagar", description: "Conta de hoje",
    categoryId: catAluguel, accrualDate: "2026-12-16",
    dueDate: "2026-12-16", amount: 80,
    idempotencyKey: key("titulo-hoje"),
  }));
  const overview = await getFinanceOverview(db, member, opts);
  assert.equal(overview.today, "2026-12-16");
  assert.ok(overview.overdueEntries.some(
    (e) => e.description === "Título vencido"));
  assert.ok(overview.dueTodayEntries.some(
    (e) => e.description === "Conta de hoje"));
  assert.equal(overview.forecast.overdueReceivableCents, 10000);
  assert.equal(overview.forecast.dueTodayPayableCents, 8000);
  const buckets = overview.forecast.buckets
    .map((b) => [b.date, b.projectedBalanceCents]);
  assert.deepEqual(buckets, [
    ["2026-12-16", 72000],
    ["2026-12-20", 132000],
    ["2026-12-22", 137000],
  ]);
});

test("estorno é owner/admin, mantém histórico e reabre o título", async () => {
  const input = parseOrThrow(financeReverseSettlementSchema, {
    reason: "Pix lançado em duplicidade",
    idempotencyKey: key("estorno-parcial"),
  });
  await rejects(
    reverseFinanceSettlement(db, member, partialSettlementId, input, opts),
    "requer_administrador");
  await rejects(
    reverseFinanceSettlement(db, viewer, partialSettlementId, input, opts),
    "requer_administrador");
  // Nem por SQL direto: member inserindo baixa de estorno.
  await sqlRejects(db.queryAs(memberA,
    `insert into public.financial_settlements(
       company_id, account_id, direction, settlement_kind, amount,
       method, reversal_of_id, reversal_reason, idempotency_key,
       payload_hash, created_by)
     values ($1,$2,'saida','estorno',10,'pix',$3,'tentativa member',
       'estorno-sql-member','hash',$4)`,
    [A, caixaId, multiSettlementId, memberA]),
  /requer_administrador/);

  const reversed = await reverseFinanceSettlement(
    db, admin, partialSettlementId, input, opts);
  assert.equal(reversed.replayed, false);
  assert.equal(reversed.settlement!.settlementKind, "estorno");
  assert.equal(reversed.settlement!.direction, "saida");
  assert.equal(reversed.settlement!.reversalOfId, partialSettlementId);
  const original = await getFinanceSettlement(
    db, member, partialSettlementId);
  assert.equal(original.reversedCents, 40000);
  const entry = await getFinanceEntry(db, member, mainEntryId);
  assert.equal(entry.status, "aberto");
  assert.equal(entry.allocatedCents, 0);
  assert.equal(entry.openCents, 100000);
  const overview = await getFinanceOverview(db, member, opts);
  assert.equal(overview.totals.balanceCents, 30000);

  // Retry do mesmo estorno devolve o original; novo estorno estoura.
  const replay = await reverseFinanceSettlement(
    db, admin, partialSettlementId, input, opts);
  assert.equal(replay.replayed, true);
  assert.equal(replay.settlement!.id, reversed.settlement!.id);
  await rejects(reverseFinanceSettlement(db, admin, partialSettlementId,
    parseOrThrow(financeReverseSettlementSchema, {
      reason: "De novo", idempotencyKey: key("estorno-de-novo"),
    }), opts), "estorno_maior_que_original");
});

test("cancelar título é owner/admin e título com baixa não cancela/edita valor", async () => {
  const cancel = parseOrThrow(financeCancelEntrySchema, {
    reason: "Lançamento errado",
  });
  await rejects(cancelFinanceEntry(db, member, entryDId, cancel, opts),
    "requer_administrador");
  await rejects(cancelFinanceEntry(db, admin, entryDId, cancel, opts),
    "titulo_com_baixa");
  // Nem por SQL direto: member cancelando via update.
  await sqlRejects(db.queryAs(memberA,
    `update public.financial_entries
     set cancelled_at=now(), cancelled_by=$3,
       cancellation_reason='tentativa member'
     where company_id=$1 and id=$2`, [A, entryDId, memberA]),
  /requer_administrador/);
  // Valor de título com baixa não muda; descrição pode.
  await rejects(updateFinanceEntry(db, member, entryDId,
    parseOrThrow(financeEntryUpdateSchema, { amount: 260 })),
  "titulo_com_baixa");
  const renamed = await updateFinanceEntry(db, member, entryDId,
    parseOrThrow(financeEntryUpdateSchema, {
      description: "Título D corrigido",
    }));
  assert.equal(renamed!.description, "Título D corrigido");

  const vencido = (await listFinanceEntries(db, member, {
    q: "Título vencido",
  })).items[0];
  const cancelled = await cancelFinanceEntry(
    db, admin, vencido.id, cancel, opts);
  assert.equal(cancelled!.status, "cancelado");
  await rejects(cancelFinanceEntry(db, admin, vencido.id, cancel, opts),
    "titulo_cancelado");
});

test("imutabilidade via SQL direto e viewer sem escrita", async () => {
  // Sem policy de update/delete, RLS nem expõe a linha; mesmo
  // contornando a RLS (adminExec), o trigger barra.
  await sqlRejects(db.adminExec(
    `update public.financial_settlements set amount=1
     where id='${partialSettlementId}'`), /registro_imutavel/);
  await sqlRejects(db.adminExec(
    `delete from public.financial_settlement_allocations
     where settlement_id='${multiSettlementId}'`), /registro_imutavel/);
  await sqlRejects(db.adminExec(
    `delete from public.financial_entries where id='${mainEntryId}'`),
  /registro_imutavel/);
  await sqlRejects(db.queryAs(viewerA,
    `insert into public.financial_entries(
       company_id, kind, description, accrual_date, due_date, amount,
       idempotency_key, payload_hash, created_by)
     values ($1,'receber','Viewer tentando','2026-12-16','2026-12-20',
       10,'viewer-sql-titulo','hash',$2)`, [A, viewerA]),
  /row-level security|sem_acesso_a_empresa/);
  // Member apagando título: nenhuma linha some.
  await db.queryAs(memberA,
    `delete from public.financial_entries
     where company_id=$1 and id=$2`, [A, mainEntryId]);
  assert.ok(await getFinanceEntry(db, member, mainEntryId));
});

test("RLS: empresa B não vê nem usa dados da empresa A", async () => {
  const overviewB = await getFinanceOverview(db, ctxB, opts);
  assert.equal(overviewB.accounts.length, 0);
  assert.equal(overviewB.openEntries.length, 0);
  assert.equal(overviewB.categories.length, 24);
  assert.ok(!overviewB.categories.some((c) => c.id === catVenda));
  await rejects(getFinanceEntry(db, ctxB, mainEntryId), "nao_encontrado");
  await rejects(createFinanceSettlement(db, ctxB,
    parseOrThrow(financeSettlementSchema, {
      accountId: caixaId, direction: "entrada", amount: 10,
      idempotencyKey: key("baixa-outra-empresa"),
    }), opts), "vinculo_invalido");
  const rows = await db.queryAs(ownerB,
    `select id from public.financial_entries where company_id=$1`, [A]);
  assert.equal(rows.rows.length, 0);
  await sqlRejects(db.queryAs(ownerB,
    `insert into public.financial_entries(
       company_id, kind, description, accrual_date, due_date, amount,
       idempotency_key, payload_hash, created_by)
     values ($1,'receber','Invasão','2026-12-16','2026-12-20',10,
       'invasao-sql-titulo','hash',$2)`, [A, ownerB]),
  /row-level security|sem_acesso_a_empresa/);
});

test("saldo e status reconstruíveis das views", async () => {
  const manual = await db.adminQuery(
    `select a.opening_balance + coalesce(sum(
       case when s.direction='entrada' then s.amount
            else -s.amount end),0) as balance
     from public.financial_accounts a
     left join public.financial_settlements s
       on s.company_id=a.company_id and s.account_id=a.id
     where a.company_id=$1 and a.id=$2
     group by a.opening_balance`, [A, caixaId]);
  const view = await db.queryAs(memberA,
    `select balance from public.financial_account_balances
     where company_id=$1 and account_id=$2`, [A, caixaId]);
  assert.equal(String((view.rows[0] as any).balance),
    String((manual.rows[0] as any).balance));
  const entryView = await db.queryAs(memberA,
    `select derived_status, open_amount
     from public.financial_entry_balances
     where company_id=$1 and entry_id=$2`, [A, entryDId]);
  assert.equal((entryView.rows[0] as any).derived_status, "parcial");
  assert.equal(Number((entryView.rows[0] as any).open_amount), 50);
});

test("adiantamento a fornecedor e estorno parcial consome adiantamento", async () => {
  const before = (await getFinanceOverview(db, member, opts))
    .totals.balanceCents;
  const created = await createFinanceSettlement(db, member,
    parseOrThrow(financeSettlementSchema, {
      accountId: bancoId, direction: "saida", amount: 100,
      method: "pix", description: "Adiantamento a fornecedor",
      counterpartyName: "Fornecedor Teste",
      idempotencyKey: key("adiantamento-fornecedor"),
    }), opts);
  assert.equal(created.settlement!.advanceCents, 10000);
  const reversed = await reverseFinanceSettlement(
    db, owner, created.settlement!.id,
    parseOrThrow(financeReverseSettlementSchema, {
      reason: "Devolução parcial do adiantamento", amount: 40,
      idempotencyKey: key("estorno-adiantamento"),
    }), opts);
  assert.equal(reversed.settlement!.amountCents, 4000);
  const original = await getFinanceSettlement(
    db, member, created.settlement!.id);
  assert.equal(original.advanceCents, 6000);
  const after = (await getFinanceOverview(db, member, opts))
    .totals.balanceCents;
  assert.equal(after, before - 6000);
});

test("estorno parcial de baixa alocada reabre título", async () => {
  // Baixa múltipla: 700 alocados (300+200+200 adiantamento usado).
  const reversed = await reverseFinanceSettlement(
    db, admin, multiSettlementId,
    parseOrThrow(financeReverseSettlementSchema, {
      reason: "Chargeback parcial", amount: 100,
      idempotencyKey: key("estorno-multipla"),
    }), opts);
  assert.equal(reversed.settlement!.allocations!.length, 1);
  const b = await getFinanceEntry(db, member, entryBId);
  assert.equal(b.status, "parcial");
  assert.equal(b.openCents, 10000);
});

test("estrutura das próximas etapas já existe e trava duplicidade", async () => {
  const tables = await db.adminQuery(
    `select table_name from information_schema.tables
     where table_schema='public' and table_type='BASE TABLE'
       and table_name in ('financial_accounts','financial_categories',
         'financial_entries','financial_settlements',
         'financial_settlement_allocations','financial_transfers',
         'financial_installment_groups','financial_recurring_rules',
         'bank_statement_imports','bank_statement_lines',
         'financial_reconciliation_matches',
         'financial_period_closings','financial_integration_events',
         'legacy_staging_financial_entries')`);
  assert.equal(tables.rows.length, 14);
  // Evento de integração: chave única por empresa (etapa 2).
  await db.queryAs(memberA,
    `insert into public.financial_integration_events(
       company_id, source_type, event_type, event_key, payload_hash,
       created_by)
     values ($1,'encomenda','confirmada','sales_order:teste:confirmada',
       'hash',$2)`, [A, memberA]);
  await sqlRejects(db.queryAs(memberA,
    `insert into public.financial_integration_events(
       company_id, source_type, event_type, event_key, payload_hash,
       created_by)
     values ($1,'encomenda','confirmada','sales_order:teste:confirmada',
       'hash',$2)`, [A, memberA]), /duplicate key|unique/i);
  // Exemplo legado nunca migra como dado real (etapa 4).
  await sqlRejects(db.queryAs(adminA,
    `insert into public.legacy_staging_financial_entries(
       company_id, legacy_id, kind, description, legacy_amount, amount,
       is_example, status, created_by)
     values ($1,'exemplo-1','receber','Exemplo',10,10,true,'importado',
       $2)`, [A, adminA]), /check constraint/i);
  // Parcelas não passam do total do grupo (etapa 3).
  const group = await db.queryAs(memberA,
    `insert into public.financial_installment_groups(
       company_id, kind, description, total_amount, installment_count,
       idempotency_key, payload_hash, created_by)
     values ($1,'pagar','Compra parcelada teste',300,3,
       'grupo-parcelas-teste','hash',$2) returning id`, [A, memberA]);
  const groupId = (group.rows[0] as any).id;
  await sqlRejects(db.queryAs(memberA,
    `insert into public.financial_entries(
       company_id, kind, description, accrual_date, due_date, amount,
       installment_group_id, installment_number, idempotency_key,
       payload_hash, created_by)
     values ($1,'pagar','Parcela maior','2026-12-16','2027-01-16',301,
       $2,1,'parcela-maior-teste','hash',$3)`,
    [A, groupId, memberA]), /parcelas_maior_que_total/);
});

test("período fechado trava lançamento; reabrir é só owner", async () => {
  await db.queryAs(adminA,
    `insert into public.financial_period_closings(
       company_id, period_start, period_end, closed_by)
     values ($1,'2026-11-01','2026-11-30',$2)`, [A, adminA]);
  await rejects(createFinanceEntry(db, member,
    parseOrThrow(financeEntrySchema, {
      kind: "pagar", description: "Despesa de novembro",
      accrualDate: "2026-11-15", dueDate: "2026-12-20", amount: 10,
      idempotencyKey: key("titulo-periodo-fechado"),
    })), "periodo_fechado");
  // Admin não reabre (RLS owner-only: nenhuma linha muda).
  await db.queryAs(adminA,
    `update public.financial_period_closings
     set status='reaberto', reopened_by=$2, reopened_at=now(),
       reopen_reason='tentativa admin'
     where company_id=$1 and period_start='2026-11-01'`, [A, adminA]);
  let status = await db.adminQuery(
    `select status from public.financial_period_closings
     where company_id=$1 and period_start='2026-11-01'`, [A]);
  assert.equal((status.rows[0] as any).status, "fechado");
  await db.queryAs(ownerA,
    `update public.financial_period_closings
     set status='reaberto', reopened_by=$2, reopened_at=now(),
       reopen_reason='correção conferida'
     where company_id=$1 and period_start='2026-11-01'`, [A, ownerA]);
  status = await db.adminQuery(
    `select status from public.financial_period_closings
     where company_id=$1 and period_start='2026-11-01'`, [A]);
  assert.equal((status.rows[0] as any).status, "reaberto");
});
