import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  saveCategory, saveProduct,
} from "../lib/repositories";
import {
  createSalesOrder, transitionSalesOrder,
} from "../lib/repositories/sales";
import { registerSalesPayment }
  from "../lib/repositories/sales-payments";
import {
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import { saveProductionSettings }
  from "../lib/repositories/production";
import { saveFinanceAccount }
  from "../lib/repositories/finance";
import { commercialAnalytics }
  from "../lib/repositories/analytics-commercial";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  customerSchema, financeAccountSchema, parseOrThrow,
  productionSettingsSchema, salesOrderSchema, salesPaymentSchema,
  salesTransitionSchema,
} from "../lib/validation";

// Fase 8, etapa 3 — indicadores comerciais/clientes.
// Cenário pelo fluxo real (pedido rápido, sinal, produção,
// entrega, orçamento) com datas relativas a hoje, porque os
// eventos de venda gravam o relógio real do banco: período =
// últimos 7 dias, comparativo = 7 dias anteriores. A encomenda
// do comparativo é entregue com `now` de 10 dias atrás
// (delivered_at e competência no comparativo; a confirmação,
// evento real, cai no período — é a semântica por data-evento).

process.env.GESTCONFEITA_SEED_DEV = "0";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const member = { userId: memberA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };

const NOW = new Date();
const PAST = new Date(NOW.getTime() - 10 * 86400000);
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Recife", year: "numeric",
  month: "2-digit", day: "2-digit",
}).format(NOW);
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const RANGE = { from: addDays(today, -6), to: today };
const COMPARISON = { from: addDays(today, -13), to: addDays(today, -7) };
const SETTINGS = {
  recurrenceDays: 90, inactiveDays: 90, birthdayDays: 30,
};

let db: Database;
let seq = 0;
let mariaId = "";
let joaoId = "";
let customerBId = "";
let categoryId = "";
let variantId = "";
let productId = "";

const key = (label: string) => `${label}-${++seq}-analytics`;

async function analytics(ctx: any, extra: any = {}) {
  return commercialAnalytics(db, ctx, {
    range: RANGE, comparison: COMPARISON,
    timezone: "America/Recife", now: NOW,
    permissions: {
      commercial: true, financial: true, customerNames: true,
    },
    filters: {}, settings: SETTINGS, ...extra,
  });
}
const cardOf = (result: any, keyName: string) =>
  result.cards.find((c: any) => c.key === keyName);
const tableOf = (result: any, keyName: string) =>
  result.tables.find((t: any) => t.key === keyName);

