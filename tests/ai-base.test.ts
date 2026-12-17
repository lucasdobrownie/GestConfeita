import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Database, sealStorefrontScope } from "../lib/db/client";
import {
  askAssistant, consumeAiQuota, createAiDraft, deleteAiConversation,
  discardAiDraft, getAiConversation, getAiSettings, getAiUsage,
  listAiConversations, listAiDrafts, releaseAiQuota, reserveAiQuota,
  updateAiDraft, updateAiSettings, aiPayloadHash,
} from "../lib/repositories/ai";
import { updateAnalyticsSettings } from
  "../lib/repositories/analytics-settings";
import {
  fakeAiProvider, notConfiguredAiProvider,
} from "../lib/domain/ai-provider";
import {
  aiPermissions, aiSuggestedQuestions,
} from "../lib/domain/ai-permissions";
import {
  buildEnvelope, checkCitedNumbers, centsFromReais,
  formatCitationLine, moneyFromCents, moneyFromReais,
} from "../lib/domain/ai-envelope";
import {
  aiPeriodStart, aiQuotaPercent, aiQuotaThresholdCrossed,
  canReserveAiQuota, estimateAiCostCents,
} from "../lib/domain/ai-quota";
import {
  aiMessageCreateSchema, aiSettingsSchema, parseOrThrow,
} from "../lib/validation";
import {
  assertAssistantEnvironmentAllowed,
} from "../lib/context/dev-context";
import { assertEnvironmentAllowed } from "../lib/db/client";

// Fase 10, etapa 1 — base do assistente: configurações (nasce
// desligado, modo teste), histórico privado por usuário com RLS,
// uso append-only, cota reserva/consome/libera idempotente,
// provedor não configurado honesto e falso determinístico sem
// rede, schema estrito e trava anti-produção.
// IDs fixos e dados rotulados de teste, nunca dados reais.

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

let db: Database;
let ownerConversationId = "";
let memberConversationId = "";
let memberDraftId = "";

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-ia'),
      ('${B}','Empresa B','empresa-b-ia');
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

const code = (e: any) => e?.code;
const adminCount = async (sql: string, params: unknown[] = []) =>
  Number(((await db.adminQuery(sql, params)).rows[0] as any).total);

