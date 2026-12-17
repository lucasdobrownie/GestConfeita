import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import {
  askAssistant, cleanupAiHistory, createAiConversation,
  createAiDraft, getAiConversation, getAiDraft, getAiUsage,
  listAiConversations, listAiDrafts, updateAiDraft,
  updateAiSettings,
} from "../lib/repositories/ai";
import {
  applyAiDraft, editAiDraftCard, generateAiDraft,
  getAiDraftCard,
} from "../lib/repositories/ai-drafts";
import { executeAiTool } from "../lib/repositories/ai-tools";
import { updateAnalyticsSettings } from
  "../lib/repositories/analytics-settings";
import {
  AI_HELP_TOPICS, AI_HELP_VERSION, aiHelpTopicsFor,
  searchAiHelp,
} from "../lib/domain/ai-help";
import { aiPermissions } from "../lib/domain/ai-permissions";
import {
  AI_TOOL_CATALOG, aiToolsForPermissions,
  validateAiToolArguments,
} from "../lib/domain/ai-tools";
import {
  fakeAiProvider, type AiProvider,
} from "../lib/domain/ai-provider";

// Fase 10, etapa 4 e fechamento — alertas deduplicados
// (cota 80/100% e provedor indisponível, inclusive disparado
// por viewer), indicador de uso/custo owner/admin, retenção/
// limpeza idempotente do histórico, mascaramento retroativo
// completo (leitura e reenvio) ao revogar papel/liberação,
// ajuda_sistema versionada por papel sem número de negócio e
// decisão de cota da geração de rascunho (determinística, sem
// provedor: não consome cota, uso registrado com custo zero).
// IDs fixos e dados rotulados de teste, nunca dados reais;
// nenhum teste chama rede.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const viewerB = "b3333333-3333-4333-8333-333333333333";
const owner = { userId: ownerA, companyId: A };
const admin = { userId: adminA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
const viewerCtxB = { userId: viewerB, companyId: B };
const NOW = new Date("2026-12-17T15:00:00.000Z");
let seq = 0;
const key = (label: string) => `${label}-${++seq}-fechamento`;

let db: Database;
const code = (e: any) => e?.code;
const adminCount = async (sql: string, params: unknown[] = []) =>
  Number(((await db.adminQuery(sql, params)).rows[0] as any).total);

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-fechamento'),
      ('${B}','Empresa B','empresa-b-fechamento');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B'),('${viewerB}','Leitora B');
    insert into public.company_members(company_id,user_id,role)
    values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner'),('${B}','${viewerB}','viewer');
  `);
  await updateAiSettings(db, admin, {
    isEnabled: true, testMode: true,
  });
  await updateAiSettings(db, ctxB, {
    isEnabled: true, testMode: true,
  });
});
after(async () => { await db.close(); });

test("ajuda versionada: conteúdo sem número de negócio e por papel",
  () => {
    assert.match(AI_HELP_VERSION, /^\d+\.\d+\.\d+$/);
    // Nenhum dígito, moeda ou percentual no conteúdo: número
    // de negócio só vem das consultas reais.
    for (const topic of AI_HELP_TOPICS) {
      const text = JSON.stringify(topic);
      assert.ok(!/\d/.test(text), topic.id);
      assert.ok(!text.includes("R$"), topic.id);
      assert.ok(!text.includes("%"), topic.id);
      assert.ok(topic.passos.length >= 3, topic.id);
      assert.ok(topic.tela.startsWith("/"), topic.id);
    }
    const viewerTopics = aiHelpTopicsFor(aiPermissions("viewer"))
      .map((t) => t.id);
    assert.ok(viewerTopics.includes("encomendas"));
    assert.ok(!viewerTopics.includes("financeiro"));
    assert.ok(!viewerTopics.includes("precificacao"));
    assert.ok(!viewerTopics.includes("clientes"));
    const memberTopics = aiHelpTopicsFor(aiPermissions("member"))
      .map((t) => t.id);
    assert.ok(memberTopics.includes("clientes"));
    assert.ok(!memberTopics.includes("financeiro"));
    const liberado = aiHelpTopicsFor(aiPermissions("member", {
      memberFinancial: true,
    } as any)).map((t) => t.id);
    assert.ok(liberado.includes("financeiro"));
    const ownerTopics = aiHelpTopicsFor(aiPermissions("owner"))
      .map((t) => t.id);
    assert.equal(ownerTopics.length, AI_HELP_TOPICS.length);
    // Busca fora do papel não entrega o tópico.
    const buscaViewer = searchAiHelp(aiPermissions("viewer"),
      { tema: "financeiro" });
    assert.equal(buscaViewer.topics.length, 0);
    assert.equal(buscaViewer.version, AI_HELP_VERSION);
    const buscaMember = searchAiHelp(aiPermissions("member"),
      { busca: "como precificar com lucro sobre o custo" });
    assert.ok(!buscaMember.topics
      .some((t) => t.sensitivity === "financeiro"));
    // Catálogo: ajuda anunciada a todos os papéis que usam o
    // assistente, com schema estrito.
    for (const role of ["owner", "member", "viewer"]) {
      assert.ok(aiToolsForPermissions(aiPermissions(role))
        .some((t) => t.name === "ajuda_sistema"), role);
    }
    assert.equal(AI_TOOL_CATALOG.ajuda_sistema.sensitivity,
      "operacional");
    assert.throws(
      () => validateAiToolArguments("ajuda_sistema",
        { tema: "inexistente" }),
      /Tema de ajuda desconhecido/);
    assert.throws(
      () => validateAiToolArguments("ajuda_sistema",
        { company_id: A }),
      /Campo não permitido/);
  });

test("ajuda_sistema pela ferramenta e pela conversa, citando a versão",
  async () => {
    const ownerHelp = await executeAiTool(
      db, owner, "ajuda_sistema", { tema: "financeiro" },
      { now: NOW });
    assert.equal(
      (ownerHelp.envelope.dados as any).versaoConteudo,
      AI_HELP_VERSION);
    assert.equal(ownerHelp.sensitivity, "financeiro");
    assert.match(
      (ownerHelp.envelope.dados as any).linhas.join("\n"),
      new RegExp(`versão ${AI_HELP_VERSION.replace(/\./g, "\\.")}`));
    const viewerHelp = await executeAiTool(
      db, viewer, "ajuda_sistema", { tema: "financeiro" },
      { now: NOW });
    assert.equal(
      (viewerHelp.envelope.dados as any).topicos.length, 0);
    assert.ok(!(viewerHelp.envelope.dados as any).linhas
      .join("\n").includes("caixa e competência"));
    const viewerEncomendas = await executeAiTool(
      db, viewer, "ajuda_sistema",
      { busca: "como uso as encomendas" }, { now: NOW });
    assert.ok((viewerEncomendas.envelope.dados as any).topicos
      .some((t: any) => t.id === "encomendas"));
    // Pela conversa (modo de teste roteia para a ajuda).
    const answer = await askAssistant(db, viewer, {
      question: "Ajuda: como uso as encomendas?",
      idempotencyKey: key("viewer-ajuda"),
    }, { now: NOW });
    assert.equal(answer.status, "sucesso");
    assert.deepEqual(answer.tools,
      [{ name: "ajuda_sistema", ok: true }]);
    assert.match(answer.assistantMessage.content,
      /Encomendas|encomendas/);
    assert.match(answer.assistantMessage.content,
      new RegExp(AI_HELP_VERSION.replace(/\./g, "\\.")));
  });

test("retenção: limpeza idempotente na leitura, uso permanece",
  async () => {
    await updateAiSettings(db, admin, { historyRetentionDays: 30 });
    const old = await createAiConversation(db, member,
      { title: "Conversa antiga de teste" });
    const recent = await createAiConversation(db, member,
      { title: "Conversa recente de teste" });
    const otherUser = await createAiConversation(db, owner,
      { title: "Conversa antiga da dona" });
    // Envelhece as duas antigas para além da retenção.
    await db.adminExec(`
      update public.ai_conversations
      set last_message_at = now() - interval '90 days'
      where id in ('${old.id}','${otherUser.id}')`);
    await db.adminExec(`
      insert into public.ai_messages(
        company_id, conversation_id, user_id, role, content,
        sensitivity)
      values ('${A}','${old.id}','${memberA}','usuario',
        'Pergunta antiga rotulada','operacional')`);
    const usageBefore = await adminCount(
      `select count(*)::int total from public.ai_usage_events
       where company_id=$1`, [A]);
    // A leitura da lista dispara a limpeza das próprias.
    const listed = await listAiConversations(db, member);
    assert.ok(!listed.items.some((c) => c.id === old.id));
    assert.ok(listed.items.some((c) => c.id === recent.id));
    // Mensagens foram junto; conversa de outra pessoa intacta
    // (limpeza é do dono, sob RLS).
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_messages
       where conversation_id=$1`, [old.id]), 0);
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_conversations
       where id=$1`, [otherUser.id]), 1);
    // Uso/auditoria permanece só com metadados.
    assert.equal(await adminCount(
      `select count(*)::int total from public.ai_usage_events
       where company_id=$1`, [A]), usageBefore);
    // Idempotente: repetir não apaga mais nada; abrir conversa
    // vencida é o mesmo 404 de inexistente.
    const again = await cleanupAiHistory(db, member);
    assert.equal(again.deleted, 0);
    assert.equal(again.retentionDays, 30);
    await assert.rejects(getAiConversation(db, member, old.id),
      (e: any) => code(e) === "nao_encontrado");
    const ownerCleanup = await cleanupAiHistory(db, owner);
    assert.equal(ownerCleanup.deleted, 1);
    await updateAiSettings(db, admin, { historyRetentionDays: 180 });
  });

test("mascaramento retroativo: leitura, reenvio e rascunho ao revogar liberação",
  async () => {
    await updateAnalyticsSettings(db, admin,
      { memberFinancial: true });
    const answer = await askAssistant(db, member, {
      question: "Quanto lucrei no mês?",
      idempotencyKey: key("member-financeiro"),
    }, { now: NOW });
    assert.equal(answer.status, "sucesso");
    assert.equal(answer.assistantMessage.sensitivity, "financeiro");
    assert.equal(answer.assistantMessage.masked, false);
    const conversationId = answer.conversation.id;
    const draft = await createAiDraft(db, member, {
      kind: "preco", title: "Preço rotulado de teste",
      content: "Conteúdo financeiro rotulado de teste",
      sensitivity: "financeiro",
    });
    assert.equal(draft.masked, false);

    // Revoga a liberação: leitura mascara tudo.
    await updateAnalyticsSettings(db, admin,
      { memberFinancial: false });
    const reread = await getAiConversation(
      db, member, conversationId);
    const masked = reread.messages
      .find((m) => m.role === "assistente");
    assert.equal(masked?.masked, true);
    assert.deepEqual(masked?.envelopes, []);
    assert.ok(!masked?.content.includes("R$"));
    const drafts = await listAiDrafts(db, member);
    const maskedDraft = drafts.items.find((d) => d.id === draft.id);
    assert.equal(maskedDraft?.masked, true);
    assert.ok(!maskedDraft?.content.includes("financeiro rotulado"));
    assert.deepEqual(maskedDraft?.envelopes, []);
    assert.equal((await getAiDraft(db, member, draft.id)).masked,
      true);
    assert.equal(
      (await getAiDraftCard(db, member, draft.id)).masked, true);
    // Editar/aplicar mascarado é recusado, sem vazar conteúdo.
    await assert.rejects(
      updateAiDraft(db, member, draft.id, { content: "x" }),
      (e: any) => code(e) === "sem_permissao_sensibilidade");
    await assert.rejects(
      editAiDraftCard(db, member, draft.id, { content: "x" }),
      (e: any) => code(e) === "sem_permissao_sensibilidade");
    await assert.rejects(
      applyAiDraft(db, member, draft.id, { confirm: true }),
      (e: any) => code(e) === "sem_permissao_sensibilidade");
    // Criar rascunho acima do papel também é recusado.
    await assert.rejects(createAiDraft(db, member, {
      kind: "preco", title: "Outro", content: "Conteúdo",
      sensitivity: "financeiro",
    }), (e: any) => code(e) === "sem_permissao_sensibilidade");

    // Reenvio ao provedor: histórico mascarado não vai junto.
    const seen: string[] = [];
    const capturing: AiProvider = {
      kind: "teste",
      status: () => fakeAiProvider().status(),
      async complete(request) {
        seen.push(...request.messages.map((m) => m.content));
        return {
          ok: true, text: "Resposta rotulada de teste.",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
          model: "fake-teste-v1", latencyMs: 0,
        };
      },
    };
    const followUp = await askAssistant(db, member, {
      question: "E o que produzir hoje?",
      idempotencyKey: key("member-reenvio"),
      conversationId,
    }, { now: NOW, provider: capturing });
    assert.equal(followUp.status, "sucesso");
    assert.ok(!seen.some((c) => c.includes("R$")),
      "histórico financeiro revogado não é reenviado");
    assert.ok(!seen.some((c) =>
      c.includes(answer.assistantMessage.content.slice(0, 40))));
  });

test("alertas de cota 80/100% deduplicados e reavaliados ao mudar a cota",
  async () => {
    await updateAiSettings(db, ctxB, { monthlyCallQuota: 5 });
    for (let i = 0; i < 4; i++) {
      const r = await askAssistant(db, ctxB, {
        question: "O que produzir hoje?",
        idempotencyKey: key("b-cota"),
      }, { now: NOW });
      assert.equal(r.status, "sucesso");
    }
    // 4 de 5 chamadas = 80%: um alerta vivo, sem duplicar.
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_cota_80'`, [B]), 1);
    const fifth = await askAssistant(db, ctxB, {
      question: "O que produzir hoje?",
      idempotencyKey: key("b-cota"),
    }, { now: NOW });
    assert.equal(fifth.status, "sucesso");
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_cota_100'
         and resolved_at is null`, [B]), 1);
    const blocked = await askAssistant(db, ctxB, {
      question: "O que produzir hoje?",
      idempotencyKey: key("b-cota"),
    }, { now: NOW });
    assert.equal(blocked.status, "cota_excedida");
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_cota_100'`, [B]), 1);
    // Aumentar a cota resolve; reduzir abaixo do uso reemite.
    await updateAiSettings(db, ctxB, { monthlyCallQuota: 200 });
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type in ('ai_cota_80','ai_cota_100')
         and resolved_at is null`, [B]), 0);
    await updateAiSettings(db, ctxB, { monthlyCallQuota: 5 });
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_cota_100'
         and resolved_at is null`, [B]), 1);
    await updateAiSettings(db, ctxB, { monthlyCallQuota: 200 });
  });

