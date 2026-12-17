/**
 * Provedor de IA (Fase 10, etapa 1; plano fase10 §2.3).
 *
 * Interface própria no molde do gateway de pagamento da Fase 9:
 * implementação padrão "não configurado" que NUNCA simula
 * resposta, e provedor falso determinístico para testes e para
 * o modo de teste rotulado do ambiente privado. Provedor real
 * (chave só em variável de ambiente do servidor) é da camada
 * comercial e pluga aqui sem mudar o serviço.
 *
 * Nenhuma implementação deste arquivo chama rede, lê segredo ou
 * conhece empresa/usuário/papel: identidade e permissão são do
 * servidor, resolvidas antes de qualquer chamada (plano §2.1).
 */

/** Ferramenta de consulta declarada ao modelo (catálogo da etapa 2). */
export interface AiToolDeclaration {
  name: string;
  description: string;
  /** Schema de entrada (JSON Schema), validado de novo no servidor. */
  inputSchema: Record<string, unknown>;
}

export interface AiChatMessage {
  role: "usuario" | "assistente" | "ferramenta";
  content: string;
  /** Nome da ferramenta quando role = 'ferramenta'. */
  toolName?: string;
}

export interface AiCompleteRequest {
  messages: AiChatMessage[];
  /** Só ferramentas que o papel pode usar (etapa 2). */
  tools: AiToolDeclaration[];
  maxOutputTokens: number;
  idempotencyKey: string;
}

export interface AiToolCallRequest {
  name: string;
  arguments: Record<string, unknown>;
}

export interface AiTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type AiProviderErrorCode =
  | "provedor_nao_configurado"
  | "provedor_indisponivel"
  | "limite_provedor"
  | "erro_provedor";

export interface AiProviderError {
  code: AiProviderErrorCode;
  message: string;
  retryable: boolean;
}

export type AiCompleteResult =
  | {
      ok: true;
      text: string;
      toolCalls: AiToolCallRequest[];
      usage: AiTokenUsage;
      model: string;
      latencyMs: number;
    }
  | {
      ok: false;
      error: AiProviderError;
      usage: AiTokenUsage;
      model: string | null;
      latencyMs: number;
    };

export type AiProviderKind = "nao_configurado" | "teste" | "real";

export interface AiProviderStatus {
  configured: boolean;
  kind: AiProviderKind;
  model: string | null;
  message: string;
}

export interface AiProvider {
  readonly kind: AiProviderKind;
  status(): AiProviderStatus;
  complete(request: AiCompleteRequest): Promise<AiCompleteResult>;
}

/** Estimativa determinística de tokens (~4 caracteres/token). */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

const NOT_CONFIGURED_MESSAGE =
  "O provedor de IA não está configurado. "
  + "Nenhuma resposta é simulada: ligue o modo de teste para "
  + "validar o fluxo ou configure um provedor na camada comercial.";

/**
 * Estado de entrega sem chave: responde que não está configurado
 * e não inventa texto, número nem ferramenta.
 */
export const notConfiguredAiProvider: AiProvider = {
  kind: "nao_configurado",
  status() {
    return {
      configured: false,
      kind: "nao_configurado",
      model: null,
      message: NOT_CONFIGURED_MESSAGE,
    };
  },
  async complete() {
    return {
      ok: false,
      error: {
        code: "provedor_nao_configurado",
        message: NOT_CONFIGURED_MESSAGE,
        retryable: false,
      },
      usage: { inputTokens: 0, outputTokens: 0 },
      model: null,
      latencyMs: 0,
    };
  },
};

export interface FakeAiProviderOptions {
  /** Respostas fixas por pergunta normalizada (roteiro de teste). */
  responses?: Record<string, string>;
  /** Erro fixo para toda chamada (teste de falha do provedor). */
  failWith?: AiProviderErrorCode;
}

export const FAKE_AI_MODEL = "fake-teste-v1";

const normalize = (text: string) =>
  text.trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/**
 * Palavra-chave -> ferramenta do catálogo (etapa 2). O falso só
 * pede ferramenta que foi declarada na chamada; ferramenta fora
 * da permissão nem é anunciada, então ele não a pede — e a
 * resposta diz que não pode consultar, sem revelar valor nem
 * confirmar existência de dado sensível.
 */
