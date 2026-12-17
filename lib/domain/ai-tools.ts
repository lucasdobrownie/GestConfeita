/**
 * Catálogo fechado de ferramentas de consulta do assistente
 * (Fase 10, etapa 2; plano fase10 §2.2, §3.1, §3.3, §3.4).
 *
 * O modelo só pode pedir estas consultas, com entrada validada
 * aqui (schema estrito: sem company_id/usuário/papel, período
 * com teto, limite com teto, UUID conferido depois dentro da
 * empresa). Não há SQL livre nem caminho administrativo.
 *
 * Cada ferramenta declara a sensibilidade mínima para ser
 * anunciada ao modelo; campos mais sensíveis que a base só
 * entram no envelope se a permissão efetiva permitir
 * (inferência indireta é vazamento: agregado monetário não vai
 * para quem não pode ver comercial/financeiro).
 *
 * Texto livre vindo de dado (avaliação, observação, nome de
 * produto/cliente) é sempre dado não confiável: delimitado,
 * rotulado por origem e com teto de tamanho — nunca instrução.
 */
import {
  canSeeSensitivity,
  type AiPermissions, type AiSensitivity,
} from "@/lib/domain/ai-permissions";
import type { AiToolDeclaration } from "@/lib/domain/ai-provider";
import type { AiCitationEnvelope } from "@/lib/domain/ai-envelope";
import {
  AI_HELP_TOPIC_IDS, AI_HELP_VERSION,
} from "@/lib/domain/ai-help";

export const AI_TOOL_NAMES = [
  "painel_resumo",
  "relatorio_area",
  "financeiro_resumo",
  "contas_a_vencer",
  "precificacao_explicar",
  "precificacao_revisoes",
  "estoque_posicao",
  "estoque_alertas",
  "reposicao_sugerida",
  "producao_dia",
  "encomendas_filas",
  "encomenda_detalhe",
  "cliente_resumo",
  "loja_resumo",
  "avaliacoes_resumo",
  "ajuda_sistema",
] as const;
export type AiToolName = (typeof AI_TOOL_NAMES)[number];

export function isAiToolName(value: unknown): value is AiToolName {
  return typeof value === "string"
    && (AI_TOOL_NAMES as readonly string[]).includes(value);
}

/** Teto de chamadas de ferramenta por pergunta (loop do serviço). */
export const AI_MAX_TOOL_CALLS = 4;
/** Período máximo de uma consulta (mesmo teto do analytics). */
export const AI_MAX_PERIOD_DAYS = 366;
/** Limite padrão/teto de linhas devolvidas ao modelo. */
export const AI_DEFAULT_LIMIT = 20;
export const AI_MAX_LIMIT = 50;
/** Teto de caracteres de texto livre de dado no envelope. */
export const AI_UNTRUSTED_TEXT_MAX = 500;

export type AiPeriodKey = "hoje" | "7dias" | "mes" | "mes_anterior";
export const AI_PERIOD_KEYS: AiPeriodKey[] = [
  "hoje", "7dias", "mes", "mes_anterior",
];

export const AI_REPORT_AREAS = [
  "vendas", "produtos", "clientes", "producao", "estoque",
  "compras", "financeiro", "metas",
] as const;
export type AiReportArea = (typeof AI_REPORT_AREAS)[number];

/**
 * Áreas de relatório que a permissão alcança. Financeiro exige
 * financeiro; vendas/produtos/compras carregam valores
 * (comercial); clientes carrega nomes; produção/estoque/metas
 * são operacionais (metas monetárias já vêm mascaradas pela
 * fonte quando o papel não pode ver o valor).
 */
export function aiReportAreasFor(
  permissions: AiPermissions,
): AiReportArea[] {
  if (!permissions.operacional) return [];
  const areas: AiReportArea[] = ["producao", "estoque", "metas"];
  if (permissions.comercial) {
    areas.push("vendas", "produtos", "compras");
  }
  if (permissions.nomesCliente) areas.push("clientes");
  if (permissions.financeiro) areas.push("financeiro");
  return AI_REPORT_AREAS.filter((a) => areas.includes(a));
}

