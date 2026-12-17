/**
 * Rascunhos e aprovação humana do assistente (Fase 10,
 * etapa 3; plano fase10 §2.6, §3.2, §4 etapa 3).
 *
 * - Geração: só a partir de fonte/envelope reais (ferramentas
 *   somente-leitura da etapa 2 e leituras diretas sob RLS
 *   onde não há ferramenta, ex.: fatos do produto/ficha).
 *   Sem provedor real, o rascunho é do modo de teste
 *   determinístico, rotulado — sem modo de teste, nada é
 *   simulado. Rascunho nasce `pendente`, com expiração, e
 *   não executa nada sozinho.
 * - Regras antes de gerar: consentimento de marketing para
 *   contato de aniversário/marketing (sem consentimento,
 *   recusa e nenhum rascunho de contato), descrição conferida
 *   contra nome/sabor/variação/ficha reais, preço só com
 *   custo completo e decomposição/versões citadas (% é lucro
 *   sobre o custo), compras da falta real com fórmula/base
 *   rotuladas, avaliação citada como dado não confiável.
 * - Aprovação: o cartão aprova e a aplicação passa pelo fluxo
 *   EXISTENTE da área (preço Fase 3, compras Fase 4, mensagem
 *   manual Fase 5, produto/publicação, moderação/resposta
 *   Fase 9), que revalida permissão/estado/valores. Quem
 *   aprovou/aplicou e a referência aplicada ficam registrados.
 *   Rascunho desatualizado (preço/estoque/estado mudou) é
 *   sinalizado no cartão e a aplicação é recusada com os
 *   motivos — nunca aplicado em silêncio. Viewer não cria nem
 *   aplica; member conforme o papel do fluxo destino.
 * - Idempotência: gerar com a mesma chave/conteúdo devolve o
 *   rascunho original; aplicar duas vezes não duplica (estado
 *   `aplicado` + chaves do fluxo destino derivadas do
 *   rascunho).
 * - Cota (decisão da etapa 4): a geração é determinística e
 *   não chama provedor, então NÃO consome cota de provedor
 *   (chamadas/tokens) nem gera custo. O volume fica registrado
 *   em ai_usage_events como 'rascunho_gerado' com tokens e
 *   custo zero (guarda SQL da migração 034), visível no
 *   indicador de uso de owner/admin sem fingir chamada. Se um
 *   provedor real passar a redigir rascunho na camada
 *   comercial, essa chamada entra na cota como as demais.
 * - Mascaramento retroativo (etapa 4): cartão, edição e
 *   aplicação conferem a sensibilidade contra o papel atual;
 *   revogar papel/liberação oculta o conteúdo e barra editar/
 *   aplicar, sem apagar o registro.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  buildEnvelope, formatMoneyCents,
  type AiCitationEnvelope,
} from "@/lib/domain/ai-envelope";
import {
  canSeeSensitivity, type AiPermissions, type AiSensitivity,
} from "@/lib/domain/ai-permissions";
import {
  AI_DRAFT_META, AI_DRAFT_TEST_LABEL, AiDraftInputError,
  aiDraftExpiresAt, buildCustomerTextDraft,
  buildDescriptionDraft, buildPriceDraftContent,
  buildReviewReplyDraft, buildShoppingDraftContent,
  checkDescriptionAgainstFacts, firstNameForDraft,
  validateAiDraftGenerateInput,
  type AiDraftGenerateInput, type AiDraftKindKey,
  type DescriptionFacts,
} from "@/lib/domain/ai-drafts";
import {
  quoteUntrusted, untrustedText,
} from "@/lib/domain/ai-tools";
import { DEFAULT_AI_SETTINGS } from "@/lib/domain/ai-quota";
import { ApiError } from "@/lib/validation";
import {
  audit, getProduct, mapDbError, saveProduct, type Ctx,
} from "@/lib/repositories";
import {
  aiPayloadHash, discardAiDraft,
  type AiDraftKind, type AiDraftStatus,
} from "@/lib/repositories/ai";
import {
  AiToolRefusal, executeAiTool, resolveAiToolContext,
} from "@/lib/repositories/ai-tools";
import { applyVariantPrice }
  from "@/lib/repositories/pricing";
import { createReplenishmentDrafts }
  from "@/lib/repositories/replenishment";
import {
  prepareCustomerMessage, prepareOrderMessage,
} from "@/lib/repositories/sales-payments";
import { saveStorefrontSettings }
  from "@/lib/repositories/storefront";
import {
  moderateStorefrontReview, replyStorefrontReview,
} from "@/lib/repositories/storefront-reviews";

const iso = (v: unknown): string | null =>
  (v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString()
      : new Date(String(v)).toISOString());
const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const parseJson = (v: unknown, fallback: unknown) =>
  typeof v === "string" ? JSON.parse(v) : v ?? fallback;

interface DraftContext {
  role: string;
  timezone: string;
  permissions: AiPermissions;
  isEnabled: boolean;
  testMode: boolean;
}

async function draftContext(
  db: Database, ctx: Ctx,
): Promise<DraftContext> {
  const tool = await resolveAiToolContext(db, ctx);
  const row = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
    (await tx.query(
      `select is_enabled, test_mode from public.ai_settings
       where company_id=$1`, [ctx.companyId])).rows[0] as any);
  return {
    ...tool,
    isEnabled: row ? Boolean(row.is_enabled)
      : DEFAULT_AI_SETTINGS.isEnabled,
    testMode: row ? Boolean(row.test_mode)
      : DEFAULT_AI_SETTINGS.testMode,
  };
}

function assertDraftVisible(
  context: DraftContext, row: any,
) {
  const sensitivity = row.sensitivity as AiSensitivity;
  if (!canSeeSensitivity(context.permissions, sensitivity)) {
    throw new ApiError(403, "sem_permissao_sensibilidade",
      "Seu papel atual não permite ver, editar nem aplicar "
      + "este rascunho.");
  }
}

function assertCanDraft(context: DraftContext) {
  if (!context.permissions.canCreateDrafts) {
    throw new ApiError(403, "somente_leitura",
      "Seu papel é somente leitura: não cria nem aplica "
      + "rascunhos do assistente.");
  }
}

// ------------------------------------------------------------ cartão

export interface AiDraftCard {
  id: string;
  conversationId: string | null;
  createdBy: string;
  kind: AiDraftKind;
  kindLabel: string;
  destino: string;
  papelDestino: string;
  title: string;
  content: string;
  masked: boolean;
  source: Record<string, unknown>;
  envelopes: AiCitationEnvelope[];
  sensitivity: AiSensitivity;
  status: AiDraftStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  appliedBy: string | null;
  appliedAt: string | null;
  appliedReference: string | null;
  expiresAt: string | null;
  desatualizado: boolean;
  motivosDesatualizado: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

const MASKED_DRAFT =
  "[Conteúdo oculto: seu papel atual não permite ver este "
  + "rascunho.]";

function shapeCard(
  row: any, context: DraftContext,
  stale: { desatualizado: boolean; motivos: string[] },
): AiDraftCard {
  const kind = row.kind as AiDraftKind;
  const meta = AI_DRAFT_META[kind as AiDraftKindKey];
  const sensitivity = row.sensitivity as AiSensitivity;
  const visible = canSeeSensitivity(
    context.permissions, sensitivity);
  return {
    id: row.id,
    conversationId: row.conversation_id ?? null,
    createdBy: row.created_by,
    kind,
    kindLabel: meta?.label ?? kind,
    destino: meta?.destino ?? "",
    papelDestino: meta?.papelDestino ?? "",
    title: visible ? row.title : "Rascunho oculto",
    content: visible ? row.content : MASKED_DRAFT,
    masked: !visible,
    source: visible
      ? parseJson(row.source, {}) as Record<string, unknown>
      : {},
    envelopes: visible
      ? parseJson(row.envelopes, []) as AiCitationEnvelope[]
      : [],
    sensitivity,
    status: row.status,
    approvedBy: row.approved_by ?? null,
    approvedAt: iso(row.approved_at),
    appliedBy: row.applied_by ?? null,
    appliedAt: iso(row.applied_at),
    appliedReference: row.applied_reference ?? null,
    expiresAt: iso(row.expires_at),
    desatualizado: stale.desatualizado,
    motivosDesatualizado: stale.motivos,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function loadDraftRow(
  db: Database, ctx: Ctx, draftId: string,
): Promise<any> {
  const row = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
    (await tx.query(
      `select * from public.ai_drafts
       where company_id=$1 and id=$2`,
      [ctx.companyId, draftId])).rows[0] as any);
  // Rascunho de colega (não criador, não owner/admin) ou de
  // outra empresa: mesmo 404 de inexistente, sem vazar.
  if (!row) throw new ApiError(404, "nao_encontrado");
  return row;
}

/**
 * Expira rascunhos vencidos (pendente/aprovado) sem efeito no
 * sistema. Sob RLS: criador expira os seus, owner/admin os da
 * empresa; a leitura/aplicação também confere o vencimento.
 */
