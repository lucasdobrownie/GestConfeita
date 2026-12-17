/**
 * Repositório/serviço do assistente de IA (Fase 10, etapas
 * 1–4; plano fase10 §2.1, §2.4, §2.5, §4).
 *
 * - Empresa/usuário/papel só do contexto do servidor; RLS vale
 *   em toda consulta (db.asUser) e o papel é conferido aqui
 *   também. Histórico é só do próprio usuário.
 * - Provedor atrás da interface do domínio: modo de teste usa o
 *   falso determinístico rotulado; sem modo de teste, o
 *   "não configurado" honesto que nunca simula. As consultas
 *   são as ferramentas fechadas de ai-tools.ts (etapa 2),
 *   anunciadas só para quem pode usá-las.
 * - Cota com reserva/consumo/liberação idempotente (chave +
 *   hash de conteúdo, conflito 409), uso append-only sem prompt
 *   cru nem segredo, custo estimado rotulado (zero sem
 *   provedor real).
 * - Número monetário/percentual na resposta fora dos envelopes
 *   é substituído pela apresentação direta dos dados da
 *   consulta, com aviso (rede de segurança da etapa 2).
 * - Etapa 4: alertas deduplicados de cota 80%/100% e provedor
 *   indisponível (inclusive quando quem dispara é viewer, via
 *   função fechada da migração 034), retenção do histórico
 *   acionada na leitura sem fingir cron, e mascaramento
 *   retroativo completo (leitura e reenvio ao provedor) ao
 *   revogar papel/liberação — mensagens e rascunhos.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  DEFAULT_ANALYTICS_SETTINGS,
  type AnalyticsSettings,
} from "@/lib/domain/analytics";
import {
  fakeAiProvider, notConfiguredAiProvider,
  type AiProvider, type AiProviderKind,
} from "@/lib/domain/ai-provider";
import {
  aiPermissions, aiSuggestedQuestions, canSeeSensitivity,
  isAiSensitivity, sensitivityRank,
  type AiPermissions, type AiSensitivity,
} from "@/lib/domain/ai-permissions";
import {
  checkCitedNumbers, type AiCitationEnvelope,
} from "@/lib/domain/ai-envelope";
import {
  AI_MAX_TOOL_CALLS, AiToolArgumentError, presentEnvelopes,
} from "@/lib/domain/ai-tools";
import {
  AiToolRefusal, aiToolsForPermissions, executeAiTool,
} from "@/lib/repositories/ai-tools";
import {
  DEFAULT_AI_SETTINGS, aiPeriodStart, aiQuotaPercent,
  canReserveAiQuota, estimateAiCostCents,
  estimateReservationTokens, validateAiSettings,
  type AiSettings,
} from "@/lib/domain/ai-quota";
import { stableStringify } from "@/lib/domain/stock";
import { ApiError } from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";

const iso = (v: unknown): string | null =>
  (v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString()
      : new Date(String(v)).toISOString());
const dateOnly = (v: unknown): string =>
  (v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10));

export function aiPayloadHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value))
    .digest("hex");
}

function requireMemberCtx(ctx: Ctx): asserts ctx is Ctx & {
  userId: string;
} {
  if (!ctx.userId || ctx.actorKind === "loja") {
    throw new ApiError(403, "sem_acesso_a_empresa",
      "O assistente é só para a equipe da empresa.");
  }
}

// ------------------------------------------------------------ contexto

export type AiSettingsShape = AiSettings & {
  updatedAt: string | null;
  updatedBy: string | null;
};

function shapeSettings(r: any): AiSettingsShape {
  return {
    isEnabled: r.is_enabled,
    testMode: r.test_mode,
    monthlyCallQuota: Number(r.monthly_call_quota),
    monthlyTokenQuota: Number(r.monthly_token_quota),
    maxQuestionChars: Number(r.max_question_chars),
    maxMessagesPerConversation:
      Number(r.max_messages_per_conversation),
    maxTokensPerCall: Number(r.max_tokens_per_call),
    historyRetentionDays: Number(r.history_retention_days),
    updatedAt: iso(r.updated_at),
    updatedBy: r.updated_by ?? null,
  };
}

interface AiContext {
  role: string;
  timezone: string;
  settings: AiSettingsShape;
  settingsIsDefault: boolean;
  permissions: AiPermissions;
}

async function contextTx(tx: Tx, ctx: Ctx): Promise<AiContext> {
  requireMemberCtx(ctx);
  const role = await roleOf(tx, ctx);
  const settingsRow = (await tx.query(
    `select * from public.ai_settings where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
  const analyticsRow = (await tx.query(
    `select * from public.analytics_settings where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
  const analyticsSettings: AnalyticsSettings = analyticsRow
    ? {
        recurrenceWindowDays:
          Number(analyticsRow.recurrence_window_days),
        inactivityWindowDays:
          Number(analyticsRow.inactivity_window_days),
        staleStockWindowDays:
          Number(analyticsRow.stale_stock_window_days),
        birthdayNoticeDays:
          Number(analyticsRow.birthday_notice_days),
        memberCommercial: analyticsRow.member_commercial,
        memberFinancial: analyticsRow.member_financial,
        viewerOperational: analyticsRow.viewer_operational,
      }
    : { ...DEFAULT_ANALYTICS_SETTINGS };
  const tzRow = (await tx.query(
    `select app.company_timezone($1) as timezone`,
    [ctx.companyId])).rows[0] as any;
  return {
    role,
    timezone: String(tzRow?.timezone ?? "America/Recife"),
    settings: settingsRow
      ? shapeSettings(settingsRow)
      : { ...DEFAULT_AI_SETTINGS, updatedAt: null, updatedBy: null },
    settingsIsDefault: !settingsRow,
    permissions: aiPermissions(role, analyticsSettings),
  };
}

/** Provedor vigente: teste rotulado ou não configurado honesto. */
export function resolveAiProvider(
  settings: Pick<AiSettings, "testMode">,
  injected?: AiProvider,
): AiProvider {
  if (injected) return injected;
  return settings.testMode
    ? fakeAiProvider() : notConfiguredAiProvider;
}

function settingsView(context: AiContext) {
  const { settings, role, permissions } = context;
  const isAdmin = role === "owner" || role === "admin";
  return {
    settings: {
      isEnabled: settings.isEnabled,
      testMode: settings.testMode,
      // Cotas/tetos de custo são de owner/admin na tela; membro
      // recebe o estado e os limites que afetam a pergunta dele.
      monthlyCallQuota: isAdmin ? settings.monthlyCallQuota : null,
      monthlyTokenQuota: isAdmin ? settings.monthlyTokenQuota : null,
      maxQuestionChars: settings.maxQuestionChars,
      maxMessagesPerConversation:
        settings.maxMessagesPerConversation,
      maxTokensPerCall: isAdmin ? settings.maxTokensPerCall : null,
      historyRetentionDays:
        isAdmin ? settings.historyRetentionDays : null,
      updatedAt: settings.updatedAt,
      updatedBy: isAdmin ? settings.updatedBy : null,
    },
    isDefault: context.settingsIsDefault,
    role,
    timezone: context.timezone,
    permissions,
    provider: resolveAiProvider(settings).status(),
    suggestedQuestions: aiSuggestedQuestions(permissions),
  };
}

export async function getAiSettings(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
      settingsView(await contextTx(tx, ctx)));
  } catch (e) { mapDbError(e); }
}

/**
 * Atualiza configurações (só owner/admin, auditado). Aceita
 * objeto parcial: campo ausente mantém o valor vigente.
 */
