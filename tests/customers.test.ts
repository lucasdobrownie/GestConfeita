import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  anonymizeCustomer, checkCustomerDuplicates, deleteCustomer,
  exportCustomer, getCustomer, getSalesSettings, listCustomers,
  saveCustomer, saveSalesSettings,
} from "../lib/repositories/customers";
import {
  DEFAULT_SALES_SETTINGS, maskDocument, normalizeEmail,
  normalizePhoneBR, normalizeTags, validateBirthday,
  validateSalesSettings,
} from "../lib/domain/customers";
import { customerSchema, parseOrThrow } from "../lib/validation";

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const ownerCtx = { userId: ownerA, companyId: A };
const adminCtx = { userId: adminA, companyId: A };
const memberCtx = { userId: memberA, companyId: A };
const viewerCtx = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };

let db: Database;
let seq = 0;
const phone = () => `819${String(10000000 + (++seq))}`; // DDD 81 + celular
const ts = (v: any) => new Date(v).getTime();

function customerInput(extra: any = {}) {
  return parseOrThrow(customerSchema, {
    name: `Cliente ${++seq}`,
    contacts: [{ kind: "whatsapp", value: phone(), isPrimary: true }],
    ...extra,
  });
}
const settingsInput = (extra: any = {}) => ({
  timezone: "America/Recife", quoteValidityDays: 5,
  depositRequiredPct: 40, depositMinAmount: 30, defaultDeliveryFee: 12.5,
  discountLimitPct: 8, allowConfirmWithShortage: false,
  allowDeliveryWithBalance: true, quoteTerms: "Validade de 5 dias.",
  cancellationTerms: null,
  messageTemplates: { orcamento: "Olá, {nome}!" }, ...extra,
});

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-clientes'),
      ('${B}','Empresa B','empresa-b-clientes');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
  `);
});
after(async () => { await db.close(); });

// ------------------------------------------------------------- domínio
test("domínio: telefone BR normaliza máscara/DDI e recusa inválido", () => {
  for (const raw of ["(81) 99999-1234", "81999991234",
    "+55 81 99999-1234", "55 81 99999 1234"]) {
    const r = normalizePhoneBR(raw);
    assert.equal(r.valid, true, raw);
    assert.equal(r.normalized, "5581999991234");
    assert.equal(r.display, "(81) 99999-1234");
  }
  assert.equal(normalizePhoneBR("(81) 3333-4444").normalized,
    "558133334444");
  for (const raw of ["99999-1234", "(81) 89999-1234", "(81) 9999-1234",
    "(01) 99999-1234", "+1 415 555 0132", ""]) {
    assert.equal(normalizePhoneBR(raw).valid, false, raw);
  }
});

test("domínio: e-mail, máscara de documento, tags e aniversário", () => {
  assert.deepEqual(normalizeEmail("  Maria@Exemplo.COM "),
    { valid: true, normalized: "maria@exemplo.com" });
  assert.equal(normalizeEmail("sem-arroba.com").valid, false);
  assert.equal(maskDocument("52998224725"), "***.***.247-**");
  assert.equal(maskDocument("529.982.247-25"), "***.***.247-**");
  assert.equal(maskDocument("***.***.247-**"), "***.***.247-**");
  assert.equal(maskDocument("11222333000181"), "**.***.***/0001-**");
  assert.equal(maskDocument("11.222.333/0001-81"), "**.***.***/0001-**");
  assert.deepEqual(normalizeTags([" VIP ", "vip", "", "Casamento"]),
    ["VIP", "Casamento"]);
  // Sem ano: 29/02 é aceito; com ano, só bissexto.
  assert.equal(validateBirthday({ month: 2, day: 29, year: null }), null);
  assert.equal(validateBirthday({ month: 2, day: 29, year: 2024 }), null);
  assert.match(validateBirthday({ month: 2, day: 29, year: 2023 })!,
    /bissexto/);
  assert.match(validateBirthday({ month: 4, day: 31, year: null })!,
    /dia/);
  assert.match(validateBirthday({ month: null, day: 10, year: null })!,
    /dia e mês/);
  assert.equal(validateBirthday({ month: null, day: null, year: null }),
    null);
});

test("domínio: configuração de venda valida fuso e faixas", () => {
  assert.equal(validateSalesSettings(DEFAULT_SALES_SETTINGS), null);
  assert.match(validateSalesSettings(
    { ...DEFAULT_SALES_SETTINGS, timezone: "Marte/Olympus" })!, /fuso/);
  assert.match(validateSalesSettings(
    { ...DEFAULT_SALES_SETTINGS, depositRequiredPct: 101 })!, /sinal/);
  assert.match(validateSalesSettings(
    { ...DEFAULT_SALES_SETTINGS, messageTemplates: { "Chave Ruim": "x" } })!,
    /modelo/);
});

// -------------------------------------------------------- configurações
test("configurações: padrão sem gravar, só admin altera, auditado", async () => {
  const beforeSave = await getSalesSettings(db, viewerCtx);
  assert.equal(beforeSave.isDefault, true);
  assert.equal(beforeSave.settings.timezone, "America/Sao_Paulo");
  // Leitura não criou linha.
  const rows = await db.adminQuery(
    `select count(*)::int total from public.company_sales_settings
     where company_id=$1`, [A]);
  assert.equal((rows.rows[0] as any).total, 0);

  await assert.rejects(saveSalesSettings(db, memberCtx, settingsInput()),
    (e: any) => e.code === "requer_administrador");
  await assert.rejects(
    saveSalesSettings(db, adminCtx, settingsInput({ timezone: "X/Y" })),
    (e: any) => e.code === "configuracao_invalida");

  const saved = await saveSalesSettings(db, adminCtx, settingsInput());
  assert.equal(saved.isDefault, false);
  assert.equal(saved.settings.timezone, "America/Recife");
  assert.equal(saved.settings.depositRequiredPct, 40);
  assert.equal(saved.settings.defaultDeliveryFee, 12.5);
  assert.deepEqual(saved.settings.messageTemplates,
    { orcamento: "Olá, {nome}!" });

  const read = await getSalesSettings(db, memberCtx);
  assert.equal(read.settings.quoteValidityDays, 5);
  // Empresa B continua no padrão (isolamento).
  assert.equal((await getSalesSettings(db, ctxB)).isDefault, true);
  const direct = await db.queryAs(ownerB,
    `select * from public.company_sales_settings_operational where company_id=$1`, [A]);
  assert.equal(direct.rows.length, 0);
  const auditRows = await db.adminQuery(
    `select summary from public.audit_logs
     where company_id=$1 and entity='company_sales_settings'`, [A]);
  assert.equal(auditRows.rows.length, 1);
  assert.ok((auditRows.rows[0] as any).summary.changed
    .includes("timezone"));
});

// -------------------------------------------------------------- clientes
let maria: any;
test("cliente completo: contatos, endereço, consentimento, histórico vazio", async () => {
  maria = await saveCustomer(db, memberCtx, customerInput({
    name: "Maria Silva", document: "529.982.247-25",
    source: "instagram", birthdayDay: 29, birthdayMonth: 2,
    preferences: "Chocolate meio amargo",
    dietaryRestrictions: "Alergia a amendoim",
    tags: ["VIP", "vip"],
    marketingConsent: true, marketingConsentSource: "balcão",
    privacyNoticeAck: true,
    contacts: [
      { kind: "whatsapp", value: "(81) 99999-1234", isPrimary: true },
      { kind: "email", value: "Maria@Exemplo.com" },
    ],
    addresses: [{
      label: "Casa", zipCode: "50000-000", street: "Rua das Flores",
      number: "123", district: "Centro", city: "Recife", state: "pe",
      isDefault: true,
    }],
  }));
  // Matriz: member cadastra, mas documento volta mascarado;
  // owner lê completo.
  assert.equal(maria.document, "***.***.247-**");
  assert.equal(maria.documentFormatted, "***.***.247-**");
  const mariaOwner = await getCustomer(db, ownerCtx, maria.id);
  assert.equal(mariaOwner.document, "52998224725");
  assert.deepEqual(maria.tags, ["VIP"]);
  assert.ok(maria.marketingConsentAt);
  assert.ok(maria.privacyNoticeAckAt);
  assert.equal(maria.contacts[0].normalizedValue, "5581999991234");
  assert.equal(maria.contacts[0].displayValue, "(81) 99999-1234");
  assert.equal(maria.contacts[1].normalizedValue, "maria@exemplo.com");
  assert.equal(maria.addresses[0].zipCode, "50000000");
  assert.equal(maria.addresses[0].state, "PE");
  assert.equal(maria.history.ordersCount, 0);
  // Histórico comercial agregado exige liberação comercial.
  assert.equal(maria.history.totalSpent, undefined);
  assert.equal(maria.history.lastOrderAt, null);
});

test("lista: busca, documento mascarado e sem dado sensível", async () => {
  // Matriz: busca do viewer não é oráculo de contato/nome.
  const byPhoneViewer = await listCustomers(db, viewerCtx,
    { q: "999991234", page: 1, pageSize: 20 });
  assert.equal(byPhoneViewer.total, 0);
  const byPhone = await listCustomers(db, memberCtx,
    { q: "999991234", page: 1, pageSize: 20 });
  assert.equal(byPhone.total, 1);
  assert.equal(byPhone.items[0].document, null);
  assert.equal(byPhone.items[0].documentFormatted, "***.***.247-**");
  assert.equal(byPhone.items[0].preferences, undefined);
  assert.equal(byPhone.items[0].dietaryRestrictions, undefined);
  assert.equal(byPhone.items[0].primaryContact?.displayValue,
    "(81) 99999-1234");
  assert.equal(byPhone.items[0].city, "Recife");
  const byTag = await listCustomers(db, memberCtx,
    { q: "vip", page: 1, pageSize: 20 });
  assert.equal(byTag.total, 1);
  const byStatus = await listCustomers(db, memberCtx,
    { q: "", page: 1, pageSize: 20, status: "bloqueado" });
  assert.equal(byStatus.total, 0);
});

test("duplicidade: telefone/e-mail exigem confirmação; documento nunca", async () => {
  // Mesmo número como "telefone" colide com o WhatsApp da Maria.
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    name: "Outra Maria",
    contacts: [{ kind: "telefone", value: "+55 81 99999-1234" }],
  })), (e: any) => e.code === "cliente_duplicado"
    && e.details.matches[0].customerId === maria.id
    && e.details.matches[0].matchedBy.includes("telefone"));
  // Pré-checagem mostra o cadastro existente sem gravar.
  const check = await checkCustomerDuplicates(db, memberCtx, {
    contacts: [{ kind: "email", value: "MARIA@exemplo.com" }],
  });
  assert.equal(check.matches.length, 1);
  assert.equal(check.matches[0].name, "Maria Silva");

  // Confirmado: entra como contato compartilhado.
  const shared = await saveCustomer(db, memberCtx, customerInput({
    name: "João Silva (irmão)", confirmDuplicate: true,
    contacts: [{ kind: "whatsapp", value: "81999991234",
      isPrimary: true }],
  }));
  assert.equal(shared.contacts[0].isShared, true);

  // Documento repetido não entra nem confirmando.
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    name: "Clone", document: "52998224725", confirmDuplicate: true,
  })), (e: any) => e.code === "cliente_duplicado"
    && e.details.matches.some(
      (m: any) => m.matchedBy.includes("documento")));
  // Mesmo telefone em outra empresa é outro cadastro, sem conflito.
  const inB = await saveCustomer(db, ctxB, customerInput({
    name: "Maria de B",
    contacts: [{ kind: "whatsapp", value: "81999991234",
      isPrimary: true }],
  }));
  assert.ok(inB.id);
});

test("validações: documento, contato, aniversário, UF/CEP, repetido", async () => {
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    document: "529.982.247-26",
  })), (e: any) => e.code === "documento_invalido");
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    personType: "juridica", document: "529.982.247-25",
  })), (e: any) => e.code === "documento_invalido");
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    contacts: [{ kind: "whatsapp", value: "123" }],
  })), (e: any) => e.code === "contato_invalido");
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    birthdayDay: 29, birthdayMonth: 2, birthdayYear: 2023,
  })), (e: any) => e.code === "aniversario_invalido");
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    addresses: [{ label: "Casa", zipCode: "123", state: "XX" }],
  })), (e: any) => ["cep_invalido", "uf_invalida"].includes(e.code));
  const same = phone();
  await assert.rejects(saveCustomer(db, memberCtx, customerInput({
    contacts: [
      { kind: "whatsapp", value: same },
      { kind: "telefone", value: same },
    ],
  })), (e: any) => e.code === "contato_repetido");
  assert.throws(() => customerInput({
    contacts: [
      { kind: "whatsapp", value: phone(), isPrimary: true },
      { kind: "email", value: "a@b.com", isPrimary: true },
    ],
  }), /principal/);
});

test("edição substitui contatos e consentimento revoga/preserva", async () => {
  const consentAt = maria.marketingConsentAt;
  const updated = await saveCustomer(db, memberCtx, customerInput({
    name: "Maria Silva", document: "52998224725", source: "instagram",
    birthdayDay: 29, birthdayMonth: 2, marketingConsent: true,
    contacts: [{ kind: "whatsapp", value: "(81) 98888-7777",
      isPrimary: true }],
    addresses: [],
  }), maria.id);
  assert.equal(updated.contacts.length, 1);
  assert.equal(updated.contacts[0].normalizedValue, "5581988887777");
  assert.equal(updated.addresses.length, 0);
  // Consentimento já dado mantém o timestamp original.
  assert.equal(ts(updated.marketingConsentAt), ts(consentAt));
  const revoked = await saveCustomer(db, memberCtx, customerInput({
    name: "Maria Silva", document: "52998224725",
    marketingConsent: false, privacyNoticeAck: false,
    contacts: [{ kind: "whatsapp", value: "(81) 98888-7777",
      isPrimary: true }],
    addresses: [],
  }), maria.id);
  assert.equal(revoked.marketingConsentAt, null);
  assert.equal(revoked.marketingConsentSource, null);
  assert.equal(revoked.privacyNoticeAckAt, null);
  maria = revoked;
});

test("papéis: viewer lê e não escreve; member não exclui/exporta/anonimiza", async () => {
  const read = await getCustomer(db, viewerCtx, maria.id);
  // Matriz: viewer resumido, sem nome/contatos do cliente.
  assert.equal(read.name, undefined);
  assert.equal(read.contacts, undefined);
  await assert.rejects(saveCustomer(db, viewerCtx, customerInput()),
    (e: any) => e.code === "somente_leitura");
  await assert.rejects(deleteCustomer(db, memberCtx, maria.id),
    (e: any) => e.code === "requer_administrador");
  await assert.rejects(exportCustomer(db, memberCtx, maria.id),
    (e: any) => e.code === "requer_administrador");
  await assert.rejects(
    anonymizeCustomer(db, memberCtx, maria.id, "pedido da cliente"),
    (e: any) => e.code === "requer_administrador");
  // SQL direto também respeita: viewer não insere, member não exclui
  // (soft) nem anonimiza.
  await assert.rejects(db.queryAs(viewerA,
    `insert into public.customers(company_id,name) values ($1,'X')`, [A]),
    /row-level security/i);
  await assert.rejects(db.queryAs(memberA,
    `update public.customers set deleted_at=now() where id=$1`, [maria.id]),
    /row-level security/i);
  await assert.rejects(db.queryAs(memberA,
    `update public.customers set anonymized_at=now() where id=$1`,
    [maria.id]), /row-level security/i);
});

test("RLS: empresa B não lê, escreve nem liga contato no cliente de A", async () => {
  const listB = await listCustomers(db, ctxB,
    { q: "Maria Silva", page: 1, pageSize: 20 });
  assert.equal(listB.total, 0);
  await assert.rejects(getCustomer(db, ctxB, maria.id),
    (e: any) => e.code === "nao_encontrado");
  const direct = await db.queryAs(ownerB,
    `select * from public.customers_operational where id=$1`, [maria.id]);
  assert.equal(direct.rows.length, 0);
  const upd = await db.queryAs(ownerB,
    `update public.customers set name='invadido' where id=$1 returning id`,
    [maria.id]);
  assert.equal(upd.rows.length, 0);
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.customers(company_id,name) values ($1,'X')`, [A]),
    /row-level security/i);
  // FK composta: contato de B apontando para cliente de A é barrado.
  await assert.rejects(db.queryAs(ownerB,
    `insert into public.customer_contacts(
       company_id,customer_id,kind,value,normalized_value)
     values ($1,$2,'whatsapp','81999990000','5581999990000')`,
    [B, maria.id]), /foreign key/i);
});

