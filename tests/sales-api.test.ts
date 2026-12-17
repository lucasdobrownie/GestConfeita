import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  createSalesOrder, deleteSalesOrder, duplicateSalesOrder,
  getSalesOrder, limitedEditSalesOrder, listSalesOrders,
  transitionSalesOrder, updateSalesOrder,
} from "../lib/repositories/sales";
import {
  getCustomer, saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import { completeProductionForSalesOrder }
  from "./production-helper";
import {
  customerSchema, parseOrThrow, salesOrderSchema,
  salesTransitionSchema,
} from "../lib/validation";

// Fase 5, etapa 2 — fluxo orçamento -> aprovação/conversão, validade/
// expiração/recusa/revisão, conversão idempotente, preço congelado,
// totais em centavos, pedido rápido, edição e histórico do cliente.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const owner = { userId: ownerA, companyId: A };
const admin = { userId: adminA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const T0 = new Date("2026-12-16T15:00:00.000Z"); // 12:00 em Recife

let db: Database;
let seq = 0;
let customerId = "";
let variantId = "";
let unpricedVariantId = "";

const doc = (extra: any = {}) => parseOrThrow(salesOrderSchema, {
  customerId,
  items: [{
    clientKey: "bolo", itemKind: "catalogo",
    productVariantId: variantId, quantity: 2,
  }],
  ...extra,
});
const transition = (extra: any) =>
  parseOrThrow(salesTransitionSchema, extra);
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava erro ${code}`);
};

async function makeCustomer(name = `Cliente ${++seq}`) {
  const c = await saveCustomer(db, owner, parseOrThrow(customerSchema, {
    name,
    contacts: [{
      kind: "whatsapp", value: `819${10000000 + (++seq)}`,
      isPrimary: true,
    }],
    addresses: [{
      label: "Casa", street: "Rua das Flores", number: "10",
      district: "Centro", city: "Recife", state: "PE",
      zipCode: "50000000", isDefault: true,
    }],
  }));
  return c.id;
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-vendas');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer');
  `);
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0, defaultDeliveryFee: 15,
    discountLimitPct: 10, allowConfirmWithShortage: false,
    allowDeliveryWithBalance: false, quoteTerms: "Validade de 7 dias.",
    cancellationTerms: null, messageTemplates: {},
  });
  customerId = await makeCustomer("Maria Teste");
  const product = (await db.adminQuery(
    `insert into public.products(company_id,name,slug,status,product_type)
     values ($1,'Bolo de chocolate','bolo-chocolate-vendas','ativo',
       'produzido') returning id`, [A])).rows[0] as any;
  variantId = ((await db.adminQuery(
    `insert into public.product_variants(
       company_id,product_id,name,size_label,sku,price_override)
     values ($1,$2,'20 cm','20 cm','BOLO20',100.00) returning id`,
    [A, product.id])).rows[0] as any).id;
  const product2 = (await db.adminQuery(
    `insert into public.products(company_id,name,slug,status,product_type)
     values ($1,'Doce sem preço','doce-sem-preco-vendas','ativo',
       'produzido') returning id`, [A])).rows[0] as any;
  unpricedVariantId = ((await db.adminQuery(
    `insert into public.product_variants(company_id,product_id,name)
     values ($1,$2,'Padrão') returning id`,
    [A, product2.id])).rows[0] as any).id;
});
after(async () => { await db.close(); });

