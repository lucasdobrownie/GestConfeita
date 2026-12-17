/**
 * Domínio dos relatórios financeiros, fechamento e migração antiga
 * (Fase 7, etapa 4; plano fase7 §3.3, §3.6–§3.8, §4 etapa 4).
 *
 * Regras puras, em centavos inteiros:
 * - Caixa e competência usam os mesmos lançamentos com datas
 *   diferentes; sinal sem entrega é adiantamento, nunca faturamento
 *   nem lucro (a fonte de competência das integrações são os
 *   postings da etapa 2; títulos manuais/recorrentes/legados entram
 *   pela data de competência, sem contar o espelhado duas vezes).
 * - Margem da encomenda é margem de contribuição rotulada: receita
 *   líquida entregue − CMV − perdas atribuíveis − taxas reais −
 *   entrega registrada. Custo incompleto não vira lucro inventado:
 *   a margem fica nula e sinalizada.
 * - Lucro por produto agrega itens congelados de encomendas
 *   entregues; CMV/perdas/taxas da encomenda são rateados pela
 *   receita do item (rateio rotulado, fechando em centavos pelo
 *   maior resto) porque o custo direto por item não é rastreado
 *   nesta fase.
 * - Imposto de precificação é só estimativa rotulada sobre o
 *   faturamento; apuração fiscal oficial está fora do escopo.
 */
import { Dec } from "@/lib/domain/decimal";
import { FinanceError } from "@/lib/domain/finance";

export interface MonthRange {
  month: string; // YYYY-MM
  from: string; // YYYY-MM-01
  to: string; // último dia do mês
}

export function monthRange(month: string): MonthRange {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) {
    throw new FinanceError("mes_invalido",
      "Mês no formato AAAA-MM.");
  }
  const year = Number(m[1]);
  const mon = Number(m[2]);
  if (mon < 1 || mon > 12 || year < 2000 || year > 2100) {
    throw new FinanceError("mes_invalido", "Mês fora da faixa válida.");
  }
  const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return {
    month,
    from: `${month}-01`,
    to: `${month}-${String(lastDay).padStart(2, "0")}`,
  };
}

export function isMonthKey(value: string): boolean {
  try { monthRange(value); return true; } catch { return false; }
}

/** Mês (YYYY-MM) de uma data YYYY-MM-DD. */
export const monthOfDate = (date: string) => date.slice(0, 7);

/** Data YYYY-MM-DD de um instante no fuso informado. */
export function dateInTimezone(value: Date | string, timeZone: string) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date);
}

export interface CompetenceLine {
  kind: string; // receita|custo|despesa|adiantamento|ativo
  systemKey: string | null;
  categoryName: string;
  /** Valor com sinal na direção da categoria (estorno negativo). */
  amountCents: number;
}

export interface CompetenceSummary {
  /** Venda de produtos + taxa de entrega (líquidos de desconto). */
  faturamentoCents: number;
  outrasReceitasCents: number;
  receitasCents: number;
  custosCents: number;
  cmvCents: number;
  perdasCents: number;
  despesasCents: number;
  taxasPagamentoCents: number;
  /** receitas − custos − despesas (competência do período). */
  lucroCents: number;
  /** Movimento líquido de adiantamento no período (passivo). */
  adiantamentoMovimentoCents: number;
  /** Movimento líquido contra estoque/ativo (não é despesa). */
  ativoMovimentoCents: number;
}

const FATURAMENTO_KEYS = new Set(["venda_produtos", "taxa_entrega"]);

/**
 * Resultado do período a partir das linhas de competência já
 * deduplicadas pelo repositório (postings + títulos não espelhados
 * + baixas diretas sem título). Adiantamento e ativo ficam fora do
 * lucro: são passivo/estoque, não receita nem despesa.
 */
export function summarizeCompetence(
  lines: CompetenceLine[],
): CompetenceSummary {
  const sum = (pred: (l: CompetenceLine) => boolean) => lines
    .filter(pred).reduce((a, l) => a + l.amountCents, 0);
  const faturamentoCents = sum((l) => l.kind === "receita"
    && l.systemKey !== null && FATURAMENTO_KEYS.has(l.systemKey));
  const receitasCents = sum((l) => l.kind === "receita");
  const custosCents = sum((l) => l.kind === "custo");
  const despesasCents = sum((l) => l.kind === "despesa");
  return {
    faturamentoCents,
    outrasReceitasCents: receitasCents - faturamentoCents,
    receitasCents,
    custosCents,
    cmvCents: sum((l) => l.systemKey === "cmv"),
    perdasCents: sum((l) => l.systemKey === "perdas"),
    despesasCents,
    taxasPagamentoCents: sum((l) =>
      l.systemKey === "taxas_pagamento"),
    lucroCents: receitasCents - custosCents - despesasCents,
    adiantamentoMovimentoCents: sum((l) => l.kind === "adiantamento"),
    ativoMovimentoCents: sum((l) => l.kind === "ativo"),
  };
}

