/**
 * Domínio de produção (Fase 6, etapas 1–4; plano §2.1, §2.2,
 * §3.1–§3.10, §4 etapas 1–4).
 *
 * Etapa 1: demanda por item de encomenda confirmada, uma única vez
 * por item/revisão, com data planejada e prioridade. Etapa 2:
 * ordem/fornada executável, agrupamento só de itens realmente
 * iguais, lote exato com excedente explícito, checklist, tempos,
 * capacidade e o gate do `pronto`. Etapa 3: materiais por ordem,
 * consumo parcial da reserva existente, lista de compras da falta
 * real e saída para produto acabado (excedente/manual).
 * Etapa 4: perdas/retrabalho com ocorrência, disposição de WIP,
 * notificações internas deduplicadas e relatórios operacionais.
 *
 * A reserva continua pertencendo à encomenda (Fase 5): a produção
 * consome parcelas dela sem criar segunda reserva, e item
 * personalizado/sem ficha nunca ganha ingredientes inventados.
 */
import { Dec } from "@/lib/domain/decimal";
import {
  addDaysToDateKey, dateKeyInTimezone, diffDateKeys,
} from "@/lib/domain/sales";
import { batchesForItem } from "@/lib/domain/sales-stock";

export const PRODUCTION_DEMAND_STATUSES = [
  "pendente", "planejada", "em_producao", "parcialmente_concluida",
  "concluida", "bloqueada", "cancelada", "substituida",
] as const;
export type ProductionDemandStatus =
  (typeof PRODUCTION_DEMAND_STATUSES)[number];

export const PRODUCTION_DEMAND_STATUS_LABEL:
  Record<ProductionDemandStatus, string> = {
  pendente: "Pendente",
  planejada: "Planejada",
  em_producao: "Em produção",
  parcialmente_concluida: "Parcialmente concluída",
  concluida: "Concluída",
  bloqueada: "Bloqueada",
  cancelada: "Cancelada",
  substituida: "Substituída",
};

export const PRODUCTION_DEMAND_MODES = [
  "insumos", "manual_sem_ficha", "sem_controle",
  "produto_acabado", "revenda",
] as const;
export type ProductionDemandMode =
  (typeof PRODUCTION_DEMAND_MODES)[number];

export const PRODUCTION_WARNING_LABEL: Record<string, string> = {
  sem_data: "Sem data de entrega — fila sem data, sem prazo inventado",
  sem_ficha: "Sem ficha técnica — produção manual, sem ingredientes "
    + "inventados",
  sem_controle: "Sem controle de estoque — sem reserva nem baixa "
    + "automática",
  falta_estoque: "Falta de estoque na reserva da encomenda",
  sem_dia_util: "Sem dia útil disponível antes do prazo",
  alem_do_horizonte: "Além do horizonte de geração configurado",
  data_alterada_apos_inicio: "Data da encomenda mudou depois do "
    + "início — decisão manual necessária",
  divergencia_apos_inicio: "Item mudou depois do início — demanda "
    + "iniciada não foi reescrita",
  capacidade_nao_configurada: "Capacidade diária não configurada",
  excedente_pendente_etapa3: "Excedente destinado ao estoque — "
    + "entra como produto acabado na conclusão, se a variação "
    + "controla saldo",
  excedente_para_estoque: "Excedente destinado ao estoque — "
    + "entra como produto acabado na conclusão, se a variação "
    + "controla saldo",
  falta_material: "Falta de material para concluir a ordem",
  produto_acabado_pendente: "Produto acabado aguardando entrada "
    + "em estoque (ative o controle de saldo da variação)",
  sem_responsavel: "Sem responsável atribuído",
  capacidade_excedida: "Carga estimada acima da capacidade do dia",
  disposicao_pendente: "Há produto/WIP aguardando disposição "
    + "explícita (perda, estoque, retrabalho ou outra demanda)",
};

export const CHECKLIST_STEP_KINDS = [
  "separacao", "preparo", "forno", "descanso", "montagem",
  "finalizacao", "embalagem", "conferencia", "outro",
] as const;

export interface ProductionSettings {
  workingDays: number[];
  dailyCapacityMinutes: number | null;
  defaultStartTime: string | null;
  defaultEndTime: string | null;
  leadTimeHours: number;
  generationHorizonDays: number;
  groupingWindowDays: number;
  groupingMode: "sugestao" | "automatico" | "manual";
  batchIncrement: "exato" | "0.25" | "0.5" | "1";
  surplusDestination: "nao_gerar" | "estoque" | "perda_planejada";
  deliveryBufferMinutes: number;
  requireChecklist: boolean;
  shortageCompletionAdminOnly: boolean;
}

