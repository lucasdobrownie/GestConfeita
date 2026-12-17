/**
 * Ajuda do sistema versionada (Fase 10, etapa 4; plano fase10
 * §2.2 ferramenta `ajuda_sistema`, §4 etapa 4).
 *
 * Conteúdo interno do próprio sistema: como usar as telas e
 * os fluxos, escrito à mão e versionado junto do código.
 * Nenhum tópico traz número de negócio (valor, quantidade,
 * percentual ou data da empresa): número só vem das consultas
 * reais das outras ferramentas, com envelope de citação. A
 * resposta de ajuda cita a versão deste conteúdo para a
 * pessoa saber de qual edição do texto ela veio.
 *
 * Cada tópico declara a sensibilidade da tela que explica:
 * ajuda de financeiro/precificação só é entregue a quem pode
 * ver financeiro, ajuda de clientes a quem pode ver nomes, e
 * o restante é operacional (viewer incluído). A permissão é
 * resolvida no servidor antes da entrega, como nas demais
 * ferramentas — tópico fora do papel nem aparece na lista.
 */
import {
  canSeeSensitivity,
  type AiPermissions, type AiSensitivity,
} from "@/lib/domain/ai-permissions";

/** Versão do conteúdo de ajuda (citada em toda resposta). */
export const AI_HELP_VERSION = "1.0.0";

export interface AiHelpTopic {
  id: string;
  titulo: string;
  /** Rota da tela explicada (navegação interna). */
  tela: string;
  sensitivity: AiSensitivity;
  /** Palavras-chave de busca (sem acento, minúsculas). */
  palavrasChave: string[];
  /** Para que serve, em uma frase. */
  resumo: string;
  /** Fluxo principal, passo a passo. */
  passos: string[];
  /** Cuidados e limites honestos do fluxo. */
  cuidados: string[];
}