test("provedor indisponível disparado por viewer gera alerta deduplicado",
  async () => {
    const failing = fakeAiProvider(
      { failWith: "provedor_indisponivel" });
    const first = await askAssistant(db, viewerCtxB, {
      question: "O que produzir hoje?",
      idempotencyKey: key("b-viewer-erro"),
    }, { now: NOW, provider: failing });
    assert.equal(first.status, "erro_provedor");
    const second = await askAssistant(db, viewerCtxB, {
      question: "O que está atrasado?",
      idempotencyKey: key("b-viewer-erro"),
    }, { now: NOW, provider: failing });
    assert.equal(second.status, "erro_provedor");
    assert.equal(await adminCount(
      `select count(*)::int total from public.internal_notifications
       where company_id=$1 and type='ai_provedor_indisponivel'`,
      [B]), 1);
    // Viewer continua sem escrever notificação genérica nem
    // alerta de outro tipo/chave pela função fechada.
    await assert.rejects(db.queryAs(viewerB,
      `insert into public.internal_notifications(
         company_id, type, title, dedup_key)
       values ($1,'ai_cota_100','x','ai_cota_100:2026-12-01')`,
      [B]), /row-level security|permission denied/);
    await assert.rejects(db.queryAs(viewerB,
      `select app.ai_notify($1,'entrega_hoje','entrega_hoje:2026-12-17')`,
      [B]), /tipo_de_alerta_invalido/);
    await assert.rejects(db.queryAs(viewerB,
      `select app.ai_notify($1,'ai_cota_100','texto livre')`,
      [B]), /chave_de_alerta_invalida/);
    await assert.rejects(db.queryAs(viewerB,
      `select app.ai_notify($1,'ai_cota_100','ai_cota_100:2026-12-01')`,
      [A]), /sem_acesso_a_empresa/);
  });