test("fluxo: rascunho -> emitir -> aprovar converte o mesmo registro", async () => {
  const draft = await createSalesOrder(db, member, doc({
    items: [
      { clientKey: "bolo", itemKind: "catalogo",
        productVariantId: variantId, quantity: 2 },
      { clientKey: "topo", itemKind: "personalizado",
        name: "Topo personalizado", description: "Topo com nome",
        quantity: 1, unitPrice: 25.5 },
      { clientKey: "extra", parentClientKey: "bolo",
        itemKind: "adicional", name: "Recheio extra",
        quantity: 1, unitPrice: 10 },
    ],
    fulfillment: "entrega",
    scheduledStartAt: "2026-12-20T17:00:00.000Z",
  }), { now: T0 });
  assert.equal(draft.status, "orcamento_rascunho");
  assert.equal(draft.quoteLabel, null);
  // 2×100 + 25,50 + 10 + taxa padrão 15 = 250,50; sinal 50% = 125,25
  assert.equal(draft.totalAmount, 250.5);
  assert.equal(draft.deliveryFeeAmount, 15);
  assert.equal(draft.depositRequiredAmount, 125.25);
  assert.equal(draft.items.length, 3);
  const adicional = draft.items.find((i: any) => i.itemKind === "adicional");
  const bolo = draft.items.find((i: any) => i.itemKind === "catalogo");
  assert.equal(adicional.parentItemId, bolo.id);
  assert.equal(bolo.unitPrice, 100);
  assert.equal(bolo.priceSource, "catalogo");

  const issued = await transitionSalesOrder(db, member, draft.id,
    transition({ action: "emitir", expectedVersion: draft.version,
      idempotencyKey: "emitir-fluxo-1" }), { now: T0 });
  assert.equal(issued.status, "orcamento");
  assert.match(issued.quoteLabel, /^ORC-2026-\d{4}$/);
  assert.equal(issued.quoteRevision, 1);
  assert.equal(new Date(issued.validUntil).toISOString(),
    "2026-12-24T02:59:59.999Z");
  assert.equal(issued.customerSnapshot.name, "Maria Teste");
  assert.equal(issued.deliveryAddressSnapshot.city, "Recife");
  assert.equal(issued.termsSnapshot, "Validade de 7 dias.");

  // Catálogo e cadastro mudam: documento emitido não muda (congelado).
  await db.adminExec(
    `update public.product_variants set price_override=999
     where id='${variantId}';
     update public.customers set name='Maria Mudou'
     where id='${customerId}';`);
  const frozen = await getSalesOrder(db, member, draft.id, { now: T0 });
  assert.equal(frozen.totalAmount, 250.5);
  assert.equal(frozen.customerName, "Maria Teste");
  assert.equal(frozen.items.find(
    (i: any) => i.itemKind === "catalogo").unitPrice, 100);
  // Matriz: viewer resumido, sem valores nem nome.
  const frozenViewer = await getSalesOrder(db, viewer, draft.id,
    { now: T0 });
  assert.equal(frozenViewer.totalAmount, undefined);
  assert.equal(frozenViewer.customerName, undefined);

  const approved = await transitionSalesOrder(db, member, draft.id,
    transition({ action: "aprovar", approvalChannel: "whatsapp",
      idempotencyKey: "aprovar-fluxo-1" }), { now: T0 });
  assert.equal(approved.id, draft.id); // mesmo registro, sem duplicar
  assert.equal(approved.documentKind, "encomenda");
  assert.equal(approved.status, "aguardando_sinal");
  assert.equal(approved.quoteLabel, issued.quoteLabel);
  assert.match(approved.orderLabel, /^ENC-2026-\d{4}$/);
  assert.equal(approved.depositPendingAmount, 125.25);
  assert.equal(approved.balanceAmount, 250.5);

  // Conversão idempotente: mesma chave, outra chave e sem chave.
  for (const key of ["aprovar-fluxo-1", "aprovar-fluxo-2", undefined]) {
    const retry = await transitionSalesOrder(db, member, draft.id,
      transition({ action: "aprovar", idempotencyKey: key }),
      { now: T0 });
    assert.equal(retry.id, draft.id);
    assert.equal(retry.orderLabel, approved.orderLabel);
    assert.equal(retry.replayed, true);
  }
  const orders = await listSalesOrders(db, owner,
    { q: "", page: 1, pageSize: 50, kind: "encomenda" }, { now: T0 });
  assert.equal(orders.items.filter(
    (o: any) => o.id === draft.id).length, 1);
  const events = (await getSalesOrder(db, owner, draft.id, { now: T0 }))
    .events;
  assert.deepEqual(events.map((e: any) => e.eventType),
    ["criado", "emitido", "aprovado_convertido"]);

  // Confirmar sem sinal: member não dispensa; admin exige motivo.
  await rejects(transitionSalesOrder(db, member, draft.id,
    transition({ action: "confirmar" }), { now: T0 }), "sinal_pendente");
  await rejects(transitionSalesOrder(db, member, draft.id,
    transition({ action: "confirmar", waiveDeposit: true,
      reason: "cliente fiel" }), { now: T0 }), "requer_administrador");
  await rejects(transitionSalesOrder(db, admin, draft.id,
    transition({ action: "confirmar", waiveDeposit: true }),
    { now: T0 }), "dispensa_sem_motivo");
  const confirmed = await transitionSalesOrder(db, admin, draft.id,
    transition({ action: "confirmar", waiveDeposit: true,
      reason: "cliente fiel, paga na entrega" }), { now: T0 });
  assert.equal(confirmed.status, "confirmado");
  assert.ok(confirmed.depositWaivedAt);

  await transitionSalesOrder(db, member, draft.id,
    transition({ action: "iniciar_producao" }), { now: T0 });
  await completeProductionForSalesOrder(db, member, draft.id,
    { now: T0 });
  const ready = await transitionSalesOrder(db, member, draft.id,
    transition({ action: "pronto" }), { now: T0 });
  assert.equal(ready.status, "pronto");
  // Entrega com saldo bloqueada pela política da empresa.
  await rejects(transitionSalesOrder(db, admin, draft.id,
    transition({ action: "entregar",
      deliveryOverrideReason: "combinado" }), { now: T0 }),
  "saldo_pendente");
  // Cancelar pronto: member não; admin com observação sim.
  await rejects(transitionSalesOrder(db, member, draft.id,
    transition({ action: "cancelar",
      cancellationReasonCode: "cliente_desistiu", reason: "desistiu" }),
    { now: T0 }), "requer_administrador");
  const cancelled = await transitionSalesOrder(db, admin, draft.id,
    transition({ action: "cancelar",
      cancellationReasonCode: "cliente_desistiu",
      reason: "cliente desistiu após pronto" }), { now: T0 });
  assert.equal(cancelled.status, "cancelado");
  assert.equal(cancelled.balanceAmount, 0);
  // Terminal não volta.
  await rejects(transitionSalesOrder(db, admin, draft.id,
    transition({ action: "iniciar_producao" }), { now: T0 }),
  "transicao_invalida");

  // Restaura preço/nome para os próximos testes.
  await db.adminExec(
    `update public.product_variants set price_override=100
     where id='${variantId}';
     update public.customers set name='Maria Teste'
     where id='${customerId}';`);
});