export async function updateAiSettings(
  db: Database, ctx: Ctx, input: Partial<AiSettings>,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      requireAdmin(context.role);
      const current = context.settings;
      const settings: AiSettings = {
        isEnabled: input.isEnabled ?? current.isEnabled,
        testMode: input.testMode ?? current.testMode,
        monthlyCallQuota:
          input.monthlyCallQuota ?? current.monthlyCallQuota,
        monthlyTokenQuota:
          input.monthlyTokenQuota ?? current.monthlyTokenQuota,
        maxQuestionChars:
          input.maxQuestionChars ?? current.maxQuestionChars,
        maxMessagesPerConversation:
          input.maxMessagesPerConversation
          ?? current.maxMessagesPerConversation,
        maxTokensPerCall:
          input.maxTokensPerCall ?? current.maxTokensPerCall,
        historyRetentionDays:
          input.historyRetentionDays ?? current.historyRetentionDays,
      };
      const error = validateAiSettings(settings);
      if (error) {
        throw new ApiError(400, "configuracao_invalida", error);
      }
      const row = (await tx.query(
        `insert into public.ai_settings(
           company_id, is_enabled, test_mode, monthly_call_quota,
           monthly_token_quota, max_question_chars,
           max_messages_per_conversation, max_tokens_per_call,
           history_retention_days, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (company_id) do update set
           is_enabled=excluded.is_enabled,
           test_mode=excluded.test_mode,
           monthly_call_quota=excluded.monthly_call_quota,
           monthly_token_quota=excluded.monthly_token_quota,
           max_question_chars=excluded.max_question_chars,
           max_messages_per_conversation=
             excluded.max_messages_per_conversation,
           max_tokens_per_call=excluded.max_tokens_per_call,
           history_retention_days=excluded.history_retention_days,
           updated_by=excluded.updated_by
         returning *`,
        [ctx.companyId, settings.isEnabled, settings.testMode,
          settings.monthlyCallQuota, settings.monthlyTokenQuota,
          settings.maxQuestionChars,
          settings.maxMessagesPerConversation,
          settings.maxTokensPerCall, settings.historyRetentionDays,
          ctx.userId],
      )).rows[0] as any;
      const changed = (Object.keys(settings) as (keyof AiSettings)[])
        .filter((k) => settings[k] !== current[k]);
      await audit(tx, ctx, context.settingsIsDefault
        ? "create" : "update", "ai_settings", null,
        { changed, settings });
      // Cota nova reavalia os alertas de 80%/100% do período:
      // resolve os antigos e, se o uso já passa do limiar da
      // cota nova (ex.: cota reduzida), emite o alerta certo.
      if (changed.includes("monthlyCallQuota")
          || changed.includes("monthlyTokenQuota")) {
        await tx.query(
          `update public.internal_notifications
           set resolved_at = now()
           where company_id=$1 and resolved_at is null
             and type in ('ai_cota_80','ai_cota_100')`,
          [ctx.companyId]);
        const periodStart = aiPeriodStart(
          new Date(), context.timezone);
        const usage = await quotaUsageTx(tx, ctx, periodStart);
        const percent = aiQuotaPercent(usage, settings);
        if (percent >= 80) {
          const threshold = percent >= 100 ? 100 : 80;
          await notifyTx(tx, ctx, context.role, {
            type: `ai_cota_${threshold}`,
            dedupKey: `ai_cota_${threshold}:${periodStart}`,
            title: "", body: "",
          });
        }
      }
      return settingsView({
        ...context,
        settings: shapeSettings(row),
        settingsIsDefault: false,
      });
    });
  } catch (e) { mapDbError(e); }
}

// ---------------------------------------------------------- conversas

function shapeConversation(r: any) {
  return {
    id: r.id as string,
    title: r.title as string,
    archivedAt: iso(r.archived_at),
    lastMessageAt: iso(r.last_message_at),
    messageCount: r.message_count === undefined
      ? undefined : Number(r.message_count),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

const MASKED_CONTENT =
  "[Conteúdo oculto: seu papel atual não permite ver esta "
  + "parte do histórico.]";

function shapeMessage(r: any, permissions: AiPermissions) {
  const sensitivity: AiSensitivity = isAiSensitivity(r.sensitivity)
    ? r.sensitivity : "operacional";
  const visible = canSeeSensitivity(permissions, sensitivity);
  return {
    id: r.id as string,
    conversationId: r.conversation_id as string,
    role: r.role as "usuario" | "assistente" | "ferramenta",
    // Revogação de papel/liberação mascara o trecho antigo na
    // leitura, sem apagar o fio da conversa (plano §2.5).
    content: visible ? r.content as string : MASKED_CONTENT,
    masked: !visible,
    envelopes: visible
      ? (typeof r.envelopes === "string"
          ? JSON.parse(r.envelopes) : r.envelopes ?? [])
      : [],
    sensitivity,
    provider: r.provider ?? null,
    model: r.model ?? null,
    draftId: r.draft_id ?? null,
    createdAt: iso(r.created_at),
  };
}

async function ownConversationTx(
  tx: Tx, ctx: Ctx, conversationId: string,
) {
  const row = (await tx.query(
    `select * from public.ai_conversations
     where company_id=$1 and id=$2 and user_id=$3`,
    [ctx.companyId, conversationId, ctx.userId])).rows[0] as any;
  // Conversa de colega/outra empresa: mesmo 404 de inexistente,
  // sem confirmar existência.
  if (!row) throw new ApiError(404, "nao_encontrado");
  return row;
}

/**
 * Retenção do histórico (etapa 4): apaga as conversas do
 * próprio usuário cuja última atividade passou da retenção
 * configurada (mensagens vão junto pela FK; uso/cota ficam
 * só com metadados). Idempotente e acionada na leitura/uso
 * do assistente — não há cron fingido: quem não abre o
 * assistente não dispara a limpeza das próprias conversas,
 * e a exclusão manual continua disponível a qualquer tempo.
 */
async function cleanupHistoryTx(
  tx: Tx, ctx: Ctx, context: AiContext, now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime()
    - context.settings.historyRetentionDays * 86_400_000);
  const rows = (await tx.query(
    `delete from public.ai_conversations
     where company_id=$1 and user_id=$2
       and coalesce(last_message_at, updated_at, created_at) < $3
     returning id`,
    [ctx.companyId, ctx.userId, cutoff.toISOString()])).rows as any[];
  return rows.length;
}

/** Limpeza de retenção explícita (idempotente, só do dono). */
export async function cleanupAiHistory(
  db: Database, ctx: Ctx, opts: { now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      const deleted = await cleanupHistoryTx(tx, ctx, context, now);
      return {
        deleted,
        retentionDays: context.settings.historyRetentionDays,
        cutoff: new Date(now.getTime()
          - context.settings.historyRetentionDays * 86_400_000)
          .toISOString(),
      };
    });
  } catch (e) { mapDbError(e); }
}

function assertAssistantUsable(context: AiContext) {
  if (!context.permissions.canUseAssistant) {
    throw new ApiError(403, "sem_permissao_assistente",
      "Seu papel não tem acesso ao assistente.");
  }
  if (!context.settings.isEnabled) {
    throw new ApiError(403, "assistente_desligado",
      "O assistente está desligado para esta empresa.");
  }
}

/** Histórico do próprio usuário (nunca o de colegas). */
export async function listAiConversations(
  db: Database, ctx: Ctx,
  opts: { includeArchived?: boolean; now?: Date } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      await cleanupHistoryTx(
        tx, ctx, context, opts.now ?? new Date());
      const rows = (await tx.query(
        `select c.*,
           (select count(*)::int from public.ai_messages m
            where m.company_id=c.company_id
              and m.conversation_id=c.id) as message_count
         from public.ai_conversations c
         where c.company_id=$1 and c.user_id=$2
           ${opts.includeArchived ? "" : "and c.archived_at is null"}
         order by c.updated_at desc
         limit 100`,
        [ctx.companyId, ctx.userId])).rows as any[];
      return { items: rows.map(shapeConversation) };
    });
  } catch (e) { mapDbError(e); }
}

