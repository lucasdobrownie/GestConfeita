/**
 * Domínio de clientes e configurações de venda (Fase 5, etapa 1;
 * plano §2.1, §2.2, §3.7).
 *
 * Puro e testável: normalização/validação de telefone (BR), e-mail,
 * documento (reaproveita CPF/CNPJ da Fase 4), aniversário sem ano,
 * tags, máscara de documento para listas e padrões de configuração.
 * Nada aqui acessa banco nem inventa dado: duplicidade é decidida no
 * repositório com os valores normalizados daqui.
 */
import {
  formatDocument, validateDocument, type PersonType,
} from "@/lib/domain/stock";

export { formatDocument, validateDocument };
export type { PersonType };

export const CUSTOMER_STATUSES = ["ativo", "inativo", "bloqueado"] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];
export const CUSTOMER_SOURCES = [
  "manual", "indicacao", "instagram", "whatsapp", "loja", "migracao",
  "outro",
] as const;
export type CustomerSource = (typeof CUSTOMER_SOURCES)[number];
export const CONTACT_KINDS = ["whatsapp", "telefone", "email"] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

/** Nome que substitui o original na anonimização (LGPD, plano §3.7). */
export const ANONYMIZED_CUSTOMER_NAME = "Cliente anonimizado";

// ------------------------------------------------------------- telefone
export interface PhoneValidation {
  valid: boolean;
  /** Só dígitos com DDI 55 (12 ou 13), pronto para busca e link wa.me. */
  normalized: string | null;
  /** Ex.: (81) 99999-1234 / (81) 3333-4444. */
  display: string | null;
  error?: string;
}

/**
 * Telefone brasileiro: aceita com/sem máscara, com/sem DDI 55.
 * Fixo = DDD + 8 dígitos (começa 2–5); celular = DDD + 9 (começa 9).
 * Número estrangeiro não é aceito nesta etapa (operação é BR); recusar
 * com erro claro é melhor que normalizar errado e duplicar cadastro.
 */
export function normalizePhoneBR(
  raw: string | null | undefined,
): PhoneValidation {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { valid: false, normalized: null, display: null,
      error: "telefone vazio" };
  }
  let digits = raw.replace(/\D/g, "");
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  if (!/^55\d{10,11}$/.test(digits)) {
    return { valid: false, normalized: null, display: null,
      error: "telefone deve ter DDD + número (fixo 8 ou celular 9 dígitos)" };
  }
  const ddd = digits.slice(2, 4);
  const subscriber = digits.slice(4);
  if (ddd[0] === "0" || ddd === "00") {
    return { valid: false, normalized: null, display: null,
      error: "DDD inválido" };
  }
  if (subscriber.length === 9 && subscriber[0] !== "9") {
    return { valid: false, normalized: null, display: null,
      error: "celular de 9 dígitos deve começar com 9" };
  }
  if (subscriber.length === 8 && !"2345".includes(subscriber[0])) {
    return { valid: false, normalized: null, display: null,
      error: "telefone fixo de 8 dígitos deve começar com 2, 3, 4 ou 5" };
  }
  if (/^(\d)\1+$/.test(subscriber)) {
    return { valid: false, normalized: null, display: null,
      error: "telefone com dígitos repetidos é inválido" };
  }
  const cut = subscriber.length - 4;
  return {
    valid: true,
    normalized: digits,
    display: `(${ddd}) ${subscriber.slice(0, cut)}-${subscriber.slice(cut)}`,
  };
}

export function formatPhoneBR(
  normalized: string | null | undefined,
): string | null {
  if (!normalized) return null;
  const r = normalizePhoneBR(normalized);
  return r.valid ? r.display : normalized;
}

// --------------------------------------------------------------- e-mail
export interface EmailValidation {
  valid: boolean;
  normalized: string | null;
  error?: string;
}