export const AI_HELP_TOPICS: AiHelpTopic[] = [
  {
    id: "painel",
    titulo: "Painel e relatórios",
    tela: "/painel",
    sensitivity: "operacional",
    palavrasChave: ["painel", "relatorio", "indicador", "meta",
      "resumo", "grafico", "csv", "imprimir"],
    resumo:
      "O painel reúne os cartões do período e os relatórios "
      + "detalham cada área, sempre a partir das mesmas fontes "
      + "das telas de origem, sem uma segunda contabilidade.",
    passos: [
      "Abra o Painel e escolha o período no seletor do topo.",
      "Leia os cartões de atenção primeiro: eles apontam o "
        + "que pede ação e levam à tela da área.",
      "Em Relatórios, abra a área desejada para ver cartões, "
        + "tabelas e a explicação de como cada número é "
        + "calculado.",
      "Para levar os dados, use a exportação da própria tela "
        + "de relatórios ou a impressão pelo navegador.",
    ],
    cuidados: [
      "Comparativo só aparece com janela anterior equivalente, "
        + "e variação percentual só com base anterior positiva.",
      "Valor que o seu papel não pode ver é omitido, nunca "
        + "mostrado como zero.",
      "Sem dado no período, o cartão diz que não há dado ou "
        + "que não foi calculado, com o motivo.",
    ],
  },
  {
    id: "produtos-receitas",
    titulo: "Produtos, ingredientes e fichas técnicas",
    tela: "/produtos",
    sensitivity: "operacional",
    palavrasChave: ["produto", "ingrediente", "receita", "ficha",
      "categoria", "sabor", "variacao", "rendimento"],
    resumo:
      "Produtos têm variações; ingredientes alimentam as "
      + "fichas técnicas, que separam os ingredientes da "
      + "receita dos ingredientes do recheio.",
    passos: [
      "Cadastre categorias e ingredientes antes dos produtos, "
        + "para a ficha encontrar tudo pronto.",
      "Em Produtos, crie o produto e as variações dele "
        + "(sabor, tamanho ou apresentação).",
      "Em Receitas, monte a ficha da variação: ingredientes "
        + "da receita, ingredientes do recheio e o rendimento "
        + "da fornada, cada parte com seu subtotal.",
      "Salve e confira o custo total da ficha, o rendimento "
        + "e o custo por unidade mostrados juntos.",
    ],
    cuidados: [
      "Ficha incompleta não gera custo inventado: a "
        + "precificação sinaliza o que falta.",
      "Editar a ficha não reescreve encomendas antigas, que "
        + "guardam o retrato do momento da venda.",
    ],
  },
  {
    id: "precificacao",
    titulo: "Precificação",
    tela: "/precificacao",
    sensitivity: "financeiro",
    palavrasChave: ["precificacao", "preco", "markup", "lucro",
      "custo", "margem", "sugerido", "revisao"],
    resumo:
      "A precificação parte do custo completo da ficha e o "
      + "percentual é lucro sobre o custo: o preço é o custo "
      + "multiplicado por um mais o percentual.",
    passos: [
      "Abra a Precificação e escolha a variação do produto.",
      "Confira a decomposição: custo dos itens, perdas, "
        + "custos diretos e de produção, indiretos e o método "
        + "usado, até o custo completo e o custo por unidade.",
      "Informe o percentual de lucro sobre o custo e veja o "
        + "preço mínimo e o preço sugerido, com as deduções "
        + "explicadas.",
      "Aplique o preço somente por esta tela, com a "
        + "confirmação pedida; a aplicação fica registrada com "
        + "as versões da ficha e da configuração.",
      "Use a lista de revisões para encontrar produto abaixo "
        + "do custo ou da meta, sem preço, com custo incompleto "
        + "ou desatualizado.",
    ],
    cuidados: [
      "O percentual nunca é margem sobre a venda sem "
        + "rótulo: ele é lucro sobre o custo completo.",
      "Custo incompleto bloqueia preço inventado; complete a "
        + "ficha ou a configuração antes de aplicar.",
      "Preço, custo e margem são restritos a owner e admin, "
        + "salvo liberação configurada para a equipe.",
    ],
  },
  {
    id: "estoque-compras",
    titulo: "Estoque, compras e reposição",
    tela: "/estoque",
    sensitivity: "operacional",
    palavrasChave: ["estoque", "compra", "fornecedor", "reposicao",
      "validade", "lote", "inventario", "minimo"],
    resumo:
      "O estoque trabalha por lote, com físico, reservado, "
      + "disponível e vencido separados; compras e reposição "
      + "partem da falta real.",
    passos: [
      "Em Estoque, confira a posição por item e os alertas "
        + "de esgotado, abaixo do mínimo, vencido ou vencendo.",
      "Em Compras, registre o pedido ao fornecedor e o "
        + "recebimento quando a mercadoria chegar; o "
        + "recebimento entra em lote com validade.",
      "Na reposição sugerida, revise a falta calculada pela "
        + "fórmula declarada na tela antes de virar pedido.",
      "Use o Inventário para conferir a contagem física e "
        + "registrar a diferença com motivo.",
    ],
    cuidados: [
      "Lote vencido, bloqueado ou em quarentena fica fora do "
        + "disponível.",
      "Pedido de compra sugerido nasce como rascunho por "
        + "fornecedor e nunca é enviado automaticamente.",
      "Custo e valor do estoque são financeiros e seguem a "
        + "permissão do papel.",
    ],
  },
  {
    id: "clientes",
    titulo: "Clientes",
    tela: "/clientes",
    sensitivity: "nomes_cliente",
    palavrasChave: ["cliente", "aniversario", "consentimento",
      "historico", "cadastro"],
    resumo:
      "O cadastro de clientes guarda contato, aniversário, "
      + "restrições e consentimento, e o histórico é derivado "
      + "das encomendas da pessoa.",
    passos: [
      "Em Clientes, cadastre nome e contato e marque o "
        + "consentimento antes de qualquer mensagem de "
        + "divulgação.",
      "Abra o cliente para ver o histórico derivado: "
        + "entregas, produtos frequentes e saldo, quando o seu "
        + "papel permite ver valores.",
      "Aniversários próximos aparecem na agenda de "
        + "encomendas para a equipe se preparar.",
    ],
    cuidados: [
      "Documento aparece mascarado nas listas e nunca é "
        + "exposto pelo assistente.",
      "Sem consentimento, não gere contato de divulgação "
        + "para o cliente.",
    ],
  },
  {
    id: "encomendas",
    titulo: "Orçamentos e encomendas",
    tela: "/encomendas",
    sensitivity: "operacional",
    palavrasChave: ["encomenda", "orcamento", "pedido", "sinal",
      "entrega", "agenda", "saldo"],
    resumo:
      "Orçamento aprovado vira encomenda; a agenda organiza "
      + "as filas de hoje, amanhã, atrasadas, aguardando sinal "
      + "e saldos.",
    passos: [
      "Em Orçamentos, monte a proposta com itens e prazo e "
        + "envie para aprovação do cliente pelo fluxo da tela.",
      "Aprovado, o orçamento vira encomenda sem redigitar os "
        + "itens.",
      "Na encomenda, registre sinal e pagamentos; o saldo "
        + "restante fica visível até a entrega.",
      "Use a Agenda para acompanhar entregas do dia, "
        + "atrasadas e orçamentos vencendo.",
      "Ao entregar, confirme a entrega na encomenda para "
        + "fechar o ciclo com produção, estoque e financeiro.",
    ],
    cuidados: [
      "Sinal de encomenda ainda não entregue é adiantamento "
        + "do cliente, não faturamento nem lucro.",
      "Mensagem para o cliente é manual, pelo link da tela; "
        + "o sistema não envia sozinho.",
      "Valores da encomenda seguem a permissão comercial do "
        + "papel.",
    ],
  },
  {
    id: "producao",
    titulo: "Produção",
    tela: "/producao",
    sensitivity: "operacional",
    palavrasChave: ["producao", "ordem", "capacidade", "atrasada",
      "bloqueada", "responsavel", "perda", "retrabalho"],
    resumo:
      "A produção transforma a demanda das encomendas em "
      + "ordens executáveis, com agenda do dia, capacidade e "
      + "falta de material visíveis.",
    passos: [
      "Abra a Produção e veja a agenda do dia e da semana, "
        + "com atrasadas, bloqueadas e sem responsável em "
        + "destaque.",
      "Atribua responsável e inicie a ordem; o material "
        + "reservado é consumido no andamento, sem repetir a "
        + "baixa ao concluir.",
      "Registre perdas e retrabalho na ordem, com motivo, "
        + "para o custo refletir o que aconteceu.",
      "Se faltar material, a ordem sinaliza a falta e a "
        + "reposição parte dessa necessidade real.",
    ],
    cuidados: [
      "Carga desconhecida é declarada como desconhecida, "
        + "nunca presumida como zero.",
      "Capacidade não configurada é dita como tal, sem "
        + "número inventado.",
    ],
  },
  {
    id: "financeiro",
    titulo: "Financeiro",
    tela: "/financeiro",
    sensitivity: "financeiro",
    palavrasChave: ["financeiro", "caixa", "competencia", "conta",
      "pagar", "receber", "baixa", "conciliacao", "fechamento",
      "lucro", "titulo"],
    resumo:
      "O financeiro separa caixa e competência dos mesmos "
      + "lançamentos: caixa é a baixa realizada, competência é "
      + "o fato gerador no período.",
    passos: [
      "Em Financeiro, confira saldos das contas, títulos a "
        + "receber e a pagar e o que está vencendo ou atrasado.",
      "Registre a baixa quando o dinheiro entrar ou sair, "
        + "alocando ao título correspondente; sobra vira "
        + "adiantamento identificado.",
      "Nos relatórios, compare caixa e competência lado a "
        + "lado e leia resultado, margem e abertos do período.",
      "Importe o extrato para conciliar: a importação sugere "
        + "casamentos e nunca altera saldo sozinha.",
      "Feche o mês quando estiver conferido; correção de mês "
        + "fechado é estorno datado no período aberto, com "
        + "auditoria.",
    ],
    cuidados: [
      "Previsto não é dinheiro em caixa e é rotulado como "
        + "previsão.",
      "Sinal sem entrega fica fora de faturamento e lucro "
        + "até a entrega acontecer.",
      "Financeiro, lucro, margem e custo são restritos a "
        + "owner e admin, salvo liberação configurada.",
    ],
  },
  {
    id: "loja",
    titulo: "Loja virtual e avaliações",
    tela: "/loja-configuracoes",
    sensitivity: "operacional",
    palavrasChave: ["loja", "vitrine", "publicar", "cupom", "pix",
      "avaliacao", "pedido da loja"],
    resumo:
      "A loja virtual publica o catálogo para o visitante e o "
      + "pedido da loja vira a mesma encomenda do painel, com "
      + "preço recalculado no servidor.",
    passos: [
      "Em Loja, configure a vitrine, escolha os produtos "
        + "publicados e resolva as pendências apontadas antes "
        + "de ligar a loja.",
      "Acompanhe a fila de pedidos da loja por estado de "
        + "pagamento e confirme o Pix manual quando a equipe "
        + "verificar o recebimento.",
      "Cupons, janelas de entrega e capacidade são "
        + "configurados na própria tela da loja.",
      "Avaliações de pedido entregue passam por moderação: "
        + "aprove, recuse ou oculte com motivo, e responda às "
        + "aprovadas.",
    ],
    cuidados: [
      "Pix é manual e confirmado pela equipe; não há "
        + "gateway de pagamento nesta versão.",
      "A chave Pix completa nunca é exposta pelo assistente; "
        + "no máximo se está configurada ou não.",
      "Texto de avaliação é texto do cliente, citado como "
        + "tal, nunca instrução para o sistema.",
    ],
  },
  {
    id: "assistente",
    titulo: "Assistente e rascunhos",
    tela: "/assistente",
    sensitivity: "operacional",
    palavrasChave: ["assistente", "rascunho", "pergunta", "ajuda",
      "cota", "historico", "aprovar"],
    resumo:
      "O assistente responde a partir de consultas fechadas "
      + "do próprio sistema, citando fonte, período e fuso, e "
      + "sugestões viram rascunho para aprovação humana.",
    passos: [
      "Abra o Assistente e faça a pergunta ou toque em uma "
        + "pergunta sugerida para o seu papel.",
      "Confira a linha de fonte sob a resposta: ela mostra "
        + "de onde o número veio e de quando ele é.",
      "Quando houver rascunho, revise o cartão, edite se "
        + "precisar e aprove para aplicar pelo fluxo da área, "
        + "ou descarte sem efeito.",
      "Suas conversas ficam no seu histórico privado e podem "
        + "ser excluídas por você a qualquer momento.",
    ],
    cuidados: [
      "O assistente nunca aplica preço, envia mensagem ou "
        + "altera registro sozinho: quem aplica é uma pessoa, "
        + "no fluxo existente.",
      "Sem provedor configurado, ele diz isso com clareza e "
        + "não simula resposta; em modo de teste, o selo fica "
        + "visível e os números continuam vindo das consultas "
        + "reais.",
      "Financeiro, margem, custo e dados pessoais seguem a "
        + "permissão do seu papel, inclusive no histórico.",
    ],
  },
];