test("assistente nasce desligado em modo teste, sem escrever na leitura",
  async () => {
    const got = await getAiSettings(db, owner);
    assert.equal(got.isDefault, true);
    assert.equal(got.settings.isEnabled, false);
    assert.equal(got.settings.testMode, true);
    assert.equal(got.settings.monthlyCallQuota, 200);
    assert.equal(got.provider.kind, "teste");
    // Leitura não gravou linha.
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_settings`), 0);
    // Padrões também no banco (empresa B, linha só com company_id).
    const row = (await db.queryAs(ownerB,
      `insert into public.ai_settings(company_id) values ($1)
       returning is_enabled, test_mode, monthly_call_quota`,
      [B])).rows[0] as any;
    assert.deepEqual(
      [row.is_enabled, row.test_mode, Number(row.monthly_call_quota)],
      [false, true, 200]);
    // Permissões e sugestões por papel.
    const memberGot = await getAiSettings(db, member);
    assert.equal(memberGot.settings.monthlyCallQuota, null);
    assert.equal(memberGot.permissions.financeiro, false);
    assert.ok(!memberGot.suggestedQuestions
      .some((q) => q.text.includes("lucrei")));
    const viewerGot = await getAiSettings(db, viewer);
    assert.equal(viewerGot.permissions.operacional, true);
    assert.equal(viewerGot.permissions.nomesCliente, false);
    assert.ok(viewerGot.suggestedQuestions
      .every((q) => q.sensitivity === "operacional"));
    assert.ok(got.suggestedQuestions
      .some((q) => q.text.includes("lucrei")));
  });

test("domínio: provedor não configurado nunca simula; falso é determinístico",
  async () => {
    const status = notConfiguredAiProvider.status();
    assert.equal(status.configured, false);
    const refused = await notConfiguredAiProvider.complete({
      messages: [{ role: "usuario", content: "Quanto lucrei?" }],
      tools: [], maxOutputTokens: 100, idempotencyKey: "k-12345678",
    });
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.error.code, "provedor_nao_configurado");
    }
    assert.deepEqual(refused.usage,
      { inputTokens: 0, outputTokens: 0 });

    const fake = fakeAiProvider();
    const request = {
      messages: [{ role: "usuario" as const, content: "Olá" }],
      tools: [], maxOutputTokens: 100, idempotencyKey: "k-12345678",
    };
    const first = await fake.complete(request);
    const second = await fake.complete(request);
    assert.deepEqual(first, second);
    assert.equal(first.ok, true);
    if (first.ok) {
      assert.match(first.text, /modo de teste/i);
      assert.ok(!/R\$/.test(first.text));
      assert.equal(first.model, "fake-teste-v1");
    }
    // Só pede ferramenta declarada; sem declaração, não inventa.
    const withTool = await fake.complete({
      messages: [{ role: "usuario",
        content: "Quanto lucrei no mês?" }],
      tools: [{ name: "financeiro_resumo",
        description: "resumo", inputSchema: {} }],
      maxOutputTokens: 100, idempotencyKey: "k-12345678",
    });
    assert.equal(withTool.ok, true);
    if (withTool.ok) {
      // Etapa 2: roteia com período declarado (mês até hoje).
      assert.deepEqual(withTool.toolCalls,
        [{ name: "financeiro_resumo",
          arguments: { periodo: "mes" } }]);
    }
    const withoutTool = await fake.complete({
      messages: [{ role: "usuario",
        content: "Quanto lucrei no mês?" }],
      tools: [], maxOutputTokens: 100, idempotencyKey: "k-12345678",
    });
    assert.equal(withoutTool.ok, true);
    if (withoutTool.ok) {
      assert.equal(withoutTool.toolCalls.length, 0);
      assert.match(withoutTool.text, /nenhum valor foi calculado/i);
    }
    const failure = await fake.complete({
      messages: [{ role: "usuario", content: "simular erro" }],
      tools: [], maxOutputTokens: 100, idempotencyKey: "k-12345678",
    });
    assert.equal(failure.ok, false);
    if (!failure.ok) {
      assert.equal(failure.error.code, "provedor_indisponivel");
    }
  });

test("domínio: matriz de permissão sobre a Fase 8", () => {
  const ownerPerms = aiPermissions("owner");
  assert.deepEqual(
    [ownerPerms.operacional, ownerPerms.comercial,
      ownerPerms.financeiro, ownerPerms.nomesCliente,
      ownerPerms.pii, ownerPerms.canConfigure],
    [true, true, true, true, true, true]);
  const memberPerms = aiPermissions("member");
  assert.deepEqual(
    [memberPerms.operacional, memberPerms.comercial,
      memberPerms.financeiro, memberPerms.nomesCliente,
      memberPerms.pii, memberPerms.canCreateDrafts],
    [true, false, false, true, false, true]);
  const released = aiPermissions("member", {
    memberCommercial: true, memberFinancial: true,
  });
  assert.equal(released.comercial, true);
  assert.equal(released.financeiro, true);
  assert.equal(released.pii, false);
  const viewerPerms = aiPermissions("viewer");
  assert.deepEqual(
    [viewerPerms.operacional, viewerPerms.comercial,
      viewerPerms.financeiro, viewerPerms.nomesCliente,
      viewerPerms.canUseAssistant, viewerPerms.canCreateDrafts],
    [true, false, false, false, true, false]);
  const viewerOff = aiPermissions("viewer",
    { viewerOperational: false });
  assert.equal(viewerOff.canUseAssistant, false);
  assert.deepEqual(aiSuggestedQuestions(viewerOff), []);
  const nobody = aiPermissions("desconhecido");
  assert.equal(nobody.canUseAssistant, false);
  assert.equal(nobody.operacional, false);
});

test("domínio: envelope, normalização monetária e números citados",
  () => {
    assert.equal(centsFromReais("232.00"), 23200);
    assert.equal(centsFromReais(5.53), 553);
    assert.equal(centsFromReais("1.234,56".replace(".", "")
      .replace(",", ".")), 123456);
    assert.deepEqual(moneyFromReais("41.69").cents, 4169);
    assert.equal(moneyFromCents(23200).label.includes("232"), true);
    assert.throws(() => moneyFromCents(10.5),
      /centavos_devem_ser_inteiros/);

    const envelope = buildEnvelope({
      ferramenta: "financeiro_resumo",
      fonteRotulo: "Financeiro",
      repositorio: "getFinanceReport",
      definicao: "Lucro = faturamento entregue menos custos.",
      periodo: { de: "2026-12-01", ate: "2026-12-17",
        rotulo: "dezembro até hoje" },
      timezone: "America/Recife",
      asOf: "2026-12-17T12:00:00.000Z",
      permissoesAplicadas: ["operacional", "financeiro"],
      dados: {
        lucro: moneyFromCents(23200),
        margemPct: 23.2,
        caixaCents: 48200,
      },
    });
    const line = formatCitationLine(envelope);
    assert.match(line, /^Fonte: Financeiro · dezembro até hoje/);
    assert.match(line, /America\/Recife/);
    assert.match(line, /17\/12\/2026/);

    assert.equal(checkCitedNumbers(
      "Lucro de R$ 232,00, margem de 23,2%.", [envelope]).ok, true);
    const invented = checkCitedNumbers(
      "Lucro de R$ 999,00, margem de 50%.", [envelope]);
    assert.equal(invented.ok, false);
    assert.deepEqual(invented.inventedMoneyCents, [99900]);
    assert.deepEqual(invented.inventedPercents, [50]);
    // Sem envelope, qualquer valor é inventado.
    assert.equal(checkCitedNumbers("Foram R$ 10,00.", []).ok, false);
    // Número solto em reais não sustenta citação (erro de 100x).
    const loose = buildEnvelope({
      ferramenta: "x", fonteRotulo: "X", repositorio: "x",
      definicao: "x", timezone: "America/Recife",
      asOf: "2026-12-17T12:00:00.000Z",
      permissoesAplicadas: ["operacional"],
      dados: { lucro: 232 },
    });
    assert.equal(checkCitedNumbers(
      "Lucro de R$ 232,00.", [loose]).ok, false);
  });

test("domínio: cota, limiares, período no fuso e custo zero sem provedor",
  () => {
    const settings = { monthlyCallQuota: 10, monthlyTokenQuota: 1000 };
    assert.equal(canReserveAiQuota(
      { callsUsed: 9, tokensUsed: 100 }, settings, 500).ok, true);
    assert.equal(canReserveAiQuota(
      { callsUsed: 10, tokensUsed: 100 }, settings, 1).reason,
      "cota_chamadas");
    assert.equal(canReserveAiQuota(
      { callsUsed: 1, tokensUsed: 900 }, settings, 200).reason,
      "cota_tokens");
    assert.equal(aiQuotaPercent(
      { callsUsed: 8, tokensUsed: 0 }, settings), 80);
    assert.equal(aiQuotaPercent(
      { callsUsed: 0, tokensUsed: 0 },
      { monthlyCallQuota: 0, monthlyTokenQuota: 0 }), 100);
    assert.equal(aiQuotaThresholdCrossed(79, 80), 80);
    assert.equal(aiQuotaThresholdCrossed(80, 100), 100);
    assert.equal(aiQuotaThresholdCrossed(80, 90), null);
    // 2026-12-01T02:00Z ainda é novembro em Recife (UTC-3).
    assert.equal(aiPeriodStart(
      new Date("2026-12-01T02:00:00.000Z"), "America/Recife"),
      "2026-11-01");
    const cost = estimateAiCostCents(
      { inputTokens: 1000, outputTokens: 1000 }, null);
    assert.equal(cost.cents, 0);
    assert.match(cost.label, /custo zero/);
  });

test("configurações: escrita só owner/admin (repositório e RLS)",
  async () => {
    await assert.rejects(
      updateAiSettings(db, member, { isEnabled: true }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(
      updateAiSettings(db, viewer, { testMode: false }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(db.queryAs(memberA,
      `insert into public.ai_settings(company_id) values ($1)`, [A]),
      /row-level security/);
    await assert.rejects(db.queryAs(viewerA,
      `update public.ai_settings set is_enabled=true
       where company_id=$1`, [A]),
      // Sem linha ou sem policy: nenhuma linha alterada/erro.
      /row-level security|permission denied/)
      .catch(async () => {
        // Update sob RLS sem policy afeta 0 linhas: confere que
        // nada foi ligado pelo viewer.
        assert.equal(await adminCount(
          `select count(*)::int total from public.ai_settings
           where company_id=$1 and is_enabled`, [A]), 0);
      });
    // Desligado: perguntar é recusado e nada é gravado.
    await assert.rejects(askAssistant(db, owner, {
      question: "Olá", idempotencyKey: "desligado-0001",
    }), (e: any) => code(e) === "assistente_desligado");
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_messages`), 0);
    // Owner liga em modo teste, com auditoria.
    const updated = await updateAiSettings(db, admin,
      { isEnabled: true });
    assert.equal(updated.settings.isEnabled, true);
    assert.equal(updated.settings.testMode, true);
    assert.equal(await adminCount(
      `select count(*)::int total from public.audit_logs
       where company_id=$1 and entity='ai_settings'`, [A]), 1);
  });