export interface OrderMarginInput {
  revenueCents: number;
  cmvCents: number;
  lossCents: number;
  feeCents: number;
  deliveryCostCents: number;
  costIncomplete: boolean;
}

/**
 * Margem de contribuição da encomenda (plano §3.7). Custo
 * incompleto: margem nula — nunca lucro inventado sobre CMV
 * parcial.
 */
export function orderMarginCents(
  input: OrderMarginInput,
): number | null {
  if (input.costIncomplete) return null;
  return input.revenueCents - input.cmvCents - input.lossCents
    - input.feeCents - input.deliveryCostCents;
}

/**
 * Rateia um total em centavos pelos pesos, fechando exato pelo
 * maior resto (diferença nunca some nem duplica). Pesos zerados:
 * tudo na primeira parcela com peso zero apenas se o total for
 * zero; senão divide igualmente com o mesmo fechamento.
 */
export function allocateByWeights(
  totalCents: number, weights: number[],
): number[] {
  if (!weights.length) return [];
  const sign = totalCents < 0 ? -1 : 1;
  const total = Math.abs(totalCents);
  const weightSum = weights.reduce((a, w) => a + Math.max(w, 0), 0);
  const effective = weightSum > 0
    ? weights.map((w) => Math.max(w, 0))
    : weights.map(() => 1);
  const effSum = effective.reduce((a, w) => a + w, 0);
  const raw = effective.map((w) => (total * w) / effSum);
  const base = raw.map((v) => Math.floor(v));
  let remainder = total - base.reduce((a, v) => a + v, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (remainder <= 0) break;
    base[i] += 1;
    remainder -= 1;
  }
  return base.map((v) => sign * v);
}

/** Estimativa de imposto da precificação (rotulada, não fiscal). */
export function estimatedTaxCents(
  faturamentoCents: number, ratePct: number | string,
): number {
  const cents = Dec.from(faturamentoCents)
    .mul(Dec.from(ratePct)).div(100);
  // Half-up para centavos, uma única vez.
  const scaled = cents;
  const num = scaled.num;
  const den = scaled.den;
  const abs = num < 0n ? -num : num;
  const rounded = (abs * 2n + den) / (den * 2n);
  return Number(num < 0n ? -rounded : rounded);
}