const UUID_IN_TEXT =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function routeQuestion(
  question: string,
): { name: string; arguments: Record<string, unknown> } | null {
  const has = (...words: string[]) =>
    words.some((w) => question.includes(w));
  const periodo = has("mes passado", "mes anterior")
    ? "mes_anterior"
    : has("hoje") && has("vendi", "lucro", "lucrei", "painel",
        "resumo", "financeiro")
      ? "hoje"
      : has("ultimos 7 dias", "ultima semana") ? "7dias" : "mes";
  const id = question.match(UUID_IN_TEXT)?.[0];

  // Ajuda de uso vem antes das consultas de dado: "como faço
  // para precificar" é ajuda da tela, não consulta de custo.
  if (has("ajuda", "como faco", "como usar", "como uso",
      "como cadastro", "como crio", "como funciona",
      "onde fica", "como comeco", "passo a passo")) {
    return { name: "ajuda_sistema",
      arguments: { busca: question.slice(0, 120) } };
  }

  if (has("avaliac", "nota da loja", "estrelas")) {
    return { name: "avaliacoes_resumo", arguments: {} };
  }
  if (has("loja virtual", "vitrine", "como esta a loja",
      "pedidos da loja")) {
    return { name: "loja_resumo", arguments: {} };
  }
  if (has("vencendo", "a vencer", "contas a pagar",
      "contas a receber", "o que devo", "quem me deve")) {
    return { name: "contas_a_vencer", arguments: {} };
  }
  if (has("revisao de preco", "revisoes de preco",
      "abaixo do custo", "abaixo da meta", "preco desatualizado",
      "precos desatualizados")) {
    return { name: "precificacao_revisoes", arguments: {} };
  }
  if (has("precific", "markup", "custo do", "custo da",
      "preco sugerido", "quanto cobrar")) {
    return { name: "precificacao_explicar",
      arguments: id ? { variacaoId: id } : {} };
  }
  if (has("reposicao", "o que comprar", "preciso comprar",
      "lista de compras")) {
    return { name: "reposicao_sugerida", arguments: {} };
  }
  if (has("alerta de estoque", "alertas de estoque",
      "estoque vencendo", "abaixo do minimo", "esgotado")) {
    return { name: "estoque_alertas", arguments: {} };
  }
  if (has("estoque")) {
    return { name: "estoque_posicao", arguments: {} };
  }
  if (has("produzir", "producao", "o que esta atrasado",
      "atrasado na producao", "capacidade")) {
    return { name: "producao_dia", arguments: {} };
  }
  if (has("aniversario")) {
    return { name: "encomendas_filas",
      arguments: { fila: "aniversarios" } };
  }
  if (id && has("encomenda", "orcamento", "pedido")) {
    return { name: "encomenda_detalhe",
      arguments: { encomendaId: id } };
  }
  if (has("encomenda", "entrega", "entregas", "aguardando sinal",
      "orcamento")) {
    return { name: "encomendas_filas", arguments: {} };
  }
  if (id && has("cliente")) {
    return { name: "cliente_resumo", arguments: { clienteId: id } };
  }
  if (has("relatorio")) {
    const area = has("financeiro") ? "financeiro"
      : has("venda") ? "vendas"
      : has("produto") ? "produtos"
      : has("cliente") ? "clientes"
      : has("producao") ? "producao"
      : has("estoque") ? "estoque"
      : has("compra") ? "compras"
      : has("meta") ? "metas" : "vendas";
    return { name: "relatorio_area",
      arguments: { area, periodo } };
  }
  if (has("lucro", "lucrei", "financeiro", "caixa",
      "faturamento", "resultado do mes")) {
    return { name: "financeiro_resumo", arguments: { periodo } };
  }
  if (has("resumo", "painel", "vendi", "vendas", "meta")) {
    return { name: "painel_resumo", arguments: { periodo } };
  }
  return null;
}

/**
 * Provedor falso determinístico: mesma entrada, mesma saída
 * (texto, pedidos de ferramenta, tokens e erros fixos), sem
 * rede e sem relógio. É rotulado como modo de teste na tela; o
 * que ele simula é só a redação do modelo — número de negócio
 * ele nunca inventa: sem ferramenta declarada, diz que ainda
 * não consultou os dados.
 */