test("conversa em modo teste grava histórico, uso e reserva consumida; retry não cobra de novo",
  async () => {
    const result = await askAssistant(db, owner, {
      question: "Olá", idempotencyKey: "owner-ola-0001",
    });
    assert.equal(result.status, "sucesso");
    assert.equal(result.provider.kind, "teste");
    assert.equal(result.provider.testMode, true);
    assert.match(result.assistantMessage.content, /modo de teste/i);
    ownerConversationId = result.conversation.id;
    assert.ok(result.usage && result.usage.totalTokens > 0);
    assert.equal(result.usage?.estimatedCostCents, 0);

    const retry = await askAssistant(db, owner, {
      question: "Olá", idempotencyKey: "owner-ola-0001",
    });
    assert.equal(retry.reused, true);
    assert.equal(retry.assistantMessage.id,
      result.assistantMessage.id);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_usage_events
       where company_id=$1 and idempotency_key='owner-ola-0001'`,
      [A]), 1);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_messages
       where company_id=$1 and conversation_id=$2`,
      [A, ownerConversationId]), 2);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_quota_reservations
       where company_id=$1 and status='consumido'`, [A]), 1);
    // Mesma chave, outra pergunta: conflito.
    await assert.rejects(askAssistant(db, owner, {
      question: "Outra pergunta", idempotencyKey: "owner-ola-0001",
    }), (e: any) => code(e) === "idempotencia_conflito");
  });

test("histórico privado: colega, viewer e outra empresa não leem (repo e SQL direto)",
  async () => {
    for (const ctx of [member, viewer, ctxB]) {
      const list = await listAiConversations(db, ctx);
      assert.ok(!list.items.some(
        (c) => c.id === ownerConversationId));
      await assert.rejects(
        getAiConversation(db, ctx, ownerConversationId),
        (e: any) => code(e) === "nao_encontrado");
    }
    for (const userId of [memberA, viewerA, adminA, ownerB]) {
      const rows = (await db.queryAs(userId,
        `select id from public.ai_messages
         where conversation_id=$1`, [ownerConversationId])).rows;
      assert.equal(rows.length, 0);
      const convs = (await db.queryAs(userId,
        `select id from public.ai_conversations where id=$1`,
        [ownerConversationId])).rows;
      assert.equal(convs.length, 0);
    }
    // SQL direto tentando escrever na conversa alheia: recusado.
    await assert.rejects(db.queryAs(memberA,
      `insert into public.ai_messages(
         company_id, conversation_id, user_id, role, content)
       values ($1,$2,$3,'usuario','invasão')`,
      [A, ownerConversationId, memberA]),
      /row-level security|foreign key/);
    // Papel da loja e visitante: nenhum grant nas tabelas de IA.
    await assert.rejects(
      db.asStorefrontServer(sealStorefrontScope(A, null), (tx) => tx.query(
        `select * from public.ai_settings`)),
      /permission denied/);
    await assert.rejects(
      db.queryAsAnon(`select * from public.ai_conversations`),
      /permission denied/);
    const grants = await db.adminQuery(
      `select count(*)::int total
       from information_schema.role_table_grants
       where grantee='storefront_server'
         and table_name like 'ai\\_%'`);
    assert.equal((grants.rows[0] as any).total, 0);
  });

test("member e viewer perguntam o operacional; uso só owner/admin",
  async () => {
    const memberResult = await askAssistant(db, member, {
      question: "O que produzir hoje?",
      idempotencyKey: "member-producao-01",
    });
    assert.equal(memberResult.status, "sucesso");
    memberConversationId = memberResult.conversation.id;
    const viewerResult = await askAssistant(db, viewer, {
      question: "O que está atrasado?",
      idempotencyKey: "viewer-atraso-01",
    });
    assert.equal(viewerResult.status, "sucesso");
    await assert.rejects(getAiUsage(db, member),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(getAiUsage(db, viewer),
      (e: any) => code(e) === "requer_administrador");
    const usage = await getAiUsage(db, owner);
    assert.equal(usage.usage.callsUsed, 3);
    assert.ok(usage.usage.tokensUsed > 0);
    assert.equal(usage.usage.estimatedCostCents, 0);
    assert.match(usage.usage.costLabel, /custo zero/);
    // Uso por SQL direto: member não lê, owner não altera/apaga.
    const memberRows = (await db.queryAs(memberA,
      `select id from public.ai_usage_events
       where company_id=$1`, [A])).rows;
    assert.equal(memberRows.length, 0);
    await assert.rejects(db.queryAs(ownerA,
      `update public.ai_usage_events set status='cancelado'
       where company_id=$1`, [A]), /permission denied/);
    await assert.rejects(db.queryAs(ownerA,
      `delete from public.ai_usage_events where company_id=$1`, [A]),
      /permission denied/);
  });

test("viewer sem operacional liberado não usa; liberação da Fase 8 vale para member",
  async () => {
    await updateAnalyticsSettings(db, admin,
      { viewerOperational: false, memberFinancial: true });
    await assert.rejects(askAssistant(db, viewer, {
      question: "O que produzir hoje?",
      idempotencyKey: "viewer-bloqueado-1",
    }), (e: any) => code(e) === "sem_permissao_assistente");
    const memberGot = await getAiSettings(db, member);
    assert.equal(memberGot.permissions.financeiro, true);
    assert.ok(memberGot.suggestedQuestions
      .some((q) => q.text.includes("lucrei")));
    await updateAnalyticsSettings(db, admin,
      { viewerOperational: true, memberFinancial: false });
  });

test("sem modo de teste: não configurado honesto, cota zero",
  async () => {
    await updateAiSettings(db, admin, { testMode: false });
    const beforeUsage = await getAiUsage(db, owner);
    const result = await askAssistant(db, member, {
      question: "Olá de novo", idempotencyKey: "member-sem-prov-1",
      conversationId: memberConversationId,
    });
    assert.equal(result.status, "nao_configurado");
    assert.match(result.assistantMessage.content,
      /não está configurado/);
    assert.equal(result.usage?.totalTokens, 0);
    const afterUsage = await getAiUsage(db, owner);
    assert.equal(afterUsage.usage.callsUsed,
      beforeUsage.usage.callsUsed);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_quota_reservations
       where idempotency_key='member-sem-prov-1'`), 0);
    await updateAiSettings(db, admin, { testMode: true });
  });