async function pay(ctx: any, orderId: string, extra: any,
  now: Date = NOW) {
  return registerSalesPayment(db, ctx, orderId,
    parseOrThrow(salesPaymentSchema, {
      kind: "sinal", method: "pix", idempotencyKey: key("pay"),
      ...extra,
    }), null, { now });
}
async function transition(ctx: any, orderId: string, extra: any,
  now: Date = NOW) {
  return transitionSalesOrder(db, ctx, orderId,
    parseOrThrow(salesTransitionSchema, extra), { now });
}
async function deliver(ctx: any, orderId: string, now: Date) {
  await completeProductionForSalesOrder(db, ctx, orderId, { now });
  await transition(ctx, orderId, { action: "pronto" }, now);
  await transition(ctx, orderId, {
    action: "entregar", idempotencyKey: key("entrega"),
  }, now);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-analytics'),
      ('${B}','Empresa B','empresa-b-analytics');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role)
      values
      ('${A}','${ownerA}','owner'),('${A}','${memberA}','member'),
      ('${B}','${ownerB}','owner');
  `);
  const salesSettings = {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0,
    defaultDeliveryFee: 0, discountLimitPct: 10,
    allowConfirmWithShortage: true,
    allowDeliveryWithBalance: false, quoteTerms: null,
    cancellationTerms: null, messageTemplates: {},
    quoteExpiringNoticeDays: 2, birthdayNoticeDays: 7,
  };
  await saveSalesSettings(db, owner, salesSettings);
  await saveSalesSettings(db, ctxB, salesSettings);
  await saveProductionSettings(db, owner,
    parseOrThrow(productionSettingsSchema, {
      workingDays: [1, 2, 3, 4, 5], dailyCapacityMinutes: 480,
      defaultStartTime: "08:00", defaultEndTime: "18:00",
      leadTimeHours: 24, generationHorizonDays: 30,
      groupingWindowDays: 1, groupingMode: "sugestao",
      batchIncrement: "exato", surplusDestination: "nao_gerar",
      deliveryBufferMinutes: 60, requireChecklist: true,
      shortageCompletionAdminOnly: true,
    }), { now: NOW });
  for (const ctx of [owner, ctxB]) {
    await saveFinanceAccount(db, ctx,
      parseOrThrow(financeAccountSchema, {
        name: "Banco", kind: "banco", openingBalance: 0,
        openingDate: addDays(today, -60), isActive: true,
        isDefault: true,
      }), undefined, { now: NOW });
  }

  const birthday = new Date(`${addDays(today, 5)}T12:00:00.000Z`);
  const maria = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "Maria Analytics", source: "instagram",
      birthdayMonth: birthday.getUTCMonth() + 1,
      birthdayDay: birthday.getUTCDate(),
      marketingConsent: true,
      contacts: [{ kind: "whatsapp", value: "81999998888",
        isPrimary: true, canMessage: true }],
    }));
  mariaId = maria.id;
  const joao = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, {
      name: "João Analytics", source: "manual",
      contacts: [{ kind: "whatsapp", value: "81999997777",
        isPrimary: true, canMessage: true }],
    }));
  joaoId = joao.id;
  const customerB = await saveCustomer(db, ctxB,
    parseOrThrow(customerSchema, {
      name: "Cliente Empresa B", source: "loja",
      contacts: [{ kind: "whatsapp", value: "81999996666",
        isPrimary: true, canMessage: true }],
    }));
  customerBId = customerB.id;

  const category = await saveCategory(db, owner, {
    scope: "produto", name: "Bolos", isActive: true,
  });
  categoryId = category.id;
  const product = await saveProduct(db, owner, {
    name: "Bolo Chocolate", status: "ativo",
    productType: "produzido", categoryId, flavors: [],
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: 100 }],
  });
  productId = product.id;
  variantId = product.variants[0].id;
  await saveProduct(db, owner, {
    name: "Doce Sem Venda", status: "ativo",
    productType: "produzido", categoryId, flavors: [],
    variants: [{ name: "Padrão", isActive: true,
      priceOverride: 30 }],
  });

  // Comparativo: João, 2 × R$ 100, entregue há 10 dias.
  const pastOrder = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId: joaoId,
      items: [{ clientKey: "past", itemKind: "catalogo",
        productVariantId: variantId, quantity: 2 }],
      scheduledStartAt: PAST.toISOString(),
      scheduledEndAt: new Date(
        PAST.getTime() + 2 * 3600000).toISOString(),
      depositRequiredPct: 50,
    }), { now: PAST });
  await pay(member, pastOrder.id,
    { amount: 100, paidAt: PAST.toISOString() }, PAST);
  await pay(member, pastOrder.id, {
    kind: "saldo", amount: 100, paidAt: PAST.toISOString(),
  }, PAST);
  await deliver(member, pastOrder.id, PAST);

  // Período: Maria, catálogo R$ 100 + personalizado R$ 50,
  // desconto de documento R$ 10, entregue hoje no prazo.
  const order = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId: mariaId,
      items: [
        { clientKey: "cat", itemKind: "catalogo",
          productVariantId: variantId, quantity: 1 },
        { clientKey: "pers", itemKind: "personalizado",
          name: "Bolo personalizado teste", quantity: 1,
          unitPrice: 50 },
      ],
      scheduledStartAt: NOW.toISOString(),
      scheduledEndAt: new Date(
        NOW.getTime() + 2 * 3600000).toISOString(),
      depositRequiredPct: 50,
      orderDiscountType: "valor", orderDiscountValue: 10,
      orderDiscountReason: "desconto combinado",
    }), { now: NOW });
  await pay(member, order.id, { amount: 70 });
  await pay(member, order.id, { kind: "saldo", amount: 70 });
  await deliver(member, order.id, NOW);

  // Sinal sem entrega: confirmado, fora do faturamento/ticket.
  const depositOnly = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId: mariaId,
      items: [{ clientKey: "sinal", itemKind: "personalizado",
        name: "Encomenda só sinal", quantity: 1, unitPrice: 300 }],
      scheduledStartAt: new Date(
        NOW.getTime() + 86400000).toISOString(),
      depositRequiredPct: 50,
    }), { now: NOW });
  await pay(member, depositOnly.id, { amount: 150 });

  // Orçamentos da coorte: um convertido, um recusado.
  const quoteConverted = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "orcamento", customerId: joaoId,
      items: [{ clientKey: "q1", itemKind: "catalogo",
        productVariantId: variantId, quantity: 1 }],
      scheduledStartAt: new Date(
        NOW.getTime() + 10 * 86400000).toISOString(),
    }), { now: NOW });
  await transition(member, quoteConverted.id,
    { action: "emitir" });
  await transition(member, quoteConverted.id,
    { action: "aprovar", approvalChannel: "whatsapp" });
  const quoteRejected = await createSalesOrder(db, member,
    parseOrThrow(salesOrderSchema, {
      mode: "orcamento", customerId: mariaId,
      items: [{ clientKey: "q2", itemKind: "catalogo",
        productVariantId: variantId, quantity: 1 }],
    }), { now: NOW });
  await transition(member, quoteRejected.id, { action: "emitir" });
  await transition(member, quoteRejected.id, {
    action: "recusar", rejectionReasonCode: "preco",
  });

  // Empresa B: entrega própria que não pode vazar para A.
  const orderB = await createSalesOrder(db, ctxB,
    parseOrThrow(salesOrderSchema, {
      mode: "pedido_rapido", customerId: customerBId,
      items: [{ clientKey: "b", itemKind: "personalizado",
        name: "Produto Empresa B", quantity: 1, unitPrice: 999 }],
      scheduledStartAt: NOW.toISOString(),
      scheduledEndAt: new Date(
        NOW.getTime() + 2 * 3600000).toISOString(),
      depositRequiredPct: 50,
    }), { now: NOW });
  await pay(ctxB, orderB.id, { amount: 499.5 });
  await pay(ctxB, orderB.id, { kind: "saldo", amount: 499.5 });
  // Sem produção configurada em B: entrega pelo fluxo completo
  // exige demanda concluída; se não houver demanda, o helper é
  // no-op e pronto/entregar seguem.
  await deliver(ctxB, orderB.id, NOW);
});
after(async () => { await db.close(); });

test("vendas: entregue × confirmado, sinal e orçamento fora do "
  + "faturamento, comparativo presente", async () => {
  const result = await analytics(owner);
  // Faturamento do período: só a entrega da Maria (R$ 140).
  // Sinal de R$ 150 e orçamentos não entram.
  assert.equal(cardOf(result, "faturamento_entregue").value,
    14000);
  assert.equal(cardOf(result, "encomendas_entregues").value, 1);
  assert.equal(cardOf(result, "ticket_medio_entregue").value,
    14000);
  // Comparativo: entrega do João (R$ 200) há 10 dias.
  const revenue = cardOf(result, "faturamento_entregue");
  assert.equal(revenue.comparison.delta, -6000);
  assert.equal(revenue.comparison.percent, -30);
  const delivered = cardOf(result, "encomendas_entregues");
  assert.equal(delivered.comparison.delta, 0);
  assert.equal(delivered.comparison.percent, 0);
  // Confirmadas no período (evento real hoje): João, Maria e a
  // encomenda só sinal = 3; valor = 200 + 140 + 300.
  assert.equal(cardOf(result, "encomendas_confirmadas").value, 3);
  assert.equal(cardOf(result, "valor_confirmado").value, 64000);
  // Coorte de orçamentos: 2 emitidos, 1 convertido, 1 recusado.
  assert.equal(cardOf(result, "orcamentos_emitidos").value, 2);
  assert.equal(cardOf(result, "conversao_orcamentos").value, 50);
  const cohort = tableOf(result, "orcamentos_coorte");
  assert.equal(cohort.rows.find(
    (r: any) => r.resultado.startsWith("Convertido"))
    .quantidade, 1);
  assert.equal(cohort.rows.find(
    (r: any) => r.resultado === "Recusado").quantidade, 1);
  // Pontualidade e desconto do recorte entregue.
  assert.equal(cardOf(result, "pontualidade_entrega").value, 100);
  assert.equal(cardOf(result, "desconto_concedido").value, 1000);
  // Série de entregues fecha com o cartão.
  const series = result.series[0];
  assert.equal(series.points.reduce(
    (a: number, p: any) => a + p.value, 0), 1);
  assert.equal(series.points[series.points.length - 1].label,
    today);
  // Atenção: entrega de amanhã (encomenda só sinal).
  assert.ok(result.attention.some(
    (a: any) => a.key === "entregas_amanha" && a.count === 1));
});

test("produtos: personalizado rotulado, receita/margem da Fase 7 "
  + "com cobertura, categoria e sem venda", async () => {
  const result = await analytics(owner);
  const ranking = tableOf(result, "produtos_quantidade");
  const custom = ranking.rows.find(
    (r: any) => r.produto === "Bolo personalizado teste");
  assert.ok(custom, "personalizado precisa estar no ranking");
  assert.equal(custom.tipo, "Personalizado");
  assert.equal(custom.quantidade, 1);
  assert.equal(custom.unidade, "un");
  const catalog = ranking.rows.find(
    (r: any) => r.produto === "Bolo Chocolate");
  assert.equal(catalog.quantidade, 1);
  // Receita de itens fecha com o faturamento (sem taxa): 14000.
  assert.equal(catalog.receita + custom.receita, 14000);
  assert.equal(custom.receita, 4667);
  // Sem ficha/estoque controlado: margem não calculada.
  assert.equal(custom.margem, null);
  assert.match(custom.cobertura_margem, /Custo incompleto/);
  assert.ok(result.warnings.some(
    (w: string) => /custo incompleto/i.test(w)));
  const categories = tableOf(result, "categorias");
  const bolos = categories.rows.find(
    (r: any) => r.categoria === "Bolos");
  assert.equal(bolos.receita, catalog.receita);
  assert.ok(categories.rows.some(
    (r: any) => r.categoria === "Sem categoria"));
  const unsold = tableOf(result, "produtos_sem_venda");
  assert.ok(unsold.rows.some(
    (r: any) => r.produto === "Doce Sem Venda"));
  assert.equal(cardOf(result, "produtos_sem_venda").value, 1);
});

test("clientes: novos, primeira compra, origem, aniversário e "
  + "ranking por valor sem contato", async () => {
  const result = await analytics(owner);
  assert.equal(cardOf(result, "clientes_novos").value, 2);
  assert.equal(cardOf(result, "clientes_primeira_compra").value,
    1);
  assert.equal(cardOf(result, "clientes_ativos").value, 1);
  assert.equal(cardOf(result, "aniversarios_proximos").value, 1);
  const birthdays = tableOf(result, "aniversarios_proximos_lista");
  assert.equal(birthdays.rows[0].cliente, "Maria Analytics");
  assert.equal(birthdays.rows[0].em_dias, 5);
  const origin = tableOf(result, "clientes_origem");
  assert.equal(origin.rows.find(
    (r: any) => r.origem === "Instagram").compradores, 1);
  const ranking = tableOf(result, "clientes_valor");
  assert.equal(ranking.rows[0].cliente, "Maria Analytics");
  assert.equal(ranking.rows[0].valor, 14000);
  assert.ok(!JSON.stringify(result).includes("81999998888"),
    "contato não pode entrar no relatório");
});

test("member sem commercial: nenhum valor monetário no payload",
  async () => {
    const result = await analytics(member, {
      permissions: {
        commercial: false, financial: false,
        customerNames: true,
      },
    });
    assert.ok(result.cards.every(
      (c: any) => c.format !== "money"));
    assert.equal(cardOf(result, "faturamento_entregue"),
      undefined);
    assert.equal(cardOf(result, "ticket_medio_entregue"),
      undefined);
    assert.equal(cardOf(result, "valor_confirmado"), undefined);
    assert.equal(cardOf(result, "desconto_concedido"), undefined);
    assert.equal(cardOf(result, "encomendas_entregues").value, 1);
    for (const table of result.tables) {
      assert.ok(table.columns.every(
        (c: any) => c.format !== "money"),
      `tabela ${table.key} vazou coluna monetária`);
      for (const row of table.rows) {
        // participacao_pct da coorte de orçamentos é por
        // contagem (não monetária) e pode ficar; a de receita
        // (produtos/categorias) não pode.
        const forbidden = ["receita", "valor", "margem",
          "preco_medio", "ticket_medio", "valor_historico",
          ...(table.key === "produtos_quantidade"
            || table.key === "categorias"
            ? ["participacao_pct"] : [])];
        for (const field of forbidden) {
          assert.ok(!(field in row),
            `${table.key}.${field} vazou sem commercial`);
        }
      }
    }
    assert.equal(tableOf(result, "clientes_valor"), undefined);
    assert.equal(tableOf(result, "revisoes_preco"), undefined);
    assert.ok(!JSON.stringify(result).includes("14000"));
  });

test("sem customerNames: nomes fora, totais dentro; sem "
  + "financial: receita sem margem", async () => {
  const anonymous = await analytics(owner, {
    permissions: {
      commercial: true, financial: true, customerNames: false,
    },
  });
  assert.ok(!JSON.stringify(anonymous)
    .includes("Maria Analytics"));
  assert.equal(tableOf(anonymous, "clientes_valor"), undefined);
  assert.equal(cardOf(anonymous, "aniversarios_proximos"),
    undefined);
  assert.equal(cardOf(anonymous, "clientes_ativos").value, 1);
  assert.equal(cardOf(anonymous, "faturamento_entregue").value,
    14000);

  const noFinancial = await analytics(owner, {
    permissions: {
      commercial: true, financial: false, customerNames: true,
    },
  });
  const ranking = tableOf(noFinancial, "produtos_quantidade");
  assert.ok(ranking.columns.some((c: any) => c.key === "receita"));
  assert.ok(!ranking.columns.some(
    (c: any) => c.key === "margem"));
  assert.ok(ranking.rows.every((r: any) => !("margem" in r)));
});

test("isolamento entre empresas e filtros validados", async () => {
  const resultB = await analytics(ctxB);
  assert.equal(cardOf(resultB, "faturamento_entregue").value,
    99900);
  assert.equal(cardOf(resultB, "encomendas_entregues").value, 1);
  assert.ok(!JSON.stringify(resultB).includes("Maria Analytics"));
  assert.ok(!JSON.stringify(resultB)
    .includes("Bolo personalizado teste"));

  // Cliente de outra empresa como filtro em A: warning + vazio.
  const crossed = await analytics(owner, {
    filters: { customerId: customerBId },
  });
  assert.equal(cardOf(crossed, "encomendas_entregues").value, 0);
  assert.equal(cardOf(crossed, "faturamento_entregue").value, 0);
  assert.ok(crossed.warnings.some(
    (w: string) => /não pertence a esta empresa/.test(w)));

  // Filtro de cliente válido: faturamento atribuível da Maria.
  const byCustomer = await analytics(owner, {
    filters: { customerId: mariaId },
  });
  assert.equal(cardOf(byCustomer, "faturamento_entregue").value,
    14000);
  assert.equal(cardOf(byCustomer, "encomendas_entregues").value,
    1);
  assert.ok(byCustomer.warnings.some(
    (w: string) => /não aplicado aos rankings/.test(w)));

  // Filtro de categoria: ranking só com catálogo da categoria.
  const byCategory = await analytics(owner, {
    filters: { categoryId },
  });
  const ranking = tableOf(byCategory, "produtos_quantidade");
  assert.equal(ranking.rows.length, 1);
  assert.equal(ranking.rows[0].produto, "Bolo Chocolate");
  assert.ok(byCategory.warnings.some(
    (w: string) => /não aplicado aos cartões/.test(w)));

  // Filtro de produto e de status.
  const byProduct = await analytics(owner, {
    filters: { productId },
  });
  assert.equal(
    tableOf(byProduct, "produtos_quantidade").rows.length, 1);
  const byStatus = await analytics(owner, {
    filters: { status: "entregue" },
  });
  const status = tableOf(byStatus, "status_agora");
  assert.equal(status.rows.length, 1);
  assert.equal(status.rows[0].quantidade, 2);
  assert.equal(status.rows[0].valor, null);
});
