/**
 * Domínio de estoque da Fase 4 (plano §3.1–3.3, §3.9).
 *
 * Regras puras, decimal exato (Dec), sem banco:
 * - saldo físico × reservado × disponível (lote vencido/quarentena/
 *   bloqueado sai do disponível, nunca some do físico);
 * - alocação FEFO (vence primeiro, sai primeiro), lote sem validade por
 *   último, empate por recebimento mais antigo e código;
 * - custo médio ponderado móvel por item/local: entrada recalcula,
 *   saída sai pelo médio e não o altera;
 * - alertas de mínimo/validade (faixas vencido/hoje/7/15/30 dias);
 * - validação de documento CPF/CNPJ (formato + dígitos verificadores).
 */
import { Dec, type DecimalInput } from "@/lib/domain/decimal";

export type LotStatus =
  | "ativo" | "quarentena" | "bloqueado" | "vencido" | "esgotado";
export type ManualLotStatus = "ativo" | "quarentena" | "bloqueado";

export interface LotState {
  id: string;
  lotCode: string | null;
  /** Status gravado (controle manual). */
  status: LotStatus;
  /** Data ISO yyyy-mm-dd ou null. */
  expiresAt: string | null;
  /** ISO timestamp do recebimento. */
  receivedAt: string;
  qtyOnHand: DecimalInput;
  qtyReserved: DecimalInput;
}

/** Data (yyyy-mm-dd) de um instante, em UTC — base das comparações. */
export function dateOf(instant: Date | string): string {
  const d = typeof instant === "string" ? new Date(instant) : instant;
  return d.toISOString().slice(0, 10);
}

/**
 * Status efetivo do lote: `esgotado` (saldo ≤ 0) e `vencido` (validade
 * anterior a hoje, com saldo) são derivados; quarentena/bloqueio são o
 * controle manual gravado.
 */
export function effectiveLotStatus(lot: LotState, today: string): LotStatus {
  if (!Dec.from(lot.qtyOnHand).isPositive()) return "esgotado";
  if (lot.expiresAt && lot.expiresAt < today) return "vencido";
  return lot.status === "vencido" || lot.status === "esgotado"
    ? "ativo"
    : lot.status;
}

/** Disponível do lote: só lote ativo e não vencido, menos o reservado. */
export function lotAvailableQty(lot: LotState, today: string): Dec {
  if (effectiveLotStatus(lot, today) !== "ativo") return Dec.zero();
  const free = Dec.from(lot.qtyOnHand).sub(lot.qtyReserved);
  return free.isPositive() ? free : Dec.zero();
}

export interface StockTotals {
  /** Tudo que existe, somando todos os lotes (inclusive vencido). */
  physical: Dec;
  reserved: Dec;
  /** Lotes ativos não vencidos, menos reservado — limita a baixa. */
  available: Dec;
  expiredQty: Dec;
  quarantineQty: Dec;
  blockedQty: Dec;
}

export function stockTotals(lots: LotState[], today: string): StockTotals {
  let physical = Dec.zero();
  let reserved = Dec.zero();
  let available = Dec.zero();
  let expiredQty = Dec.zero();
  let quarantineQty = Dec.zero();
  let blockedQty = Dec.zero();
  for (const lot of lots) {
    const onHand = Dec.from(lot.qtyOnHand);
    physical = physical.add(onHand);
    reserved = reserved.add(lot.qtyReserved);
    available = available.add(lotAvailableQty(lot, today));
    const effective = effectiveLotStatus(lot, today);
    if (effective === "vencido") expiredQty = expiredQty.add(onHand);
    if (effective === "quarentena") quarantineQty = quarantineQty.add(onHand);
    if (effective === "bloqueado") blockedQty = blockedQty.add(onHand);
  }
  return { physical, reserved, available, expiredQty, quarantineQty, blockedQty };
}