test("cota esgotada pausa com aviso e notificação deduplicada",
  async () => {
    const usage = await getAiUsage(db, owner);
    await updateAiSettings(db, admin, {
      monthlyCallQuota: usage.usage.callsUsed,
    });
    const result = await askAssistant(db, owner, {
      question: "Mais uma pergunta",
      idempotencyKey: "owner-cota-00001",
      conversationId: ownerConversationId,
    });
    assert.equal(result.status, "cota_excedida");
    assert.match(result.assistantMessage.content, /cota mensal/);
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_cota_100'`, [A]), 1);
    // Retry não duplica uso nem notificação.
    const retry = await askAssistant(db, owner, {
      question: "Mais uma pergunta",
      idempotencyKey: "owner-cota-00001",
      conversationId: ownerConversationId,
    });
    assert.equal(retry.reused, true);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_usage_events
       where idempotency_key='owner-cota-00001'`), 1);
    // Aumentar a cota resolve o alerta.
    await updateAiSettings(db, admin, { monthlyCallQuota: 200 });
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_cota_100'
         and resolved_at is null`, [A]), 0);
  });

test("reserva/consome/libera sem duplicar em retry e 409 em conteúdo diverso",
  async () => {
    const hash = aiPayloadHash({ pergunta: "reserva direta" });
    const first = await reserveAiQuota(db, owner, {
      idempotencyKey: "reserva-direta-01",
      payloadHash: hash, estimatedTokens: 10,
    });
    assert.equal(first.reservation.status, "reservado");
    const retry = await reserveAiQuota(db, owner, {
      idempotencyKey: "reserva-direta-01",
      payloadHash: hash, estimatedTokens: 10,
    });
    assert.equal(retry.reused, true);
    assert.equal(retry.reservation.id, first.reservation.id);
    await assert.rejects(reserveAiQuota(db, owner, {
      idempotencyKey: "reserva-direta-01",
      payloadHash: aiPayloadHash({ pergunta: "outra" }),
      estimatedTokens: 10,
    }), (e: any) => code(e) === "idempotencia_conflito");
    const consumed = await consumeAiQuota(
      db, owner, first.reservation.id, { calls: 1, tokens: 42 });
    assert.equal(consumed.reservation.status, "consumido");
    assert.equal(consumed.reservation.consumedTokens, 42);
    const consumedRetry = await consumeAiQuota(
      db, owner, first.reservation.id, { calls: 1, tokens: 42 });
    assert.equal(consumedRetry.reused, true);
    await assert.rejects(consumeAiQuota(
      db, owner, first.reservation.id, { calls: 1, tokens: 43 }),
      (e: any) => code(e) === "reserva_ja_consumida");
    await assert.rejects(releaseAiQuota(
      db, owner, first.reservation.id, { reason: "cancelado" }),
      (e: any) => code(e) === "reserva_encerrada");
    // Encerrada nem por SQL direto muda.
    await assert.rejects(db.queryAs(ownerA,
      `update public.ai_quota_reservations
       set status='liberado', release_reason='cancelado',
           released_at=now(), consumed_calls=0, consumed_tokens=0,
           consumed_at=null
       where id=$1`, [first.reservation.id]),
      /reserva_encerrada/);

    const second = await reserveAiQuota(db, owner, {
      idempotencyKey: "reserva-direta-02",
      payloadHash: hash, estimatedTokens: 10,
    });
    const released = await releaseAiQuota(
      db, owner, second.reservation.id, { reason: "cancelado" });
    assert.equal(released.reservation.status, "liberado");
    const releasedRetry = await releaseAiQuota(
      db, owner, second.reservation.id, { reason: "cancelado" });
    assert.equal(releasedRetry.reused, true);
    await assert.rejects(consumeAiQuota(
      db, owner, second.reservation.id, { calls: 1, tokens: 1 }),
      (e: any) => code(e) === "reserva_encerrada");
  });