export async function createAiConversation(
  db: Database, ctx: Ctx, input: { title?: string } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      assertAssistantUsable(context);
      await cleanupHistoryTx(tx, ctx, context, new Date());
      const title = (input.title ?? "Nova conversa").trim()
        .slice(0, 160) || "Nova conversa";
      const row = (await tx.query(
        `insert into public.ai_conversations(
           company_id, user_id, title)
         values ($1,$2,$3) returning *`,
        [ctx.companyId, ctx.userId, title])).rows[0] as any;
      return shapeConversation(row);
    });
  } catch (e) { mapDbError(e); }
}

export async function getAiConversation(
  db: Database, ctx: Ctx, conversationId: string,
  opts: { now?: Date } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      await cleanupHistoryTx(
        tx, ctx, context, opts.now ?? new Date());
      const conversation = await ownConversationTx(
        tx, ctx, conversationId);
      const rows = (await tx.query(
        `select * from public.ai_messages
         where company_id=$1 and conversation_id=$2 and user_id=$3
         order by created_at asc, id asc
         limit 501`,
        [ctx.companyId, conversationId, ctx.userId])).rows as any[];
      return {
        conversation: shapeConversation(conversation),
        messages: rows.slice(0, 500)
          .map((r) => shapeMessage(r, context.permissions)),
        truncated: rows.length > 500,
      };
    });
  } catch (e) { mapDbError(e); }
}

/**
 * Exclui a conversa inteira do próprio usuário (mensagens vão
 * junto; uso/cota permanecem só com metadados, sem texto).
 */
export async function deleteAiConversation(
  db: Database, ctx: Ctx, conversationId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await contextTx(tx, ctx);
      await ownConversationTx(tx, ctx, conversationId);
      await tx.query(
        `delete from public.ai_conversations
         where company_id=$1 and id=$2 and user_id=$3`,
        [ctx.companyId, conversationId, ctx.userId]);
      await audit(tx, ctx, "delete", "ai_conversations",
        conversationId, { conversationId });
      return { deleted: true, id: conversationId };
    });
  } catch (e) { mapDbError(e); }
}

export async function archiveAiConversation(
  db: Database, ctx: Ctx, conversationId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await contextTx(tx, ctx);
      await ownConversationTx(tx, ctx, conversationId);
      const row = (await tx.query(
        `update public.ai_conversations
         set archived_at = coalesce(archived_at, now())
         where company_id=$1 and id=$2 and user_id=$3
         returning *`,
        [ctx.companyId, conversationId, ctx.userId])).rows[0] as any;
      return shapeConversation(row);
    });
  } catch (e) { mapDbError(e); }
}

// ----------------------------------------------------------- rascunhos

export type AiDraftKind =
  | "texto_cliente" | "descricao" | "preco" | "compras"
  | "resposta_avaliacao" | "resumo_dia";
export type AiDraftStatus =
  | "pendente" | "aprovado" | "descartado" | "aplicado" | "expirado";

const AI_DRAFT_KINDS: AiDraftKind[] = [
  "texto_cliente", "descricao", "preco", "compras",
  "resposta_avaliacao", "resumo_dia",
];

const MASKED_DRAFT_CONTENT =
  "[Conteúdo oculto: seu papel atual não permite ver este "
  + "rascunho.]";

function shapeDraft(r: any, permissions?: AiPermissions) {
  const sensitivity = (isAiSensitivity(r.sensitivity)
    ? r.sensitivity : "operacional") as AiSensitivity;
  // Mascaramento retroativo também no rascunho base: revogar
  // papel/liberação oculta título, conteúdo, fonte e
  // envelopes na leitura, sem apagar o registro.
  const visible = !permissions
    || canSeeSensitivity(permissions, sensitivity);
  return {
    id: r.id as string,
    conversationId: r.conversation_id ?? null,
    createdBy: r.created_by as string,
    kind: r.kind as AiDraftKind,
    title: visible ? r.title as string : "Rascunho oculto",
    content: visible ? r.content as string : MASKED_DRAFT_CONTENT,
    masked: !visible,
    source: visible
      ? (typeof r.source === "string"
          ? JSON.parse(r.source) : r.source ?? {})
      : {},
    envelopes: visible
      ? (typeof r.envelopes === "string"
          ? JSON.parse(r.envelopes) : r.envelopes ?? [])
      : [],
    sensitivity,
    status: r.status as AiDraftStatus,
    approvedBy: r.approved_by ?? null,
    approvedAt: iso(r.approved_at),
    appliedBy: r.applied_by ?? null,
    appliedAt: iso(r.applied_at),
    appliedReference: r.applied_reference ?? null,
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/**
 * Cria rascunho pendente (base da etapa 3: nada é aplicado
 * aqui). Viewer não cria; conversa vinculada precisa ser do
 * próprio criador.
 */
export async function createAiDraft(
  db: Database, ctx: Ctx,
  input: {
    kind: AiDraftKind;
    title: string;
    content: string;
    conversationId?: string | null;
    source?: Record<string, unknown>;
    envelopes?: unknown[];
    sensitivity?: AiSensitivity;
    expiresAt?: string | null;
  },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      if (!context.permissions.canCreateDrafts) {
        throw new ApiError(403, "somente_leitura",
          "Seu papel é somente leitura e não cria rascunhos.");
      }
      if (!AI_DRAFT_KINDS.includes(input.kind)) {
        throw new ApiError(400, "rascunho_tipo_invalido");
      }
      if (input.sensitivity
          && !canSeeSensitivity(
            context.permissions, input.sensitivity)) {
        throw new ApiError(403, "sem_permissao_sensibilidade",
          "Seu papel atual não alcança a sensibilidade "
          + "deste rascunho.");
      }
      const title = input.title?.trim() ?? "";
      const content = input.content?.trim() ?? "";
      if (title.length < 1 || title.length > 160
          || content.length < 1 || content.length > 10000) {
        throw new ApiError(400, "rascunho_invalido",
          "Rascunho exige título (até 160) e conteúdo "
          + "(até 10000 caracteres).");
      }
      if (input.conversationId) {
        await ownConversationTx(tx, ctx, input.conversationId);
      }
      const row = (await tx.query(
        `insert into public.ai_drafts(
           company_id, conversation_id, created_by, kind, title,
           content, source, envelopes, sensitivity, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)
         returning *`,
        [ctx.companyId, input.conversationId ?? null, ctx.userId,
          input.kind, title, content,
          JSON.stringify(input.source ?? {}),
          JSON.stringify(input.envelopes ?? []),
          input.sensitivity ?? "operacional",
          input.expiresAt ?? null])).rows[0] as any;
      await audit(tx, ctx, "create", "ai_drafts", row.id,
        { kind: input.kind });
      return shapeDraft(row, context.permissions);
    });
  } catch (e) { mapDbError(e); }
}

export async function listAiDrafts(
  db: Database, ctx: Ctx,
  opts: { status?: AiDraftStatus } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      const rows = (await tx.query(
        `select * from public.ai_drafts
         where company_id=$1
           ${opts.status ? "and status=$2" : ""}
         order by created_at desc
         limit 100`,
        opts.status
          ? [ctx.companyId, opts.status] : [ctx.companyId],
      )).rows as any[];
      return {
        items: rows.map((r) => shapeDraft(r, context.permissions)),
      };
    });
  } catch (e) { mapDbError(e); }
}

async function visibleDraftTx(tx: Tx, ctx: Ctx, draftId: string) {
  const row = (await tx.query(
    `select * from public.ai_drafts
     where company_id=$1 and id=$2`,
    [ctx.companyId, draftId])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  return row;
}

export async function getAiDraft(
  db: Database, ctx: Ctx, draftId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      return shapeDraft(
        await visibleDraftTx(tx, ctx, draftId),
        context.permissions);
    });
  } catch (e) { mapDbError(e); }
}