export function normalizeEmail(
  raw: string | null | undefined,
): EmailValidation {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { valid: false, normalized: null, error: "e-mail vazio" };
  }
  const normalized = raw.trim().toLowerCase();
  // Validação pragmática: um @, parte local sem espaço, domínio com ponto
  // e TLD de 2+ letras. Não prova existência da caixa.
  if (normalized.length > 254
    || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(normalized)
    || normalized.includes("..")) {
    return { valid: false, normalized: null, error: "e-mail inválido" };
  }
  return { valid: true, normalized };
}

/** Normaliza um contato conforme o tipo; erro vem pronto para a API. */
export function normalizeContactValue(
  kind: ContactKind, raw: string,
): { valid: boolean; normalized: string | null; error?: string } {
  if (kind === "email") return normalizeEmail(raw);
  const phone = normalizePhoneBR(raw);
  return { valid: phone.valid, normalized: phone.normalized,
    error: phone.error };
}

/** Grupo de duplicidade: whatsapp e telefone são o mesmo número. */
export function contactDuplicateGroup(kind: ContactKind): string {
  return kind === "email" ? "email" : "fone";
}

// ------------------------------------------------------------ documento
/** Máscara para listas (plano §3.7): CPF ***.***.123-** · CNPJ **.***.***​/0001-**. */
export function maskDocument(
  document: string | null | undefined,
): string | null {
  if (!document) return null;
  // A view operacional já entrega o documento parcialmente mascarado
  // para papéis sem acesso a dados pessoais. Preserve essa máscara:
  // não há dígitos suficientes para reconstruir o tipo com segurança.
  if (/^\*{3}\.\*{3}\.\d{3}-\*{2}$/.test(document)
      || /^\*{2}\.\*{3}\.\*{3}\/\d{4}-\*{2}$/.test(document)) {
    return document;
  }
  // Normalize antes de decidir CPF/CNPJ para aceitar documentos
  // completos em formato numérico ou pontuado.
  const digits = document.replace(/\D/g, "");
  if (digits.length === 11) return `***.***.${digits.slice(6, 9)}-**`;
  if (digits.length === 14) {
    return `**.***.***/${digits.slice(8, 12)}-**`;
  }
  return "***";
}

// ----------------------------------------------------------- aniversário
export interface Birthday {
  month: number | null;
  day: number | null;
  year: number | null;
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Aniversário pode vir só com dia/mês (sem ano). Devolve a mensagem de
 * erro ou null quando válido (inclusive tudo vazio = não informado).
 */
export function validateBirthday(
  b: Birthday, today: Date = new Date(),
): string | null {
  const { month, day, year } = b;
  if (month === null && day === null && year === null) return null;
  if (month === null || day === null) {
    return "aniversário precisa de dia e mês (o ano é opcional)";
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    return "mês de aniversário inválido";
  }
  if (!Number.isInteger(day) || day < 1 || day > DAYS_IN_MONTH[month - 1]) {
    return "dia de aniversário inválido para o mês";
  }
  if (year !== null) {
    if (!Number.isInteger(year) || year < 1900
      || year > today.getFullYear()) {
      return "ano de aniversário inválido";
    }
    if (month === 2 && day === 29 && !isLeapYear(year)) {
      return "29 de fevereiro só existe em ano bissexto";
    }
    // Data completa no futuro não é aniversário de quem já nasceu.
    const born = new Date(Date.UTC(year, month - 1, day));
    const now = new Date(Date.UTC(
      today.getFullYear(), today.getMonth(), today.getDate()));
    if (born > now) return "data de nascimento no futuro";
  }
  return null;
}

// ----------------------------------------------------------------- tags
/** Tags: apara, remove vazias/duplicadas (sem diferenciar caixa), limita. */
export function normalizeTags(
  tags: string[] | null | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim().replace(/\s+/g, " ").slice(0, 40);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 20) break;
  }
  return out;
}

// ------------------------------------------------------------------- UF
export const BRAZILIAN_UFS = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS",
  "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC",
  "SP", "SE", "TO",
] as const;

