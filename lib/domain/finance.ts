/**
 * Domínio financeiro (Fase 7, etapa 1; plano fase7 §2–§3).
 *
 * Dinheiro é inteiro em centavos em todo o domínio: nenhuma soma,
 * alocação ou saldo passa por ponto flutuante. As regras aqui são as
 * mesmas que os triggers da migração 024 repetem no banco — o
 * repositório usa o domínio para responder com erro codificado antes
 * de gravar, e o banco garante nem por SQL direto.
 *
 * - Título (a receber/pagar) tem status derivado do alocado líquido.
 * - Baixa é dinheiro realizado numa conta; alocação liga baixa a
 *   título (parcial, múltipla); sobra sem alocação é adiantamento.
 * - Estorno é baixa inversa ligada à original; histórico nunca some.
 * - Transferência entre contas próprias é neutra: não é receita nem
 *   despesa no fluxo realizado.
 * - Fluxo previsto soma títulos abertos por vencimento sobre o saldo
 *   realizado, com atrasados destacados — previsão não é caixa.
 */
import { Dec } from "@/lib/domain/decimal";
import { centsToNumeric, fromCents, toCents } from "@/lib/domain/sales-totals";

export { centsToNumeric, fromCents, toCents };

export class FinanceError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export type EntryKind = "receber" | "pagar";
export type EntryStatus = "aberto" | "parcial" | "baixado" | "cancelado";
export type SettlementDirection = "entrada" | "saida";
export type SettlementKind = "normal" | "estorno" | "transferencia";
export type CategoryKind =
  | "receita" | "custo" | "despesa" | "adiantamento" | "ativo";

/**
 * Categorias do sistema (plano de contas padrão protegido). Espelho
 * da semeadura SQL em 024_finance_core.sql — manter em sincronia.
 * Não é dado fictício de negócio: é estrutura, sem valores.
 */
export const SYSTEM_CATEGORIES: ReadonlyArray<{
  systemKey: string; kind: CategoryKind; name: string;
  parentKey: string | null; sortOrder: number;
}> = [
  { systemKey: "receita_operacional", kind: "receita", name: "Receita operacional", parentKey: null, sortOrder: 10 },
  { systemKey: "venda_produtos", kind: "receita", name: "Venda de produtos", parentKey: "receita_operacional", sortOrder: 11 },
  { systemKey: "taxa_entrega", kind: "receita", name: "Taxa de entrega", parentKey: "receita_operacional", sortOrder: 12 },
  { systemKey: "retencao_cancelamento", kind: "receita", name: "Retenção de cancelamento", parentKey: "receita_operacional", sortOrder: 13 },
  { systemKey: "outras_receitas", kind: "receita", name: "Outras receitas", parentKey: null, sortOrder: 19 },
  { systemKey: "custo_produtos", kind: "custo", name: "Custo dos produtos", parentKey: null, sortOrder: 20 },
  { systemKey: "cmv", kind: "custo", name: "CMV (custo dos produtos vendidos)", parentKey: "custo_produtos", sortOrder: 21 },
  { systemKey: "perdas", kind: "custo", name: "Perdas", parentKey: "custo_produtos", sortOrder: 22 },
  { systemKey: "embalagens", kind: "custo", name: "Embalagens", parentKey: "custo_produtos", sortOrder: 23 },
  { systemKey: "frete_compra", kind: "custo", name: "Frete de compra", parentKey: "custo_produtos", sortOrder: 24 },
  { systemKey: "despesas_operacionais", kind: "despesa", name: "Despesas operacionais", parentKey: null, sortOrder: 30 },
  { systemKey: "aluguel", kind: "despesa", name: "Aluguel", parentKey: "despesas_operacionais", sortOrder: 31 },
  { systemKey: "utilidades", kind: "despesa", name: "Energia, água e internet", parentKey: "despesas_operacionais", sortOrder: 32 },
  { systemKey: "equipe", kind: "despesa", name: "Equipe", parentKey: "despesas_operacionais", sortOrder: 33 },
  { systemKey: "marketing", kind: "despesa", name: "Marketing", parentKey: "despesas_operacionais", sortOrder: 34 },
  { systemKey: "custo_entrega", kind: "despesa", name: "Custo de entrega", parentKey: "despesas_operacionais", sortOrder: 35 },
  { systemKey: "impostos", kind: "despesa", name: "Impostos", parentKey: "despesas_operacionais", sortOrder: 36 },
  { systemKey: "despesas_financeiras", kind: "despesa", name: "Despesas financeiras", parentKey: null, sortOrder: 40 },
  { systemKey: "taxas_pagamento", kind: "despesa", name: "Taxas de pagamento", parentKey: "despesas_financeiras", sortOrder: 41 },
  { systemKey: "taxas_bancarias", kind: "despesa", name: "Taxas bancárias", parentKey: "despesas_financeiras", sortOrder: 42 },
  { systemKey: "outras_despesas", kind: "despesa", name: "Outras despesas", parentKey: null, sortOrder: 49 },
  { systemKey: "adiantamento_cliente", kind: "adiantamento", name: "Adiantamento de cliente", parentKey: null, sortOrder: 50 },
  { systemKey: "credito_fornecedor", kind: "adiantamento", name: "Crédito/adiantamento a fornecedor", parentKey: null, sortOrder: 51 },
  { systemKey: "estoque_insumos", kind: "ativo", name: "Estoque de insumos", parentKey: null, sortOrder: 60 },
];

