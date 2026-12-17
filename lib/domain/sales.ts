/**
 * Domínio de orçamentos/encomendas (Fase 5, etapa 2; plano §2.3–§2.5,
 * §3.1, §3.2, §3.6).
 *
 * Documento único: o orçamento aprovado é CONVERTIDO no mesmo registro
 * (document_kind orcamento -> encomenda, número de encomenda próprio,
 * número do orçamento preservado). Pedido rápido nasce encomenda.
 * Recusado/expirado/cancelado/entregue são terminais — reabrir é
 * duplicar para um novo documento.
 */

export const SALES_DOCUMENT_KINDS = ["orcamento", "encomenda"] as const;
export type SalesDocumentKind = (typeof SALES_DOCUMENT_KINDS)[number];

export const SALES_STATUSES = [
  "orcamento_rascunho", "orcamento", "orcamento_recusado",
  "orcamento_expirado", "aguardando_sinal", "confirmado", "em_producao",
  "pronto", "entregue", "cancelado",
] as const;
export type SalesStatus = (typeof SALES_STATUSES)[number];

export const SALES_STATUS_LABEL: Record<SalesStatus, string> = {
  orcamento_rascunho: "Rascunho",
  orcamento: "Orçamento emitido",
  orcamento_recusado: "Recusado",
  orcamento_expirado: "Expirado",
  aguardando_sinal: "Aguardando sinal",
  confirmado: "Confirmado",
  em_producao: "Em produção",
  pronto: "Pronto",
  entregue: "Entregue",
  cancelado: "Cancelado",
};

export const TERMINAL_STATUSES: readonly SalesStatus[] = [
  "orcamento_recusado", "orcamento_expirado", "entregue", "cancelado",
];

/** Transições de status permitidas (plano §3.1). Espelhado no trigger. */
export const SALES_TRANSITIONS: Record<SalesStatus, readonly SalesStatus[]> = {
  orcamento_rascunho: ["orcamento", "cancelado"],
  orcamento: [
    "aguardando_sinal", "orcamento_recusado", "orcamento_expirado",
    "cancelado",
  ],
  orcamento_recusado: [],
  orcamento_expirado: [],
  aguardando_sinal: ["confirmado", "cancelado"],
  confirmado: ["em_producao", "pronto", "aguardando_sinal", "cancelado"],
  em_producao: ["pronto", "cancelado"],
  pronto: ["entregue", "cancelado"],
  entregue: [],
  cancelado: [],
};

export function canTransition(from: SalesStatus, to: SalesStatus): boolean {
  return (SALES_TRANSITIONS[from] ?? []).includes(to);
}

export const SALES_ACTIONS = [
  "emitir", "revisar", "aprovar", "recusar", "expirar", "confirmar",
  "iniciar_producao", "pronto", "entregar", "cancelar",
] as const;
export type SalesAction = (typeof SALES_ACTIONS)[number];

/** Status de destino de cada ação (revisar mantém o status). */
export const ACTION_TARGET: Record<SalesAction, SalesStatus | null> = {
  emitir: "orcamento",
  revisar: null,
  aprovar: "aguardando_sinal",
  recusar: "orcamento_recusado",
  expirar: "orcamento_expirado",
  confirmar: "confirmado",
  iniciar_producao: "em_producao",
  pronto: "pronto",
  entregar: "entregue",
  cancelar: "cancelado",
};

export const APPROVAL_CHANNELS = [
  "whatsapp", "telefone", "presencial", "email", "outro",
] as const;

export const CANCELLATION_REASON_CODES = [
  "cliente_desistiu", "sem_resposta", "erro_cadastro", "sem_estoque",
  "data_inviavel", "outro",
] as const;

export const REJECTION_REASON_CODES = [
  "preco", "prazo", "sem_resposta", "escolheu_outro", "outro",
] as const;

export const SALES_ITEM_KINDS = [
  "catalogo", "personalizado", "adicional",
] as const;
export type SalesItemKind = (typeof SALES_ITEM_KINDS)[number];

export const PRICE_SOURCES = [
  "catalogo", "manual", "orcamento", "migracao",
] as const;

export const STOCK_CONSUMPTION_MODES = [
  "insumos", "produto_acabado", "revenda", "sem_controle",
] as const;

/** ORC-2026-0001 / ENC-2026-0001 a partir do contador por empresa/ano. */
export function documentNumberLabel(
  kind: SalesDocumentKind, year: number | null, number: number | null,
): string | null {
  if (year === null || number === null) return null;
  const prefix = kind === "orcamento" ? "ORC" : "ENC";
  return `${prefix}-${year}-${String(number).padStart(4, "0")}`;
}

// ------------------------------------------------- validade no fuso
interface WallParts {
  year: number; month: number; day: number;
  hour: number; minute: number; second: number;
}

