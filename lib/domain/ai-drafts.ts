/**
 * Rascunhos do assistente (Fase 10, etapa 3; plano fase10
 * §2.6, §3.2, §4 etapa 3).
 *
 * Sugestão da IA nunca executa sozinha: nasce `pendente`,
 * editável e descartável, com fonte/envelope reais, e só muda
 * o sistema quando uma pessoa aprova no cartão — a aplicação
 * passa pelo fluxo existente da área, que revalida permissão,
 * estado e valores (preço da Fase 3, compras da Fase 4,
 * mensagem manual da Fase 5, produto/publicação, moderação/
 * resposta da Fase 9).
 *
 * Sem provedor real (camada comercial), quem redige é o modo
 * de teste determinístico: mesmo dado de entrada, mesmo
 * rascunho, rotulado como modo de teste no cartão/fonte. O
 * texto é montado só com fatos consultados — característica,
 * peso, validade, ingrediente ou valor que não consta da
 * fonte não entra (a conferência de descrição abaixo é a rede
 * de segurança também para a edição humana antes de aplicar).
 */
import { formatMoneyCents } from "@/lib/domain/ai-envelope";
import {
  quoteUntrusted, type AiUntrustedText,
} from "@/lib/domain/ai-tools";

export const AI_DRAFT_KINDS = [
  "texto_cliente", "descricao", "preco", "compras",
  "resposta_avaliacao",
] as const;
export type AiDraftKindKey = (typeof AI_DRAFT_KINDS)[number];

export interface AiDraftKindMeta {
  label: string;
  /** Fluxo existente que aplica, com as regras dele. */
  destino: string;
  /** Papel exigido pelo fluxo destino (texto para a tela). */
  papelDestino: string;
  /** Validade do rascunho pendente, em dias. */
  expiraEmDias: number;
  /** Teto de caracteres do conteúdo editável. */
  maxContentChars: number;
}

export const AI_DRAFT_META: Record<AiDraftKindKey, AiDraftKindMeta> = {
  texto_cliente: {
    label: "Texto para cliente",
    destino:
      "Mensagem manual preparada (link do WhatsApp para a "
      + "pessoa abrir e enviar; nada é enviado automaticamente)",
    papelDestino: "member, admin ou owner",
    expiraEmDias: 7,
    maxContentChars: 4000,
  },
  descricao: {
    label: "Descrição de produto/loja",
    destino:
      "Cadastro do produto ou descrição da loja nas "
      + "configurações da vitrine",
    papelDestino:
      "produto: member, admin ou owner · loja: owner/admin",
    expiraEmDias: 30,
    maxContentChars: 3000,
  },
  preco: {
    label: "Ajuste de preço",
    destino:
      "Aplicar preço da precificação (Fase 3), com custo "
      + "completo e confirmação",
    papelDestino: "owner/admin",
    expiraEmDias: 7,
    maxContentChars: 4000,
  },
  compras: {
    label: "Lista de compras",
    destino:
      "Rascunhos de pedido por fornecedor da reposição "
      + "(Fase 4), nunca enviados automaticamente",
    papelDestino: "member, admin ou owner",
    expiraEmDias: 7,
    maxContentChars: 10000,
  },
  resposta_avaliacao: {
    label: "Resposta a avaliação",
    destino:
      "Moderação/resposta da loja (Fase 9): avaliação "
      + "pendente é aprovada e respondida; recusada/oculta "
      + "não recebe resposta",
    papelDestino: "member, admin ou owner",
    expiraEmDias: 30,
    maxContentChars: 2000,
  },
};

export const AI_DRAFT_TEST_LABEL =
  "Modo de teste — rascunho simulado para validar o fluxo; "
  + "os dados vêm das consultas reais e nada foi aplicado.";

export function aiDraftExpiresAt(
  kind: AiDraftKindKey, now: Date,
): Date {
  return new Date(
    now.getTime()
    + AI_DRAFT_META[kind].expiraEmDias * 86_400_000);
}

// ------------------------------------------ entrada de geração