/** Converte valor monetário para centavos exigindo centavo exato. */
export function exactCents(value: number | string): number {
  const scaled = Dec.from(value).mul(100);
  if (scaled.den !== 1n) {
    throw new FinanceError("valor_centavos",
      "Valor deve fechar em centavos exatos (máximo 2 casas decimais).");
  }
  const cents = Number(scaled.num);
  if (!Number.isSafeInteger(cents)) {
    throw new FinanceError("valor_centavos", "Valor fora da faixa suportada.");
  }
  return cents;
}

export function requirePositiveCents(value: number | string): number {
  const cents = exactCents(value);
  if (cents <= 0) {
    throw new FinanceError("valor_invalido", "Valor deve ser maior que zero.");
  }
  return cents;
}

/** Categorias aceitas por tipo de título (plano §3.1–§3.2). */
export function categoryKindsForEntry(kind: EntryKind): CategoryKind[] {
  return kind === "receber"
    ? ["receita", "adiantamento"]
    : ["custo", "despesa", "adiantamento", "ativo"];
}

export function categoryKindsForSettlement(
  direction: SettlementDirection,
): CategoryKind[] {
  return direction === "entrada"
    ? ["receita", "adiantamento", "ativo"]
    : ["custo", "despesa", "adiantamento", "ativo"];
}

export interface EntryBalanceInput {
  amountCents: number;
  allocatedCents: number;
  cancelled?: boolean;
}

export function entryStatus(e: EntryBalanceInput): EntryStatus {
  if (e.cancelled) return "cancelado";
  if (e.allocatedCents >= e.amountCents) return "baixado";
  if (e.allocatedCents > 0) return "parcial";
  return "aberto";
}

export function entryOpenCents(e: EntryBalanceInput): number {
  return e.cancelled ? 0 : Math.max(e.amountCents - e.allocatedCents, 0);
}

export interface AllocationRequest {
  entryId: string;
  amountCents: number;
}

export interface AllocationPlan {
  allocations: AllocationRequest[];
  allocatedCents: number;
  /** Sobra da baixa sem título: adiantamento/crédito identificado. */
  advanceCents: number;
}

/**
 * Valida um plano de alocação de uma baixa contra os títulos abertos.
 * Soma das alocações ≤ baixa; cada alocação ≤ aberto do título;
 * direção da baixa compatível com o tipo do título.
 */