export async function expireAiDrafts(
  db: Database, ctx: Ctx, opts: { now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const rows = (await tx.query(
        `update public.ai_drafts set status='expirado'
         where company_id=$1
           and status in ('pendente','aprovado')
           and expires_at is not null and expires_at <= $2
         returning id`,
        [ctx.companyId, now.toISOString()])).rows as any[];
      return { expired: rows.length };
    });
  } catch (e) { mapDbError(e); }
}

// ------------------------------------------------- fatos (somente leitura)

async function customerRow(
  db: Database, ctx: Ctx, customerId: string,
): Promise<any> {
  const row = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
    (await tx.query(
      `select id, name, status, marketing_consent_at,
              anonymized_at
       from public.customers_operational
       where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, customerId])).rows[0] as any);
  if (!row) {
    throw new ApiError(404, "nao_encontrado",
      "Cliente não encontrado nesta empresa.");
  }
  return row;
}

async function productFacts(
  db: Database, ctx: Ctx, productId: string,
): Promise<DescriptionFacts> {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const product = (await tx.query(
      `select p.*, c.name as category_name
       from public.products p
       left join public.categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1 and p.id=$2 and p.deleted_at is null`,
      [ctx.companyId, productId])).rows[0] as any;
    if (!product) {
      throw new ApiError(404, "nao_encontrado",
        "Produto não encontrado nesta empresa.");
    }
    const flavors = (await tx.query(
      `select f.name from public.product_flavors pf
       join public.flavors f
         on f.company_id=pf.company_id and f.id=pf.flavor_id
       where pf.company_id=$1 and pf.product_id=$2
       order by f.name`,
      [ctx.companyId, productId])).rows as any[];
    const variants = (await tx.query(
      `select v.name, v.size_label, v.net_weight_g, v.yield_qty,
              f.name as flavor_name
       from public.product_variants_operational v
       left join public.flavors f
         on f.company_id=v.company_id and f.id=v.flavor_id
       where v.company_id=$1 and v.product_id=$2
         and v.deleted_at is null
       order by v.sort_order, v.name`,
      [ctx.companyId, productId])).rows as any[];
    const link = (await tx.query(
      `select l.recipe_id from public.product_variant_recipes l
       join public.product_variants_operational v
         on v.company_id=l.company_id
        and v.id=l.product_variant_id
       where l.company_id=$1 and v.product_id=$2
         and l.is_primary and l.deleted_at is null
       order by l.created_at limit 1`,
      [ctx.companyId, productId])).rows[0] as any;
    let fichaNome: string | null = null;
    let fichaVersao: number | null = null;
    let ingredientes: string[] = [];
    if (link?.recipe_id) {
      const recipe = (await tx.query(
        `select name from public.recipes
         where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, link.recipe_id])).rows[0] as any;
      fichaNome = recipe?.name ?? null;
      const version = (await tx.query(
        `select id, version_number from public.recipe_versions_operational
         where company_id=$1 and recipe_id=$2
           and status='publicada'
         order by version_number desc limit 1`,
        [ctx.companyId, link.recipe_id])).rows[0] as any;
      if (version) {
        fichaVersao = Number(version.version_number);
        const items = (await tx.query(
          `select coalesce(i.name, cr.name) as name
           from public.recipe_items ri
           join public.recipe_sections s
             on s.company_id=ri.company_id
            and s.id=ri.section_id
           left join public.ingredients i
             on i.company_id=ri.company_id
            and i.id=ri.ingredient_id
           left join public.recipes cr
             on cr.company_id=ri.company_id
            and cr.id=ri.component_recipe_id
           where ri.company_id=$1 and s.recipe_version_id=$2
           order by s.sort_order, ri.sort_order`,
          [ctx.companyId, version.id])).rows as any[];
        ingredientes = items.map((i) => i.name).filter(Boolean);
      }
    }
    return {
      alvo: "produto" as const,
      nome: product.name,
      categoria: product.category_name ?? null,
      sabores: flavors.map((f) => f.name),
      variacoes: variants.map((v) => ({
        nome: v.name,
        sabor: v.flavor_name ?? null,
        tamanho: v.size_label ?? null,
        pesoG: num(v.net_weight_g),
        rendimento: num(v.yield_qty),
      })),
      fichaNome,
      fichaVersao,
      ingredientes,
      rendimentoProduto: num(product.yield_qty),
      rendimentoUnidade: product.yield_unit ?? null,
      pesoProdutoG: num(product.net_weight_g),
      prazoHoras: num(product.lead_time_hours),
      aceitaRetirada: null,
      aceitaEntrega: null,
      descricaoAtual: product.description ?? null,
    };
  });
}

async function storeFacts(
  db: Database, ctx: Ctx,
): Promise<DescriptionFacts> {
  const row = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
    (await tx.query(
      `select display_name, description, is_enabled,
              accepts_pickup, accepts_delivery,
              min_lead_time_hours
       from public.storefront_settings_operational where company_id=$1`,
      [ctx.companyId])).rows[0] as any);
  if (!row?.display_name) {
    throw new ApiError(409, "loja_sem_configuracao",
      "A loja ainda não tem nome de exibição configurado: "
      + "configure a vitrine antes de gerar a descrição.");
  }
  return {
    alvo: "loja",
    nome: row.display_name,
    categoria: null,
    sabores: [],
    variacoes: [],
    fichaNome: null,
    fichaVersao: null,
    ingredientes: [],
    rendimentoProduto: null,
    rendimentoUnidade: null,
    pesoProdutoG: null,
    prazoHoras: num(row.min_lead_time_hours),
    aceitaRetirada: Boolean(row.accepts_pickup),
    aceitaEntrega: Boolean(row.accepts_delivery),
    descricaoAtual: row.description ?? null,
  };
}