/** Ordem FEFO: menor validade; sem validade por último; recebimento; código. */
export function fefoCompare(a: LotState, b: LotState): number {
  if (a.expiresAt && b.expiresAt && a.expiresAt !== b.expiresAt) {
    return a.expiresAt < b.expiresAt ? -1 : 1;
  }
  if (a.expiresAt && !b.expiresAt) return -1;
  if (!a.expiresAt && b.expiresAt) return 1;
  if (a.receivedAt !== b.receivedAt) return a.receivedAt < b.receivedAt ? -1 : 1;
  const codeA = a.lotCode ?? "";
  const codeB = b.lotCode ?? "";
  if (codeA !== codeB) return codeA < codeB ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type AllocationMode =
  /** Consumo/venda/saída comum: só lote ativo e não vencido. */
  | "consumo"
  /** Perda/ajuste para menos: qualquer lote com saldo (inclusive vencido). */
  | "descarte"
  /** Baixa por vencimento: só lote vencido. */
  | "vencimento";

export function isAllocatable(
  lot: LotState, today: string, mode: AllocationMode,
): boolean {
  const effective = effectiveLotStatus(lot, today);
  if (mode === "consumo") return effective === "ativo";
  if (mode === "vencimento") return effective === "vencido";
  return Dec.from(lot.qtyOnHand).isPositive();
}

/** Quantidade livre do lote para o modo (saldo menos reservado). */
export function lotFreeQty(
  lot: LotState, today: string, mode: AllocationMode,
): Dec {
  if (!isAllocatable(lot, today, mode)) return Dec.zero();
  const free = Dec.from(lot.qtyOnHand).sub(lot.qtyReserved);
  return free.isPositive() ? free : Dec.zero();
}

export interface Allocation {
  lotId: string;
  qty: Dec;
}
export interface AllocationResult {
  allocations: Allocation[];
  /** O que faltou para completar o pedido (zero quando completo). */
  shortage: Dec;
}

/**
 * Aloca `qty` nos lotes em ordem FEFO (ou só no lote manual escolhido,
 * sem furar o bloqueio do modo). Nunca aloca além do livre de cada lote;
 * a falta volta explícita — baixa parcial silenciosa não existe.
 */
export function allocateFefo(
  lots: LotState[],
  qty: DecimalInput,
  opts: { today: string; mode: AllocationMode; manualLotId?: string | null },
): AllocationResult {
  let remaining = Dec.from(qty);
  if (!remaining.isPositive()) throw new Error("quantidade_invalida");
  const candidates = (opts.manualLotId
    ? lots.filter((l) => l.id === opts.manualLotId)
    : [...lots].sort(fefoCompare));
  const allocations: Allocation[] = [];
  for (const lot of candidates) {
    if (!remaining.isPositive()) break;
    const free = lotFreeQty(lot, opts.today, opts.mode);
    if (!free.isPositive()) continue;
    const take = free.cmp(remaining) <= 0 ? free : remaining;
    allocations.push({ lotId: lot.id, qty: take });
    remaining = remaining.sub(take);
  }
  return { allocations, shortage: remaining };
}

// ---------------------------------------------------------- custo médio
export interface ItemBalanceState {
  qtyOnHand: Dec;
  totalValue: Dec;
  averageUnitCost: Dec;
}

export interface MovementValuation {
  balance: ItemBalanceState;
  /** Custo total da linha, com sinal (entrada +, saída −). */
  totalCost: Dec;
  averageBefore: Dec;
  averageAfter: Dec;
}

/**
 * Aplica uma linha ao saldo valorizado. O total é a âncora:
 * `total += delta × custo da linha` e `médio = total ÷ saldo` quando o
 * saldo fica positivo — entrada vira média ponderada, saída pelo médio
 * não altera o médio, estorno de entrada recalcula sem o custo original.
 * Saldo zerado/negativo preserva o médio como referência.
 *
 * Exemplo do plano §3.3: 1.000 g a 0,020 + 2.000 g a 0,030 →
 * médio 0,026667/g; baixa de 350 g = 9,33; restam 2.650 g / 70,67.
 */
export function applyMovementToBalance(
  balance: ItemBalanceState,
  qtyDelta: DecimalInput,
  unitCost: DecimalInput,
): MovementValuation {
  const delta = Dec.from(qtyDelta);
  const cost = Dec.from(unitCost);
  if (delta.isZero()) throw new Error("quantidade_invalida");
  if (cost.isNegative()) throw new Error("custo_invalido");
  const totalCost = delta.mul(cost);
  const qtyAfter = balance.qtyOnHand.add(delta);
  const totalAfter = balance.totalValue.add(totalCost);
  const averageAfter = qtyAfter.isPositive()
    ? totalAfter.div(qtyAfter)
    : balance.averageUnitCost;
  return {
    balance: {
      qtyOnHand: qtyAfter,
      totalValue: totalAfter,
      averageUnitCost: averageAfter,
    },
    totalCost,
    averageBefore: balance.averageUnitCost,
    averageAfter,
  };
}

/** Médio após entrada (forma fechada do plano §3.3), para prévia/teste. */
export function averageAfterEntry(
  oldQty: DecimalInput,
  oldAverage: DecimalInput,
  entryQty: DecimalInput,
  entryUnitCost: DecimalInput,
): Dec {
  const old = Dec.from(oldQty);
  const entry = Dec.from(entryQty);
  const totalQty = old.add(entry);
  if (!totalQty.isPositive()) return Dec.from(oldAverage);
  return old.mul(oldAverage).add(entry.mul(entryUnitCost)).div(totalQty);
}

// --------------------------------------------------------------- alertas
export type ExpiryBucket =
  | "vencido" | "hoje" | "ate_7" | "ate_15" | "ate_30" | "ok";

export function daysUntilExpiry(expiresAt: string, today: string): number {
  const ms = Date.parse(`${expiresAt}T00:00:00Z`)
    - Date.parse(`${today}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

export function expiryBucket(expiresAt: string, today: string): ExpiryBucket {
  const days = daysUntilExpiry(expiresAt, today);
  if (days < 0) return "vencido";
  if (days === 0) return "hoje";
  if (days <= 7) return "ate_7";
  if (days <= 15) return "ate_15";
  if (days <= 30) return "ate_30";
  return "ok";
}

export type StockAlertKind =
  | "negativo" | "esgotado" | "abaixo_minimo"
  | "vencido" | "vencendo" | "quarentena" | "bloqueado";

export interface StockAlert {
  kind: StockAlertKind;
  severity: "critico" | "atencao";
  stockItemId: string;
  itemName: string;
  lotId?: string;
  lotCode?: string | null;
  qty?: string;
  expiresAt?: string;
  daysToExpiry?: number;
  message: string;
}

export interface ItemPolicyLike {
  minQty: DecimalInput | null;
  expiryAlertDays: number;
  trackStock: boolean;
}

/** Alertas de um item a partir dos lotes e da política (plano §3.1–3.2). */
export function stockAlertsForItem(
  item: { id: string; name: string; baseUnitCode: string } & ItemPolicyLike,
  lots: LotState[],
  today: string,
): StockAlert[] {
  if (!item.trackStock) return [];
  const alerts: StockAlert[] = [];
  const totals = stockTotals(lots, today);
  const unit = item.baseUnitCode;
  if (totals.physical.isNegative()) {
    alerts.push({
      kind: "negativo", severity: "critico",
      stockItemId: item.id, itemName: item.name,
      qty: totals.physical.toString(),
      message: `Saldo negativo autorizado em aberto: ${totals.physical} ${unit}. Regularize com entrada ou ajuste.`,
    });
  } else if (!totals.available.isPositive()) {
    alerts.push({
      kind: "esgotado", severity: "critico",
      stockItemId: item.id, itemName: item.name,
      qty: totals.available.toString(),
      message: totals.physical.isPositive()
        ? `Sem saldo disponível (${totals.physical} ${unit} no físico, fora do disponível por validade/quarentena/reserva).`
        : `Item esgotado: disponível 0 ${unit}.`,
    });
  } else if (item.minQty !== null
    && totals.available.cmp(item.minQty) < 0) {
    alerts.push({
      kind: "abaixo_minimo", severity: "atencao",
      stockItemId: item.id, itemName: item.name,
      qty: totals.available.toString(),
      message: `Disponível ${totals.available} ${unit} abaixo do mínimo de ${Dec.from(item.minQty)} ${unit}.`,
    });
  }
  for (const lot of lots) {
    const onHand = Dec.from(lot.qtyOnHand);
    if (!onHand.isPositive()) continue;
    const effective = effectiveLotStatus(lot, today);
    const base = {
      stockItemId: item.id, itemName: item.name,
      lotId: lot.id, lotCode: lot.lotCode, qty: onHand.toString(),
    };
    if (effective === "vencido" && lot.expiresAt) {
      alerts.push({
        ...base, kind: "vencido", severity: "critico",
        expiresAt: lot.expiresAt,
        daysToExpiry: daysUntilExpiry(lot.expiresAt, today),
        message: `Lote ${lot.lotCode ?? "sem código"} vencido em ${lot.expiresAt} com ${onHand} ${unit} — fora do disponível; baixe por vencimento/perda.`,
      });
    } else if (lot.expiresAt && effective === "ativo") {
      const days = daysUntilExpiry(lot.expiresAt, today);
      if (days <= item.expiryAlertDays) {
        alerts.push({
          ...base, kind: "vencendo",
          severity: days <= 7 ? "critico" : "atencao",
          expiresAt: lot.expiresAt, daysToExpiry: days,
          message: days === 0
            ? `Lote ${lot.lotCode ?? "sem código"} vence hoje (${onHand} ${unit}).`
            : `Lote ${lot.lotCode ?? "sem código"} vence em ${days} dia(s), ${lot.expiresAt} (${onHand} ${unit}).`,
        });
      }
    }
    if (effective === "quarentena") {
      alerts.push({
        ...base, kind: "quarentena", severity: "atencao",
        message: `Lote ${lot.lotCode ?? "sem código"} em quarentena com ${onHand} ${unit} — fora do disponível.`,
      });
    }
    if (effective === "bloqueado") {
      alerts.push({
        ...base, kind: "bloqueado", severity: "atencao",
        message: `Lote ${lot.lotCode ?? "sem código"} bloqueado com ${onHand} ${unit} — fora do disponível.`,
      });
    }
  }
  return alerts;
}

// ------------------------------------------------------- CPF/CNPJ
export type PersonType = "fisica" | "juridica";

export interface DocumentValidation {
  valid: boolean;
  /** Só dígitos, quando o formato é reconhecível. */
  normalized: string | null;
  personType: PersonType | null;
  error?: string;
}

function checkDigit(digits: string, weights: number[]): number {
  const sum = weights.reduce(
    (acc, w, i) => acc + Number(digits[i]) * w, 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

/**
 * Valida CPF (11) ou CNPJ (14): formato, dígitos repetidos e dígitos
 * verificadores. Não consulta base externa nem prova existência (§5.2).
 */
export function validateDocument(
  raw: string | null | undefined,
  personType?: PersonType | null,
): DocumentValidation {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { valid: true, normalized: null, personType: personType ?? null };
  }
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 11 && digits.length !== 14) {
    return {
      valid: false, normalized: null, personType: null,
      error: "documento deve ter 11 dígitos (CPF) ou 14 (CNPJ)",
    };
  }
  const inferred: PersonType = digits.length === 11 ? "fisica" : "juridica";
  if (personType && personType !== inferred) {
    return {
      valid: false, normalized: digits, personType: inferred,
      error: inferred === "fisica"
        ? "CPF é de pessoa física" : "CNPJ é de pessoa jurídica",
    };
  }
  if (/^(\d)\1+$/.test(digits)) {
    return {
      valid: false, normalized: digits, personType: inferred,
      error: "documento com dígitos repetidos é inválido",
    };
  }
  let valid: boolean;
  if (inferred === "fisica") {
    const d1 = checkDigit(digits, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = checkDigit(digits, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    valid = d1 === Number(digits[9]) && d2 === Number(digits[10]);
  } else {
    const d1 = checkDigit(digits, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = checkDigit(digits, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    valid = d1 === Number(digits[12]) && d2 === Number(digits[13]);
  }
  return {
    valid, normalized: digits, personType: inferred,
    error: valid ? undefined
      : `${inferred === "fisica" ? "CPF" : "CNPJ"} inválido (dígito verificador)`,
  };
}

export function formatDocument(digits: string | null | undefined): string | null {
  if (!digits) return null;
  if (digits.length === 11) {
    return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");
  }
  if (digits.length === 14) {
    return digits.replace(
      /(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5");
  }
  return digits;
}

/** JSON estável (chaves ordenadas) para o hash de idempotência. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}