test("uso/custo: indicador owner/admin e rascunho sem cota de provedor",
  async () => {
    await assert.rejects(getAiUsage(db, member),
      (e: any) => e?.status === 403);
    await assert.rejects(getAiUsage(db, viewer),
      (e: any) => e?.status === 403);
    const before = await getAiUsage(db, owner, { now: NOW });
    assert.equal(before.usage.draftsConsumeProviderQuota, false);
    assert.ok(before.usage.callsRemaining >= 0);
    assert.match(before.usage.costLabel, /estimativa/);
    assert.equal(typeof before.settings.historyRetentionDays,
      "number");
    assert.ok(Array.isArray(before.alerts));

    const customerId = "c1111111-1111-4111-8111-111111111111";
    await db.adminExec(`
      insert into public.customers(
        id, company_id, name, marketing_consent_at)
      values ('${customerId}','${A}','Cliente Rotulada', now())
      on conflict (id) do nothing`);
    const generated = await generateAiDraft(db, member, {
      kind: "texto_cliente", objetivo: "aniversario",
      clienteId: customerId,
      idempotencyKey: key("rascunho-uso"),
    }, { now: NOW });
    assert.equal(generated.draft.status, "pendente");
    const after = await getAiUsage(db, owner, { now: NOW });
    // Geração determinística não consome chamada/token de cota.
    assert.equal(after.usage.callsUsed, before.usage.callsUsed);
    assert.equal(after.usage.tokensUsed, before.usage.tokensUsed);
    assert.equal(after.usage.estimatedCostCents,
      before.usage.estimatedCostCents);
    assert.equal(after.usage.draftsGeneratedInPeriod,
      before.usage.draftsGeneratedInPeriod + 1);
    const event = (await db.adminQuery(
      `select status, provider, model, input_tokens,
              output_tokens, estimated_cost_cents, reservation_id,
              tool_names
       from public.ai_usage_events
       where company_id=$1 and status='rascunho_gerado'
       order by created_at desc limit 1`, [A])).rows[0] as any;
    assert.equal(event.provider, "teste");
    assert.equal(event.model, "deterministico-sem-provedor");
    assert.equal(Number(event.input_tokens), 0);
    assert.equal(Number(event.output_tokens), 0);
    assert.equal(Number(event.estimated_cost_cents), 0);
    assert.equal(event.reservation_id, null);
    // Guarda SQL: rascunho gerado com token/custo não grava.
    await assert.rejects(db.adminExec(`
      insert into public.ai_usage_events(
        company_id, user_id, provider, status, input_tokens,
        output_tokens, total_tokens, estimated_cost_cents,
        payload_hash, idempotency_key)
      values ('${A}','${ownerA}','teste','rascunho_gerado',
        10,0,10,5, repeat('a',64), 'rascunho-invalido-1')`),
      /ai_usage_events_draft_check/);
  });