function wallParts(date: Date, timeZone: string): WallParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (t: string) =>
    Number(parts.find((p) => p.type === t)?.value ?? 0);
  return {
    year: get("year"), month: get("month"), day: get("day"),
    hour: get("hour") % 24, minute: get("minute"), second: get("second"),
  };
}

/** Instante UTC correspondente a uma data/hora de parede no fuso dado. */
export function zonedTimeToUtc(wall: WallParts & { ms?: number },
  timeZone: string): Date {
  const target = Date.UTC(wall.year, wall.month - 1, wall.day,
    wall.hour, wall.minute, wall.second, wall.ms ?? 0);
  // Offset do fuso naquele instante, refinado duas vezes (DST).
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const seen = wallParts(new Date(guess), timeZone);
    const seenAsUtc = Date.UTC(seen.year, seen.month - 1, seen.day,
      seen.hour, seen.minute, seen.second);
    const offset = seenAsUtc - (guess - (guess % 1000));
    const next = target - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

export function yearInTimezone(date: Date, timeZone: string): number {
  return wallParts(date, timeZone).year;
}

/**
 * Validade do orçamento (plano §3.2): fim do dia, no fuso da empresa,
 * `validityDays` dias depois do dia da emissão. Emitir dia 16 com
 * validade de 7 dias vence no fim do dia 23 (hora local).
 */
export function quoteValidUntil(
  issuedAt: Date, validityDays: number, timeZone: string,
): Date {
  const issued = wallParts(issuedAt, timeZone);
  const base = new Date(Date.UTC(issued.year, issued.month - 1,
    issued.day + validityDays));
  return zonedTimeToUtc({
    year: base.getUTCFullYear(), month: base.getUTCMonth() + 1,
    day: base.getUTCDate(), hour: 23, minute: 59, second: 59, ms: 999,
  }, timeZone);
}

export function isQuoteExpired(
  status: string, validUntil: Date | string | null, now: Date,
): boolean {
  if (status !== "orcamento" || !validUntil) return false;
  return new Date(validUntil).getTime() < now.getTime();
}

/** Atraso é indicador derivado da data agendada, não status (§3.1). */
export function isOverdue(
  status: string, scheduledEndAt: Date | string | null,
  scheduledStartAt: Date | string | null, now: Date,
): boolean {
  if (!["aguardando_sinal", "confirmado", "em_producao", "pronto"]
    .includes(status)) return false;
  const limit = scheduledEndAt ?? scheduledStartAt;
  if (!limit) return false;
  return new Date(limit).getTime() < now.getTime();
}

// ------------------------------------------- agenda no fuso da empresa
/** Chave de dia (AAAA-MM-DD) de um instante no fuso da empresa. */
export function dateKeyInTimezone(date: Date, timeZone: string): string {
  const p = wallParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-`
    + `${String(p.day).padStart(2, "0")}`;
}

/** Soma dias a uma chave de dia (calendário, sem fuso). */
export function addDaysToDateKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const base = new Date(Date.UTC(y, m - 1, d + days));
  return `${base.getUTCFullYear()}-`
    + `${String(base.getUTCMonth() + 1).padStart(2, "0")}-`
    + `${String(base.getUTCDate()).padStart(2, "0")}`;
}

/** Início (00:00 local) de um dia no fuso da empresa, como instante UTC. */
export function startOfDayInTimezone(
  dateKey: string, timeZone: string,
): Date {
  const [y, m, d] = dateKey.split("-").map(Number);
  return zonedTimeToUtc(
    { year: y, month: m, day: d, hour: 0, minute: 0, second: 0 },
    timeZone);
}

/** Dias de calendário entre duas chaves (b − a). */
export function diffDateKeys(a: string, b: string): number {
  const toMs = (key: string) => {
    const [y, m, d] = key.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toMs(b) - toMs(a)) / 86_400_000);
}

/**
 * Próxima ocorrência do aniversário (mês/dia, ano opcional) a partir de
 * hoje no fuso da empresa. 29/02 em ano não bissexto cai em 28/02.
 * Devolve a chave do dia e em quantos dias, ou null sem aniversário.
 */
export function nextBirthday(
  month: number | null, day: number | null, now: Date, timeZone: string,
): { dateKey: string; inDays: number } | null {
  if (!month || !day) return null;
  const todayKey = dateKeyInTimezone(now, timeZone);
  const year = Number(todayKey.slice(0, 4));
  const occurrence = (y: number) => {
    const maxDay = new Date(Date.UTC(y, month, 0)).getUTCDate();
    return `${y}-${String(month).padStart(2, "0")}-`
      + `${String(Math.min(day, maxDay)).padStart(2, "0")}`;
  };
  let key = occurrence(year);
  if (diffDateKeys(todayKey, key) < 0) key = occurrence(year + 1);
  return { dateKey: key, inDays: diffDateKeys(todayKey, key) };
}
