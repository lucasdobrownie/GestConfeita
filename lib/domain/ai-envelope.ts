/**
 * Envelope de citação do assistente (Fase 10, etapa 1; plano
 * fase10 §2.2, §3.3, §3.4).
 *
 * Toda resposta numérica carrega o envelope gerado pelo
 * servidor (ferramenta, fonte, definição/fórmula, período,
 * fuso, asOf, cobertura/truncamento). A linha de fonte exibida
 * é montada daqui, nunca escrita livremente pelo modelo.
 *
 * Dinheiro é normalizado para centavos inteiros + rótulo de
 * moeda (os módulos misturam centavos e reais decimais; sem
 * normalização a IA erra por 100×). A conferência de números
 * citados compara valores monetários/percentuais do texto da
 * resposta contra os envelopes recebidos: número fora do
 * envelope é inventado e a resposta é substituída pela
 * apresentação direta dos dados (rede de segurança da etapa 2,
 * já exercitada na base).
 */
import { Dec } from "@/lib/domain/decimal";
import type { AiSensitivity } from "@/lib/domain/ai-permissions";

export interface AiMoney {
  cents: number;
  currency: "BRL";
  label: string;
}

export function formatMoneyCents(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency", currency: "BRL",
  });
}

/** Centavos inteiros já normalizados -> dinheiro citável. */
export function moneyFromCents(cents: number): AiMoney {
  if (!Number.isInteger(cents)) {
    throw new Error("centavos_devem_ser_inteiros");
  }
  return { cents, currency: "BRL", label: formatMoneyCents(cents) };
}

/**
 * Reais decimais (numeric do banco, número ou texto pt-BR) ->
 * centavos inteiros com decimal exato, half-up só no centavo.
 */
export function centsFromReais(value: number | string): number {
  const scaled = Dec.from(value).mul(100);
  const text = scaled.format(0);
  return Number(text);
}

export function moneyFromReais(value: number | string): AiMoney {
  return moneyFromCents(centsFromReais(value));
}

export interface AiCitationEnvelope {
  ferramenta: string;
  fonte: {
    /** Rótulo exibido na linha de fonte (ex.: "Financeiro"). */
    rotulo: string;
    /** Repositório/consulta de origem (auditoria, não exibição). */
    repositorio: string;
    entidades: string[];
  };
  /** Definição/fórmula citável do número. */
  definicao: string;
  periodo: { de: string; ate: string; rotulo: string } | null;
  timezone: string;
  /** Instante da consulta (ISO), gerado pelo servidor. */
  asOf: string;
  cobertura: {
    completo: boolean;
    truncado: boolean;
    linhas: number;
    limite: number | null;
  };
  permissoesAplicadas: AiSensitivity[];
  avisos: string[];
  /** Dados da ferramenta, já filtrados pela permissão. */
  dados: unknown;
}

export interface AiEnvelopeInput {
  ferramenta: string;
  fonteRotulo: string;
  repositorio: string;
  entidades?: string[];
  definicao: string;
  periodo?: { de: string; ate: string; rotulo: string } | null;
  timezone: string;
  asOf: Date | string;
  cobertura?: Partial<AiCitationEnvelope["cobertura"]>;
  permissoesAplicadas: AiSensitivity[];
  avisos?: string[];
  dados: unknown;
}

export function buildEnvelope(
  input: AiEnvelopeInput,
): AiCitationEnvelope {
  return {
    ferramenta: input.ferramenta,
    fonte: {
      rotulo: input.fonteRotulo,
      repositorio: input.repositorio,
      entidades: input.entidades ?? [],
    },
    definicao: input.definicao,
    periodo: input.periodo ?? null,
    timezone: input.timezone,
    asOf: input.asOf instanceof Date
      ? input.asOf.toISOString() : input.asOf,
    cobertura: {
      completo: input.cobertura?.completo ?? true,
      truncado: input.cobertura?.truncado ?? false,
      linhas: input.cobertura?.linhas ?? 0,
      limite: input.cobertura?.limite ?? null,
    },
    permissoesAplicadas: input.permissoesAplicadas,
    avisos: input.avisos ?? [],
    dados: input.dados,
  };
}