test("validade: revisão renova só se confirmar; expiração e recusa", async () => {
  const draft = await createSalesOrder(db, member,
    doc({ validityDays: 1 }), { now: T0 });
  const issued = await transitionSalesOrder(db, member, draft.id,
    transition({ action: "emitir" }), { now: T0 });
  assert.equal(new Date(issued.validUntil).toISOString(),
    "2026-12-18T02:59:59.999Z");
  // Expirar antes da validade é conflito.
  await rejects(transitionSalesOrder(db, member, draft.id,
    transition({ action: "expirar" }), { now: T0 }),
  "orcamento_nao_vencido");
  // Editar emitido direto não pode: é revisão.
  await rejects(updateSalesOrder(db, member, draft.id, doc(),
    { now: T0 }), "use_revisar");

  const revised = await transitionSalesOrder(db, member, draft.id,
    transition({
      action: "revisar", renewValidity: false,
      document: {
        customerId,
        items: [{ clientKey: "bolo", itemKind: "catalogo",
          productVariantId: variantId, quantity: 3,
          priceSource: "orcamento",
          id: issued.items[0].id }],
      },
    }), { now: T0 });
  assert.equal(revised.quoteRevision, 2);
  assert.equal(revised.totalAmount, 300);
  assert.equal(revised.validUntil, issued.validUntil); // não renovou
  const reviseEvent = revised.events.at(-1);
  assert.equal(reviseEvent.eventType, "revisado");
  assert.equal(reviseEvent.summary.previousItems.length, 1);
  // Revisar de novo renovando: validade anda a partir de hoje.
  const renewed = await transitionSalesOrder(db, member, draft.id,
    transition({
      action: "revisar", renewValidity: true,
      document: {
        customerId, validityDays: 5,
        items: [{ clientKey: "bolo", itemKind: "catalogo",
          productVariantId: variantId, quantity: 3,
          priceSource: "orcamento", id: revised.items[0].id }],
      },
    }), { now: T0 });
  assert.equal(renewed.quoteRevision, 3);
  assert.equal(new Date(renewed.validUntil).toISOString(),
    "2026-12-22T02:59:59.999Z");

  // Depois da validade, ler expira e aprovar é conflito.
  const later = new Date("2026-12-23T15:00:00.000Z");
  const expired = await getSalesOrder(db, member, draft.id,
    { now: later });
  assert.equal(expired.status, "orcamento_expirado");
  assert.ok(expired.expiredAt);
  await rejects(transitionSalesOrder(db, member, draft.id,
    transition({ action: "aprovar" }), { now: later }),
  "transicao_invalida");
  // Reabrir é duplicar para novo rascunho, sem números.
  const copy = await duplicateSalesOrder(db, member, draft.id, {},
    { now: later });
  assert.notEqual(copy.id, draft.id);
  assert.equal(copy.status, "orcamento_rascunho");
  assert.equal(copy.quoteLabel, null);
  assert.equal(copy.totalAmount, 300);
  assert.equal(copy.duplicatedFromId, draft.id);

  // Recusa com motivo; recusado não converte.
  const draft2 = await createSalesOrder(db, member, doc(), { now: T0 });
  await transitionSalesOrder(db, member, draft2.id,
    transition({ action: "emitir" }), { now: T0 });
  const refused = await transitionSalesOrder(db, member, draft2.id,
    transition({ action: "recusar", rejectionReasonCode: "preco",
      reason: "achou caro" }), { now: T0 });
  assert.equal(refused.status, "orcamento_recusado");
  await rejects(transitionSalesOrder(db, member, draft2.id,
    transition({ action: "aprovar" }), { now: T0 }),
  "transicao_invalida");
});