test("erro do provedor libera a cota e notifica indisponibilidade",
  async () => {
    const beforeUsage = await getAiUsage(db, owner);
    const result = await askAssistant(db, owner, {
      question: "simular erro",
      idempotencyKey: "owner-erro-00001",
      conversationId: ownerConversationId,
    });
    assert.equal(result.status, "erro_provedor");
    assert.match(result.assistantMessage.content, /indisponível/);
    const afterUsage = await getAiUsage(db, owner);
    assert.equal(afterUsage.usage.callsUsed,
      beforeUsage.usage.callsUsed);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_quota_reservations
       where idempotency_key='owner-erro-00001'
         and status='liberado' and release_reason='erro_provedor'`),
      1);
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_provedor_indisponivel'`,
      [A]), 1);
  });

test("número inventado pelo provedor não é apresentado como fato",
  async () => {
    const lying = {
      kind: "teste" as const,
      status: () => ({ configured: true, kind: "teste" as const,
        model: "mentiroso", message: "teste" }),
      complete: async () => ({
        ok: true as const,
        text: "Você lucrou R$ 999,00, margem de 50%.",
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 10 },
        model: "mentiroso",
        latencyMs: 0,
      }),
    };
    const result = await askAssistant(db, owner, {
      question: "Quanto lucrei?",
      idempotencyKey: "owner-mentira-01",
      conversationId: ownerConversationId,
    }, { provider: lying });
    assert.equal(result.status, "sucesso");
    assert.ok(!result.assistantMessage.content.includes("999"));
    assert.match(result.assistantMessage.content,
      /não consegui confirmar/i);
  });