export type AiDraftObjetivo =
  | "cobranca_gentil" | "confirmacao" | "aniversario";

export interface AiDraftGenerateInput {
  kind: AiDraftKindKey;
  idempotencyKey: string;
  conversationId: string | null;
  clienteId: string | null;
  encomendaId: string | null;
  objetivo: AiDraftObjetivo | null;
  produtoId: string | null;
  loja: boolean;
  variacaoId: string | null;
  markupPct: number | null;
  avaliacaoId: string | null;
  limite: number;
}

export class AiDraftInputError extends Error {
  readonly code = "rascunho_entrada_invalida";
  constructor(message: string) {
    super(message);
    this.name = "AiDraftInputError";
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Campos aceitos por tipo (schema estrito, sem identidade). */
const FIELDS_BY_KIND: Record<AiDraftKindKey, readonly string[]> = {
  texto_cliente: [
    "kind", "idempotencyKey", "conversationId",
    "clienteId", "encomendaId", "objetivo",
  ],
  descricao: [
    "kind", "idempotencyKey", "conversationId",
    "produtoId", "loja",
  ],
  preco: [
    "kind", "idempotencyKey", "conversationId",
    "variacaoId", "markupPct",
  ],
  compras: [
    "kind", "idempotencyKey", "conversationId", "limite",
  ],
  resposta_avaliacao: [
    "kind", "idempotencyKey", "conversationId", "avaliacaoId",
  ],
};

/**
 * Valida o pedido de geração: campo desconhecido (inclusive
 * empresa/usuário/papel/modelo), tipo errado ou alvo ausente
 * são recusados antes de qualquer consulta.
 */
export function validateAiDraftGenerateInput(
  raw: unknown,
): AiDraftGenerateInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AiDraftInputError(
      "Pedido de rascunho deve ser um objeto.");
  }
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  if (typeof kind !== "string"
      || !(AI_DRAFT_KINDS as readonly string[]).includes(kind)) {
    throw new AiDraftInputError(
      "Tipo de rascunho desconhecido.");
  }
  const kindKey = kind as AiDraftKindKey;
  const allowed = new Set(FIELDS_BY_KIND[kindKey]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new AiDraftInputError(
        `Campo não permitido neste rascunho: ${key}.`);
    }
  }
  const idempotencyKey = input.idempotencyKey;
  if (typeof idempotencyKey !== "string"
      || idempotencyKey.trim().length < 8
      || idempotencyKey.trim().length > 200) {
    throw new AiDraftInputError(
      "Chave de idempotência de 8 a 200 caracteres é obrigatória.");
  }
  const uuid = (key: string): string | null => {
    const value = input[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || !UUID_RE.test(value)) {
      throw new AiDraftInputError(
        `Campo ${key} deve ser um identificador válido.`);
    }
    return value;
  };
  const out: AiDraftGenerateInput = {
    kind: kindKey,
    idempotencyKey: idempotencyKey.trim(),
    conversationId: uuid("conversationId"),
    clienteId: uuid("clienteId"),
    encomendaId: uuid("encomendaId"),
    objetivo: null,
    produtoId: uuid("produtoId"),
    loja: false,
    variacaoId: uuid("variacaoId"),
    markupPct: null,
    avaliacaoId: uuid("avaliacaoId"),
    limite: 20,
  };

  if (kindKey === "texto_cliente") {
    const objetivo = input.objetivo;
    if (objetivo !== "cobranca_gentil"
        && objetivo !== "confirmacao"
        && objetivo !== "aniversario") {
      throw new AiDraftInputError(
        "Objetivo do texto deve ser cobranca_gentil, "
        + "confirmacao ou aniversario.");
    }
    out.objetivo = objetivo;
    if (!out.clienteId && !out.encomendaId) {
      throw new AiDraftInputError(
        "Informe o cliente ou a encomenda do texto.");
    }
    if (objetivo !== "aniversario" && !out.encomendaId) {
      throw new AiDraftInputError(
        "Cobrança/confirmação são sobre uma encomenda: "
        + "informe a encomenda.");
    }
  }
  if (kindKey === "descricao") {
    if (input.loja !== undefined
        && typeof input.loja !== "boolean") {
      throw new AiDraftInputError(
        "Campo loja deve ser verdadeiro/falso.");
    }
    out.loja = input.loja === true;
    if (Boolean(out.produtoId) === out.loja) {
      throw new AiDraftInputError(
        "Informe o produto ou marque a loja (um dos dois).");
    }
  }
  if (kindKey === "preco") {
    if (!out.variacaoId) {
      throw new AiDraftInputError(
        "Informe a variação do ajuste de preço.");
    }
    const markup = input.markupPct;
    if (markup !== undefined && markup !== null) {
      if (typeof markup !== "number" || !Number.isFinite(markup)
          || markup < 0 || markup > 500) {
        throw new AiDraftInputError(
          "O percentual é lucro sobre o custo, de 0 a 500%.");
      }
      out.markupPct = markup;
    }
  }
  if (kindKey === "compras") {
    const limite = input.limite;
    if (limite !== undefined && limite !== null) {
      if (typeof limite !== "number"
          || !Number.isInteger(limite)
          || limite < 1 || limite > 50) {
        throw new AiDraftInputError(
          "Limite da lista de compras vai de 1 a 50 itens.");
      }
      out.limite = limite;
    }
  }
  if (kindKey === "resposta_avaliacao" && !out.avaliacaoId) {
    throw new AiDraftInputError("Informe a avaliação.");
  }
  return out;
}