test("idempotência de criação, versão esperada e chave reutilizada", async () => {
  const payload = doc({ idempotencyKey: "criar-doc-123" });
  const first = await createSalesOrder(db, member, payload, { now: T0 });
  const replay = await createSalesOrder(db, member, payload, { now: T0 });
  assert.equal(replay.id, first.id);
  assert.equal(replay.replayed, true);
  await rejects(createSalesOrder(db, member,
    doc({ idempotencyKey: "criar-doc-123", notes: "outro conteúdo" }),
    { now: T0 }), "chave_idempotencia_reutilizada");
  await rejects(transitionSalesOrder(db, member, first.id,
    transition({ action: "emitir", expectedVersion: 99 }), { now: T0 }),
  "versao_desatualizada");
  const issued = await transitionSalesOrder(db, member, first.id,
    transition({ action: "emitir", idempotencyKey: "acao-doc-123" }),
    { now: T0 });
  assert.equal(issued.status, "orcamento");
  await rejects(transitionSalesOrder(db, member, first.id,
    transition({ action: "recusar", idempotencyKey: "acao-doc-123" }),
    { now: T0 }), "chave_idempotencia_reutilizada");
});

test("preço manual, item sem preço e desconto acima do limite", async () => {
  // Member não faz preço manual; admin exige motivo.
  const manual = doc({ items: [{ clientKey: "b", itemKind: "catalogo",
    productVariantId: variantId, quantity: 1, unitPrice: 80,
    manualPriceReason: "aniversário" }] });
  await rejects(createSalesOrder(db, member, manual, { now: T0 }),
    "requer_administrador");
  await rejects(createSalesOrder(db, admin, doc({ items: [{
    clientKey: "b", itemKind: "catalogo",
    productVariantId: variantId, quantity: 1, unitPrice: 80 }] }),
  { now: T0 }), "preco_manual_sem_motivo");
  const ok = await createSalesOrder(db, admin, manual, { now: T0 });
  assert.equal(ok.items[0].unitPrice, 80);
  assert.equal(ok.items[0].priceSource, "manual");

  // Catálogo sem preço: rascunho salva sinalizado, emitir bloqueia.
  const unpriced = await createSalesOrder(db, member, doc({ items: [{
    clientKey: "s", itemKind: "catalogo",
    productVariantId: unpricedVariantId, quantity: 1 }] }), { now: T0 });
  assert.equal(unpriced.hasUnpricedItems, true);
  assert.equal(unpriced.items[0].unitPrice, null);
  await rejects(transitionSalesOrder(db, member, unpriced.id,
    transition({ action: "emitir" }), { now: T0 }), "item_sem_preco");

  // Desconto de 20% > limite de 10%: member não, admin com motivo sim.
  const discounted = doc({ orderDiscountType: "percentual",
    orderDiscountValue: 20, orderDiscountReason: "festa da empresa" });
  await rejects(createSalesOrder(db, member, discounted, { now: T0 }),
    "requer_administrador");
  await rejects(createSalesOrder(db, admin,
    doc({ orderDiscountType: "percentual", orderDiscountValue: 20 }),
    { now: T0 }), "desconto_sem_motivo");
  const discountedOk = await createSalesOrder(db, admin, discounted,
    { now: T0 });
  assert.equal(discountedOk.totalAmount, 160); // 200 − 20%
});