test("schema estrito recusa modelo/cota/empresa/papel do cliente",
  () => {
    for (const extra of [
      { companyId: A }, { model: "gpt-x" }, { role: "owner" },
      { monthlyCallQuota: 999999 }, { userId: ownerA },
    ]) {
      assert.throws(() => parseOrThrow(aiMessageCreateSchema, {
        question: "Olá", idempotencyKey: "chave-12345678", ...extra,
      }), (e: any) => code(e) === "dados_invalidos");
    }
    assert.throws(() => parseOrThrow(aiSettingsSchema, {
      isEnabled: true, providerApiKey: "segredo",
    }), (e: any) => code(e) === "dados_invalidos");
    assert.throws(() => parseOrThrow(aiSettingsSchema, {}),
      (e: any) => code(e) === "dados_invalidos");
    const ok = parseOrThrow(aiMessageCreateSchema, {
      question: "Olá", idempotencyKey: "chave-12345678",
    });
    assert.equal(ok.question, "Olá");
  });

test("trava anti-produção cobre a rota de IA", async () => {
    const prodEnv = {
      NODE_ENV: "production", AUTH_PROVIDER: "supabase",
    } as NodeJS.ProcessEnv;
    const prodNoAuth = {
      NODE_ENV: "production",
    } as NodeJS.ProcessEnv;
    const devEnv = {
      NODE_ENV: "development",
    } as NodeJS.ProcessEnv;
    // Frente 1: produção falha já na trava do banco (PGlite só
    // dev/testes, AUTH_PROVIDER não libera), antes da trava
    // específica do assistente — bloqueio mais estrito, mesmo
    // resultado: assistente nunca opera em produção.
    assert.throws(() => assertAssistantEnvironmentAllowed(prodEnv),
      /PGlite é exclusivo/);
    assert.throws(() => assertEnvironmentAllowed(prodNoAuth),
      /PGlite é exclusivo/);
    assert.doesNotThrow(
      () => assertAssistantEnvironmentAllowed(devEnv));
    const route = await import(
      "../app/api/assistente/configuracoes/route");
    const previous = process.env.NODE_ENV;
    (process.env as any).NODE_ENV = "production";
    try {
      const response = await route.GET(new Request("http://localhost/api/assistente/configuracoes"));
      assert.equal(response.status, 500);
      const body = await response.json();
      assert.equal(body.error, "erro_interno");
    } finally {
      (process.env as any).NODE_ENV = previous;
    }
  });

