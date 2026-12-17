/**
 * Domínio do parcelamento, recorrência e conciliação (Fase 7,
 * etapa 3; plano fase7 §3.4–§3.5).
 *
 * - Parcelar divide só o saldo aberto; soma fecha em centavos com a
 *   diferença na última parcela (splitInstallments da etapa 1) ou
 *   valores/vencimentos explícitos conferidos contra o total.
 * - Recorrência gera ocorrências por data de vencimento calculada da
 *   regra (frequência/dia/início/fim); a chave de ocorrência é a
 *   própria data, então retry não duplica. Valor variável nasce
 *   previsão (estimativa), nunca baixa automática.
 * - Extrato OFX/CSV é lido por parser próprio, sem dependência nova,
 *   nos formatos brasileiros (dd/mm/aaaa, vírgula decimal, débito/
 *   crédito). Linha importada nunca altera saldo: só a baixa altera,
 *   e a conciliação apenas confere linha ↔ baixa com confirmação
 *   humana — sugestão ambígua nunca confirma sozinha.
 */
import {
  FinanceError, addMonthsClamped, splitInstallments,
} from "@/lib/domain/finance";

// ------------------------------------------------------------ datas
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDateKey(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1
    && dt.getUTCDate() === d;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  const ms = Date.parse(`${a}T00:00:00Z`)
    - Date.parse(`${b}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

function clampDay(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const d = Math.min(day, last);
  return `${year}-${String(month).padStart(2, "0")}-`
    + String(d).padStart(2, "0");
}

// ------------------------------------------------------- parcelamento
export interface InstallmentPlanItem {
  number: number; amountCents: number; dueDate: string;
}

/**
 * Plano de parcelas conferido: valores iguais (diferença na última)
 * ou explícitos somando o total; vencimentos mensais a partir do
 * primeiro (intervalo em meses) ou explícitos crescentes.
 */
export function planInstallments(input: {
  totalCents: number;
  count: number;
  firstDueDate: string;
  intervalMonths?: number;
  dueDates?: string[];
  amountsCents?: number[];
}): InstallmentPlanItem[] {
  if (!isValidDateKey(input.firstDueDate)) {
    throw new FinanceError("parcelas_invalidas",
      "Primeiro vencimento inválido.");
  }
  const interval = input.intervalMonths ?? 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > 12) {
    throw new FinanceError("parcelas_invalidas",
      "Intervalo entre parcelas deve ser de 1 a 12 meses.");
  }
  const base = splitInstallments({
    totalCents: input.totalCents, count: input.count,
    firstDueDate: input.firstDueDate, intervalMonths: interval,
  });
  let amounts = base.map((p) => p.amountCents);
  if (input.amountsCents) {
    if (input.amountsCents.length !== input.count
      || input.amountsCents.some(
        (a) => !Number.isInteger(a) || a <= 0)) {
      throw new FinanceError("parcelas_invalidas",
        "Valores das parcelas devem ser positivos, um por parcela.");
    }
    const sum = input.amountsCents.reduce((a, b) => a + b, 0);
    if (sum !== input.totalCents) {
      throw new FinanceError("parcelas_nao_fecham",
        "Soma das parcelas não fecha com o saldo aberto.");
    }
    amounts = input.amountsCents;
  }
  let dueDates = base.map((p) => p.dueDate);
  if (input.dueDates) {
    if (input.dueDates.length !== input.count
      || input.dueDates.some((d) => !isValidDateKey(d))) {
      throw new FinanceError("parcelas_invalidas",
        "Vencimentos devem ser datas válidas, um por parcela.");
    }
    for (let i = 1; i < input.dueDates.length; i++) {
      if (input.dueDates[i] <= input.dueDates[i - 1]) {
        throw new FinanceError("parcelas_invalidas",
          "Vencimentos das parcelas devem ser crescentes.");
      }
    }
    dueDates = input.dueDates;
  }
  return amounts.map((amountCents, i) => ({
    number: i + 1, amountCents, dueDate: dueDates[i],
  }));
}

// -------------------------------------------------------- recorrência
export type RecurringFrequency =
  | "semanal" | "quinzenal" | "mensal" | "anual";

export interface RecurringRuleLike {
  frequency: RecurringFrequency;
  intervalCount: number;
  dayOfMonth: number | null;
  weekday: number | null;
  startsOn: string;
  endsOn: string | null;
}

export const MAX_OCCURRENCES_PER_RUN = 366;

/**
 * Datas de ocorrência da regra até o horizonte (inclusive),
 * respeitando início/fim. Mensal/anual prende o dia ao fim do mês
 * (dia 31 em fevereiro vence no último dia, sem derivar o mês
 * seguinte). Semanal ancora no dia da semana; quinzenal conta 14
 * dias a partir do início.
 */
export function recurringOccurrences(
  rule: RecurringRuleLike, horizon: string,
): { dates: string[]; truncated: boolean } {
  if (!isValidDateKey(rule.startsOn) || !isValidDateKey(horizon)) {
    throw new FinanceError("recorrencia_invalida",
      "Datas da recorrência inválidas.");
  }
  const limit = rule.endsOn && rule.endsOn < horizon
    ? rule.endsOn : horizon;
  const interval = Math.max(1, rule.intervalCount || 1);
  const dates: string[] = [];
  let truncated = false;
  const push = (date: string): boolean => {
    if (date < rule.startsOn || date > limit) return true;
    if (dates.length >= MAX_OCCURRENCES_PER_RUN) {
      truncated = true;
      return false;
    }
    dates.push(date);
    return true;
  };
  if (rule.frequency === "semanal" || rule.frequency === "quinzenal") {
    let first = rule.startsOn;
    if (rule.frequency === "semanal" && rule.weekday !== null) {
      const [y, m, d] = first.split("-").map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      first = addDays(first, (rule.weekday - dow + 7) % 7);
    }
    const step = (rule.frequency === "semanal" ? 7 : 14) * interval;
    for (let date = first; date <= limit; date = addDays(date, step)) {
      if (!push(date)) break;
    }
    return { dates, truncated };
  }
  const [startYear, startMonth, startDay] =
    rule.startsOn.split("-").map(Number);
  const day = rule.dayOfMonth ?? startDay;
  for (let k = 0; k < 1200; k++) {
    let date: string;
    if (rule.frequency === "mensal") {
      const total = (startYear * 12 + (startMonth - 1)) + k * interval;
      date = clampDay(Math.floor(total / 12), (total % 12) + 1, day);
    } else {
      date = clampDay(startYear + k * interval, startMonth, day);
    }
    if (date > limit && date >= rule.startsOn) break;
    if (!push(date)) break;
  }
  return { dates, truncated };
}

// ------------------------------------------------------------ extrato
export const MAX_STATEMENT_BYTES = 2_000_000;
export const MAX_STATEMENT_LINES = 10_000;

export interface StatementLineInput {
  postedDate: string;
  /** Valor com sinal: positivo entrou, negativo saiu. */
  amountCents: number;
  description: string;
  normalizedDescription: string;
  externalId: string | null;
  balanceAfterCents: number | null;
}

export interface StatementParseResult {
  format: "ofx" | "csv";
  lines: StatementLineInput[];
  errors: Array<{ line: number; message: string }>;
}

/** Normalização da descrição para o hash anti-duplicidade. */
export function normalizeDescription(value: string): string {
  return value
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Valor monetário brasileiro/OFX para centavos com sinal, sem ponto
 * flutuante: "1.234,56", "-123,45", "(123,45)", "R$ 1.234,56",
 * "1234.56" (OFX), "1.234" (milhar sem centavos). Devolve null se
 * não for valor exato em centavos.
 */
export function parseMoneyCents(raw: string): number | null {
  let s = String(raw ?? "").trim()
    .replace(/R\$\s*/gi, "")
    .replace(/\s+/g, "");
  if (!s) return null;
  let sign = 1;
  if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1); }
  if (/[Dd]$/.test(s)) { sign = -1; s = s.slice(0, -1); }
  else if (/[Cc]$/.test(s)) { s = s.slice(0, -1); }
  if (s.startsWith("-")) { sign = -1; s = s.slice(1); }
  else if (s.startsWith("+")) s = s.slice(1);
  let intPart: string;
  let fracPart = "";
  if (s.includes(",")) {
    const [i, f = ""] = s.split(",");
    if (!/^\d{1,3}(\.\d{3})*$|^\d+$/.test(i) || !/^\d{0,2}$/.test(f)) {
      return null;
    }
    intPart = i.replace(/\./g, "");
    fracPart = f;
  } else if (s.includes(".")) {
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
      intPart = s.replace(/\./g, "");
    } else {
      const [i, f = ""] = s.split(".");
      if (!/^\d+$/.test(i) || !/^\d{1,2}$/.test(f)) return null;
      intPart = i;
      fracPart = f;
    }
  } else {
    if (!/^\d+$/.test(s)) return null;
    intPart = s;
  }
  const cents = Number(intPart) * 100
    + Number(fracPart.padEnd(2, "0") || "0");
  if (!Number.isSafeInteger(cents)) return null;
  return sign * cents;
}

/** Data do extrato: dd/mm/aaaa, dd-mm-aaaa, aaaa-mm-dd, dd/mm/aa. */
export function parseStatementDate(raw: string): string | null {
  const s = String(raw ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const key = `${m[1]}-${m[2]}-${m[3]}`;
    return isValidDateKey(key) ? key : null;
  }
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    const key = `${year}-${m[2].padStart(2, "0")}-`
      + m[1].padStart(2, "0");
    return isValidDateKey(key) ? key : null;
  }
  m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) {
    const key = `${m[1]}-${m[2]}-${m[3]}`;
    return isValidDateKey(key) ? key : null;
  }
  return null;
}

function cleanDescription(value: string): string {
  const cleaned = value.replace(/\s+/g, " ").trim().slice(0, 300);
  return cleaned || "(sem descrição no extrato)";
}

function makeLine(input: {
  postedDate: string; amountCents: number; description: string;
  externalId?: string | null; balanceAfterCents?: number | null;
}): StatementLineInput {
  const description = cleanDescription(input.description);
  return {
    postedDate: input.postedDate,
    amountCents: input.amountCents,
    description,
    normalizedDescription: normalizeDescription(description),
    externalId: input.externalId?.trim().slice(0, 120) || null,
    balanceAfterCents: input.balanceAfterCents ?? null,
  };
}

// ---- OFX (SGML 1.x e XML 2.x, parser próprio tolerante)
const OFX_DEBIT_TYPES = new Set([
  "DEBIT", "FEE", "SRVCHG", "PAYMENT", "CHECK", "POS", "ATM",
  "CASH", "DIRECTDEBIT", "REPEATPMT",
]);

export function parseOfxStatement(
  content: string,
): StatementParseResult {
  const lines: StatementLineInput[] = [];
  const errors: StatementParseResult["errors"] = [];
  const blocks = content.split(/<STMTTRN>/i).slice(1);
  if (!blocks.length) {
    throw new FinanceError("extrato_formato_invalido",
      "Arquivo OFX sem lançamentos (STMTTRN) reconhecíveis.");
  }
  const tag = (block: string, name: string): string | null => {
    const m = block.match(
      new RegExp(`<${name}>([^<\\r\\n]+)`, "i"));
    return m ? m[1].trim() : null;
  };
  blocks.forEach((rawBlock, index) => {
    const block = rawBlock.split(/<\/STMTTRN>/i)[0];
    const lineNo = index + 1;
    const posted = tag(block, "DTPOSTED");
    const postedDate = posted ? parseStatementDate(posted) : null;
    const amountRaw = tag(block, "TRNAMT");
    let amountCents = amountRaw ? parseMoneyCents(amountRaw) : null;
    const type = (tag(block, "TRNTYPE") ?? "").toUpperCase();
    if (amountCents !== null && amountCents > 0
      && OFX_DEBIT_TYPES.has(type)) {
      amountCents = -amountCents;
    }
    if (!postedDate || amountCents === null || amountCents === 0) {
      errors.push({
        line: lineNo,
        message: `Lançamento OFX ${lineNo} sem data/valor válido.`,
      });
      return;
    }
    const name = tag(block, "NAME");
    const memo = tag(block, "MEMO");
    const description = [name, memo]
      .filter((v, i, arr) => v && arr.indexOf(v) === i)
      .join(" — ") || type || "Lançamento do extrato";
    lines.push(makeLine({
      postedDate, amountCents, description,
      externalId: tag(block, "FITID") ?? tag(block, "CHECKNUM"),
    }));
  });
  return { format: "ofx", lines, errors };
}

// ---- CSV brasileiro (delimitador ; , ou tab; com ou sem cabeçalho)
function splitCsvRows(content: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const text = content.replace(/\r\n?/g, "\n");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell); cell = "";
    } else if (ch === "\n") {
      row.push(cell); cell = "";
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function detectDelimiter(content: string): string {
  const firstLines = content.split(/\r?\n/)
    .filter((l) => l.trim()).slice(0, 5);
  let best = ";";
  let bestCount = -1;
  for (const delimiter of [";", ",", "\t"]) {
    const count = firstLines.reduce(
      (acc, l) => acc + l.split(delimiter).length - 1, 0);
    if (count > bestCount) { best = delimiter; bestCount = count; }
  }
  return best;
}

const HEADER_ALIASES: Record<string, string[]> = {
  date: ["DATA", "DATE", "DT", "DATA LANCAMENTO", "DATA MOVIMENTO",
    "DATA DO LANCAMENTO"],
  description: ["DESCRICAO", "HISTORICO", "LANCAMENTO", "MEMO",
    "DETALHES", "DESCRICAO DO LANCAMENTO", "NOME"],
  amount: ["VALOR", "AMOUNT", "QUANTIA", "VALOR R", "MONTANTE"],
  debit: ["DEBITO", "SAIDA", "SAIDAS", "DEBITOS"],
  credit: ["CREDITO", "ENTRADA", "ENTRADAS", "CREDITOS"],
  type: ["TIPO", "DC", "D C", "NATUREZA"],
  balance: ["SALDO", "BALANCE", "SALDO APOS", "SALDO FINAL"],
  externalId: ["DOCUMENTO", "ID", "FITID", "NUMERO DOCUMENTO",
    "IDENTIFICADOR", "CODIGO"],
};

export function parseCsvStatement(
  content: string,
): StatementParseResult {
  const delimiter = detectDelimiter(content);
  const rows = splitCsvRows(content, delimiter)
    .filter((r) => r.some((c) => c.trim() !== ""));
  if (!rows.length) {
    throw new FinanceError("extrato_vazio",
      "Arquivo CSV vazio: nenhuma linha de extrato.");
  }
  const headerCells = rows[0].map((c) => normalizeDescription(c));
  const columns: Record<string, number> = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = headerCells.findIndex((c) => aliases.includes(c));
    if (idx >= 0) columns[field] = idx;
  }
  const hasHeader = columns.date !== undefined
    && (columns.amount !== undefined
      || columns.debit !== undefined || columns.credit !== undefined);
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const col = (row: string[], field: string, fallback: number) =>
    row[columns[field] ?? fallback]?.trim() ?? "";

  const lines: StatementLineInput[] = [];
  const errors: StatementParseResult["errors"] = [];
  dataRows.forEach((row, index) => {
    const lineNo = index + (hasHeader ? 2 : 1);
    const postedDate = parseStatementDate(col(row, "date", 0));
    let amountCents: number | null = null;
    if (columns.debit !== undefined || columns.credit !== undefined) {
      const debit = columns.debit !== undefined
        ? parseMoneyCents(row[columns.debit] ?? "") : null;
      const credit = columns.credit !== undefined
        ? parseMoneyCents(row[columns.credit] ?? "") : null;
      if (debit !== null || credit !== null) {
        amountCents = Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
      }
    } else {
      amountCents = parseMoneyCents(col(row, "amount", 2));
      const type = normalizeDescription(col(row, "type", -1));
      if (amountCents !== null && amountCents > 0
        && ["D", "DEBITO", "SAIDA"].includes(type)) {
        amountCents = -amountCents;
      }
    }
    if (!postedDate || amountCents === null) {
      // Rodapé/cabeçalho do banco sem data nem valor é ignorado;
      // linha com um dos dois é erro visível, nunca some calada.
      if (postedDate || amountCents !== null) {
        errors.push({
          line: lineNo,
          message: `Linha ${lineNo} do CSV sem data/valor válido.`,
        });
      }
      return;
    }
    if (amountCents === 0) {
      errors.push({
        line: lineNo,
        message: `Linha ${lineNo} do CSV com valor zero.`,
      });
      return;
    }
    const balanceRaw = columns.balance !== undefined
      ? parseMoneyCents(row[columns.balance] ?? "") : null;
    lines.push(makeLine({
      postedDate, amountCents,
      description: col(row, "description", 1),
      externalId: columns.externalId !== undefined
        ? row[columns.externalId] : null,
      balanceAfterCents: balanceRaw,
    }));
  });
  if (!lines.length && !errors.length) {
    throw new FinanceError("extrato_formato_invalido",
      "CSV sem linhas de extrato reconhecíveis "
      + "(esperado data, descrição e valor).");
  }
  return { format: "csv", lines, errors };
}

export function parseStatement(
  content: string,
  format: "ofx" | "csv" | "auto",
  fileName?: string | null,
): StatementParseResult {
  if (typeof content !== "string" || !content.trim()) {
    throw new FinanceError("extrato_vazio",
      "Arquivo de extrato vazio.");
  }
  if (new TextEncoder().encode(content).length > MAX_STATEMENT_BYTES) {
    throw new FinanceError("extrato_muito_grande",
      "Extrato maior que 2 MB: exporte um período menor do banco.");
  }
  if (content.includes("\u0000")) {
    throw new FinanceError("extrato_formato_invalido",
      "Arquivo binário não é extrato OFX/CSV.");
  }
  let resolved = format;
  if (resolved === "auto") {
    const name = (fileName ?? "").toLowerCase();
    resolved = name.endsWith(".ofx")
      || /<OFX|<STMTTRN|OFXHEADER/i.test(content) ? "ofx" : "csv";
  }
  const result = resolved === "ofx"
    ? parseOfxStatement(content) : parseCsvStatement(content);
  if (result.lines.length > MAX_STATEMENT_LINES) {
    throw new FinanceError("extrato_muito_grande",
      `Extrato com mais de ${MAX_STATEMENT_LINES} linhas: `
      + "exporte um período menor do banco.");
  }
  if (!result.lines.length) {
    throw new FinanceError("extrato_formato_invalido",
      "Nenhuma linha válida no extrato; confira o formato "
      + "(OFX ou CSV com data, descrição e valor).");
  }
  return result;
}

// ------------------------------------------------------- sugestão par
export interface MatchCandidate {
  settlementId: string;
  dateDiffDays: number;
  similarity: number;
}

function tokens(value: string): Set<string> {
  return new Set(normalizeDescription(value).split(" ")
    .filter((t) => t.length > 2));
}

export function descriptionSimilarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / (ta.size + tb.size - common);
}

/**
 * Sugestão de pares linha ↔ baixa: mesmo valor com sinal, mesma
 * conta (filtrado por quem chama) e data próxima (janela de 7 dias).
 * Empate no melhor candidato = ambíguo: a pessoa escolhe, o sistema
 * nunca confirma sozinho.
 */
export function suggestMatches(input: {
  line: { postedDate: string; amountCents: number;
    description: string };
  settlements: Array<{
    id: string; settledDate: string; signedAmountCents: number;
    description: string | null;
  }>;
  windowDays?: number;
}): {
  candidates: MatchCandidate[];
  ambiguous: boolean;
  suggestedSettlementId: string | null;
} {
  const window = input.windowDays ?? 7;
  const candidates = input.settlements
    .filter((s) => s.signedAmountCents === input.line.amountCents)
    .map((s) => ({
      settlementId: s.id,
      dateDiffDays: Math.abs(diffDays(s.settledDate,
        input.line.postedDate)),
      similarity: descriptionSimilarity(
        input.line.description, s.description ?? ""),
    }))
    .filter((c) => c.dateDiffDays <= window)
    .sort((a, b) => a.dateDiffDays - b.dateDiffDays
      || b.similarity - a.similarity
      || a.settlementId.localeCompare(b.settlementId));
  const ambiguous = candidates.length > 1
    && candidates[0].dateDiffDays === candidates[1].dateDiffDays
    && Math.abs(candidates[0].similarity
      - candidates[1].similarity) < 0.0001;
  return {
    candidates,
    ambiguous,
    suggestedSettlementId: !ambiguous && candidates.length
      ? candidates[0].settlementId : null,
  };
}