test("pedido rápido nasce encomenda; totais em centavos exatos", async () => {
  const quick = await createSalesOrder(db, member, doc({
    mode: "pedido_rapido", fulfillment: "entrega",
    items: [
      { clientKey: "a", itemKind: "personalizado", name: "Doce A",
        description: "Doce A", quantity: 3, unitPrice: 33.33,
        discountAmount: 9.99 },
      { clientKey: "b", itemKind: "personalizado", name: "Doce B",
        description: "Doce B", quantity: 1, unitPrice: 0.01 },
    ],
    orderDiscountType: "valor", orderDiscountValue: 0.01,
    deliveryFee: 7.77,
  }), { now: T0 });
  assert.equal(quick.documentKind, "encomenda");
  assert.equal(quick.status, "aguardando_sinal");
  assert.match(quick.orderLabel, /^ENC-2026-\d{4}$/);
  assert.equal(quick.quoteLabel, null);
  // 99,99 − 9,99 + 0,01 − 0,01 + 7,77 = 97,77
  assert.equal(quick.totalAmount, 97.77);
  assert.equal(quick.customerSnapshot.name, "Maria Teste");

  // Adicional de catálogo ligado ao item pai.
  const withAddon = await createSalesOrder(db, member, doc({
    mode: "pedido_rapido",
    items: [
      { clientKey: "pai", itemKind: "personalizado", name: "Bolo base",
        description: "Bolo base", quantity: 1, unitPrice: 50 },
      { clientKey: "add", parentClientKey: "pai",
        itemKind: "adicional", productVariantId: variantId,
        quantity: 1 },
    ],
  }), { now: T0 });
  assert.equal(withAddon.totalAmount, 150);
  assert.equal(withAddon.items[1].parentItemId, withAddon.items[0].id);
  assert.equal(withAddon.items[1].unitPrice, 100);

  // Busca por cliente/produto e filtro de atrasadas.
  const byCustomer = await listSalesOrders(db, owner,
    { q: "Maria Teste", page: 1, pageSize: 50, kind: "encomenda" },
    { now: T0 });
  assert.ok(byCustomer.items.some((o: any) => o.id === quick.id));
  const overdue = await listSalesOrders(db, owner,
    { q: "", page: 1, pageSize: 50, kind: "encomenda",
      overdueOnly: true },
    { now: new Date("2027-01-10T15:00:00.000Z") });
  assert.ok(overdue.items.every((o: any) => o.isOverdue));

  // Pedido rápido sem preço / entrega sem endereço não nasce.
  await rejects(createSalesOrder(db, member, doc({
    mode: "pedido_rapido", items: [{ clientKey: "s",
      itemKind: "catalogo", productVariantId: unpricedVariantId,
      quantity: 1 }] }), { now: T0 }), "item_sem_preco");
  const noAddressCustomer = await saveCustomer(db, owner,
    parseOrThrow(customerSchema, { name: "Sem Endereço",
      contacts: [{ kind: "whatsapp", value: `819${10000000 + (++seq)}`,
        isPrimary: true }] }));
  await rejects(createSalesOrder(db, member, doc({
    mode: "pedido_rapido", customerId: noAddressCustomer.id,
    fulfillment: "entrega" }), { now: T0 }),
  "endereco_entrega_obrigatorio");
});