/** Edita título/conteúdo de rascunho pendente (criador/admin). */
export async function updateAiDraft(
  db: Database, ctx: Ctx, draftId: string,
  input: { title?: string; content?: string },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      if (!context.permissions.canCreateDrafts) {
        throw new ApiError(403, "somente_leitura");
      }
      const existing = await visibleDraftTx(tx, ctx, draftId);
      if (!canSeeSensitivity(context.permissions,
          isAiSensitivity(existing.sensitivity)
            ? existing.sensitivity : "operacional")) {
        throw new ApiError(403, "sem_permissao_sensibilidade",
          "Seu papel atual não permite ver nem editar este "
          + "rascunho.");
      }
      if (existing.status !== "pendente") {
        throw new ApiError(409, "rascunho_nao_editavel",
          "Só rascunho pendente pode ser editado.");
      }
      const title = (input.title ?? existing.title).trim();
      const content = (input.content ?? existing.content).trim();
      if (title.length < 1 || title.length > 160
          || content.length < 1 || content.length > 10000) {
        throw new ApiError(400, "rascunho_invalido");
      }
      const row = (await tx.query(
        `update public.ai_drafts set title=$3, content=$4
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, draftId, title, content])).rows[0] as any;
      if (!row) throw new ApiError(404, "nao_encontrado");
      return shapeDraft(row, context.permissions);
    });
  } catch (e) { mapDbError(e); }
}

/** Descarta rascunho pendente/aprovado, sem efeito no sistema. */
export async function discardAiDraft(
  db: Database, ctx: Ctx, draftId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      if (!context.permissions.canCreateDrafts) {
        throw new ApiError(403, "somente_leitura");
      }
      const existing = await visibleDraftTx(tx, ctx, draftId);
      if (existing.status === "descartado") {
        return shapeDraft(existing, context.permissions);
      }
      if (!["pendente", "aprovado"].includes(existing.status)) {
        throw new ApiError(409, "rascunho_encerrado",
          "Rascunho aplicado/expirado não pode ser descartado.");
      }
      const row = (await tx.query(
        `update public.ai_drafts set status='descartado'
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, draftId])).rows[0] as any;
      if (!row) throw new ApiError(404, "nao_encontrado");
      await audit(tx, ctx, "discard", "ai_drafts", draftId,
        { kind: existing.kind });
      return shapeDraft(row, context.permissions);
    });
  } catch (e) { mapDbError(e); }
}

// --------------------------------------------------------- cota e uso