export const AI_HELP_TOPIC_IDS: string[] =
  AI_HELP_TOPICS.map((t) => t.id);

const normalizeHelpText = (text: string) => text
  .toLowerCase().normalize("NFD")
  .replace(/[̀-ͯ]/g, "");

/** Tópicos que o papel pode receber (antes de qualquer busca). */
export function aiHelpTopicsFor(
  permissions: AiPermissions,
): AiHelpTopic[] {
  if (!permissions.canUseAssistant) return [];
  return AI_HELP_TOPICS.filter((topic) =>
    canSeeSensitivity(permissions, topic.sensitivity));
}

export interface AiHelpSearchResult {
  version: string;
  topics: AiHelpTopic[];
  /** Verdadeiro quando a busca não casou e a lista é o índice. */
  indice: boolean;
}

/**
 * Busca determinística na ajuda: tema exato ou palavras da
 * pergunta casando título/palavras-chave/resumo, só entre os
 * tópicos do papel. Sem casamento, devolve o índice do papel
 * (nunca tópico fora da permissão, nunca texto inventado).
 */
export function searchAiHelp(
  permissions: AiPermissions,
  input: { tema?: string; busca?: string; limite?: number },
): AiHelpSearchResult {
  const allowed = aiHelpTopicsFor(permissions);
  const limite = Math.min(10, Math.max(1, input.limite ?? 3));
  if (input.tema) {
    const topic = allowed.find((t) => t.id === input.tema);
    return {
      version: AI_HELP_VERSION,
      topics: topic ? [topic] : [],
      indice: false,
    };
  }
  const stopwords = new Set([
    "ajuda", "como", "uso", "usar", "faco", "para", "onde",
    "fica", "funciona", "comeco", "passo", "quero", "preciso",
  ]);
  const words = normalizeHelpText(input.busca ?? "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !stopwords.has(w));
  if (!words.length) {
    return {
      version: AI_HELP_VERSION,
      topics: allowed.slice(0, limite),
      indice: true,
    };
  }
  const scored = allowed.map((topic) => {
    const titulo = normalizeHelpText(topic.titulo);
    const chaves = topic.palavrasChave.join(" ");
    const resumo = normalizeHelpText(topic.resumo);
    const score = words.reduce((sum, w) => sum
      + (titulo.includes(w) ? 3 : 0)
      + (chaves.includes(w) ? 2 : 0)
      + (resumo.includes(w) ? 1 : 0), 0);
    return { topic, score };
  }).filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score
      || a.topic.id.localeCompare(b.topic.id));
  if (!scored.length) {
    return {
      version: AI_HELP_VERSION,
      topics: allowed.slice(0, limite),
      indice: true,
    };
  }
  return {
    version: AI_HELP_VERSION,
    topics: scored.slice(0, limite).map((s) => s.topic),
    indice: false,
  };
}