test("rascunhos base: pendente, viewer não cria, descarte sem efeito",
  async () => {
    const draft = await createAiDraft(db, member, {
      kind: "texto_cliente",
      title: "Confirmação de encomenda",
      content: "Olá! Sua encomenda está confirmada.",
      conversationId: memberConversationId,
    });
    memberDraftId = draft.id;
    assert.equal(draft.status, "pendente");
    await assert.rejects(createAiDraft(db, viewer, {
      kind: "texto_cliente", title: "x", content: "y",
    }), (e: any) => code(e) === "somente_leitura");
    await assert.rejects(db.queryAs(viewerA,
      `insert into public.ai_drafts(
         company_id, created_by, kind, title, content)
       values ($1,$2,'texto_cliente','x','y')`, [A, viewerA]),
      /row-level security/);
    // Owner/admin leem rascunho da equipe; viewer não vê.
    const ownerDrafts = await listAiDrafts(db, owner);
    assert.ok(ownerDrafts.items.some((d) => d.id === memberDraftId));
    const viewerDrafts = await listAiDrafts(db, viewer);
    assert.ok(!viewerDrafts.items.some((d) => d.id === memberDraftId));
    const edited = await updateAiDraft(db, member, memberDraftId, {
      content: "Olá! Sua encomenda está confirmada para sábado.",
    });
    assert.match(edited.content, /sábado/);
    const discarded = await discardAiDraft(db, member, memberDraftId);
    assert.equal(discarded.status, "descartado");
    const discardedAgain = await discardAiDraft(
      db, member, memberDraftId);
    assert.equal(discardedAgain.status, "descartado");
    await assert.rejects(updateAiDraft(db, member, memberDraftId, {
      content: "tarde demais",
    }), (e: any) => code(e) === "rascunho_nao_editavel");
  });