export function normalizeUf(
  raw: string | null | undefined,
): { valid: boolean; uf: string | null; error?: string } {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { valid: true, uf: null };
  }
  const uf = raw.trim().toUpperCase();
  if (!(BRAZILIAN_UFS as readonly string[]).includes(uf)) {
    return { valid: false, uf: null, error: "UF inválida" };
  }
  return { valid: true, uf };
}

export function normalizeZipCode(
  raw: string | null | undefined,
): { valid: boolean; zip: string | null; error?: string } {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { valid: true, zip: null };
  }
  const zip = raw.replace(/\D/g, "");
  if (zip.length !== 8) {
    return { valid: false, zip: null, error: "CEP deve ter 8 dígitos" };
  }
  return { valid: true, zip };
}

// ------------------------------------------- configurações de venda
export interface SalesSettings {
  timezone: string;
  quoteValidityDays: number;
  depositRequiredPct: number;
  depositMinAmount: number;
  defaultDeliveryFee: number;
  discountLimitPct: number;
  allowConfirmWithShortage: boolean;
  allowDeliveryWithBalance: boolean;
  quoteTerms: string | null;
  cancellationTerms: string | null;
  messageTemplates: Record<string, string>;
  quoteExpiringNoticeDays: number;
  birthdayNoticeDays: number;
}

/**
 * Padrões quando a empresa ainda não configurou nada. São ponto de
 * partida editável por owner/admin — nunca apresentados como regra da
 * empresa; o documento copia snapshot ao emitir (etapa 2).
 */
export const DEFAULT_SALES_SETTINGS: SalesSettings = {
  timezone: "America/Sao_Paulo",
  quoteValidityDays: 7,
  depositRequiredPct: 50,
  depositMinAmount: 0,
  defaultDeliveryFee: 0,
  discountLimitPct: 10,
  allowConfirmWithShortage: false,
  allowDeliveryWithBalance: false,
  quoteTerms: null,
  cancellationTerms: null,
  messageTemplates: {},
  quoteExpiringNoticeDays: 2,
  birthdayNoticeDays: 7,
};

export function isValidTimezone(tz: string): boolean {
  if (tz === "UTC") return true;
  try {
    return Intl.supportedValuesOf("timeZone").includes(tz);
  } catch {
    try {
      new Intl.DateTimeFormat("pt-BR", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }
}

/** Valida configuração completa; devolve erro ou null. */
export function validateSalesSettings(s: SalesSettings): string | null {
  if (!isValidTimezone(s.timezone)) return "fuso horário inválido";
  if (!Number.isInteger(s.quoteValidityDays)
    || s.quoteValidityDays < 1 || s.quoteValidityDays > 365) {
    return "validade do orçamento deve ficar entre 1 e 365 dias";
  }
  for (const [label, v] of [
    ["percentual do sinal", s.depositRequiredPct],
    ["limite de desconto sem administrador", s.discountLimitPct],
  ] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      return `${label} deve ficar entre 0 e 100%`;
    }
  }
  for (const [label, v] of [
    ["sinal mínimo", s.depositMinAmount],
    ["taxa de entrega padrão", s.defaultDeliveryFee],
  ] as const) {
    if (!Number.isFinite(v) || v < 0) return `${label} não pode ser negativo`;
  }
  if (!Number.isInteger(s.quoteExpiringNoticeDays)
    || s.quoteExpiringNoticeDays < 0 || s.quoteExpiringNoticeDays > 30) {
    return "prazo de alerta de orçamento vencendo deve ficar entre 0 e 30 dias";
  }
  if (!Number.isInteger(s.birthdayNoticeDays)
    || s.birthdayNoticeDays < 0 || s.birthdayNoticeDays > 60) {
    return "prazo de alerta de aniversário deve ficar entre 0 e 60 dias";
  }
  for (const [key, text] of Object.entries(s.messageTemplates)) {
    if (!/^[a-z0-9_]{1,60}$/.test(key)) {
      return `chave de modelo de mensagem inválida: ${key}`;
    }
    if (typeof text !== "string" || text.length > 2000) {
      return `modelo de mensagem "${key}" é longo demais`;
    }
  }
  return null;
}