test("edição: member limitado, admin altera e sinal descoberto volta", async () => {
  const quick = await createSalesOrder(db, member,
    doc({ mode: "pedido_rapido", depositRequiredAmount: 0 }),
    { now: T0 });
  // Sinal zero só confirma com confirmação explícita.
  await rejects(transitionSalesOrder(db, member, quick.id,
    transition({ action: "confirmar" }), { now: T0 }),
  "sinal_zero_nao_confirmado");
  const confirmed = await transitionSalesOrder(db, member, quick.id,
    transition({ action: "confirmar", confirmZeroDeposit: true }),
    { now: T0 });
  assert.equal(confirmed.status, "confirmado");

  // Member não edita itens/valores de confirmado; observação/horário sim.
  await rejects(updateSalesOrder(db, member, quick.id, doc(),
    { now: T0 }), "requer_administrador");
  const limited = await limitedEditSalesOrder(db, member, quick.id, {
    notes: "entregar na portaria",
    scheduledStartAt: "2026-12-21T17:00:00.000Z",
    expectedVersion: confirmed.version,
  }, { now: T0 });
  assert.equal(limited.notes, "entregar na portaria");

  // Admin aumenta o documento e o sinal exigido: volta a aguardar sinal.
  const edited = await updateSalesOrder(db, admin, quick.id, doc({
    items: [{ clientKey: "bolo", itemKind: "catalogo",
      productVariantId: variantId, quantity: 4,
      priceSource: "orcamento", id: confirmed.items[0].id }],
    depositRequiredPct: 50,
  }), { now: T0 });
  assert.equal(edited.totalAmount, 400);
  assert.equal(edited.depositRequiredAmount, 200);
  assert.equal(edited.status, "aguardando_sinal");
  assert.equal(edited.events.at(-1).summary.depositIncreased, true);

  // Excluir: só rascunho, só admin.
  const draft = await createSalesOrder(db, member, doc(), { now: T0 });
  await rejects(deleteSalesOrder(db, member, draft.id, { now: T0 }),
    "requer_administrador");
  await deleteSalesOrder(db, admin, draft.id, { now: T0 });
  await rejects(getSalesOrder(db, owner, draft.id, { now: T0 }),
    "nao_encontrado");
  await rejects(deleteSalesOrder(db, admin, quick.id, { now: T0 }),
    "documento_nao_excluivel");
});

test("entrega com saldo pela política e histórico derivado do cliente", async () => {
  await saveSalesSettings(db, owner, {
    timezone: "America/Recife", quoteValidityDays: 7,
    depositRequiredPct: 50, depositMinAmount: 0, defaultDeliveryFee: 15,
    discountLimitPct: 10, allowConfirmWithShortage: false,
    allowDeliveryWithBalance: true, quoteTerms: "Validade de 7 dias.",
    cancellationTerms: null, messageTemplates: {},
  });
  const histCustomer = await makeCustomer("Cliente Histórico");
  const quick = await createSalesOrder(db, member, doc({
    mode: "pedido_rapido", customerId: histCustomer,
    depositRequiredAmount: 0,
  }), { now: T0 });
  await transitionSalesOrder(db, member, quick.id,
    transition({ action: "confirmar", confirmZeroDeposit: true }),
    { now: T0 });
  await completeProductionForSalesOrder(db, member, quick.id,
    { now: T0 });
  await transitionSalesOrder(db, member, quick.id,
    transition({ action: "pronto" }), { now: T0 });
  // Com saldo: member não entrega; admin com motivo entrega.
  await rejects(transitionSalesOrder(db, member, quick.id,
    transition({ action: "entregar",
      deliveryOverrideReason: "combinado" }), { now: T0 }),
  "requer_administrador");
  const delivered = await transitionSalesOrder(db, admin, quick.id,
    transition({ action: "entregar",
      deliveryOverrideReason: "paga no Pix ao receber" }), { now: T0 });
  assert.equal(delivered.status, "entregue");
  assert.ok(delivered.deliveredAt);
  assert.equal(delivered.balanceAmount, 200);

  const customer = await getCustomer(db, owner, histCustomer);
  assert.equal(customer.history.ordersCount, 1);
  assert.equal(customer.history.deliveredCount, 1);
  assert.equal(customer.history.totalSpent, 200);
  assert.equal(customer.history.openBalance, 200);
  assert.ok(customer.history.lastOrderAt);
  assert.equal(customer.history.frequentProducts[0].name,
    "Bolo de chocolate");
  assert.equal(customer.history.recentDocuments[0].orderLabel,
    quick.orderLabel);
  assert.equal(customer.history.recentDocuments[0].status, "entregue");
});