function shapeReservation(r: any) {
  return {
    id: r.id as string,
    conversationId: r.conversation_id ?? null,
    periodStart: dateOnly(r.period_start),
    status: r.status as "reservado" | "consumido" | "liberado",
    reservedCalls: Number(r.reserved_calls),
    reservedTokens: Number(r.reserved_tokens),
    consumedCalls: Number(r.consumed_calls),
    consumedTokens: Number(r.consumed_tokens),
    releaseReason: r.release_reason ?? null,
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

async function quotaUsageTx(
  tx: Tx, ctx: Ctx, periodStart: string,
): Promise<{ callsUsed: number; tokensUsed: number }> {
  const row = (await tx.query(
    `select calls_used, tokens_used
     from app.ai_quota_usage($1, $2::date)`,
    [ctx.companyId, periodStart])).rows[0] as any;
  return {
    callsUsed: Number(row?.calls_used ?? 0),
    tokensUsed: Number(row?.tokens_used ?? 0),
  };
}

const RESERVATION_TTL_MS = 5 * 60 * 1000;

async function reserveTx(
  tx: Tx, ctx: Ctx, context: AiContext,
  input: {
    idempotencyKey: string;
    payloadHash: string;
    estimatedTokens: number;
    conversationId?: string | null;
    now: Date;
  },
) {
  const periodStart = aiPeriodStart(input.now, context.timezone);
  // Serializa a decisão de cota da empresa no período: duas
  // chamadas simultâneas não reservam além da cota.
  await tx.query(
    `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
    [`${ctx.companyId}:ai:${periodStart}`]);
  // Libera as próprias reservas vencidas (as de colegas já não
  // contam no agregado ai_quota_usage depois do vencimento).
  await tx.query(
    `update public.ai_quota_reservations
     set status='liberado', release_reason='expirado',
         released_at=$3
     where company_id=$1 and user_id=$2 and status='reservado'
       and expires_at <= $3 and idempotency_key <> $4`,
    [ctx.companyId, ctx.userId, input.now.toISOString(),
      input.idempotencyKey]);
  const existing = (await tx.query(
    `select * from public.ai_quota_reservations
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) {
    if (existing.user_id !== ctx.userId
        || existing.payload_hash !== input.payloadHash) {
      throw new ApiError(409, "idempotencia_conflito",
        "Esta chave já foi usada com outro conteúdo.");
    }
    if (existing.status === "reservado") {
      // Retry que retoma: prorroga o vencimento, sem nova reserva.
      const row = (await tx.query(
        `update public.ai_quota_reservations set expires_at=$3
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, existing.id,
          new Date(input.now.getTime() + RESERVATION_TTL_MS)
            .toISOString()])).rows[0] as any;
      return { reservation: shapeReservation(row), reused: true,
        periodStart };
    }
    return { reservation: shapeReservation(existing), reused: true,
      periodStart };
  }
  const usage = await quotaUsageTx(tx, ctx, periodStart);
  const decision = canReserveAiQuota(
    usage, context.settings, input.estimatedTokens);
  if (!decision.ok) {
    throw new ApiError(429, "cota_excedida",
      decision.reason === "cota_chamadas"
        ? "A cota mensal de chamadas do assistente acabou. "
          + "Ele volta no próximo mês ou quando owner/admin "
          + "aumentar a cota."
        : "A cota mensal de tokens do assistente acabou. "
          + "Ele volta no próximo mês ou quando owner/admin "
          + "aumentar a cota.",
      { reason: decision.reason,
        callsRemaining: decision.callsRemaining,
        tokensRemaining: decision.tokensRemaining });
  }
  const row = (await tx.query(
    `insert into public.ai_quota_reservations(
       company_id, user_id, conversation_id, period_start,
       reserved_calls, reserved_tokens, idempotency_key,
       payload_hash, expires_at)
     values ($1,$2,$3,$4::date,1,$5,$6,$7,$8)
     returning *`,
    [ctx.companyId, ctx.userId, input.conversationId ?? null,
      periodStart, input.estimatedTokens, input.idempotencyKey,
      input.payloadHash,
      new Date(input.now.getTime() + RESERVATION_TTL_MS)
        .toISOString()])).rows[0] as any;
  return { reservation: shapeReservation(row), reused: false,
    periodStart };
}

async function consumeTx(
  tx: Tx, ctx: Ctx, reservationId: string,
  input: { calls: number; tokens: number; now: Date },
) {
  const existing = (await tx.query(
    `select * from public.ai_quota_reservations
     where company_id=$1 and id=$2`,
    [ctx.companyId, reservationId])).rows[0] as any;
  if (!existing) throw new ApiError(404, "nao_encontrado");
  if (existing.status === "consumido") {
    if (Number(existing.consumed_calls) === input.calls
        && Number(existing.consumed_tokens) === input.tokens) {
      return { reservation: shapeReservation(existing),
        reused: true };
    }
    throw new ApiError(409, "reserva_ja_consumida",
      "Esta reserva já foi consumida com outros valores.");
  }
  if (existing.status === "liberado") {
    throw new ApiError(409, "reserva_encerrada",
      "Esta reserva já foi liberada.");
  }
  const row = (await tx.query(
    `update public.ai_quota_reservations
     set status='consumido', consumed_calls=$3,
         consumed_tokens=$4, consumed_at=$5
     where company_id=$1 and id=$2 returning *`,
    [ctx.companyId, reservationId, input.calls, input.tokens,
      input.now.toISOString()])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  return { reservation: shapeReservation(row), reused: false };
}

async function releaseTx(
  tx: Tx, ctx: Ctx, reservationId: string,
  input: {
    reason: "erro_provedor" | "expirado" | "cancelado"
      | "nao_configurado";
    now: Date;
  },
) {
  const existing = (await tx.query(
    `select * from public.ai_quota_reservations
     where company_id=$1 and id=$2`,
    [ctx.companyId, reservationId])).rows[0] as any;
  if (!existing) throw new ApiError(404, "nao_encontrado");
  if (existing.status === "liberado") {
    return { reservation: shapeReservation(existing), reused: true };
  }
  if (existing.status === "consumido") {
    throw new ApiError(409, "reserva_encerrada",
      "Reserva consumida não pode ser liberada.");
  }
  const row = (await tx.query(
    `update public.ai_quota_reservations
     set status='liberado', release_reason=$3, released_at=$4
     where company_id=$1 and id=$2 returning *`,
    [ctx.companyId, reservationId, input.reason,
      input.now.toISOString()])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado");
  return { reservation: shapeReservation(row), reused: false };
}

/** Reserva cota (exportado para testes e para a etapa 2). */
export async function reserveAiQuota(
  db: Database, ctx: Ctx,
  input: {
    idempotencyKey: string;
    payloadHash: string;
    estimatedTokens: number;
    conversationId?: string | null;
    now?: Date;
  },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      if (input.conversationId) {
        await ownConversationTx(tx, ctx, input.conversationId);
      }
      return reserveTx(tx, ctx, context, {
        ...input, now: input.now ?? new Date(),
      });
    });
  } catch (e) { mapDbError(e); }
}

export async function consumeAiQuota(
  db: Database, ctx: Ctx, reservationId: string,
  input: { calls: number; tokens: number; now?: Date },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await contextTx(tx, ctx);
      return consumeTx(tx, ctx, reservationId, {
        ...input, now: input.now ?? new Date(),
      });
    });
  } catch (e) { mapDbError(e); }
}

export async function releaseAiQuota(
  db: Database, ctx: Ctx, reservationId: string,
  input: {
    reason: "erro_provedor" | "expirado" | "cancelado"
      | "nao_configurado";
    now?: Date;
  },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await contextTx(tx, ctx);
      return releaseTx(tx, ctx, reservationId, {
        ...input, now: input.now ?? new Date(),
      });
    });
  } catch (e) { mapDbError(e); }
}

function shapeUsageEvent(r: any) {
  return {
    id: r.id as string,
    userId: r.user_id as string,
    conversationId: r.conversation_id ?? null,
    provider: r.provider as string,
    model: r.model ?? null,
    status: r.status as string,
    errorCode: r.error_code ?? null,
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    totalTokens: Number(r.total_tokens),
    estimatedCostCents: Number(r.estimated_cost_cents),
    costLabel: estimateAiCostCents(
      { inputTokens: 0, outputTokens: 0 }, null).label,
    latencyMs: r.latency_ms === null ? null : Number(r.latency_ms),
    toolNames: typeof r.tool_names === "string"
      ? JSON.parse(r.tool_names) : r.tool_names ?? [],
    createdAt: iso(r.created_at),
  };
}

/**
 * Uso e cota do período (só owner/admin): resumo do mês civil
 * no fuso da empresa + eventos recentes, sem prompt nem texto.
 */
export async function getAiUsage(
  db: Database, ctx: Ctx, opts: { now?: Date } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const context = await contextTx(tx, ctx);
      requireAdmin(context.role);
      const now = opts.now ?? new Date();
      const periodStart = aiPeriodStart(now, context.timezone);
      const usage = await quotaUsageTx(tx, ctx, periodStart);
      const costRow = (await tx.query(
        `select coalesce(sum(estimated_cost_cents),0)::int as cents,
                count(*)::int as events
         from public.ai_usage_events
         where company_id=$1
           and created_at >= ($2::date::timestamp
             at time zone $3)`,
        [ctx.companyId, periodStart, context.timezone],
      )).rows[0] as any;
      const rows = (await tx.query(
        `select * from public.ai_usage_events
         where company_id=$1
         order by created_at desc
         limit 50`,
        [ctx.companyId])).rows as any[];
      // Rascunho determinístico não consome cota de provedor;
      // o volume aparece separado, sem fingir custo (etapa 4).
      const draftRow = (await tx.query(
        `select count(*)::int as total
         from public.ai_usage_events
         where company_id=$1 and status='rascunho_gerado'
           and created_at >= ($2::date::timestamp
             at time zone $3)`,
        [ctx.companyId, periodStart, context.timezone],
      )).rows[0] as any;
      const alertRows = (await tx.query(
        `select type, title, body, dedup_key, created_at
         from public.internal_notifications
         where company_id=$1 and resolved_at is null
           and type in ('ai_cota_80','ai_cota_100',
             'ai_provedor_indisponivel')
         order by created_at desc`,
        [ctx.companyId])).rows as any[];
      const percent = aiQuotaPercent(usage, context.settings);
      return {
        periodStart,
        timezone: context.timezone,
        settings: {
          isEnabled: context.settings.isEnabled,
          testMode: context.settings.testMode,
          monthlyCallQuota: context.settings.monthlyCallQuota,
          monthlyTokenQuota: context.settings.monthlyTokenQuota,
          historyRetentionDays:
            context.settings.historyRetentionDays,
        },
        usage: {
          callsUsed: usage.callsUsed,
          tokensUsed: usage.tokensUsed,
          callsRemaining: Math.max(0,
            context.settings.monthlyCallQuota - usage.callsUsed),
          tokensRemaining: Math.max(0,
            context.settings.monthlyTokenQuota - usage.tokensUsed),
          percent: Math.round(percent * 10) / 10,
          estimatedCostCents: Number(costRow?.cents ?? 0),
          costLabel: estimateAiCostCents(
            { inputTokens: 0, outputTokens: 0 }, null).label,
          eventsInPeriod: Number(costRow?.events ?? 0),
          draftsGeneratedInPeriod: Number(draftRow?.total ?? 0),
          draftsConsumeProviderQuota: false,
        },
        alerts: alertRows.map((r) => ({
          type: r.type as string,
          title: r.title as string,
          body: r.body as string | null,
          dedupKey: r.dedup_key as string,
          createdAt: iso(r.created_at),
        })),
        items: rows.map(shapeUsageEvent),
      };
    });
  } catch (e) { mapDbError(e); }
}

// ------------------------------------------------- serviço de conversa

async function notifyTx(
  tx: Tx, ctx: Ctx, _role: string,
  n: { type: string; dedupKey: string; title: string; body: string },
) {
  // Alerta do assistente deduplicado (etapa 4): função fechada
  // da migração 034, com título/corpo fixos no banco — vale
  // também quando quem dispara é viewer, cuja escrita direta
  // em internal_notifications continua proibida pela RLS.
  await tx.query(
    `select app.ai_notify($1, $2, $3)`,
    [ctx.companyId, n.type, n.dedupKey]);
}

async function recordUsageTx(
  tx: Tx, ctx: Ctx,
  input: {
    conversationId: string;
    reservationId?: string | null;
    provider: string;
    model: string | null;
    status: string;
    errorCode?: string | null;
    inputTokens: number;
    outputTokens: number;
    estimatedCostCents: number;
    latencyMs: number | null;
    toolNames: string[];
    payloadHash: string;
    idempotencyKey: string;
  },
) {
  const existing = (await tx.query(
    `select * from public.ai_usage_events
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) {
    if (existing.payload_hash !== input.payloadHash
        || existing.user_id !== ctx.userId) {
      throw new ApiError(409, "idempotencia_conflito",
        "Esta chave já foi usada com outro conteúdo.");
    }
    return shapeUsageEvent(existing);
  }
  // Sem RETURNING: quem insere (member/viewer) não lê uso —
  // leitura é só owner/admin e o RETURNING exigiria a policy
  // de select. O id é gerado aqui e o retorno é montado da
  // entrada já validada.
  const id = randomUUID();
  await tx.query(
    `insert into public.ai_usage_events(
       id, company_id, user_id, conversation_id, reservation_id,
       provider, model, status, error_code, input_tokens,
       output_tokens, total_tokens, estimated_cost_cents,
       latency_ms, tool_names, payload_hash, idempotency_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
       $15::jsonb,$16,$17)`,
    [id, ctx.companyId, ctx.userId, input.conversationId,
      input.reservationId ?? null, input.provider, input.model,
      input.status, input.errorCode ?? null, input.inputTokens,
      input.outputTokens, input.inputTokens + input.outputTokens,
      input.estimatedCostCents, input.latencyMs,
      JSON.stringify(input.toolNames), input.payloadHash,
      input.idempotencyKey]);
  return shapeUsageEvent({
    id, user_id: ctx.userId,
    conversation_id: input.conversationId,
    provider: input.provider, model: input.model,
    status: input.status, error_code: input.errorCode ?? null,
    input_tokens: input.inputTokens,
    output_tokens: input.outputTokens,
    total_tokens: input.inputTokens + input.outputTokens,
    estimated_cost_cents: input.estimatedCostCents,
    latency_ms: input.latencyMs, tool_names: input.toolNames,
    created_at: new Date(),
  });
}

async function insertAssistantMessageTx(
  tx: Tx, ctx: Ctx,
  input: {
    conversationId: string;
    content: string;
    provider: AiProviderKind;
    model: string | null;
    idempotencyKey: string;
    payloadHash: string;
    envelopes?: AiCitationEnvelope[];
    sensitivity?: AiSensitivity;
  },
) {
  const key = `${input.idempotencyKey}:resposta`;
  const existing = (await tx.query(
    `select * from public.ai_messages
     where company_id=$1 and user_id=$2 and idempotency_key=$3`,
    [ctx.companyId, ctx.userId, key])).rows[0] as any;
  if (existing) return existing;
  return (await tx.query(
    `insert into public.ai_messages(
       company_id, conversation_id, user_id, role, content,
       envelopes, sensitivity, provider, model, idempotency_key,
       payload_hash)
     values ($1,$2,$3,'assistente',$4,$5::jsonb,$6,$7,$8,$9,$10)
     returning *`,
    [ctx.companyId, input.conversationId, ctx.userId,
      input.content, JSON.stringify(input.envelopes ?? []),
      input.sensitivity ?? "operacional",
      input.provider, input.model, key,
      input.payloadHash])).rows[0] as any;
}

async function touchConversationTx(
  tx: Tx, ctx: Ctx, conversationId: string, now: Date,
) {
  await tx.query(
    `update public.ai_conversations
     set last_message_at=$3
     where company_id=$1 and id=$2 and user_id=$4`,
    [ctx.companyId, conversationId, now.toISOString(), ctx.userId]);
}

export interface AskAssistantInput {
  question: string;
  idempotencyKey: string;
  conversationId?: string | null;
}

export interface AskAssistantOptions {
  /** Injeção para testes; a rota usa o provedor das configurações. */
  provider?: AiProvider;
  now?: Date;
}

/**
 * Pergunta ao assistente: valida estado/permissão/teto, grava
 * a pergunta no histórico privado, reserva cota, chama o
 * provedor (teste rotulado ou não configurado honesto)
 * anunciando só as ferramentas que o papel pode usar, executa
 * os pedidos de ferramenta do catálogo fechado (etapa 2, com
 * teto de chamadas e permissão revalidada antes de cada
 * consulta), confere os números citados contra os envelopes e
 * grava resposta + envelopes + uso. Retry com a mesma chave e
 * o mesmo conteúdo
 * devolve a resposta original sem chamar o provedor nem cobrar
 * de novo; mesma chave com outro conteúdo é 409.
 */
export async function askAssistant(
  db: Database, ctx: Ctx, input: AskAssistantInput,
  opts: AskAssistantOptions = {},
) {
  const question = input.question?.trim() ?? "";
  const idempotencyKey = input.idempotencyKey?.trim() ?? "";
  if (question.length < 1 || question.length > 10000) {
    throw new ApiError(400, "pergunta_invalida",
      "A pergunta deve ter entre 1 e 10000 caracteres.");
  }
  if (idempotencyKey.length < 8 || idempotencyKey.length > 200) {
    throw new ApiError(400, "idempotencia_invalida");
  }
  const now = opts.now ?? new Date();
  const payloadHash = aiPayloadHash({
    conversationId: input.conversationId ?? null, question,
  });

  // Fase A: contexto, histórico, idempotência e reserva.
  const phaseA = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const context = await contextTx(tx, ctx);
    assertAssistantUsable(context);
    await cleanupHistoryTx(tx, ctx, context, now);
    if (question.length > context.settings.maxQuestionChars) {
      throw new ApiError(400, "pergunta_muito_longa",
        `A pergunta passa do teto de `
        + `${context.settings.maxQuestionChars} caracteres `
        + "configurado para esta empresa.");
    }
    const provider = resolveAiProvider(context.settings,
      opts.provider);

    const existingQuestion = (await tx.query(
      `select * from public.ai_messages
       where company_id=$1 and user_id=$2 and idempotency_key=$3`,
      [ctx.companyId, ctx.userId, idempotencyKey])).rows[0] as any;
    let conversation: any;
    let userMessage: any;
    if (existingQuestion) {
      if (existingQuestion.payload_hash !== payloadHash) {
        throw new ApiError(409, "idempotencia_conflito",
          "Esta chave já foi usada com outra pergunta.");
      }
      conversation = await ownConversationTx(
        tx, ctx, existingQuestion.conversation_id);
      userMessage = existingQuestion;
      const existingAnswer = (await tx.query(
        `select * from public.ai_messages
         where company_id=$1 and user_id=$2 and idempotency_key=$3`,
        [ctx.companyId, ctx.userId,
          `${idempotencyKey}:resposta`])).rows[0] as any;
      if (existingAnswer) {
        return {
          done: true as const,
          result: {
            status: "sucesso" as const,
            reused: true,
            conversation: shapeConversation(conversation),
            userMessage: shapeMessage(userMessage,
              context.permissions),
            assistantMessage: shapeMessage(existingAnswer,
              context.permissions),
            provider: {
              kind: (existingAnswer.provider
                ?? provider.kind) as AiProviderKind,
              model: existingAnswer.model ?? null,
              testMode: context.settings.testMode,
            },
            tools: [] as { name: string; ok: boolean }[],
            usage: null,
          },
        };
      }
    } else {
      if (input.conversationId) {
        conversation = await ownConversationTx(
          tx, ctx, input.conversationId);
        const count = Number(((await tx.query(
          `select count(*)::int as total from public.ai_messages
           where company_id=$1 and conversation_id=$2`,
          [ctx.companyId, conversation.id])).rows[0] as any).total);
        if (count >= context.settings.maxMessagesPerConversation) {
          throw new ApiError(409, "conversa_cheia",
            "Esta conversa atingiu o teto de mensagens. "
            + "Inicie uma nova conversa.");
        }
      } else {
        const title = question.length > 60
          ? `${question.slice(0, 57).trimEnd()}...` : question;
        conversation = (await tx.query(
          `insert into public.ai_conversations(
             company_id, user_id, title)
           values ($1,$2,$3) returning *`,
          [ctx.companyId, ctx.userId, title])).rows[0] as any;
      }
      userMessage = (await tx.query(
        `insert into public.ai_messages(
           company_id, conversation_id, user_id, role, content,
           sensitivity, idempotency_key, payload_hash)
         values ($1,$2,$3,'usuario',$4,'operacional',$5,$6)
         returning *`,
        [ctx.companyId, conversation.id, ctx.userId, question,
          idempotencyKey, payloadHash])).rows[0] as any;
    }

    const base = {
      conversation, userMessage, context, provider,
    };

    // Sem provedor: resposta honesta no histórico, uso zerado,
    // nenhuma reserva de cota (zero sem provedor).
    if (provider.kind === "nao_configurado") {
      const status = provider.status();
      const assistantMessage = await insertAssistantMessageTx(
        tx, ctx, {
          conversationId: conversation.id,
          content: status.message,
          provider: provider.kind,
          model: null,
          idempotencyKey, payloadHash,
        });
      await recordUsageTx(tx, ctx, {
        conversationId: conversation.id,
        provider: provider.kind, model: null,
        status: "nao_configurado",
        errorCode: "provedor_nao_configurado",
        inputTokens: 0, outputTokens: 0,
        estimatedCostCents: 0, latencyMs: 0, toolNames: [],
        payloadHash, idempotencyKey,
      });
      await touchConversationTx(tx, ctx, conversation.id, now);
      return {
        done: true as const,
        result: {
          status: "nao_configurado" as const,
          reused: false,
          tools: [] as { name: string; ok: boolean }[],
          conversation: shapeConversation(conversation),
          userMessage: shapeMessage(userMessage,
            context.permissions),
          assistantMessage: shapeMessage(assistantMessage,
            context.permissions),
          provider: { kind: provider.kind, model: null,
            testMode: context.settings.testMode },
          usage: {
            inputTokens: 0, outputTokens: 0, totalTokens: 0,
            estimatedCostCents: 0,
            costLabel: estimateAiCostCents(
              { inputTokens: 0, outputTokens: 0 }, null).label,
          },
        },
      };
    }

    // Histórico reenviado: janela curta e só o que o papel
    // atual pode ver (revogação não vaza para o provedor).
    const historyRows = (await tx.query(
      `select * from public.ai_messages
       where company_id=$1 and conversation_id=$2 and user_id=$3
         and id <> $4 and role in ('usuario','assistente')
       order by created_at desc, id desc
       limit 20`,
      [ctx.companyId, conversation.id, ctx.userId,
        userMessage.id])).rows as any[];
    const history = historyRows.reverse()
      .filter((r) => canSeeSensitivity(context.permissions,
        isAiSensitivity(r.sensitivity)
          ? r.sensitivity : "operacional"))
      .map((r) => ({
        role: r.role as "usuario" | "assistente",
        content: r.content as string,
      }));

    const estimatedTokens = estimateReservationTokens({
      question,
      historyChars: history.reduce(
        (sum, m) => sum + m.content.length, 0),
      maxTokensPerCall: context.settings.maxTokensPerCall,
    });
    let reservation;
    try {
      const reserved = await reserveTx(tx, ctx, context, {
        idempotencyKey, payloadHash, estimatedTokens,
        conversationId: conversation.id, now,
      });
      reservation = reserved.reservation;
      if (reservation.status === "liberado") {
        // Tentativa anterior falhou e liberou: nova reserva
        // interna para o retry, sem reusar a encerrada.
        const retry = await reserveTx(tx, ctx, context, {
          idempotencyKey:
            `${idempotencyKey}:retry:${randomUUID().slice(0, 8)}`,
          payloadHash, estimatedTokens,
          conversationId: conversation.id, now,
        });
        reservation = retry.reservation;
      }
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "cota_excedida") {
        throw e;
      }
      const assistantMessage = await insertAssistantMessageTx(
        tx, ctx, {
          conversationId: conversation.id,
          content: e.message,
          provider: provider.kind,
          model: provider.status().model,
          idempotencyKey, payloadHash,
        });
      await recordUsageTx(tx, ctx, {
        conversationId: conversation.id,
        provider: provider.kind,
        model: provider.status().model,
        status: "cota_excedida", errorCode: "cota_excedida",
        inputTokens: 0, outputTokens: 0,
        estimatedCostCents: 0, latencyMs: 0, toolNames: [],
        payloadHash, idempotencyKey,
      });
      const periodStart = aiPeriodStart(now, context.timezone);
      await notifyTx(tx, ctx, context.role, {
        type: "ai_cota_100",
        dedupKey: `ai_cota_100:${periodStart}`,
        title: "Assistente: cota mensal esgotada",
        body: "A cota mensal do assistente acabou e ele está "
          + "pausado até o próximo mês ou até owner/admin "
          + "aumentar a cota.",
      });
      await touchConversationTx(tx, ctx, conversation.id, now);
      return {
        done: true as const,
        result: {
          status: "cota_excedida" as const,
          reused: false,
          tools: [] as { name: string; ok: boolean }[],
          conversation: shapeConversation(conversation),
          userMessage: shapeMessage(userMessage,
            context.permissions),
          assistantMessage: shapeMessage(assistantMessage,
            context.permissions),
          provider: { kind: provider.kind,
            model: provider.status().model,
            testMode: context.settings.testMode },
          usage: {
            inputTokens: 0, outputTokens: 0, totalTokens: 0,
            estimatedCostCents: 0,
            costLabel: estimateAiCostCents(
              { inputTokens: 0, outputTokens: 0 }, null).label,
          },
        },
      };
    }
    return { done: false as const, ...base, history, reservation };
  }).catch((e) => { mapDbError(e); });

  if (phaseA.done) return phaseA.result;

  // Fase B: provedor + ferramentas fora de transação (sem
  // segurar lock nem conexão durante a chamada). Só ferramentas
  // que o papel pode usar são anunciadas; cada pedido é
  // validado e a permissão é revalidada no servidor antes da
  // consulta. Loop com teto de chamadas por pergunta.
  const startedAt = Date.now();
  const declaredTools = aiToolsForPermissions(
    phaseA.context.permissions);
  const messages: {
    role: "usuario" | "assistente" | "ferramenta";
    content: string; toolName?: string;
  }[] = [
    ...phaseA.history,
    { role: "usuario", content: question },
  ];
  const envelopes: AiCitationEnvelope[] = [];
  const toolExecutions: { name: string; ok: boolean }[] = [];
  let toolSensitivity: AiSensitivity = "operacional";
  let providerResult = await phaseA.provider.complete({
    messages, tools: declaredTools,
    maxOutputTokens: phaseA.context.settings.maxTokensPerCall,
    idempotencyKey,
  });
  let aggregatedUsage = { ...providerResult.usage };
  let aggregatedLatency = providerResult.latencyMs;
  while (providerResult.ok && providerResult.toolCalls.length) {
    if (toolExecutions.length >= AI_MAX_TOOL_CALLS) break;
    for (const call of providerResult.toolCalls) {
      if (toolExecutions.length >= AI_MAX_TOOL_CALLS) break;
      try {
        const executed = await executeAiTool(
          db, ctx, call.name, call.arguments ?? {}, { now });
        envelopes.push(executed.envelope);
        if (sensitivityRank(executed.sensitivity)
            > sensitivityRank(toolSensitivity)) {
          toolSensitivity = executed.sensitivity;
        }
        toolExecutions.push({ name: call.name, ok: true });
        messages.push({
          role: "ferramenta", toolName: call.name,
          content: JSON.stringify(executed.envelope),
        });
      } catch (e) {
        // Recusa/argumento inválido/não encontrado voltam ao
        // modelo sem valor e sem confirmar existência; a
        // tentativa fica registrada no uso (nome da ferramenta).
        toolExecutions.push({ name: call.name, ok: false });
        const recusado = e instanceof AiToolRefusal;
        messages.push({
          role: "ferramenta", toolName: call.name,
          content: JSON.stringify(recusado
            ? { recusado: true, ferramenta: call.name }
            : {
                erro: e instanceof AiToolArgumentError
                  ? e.code
                  : e instanceof ApiError && e.status === 404
                    ? "nao_encontrado" : "consulta_falhou",
                ferramenta: call.name,
              }),
        });
      }
    }
    providerResult = await phaseA.provider.complete({
      messages, tools: declaredTools,
      maxOutputTokens: phaseA.context.settings.maxTokensPerCall,
      idempotencyKey,
    });
    aggregatedUsage = {
      inputTokens: aggregatedUsage.inputTokens
        + providerResult.usage.inputTokens,
      outputTokens: aggregatedUsage.outputTokens
        + providerResult.usage.outputTokens,
    };
    aggregatedLatency += providerResult.latencyMs;
  }
  const toolLimitReached = providerResult.ok
    && providerResult.toolCalls.length > 0
    && toolExecutions.length >= AI_MAX_TOOL_CALLS;
  if (providerResult.ok) {
    providerResult = { ...providerResult, usage: aggregatedUsage };
  } else {
    providerResult = { ...providerResult, usage: aggregatedUsage };
  }
  const latencyMs = phaseA.provider.kind === "teste"
    ? aggregatedLatency : Date.now() - startedAt;

  // Fase C: consome/libera, grava resposta e uso.
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const context = await contextTx(tx, ctx);
    const conversationId = phaseA.conversation.id as string;
    if (!providerResult.ok) {
      await releaseTx(tx, ctx, phaseA.reservation.id, {
        reason: "erro_provedor", now,
      });
      const content =
        "Não consegui concluir a resposta agora: o provedor "
        + "do assistente está indisponível e a cota desta "
        + "tentativa foi liberada. Tente novamente em alguns "
        + "minutos.";
      const assistantMessage = await insertAssistantMessageTx(
        tx, ctx, {
          conversationId, content,
          provider: phaseA.provider.kind,
          model: providerResult.model,
          idempotencyKey, payloadHash,
        });
      await recordUsageTx(tx, ctx, {
        conversationId,
        reservationId: phaseA.reservation.id,
        provider: phaseA.provider.kind,
        model: providerResult.model,
        status: "erro_provedor",
        errorCode: providerResult.error.code,
        inputTokens: providerResult.usage.inputTokens,
        outputTokens: providerResult.usage.outputTokens,
        estimatedCostCents: 0, latencyMs,
        toolNames: toolExecutions.map((t) => t.name),
        payloadHash, idempotencyKey,
      });
      const dayKey = new Intl.DateTimeFormat("en-CA", {
        timeZone: context.timezone,
        year: "numeric", month: "2-digit", day: "2-digit",
      }).format(now);
      await notifyTx(tx, ctx, context.role, {
        type: "ai_provedor_indisponivel",
        dedupKey: `ai_provedor_indisponivel:${dayKey}`,
        title: "Assistente: provedor indisponível",
        body: "Uma chamada do assistente falhou no provedor. "
          + "A cota da tentativa foi liberada.",
      });
      await touchConversationTx(tx, ctx, conversationId, now);
      return {
        status: "erro_provedor" as const,
        reused: false,
        tools: toolExecutions,
        conversation: shapeConversation(phaseA.conversation),
        userMessage: shapeMessage(phaseA.userMessage,
          context.permissions),
        assistantMessage: shapeMessage(assistantMessage,
          context.permissions),
        provider: { kind: phaseA.provider.kind,
          model: providerResult.model,
          testMode: context.settings.testMode },
        usage: {
          inputTokens: providerResult.usage.inputTokens,
          outputTokens: providerResult.usage.outputTokens,
          totalTokens: providerResult.usage.inputTokens
            + providerResult.usage.outputTokens,
          estimatedCostCents: 0,
          costLabel: estimateAiCostCents(
            providerResult.usage, null).label,
        },
      };
    }

    const toolNames = toolExecutions.map((t) => t.name);
    let content = providerResult.text.trim();
    if (toolLimitReached) content = "";
    if (!content && envelopes.length) {
      content = presentEnvelopes(envelopes);
    }
    if (!content && toolExecutions.length
        && toolExecutions.every((t) => !t.ok)) {
      content =
        "Não posso consultar isso com o seu papel atual, ou o "
        + "registro não foi encontrado nesta empresa. Nenhum "
        + "valor foi calculado nem revelado.";
    }
    if (!content) {
      content =
        "Não consegui montar uma resposta agora. "
        + "Tente reformular a pergunta.";
    }
    // Rede de segurança: número monetário/percentual fora dos
    // envelopes é inventado — a resposta é substituída pela
    // apresentação direta dos dados da consulta, com aviso.
    const check = checkCitedNumbers(content, envelopes);
    if (!check.ok) {
      content = envelopes.length
        ? "Aviso: a redação trouxe número que não consta das "
          + "consultas, então apresento os dados diretamente da "
          + "fonte.\n" + presentEnvelopes(envelopes)
        : "Não consegui confirmar os números desta resposta "
          + "nas consultas do sistema, então não vou "
          + "apresentá-los. Confira o valor na tela da área "
          + "correspondente ou pergunte de novo.";
    }
    const totalTokens = providerResult.usage.inputTokens
      + providerResult.usage.outputTokens;
    await consumeTx(tx, ctx, phaseA.reservation.id, {
      calls: 1, tokens: totalTokens, now,
    });
    const cost = estimateAiCostCents(providerResult.usage, null);
    const assistantMessage = await insertAssistantMessageTx(
      tx, ctx, {
        conversationId, content,
        provider: phaseA.provider.kind,
        model: providerResult.model,
        idempotencyKey, payloadHash,
        envelopes, sensitivity: toolSensitivity,
      });
    await recordUsageTx(tx, ctx, {
      conversationId,
      reservationId: phaseA.reservation.id,
      provider: phaseA.provider.kind,
      model: providerResult.model,
      status: "sucesso", errorCode: null,
      inputTokens: providerResult.usage.inputTokens,
      outputTokens: providerResult.usage.outputTokens,
      estimatedCostCents: cost.cents, latencyMs, toolNames,
      payloadHash, idempotencyKey,
    });
    // Alertas deduplicados de cota (80%/100% do mês).
    const periodStart = aiPeriodStart(now, context.timezone);
    const usage = await quotaUsageTx(tx, ctx, periodStart);
    const percent = aiQuotaPercent(usage, context.settings);
    if (percent >= 100 || percent >= 80) {
      const threshold = percent >= 100 ? 100 : 80;
      await notifyTx(tx, ctx, context.role, {
        type: threshold === 100 ? "ai_cota_100" : "ai_cota_80",
        dedupKey: `ai_cota_${threshold}:${periodStart}`,
        title: threshold === 100
          ? "Assistente: cota mensal esgotada"
          : "Assistente: cota mensal perto do limite",
        body: threshold === 100
          ? "A cota mensal do assistente acabou e ele está "
            + "pausado até o próximo mês ou até owner/admin "
            + "aumentar a cota."
          : "O assistente já usou a maior parte da cota mensal "
            + "configurada para esta empresa.",
      });
    }
    await touchConversationTx(tx, ctx, conversationId, now);
    return {
      status: "sucesso" as const,
      reused: false,
      conversation: shapeConversation(phaseA.conversation),
      userMessage: shapeMessage(phaseA.userMessage,
        context.permissions),
      assistantMessage: shapeMessage(assistantMessage,
        context.permissions),
      provider: { kind: phaseA.provider.kind,
        model: providerResult.model,
        testMode: context.settings.testMode },
      tools: toolExecutions,
      usage: {
        inputTokens: providerResult.usage.inputTokens,
        outputTokens: providerResult.usage.outputTokens,
        totalTokens,
        estimatedCostCents: cost.cents,
        costLabel: cost.label,
      },
    };
  }).catch((e) => { mapDbError(e); });
}