/**
 * Padrões editáveis. Capacidade nasce null (não configurada): o
 * sistema não inventa a capacidade real da empresa (plano §4.3).
 */
export const DEFAULT_PRODUCTION_SETTINGS: ProductionSettings = {
  workingDays: [1, 2, 3, 4, 5],
  dailyCapacityMinutes: null,
  defaultStartTime: "08:00",
  defaultEndTime: "18:00",
  leadTimeHours: 24,
  generationHorizonDays: 30,
  groupingWindowDays: 1,
  groupingMode: "sugestao",
  batchIncrement: "exato",
  surplusDestination: "nao_gerar",
  deliveryBufferMinutes: 60,
  requireChecklist: true,
  shortageCompletionAdminOnly: true,
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export function validateProductionSettings(
  s: ProductionSettings,
): string | null {
  const days = [...new Set(s.workingDays)];
  if (days.length === 0 || days.length !== s.workingDays.length
    || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
    return "Dias de trabalho devem ser dias ISO únicos de 1 a 7.";
  }
  if (s.dailyCapacityMinutes !== null
    && (!Number.isInteger(s.dailyCapacityMinutes)
      || s.dailyCapacityMinutes < 1
      || s.dailyCapacityMinutes > 10080)) {
    return "Capacidade diária deve ser de 1 a 10080 minutos ou "
      + "não configurada.";
  }
  for (const t of [s.defaultStartTime, s.defaultEndTime]) {
    if (t !== null && !TIME_RE.test(t)) {
      return "Horário padrão deve ser HH:MM.";
    }
  }
  if (s.defaultStartTime && s.defaultEndTime
    && s.defaultEndTime <= s.defaultStartTime) {
    return "Horário de fim deve ser depois do início.";
  }
  if (!Number.isInteger(s.leadTimeHours)
    || s.leadTimeHours < 0 || s.leadTimeHours > 720) {
    return "Antecedência deve ser de 0 a 720 horas.";
  }
  if (!Number.isInteger(s.generationHorizonDays)
    || s.generationHorizonDays < 1 || s.generationHorizonDays > 365) {
    return "Horizonte de geração deve ser de 1 a 365 dias.";
  }
  if (!Number.isInteger(s.groupingWindowDays)
    || s.groupingWindowDays < 0 || s.groupingWindowDays > 30) {
    return "Janela de agrupamento deve ser de 0 a 30 dias.";
  }
  if (!Number.isInteger(s.deliveryBufferMinutes)
    || s.deliveryBufferMinutes < 0 || s.deliveryBufferMinutes > 10080) {
    return "Folga antes da entrega deve ser de 0 a 10080 minutos.";
  }
  return null;
}

// ------------------------------------------- classificação do item
export interface DemandItemLike {
  itemKind: string;
  productVariantId: string | null;
  recipeId: string | null;
  recipeVersionId: string | null;
  stockConsumptionMode: string;
  customization: string | null;
}

/**
 * Modo da demanda ou null quando o item não gera produção:
 * revenda e produto acabado já em estoque seguem o fluxo de
 * separação/entrega da Fase 5 (plano §3.1.5).
 */
export function classifyDemandMode(
  item: DemandItemLike,
): ProductionDemandMode | null {
  if (item.stockConsumptionMode === "revenda"
    || item.stockConsumptionMode === "produto_acabado") {
    return null;
  }
  if (item.stockConsumptionMode === "insumos"
    && item.recipeId && item.recipeVersionId) {
    return "insumos";
  }
  // Personalizado ou adicional em texto livre: demanda manual com
  // descrição/personalização, nunca ingredientes inventados (§3.1.3).
  if (item.itemKind === "personalizado" || !item.productVariantId) {
    return "manual_sem_ficha";
  }
  // Produzido de catálogo sem ficha e sem controle: tarefa manual
  // com alerta de que não há reserva nem baixa (§3.1.6).
  return "sem_controle";
}

export function demandWarnings(input: {
  mode: ProductionDemandMode;
  scheduledStartAt: Date | string | null;
  stockStatus?: string | null;
}): string[] {
  const warnings: string[] = [];
  if (!input.scheduledStartAt) warnings.push("sem_data");
  if (input.mode === "manual_sem_ficha") warnings.push("sem_ficha");
  if (input.mode === "sem_controle") {
    warnings.push("sem_ficha", "sem_controle");
  }
  if (input.stockStatus === "parcial"
    || input.stockStatus === "pendente") {
    warnings.push("falta_estoque");
  }
  return warnings;
}

/**
 * Chave estrita de agrupamento (contrato da etapa 2, plano §3.3):
 * mesma ficha/versão, variação, sabor, unidade e modo — e nenhuma
 * personalização. Personalizado/manual nunca agrupa sozinho.
 */
export function demandGroupingKey(input: {
  mode: ProductionDemandMode;
  recipeVersionId: string | null;
  productVariantId: string | null;
  flavorId: string | null;
  commercialUnit: string;
  customization: string | null;
}): string | null {
  if (input.mode !== "insumos" || !input.recipeVersionId
    || input.customization?.trim()) {
    return null;
  }
  return [
    input.recipeVersionId, input.productVariantId ?? "-",
    input.flavorId ?? "-", input.commercialUnit, input.mode,
  ].join("|");
}

// ------------------------------------------------- lotes e tempos
export interface DemandRecipeMath {
  recipeBatches: string | null;
  estimatedActiveMinutes: number | null;
  estimatedPassiveMinutes: number | null;
}

/**
 * Lotes exatos da ficha (mesma fórmula testada da Fase 5, escala
 * uma única vez) e tempos estimados rotulados: ativo =
 * max(preparo, mão de obra) × lotes; passivo = (forno + descanso)
 * × lotes (plano §3.6). Sem ficha/tempos, null — desconhecido não
 * vira zero fingido.
 */
export function demandRecipeMath(input: {
  mode: ProductionDemandMode;
  quantity: number | string;
  recipeScaleFactor: number | string | null;
  recipeYieldQty: number | string | null;
  variantYieldQty: number | string | null;
  prepMinutes: number | null;
  ovenMinutes: number | null;
  restMinutes: number | null;
  laborMinutes: number | null;
}): DemandRecipeMath {
  if (input.mode !== "insumos") {
    return {
      recipeBatches: null, estimatedActiveMinutes: null,
      estimatedPassiveMinutes: null,
    };
  }
  const batches = batchesForItem({
    quantity: input.quantity,
    recipeScaleFactor: input.recipeScaleFactor,
    recipeYieldQty: input.recipeYieldQty,
    variantYieldQty: input.variantYieldQty,
  });
  const scaled = (minutes: number | null) => minutes === null
    ? null
    : Number(Dec.from(String(minutes)).mul(batches).ceil().toString());
  const activeBase = input.prepMinutes === null
    && !input.laborMinutes
    ? null
    : Math.max(input.prepMinutes ?? 0, input.laborMinutes ?? 0);
  const passiveBase = input.ovenMinutes === null
    && input.restMinutes === null
    ? null
    : (input.ovenMinutes ?? 0) + (input.restMinutes ?? 0);
  return {
    // numeric(18,6): 6 casas, sem arredondar a fornada em silêncio.
    recipeBatches: batches.format(6),
    estimatedActiveMinutes: scaled(activeBase),
    estimatedPassiveMinutes: scaled(passiveBase),
  };
}

// ------------------------------------------ prazo, data e prioridade
export interface CapacityDayLike {
  dateKey: string;
  isOpen: boolean;
  capacityMinutes: number | null;
}

/** Prazo da demanda: entrega − antecedência − folga (plano §3.2). */
export function demandDueAt(
  scheduledStartAt: Date | string | null,
  settings: Pick<ProductionSettings,
    "leadTimeHours" | "deliveryBufferMinutes">,
): Date | null {
  if (!scheduledStartAt) return null;
  const start = new Date(scheduledStartAt).getTime();
  if (Number.isNaN(start)) return null;
  return new Date(start
    - settings.leadTimeHours * 3_600_000
    - settings.deliveryBufferMinutes * 60_000);
}

/** Dia ISO da semana (1=segunda … 7=domingo) de uma chave de dia. */
export function isoWeekdayOfDateKey(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

export function isWorkingDateKey(
  key: string,
  settings: Pick<ProductionSettings, "workingDays">,
  capacityDays: Map<string, CapacityDayLike>,
): boolean {
  const exception = capacityDays.get(key);
  if (exception) return exception.isOpen;
  return settings.workingDays.includes(isoWeekdayOfDateKey(key));
}

export interface PlannedDateResult {
  plannedDate: string | null;
  warnings: string[];
}

/**
 * Data planejada inicial: dia do prazo no fuso da empresa, recuando
 * para o dia útil/aberto anterior quando cai em folga/fechado;
 * nunca no passado (prazo vencido ou antecedência longa planeja
 * para hoje, com o atraso visível). Sem data de entrega, sem data
 * planejada inventada — fila "sem data".
 */
export function plannedDateForDemand(input: {
  dueAt: Date | null;
  now: Date;
  timezone: string;
  settings: Pick<ProductionSettings,
    "workingDays" | "generationHorizonDays">;
  capacityDays: Map<string, CapacityDayLike>;
}): PlannedDateResult {
  if (!input.dueAt) return { plannedDate: null, warnings: [] };
  const warnings: string[] = [];
  const todayKey = dateKeyInTimezone(input.now, input.timezone);
  let candidate = dateKeyInTimezone(input.dueAt, input.timezone);
  let steps = 0;
  while (!isWorkingDateKey(candidate, input.settings,
      input.capacityDays)
    && steps < 366) {
    candidate = addDaysToDateKey(candidate, -1);
    steps++;
  }
  if (steps >= 366) {
    warnings.push("sem_dia_util");
    candidate = dateKeyInTimezone(input.dueAt, input.timezone);
  }
  if (diffDateKeys(todayKey, candidate) < 0) candidate = todayKey;
  if (diffDateKeys(todayKey, candidate)
    > input.settings.generationHorizonDays) {
    warnings.push("alem_do_horizonte");
  }
  return { plannedDate: candidate, warnings };
}

/**
 * Prioridade calculada (maior = mais urgente) pela folga até o
 * prazo; ajuste manual soma por cima e fica registrado à parte.
 * Sem prazo, prioridade menor — nunca prazo inventado.
 */
export function demandPriorityScore(input: {
  dueAt: Date | null;
  now: Date;
  orderStatus: string;
}): number {
  if (["pronto", "entregue"].includes(input.orderStatus)) return 0;
  if (!input.dueAt) return 10;
  const slackHours =
    (input.dueAt.getTime() - input.now.getTime()) / 3_600_000;
  let score: number;
  if (slackHours <= 0) score = 100;
  else if (slackHours <= 24) score = 90;
  else if (slackHours <= 48) score = 80;
  else if (slackHours <= 72) score = 70;
  else if (slackHours <= 24 * 7) score = 50;
  else if (slackHours <= 24 * 14) score = 30;
  else score = 20;
  if (input.orderStatus === "em_producao") score += 5;
  return score;
}

export function isDemandOverdue(input: {
  status: string;
  plannedDate: string | null;
  dueAt: Date | string | null;
  now: Date;
  timezone: string;
}): boolean {
  if (!["pendente", "planejada", "em_producao",
    "parcialmente_concluida", "bloqueada"].includes(input.status)) {
    return false;
  }
  if (input.dueAt
    && new Date(input.dueAt).getTime() < input.now.getTime()) {
    return true;
  }
  if (input.plannedDate) {
    const todayKey = dateKeyInTimezone(input.now, input.timezone);
    return diffDateKeys(todayKey, input.plannedDate) < 0;
  }
  return false;
}

/**
 * Status inicial da demanda conforme o estado da encomenda
 * (backfill, plano §3.1.9/§4.3): confirmado planeja, em produção
 * já começou (início desconhecido), pronto/entregue é histórico
 * concluído sem nova baixa; os demais não geram demanda.
 */
export function demandStatusForOrderStatus(
  orderStatus: string,
  plannedDate: string | null,
): ProductionDemandStatus | null {
  switch (orderStatus) {
    case "confirmado":
      return plannedDate ? "planejada" : "pendente";
    case "em_producao":
      return "em_producao";
    case "pronto":
    case "entregue":
      return "concluida";
    default:
      return null;
  }
}

// -------------------------------------- ordens (etapa 2, §3.3–§3.6)
export const PRODUCTION_ORDER_STATUSES = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
  "em_andamento", "pausada", "bloqueada", "concluida", "cancelada",
] as const;
export type ProductionOrderStatus =
  (typeof PRODUCTION_ORDER_STATUSES)[number];
export const PRODUCTION_ORDER_STATUS_LABEL:
  Record<ProductionOrderStatus, string> = {
  planejada: "Planejada",
  aguardando_material: "Aguardando material",
  pronta_para_iniciar: "Pronta para iniciar",
  em_andamento: "Em andamento",
  pausada: "Pausada",
  bloqueada: "Bloqueada",
  concluida: "Concluída",
  cancelada: "Cancelada",
};
export const OPEN_PRODUCTION_ORDER_STATUSES = [
  "planejada", "aguardando_material", "pronta_para_iniciar",
  "em_andamento", "pausada", "bloqueada",
] as const;

export const PRODUCTION_STEP_STATUSES = [
  "pendente", "em_andamento", "pausada", "concluida", "ignorada",
  "bloqueada",
] as const;
export type ProductionStepStatus =
  (typeof PRODUCTION_STEP_STATUSES)[number];
export const PRODUCTION_STEP_STATUS_LABEL:
  Record<ProductionStepStatus, string> = {
  pendente: "Pendente",
  em_andamento: "Em andamento",
  pausada: "Pausada",
  concluida: "Concluída",
  ignorada: "Ignorada",
  bloqueada: "Bloqueada",
};

export const CHECKLIST_STEP_KIND_LABEL: Record<string, string> = {
  separacao: "Separação", preparo: "Preparo", forno: "Forno",
  descanso: "Descanso", montagem: "Montagem",
  finalizacao: "Finalização", embalagem: "Embalagem",
  conferencia: "Conferência", outro: "Outro",
};

/** Seção da ficha → tipo de etapa do checklist (plano §3.5). */
export const RECIPE_SECTION_STEP_KIND: Record<string, string> = {
  massa: "preparo", recheio: "preparo", cobertura: "finalizacao",
  calda: "preparo", montagem: "montagem", embalagem: "embalagem",
  outro: "outro",
};

export interface GroupableDemandLike {
  mode: string;
  groupingKey: string | null;
  customization: string | null;
  commercialUnit: string;
  plannedDate: string | null;
  name?: string;
}

/**
 * Agrupamento só de itens realmente iguais (plano §3.3): mesma
 * grouping_key estrita da etapa 1 (ficha/versão, variação, sabor,
 * unidade, modo), sem personalização e com janela de entrega
 * compatível. Personalizado/manual nunca agrupa — nem com o mesmo
 * nome. Devolve o motivo claro quando recusa (§4.2).
 */
export function groupingCompatibility(
  demands: GroupableDemandLike[],
  groupingWindowDays: number,
): { ok: true } | { ok: false; reason: string } {
  if (demands.length < 2) return { ok: true };
  const first = demands[0];
  for (const demand of demands) {
    if (demand.mode !== "insumos" || !demand.groupingKey) {
      return { ok: false, reason:
        "Item personalizado ou sem ficha não agrupa com outro: "
        + "produza como tarefa manual individual." };
    }
    if (demand.customization?.trim()) {
      return { ok: false, reason:
        "Item com personalização não agrupa automaticamente." };
    }
    if (demand.groupingKey !== first.groupingKey
      || demand.commercialUnit !== first.commercialUnit) {
      return { ok: false, reason:
        "Itens diferentes não agrupam: ficha/versão, variação, "
        + "sabor, tamanho e unidade precisam ser exatamente iguais." };
    }
  }
  const dates = demands.map((d) => d.plannedDate);
  if (dates.some((d) => d === null) && dates.some((d) => d !== null)) {
    return { ok: false, reason:
      "Janela de entrega incompatível: demanda sem data não agrupa "
      + "com demanda datada." };
  }
  const present = dates.filter((d): d is string => d !== null).sort();
  if (present.length > 1
    && diffDateKeys(present[0], present[present.length - 1])
      > groupingWindowDays) {
    return { ok: false, reason:
      `Janela de entrega incompatível: datas planejadas a mais de `
      + `${groupingWindowDays} dia(s) de distância.` };
  }
  return { ok: true };
}

export interface BatchPlan {
  exactBatches: string | null;
  plannedBatches: string | null;
  qtyAllocated: string;
  qtyPlanned: string;
  surplusQty: string;
}

/**
 * Fornada: lote exato por padrão (sem arredondar em silêncio).
 * Com incremento configurado, os lotes sobem para o próximo
 * incremento e o excedente comercial aparece explícito para
 * receber destino (estoque/perda planejada) — plano §3.3.6–7.
 * Demanda manual sem ficha não tem lote: planejado = alocado.
 */
export function productionBatchPlan(input: {
  qtyAllocated: number | string;
  exactBatches: number | string | null;
  batchIncrement: ProductionSettings["batchIncrement"];
}): BatchPlan {
  const allocated = Dec.from(String(input.qtyAllocated));
  if (input.exactBatches === null
    || input.batchIncrement === "exato") {
    return {
      exactBatches: input.exactBatches === null
        ? null : Dec.from(String(input.exactBatches)).format(6),
      plannedBatches: input.exactBatches === null
        ? null : Dec.from(String(input.exactBatches)).format(6),
      qtyAllocated: allocated.format(6),
      qtyPlanned: allocated.format(6),
      surplusQty: "0.000000",
    };
  }
  const exact = Dec.from(String(input.exactBatches));
  const increment = Dec.from(input.batchIncrement);
  const planned = exact.div(increment).ceil().mul(increment);
  // Unidades comerciais por lote, da relação exata alocada/lotes
  // (escala da variação já está dentro dos lotes exatos).
  const qtyPerBatch = allocated.div(exact);
  const qtyPlanned = planned.mul(qtyPerBatch);
  const surplus = qtyPlanned.sub(allocated);
  return {
    exactBatches: exact.format(6),
    plannedBatches: planned.format(6),
    qtyAllocated: allocated.format(6),
    qtyPlanned: qtyPlanned.format(6),
    surplusQty: (surplus.isNegative() ? Dec.zero() : surplus)
      .format(6),
  };
}

/**
 * Divide uma quantidade em fornadas iguais (última recebe o
 * resíduo de arredondamento de 6 casas, sem perder nem inventar
 * quantidade). Ex.: 30 em 2 → [15, 15]; 10 em 3 →
 * [3.333333, 3.333333, 3.333334].
 */
export function splitQuantityIntoBatches(
  qty: number | string, batchTotal: number,
): string[] {
  const total = Dec.from(String(qty));
  if (!Number.isInteger(batchTotal) || batchTotal < 1) {
    throw new Error("fornadas_invalidas");
  }
  if (batchTotal === 1) return [total.format(6)];
  const each = Dec.from(total.div(batchTotal).format(6));
  const parts: Dec[] = [];
  let assigned = Dec.zero();
  for (let i = 0; i < batchTotal - 1; i++) {
    parts.push(each);
    assigned = assigned.add(each);
  }
  parts.push(total.sub(assigned));
  return parts.map((p) => p.format(6));
}

/**
 * Tempos estimados da ordem a partir dos lotes planejados e dos
 * tempos da ficha (mesma fórmula rotulada da demanda, §3.6):
 * ativo = max(preparo, mão de obra) × lotes; passivo =
 * (forno + descanso) × lotes. Sem ficha/tempos, null.
 */
export function orderEstimatedMinutes(input: {
  plannedBatches: number | string | null;
  prepMinutes: number | null;
  ovenMinutes: number | null;
  restMinutes: number | null;
  laborMinutes: number | null;
}): { active: number | null; passive: number | null } {
  if (input.plannedBatches === null) {
    return { active: null, passive: null };
  }
  const batches = Dec.from(String(input.plannedBatches));
  const scaled = (minutes: number | null) => minutes === null
    ? null
    : Number(Dec.from(String(minutes)).mul(batches).ceil().toString());
  const activeBase = input.prepMinutes === null && !input.laborMinutes
    ? null
    : Math.max(input.prepMinutes ?? 0, input.laborMinutes ?? 0);
  const passiveBase = input.ovenMinutes === null
    && input.restMinutes === null
    ? null
    : (input.ovenMinutes ?? 0) + (input.restMinutes ?? 0);
  return { active: scaled(activeBase), passive: scaled(passiveBase) };
}

/** Duração real descontando pausas; início desconhecido → null. */
export function elapsedSeconds(input: {
  startedAt: Date | string | null;
  endedAt: Date;
  pausedSeconds: number;
  pausedAt?: Date | string | null;
}): number | null {
  if (!input.startedAt) return null;
  const start = new Date(input.startedAt).getTime();
  if (Number.isNaN(start)) return null;
  let paused = input.pausedSeconds;
  if (input.pausedAt) {
    paused += Math.max(0, Math.floor(
      (input.endedAt.getTime()
        - new Date(input.pausedAt).getTime()) / 1000));
  }
  return Math.max(0,
    Math.floor((input.endedAt.getTime() - start) / 1000) - paused);
}

export function isProductionOrderOverdue(input: {
  status: string;
  plannedDate: string | null;
  dueAt: Date | string | null;
  now: Date;
  timezone: string;
}): boolean {
  if (!(OPEN_PRODUCTION_ORDER_STATUSES as readonly string[])
    .includes(input.status)) return false;
  if (input.dueAt
    && new Date(input.dueAt).getTime() < input.now.getTime()) {
    return true;
  }
  if (input.plannedDate) {
    const todayKey = dateKeyInTimezone(input.now, input.timezone);
    return diffDateKeys(todayKey, input.plannedDate) < 0;
  }
  return false;
}

/**
 * Gate do `pronto` (plano §3.5.4): a encomenda só fica pronta
 * quando toda demanda obrigatória vigente está concluída com
 * quantidade boa suficiente. Sem demanda produzível, não há gate.
 */
export function readyGateBlockers(demands: {
  name: string;
  status: string;
  qtyRequired: number | string;
  qtyCompletedGood: number | string;
}[]): { name: string; missingQty: string }[] {
  return demands
    .filter((d) => d.status !== "concluida"
      || Dec.from(String(d.qtyCompletedGood))
        .cmp(String(d.qtyRequired)) < 0)
    .map((d) => ({
      name: d.name,
      missingQty: Dec.from(String(d.qtyRequired))
        .sub(String(d.qtyCompletedGood)).format(6),
    }));
}

/**
 * Carga × capacidade do dia/responsável (estimativa rotulada,
 * §3.6): acima de 100% alerta, não bloqueia; sem capacidade
 * configurada, nenhum percentual é inventado.
 */
export function capacityLoad(input: {
  loadMinutes: number;
  unknownLoadCount: number;
  capacityMinutes: number | null;
}) {
  return {
    loadMinutes: input.loadMinutes,
    unknownLoadCount: input.unknownLoadCount,
    capacityMinutes: input.capacityMinutes,
    capacityConfigured: input.capacityMinutes !== null,
    overCapacity: input.capacityMinutes !== null
      && input.loadMinutes > input.capacityMinutes,
    utilizationPct: input.capacityMinutes
      ? Math.round((input.loadMinutes / input.capacityMinutes)
        * 1000) / 10
      : null,
  };
}

// --------------------------------- materiais e compras (etapa 3, §3.4/§3.7)
/**
 * Pendência de material da ordem: o que ainda falta reservar/
 * consumir depois do já consumido e do já reservado (encomenda +
 * reserva própria). Nunca negativa: consumo extra de fornada
 * complementar não vira pendência negativa.
 */
export function materialPendingQty(input: {
  qtyRequired: number | string;
  qtyConsumed: number | string;
  qtyReservedOrders?: number | string;
  qtyReservedOwn?: number | string;
}): Dec {
  const pending = Dec.from(String(input.qtyRequired))
    .sub(String(input.qtyConsumed))
    .sub(String(input.qtyReservedOrders ?? 0))
    .sub(String(input.qtyReservedOwn ?? 0));
  return pending.isPositive() ? pending : Dec.zero();
}

/**
 * Falta real de compras da produção (plano §3.4): parte da
 * pendência NÃO reservada — somar a necessidade bruta ao
 * disponível já líquido de reservas contaria a reserva duas
 * vezes. Compra em aberto só abate quando utilizável (chegada
 * prevista até a data necessária); chegada incerta não entra.
 */
export function productionShoppingShortage(input: {
  qtyPendingUnreserved: number | string;
  qtyAvailableFree: number | string;
  qtyOnOrderUsable: number | string;
}): Dec {
  const shortage = Dec.from(String(input.qtyPendingUnreserved))
    .sub(String(input.qtyAvailableFree))
    .sub(String(input.qtyOnOrderUsable));
  return shortage.isPositive() ? shortage : Dec.zero();
}

/**
 * Alvo acumulado de consumo de uma parcela (alocação ou
 * excedente) após contabilizar boa+perdida: proporcional à
 * quantidade contabilizada, fechando exatamente no necessário
 * quando a parcela é totalmente contabilizada. O incremento da
 * conclusão é alvo acumulado − já consumido da parcela, então
 * conclusão parcial + restante nunca baixa duas vezes.
 */
export function materialConsumptionTarget(input: {
  qtyNeeded: number | string;
  qtyAllocated: number | string;
  qtyAccountedAfter: number | string;
}): Dec {
  const needed = Dec.from(String(input.qtyNeeded));
  const allocated = Dec.from(String(input.qtyAllocated));
  const accounted = Dec.from(String(input.qtyAccountedAfter));
  if (!needed.isPositive() || !allocated.isPositive()
    || !accounted.isPositive()) return Dec.zero();
  if (accounted.cmp(allocated) >= 0) return needed;
  return needed.mul(accounted).div(allocated);
}

export const PRODUCTION_SURPLUS_STATUS_LABEL: Record<string, string> = {
  nenhum: "Sem excedente",
  pendente_etapa3: "Excedente aguardando conclusão",
  pendente_estoque: "Excedente aguardando entrada em estoque",
  parcialmente_em_estoque: "Excedente parcialmente em estoque",
  em_estoque: "Excedente em estoque",
  perda_planejada_registrada: "Perda planejada registrada",
};


// ------------------------- perdas, retrabalho e disposição (etapa 4)
export const PRODUCTION_INCIDENT_KINDS = [
  "perda_material", "perda_produto", "retrabalho",
  "falta_material", "equipamento", "atraso", "outro",
  "disposicao_wip",
] as const;
export type ProductionIncidentKind =
  (typeof PRODUCTION_INCIDENT_KINDS)[number];
export const PRODUCTION_INCIDENT_KIND_LABEL:
  Record<ProductionIncidentKind, string> = {
  perda_material: "Perda de material",
  perda_produto: "Perda de produto",
  retrabalho: "Retrabalho",
  falta_material: "Falta de material",
  equipamento: "Equipamento",
  atraso: "Atraso",
  outro: "Outra ocorrência",
  disposicao_wip: "Disposição de WIP/produto",
};
export const PRODUCTION_DISPOSITION_LABEL: Record<string, string> = {
  perda: "Perda/descartar",
  estoque: "Produto acabado para estoque",
  retrabalho: "Retrabalho (ordem filha)",
  outra_demanda: "Aproveitar em outra demanda",
  mista: "Disposição mista",
  nenhuma: "Sem disposição",
};
export const PRODUCTION_DISPOSITION_STATUS_LABEL:
  Record<string, string> = {
  nenhuma: "Sem disposição pendente",
  pendente: "Disposição pendente",
  parcial: "Disposição parcial",
  registrada: "Disposição registrada",
};

/**
 * Fecha a saída contabilizada de uma parcela: boa + perdida +
 * retrabalho + excedente precisa fechar com o produzido registrado
 * (plano §4.2). Retrabalho conta como saída da ordem original e
 * entrada da ordem filha — nunca some nem conta duas vezes como
 * quantidade boa da demanda.
 */
export function productionOutputBalance(input: {
  qtyPlanned: number | string;
  qtyGood: number | string;
  qtyLost: number | string;
  qtyRework?: number | string;
  qtySurplusGood?: number | string;
  qtyCancelledRemaining?: number | string;
}) {
  const accounted = Dec.from(String(input.qtyGood))
    .add(String(input.qtyLost))
    .add(String(input.qtyRework ?? 0))
    .add(String(input.qtySurplusGood ?? 0))
    .add(String(input.qtyCancelledRemaining ?? 0));
  const missing = Dec.from(String(input.qtyPlanned)).sub(accounted);
  return {
    accounted,
    missing: missing.isPositive() ? missing : Dec.zero(),
    excess: missing.isPositive() ? Dec.zero() : missing.neg(),
    closes: missing.cmp(Dec.from("0.000001")) <= 0
      && missing.cmp(Dec.from("-0.000001")) >= 0,
  };
}

/** Percentual de perda operacional; sem base, null (não inventa). */
export function productionLossPct(input: {
  qtyGood: number | string;
  qtyLost: number | string;
}): number | null {
  const good = Dec.from(String(input.qtyGood));
  const lost = Dec.from(String(input.qtyLost));
  const total = good.add(lost);
  if (!total.isPositive()) return null;
  return Math.round(Number(lost.div(total).mul(1000).toString())) / 10;
}

export const PRODUCTION_NOTIFICATION_TYPES = [
  "producao_atrasada", "producao_bloqueada",
  "producao_sem_responsavel", "producao_falta_material",
  "producao_capacidade_excedida", "producao_hoje",
  "producao_disposicao_pendente",
] as const;
export const PRODUCTION_NOTIFICATION_LABEL: Record<string, string> = {
  producao_atrasada: "Produção atrasada",
  producao_bloqueada: "Produção bloqueada",
  producao_sem_responsavel: "Produção sem responsável",
  producao_falta_material: "Falta de material na produção",
  producao_capacidade_excedida: "Capacidade de produção excedida",
  producao_hoje: "Produção de hoje",
  producao_disposicao_pendente: "Disposição de produção pendente",
};