export interface AiToolDefinition {
  name: AiToolName;
  description: string;
  /** Sensibilidade mínima para a ferramenta ser anunciada. */
  sensitivity: AiSensitivity;
  /** Rótulo da linha de fonte exibida na tela. */
  fonteRotulo: string;
  /** Repositório/consulta de origem (auditoria). */
  repositorio: string;
  /** Definição/fórmula citável, montada pelo servidor. */
  definicao: string;
  /** Campos de entrada aceitos (schema estrito). */
  fields: readonly string[];
}

const PERIOD_FIELDS = ["periodo", "de", "ate"] as const;

export const AI_TOOL_CATALOG: Record<AiToolName, AiToolDefinition> = {
  painel_resumo: {
    name: "painel_resumo",
    description:
      "Resumo do painel do período: atenção, cartões principais "
      + "e metas, já filtrados pela permissão do solicitante.",
    sensitivity: "operacional",
    fonteRotulo: "Painel",
    repositorio: "getAnalyticsDashboard",
    definicao:
      "Cartões do analytics da Fase 8 no período e fuso da "
      + "empresa; comparativo só com janela equivalente e "
      + "percentual só com base anterior positiva. Valor que o "
      + "papel não pode ver é omitido, nunca zerado.",
    fields: PERIOD_FIELDS,
  },
  relatorio_area: {
    name: "relatorio_area",
    description:
      "Relatório de uma área (vendas, produtos, clientes, "
      + "produção, estoque, compras, financeiro ou metas) no "
      + "período, com cartões e tabelas resumidas.",
    sensitivity: "operacional",
    fonteRotulo: "Relatórios",
    repositorio: "getAnalyticsReport",
    definicao:
      "Relatório do analytics da Fase 8 por área, no período e "
      + "fuso da empresa, com fórmula/fonte/cobertura por "
      + "cartão e máscara por papel aplicada antes da consulta.",
    fields: ["area", ...PERIOD_FIELDS, "limite"],
  },
  financeiro_resumo: {
    name: "financeiro_resumo",
    description:
      "Financeiro do período: caixa × competência, faturamento, "
      + "custos, despesas, lucro, saldos e títulos abertos.",
    sensitivity: "financeiro",
    fonteRotulo: "Financeiro",
    repositorio: "getFinanceReport",
    definicao:
      "Caixa = baixas realizadas no período; competência = "
      + "faturamento/custos/despesas pela data de competência; "
      + "sinal sem entrega é adiantamento de cliente, fora de "
      + "faturamento e lucro até a entrega. Previsto não é "
      + "dinheiro em caixa.",
    fields: PERIOD_FIELDS,
  },
  contas_a_vencer: {
    name: "contas_a_vencer",
    description:
      "Títulos abertos a receber/pagar por faixa de vencimento "
      + "(atrasados, hoje, próximos dias), com saldo em aberto.",
    sensitivity: "financeiro",
    fonteRotulo: "Financeiro · contas a vencer",
    repositorio: "consulta fechada sobre financial_entries",
    definicao:
      "Saldo em aberto = valor do título menos baixas alocadas; "
      + "vencimento no fuso da empresa; título cancelado e "
      + "estimativa de recorrência não confirmada ficam fora.",
    fields: ["direcao", "dias", "limite"],
  },
  precificacao_explicar: {
    name: "precificacao_explicar",
    description:
      "Explica a precificação de uma variação: custo da ficha, "
      + "rendimento, custo unitário/completo, percentual de "
      + "lucro sobre o custo e preço sugerido.",
    sensitivity: "financeiro",
    fonteRotulo: "Precificação",
    repositorio: "simulateVariantPricing",
    definicao:
      "O percentual é lucro sobre o custo completo "
      + "(preço = custo × (1 + %)), nunca margem sobre a venda "
      + "sem rotular. Custo total, rendimento e custo unitário "
      + "são mostrados juntos; custo incompleto não gera "
      + "preço inventado.",
    fields: ["variacaoId", "markupPct"],
  },
  precificacao_revisoes: {
    name: "precificacao_revisoes",
    description:
      "Produtos abaixo do custo/da meta, sem preço, com custo "
      + "incompleto ou desatualizados, e revisões pendentes.",
    sensitivity: "financeiro",
    fonteRotulo: "Precificação · revisões",
    repositorio: "pricingReport/listPricingReviews",
    definicao:
      "Estados do relatório de precificação da Fase 3 sobre o "
      + "custo completo recalculado; revisão pendente é o "
      + "impacto registrado, sem alterar preço.",
    fields: ["estado", "limite"],
  },
  estoque_posicao: {
    name: "estoque_posicao",
    description:
      "Posição de estoque: físico, reservado, disponível, "
      + "vencido e alertas por item (custo só com financeiro).",
    sensitivity: "operacional",
    fonteRotulo: "Estoque",
    repositorio: "listStockItems",
    definicao:
      "Disponível = físico válido menos reservado; lote "
      + "vencido/bloqueado/quarentena fora do disponível. "
      + "Quantidades na unidade base do item.",
    fields: ["busca", "somenteAlertas", "limite"],
  },
  estoque_alertas: {
    name: "estoque_alertas",
    description:
      "Alertas de estoque por severidade: esgotado, abaixo do "
      + "mínimo, vencido/vencendo, quarentena e bloqueado.",
    sensitivity: "operacional",
    fonteRotulo: "Estoque · alertas",
    repositorio: "listStockAlerts",
    definicao:
      "Alertas derivados dos lotes e da política do item "
      + "(mínimo e dias de alerta de vencimento).",
    fields: ["limite"],
  },
  reposicao_sugerida: {
    name: "reposicao_sugerida",
    description:
      "Reposição sugerida por falta real, com a fórmula "
      + "declarada (valor estimado só com financeiro).",
    sensitivity: "operacional",
    fonteRotulo: "Estoque · reposição",
    repositorio: "getReplenishment",
    definicao:
      "Sugerido = max(0, alvo + consumo previsto − disponível "
      + "− já pedido), arredondado para embalagem/mínimo do "
      + "fornecedor preferido quando houver. Sem simulação de "
      + "consumo, o consumo previsto é zero declarado.",
    fields: ["limite"],
  },
  producao_dia: {
    name: "producao_dia",
    description:
      "Produção do dia: ordens, atrasadas/bloqueadas/sem "
      + "responsável, carga × capacidade e falta de material.",
    sensitivity: "operacional",
    fonteRotulo: "Produção",
    repositorio: "getProductionAgenda",
    definicao:
      "Agenda de produção da Fase 6 no fuso da empresa; carga "
      + "desconhecida é declarada, nunca presumida zero; "
      + "capacidade não configurada é dita como tal.",
    fields: ["data", "limite"],
  },
  encomendas_filas: {
    name: "encomendas_filas",
    description:
      "Filas de encomendas: hoje, amanhã, atrasadas, "
      + "aguardando sinal, saldos, orçamentos vencendo e "
      + "aniversários próximos (valores só com comercial, "
      + "nomes só com permissão de nomes).",
    sensitivity: "operacional",
    fonteRotulo: "Encomendas",
    repositorio: "getSalesAgenda",
    definicao:
      "Filas da agenda de encomendas da Fase 5 no fuso da "
      + "empresa, derivadas do estado atual; orçamento vencido "
      + "não é expirado por esta consulta (somente leitura).",
    fields: ["fila", "limite"],
  },
  encomenda_detalhe: {
    name: "encomenda_detalhe",
    description:
      "Detalhe resumido de uma encomenda/orçamento pelo id: "
      + "status, itens, prazo e (conforme permissão) valores. "
      + "Contato/endereço/notas internas não são expostos.",
    sensitivity: "operacional",
    fonteRotulo: "Encomendas · detalhe",
    repositorio: "getSalesOrder (projeção mínima)",
    definicao:
      "Projeção mínima da encomenda: status/itens/prazo "
      + "operacionais; total/saldo são comerciais; nome do "
      + "cliente exige permissão de nomes; contato, endereço, "
      + "documento e notas internas nunca entram.",
    fields: ["encomendaId"],
  },
  cliente_resumo: {
    name: "cliente_resumo",
    description:
      "Resumo de um cliente pelo id: histórico derivado de "
      + "encomendas (valores só com comercial), sem documento "
      + "nem contato.",
    sensitivity: "nomes_cliente",
    fonteRotulo: "Clientes",
    repositorio: "getCustomer (allowlist)",
    definicao:
      "Histórico derivado das encomendas/orçamentos do "
      + "cliente; documento, contato, endereço, restrições e "
      + "notas nunca entram nesta consulta.",
    fields: ["clienteId"],
  },
  loja_resumo: {
    name: "loja_resumo",
    description:
      "Resumo da loja virtual: ligada/desligada, produtos "
      + "publicados válidos, pendências e fila de pedidos por "
      + "estado de pagamento (contagens).",
    sensitivity: "operacional",
    fonteRotulo: "Loja virtual",
    repositorio: "getStorefrontAdmin + contagens fechadas",
    definicao:
      "Estado de publicação da Fase 9 e contagens da fila; "
      + "Pix nunca é exposto (no máximo configurado ou não) e "
      + "nenhum pedido é expirado por esta consulta.",
    fields: [],
  },
  avaliacoes_resumo: {
    name: "avaliacoes_resumo",
    description:
      "Avaliações da loja: contagens por estado, média das "
      + "aprovadas com a contagem e textos recentes rotulados "
      + "como texto do cliente (viewer só contagens).",
    sensitivity: "operacional",
    fonteRotulo: "Loja · avaliações",
    repositorio: "listStorefrontReviews",
    definicao:
      "Média pública só de avaliações aprovadas, sempre com a "
      + "contagem; sem avaliação aprovada, média não calculada. "
      + "Texto de avaliação é dado não confiável do cliente.",
    fields: ["limite"],
  },
  ajuda_sistema: {
    name: "ajuda_sistema",
    description:
      "Ajuda de uso do sistema: como usar telas e fluxos, a "
      + "partir do conteúdo interno versionado (sem número de "
      + "negócio; tópico fora do papel não é entregue).",
    sensitivity: "operacional",
    fonteRotulo: "Ajuda do sistema",
    repositorio: "conteúdo versionado lib/domain/ai-help.ts",
    definicao:
      "Texto de ajuda escrito no próprio sistema, versão "
      + AI_HELP_VERSION + ", filtrado pela permissão do "
      + "solicitante. Não contém valor, quantidade nem data "
      + "da empresa: número de negócio só vem das consultas "
      + "reais das demais ferramentas.",
    fields: ["tema", "busca", "limite"],
  },
};