// ------------------------------------------------------------ CSV
const csvCell = (value: unknown) => {
  let text = value === null || value === undefined
    ? "" : String(value);
  // Anti-injeção de fórmula em planilha.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[";\n\r]/.test(text)
    ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Centavos para decimal brasileiro (vírgula), sem símbolo. */
export function centsToCsvDecimal(cents: number | null | undefined) {
  if (cents === null || cents === undefined) return "";
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)},`
    + String(abs % 100).padStart(2, "0");
}

export interface CsvRow {
  secao: string;
  item: string;
  detalhe?: string;
  valorCents?: number | null;
  quantidade?: string | number | null;
}

/** CSV brasileiro (; e vírgula decimal), com BOM para o Excel. */
export function buildReportCsv(rows: CsvRow[]): string {
  const header = "secao;item;detalhe;valor;quantidade";
  const lines = rows.map((r) => [
    csvCell(r.secao), csvCell(r.item), csvCell(r.detalhe ?? ""),
    csvCell(centsToCsvDecimal(r.valorCents)),
    csvCell(r.quantidade ?? ""),
  ].join(";"));
  return `﻿${[header, ...lines].join("\r\n")}\r\n`;
}

// ------------------------------------------------- migração antiga
/**
 * Valor antigo em ponto flutuante para centavos exatos, half-up
 * uma única vez (a conversão é registrada no staging). Retorna
 * null para valor inválido/não positivo — pendência, nunca chute.
 */
export function legacyAmountCents(
  value: unknown,
): { cents: number; rounded: boolean } | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  let dec: Dec;
  try {
    dec = Dec.from(String(value).replace(",", "."));
  } catch {
    return null;
  }
  if (!dec.isPositive()) return null;
  const scaled = dec.mul(100);
  const rounded = scaled.den !== 1n;
  const num = scaled.num;
  const den = scaled.den;
  const cents = Number((num * 2n + den) / (den * 2n));
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return { cents, rounded };
}

const normalizeText = (value: unknown) => String(value ?? "")
  .normalize("NFD").replace(/[̀-ͯ]/g, "")
  .toLowerCase().trim();

/** Tipo antigo (vários nomes possíveis) para receber/pagar. */
export function legacyKind(value: unknown): "receber" | "pagar" | null {
  const t = normalizeText(value);
  if (["receber", "receita", "entrada", "income", "credit",
    "credito", "a receber", "venda"].includes(t)) return "receber";
  if (["pagar", "despesa", "saida", "expense", "debit",
    "debito", "a pagar", "custo"].includes(t)) return "pagar";
  return null;
}

export function legacyPaid(value: unknown): boolean {
  if (value === true || value === 1) return true;
  const t = normalizeText(value);
  return ["true", "sim", "s", "1", "pago", "paid", "baixado"]
    .includes(t);
}

export function legacyIsExample(row: Record<string, unknown>) {
  if (row.isExample === true || row.example === true
    || row.is_example === true) return true;
  const text = `${row.description ?? ""} ${row.descricao ?? ""} `
    + `${row.category ?? ""} ${row.categoria ?? ""} `
    + `${row.notes ?? ""}`;
  return /\(exemplo\)|exemplo\s*[—-]|dados de exemplo/i.test(text);
}

const CATEGORY_SYNONYMS: Array<{
  keys: string[]; receber: string | null; pagar: string | null;
}> = [
  { keys: ["aluguel", "locacao"], receber: null, pagar: "aluguel" },
  { keys: ["energia", "agua", "internet", "luz", "utilidade"],
    receber: null, pagar: "utilidades" },
  { keys: ["salario", "equipe", "funcionario", "mao de obra",
    "pro-labore", "prolabore"], receber: null, pagar: "equipe" },
  { keys: ["marketing", "anuncio", "publicidade"],
    receber: null, pagar: "marketing" },
  { keys: ["imposto", "taxa mei", "das", "tributo"],
    receber: null, pagar: "impostos" },
  { keys: ["taxa cartao", "taxa de cartao", "maquininha",
    "taxa pagamento"], receber: null, pagar: "taxas_pagamento" },
  { keys: ["taxa bancaria", "tarifa bancaria", "tarifa"],
    receber: null, pagar: "taxas_bancarias" },
  { keys: ["embalagem"], receber: null, pagar: "embalagens" },
  { keys: ["frete"], receber: null, pagar: "frete_compra" },
  { keys: ["perda", "desperdicio"], receber: null, pagar: "perdas" },
  { keys: ["cmv", "custo produto", "custo dos produtos"],
    receber: null, pagar: "cmv" },
  { keys: ["ingrediente", "insumo", "materia-prima",
    "materia prima", "estoque", "compra de ingrediente"],
    receber: null, pagar: "estoque_insumos" },
  { keys: ["entrega", "delivery", "motoboy"],
    receber: "taxa_entrega", pagar: "custo_entrega" },
  { keys: ["venda", "produto", "encomenda", "bolo", "doce"],
    receber: "venda_produtos", pagar: null },
  { keys: ["retencao"], receber: "retencao_cancelamento",
    pagar: null },
  { keys: ["adiantamento", "sinal"],
    receber: "adiantamento_cliente", pagar: "credito_fornecedor" },
];

/**
 * Categoria em texto do sistema antigo para a categoria do sistema
 * equivalente; sem correspondência, null (o repositório cria
 * categoria própria com o texto preservado, nunca descarta).
 */
export function legacyCategorySystemKey(
  categoryText: unknown, kind: "receber" | "pagar",
): string | null {
  const t = normalizeText(categoryText);
  if (!t) return null;
  for (const entry of CATEGORY_SYNONYMS) {
    if (entry.keys.some((k) => t.includes(k))) {
      return kind === "receber" ? entry.receber : entry.pagar;
    }
  }
  return null;
}

export function legacyMethod(value: unknown): string {
  const t = normalizeText(value);
  if (t.includes("pix")) return "pix";
  if (t.includes("dinheiro") || t.includes("especie")) {
    return "dinheiro";
  }
  if (t.includes("credito")) return "cartao_credito";
  if (t.includes("debito")) return "cartao_debito";
  if (t.includes("boleto")) return "boleto";
  if (t.includes("transfer")) return "transferencia";
  return "outro";
}