test("exportação LGPD: admin exporta com contatos e fica auditado", async () => {
  const exported = await exportCustomer(db, adminCtx, maria.id);
  assert.equal(exported.customer.name, "Maria Silva");
  assert.equal(exported.customer.document, "52998224725");
  assert.equal(exported.customer.contacts.length, 1);
  assert.ok(exported.exportedAt);
  const auditRows = await db.adminQuery(
    `select action from public.audit_logs
     where company_id=$1 and entity='customers' and entity_id=$2
       and action='export'`, [A, maria.id]);
  assert.equal(auditRows.rows.length, 1);
});

test("anonimização: apaga identificadores, é irreversível e libera contato", async () => {
  const anon = await anonymizeCustomer(
    db, adminCtx, maria.id, "pedido da titular (LGPD)");
  assert.equal(anon.name, "Cliente anonimizado");
  assert.equal(anon.document, null);
  assert.equal(anon.birthdayDay, null);
  assert.equal(anon.preferences, null);
  assert.deepEqual(anon.tags, []);
  assert.equal(anon.contacts.length, 0);
  assert.equal(anon.addresses.length, 0);
  assert.equal(anon.status, "inativo");
  assert.ok(anon.anonymizedAt);

  await assert.rejects(
    anonymizeCustomer(db, adminCtx, maria.id, "de novo"),
    (e: any) => e.code === "cliente_anonimizado");
  await assert.rejects(saveCustomer(db, adminCtx, customerInput({
    name: "Maria de volta",
  }), maria.id), (e: any) => e.code === "cliente_anonimizado");
  // Nem SQL direto de admin recoloca identificador (trigger).
  await assert.rejects(db.queryAs(adminA,
    `update public.customers set name='Maria' where id=$1`, [maria.id]),
    /cliente_anonimizado/);
  await assert.rejects(db.queryAs(memberA,
    `insert into public.customer_contacts(
       company_id,customer_id,kind,value,normalized_value)
     values ($1,$2,'whatsapp','81988887777','5581988887777')`,
    [A, maria.id]), /cliente_anonimizado/);
  // O telefone antigo não acusa mais duplicidade.
  const check = await checkCustomerDuplicates(db, memberCtx, {
    contacts: [{ kind: "whatsapp", value: "81988887777" }],
  });
  assert.equal(check.matches.length, 0);
  const auditRows = await db.adminQuery(
    `select summary from public.audit_logs
     where company_id=$1 and entity='customers' and entity_id=$2
       and action='anonymize'`, [A, maria.id]);
  assert.equal(auditRows.rows.length, 1);
});

test("exclusão soft por admin some da lista e do detalhe", async () => {
  const temp = await saveCustomer(db, memberCtx,
    customerInput({ name: "Temporário" }));
  assert.deepEqual(await deleteCustomer(db, ownerCtx, temp.id),
    { ok: true });
  await assert.rejects(getCustomer(db, ownerCtx, temp.id),
    (e: any) => e.code === "nao_encontrado");
  const list = await listCustomers(db, ownerCtx,
    { q: "Temporário", page: 1, pageSize: 20 });
  assert.equal(list.total, 0);
  await assert.rejects(deleteCustomer(db, ownerCtx, temp.id),
    (e: any) => e.code === "nao_encontrado");
});