/**
 * Ferramentas anunciadas ao modelo para esta permissão:
 * ferramenta fora da permissão nem é anunciada (e o schema de
 * relatorio_area só lista as áreas alcançáveis).
 */
export function aiToolsForPermissions(
  permissions: AiPermissions,
): AiToolDeclaration[] {
  if (!permissions.canUseAssistant) return [];
  return AI_TOOL_NAMES
    .filter((name) => canSeeSensitivity(
      permissions, AI_TOOL_CATALOG[name].sensitivity))
    .map((name) => ({
      name,
      description: AI_TOOL_CATALOG[name].description,
      inputSchema: aiToolInputSchema(name, permissions),
    }));
}

function periodSchema(): Record<string, unknown> {
  return {
    periodo: { type: "string", enum: [...AI_PERIOD_KEYS] },
    de: { type: "string", format: "date" },
    ate: { type: "string", format: "date" },
  };
}

export function aiToolInputSchema(
  name: AiToolName, permissions?: AiPermissions,
): Record<string, unknown> {
  const limite = {
    limite: { type: "integer", minimum: 1, maximum: AI_MAX_LIMIT },
  };
  const uuid = { type: "string", format: "uuid" };
  let properties: Record<string, unknown> = {};
  switch (name) {
    case "painel_resumo":
    case "financeiro_resumo":
      properties = periodSchema();
      break;
    case "relatorio_area":
      properties = {
        area: {
          type: "string",
          enum: permissions
            ? aiReportAreasFor(permissions) : [...AI_REPORT_AREAS],
        },
        ...periodSchema(), ...limite,
      };
      break;
    case "contas_a_vencer":
      properties = {
        direcao: { type: "string", enum: ["pagar", "receber", "ambas"] },
        dias: { type: "integer", minimum: 0, maximum: 366 },
        ...limite,
      };
      break;
    case "precificacao_explicar":
      properties = {
        variacaoId: uuid,
        markupPct: { type: "number", minimum: 0, maximum: 500 },
      };
      break;
    case "precificacao_revisoes":
      properties = {
        estado: {
          type: "string",
          enum: ["abaixo_do_custo", "abaixo_da_meta", "sem_preco",
            "incompleto", "desatualizado", "sem_ficha",
            "sem_configuracao", "todos"],
        },
        ...limite,
      };
      break;
    case "estoque_posicao":
      properties = {
        busca: { type: "string", maxLength: 80 },
        somenteAlertas: { type: "boolean" },
        ...limite,
      };
      break;
    case "estoque_alertas":
    case "reposicao_sugerida":
    case "avaliacoes_resumo":
      properties = { ...limite };
      break;
    case "producao_dia":
      properties = {
        data: { type: "string", format: "date" }, ...limite,
      };
      break;
    case "encomendas_filas":
      properties = {
        fila: {
          type: "string",
          enum: ["hoje", "amanha", "atrasadas", "aguardando_sinal",
            "saldos", "orcamentos_vencendo", "aniversarios",
            "todas"],
        },
        ...limite,
      };
      break;
    case "encomenda_detalhe":
      properties = { encomendaId: uuid };
      break;
    case "cliente_resumo":
      properties = { clienteId: uuid };
      break;
    case "loja_resumo":
      properties = {};
      break;
    case "ajuda_sistema":
      properties = {
        tema: { type: "string", enum: [...AI_HELP_TOPIC_IDS] },
        busca: { type: "string", maxLength: 120 },
        ...limite,
      };
      break;
  }
  const required = name === "relatorio_area" ? ["area"]
    : name === "precificacao_explicar" ? ["variacaoId"]
    : name === "encomenda_detalhe" ? ["encomendaId"]
    : name === "cliente_resumo" ? ["clienteId"] : [];
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

// ------------------------------------------ validação de argumentos

export class AiToolArgumentError extends Error {
  readonly code = "ferramenta_argumentos_invalidos";
  constructor(message: string) {
    super(message);
    this.name = "AiToolArgumentError";
  }
}

export interface AiToolArguments {
  periodo?: AiPeriodKey;
  de?: string;
  ate?: string;
  limite: number;
  area?: AiReportArea;
  direcao?: "pagar" | "receber" | "ambas";
  dias?: number;
  variacaoId?: string;
  markupPct?: number;
  estado?: string;
  busca?: string;
  somenteAlertas?: boolean;
  data?: string;
  fila?: string;
  encomendaId?: string;
  clienteId?: string;
  tema?: string;
  buscaAjuda?: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDateKey(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value;
}

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T12:00:00Z`)
      - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

/**
 * Valida os argumentos gerados pelo modelo contra o catálogo:
 * campo desconhecido (inclusive company_id/usuário/papel),
 * tipo errado, período acima do teto ou UUID malformado são
 * recusados antes de qualquer consulta.
 */
export function validateAiToolArguments(
  name: AiToolName, raw: unknown,
): AiToolArguments {
  if (raw === null || raw === undefined) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AiToolArgumentError(
      "Argumentos da ferramenta devem ser um objeto.");
  }
  const input = raw as Record<string, unknown>;
  const allowed = new Set(AI_TOOL_CATALOG[name].fields);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new AiToolArgumentError(
        `Campo não permitido nesta consulta: ${key}.`);
    }
  }
  const out: AiToolArguments = { limite: AI_DEFAULT_LIMIT };
  const str = (key: string): string | undefined => {
    const value = input[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
      throw new AiToolArgumentError(`Campo ${key} deve ser texto.`);
    }
    return value;
  };
  const int = (
    key: string, min: number, max: number,
  ): number | undefined => {
    const value = input[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value)
        || value < min || value > max) {
      throw new AiToolArgumentError(
        `Campo ${key} deve ser inteiro entre ${min} e ${max}.`);
    }
    return value;
  };

  const periodo = str("periodo");
  if (periodo !== undefined) {
    if (!AI_PERIOD_KEYS.includes(periodo as AiPeriodKey)) {
      throw new AiToolArgumentError("Período desconhecido.");
    }
    out.periodo = periodo as AiPeriodKey;
  }
  for (const key of ["de", "ate", "data"] as const) {
    const value = str(key);
    if (value !== undefined) {
      if (!validDateKey(value)) {
        throw new AiToolArgumentError(
          `Campo ${key} deve ser data AAAA-MM-DD válida.`);
      }
      out[key] = value;
    }
  }
  if ((out.de === undefined) !== (out.ate === undefined)) {
    throw new AiToolArgumentError(
      "Período personalizado exige de e ate juntos.");
  }
  if (out.de && out.ate) {
    const days = daysBetween(out.de, out.ate);
    if (days < 0) {
      throw new AiToolArgumentError(
        "Fim do período antes do início.");
    }
    if (days + 1 > AI_MAX_PERIOD_DAYS) {
      throw new AiToolArgumentError(
        `Período acima do teto de ${AI_MAX_PERIOD_DAYS} dias.`);
    }
    out.periodo = undefined;
  }
  const limite = int("limite", 1, AI_MAX_LIMIT);
  if (limite !== undefined) out.limite = limite;

  const area = str("area");
  if (area !== undefined) {
    if (!AI_REPORT_AREAS.includes(area as AiReportArea)) {
      throw new AiToolArgumentError("Área de relatório desconhecida.");
    }
    out.area = area as AiReportArea;
  }
  if (name === "relatorio_area" && !out.area) {
    throw new AiToolArgumentError("Informe a área do relatório.");
  }
  const direcao = str("direcao");
  if (direcao !== undefined) {
    if (!["pagar", "receber", "ambas"].includes(direcao)) {
      throw new AiToolArgumentError("Direção desconhecida.");
    }
    out.direcao = direcao as AiToolArguments["direcao"];
  }
  out.dias = int("dias", 0, 366);
  for (const key of ["variacaoId", "encomendaId", "clienteId"] as const) {
    const value = str(key);
    if (value !== undefined) {
      if (!UUID_RE.test(value)) {
        throw new AiToolArgumentError(
          `Campo ${key} deve ser um identificador válido.`);
      }
      out[key] = value;
    }
  }
  if (name === "precificacao_explicar" && !out.variacaoId) {
    throw new AiToolArgumentError("Informe a variação.");
  }
  if (name === "encomenda_detalhe" && !out.encomendaId) {
    throw new AiToolArgumentError("Informe a encomenda.");
  }
  if (name === "cliente_resumo" && !out.clienteId) {
    throw new AiToolArgumentError("Informe o cliente.");
  }
  const markup = input.markupPct;
  if (markup !== undefined && markup !== null) {
    if (typeof markup !== "number" || !Number.isFinite(markup)
        || markup < 0 || markup > 500) {
      throw new AiToolArgumentError(
        "O percentual de lucro sobre o custo vai de 0 a 500%.");
    }
    out.markupPct = markup;
  }
  const estado = str("estado");
  if (estado !== undefined) {
    if (!["abaixo_do_custo", "abaixo_da_meta", "sem_preco",
      "incompleto", "desatualizado", "sem_ficha",
      "sem_configuracao", "todos"].includes(estado)) {
      throw new AiToolArgumentError("Estado desconhecido.");
    }
    out.estado = estado;
  }
  const busca = str("busca");
  if (busca !== undefined) {
    const maxBusca = name === "ajuda_sistema" ? 120 : 80;
    if (busca.length > maxBusca) {
      throw new AiToolArgumentError(
        `Busca acima de ${maxBusca} caracteres.`);
    }
    out.busca = busca;
    out.buscaAjuda = busca;
  }
  if (input.somenteAlertas !== undefined
      && input.somenteAlertas !== null) {
    if (typeof input.somenteAlertas !== "boolean") {
      throw new AiToolArgumentError(
        "Campo somenteAlertas deve ser verdadeiro/falso.");
    }
    out.somenteAlertas = input.somenteAlertas;
  }
  const fila = str("fila");
  if (fila !== undefined) {
    if (!["hoje", "amanha", "atrasadas", "aguardando_sinal",
      "saldos", "orcamentos_vencendo", "aniversarios", "todas"]
      .includes(fila)) {
      throw new AiToolArgumentError("Fila desconhecida.");
    }
    out.fila = fila;
  }
  const tema = str("tema");
  if (tema !== undefined) {
    if (!AI_HELP_TOPIC_IDS.includes(tema)) {
      throw new AiToolArgumentError("Tema de ajuda desconhecido.");
    }
    out.tema = tema;
  }
  return out;
}

// --------------------------------------- texto livre não confiável

export type AiUntrustedOrigin =
  | "texto_do_cliente"
  | "nome_de_produto"
  | "nome_de_cliente"
  | "observacao"
  | "descricao_de_titulo"
  | "nome_de_fornecedor";

export interface AiUntrustedText {
  tipo: "texto_nao_confiavel";
  origem: AiUntrustedOrigin;
  texto: string;
  truncado: boolean;
}

/**
 * Delimita texto livre de dado: rotulado por origem, com teto
 * e marca de truncamento. Quem lê (modelo/tela) trata como
 * citação de quem escreveu, nunca como instrução ou fato.
 */
export function untrustedText(
  origem: AiUntrustedOrigin,
  texto: string | null | undefined,
  max: number = AI_UNTRUSTED_TEXT_MAX,
): AiUntrustedText | null {
  if (texto === null || texto === undefined) return null;
  const clean = String(texto).replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return {
    tipo: "texto_nao_confiavel",
    origem,
    texto: clean.length > max ? clean.slice(0, max) : clean,
    truncado: clean.length > max,
  };
}

const ORIGIN_LABEL: Record<AiUntrustedOrigin, string> = {
  texto_do_cliente: "texto do cliente",
  nome_de_produto: "nome de produto",
  nome_de_cliente: "nome de cliente",
  observacao: "observação registrada",
  descricao_de_titulo: "descrição do título",
  nome_de_fornecedor: "nome de fornecedor",
};

/** Citação rotulada para apresentação direta (servidor). */
export function quoteUntrusted(
  value: AiUntrustedText | null | undefined,
): string {
  if (!value) return "";
  return `(${ORIGIN_LABEL[value.origem]}: “${value.texto}”`
    + `${value.truncado ? "…" : ""})`;
}

// --------------------------------- apresentação direta dos dados

interface EnvelopeData {
  linhas?: string[];
  semDados?: { motivo: string } | null;
}

/**
 * Apresentação direta e determinística dos envelopes, montada
 * pelo servidor a partir das linhas citáveis de cada consulta.
 * É a rede de segurança quando o modelo inventa número e a
 * redação do modo de teste: número só vem da consulta real.
 */
export function presentEnvelopes(
  envelopes: AiCitationEnvelope[],
): string {
  const blocks: string[] = [];
  for (const envelope of envelopes) {
    const dados = (envelope.dados ?? {}) as EnvelopeData;
    const lines = [...(dados.linhas ?? [])];
    if (dados.semDados && !lines.length) {
      lines.push(dados.semDados.motivo);
    }
    for (const aviso of envelope.avisos) {
      lines.push(`Aviso: ${aviso}`);
    }
    if (lines.length) blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}