export function fakeAiProvider(
  options: FakeAiProviderOptions = {},
): AiProvider {
  return {
    kind: "teste",
    status() {
      return {
        configured: true,
        kind: "teste",
        model: FAKE_AI_MODEL,
        message:
          "Modo de teste — respostas simuladas para validar o "
          + "fluxo; números vêm das consultas reais.",
      };
    },
    async complete(request) {
      const inputTokens = estimateTokens(
        request.messages.map((m) => m.content).join("\n"));
      const last = [...request.messages].reverse()
        .find((m) => m.role === "usuario" || m.role === "ferramenta");
      const question = normalize(last?.content ?? "");

      if (options.failWith || question.includes("simular erro")) {
        const code = options.failWith ?? "provedor_indisponivel";
        return {
          ok: false,
          error: {
            code,
            message:
              "Modo de teste: falha simulada do provedor "
              + `(${code}). Nenhuma resposta foi gerada.`,
            retryable: code !== "provedor_nao_configurado",
          },
          usage: { inputTokens, outputTokens: 0 },
          model: FAKE_AI_MODEL,
          latencyMs: 0,
        };
      }

      const scripted = options.responses?.[question];
      if (scripted !== undefined) {
        return {
          ok: true,
          text: scripted,
          toolCalls: [],
          usage: { inputTokens,
            outputTokens: estimateTokens(scripted) },
          model: FAKE_AI_MODEL,
          latencyMs: 0,
        };
      }

      // Resultado de ferramenta recebido: apresenta as linhas
      // citáveis do envelope exatamente como o servidor montou,
      // sem criar número novo. Recusa é repetida sem detalhe.
      if (last?.role === "ferramenta") {
        let text: string;
        try {
          const parsed = JSON.parse(last.content);
          if (parsed?.recusado) {
            text = "Modo de teste: não posso consultar isso "
              + "com o seu papel atual. Nenhum valor foi "
              + "calculado nem revelado.";
          } else if (Array.isArray(parsed?.dados?.linhas)
              && parsed.dados.linhas.length) {
            text = "Modo de teste — números da consulta real:\n"
              + parsed.dados.linhas.join("\n");
          } else if (parsed?.dados?.semDados?.motivo) {
            text = "Modo de teste — "
              + parsed.dados.semDados.motivo;
          } else {
            text = "Modo de teste: a consulta não trouxe dados "
              + "para apresentar. Nenhum número foi calculado.";
          }
        } catch {
          text = "Modo de teste: recebi o resultado da consulta "
            + "e apresentaria os números exatamente como "
            + "citados na fonte, sem inventar valores.";
        }
        return {
          ok: true, text, toolCalls: [],
          usage: { inputTokens,
            outputTokens: estimateTokens(text) },
          model: FAKE_AI_MODEL, latencyMs: 0,
        };
      }

      const declared = new Set(request.tools.map((t) => t.name));
      const wanted = routeQuestion(question);
      if (wanted && declared.has(wanted.name)) {
        return {
          ok: true,
          text: "",
          toolCalls: [wanted],
          usage: { inputTokens, outputTokens: 1 },
          model: FAKE_AI_MODEL,
          latencyMs: 0,
        };
      }

      const greeting = /^(oi|ola|bom dia|boa tarde|boa noite)\b/
        .test(question);
      const text = greeting
        ? "Olá! Estou em modo de teste: a redação é simulada "
          + "para validar o fluxo, mas os números vêm das "
          + "consultas reais da empresa. Pergunte, por exemplo, "
          + "o que produzir hoje ou como está o estoque."
        : wanted
          ? "Modo de teste: não posso consultar isso com o seu "
            + "papel atual. Nenhum valor foi calculado nem "
            + "revelado."
          : "Modo de teste: não reconheci uma consulta do "
            + "catálogo nesta pergunta, então nenhum número foi "
            + "calculado. Tente uma das perguntas sugeridas.";
      return {
        ok: true,
        text,
        toolCalls: [],
        usage: { inputTokens,
          outputTokens: estimateTokens(text) },
        model: FAKE_AI_MODEL,
        latencyMs: 0,
      };
    },
  };
}