/**
 * Linha de fonte exibida sob a resposta, montada do envelope:
 * "Fonte: Financeiro · dezembro até hoje · America/Recife ·
 * gerado em 17/12/2026 às 09:00".
 */
export function formatCitationLine(
  envelope: AiCitationEnvelope,
): string {
  const generated = new Intl.DateTimeFormat("pt-BR", {
    timeZone: envelope.timezone,
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  }).format(new Date(envelope.asOf));
  const parts = [`Fonte: ${envelope.fonte.rotulo}`];
  if (envelope.periodo) parts.push(envelope.periodo.rotulo);
  parts.push(envelope.timezone, `gerado em ${generated}`);
  if (envelope.cobertura.truncado) {
    parts.push(
      `lista truncada em ${envelope.cobertura.limite ?? envelope.cobertura.linhas}`);
  }
  return parts.join(" · ");
}

// -------------------------------------- conferência de números citados

const MONEY_RE =
  /R\$\s*(-?\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|-?\d+(?:,\d{1,2})?)/g;
const PERCENT_RE = /(-?\d+(?:[.,]\d+)?)\s*%/g;

function parsePtBrNumber(text: string): number {
  return Number(text.replace(/\./g, "").replace(",", "."));
}

export interface CitedNumbers {
  moneyCents: number[];
  percents: { value: number; decimals: number }[];
}

/** Valores monetários (R$) e percentuais escritos num texto. */
export function extractCitedNumbers(text: string): CitedNumbers {
  const moneyCents: number[] = [];
  for (const match of text.matchAll(MONEY_RE)) {
    moneyCents.push(centsFromReais(parsePtBrNumber(match[1])));
  }
  const percents: CitedNumbers["percents"] = [];
  for (const match of text.matchAll(PERCENT_RE)) {
    const raw = match[1];
    const decimals = raw.includes(",") || raw.includes(".")
      ? raw.split(/[.,]/)[1].length : 0;
    percents.push({ value: parsePtBrNumber(raw), decimals });
  }
  return { moneyCents, percents };
}

interface EnvelopeNumbers {
  moneyCents: Set<number>;
  percents: number[];
}

/**
 * Números citáveis dos envelopes: dinheiro só de campo marcado
 * em centavos (`cents`, `*Cents`, `*Centavos`) — número solto
 * não vira dinheiro, para não aceitar erro de 100×; percentual
 * de campo `*Pct`/`*Percent*`/`percentual`.
 */
function collectEnvelopeNumbers(
  envelopes: AiCitationEnvelope[],
): EnvelopeNumbers {
  const moneyCents = new Set<number>();
  const percents: number[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (/cents$|centavos$/i.test(key) && Number.isInteger(value)) {
        moneyCents.add(value);
      }
      if (/pct$|percent/i.test(key)) percents.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
      return;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.cents === "number"
          && record.currency === "BRL") {
        moneyCents.add(record.cents);
      }
      for (const [k, v] of Object.entries(record)) walk(v, k);
    }
  };
  for (const envelope of envelopes) walk(envelope.dados, "");
  return { moneyCents, percents };
}

export interface CitedNumberCheck {
  ok: boolean;
  inventedMoneyCents: number[];
  inventedPercents: number[];
}

/**
 * Confere o texto da resposta contra os envelopes: todo R$
 * citado precisa existir em centavos no envelope e todo %
 * precisa ser o arredondamento de um percentual do envelope
 * (na precisão escrita). Sem envelope, qualquer número
 * monetário/percentual é inventado.
 */
export function checkCitedNumbers(
  text: string, envelopes: AiCitationEnvelope[],
): CitedNumberCheck {
  const cited = extractCitedNumbers(text);
  const known = collectEnvelopeNumbers(envelopes);
  const inventedMoneyCents = cited.moneyCents
    .filter((cents) => !known.moneyCents.has(cents));
  const inventedPercents = cited.percents
    .filter(({ value, decimals }) => !known.percents.some(
      (knownValue) =>
        Number(knownValue.toFixed(decimals)) === value))
    .map(({ value }) => value);
  return {
    ok: inventedMoneyCents.length === 0
      && inventedPercents.length === 0,
    inventedMoneyCents,
    inventedPercents,
  };
}