export function planAllocations(input: {
  direction: SettlementDirection;
  settlementCents: number;
  allocations: AllocationRequest[];
  entries: Array<{
    id: string; kind: EntryKind; amountCents: number;
    allocatedCents: number; cancelled?: boolean;
  }>;
}): AllocationPlan {
  const expectedKind: EntryKind =
    input.direction === "entrada" ? "receber" : "pagar";
  const byId = new Map(input.entries.map((e) => [e.id, e]));
  const seen = new Set<string>();
  let allocated = 0;
  for (const a of input.allocations) {
    if (a.amountCents <= 0) {
      throw new FinanceError("alocacao_invalida",
        "Alocação deve ser maior que zero.");
    }
    if (seen.has(a.entryId)) {
      throw new FinanceError("alocacao_duplicada",
        "Título repetido na mesma baixa: some os valores.");
    }
    seen.add(a.entryId);
    const entry = byId.get(a.entryId);
    if (!entry) {
      throw new FinanceError("titulo_nao_encontrado",
        "Título da alocação não encontrado nesta empresa.");
    }
    if (entry.cancelled) {
      throw new FinanceError("titulo_cancelado",
        "Título cancelado não recebe baixa.");
    }
    if (entry.kind !== expectedKind) {
      throw new FinanceError("alocacao_incompativel",
        input.direction === "entrada"
          ? "Entrada de dinheiro só quita título a receber."
          : "Saída de dinheiro só quita título a pagar.");
    }
    if (a.amountCents > entryOpenCents(entry)) {
      throw new FinanceError("alocacao_maior_que_titulo",
        "Alocação maior que o saldo aberto do título.");
    }
    allocated += a.amountCents;
  }
  if (allocated > input.settlementCents) {
    throw new FinanceError("alocacao_maior_que_baixa",
      "Soma das alocações maior que o valor da baixa.");
  }
  return {
    allocations: input.allocations,
    allocatedCents: allocated,
    advanceCents: input.settlementCents - allocated,
  };
}

/**
 * Sugestão de alocação: quita títulos na ordem de vencimento (mais
 * antigo primeiro) até acabar o valor da baixa. A pessoa confirma.
 */
export function suggestAllocations(
  settlementCents: number,
  entries: Array<{
    id: string; dueDate: string; amountCents: number;
    allocatedCents: number; cancelled?: boolean;
  }>,
): AllocationPlan {
  const ordered = [...entries]
    .filter((e) => !e.cancelled && entryOpenCents(e) > 0)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate)
      || a.id.localeCompare(b.id));
  let remaining = settlementCents;
  const allocations: AllocationRequest[] = [];
  for (const e of ordered) {
    if (remaining <= 0) break;
    const amount = Math.min(remaining, entryOpenCents(e));
    allocations.push({ entryId: e.id, amountCents: amount });
    remaining -= amount;
  }
  return {
    allocations,
    allocatedCents: settlementCents - remaining,
    advanceCents: remaining,
  };
}

/** Quanto ainda pode ser estornado de uma baixa. */
export function reversalRemainingCents(
  settlementCents: number, reversedCents: number,
): number {
  return Math.max(settlementCents - reversedCents, 0);
}

export interface SettlementLike {
  direction: SettlementDirection;
  settlementKind: SettlementKind;
  amountCents: number;
}

/** Saldo reconstruível da conta: abertura + entradas − saídas. */
export function accountBalanceCents(
  openingCents: number, settlements: SettlementLike[],
): number {
  return settlements.reduce(
    (acc, s) => acc + (s.direction === "entrada"
      ? s.amountCents : -s.amountCents),
    openingCents);
}

export interface CashFlowSummary {
  /** Entradas realizadas que não são transferência (líquidas de estorno). */
  inflowCents: number;
  outflowCents: number;
  netCents: number;
  transferInCents: number;
  transferOutCents: number;
}

/**
 * Fluxo realizado: transferência entre contas próprias é neutra e
 * fica fora de entrada/saída; estorno entra com o sinal da sua
 * direção (desfaz a original sem apagar histórico).
 */
export function summarizeCashFlow(
  settlements: SettlementLike[],
): CashFlowSummary {
  let inflow = 0, outflow = 0, transferIn = 0, transferOut = 0;
  for (const s of settlements) {
    if (s.settlementKind === "transferencia") {
      if (s.direction === "entrada") transferIn += s.amountCents;
      else transferOut += s.amountCents;
    } else if (s.direction === "entrada") inflow += s.amountCents;
    else outflow += s.amountCents;
  }
  return {
    inflowCents: inflow, outflowCents: outflow,
    netCents: inflow - outflow,
    transferInCents: transferIn, transferOutCents: transferOut,
  };
}