test("tetos de pergunta e de conversa são respeitados", async () => {
    await updateAiSettings(db, admin, {
      maxQuestionChars: 100, maxMessagesPerConversation: 2,
    });
    await assert.rejects(askAssistant(db, owner, {
      question: "x".repeat(101),
      idempotencyKey: "owner-longa-0001",
    }), (e: any) => code(e) === "pergunta_muito_longa");
    const first = await askAssistant(db, owner, {
      question: "Primeira", idempotencyKey: "owner-teto-00001",
    });
    await assert.rejects(askAssistant(db, owner, {
      question: "Segunda", idempotencyKey: "owner-teto-00002",
      conversationId: first.conversation.id,
    }), (e: any) => code(e) === "conversa_cheia");
    await updateAiSettings(db, admin, {
      maxQuestionChars: 2000, maxMessagesPerConversation: 100,
    });
  });

test("excluir conversa apaga mensagens e preserva uso com metadados",
  async () => {
    await assert.rejects(
      deleteAiConversation(db, owner, memberConversationId),
      (e: any) => code(e) === "nao_encontrado");
    const usageBefore = await adminCount(
      `select count(*)::int total from public.ai_usage_events
       where conversation_id=$1`, [memberConversationId]);
    assert.ok(usageBefore >= 2);
    const deleted = await deleteAiConversation(
      db, member, memberConversationId);
    assert.equal(deleted.deleted, true);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_messages
       where conversation_id=$1`, [memberConversationId]), 0);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_usage_events
       where conversation_id=$1`, [memberConversationId]),
      usageBefore);
    // Rascunho descartado sobrevive à exclusão da conversa.
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_drafts
       where id=$1`, [memberDraftId]), 1);
  });

test("tipos de notificação do assistente e migração idempotente",
  async () => {
    const constraint = (await db.adminQuery(
      `select pg_get_constraintdef(oid) as def from pg_constraint
       where conname='internal_notifications_type_check'`,
    )).rows[0] as any;
    for (const type of ["ai_cota_80", "ai_cota_100",
      "ai_provedor_indisponivel"]) {
      assert.ok(String(constraint.def).includes(type), type);
    }
    // Reaplicar a migração 033 não quebra nem duplica policies.
    const sql = readFileSync(join(process.cwd(), "supabase",
      "migrations", "033_ai_assistant.sql"), "utf8");
    await db.adminExec(sql);
    const got = await getAiSettings(db, owner);
    assert.equal(got.settings.isEnabled, true);
    const policies = await adminCount(
      `select count(*)::int total from pg_policies
       where tablename like 'ai\\_%'`);
    assert.ok(policies >= 15);
  });