async function reviewRow(
  db: Database, ctx: Ctx, reviewId: string,
): Promise<any> {
  const row = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
    (await tx.query(
      `select r.*, o.order_number, o.order_year
       from public.storefront_reviews_operational r
       join public.sales_orders_operational o
         on o.company_id=r.company_id and o.id=r.sales_order_id
       where r.company_id=$1 and r.id=$2`,
      [ctx.companyId, reviewId])).rows[0] as any);
  if (!row) {
    throw new ApiError(404, "nao_encontrado",
      "Avaliação não encontrada nesta empresa.");
  }
  return row;
}

const factsHash = (facts: DescriptionFacts): string =>
  aiPayloadHash({ ...facts, descricaoAtual: undefined });

// ---------------------------------------------------------- geração

interface DraftBuild {
  title: string;
  content: string;
  sensitivity: AiSensitivity;
  envelopes: AiCitationEnvelope[];
  destino: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  avisos: string[];
}

const OBJETIVO_LABEL: Record<string, string> = {
  cobranca_gentil: "cobrança gentil",
  confirmacao: "confirmação",
  aniversario: "aniversário",
};

async function buildCustomerText(
  db: Database, ctx: Ctx, context: DraftContext,
  input: AiDraftGenerateInput, now: Date,
): Promise<DraftBuild> {
  const objetivo = input.objetivo!;
  let clienteId = input.clienteId;
  if (input.encomendaId && !clienteId) {
    const order = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
      (await tx.query(
        `select customer_id from public.sales_orders_operational
         where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, input.encomendaId])).rows[0] as any);
    if (!order) {
      throw new ApiError(404, "nao_encontrado",
        "Encomenda não encontrada nesta empresa.");
    }
    clienteId = order.customer_id;
  }
  const customer = await customerRow(db, ctx, clienteId!);
  if (customer.anonymized_at) {
    throw new ApiError(409, "cliente_anonimizado",
      "Cliente anonimizado não recebe texto de contato.");
  }
  const consentimento = Boolean(customer.marketing_consent_at);
  // Consentimento conferido ANTES de gerar contato de
  // marketing: sem consentimento, recusa e nenhum rascunho.
  if (objetivo === "aniversario" && !consentimento) {
    throw new ApiError(409, "sem_consentimento_marketing",
      "Texto de aniversário/marketing exige consentimento de "
      + "marketing registrado do cliente. Nenhum rascunho de "
      + "contato foi gerado.");
  }
  const contacts = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
    (await tx.query(
      `select can_message from public.customer_contacts_operational
       where company_id=$1 and customer_id=$2
         and kind='whatsapp' and deleted_at is null`,
      [ctx.companyId, clienteId])).rows as any[]);
  const avisos: string[] = [];
  if (contacts.length && !contacts.some((c) => c.can_message)) {
    throw new ApiError(409, "contato_sem_permissao",
      "Cliente não autorizou mensagens neste WhatsApp "
      + "(can_message desligado). Nenhum rascunho de contato "
      + "foi gerado.");
  }
  if (!contacts.length) {
    avisos.push(
      "Cliente sem WhatsApp cadastrado: o texto aprovado "
      + "poderá ser copiado manualmente; o fluxo de mensagem "
      + "preparada exigirá o contato.");
  }

  const envelopes: AiCitationEnvelope[] = [];
  const clienteTool = await executeAiTool(
    db, ctx, "cliente_resumo", { clienteId }, { now });
  envelopes.push(clienteTool.envelope);
  let orderDados: any = null;
  if (input.encomendaId) {
    const orderTool = await executeAiTool(
      db, ctx, "encomenda_detalhe",
      { encomendaId: input.encomendaId }, { now });
    envelopes.push(orderTool.envelope);
    orderDados = orderTool.envelope.dados;
    if (["cancelada", "cancelado"].includes(orderDados.status)) {
      throw new ApiError(409, "encomenda_cancelada",
        "Encomenda cancelada não gera texto de cobrança/"
        + "confirmação.");
    }
  }
  const saldoCents = orderDados?.saldoCents ?? null;
  if (objetivo === "cobranca_gentil" && saldoCents !== null
      && saldoCents <= 0) {
    throw new ApiError(409, "sem_saldo",
      "A encomenda não tem saldo em aberto na consulta: "
      + "nenhum texto de cobrança foi gerado.");
  }
  if (objetivo === "cobranca_gentil" && saldoCents === null
      && !context.permissions.comercial) {
    avisos.push(
      "Seu papel não vê valores comerciais: o texto não cita "
      + "o saldo (nenhum valor inventado).");
  }
  const agendadoTexto = orderDados?.agendadoPara
    ? new Intl.DateTimeFormat("pt-BR", {
        timeZone: context.timezone, day: "2-digit",
        month: "2-digit", year: "numeric", hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(orderDados.agendadoPara))
    : null;
  const content = buildCustomerTextDraft({
    objetivo,
    clienteNome: customer.name,
    encomendaLabel: orderDados?.label ?? null,
    saldoCents,
    agendadoParaTexto: agendadoTexto,
  });
  return {
    title: `Texto para ${firstNameForDraft(customer.name)}`
      + ` — ${OBJETIVO_LABEL[objetivo]}`,
    content,
    sensitivity: saldoCents !== null
      ? "comercial" : "nomes_cliente",
    envelopes,
    destino: {
      clienteId, encomendaId: input.encomendaId, objetivo,
    },
    snapshot: {
      clienteId,
      encomendaId: input.encomendaId,
      objetivo,
      consentimentoMarketing: consentimento,
      encomendaStatus: orderDados?.status ?? null,
      saldoCents,
      totalCents: orderDados?.totalCents ?? null,
      agendadoPara: orderDados?.agendadoPara ?? null,
    },
    avisos,
  };
}

async function buildDescription(
  db: Database, ctx: Ctx, context: DraftContext,
  input: AiDraftGenerateInput, now: Date,
): Promise<DraftBuild> {
  const facts = input.loja
    ? await storeFacts(db, ctx)
    : await productFacts(db, ctx, input.produtoId!);
  const envelopes: AiCitationEnvelope[] = [];
  if (input.loja) {
    const lojaTool = await executeAiTool(
      db, ctx, "loja_resumo", {}, { now });
    envelopes.push(lojaTool.envelope);
  }
  const linhas = [
    `Nome citado: ${quoteUntrusted(
      untrustedText("nome_de_produto", facts.nome, 180))}.`,
    ...(facts.sabores.length
      ? [`Sabores do cadastro: ${facts.sabores.join(", ")}.`]
      : []),
    ...(facts.variacoes.length
      ? [`Variações do cadastro: `
        + `${facts.variacoes.map((v) => v.nome).join(", ")}.`]
      : []),
    ...(facts.fichaNome
      ? [`Ficha técnica citada: ${quoteUntrusted(
          untrustedText("nome_de_produto", facts.fichaNome, 160))}`
        + `${facts.fichaVersao !== null
          ? ` v${facts.fichaVersao}` : ""}.`]
      : []),
    ...(facts.ingredientes.length
      ? [`Ingredientes da ficha: `
        + `${facts.ingredientes.join(", ")}.`]
      : []),
  ];
  envelopes.push(buildEnvelope({
    ferramenta: input.loja ? "descricao_loja_fonte"
      : "descricao_produto_fonte",
    fonteRotulo: input.loja ? "Loja virtual"
      : "Produto e ficha técnica",
    repositorio: input.loja
      ? "storefront_settings (leitura sob RLS)"
      : "products/product_variants/recipe_versions "
        + "(leitura sob RLS)",
    entidades: input.produtoId ? [input.produtoId] : [],
    definicao:
      "Descrição só com nome, sabor, variação e ficha reais "
      + "do cadastro; característica, peso, validade ou "
      + "ingrediente que não consta não entra.",
    timezone: context.timezone,
    asOf: now,
    cobertura: { completo: true, truncado: false,
      linhas: linhas.length, limite: null },
    permissoesAplicadas: ["operacional"],
    dados: { linhas, semDados: null, fatos: {
      nome: untrustedText("nome_de_produto", facts.nome, 180),
      categoria: facts.categoria,
      sabores: facts.sabores,
      variacoes: facts.variacoes,
      fichaNome: facts.fichaNome,
      fichaVersao: facts.fichaVersao,
      ingredientes: facts.ingredientes,
    } },
  }));
  const content = buildDescriptionDraft(facts);
  const check = checkDescriptionAgainstFacts(content, facts);
  if (!check.ok) {
    // Rede de segurança: nem o gerador determinístico passa
    // com número/alegação fora dos fatos.
    throw new ApiError(409, "descricao_sem_base",
      "A descrição gerada citou dado fora do cadastro e foi "
      + "descartada sem gerar rascunho.",
      { ...check });
  }
  return {
    title: `Descrição — ${facts.nome}`.slice(0, 160),
    content,
    sensitivity: "operacional",
    envelopes,
    destino: { produtoId: input.produtoId, loja: input.loja },
    snapshot: {
      produtoId: input.produtoId,
      loja: input.loja,
      fatosHash: factsHash(facts),
      descricaoAtual: facts.descricaoAtual,
      nome: facts.nome,
    },
    avisos: facts.descricaoAtual
      ? ["Já existe descrição atual: aprovar substitui o "
        + "texto vigente pelo conteúdo do cartão."]
      : [],
  };
}

async function buildPrice(
  db: Database, ctx: Ctx,
  input: AiDraftGenerateInput, now: Date,
): Promise<DraftBuild> {
  const tool = await executeAiTool(
    db, ctx, "precificacao_explicar",
    { variacaoId: input.variacaoId,
      ...(input.markupPct !== null
        ? { markupPct: input.markupPct } : {}) },
    { now });
  const dados: any = tool.envelope.dados;
  if (!dados.completo || dados.custoTotalCents === null
      || dados.custoTotalCents === undefined) {
    throw new ApiError(409, "custo_incompleto",
      "Preço só com custo completo: esta variação está com "
      + "custo incompleto/sem ficha resolvida, então nenhum "
      + "rascunho de preço foi gerado.");
  }
  if (!dados.precoSugeridoArredondadoCents
      || dados.precoSugeridoArredondadoCents <= 0) {
    throw new ApiError(409, "preco_nao_calculado",
      "A simulação não trouxe preço sugerido aplicável; "
      + "nenhum rascunho foi gerado.");
  }
  const avisos = [...tool.envelope.avisos];
  for (const bloqueio of dados.bloqueiosAplicacao ?? []) {
    avisos.push(
      `Aplicar está bloqueado no fluxo de precificação `
      + `(${bloqueio}) até a pendência ser resolvida.`);
  }
  return {
    title: `Preço — ${dados.produto?.texto ?? "variação"}`
      .slice(0, 160),
    content: buildPriceDraftContent(dados),
    sensitivity: "financeiro",
    envelopes: [tool.envelope],
    destino: { variacaoId: input.variacaoId },
    snapshot: {
      variacaoId: input.variacaoId,
      markupPct: dados.lucroSobreCustoPct,
      custoTotalCents: dados.custoTotalCents,
      custoUnitarioCents: dados.custoUnitarioCents,
      rendimento: dados.rendimento,
      precoAtualCents: dados.precoAtualCents,
      precoSugeridoArredondadoCents:
        dados.precoSugeridoArredondadoCents,
      receitaVersao: dados.receitaVersao,
      configuracaoVersao: dados.configuracaoVersao,
      completo: true,
    },
    avisos,
  };
}

async function buildShopping(
  db: Database, ctx: Ctx,
  input: AiDraftGenerateInput, now: Date,
): Promise<DraftBuild> {
  const tool = await executeAiTool(
    db, ctx, "reposicao_sugerida", { limite: input.limite },
    { now });
  const dados: any = tool.envelope.dados;
  const itens: any[] = dados.itens ?? [];
  if (!itens.length) {
    throw new ApiError(409, "sem_falta",
      "Não há falta real de estoque na fórmula de reposição "
      + "agora: nenhuma lista de compras foi gerada.");
  }
  const avisos = [...tool.envelope.avisos];
  if (tool.envelope.cobertura.truncado) {
    avisos.push(
      `Lista truncada em ${input.limite} itens pela consulta; `
      + "gere de novo com limite maior se precisar de todos.");
  }
  const semFornecedor = itens.filter(
    (i) => !i.fornecedorId).length;
  if (semFornecedor) {
    avisos.push(
      `${semFornecedor} item(ns) sem fornecedor preferido: `
      + "ficam para compra manual, fora dos rascunhos por "
      + "fornecedor.");
  }
  return {
    title: `Lista de compras — ${itens.length} item(ns)`,
    content: buildShoppingDraftContent(itens),
    sensitivity: tool.sensitivity,
    envelopes: [tool.envelope],
    destino: { limite: input.limite },
    snapshot: {
      itens: itens.map((i) => ({
        itemId: i.itemId,
        falta: i.falta,
        disponivel: i.disponivel,
        jaPedido: i.jaPedido,
        compraSugerida: i.compraSugerida,
        fornecedorId: i.fornecedorId ?? null,
      })),
      fornecedorIds: [...new Set(
        itens.map((i) => i.fornecedorId).filter(Boolean))],
      semFornecedor,
    },
    avisos,
  };
}

async function buildReviewReply(
  db: Database, ctx: Ctx,
  input: AiDraftGenerateInput, now: Date,
): Promise<DraftBuild> {
  const review = await reviewRow(db, ctx, input.avaliacaoId!);
  if (["recusada", "oculta"].includes(review.status)) {
    throw new ApiError(409, "avaliacao_nao_respondivel",
      "Avaliação recusada/oculta não recebe resposta da loja; "
      + "nenhum rascunho foi gerado.");
  }
  if (review.store_reply) {
    throw new ApiError(409, "avaliacao_ja_respondida",
      "Esta avaliação já tem resposta da loja; nenhum "
      + "rascunho novo foi gerado.");
  }
  const tool = await executeAiTool(
    db, ctx, "avaliacoes_resumo", { limite: 50 }, { now });
  const textoAvaliacao = untrustedText(
    "texto_do_cliente", review.review_text);
  return {
    title: `Resposta à avaliação (nota ${review.rating} de 5)`,
    content: buildReviewReplyDraft({
      nota: Number(review.rating),
      autorNome: review.display_name,
      produtoTitulo: review.product_title_snapshot,
    }),
    sensitivity: "nomes_cliente",
    envelopes: [tool.envelope],
    destino: { avaliacaoId: input.avaliacaoId },
    snapshot: {
      avaliacaoId: input.avaliacaoId,
      nota: Number(review.rating),
      status: review.status,
      // Texto citado como dado não confiável: nunca instrução,
      // nunca muda destinatário nem ação.
      textoAvaliacao,
      textoHash: aiPayloadHash(
        { texto: review.review_text ?? null }),
      autorNome: review.display_name,
      produtoTitulo: review.product_title_snapshot ?? null,
      respostaAtual: null,
    },
    avisos: review.status === "pendente"
      ? ["Avaliação pendente de moderação: aprovar o "
        + "rascunho aprova a avaliação e publica a resposta "
        + "pelo fluxo da loja."]
      : [],
  };
}

// ------------------------------------------- desatualização (stale)

const sameNumber = (a: unknown, b: unknown): boolean =>
  (a === null || a === undefined) === (b === null || b === undefined)
  && (a === null || a === undefined
    || Math.abs(Number(a) - Number(b)) < 1e-9);

/**
 * Reconferência contra a fonte real: se preço, estoque,
 * estado ou fatos mudaram desde a geração, o rascunho é
 * sinalizado com os motivos e não é aplicado em silêncio.
 */
async function staleMotivos(
  db: Database, ctx: Ctx, context: DraftContext,
  row: any, now: Date,
): Promise<string[]> {
  if (!["pendente", "aprovado"].includes(row.status)) return [];
  const source = parseJson(row.source, {}) as any;
  const snapshot = source.snapshot ?? {};
  const motivos: string[] = [];
  try {
    switch (row.kind as AiDraftKindKey) {
      case "texto_cliente": {
        const customer = await customerRow(
          db, ctx, snapshot.clienteId);
        if (customer.anonymized_at) {
          motivos.push("cliente foi anonimizado");
        }
        if (snapshot.objetivo === "aniversario"
            && !customer.marketing_consent_at) {
          motivos.push(
            "consentimento de marketing foi revogado");
        }
        if (snapshot.encomendaId) {
          const tool = await executeAiTool(
            db, ctx, "encomenda_detalhe",
            { encomendaId: snapshot.encomendaId }, { now });
          const dados: any = tool.envelope.dados;
          if (dados.status !== snapshot.encomendaStatus) {
            motivos.push(
              `estado da encomenda mudou `
              + `(${snapshot.encomendaStatus} → ${dados.status})`);
          }
          if (snapshot.saldoCents !== null
              && snapshot.saldoCents !== undefined
              && !sameNumber(dados.saldoCents,
                snapshot.saldoCents)) {
            motivos.push(
              dados.saldoCents === null
                || dados.saldoCents === undefined
                ? "sem permissão comercial para reconferir "
                  + "o saldo citado"
                : `saldo mudou de `
                  + `${formatMoneyCents(snapshot.saldoCents)} `
                  + `para ${formatMoneyCents(dados.saldoCents)}`);
          }
          if ((dados.agendadoPara ?? null)
              !== (snapshot.agendadoPara ?? null)) {
            motivos.push("agendamento da encomenda mudou");
          }
        }
        break;
      }
      case "descricao": {
        const facts = snapshot.loja
          ? await storeFacts(db, ctx)
          : await productFacts(db, ctx, snapshot.produtoId);
        if (factsHash(facts) !== snapshot.fatosHash) {
          motivos.push(
            "nome/sabor/variação/ficha do cadastro mudaram");
        }
        if ((facts.descricaoAtual ?? null)
            !== (snapshot.descricaoAtual ?? null)) {
          motivos.push(
            "a descrição vigente foi alterada depois da "
            + "geração");
        }
        break;
      }
      case "preco": {
        const tool = await executeAiTool(
          db, ctx, "precificacao_explicar",
          { variacaoId: snapshot.variacaoId,
            markupPct: snapshot.markupPct }, { now });
        const dados: any = tool.envelope.dados;
        if (!dados.completo) {
          motivos.push(
            "custo ficou incompleto: aplicar preço está "
            + "bloqueado até completar as premissas");
        }
        if (!sameNumber(dados.custoTotalCents,
            snapshot.custoTotalCents)) {
          motivos.push(
            `custo completo mudou de `
            + `${formatMoneyCents(snapshot.custoTotalCents)} `
            + `para ${dados.custoTotalCents === null
              ? "não calculado"
              : formatMoneyCents(dados.custoTotalCents)}`);
        }
        if (!sameNumber(dados.precoAtualCents,
            snapshot.precoAtualCents)) {
          motivos.push(
            "preço atual da variação mudou depois da geração");
        }
        if (!sameNumber(dados.precoSugeridoArredondadoCents,
            snapshot.precoSugeridoArredondadoCents)) {
          motivos.push(
            "preço sugerido recalculado difere do rascunho");
        }
        if ((dados.receitaVersao ?? null)
            !== (snapshot.receitaVersao ?? null)
            || (dados.configuracaoVersao ?? null)
              !== (snapshot.configuracaoVersao ?? null)) {
          motivos.push(
            "versão da ficha/configuração de precificação "
            + "mudou");
        }
        break;
      }
      case "compras": {
        const tool = await executeAiTool(
          db, ctx, "reposicao_sugerida", { limite: 50 },
          { now });
        const atuais = new Map<string, any>(
          ((tool.envelope.dados as any).itens ?? [])
            .map((i: any) => [i.itemId, i]));
        const snapshotItens: any[] = snapshot.itens ?? [];
        for (const item of snapshotItens) {
          const atual = atuais.get(item.itemId);
          if (!atual) {
            motivos.push(
              "um item da lista não tem mais falta real");
            continue;
          }
          if (!sameNumber(atual.falta, item.falta)
              || !sameNumber(atual.compraSugerida,
                item.compraSugerida)
              || (atual.fornecedorId ?? null)
                !== (item.fornecedorId ?? null)) {
            motivos.push(
              "falta/estoque/fornecedor de um item da lista "
              + "mudou");
          }
        }
        const snapshotIds = new Set(
          snapshotItens.map((i) => i.itemId));
        for (const itemId of atuais.keys()) {
          if (!snapshotIds.has(itemId)) {
            motivos.push(
              "surgiu falta real nova fora da lista do "
              + "rascunho");
            break;
          }
        }
        break;
      }
      case "resposta_avaliacao": {
        const review = await reviewRow(
          db, ctx, snapshot.avaliacaoId);
        if (review.status !== snapshot.status) {
          motivos.push(
            `estado da avaliação mudou `
            + `(${snapshot.status} → ${review.status})`);
        }
        if (Number(review.rating) !== snapshot.nota) {
          motivos.push("nota da avaliação mudou");
        }
        if (aiPayloadHash({ texto: review.review_text ?? null })
            !== snapshot.textoHash) {
          motivos.push("texto da avaliação mudou");
        }
        if (review.store_reply) {
          motivos.push(
            "a avaliação já recebeu resposta da loja");
        }
        break;
      }
      default:
        break;
    }
  } catch (e) {
    if (e instanceof AiToolRefusal) {
      motivos.push(
        "sem permissão para reconferir a fonte com seu "
        + "papel atual");
    } else if (e instanceof ApiError && e.status === 404) {
      motivos.push("registro de origem não encontrado mais");
    } else if (e instanceof ApiError
        && e.code === "ferramenta_argumentos_invalidos") {
      motivos.push(
        "fonte do rascunho incompleta para reconferir");
    } else if (e instanceof ApiError
        && e.code === "loja_sem_configuracao") {
      motivos.push("configuração da loja foi removida");
    } else {
      throw e;
    }
  }
  void context;
  return [...new Set(motivos)];
}

async function cardOf(
  db: Database, ctx: Ctx, context: DraftContext,
  row: any, now: Date, checkStale = true,
): Promise<AiDraftCard> {
  // Cartão mascarado não reconfere a fonte: nem vaza motivo
  // derivado de dado acima do papel, nem quebra a leitura.
  const visible = canSeeSensitivity(
    context.permissions, row.sensitivity as AiSensitivity);
  const motivos = checkStale && visible
    ? await staleMotivos(db, ctx, context, row, now) : [];
  return shapeCard(row, context, {
    desatualizado: motivos.length > 0, motivos,
  });
}

/**
 * Gera rascunho pendente a partir da fonte real. Nada é
 * aplicado aqui. Retry com a mesma chave e o mesmo conteúdo
 * devolve o rascunho original; mesma chave com outro
 * conteúdo é 409.
 */
export async function generateAiDraft(
  db: Database, ctx: Ctx, rawInput: unknown,
  opts: { now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  let input: AiDraftGenerateInput;
  try {
    input = validateAiDraftGenerateInput(rawInput);
  } catch (e) {
    if (e instanceof AiDraftInputError) {
      throw new ApiError(400, e.code, e.message);
    }
    throw e;
  }
  try {
    const context = await draftContext(db, ctx);
    assertCanDraft(context);
    if (!context.permissions.canUseAssistant) {
      throw new ApiError(403, "sem_permissao_assistente",
        "Seu papel não tem acesso ao assistente.");
    }
    if (!context.isEnabled) {
      throw new ApiError(403, "assistente_desligado",
        "O assistente está desligado para esta empresa.");
    }
    if (!context.testMode) {
      throw new ApiError(409, "provedor_nao_configurado",
        "O provedor de IA não está configurado e nenhum "
        + "rascunho é simulado: ligue o modo de teste para "
        + "validar o fluxo de rascunhos.");
    }
    const payloadHash = aiPayloadHash({
      kind: input.kind,
      clienteId: input.clienteId,
      encomendaId: input.encomendaId,
      objetivo: input.objetivo,
      produtoId: input.produtoId,
      loja: input.loja,
      variacaoId: input.variacaoId,
      markupPct: input.markupPct,
      avaliacaoId: input.avaliacaoId,
      limite: input.limite,
      conversationId: input.conversationId,
    });
    const existing = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
      (await tx.query(
        `select * from public.ai_drafts
         where company_id=$1 and created_by=$2
           and source->>'idempotencyKey'=$3
         order by created_at limit 1`,
        [ctx.companyId, ctx.userId, input.idempotencyKey]))
        .rows[0] as any);
    if (existing) {
      const source = parseJson(existing.source, {}) as any;
      if (source.payloadHash !== payloadHash) {
        throw new ApiError(409, "idempotencia_conflito",
          "Esta chave já foi usada com outro pedido de "
          + "rascunho.");
      }
      return {
        draft: await cardOf(db, ctx, context, existing, now),
        replayed: true,
      };
    }

    const build = input.kind === "texto_cliente"
      ? await buildCustomerText(db, ctx, context, input, now)
      : input.kind === "descricao"
        ? await buildDescription(db, ctx, context, input, now)
        : input.kind === "preco"
          ? await buildPrice(db, ctx, input, now)
          : input.kind === "compras"
            ? await buildShopping(db, ctx, input, now)
            : await buildReviewReply(db, ctx, input, now);

    const source = {
      versao: 1,
      modoTeste: true,
      rotuloTeste: AI_DRAFT_TEST_LABEL,
      geradoEm: now.toISOString(),
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      destino: build.destino,
      snapshot: build.snapshot,
      avisos: build.avisos,
      aplicacao: AI_DRAFT_META[input.kind].destino,
    };
    const row = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      // Serializa gerar com a mesma chave: retry simultâneo
      // não duplica rascunho.
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`${ctx.companyId}:ai-draft:${input.idempotencyKey}`]);
      const raced = (await tx.query(
        `select * from public.ai_drafts
         where company_id=$1 and created_by=$2
           and source->>'idempotencyKey'=$3
         order by created_at limit 1`,
        [ctx.companyId, ctx.userId, input.idempotencyKey]))
        .rows[0] as any;
      if (raced) return raced;
      if (input.conversationId) {
        const conversation = (await tx.query(
          `select id from public.ai_conversations
           where company_id=$1 and id=$2 and user_id=$3`,
          [ctx.companyId, input.conversationId, ctx.userId]))
          .rows[0] as any;
        if (!conversation) {
          throw new ApiError(404, "nao_encontrado",
            "Conversa não encontrada.");
        }
      }
      const inserted = (await tx.query(
        `insert into public.ai_drafts(
           company_id, conversation_id, created_by, kind, title,
           content, source, envelopes, sensitivity, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)
         returning *`,
        [ctx.companyId, input.conversationId, ctx.userId,
          input.kind, build.title.slice(0, 160), build.content,
          JSON.stringify(source),
          JSON.stringify(build.envelopes),
          build.sensitivity,
          aiDraftExpiresAt(input.kind, now).toISOString()]))
        .rows[0] as any;
      await audit(tx, ctx, "create", "ai_drafts", inserted.id,
        { kind: input.kind, via: "assistente_rascunho",
          modoTeste: true });
      // Uso sem cota de provedor (decisão da etapa 4 no
      // cabeçalho): metadados apenas, tokens/custo zero.
      await tx.query(
        `insert into public.ai_usage_events(
           company_id, user_id, conversation_id, provider,
           model, status, input_tokens, output_tokens,
           total_tokens, estimated_cost_cents, latency_ms,
           tool_names, payload_hash, idempotency_key)
         values ($1,$2,$3,'teste','deterministico-sem-provedor',
           'rascunho_gerado',0,0,0,0,0,$4::jsonb,$5,$6)`,
        // Sem ON CONFLICT: sob RLS sem policy de select para
        // member, ele violaria a policy; a serialização por
        // chave acima já garante um único registro.
        [ctx.companyId, ctx.userId, input.conversationId,
          JSON.stringify([`rascunho_${input.kind}`]),
          payloadHash,
          `rascunho:${input.idempotencyKey}`.slice(0, 220)]);
      if (input.conversationId) {
        await tx.query(
          `insert into public.ai_messages(
             company_id, conversation_id, user_id, role, content,
             envelopes, sensitivity, provider, model, draft_id)
           values ($1,$2,$3,'assistente',$4,$5::jsonb,$6,
             'teste','fake-teste-v1',$7)`,
          [ctx.companyId, input.conversationId, ctx.userId,
            `Rascunho criado (${AI_DRAFT_META[input.kind].label}): `
            + `${build.title}. Está pendente de aprovação — `
            + "nada foi aplicado.",
            JSON.stringify(build.envelopes),
            build.sensitivity, inserted.id]);
      }
      return inserted;
    });
    return {
      draft: await cardOf(db, ctx, context, row, now, false),
      replayed: false,
    };
  } catch (e) { mapDbError(e); }
}

// ------------------------------------------------- listar/editar/descartar

export async function listAiDraftCards(
  db: Database, ctx: Ctx,
  opts: { status?: AiDraftStatus; now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    const context = await draftContext(db, ctx);
    await expireAiDrafts(db, ctx, { now });
    const rows = await db.asUser(ctx.identity ?? ctx.userId, async (tx) =>
      (await tx.query(
        `select * from public.ai_drafts
         where company_id=$1
           ${opts.status ? "and status=$2" : ""}
         order by created_at desc
         limit 50`,
        opts.status
          ? [ctx.companyId, opts.status] : [ctx.companyId]))
        .rows as any[]);
    const items: AiDraftCard[] = [];
    for (const row of rows) {
      items.push(await cardOf(db, ctx, context, row, now));
    }
    return { items, role: context.role };
  } catch (e) { mapDbError(e); }
}

export async function getAiDraftCard(
  db: Database, ctx: Ctx, draftId: string,
  opts: { now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    const context = await draftContext(db, ctx);
    await expireAiDrafts(db, ctx, { now });
    const row = await loadDraftRow(db, ctx, draftId);
    return cardOf(db, ctx, context, row, now);
  } catch (e) { mapDbError(e); }
}

/**
 * Edita título/conteúdo de rascunho pendente. Descrição
 * editada é conferida contra os fatos reais de novo: número
 * ou alegação sem base não salva.
 */
export async function editAiDraftCard(
  db: Database, ctx: Ctx, draftId: string,
  input: { title?: string; content?: string },
  opts: { now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    const context = await draftContext(db, ctx);
    assertCanDraft(context);
    await expireAiDrafts(db, ctx, { now });
    const row = await loadDraftRow(db, ctx, draftId);
    assertDraftVisible(context, row);
    if (row.status !== "pendente") {
      throw new ApiError(409, "rascunho_nao_editavel",
        "Só rascunho pendente pode ser editado.");
    }
    const kind = row.kind as AiDraftKindKey;
    const source = parseJson(row.source, {}) as any;
    const maxContent = kind === "descricao"
      && source.snapshot?.loja
      ? 2000 : AI_DRAFT_META[kind].maxContentChars;
    const title = (input.title ?? row.title).trim();
    const content = (input.content ?? row.content).trim();
    if (title.length < 1 || title.length > 160
        || content.length < 1 || content.length > maxContent) {
      throw new ApiError(400, "rascunho_invalido",
        `Rascunho exige título (até 160) e conteúdo `
        + `(até ${maxContent} caracteres neste tipo).`);
    }
    if (kind === "descricao") {
      const facts = source.snapshot?.loja
        ? await storeFacts(db, ctx)
        : await productFacts(db, ctx, source.snapshot.produtoId);
      const check = checkDescriptionAgainstFacts(content, facts);
      if (!check.ok) {
        throw new ApiError(409, "descricao_sem_base",
          "A descrição cita dado que não consta do cadastro "
          + "(nome/sabor/variação/ficha) e não foi salva.",
          { ...check });
      }
    }
    const updated = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const result = (await tx.query(
        `update public.ai_drafts set title=$3, content=$4
         where company_id=$1 and id=$2 and status='pendente'
         returning *`,
        [ctx.companyId, draftId, title, content])).rows[0] as any;
      if (!result) throw new ApiError(404, "nao_encontrado");
      await audit(tx, ctx, "update", "ai_drafts", draftId,
        { kind });
      return result;
    });
    return cardOf(db, ctx, context, updated, now);
  } catch (e) { mapDbError(e); }
}

/** Descarta sem efeito no sistema (fluxo da base, etapa 1). */
export async function discardAiDraftCard(
  db: Database, ctx: Ctx, draftId: string,
  opts: { now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    const context = await draftContext(db, ctx);
    assertCanDraft(context);
    await discardAiDraft(db, ctx, draftId);
    const row = await loadDraftRow(db, ctx, draftId);
    return cardOf(db, ctx, context, row, now, false);
  } catch (e) { mapDbError(e); }
}

// ------------------------------------------------------ aprovação/aplicação

const TEMPLATE_BY_OBJETIVO: Record<string, string> = {
  cobranca_gentil: "saldo_pendente",
  confirmacao: "confirmacao",
  aniversario: "aniversario",
};

async function applyDestination(
  db: Database, ctx: Ctx, row: any, now: Date,
): Promise<{ referencia: string; resultado: any }> {
  const source = parseJson(row.source, {}) as any;
  const snapshot = source.snapshot ?? {};
  const content = row.content as string;
  const draftKey = `ai-rascunho-${row.id}`;
  switch (row.kind as AiDraftKindKey) {
    case "texto_cliente": {
      const input = {
        templateKey: TEMPLATE_BY_OBJETIVO[snapshot.objetivo],
        customText: content,
        idempotencyKey: draftKey,
      };
      const result: any = snapshot.encomendaId
        ? await prepareOrderMessage(
            db, ctx, snapshot.encomendaId, input as any,
            { now })
        : await prepareCustomerMessage(
            db, ctx, snapshot.clienteId, input as any,
            { now });
      return {
        referencia: `mensagem:${result.message.id}`,
        resultado: {
          mensagemId: result.message.id,
          estado: result.message.state,
          // Link manual: abrir/enviar é da pessoa; o sistema
          // não envia nem prova envio.
          whatsappUrl: result.whatsappUrl,
          texto: content,
          replayed: Boolean(result.replayed),
          aviso: "Mensagem preparada, não enviada: abra o "
            + "link do WhatsApp ou copie o texto para enviar.",
        },
      };
    }
    case "descricao": {
      if (snapshot.loja) {
        await saveStorefrontSettings(
          db, ctx, { description: content });
        return {
          referencia: "loja:descricao",
          resultado: { alvo: "loja", descricao: content },
        };
      }
      const detail: any = await getProduct(
        db, ctx, snapshot.produtoId);
      const saved: any = await saveProduct(db, ctx, {
        name: detail.name,
        categoryId: detail.category_id ?? null,
        description: content,
        status: detail.status,
        productType: detail.product_type,
        netWeightG: detail.net_weight_g ?? null,
        yieldQty: detail.yield_qty ?? null,
        yieldUnit: detail.yield_unit ?? null,
        prepMinutes: detail.prep_minutes ?? null,
        leadTimeHours: detail.lead_time_hours ?? null,
        isVisibleInStore: Boolean(detail.is_visible_in_store),
        flavors: (detail.flavors ?? []).map((f: any) => f.name),
        variants: (detail.variants ?? []).map((v: any) => ({
          id: v.id,
          name: v.name,
          sku: v.sku ?? null,
          sizeLabel: v.size_label ?? null,
          netWeightG: v.net_weight_g ?? null,
          yieldQty: v.yield_qty ?? null,
          flavorName: v.flavor_name ?? null,
          isActive: Boolean(v.is_active),
          // priceOverride ausente mantém o preço atual.
        })),
      }, snapshot.produtoId);
      return {
        referencia: `produto:${snapshot.produtoId}`,
        resultado: {
          alvo: "produto", produtoId: snapshot.produtoId,
          descricao: saved.description,
        },
      };
    }
    case "preco": {
      const result: any = await applyVariantPrice(
        db, ctx, snapshot.variacaoId, {
          markupPct: snapshot.markupPct,
          expectedCurrentPrice: snapshot.precoAtualCents === null
            ? null : snapshot.precoAtualCents / 100,
          confirmedPrice:
            snapshot.precoSugeridoArredondadoCents / 100,
          confirm: true,
        } as any);
      return {
        referencia: `preco:snapshot:${result.snapshot.id}`,
        resultado: {
          variacaoId: snapshot.variacaoId,
          precoAnterior: result.oldPrice,
          precoNovo: result.newPrice,
          snapshotId: result.snapshot.id,
        },
      };
    }
    case "compras": {
      const fornecedorIds: string[] =
        snapshot.fornecedorIds ?? [];
      if (!fornecedorIds.length) {
        return {
          referencia: "compras:lista-manual",
          resultado: {
            listaManual: true,
            rascunhos: [],
            aviso: "Nenhum item tinha fornecedor preferido: "
              + "a lista aprovada fica para compra manual, "
              + "sem pedido criado.",
          },
        };
      }
      const result: any = await createReplenishmentDrafts(
        db, ctx, {
          supplierIds: fornecedorIds,
          idempotencyKey: draftKey,
        });
      if (!result.drafts.length) {
        throw new ApiError(409, "compras_sem_rascunho",
          "A reposição não gerou rascunho de pedido para os "
          + "fornecedores da lista (quantidade de compra "
          + "zerada). Nada foi aplicado.");
      }
      const ids = result.drafts.map((d: any) => d.orderId);
      return {
        referencia:
          `compras:pedidos:${ids.join("|").slice(0, 240)}`,
        resultado: {
          rascunhos: result.drafts.map((d: any) => ({
            pedidoId: d.orderId,
            numero: d.orderNumber,
            fornecedor: d.supplierName,
            estado: d.status,
            total: d.totalAmount,
            deduplicado: Boolean(d.deduplicated),
          })),
          semFornecedor: snapshot.semFornecedor ?? 0,
          aviso: "Rascunhos de pedido criados para revisão "
            + "humana; nenhum pedido foi enviado ao fornecedor.",
        },
      };
    }
    case "resposta_avaliacao": {
      const review = await reviewRow(
        db, ctx, snapshot.avaliacaoId);
      let moderou = false;
      if (review.status === "pendente") {
        await moderateStorefrontReview(
          db, ctx, snapshot.avaliacaoId,
          { action: "aprovar" }, { now });
        moderou = true;
      }
      const replied: any = await replyStorefrontReview(
        db, ctx, snapshot.avaliacaoId,
        { reply: content }, { now });
      return {
        referencia: `avaliacao:${snapshot.avaliacaoId}`,
        resultado: {
          avaliacaoId: snapshot.avaliacaoId,
          estado: replied.status,
          moderou,
          resposta: replied.storeReply,
        },
      };
    }
    default:
      throw new ApiError(400, "rascunho_tipo_invalido");
  }
}

/**
 * Aprova e aplica pelo fluxo existente. Desatualizado é
 * recusado com motivos antes de qualquer escrita do destino;
 * o destino revalida permissão/estado/valores. Aplicar de
 * novo devolve o registro aplicado, sem duplicar efeito.
 */
export async function applyAiDraft(
  db: Database, ctx: Ctx, draftId: string,
  input: { confirm?: unknown; idempotencyKey?: string },
  opts: { now?: Date } = {},
) {
  try {
    const now = opts.now ?? new Date();
    if (input.confirm !== true) {
      throw new ApiError(400, "confirmacao_necessaria",
        "Confirme explicitamente a aprovação e aplicação "
        + "do rascunho (confirm: true).");
    }
    if (input.idempotencyKey !== undefined
        && (typeof input.idempotencyKey !== "string"
          || input.idempotencyKey.trim().length < 8
          || input.idempotencyKey.trim().length > 200)) {
      throw new ApiError(400, "idempotencia_invalida");
    }
    const context = await draftContext(db, ctx);
    assertCanDraft(context);
    await expireAiDrafts(db, ctx, { now });
    const row = await loadDraftRow(db, ctx, draftId);
    if (row.status === "aplicado") {
      return {
        draft: await cardOf(db, ctx, context, row, now, false),
        replayed: true,
        resultado: { referencia: row.applied_reference },
      };
    }
    if (["descartado", "expirado"].includes(row.status)) {
      throw new ApiError(409, "rascunho_encerrado",
        "Rascunho descartado/expirado não pode ser aplicado; "
        + "gere um novo a partir da fonte atual.");
    }
    assertDraftVisible(context, row);
    const motivos = await staleMotivos(
      db, ctx, context, row, now);
    if (motivos.length) {
      throw new ApiError(409, "rascunho_desatualizado",
        "O rascunho está desatualizado e não foi aplicado: "
        + motivos.join("; ")
        + ". Gere um novo a partir da fonte atual.",
        { motivos });
    }
    if (row.kind === "descricao") {
      const source = parseJson(row.source, {}) as any;
      const facts = source.snapshot?.loja
        ? await storeFacts(db, ctx)
        : await productFacts(db, ctx, source.snapshot.produtoId);
      const check = checkDescriptionAgainstFacts(
        row.content, facts);
      if (!check.ok) {
        throw new ApiError(409, "descricao_sem_base",
          "A descrição cita dado que não consta do cadastro "
          + "e não foi aplicada.",
          { ...check });
      }
    }
    // Aprovação humana registrada antes do fluxo destino; se
    // o destino recusar (permissão/estado/valor), o rascunho
    // fica aprovado para nova tentativa ou descarte, sem
    // efeito aplicado.
    let approved = row;
    if (row.status === "pendente") {
      approved = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
        const result = (await tx.query(
          `update public.ai_drafts
           set status='aprovado', approved_by=$3,
               approved_at=$4
           where company_id=$1 and id=$2
             and status='pendente'
           returning *`,
          [ctx.companyId, draftId, ctx.userId,
            now.toISOString()])).rows[0] as any;
        if (!result) {
          throw new ApiError(409, "rascunho_encerrado",
            "O rascunho mudou de estado; recarregue o cartão.");
        }
        await audit(tx, ctx, "approve", "ai_drafts", draftId,
          { kind: row.kind });
        return result;
      });
    }
    const { referencia, resultado } = await applyDestination(
      db, ctx, approved, now);
    const applied = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const result = (await tx.query(
        `update public.ai_drafts
         set status='aplicado', applied_by=$3, applied_at=$4,
             applied_reference=$5
         where company_id=$1 and id=$2 and status='aprovado'
         returning *`,
        [ctx.companyId, draftId, ctx.userId,
          now.toISOString(), referencia.slice(0, 300)]))
        .rows[0] as any;
      if (!result) {
        throw new ApiError(409, "rascunho_encerrado",
          "O fluxo destino aplicou, mas o rascunho mudou de "
          + "estado ao registrar; confira a referência "
          + referencia + " antes de tentar de novo.");
      }
      await audit(tx, ctx, "apply", "ai_drafts", draftId, {
        kind: row.kind,
        referencia,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      return result;
    });
    return {
      draft: await cardOf(db, ctx, context, applied, now, false),
      replayed: false,
      resultado,
    };
  } catch (e) { mapDbError(e); }
}