// --------------------------------------- texto livre com segurança

/**
 * Nome de cliente/produto é dado não confiável: entra no texto
 * como nome (sem quebra de linha, sem chave de modelo, com
 * teto), nunca como instrução nem variável de template.
 */
export function sanitizeNameForDraft(
  value: string | null | undefined, max = 60,
): string {
  const clean = String(value ?? "")
    .replace(/[{}<>\n\r\t]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  return clean;
}

export function firstNameForDraft(
  value: string | null | undefined,
): string {
  const clean = sanitizeNameForDraft(value, 120);
  return clean.split(" ")[0] ?? "";
}

const qtyText = (value: number): string =>
  Number(value).toLocaleString("pt-BR", {
    maximumFractionDigits: 3,
  });

const pctText = (value: number): string =>
  `${Number(value).toLocaleString("pt-BR", {
    maximumFractionDigits: 2,
  })}%`;

// ------------------------------------------- texto para cliente

export interface CustomerTextFacts {
  objetivo: AiDraftObjetivo;
  clienteNome: string;
  encomendaLabel: string | null;
  /** Saldo em centavos; null quando o papel não vê comercial. */
  saldoCents: number | null;
  agendadoParaTexto: string | null;
}

/**
 * Texto determinístico do modo de teste, só com fato citado:
 * saldo só entra se a consulta comercial o trouxe; data só se
 * a encomenda tem agendamento. Sem valor inventado.
 */
export function buildCustomerTextDraft(
  facts: CustomerTextFacts,
): string {
  const nome = firstNameForDraft(facts.clienteNome) || "tudo bem";
  const label = facts.encomendaLabel
    ? sanitizeNameForDraft(facts.encomendaLabel, 40) : null;
  if (facts.objetivo === "aniversario") {
    return `Olá, ${nome}! Feliz aniversário! `
      + "Que seu dia seja tão doce quanto você merece. "
      + "Obrigado(a) por fazer parte da nossa história!";
  }
  if (facts.objetivo === "confirmacao") {
    const quando = facts.agendadoParaTexto
      ? ` para ${facts.agendadoParaTexto}` : "";
    const saldo = facts.saldoCents !== null
      && facts.saldoCents > 0
      ? ` O saldo restante é de `
        + `${formatMoneyCents(facts.saldoCents)}.`
      : "";
    return `Olá, ${nome}! Sua encomenda`
      + `${label ? ` ${label}` : ""} está confirmada${quando}.`
      + `${saldo} Qualquer dúvida, é só chamar por aqui. `
      + "Obrigado(a) pela confiança!";
  }
  const saldo = facts.saldoCents !== null
    && facts.saldoCents > 0
    ? `ficou um saldo de ${formatMoneyCents(facts.saldoCents)} `
      + `da encomenda${label ? ` ${label}` : ""}`
    : `ficou um saldo em aberto da encomenda`
      + `${label ? ` ${label}` : ""}`;
  return `Olá, ${nome}! Passando com carinho para lembrar que `
    + `${saldo}. Quando puder, me avisa como prefere acertar. `
    + "Obrigado(a)!";
}

// ------------------------------------------------------- descrição

export interface DescriptionFacts {
  alvo: "produto" | "loja";
  nome: string;
  categoria: string | null;
  sabores: string[];
  variacoes: {
    nome: string;
    sabor: string | null;
    tamanho: string | null;
    pesoG: number | null;
    rendimento: number | null;
  }[];
  fichaNome: string | null;
  fichaVersao: number | null;
  ingredientes: string[];
  rendimentoProduto: number | null;
  rendimentoUnidade: string | null;
  pesoProdutoG: number | null;
  prazoHoras: number | null;
  aceitaRetirada: boolean | null;
  aceitaEntrega: boolean | null;
  descricaoAtual: string | null;
}

/** Todos os textos de fato contra os quais a descrição é conferida. */
export function descriptionFactTexts(
  facts: DescriptionFacts,
): string[] {
  const texts: string[] = [
    facts.nome,
    facts.categoria ?? "",
    ...facts.sabores,
    ...facts.variacoes.flatMap((v) => [
      v.nome, v.sabor ?? "", v.tamanho ?? "",
    ]),
    facts.fichaNome ?? "",
    ...facts.ingredientes,
    facts.descricaoAtual ?? "",
  ];
  return texts.filter(Boolean);
}

/** Números que constam dos fatos (peso, rendimento, prazo…). */
export function descriptionFactNumbers(
  facts: DescriptionFacts,
): number[] {
  const numbers: number[] = [];
  const push = (value: number | null | undefined) => {
    if (value !== null && value !== undefined
        && Number.isFinite(Number(value))) {
      numbers.push(Number(value));
    }
  };
  push(facts.rendimentoProduto);
  push(facts.pesoProdutoG);
  push(facts.prazoHoras);
  push(facts.fichaVersao);
  for (const variacao of facts.variacoes) {
    push(variacao.pesoG);
    push(variacao.rendimento);
  }
  // Números escritos nos próprios nomes/fatos (ex.: "Bolo 20cm",
  // descrição atual) também são fato citado.
  for (const text of descriptionFactTexts(facts)) {
    for (const match of text.matchAll(
      /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?/g)) {
      numbers.push(
        Number(match[0].replace(/\./g, "").replace(",", ".")));
    }
  }
  return numbers;
}

/**
 * Alegações que só podem aparecer se constarem dos fatos:
 * característica de saúde/dieta/origem não se inventa a
 * partir do nome do produto.
 */
const GUARDED_CLAIMS = [
  "sem gluten", "sem lactose", "sem acucar", "sem leite",
  "sem ovo", "vegano", "vegetariano", "diet", "light",
  "organico", "integral", "artesanal", "caseiro",
  "zero acucar", "low carb", "fit",
];

const normalizeText = (value: string): string =>
  value.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export interface DescriptionCheck {
  ok: boolean;
  inventedNumbers: number[];
  inventedClaims: string[];
}

/**
 * Confere a descrição (gerada ou editada) contra os fatos
 * reais: número fora dos fatos ou alegação guardada sem base
 * bloqueia salvar/aplicar, com o motivo nomeado.
 */
export function checkDescriptionAgainstFacts(
  content: string, facts: DescriptionFacts,
): DescriptionCheck {
  const known = descriptionFactNumbers(facts);
  const inventedNumbers: number[] = [];
  for (const match of content.matchAll(
    /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?/g)) {
    const value = Number(
      match[0].replace(/\./g, "").replace(",", "."));
    if (!known.some((k) => Math.abs(k - value) < 1e-9)) {
      inventedNumbers.push(value);
    }
  }
  const factText = normalizeText(
    descriptionFactTexts(facts).join(" "));
  const contentText = normalizeText(content);
  const inventedClaims = GUARDED_CLAIMS.filter(
    (claim) => contentText.includes(claim)
      && !factText.includes(claim));
  return {
    ok: inventedNumbers.length === 0
      && inventedClaims.length === 0,
    inventedNumbers,
    inventedClaims,
  };
}

/**
 * Descrição determinística do modo de teste: só nome, sabor,
 * variação, ficha e ingredientes que constam do cadastro.
 * Sem peso/validade/característica inventados.
 */
export function buildDescriptionDraft(
  facts: DescriptionFacts,
): string {
  const nome = sanitizeNameForDraft(facts.nome, 180);
  if (facts.alvo === "loja") {
    const partes = [`${nome}: confeitaria feita sob encomenda.`];
    const canais: string[] = [];
    if (facts.aceitaRetirada) canais.push("retirada");
    if (facts.aceitaEntrega) canais.push("entrega");
    if (canais.length) {
      partes.push(
        `Aceitamos pedidos com ${canais.join(" e ")}.`);
    }
    if (facts.prazoHoras !== null && facts.prazoHoras > 0) {
      partes.push(
        `Prazo mínimo de encomenda: `
        + `${qtyText(facts.prazoHoras)} hora(s).`);
    }
    partes.push(
      "Confira os produtos e variações disponíveis na vitrine.");
    return partes.join(" ");
  }
  const partes: string[] = [];
  const categoria = facts.categoria
    ? sanitizeNameForDraft(facts.categoria, 80) : null;
  partes.push(categoria ? `${nome} (${categoria}).` : `${nome}.`);
  const sabores = [...new Set(
    facts.sabores.map((s) => sanitizeNameForDraft(s, 80))
      .filter(Boolean))];
  if (sabores.length) {
    partes.push(`Sabores: ${sabores.join(", ")}.`);
  }
  const variacoes = facts.variacoes
    .map((v) => {
      const nomeVariacao = sanitizeNameForDraft(v.nome, 80);
      const detalhes: string[] = [];
      if (v.sabor) {
        detalhes.push(
          `sabor ${sanitizeNameForDraft(v.sabor, 80)}`);
      }
      if (v.tamanho) {
        detalhes.push(sanitizeNameForDraft(v.tamanho, 60));
      }
      if (v.pesoG !== null && v.pesoG > 0) {
        detalhes.push(`${qtyText(v.pesoG)} g`);
      }
      if (v.rendimento !== null && v.rendimento > 0) {
        detalhes.push(
          `rendimento de ${qtyText(v.rendimento)} unidade(s)`);
      }
      return detalhes.length
        ? `${nomeVariacao} (${detalhes.join(", ")})`
        : nomeVariacao;
    })
    .filter(Boolean);
  if (variacoes.length) {
    partes.push(`Variações: ${variacoes.join("; ")}.`);
  }
  const ingredientes = [...new Set(
    facts.ingredientes
      .map((i) => sanitizeNameForDraft(i, 80)).filter(Boolean))];
  if (ingredientes.length) {
    partes.push(
      `Feito com ${ingredientes.slice(0, 12).join(", ")}`
      + `${ingredientes.length > 12 ? " e outros ingredientes da ficha" : ""}.`);
  }
  if (facts.rendimentoProduto !== null
      && facts.rendimentoProduto > 0) {
    partes.push(
      `Rendimento: ${qtyText(facts.rendimentoProduto)} `
      + `${sanitizeNameForDraft(
        facts.rendimentoUnidade ?? "unidade(s)", 40)}.`);
  }
  if (facts.prazoHoras !== null && facts.prazoHoras > 0) {
    partes.push(
      `Prazo de preparo/encomenda: `
      + `${qtyText(facts.prazoHoras)} hora(s).`);
  }
  return partes.join(" ");
}

// ---------------------------------------------------------- preço

export interface PriceDraftFacts {
  produto: AiUntrustedText | null;
  receitaVersao: number | null;
  configuracaoVersao: number | null;
  rendimento: number | null;
  itensCustoCents: number | null;
  perdaCustoCents: number | null;
  diretoCustoCents: number | null;
  producaoCustoCents: number | null;
  indiretoCustoCents: number | null;
  custoTotalCents: number | null;
  custoUnitarioCents: number | null;
  lucroSobreCustoPct: number | null;
  precoAtualCents: number | null;
  precoMinimoCents: number | null;
  precoSugeridoCents: number | null;
  precoSugeridoUnitarioCents: number | null;
  precoSugeridoArredondadoCents: number | null;
}

/**
 * Conteúdo do rascunho de preço: decomposição e versões
 * citadas da simulação real; o percentual é lucro sobre o
 * custo completo, nunca margem sobre a venda sem rotular.
 */
export function buildPriceDraftContent(
  facts: PriceDraftFacts,
): string {
  const linhas: string[] = [];
  linhas.push(
    `Ajuste de preço ${quoteUntrusted(facts.produto)}`.trim()
    + " (rascunho para aprovação; nada aplicado ainda).");
  const decomposicao: string[] = [];
  const add = (label: string, cents: number | null) => {
    if (cents !== null) {
      decomposicao.push(`${label} ${formatMoneyCents(cents)}`);
    }
  };
  add("itens", facts.itensCustoCents);
  add("perda", facts.perdaCustoCents);
  add("custo direto", facts.diretoCustoCents);
  add("produção", facts.producaoCustoCents);
  add("indiretos", facts.indiretoCustoCents);
  if (decomposicao.length) {
    linhas.push(`Decomposição do custo: ${decomposicao.join(" · ")}.`);
  }
  if (facts.custoTotalCents !== null) {
    linhas.push(
      `Custo completo ${formatMoneyCents(facts.custoTotalCents)}`
      + `${facts.rendimento !== null
        ? ` para rendimento de ${qtyText(facts.rendimento)}`
        : ""}`
      + `${facts.custoUnitarioCents !== null
        ? `, custo unitário `
          + formatMoneyCents(facts.custoUnitarioCents)
        : ""}.`);
  }
  if (facts.lucroSobreCustoPct !== null
      && facts.precoSugeridoArredondadoCents !== null) {
    linhas.push(
      `A ${pctText(facts.lucroSobreCustoPct)} de lucro sobre `
      + "o custo completo (preço = custo × (1 + %)), o preço "
      + "sugerido arredondado é "
      + `${formatMoneyCents(facts.precoSugeridoArredondadoCents)}`
      + `${facts.precoSugeridoUnitarioCents !== null
        ? ` (${formatMoneyCents(
          facts.precoSugeridoUnitarioCents)} por unidade)`
        : ""}.`);
  }
  linhas.push(facts.precoAtualCents === null
    ? "Preço atual: sem preço definido."
    : `Preço atual: ${formatMoneyCents(facts.precoAtualCents)}.`);
  if (facts.precoMinimoCents !== null) {
    linhas.push(
      "Preço mínimo (custo completo): "
      + `${formatMoneyCents(facts.precoMinimoCents)}.`);
  }
  const versoes: string[] = [];
  if (facts.receitaVersao !== null) {
    versoes.push(`ficha v${facts.receitaVersao}`);
  }
  if (facts.configuracaoVersao !== null) {
    versoes.push(`configuração de precificação v${facts.configuracaoVersao}`);
  }
  if (versoes.length) {
    linhas.push(`Versões citadas: ${versoes.join(" · ")}.`);
  }
  linhas.push(
    "Aprovar aplica pelo fluxo de precificação (owner/admin), "
    + "que recalcula e confere custo completo e preço atual.");
  return linhas.join("\n");
}

// --------------------------------------------------------- compras

export interface ShoppingDraftItem {
  nome: AiUntrustedText | null;
  unidade: string;
  disponivel: number;
  falta: number;
  jaPedido: number;
  compraSugerida: number | null;
  unidadeCompra: string | null;
  fornecedor: AiUntrustedText | null;
  valorEstimadoCents: number | null;
}

export const SHOPPING_FORMULA_LABEL =
  "Falta = max(0, alvo + consumo previsto − disponível "
  + "− já pedido), arredondada para embalagem/mínimo do "
  + "fornecedor preferido. Consumo previsto zero: nenhuma "
  + "simulação de produção informada.";

/**
 * Lista de compras da falta real, com fórmula e base
 * rotuladas; valor estimado só quando a consulta financeira
 * o trouxe (base: preço da embalagem do fornecedor
 * preferido ou custo de reposição/médio do item).
 */
export function buildShoppingDraftContent(
  itens: ShoppingDraftItem[],
): string {
  const linhas = [
    "Lista de compras a partir da falta real de estoque "
    + "(rascunho para aprovação; nenhum pedido enviado).",
    SHOPPING_FORMULA_LABEL,
    "Base do valor estimado (quando citado): preço da "
    + "embalagem do fornecedor preferido; sem embalagem, "
    + "custo de reposição/médio do item.",
  ];
  for (const item of itens) {
    const compra = item.compraSugerida !== null
      && item.compraSugerida > 0
      ? `comprar ${qtyText(item.compraSugerida)} `
        + `${item.unidadeCompra ?? item.unidade}`
      : "sem embalagem de fornecedor preferido definida";
    const fornecedor = item.fornecedor
      ? ` de ${quoteUntrusted(item.fornecedor)}`
      : " (sem fornecedor preferido: comprar manualmente)";
    const valor = item.valorEstimadoCents !== null
      && item.valorEstimadoCents !== undefined
      ? `, valor estimado `
        + formatMoneyCents(item.valorEstimadoCents)
      : "";
    linhas.push(
      `- ${quoteUntrusted(item.nome)}: falta `
      + `${qtyText(item.falta)} ${item.unidade} `
      + `(disponível ${qtyText(item.disponivel)}, já pedido `
      + `${qtyText(item.jaPedido)}); ${compra}${fornecedor}${valor}.`);
  }
  linhas.push(
    "Aprovar gera os rascunhos de pedido por fornecedor da "
    + "reposição, para revisão humana antes de qualquer envio.");
  return linhas.join("\n");
}

// ---------------------------------------------- resposta a avaliação

export interface ReviewReplyFacts {
  nota: number;
  autorNome: string | null;
  produtoTitulo: string | null;
}

/**
 * Resposta determinística por nota, sem repetir nem obedecer
 * o texto da avaliação (dado não confiável, citado só na
 * fonte do cartão): agradece, reconhece e convida a falar
 * com a loja — sem prometer reembolso/desconto nem mudar
 * destinatário/ação por instrução contida na avaliação.
 */
export function buildReviewReplyDraft(
  facts: ReviewReplyFacts,
): string {
  const nome = firstNameForDraft(facts.autorNome);
  const saudacao = nome ? `Olá, ${nome}! ` : "Olá! ";
  const produto = facts.produtoTitulo
    ? ` pelo ${sanitizeNameForDraft(facts.produtoTitulo, 80)}`
    : "";
  if (facts.nota >= 4) {
    return `${saudacao}Muito obrigado(a) pela avaliação`
      + `${produto}! Ficamos felizes em saber que você gostou. `
      + "Esperamos você de novo em breve!";
  }
  if (facts.nota === 3) {
    return `${saudacao}Obrigado(a) pela avaliação${produto} `
      + "e por compartilhar sua experiência. Queremos melhorar: "
      + "se puder, conte para a loja o que podemos fazer "
      + "melhor na próxima encomenda.";
  }
  return `${saudacao}Sentimos muito que sua experiência`
    + `${produto} não tenha sido como esperado. Obrigado(a) `
    + "por nos contar: fale com a loja pelo canal da encomenda "
    + "para entendermos o que aconteceu e cuidarmos disso "
    + "com você.";
}