export interface ForecastEntry {
  kind: EntryKind;
  dueDate: string; // YYYY-MM-DD
  openCents: number;
}

export interface ForecastBucket {
  date: string;
  receivableCents: number;
  payableCents: number;
  netCents: number;
  /** Saldo realizado + previsto acumulado até esta data. */
  projectedBalanceCents: number;
}

export interface ForecastSummary {
  overdueReceivableCents: number;
  overduePayableCents: number;
  dueTodayReceivableCents: number;
  dueTodayPayableCents: number;
  buckets: ForecastBucket[];
}

/**
 * Fluxo previsto por vencimento sobre o saldo realizado. Atrasados
 * (vencimento < hoje) e vencendo hoje são destacados à parte; os
 * buckets futuros acumulam a partir do saldo realizado incluindo
 * atrasados e hoje (dinheiro que já deveria ter entrado/saído).
 */
export function forecastCashFlow(input: {
  balanceCents: number;
  today: string; // YYYY-MM-DD
  entries: ForecastEntry[];
}): ForecastSummary {
  let overdueR = 0, overdueP = 0, todayR = 0, todayP = 0;
  const byDate = new Map<string, { r: number; p: number }>();
  for (const e of input.entries) {
    if (e.openCents <= 0) continue;
    if (e.dueDate < input.today) {
      if (e.kind === "receber") overdueR += e.openCents;
      else overdueP += e.openCents;
    } else if (e.dueDate === input.today) {
      if (e.kind === "receber") todayR += e.openCents;
      else todayP += e.openCents;
    }
    const bucket = byDate.get(e.dueDate) ?? { r: 0, p: 0 };
    if (e.kind === "receber") bucket.r += e.openCents;
    else bucket.p += e.openCents;
    byDate.set(e.dueDate, bucket);
  }
  // Atrasados acumulam na data de hoje para a projeção não fingir
  // que vencem no passado.
  const merged = new Map<string, { r: number; p: number }>();
  for (const [date, v] of byDate) {
    const key = date < input.today ? input.today : date;
    const cur = merged.get(key) ?? { r: 0, p: 0 };
    cur.r += v.r; cur.p += v.p;
    merged.set(key, cur);
  }
  let projected = input.balanceCents;
  const buckets: ForecastBucket[] = [...merged.keys()].sort()
    .map((date) => {
      const v = merged.get(date)!;
      const net = v.r - v.p;
      projected += net;
      return {
        date, receivableCents: v.r, payableCents: v.p, netCents: net,
        projectedBalanceCents: projected,
      };
    });
  return {
    overdueReceivableCents: overdueR, overduePayableCents: overdueP,
    dueTodayReceivableCents: todayR, dueTodayPayableCents: todayP,
    buckets,
  };
}

/** Soma meses a uma data YYYY-MM-DD prendendo o dia ao fim do mês. */
export function addMonthsClamped(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const total = (y * 12 + (m - 1)) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return `${year}-${String(month).padStart(2, "0")}-`
    + String(day).padStart(2, "0");
}

/**
 * Divide um total em N parcelas fechando em centavos: parcelas
 * iguais e a diferença de arredondamento na última (plano §3.4).
 * A geração persistida é da etapa 3; a regra já fica no domínio.
 */
export function splitInstallments(input: {
  totalCents: number;
  count: number;
  firstDueDate: string;
  intervalMonths?: number;
}): Array<{ number: number; amountCents: number; dueDate: string }> {
  if (!Number.isInteger(input.count) || input.count < 2
    || input.count > 360) {
    throw new FinanceError("parcelas_invalidas",
      "Parcelamento exige de 2 a 360 parcelas.");
  }
  if (input.totalCents < input.count) {
    throw new FinanceError("parcelas_invalidas",
      "Total menor que um centavo por parcela.");
  }
  const base = Math.floor(input.totalCents / input.count);
  const interval = input.intervalMonths ?? 1;
  return Array.from({ length: input.count }, (_, i) => ({
    number: i + 1,
    amountCents: i === input.count - 1
      ? input.totalCents - base * (input.count - 1)
      : base,
    dueDate: addMonthsClamped(input.firstDueDate, i * interval),
  }));
}
