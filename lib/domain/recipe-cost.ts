/**
 * Custo de ficha técnica (Fase 2) — função pura, decimal exato (Dec),
 * compartilhada entre prévia na tela e verdade no servidor.
 *
 * Regras (plano §2.7):
 * - Linha de ingrediente: qty convertida para a unidade base × custo
 *   vigente por unidade base. Sem custo vigente => linha com custo null,
 *   isComplete=false e o id em missingIngredientIds (nunca zero silencioso);
 *   o total soma só os custos conhecidos, sinalizado por isComplete.
 * - Linha de componente (receita composta): custo TOTAL da versão fixada
 *   × (qty normalizada para o rendimento dele ÷ yieldQty dele). Entra uma
 *   vez só — os ingredientes/diretos do componente não são somados de novo
 *   na mãe. ingredientsCost/componentsCost são só do nível atual, então
 *   totalCost = ingredientsCost + componentsCost + directCost.
 * - directCost = packaging + gas + energy + mão de obra (min/60 × rate),
 *   só os custos diretos da própria ficha.
 * - unitCost = total / rendimento; suggested = total × (1 + markup/100);
 *   marginPct = markup/(100+markup) × 100 (indicador sobre a venda).
 * - packagingDuplicateRisk: item ingrediente kind='embalagem' em qualquer
 *   seção DESTE nível e packagingCost > 0 ao mesmo tempo.
 * - Ciclo pelo caminho de recipeIds => Error('receita_ciclo: A -> B -> A');
 *   profundidade (nó folha = 1) acima de maxDepth (padrão 10) =>
 *   Error('profundidade_maxima').
 * - Conversão exata: fatores inteiros (g/kg, ml/l) e densidade em Dec;
 *   massa↔volume sem densidade => Error('densidade_necessaria');
 *   contagem↔massa/volume => Error('conversao_incompativel').
 *
 * Fase 3 (custo de produção, plano §2.2–§2.3), sem quebrar a API:
 * - totalCost passa a ser o CUSTO DE PRODUÇÃO da ficha:
 *   itens ajustados por perdas + diretos. Com premissas zeradas/ausentes o
 *   resultado é idêntico ao da Fase 2 (regressão do brownie).
 * - Perdas: itens ÷ (1 − perda/100) — divisão, não multiplicação. lossPct
 *   da ficha; nulo/ausente usa pricingDefaults.defaultLossPct; sem padrão, 0.
 * - Água como as outras utilidades: valor manual OU consumo × tarifa da
 *   empresa (pricingDefaults), nunca os dois ('utilidade_duplicada').
 *   Consumo sem tarifa => custo parcial sinalizado em missingPricingInputs
 *   e isComplete=false (nunca zero silencioso).
 * - Mão de obra: minutos/60 × valor/hora × (1 + encargos/100). laborRate
 *   null usa pricingDefaults.laborRateDefault; ausente (undefined) mantém o
 *   comportamento legado 0. Minutos > 0 sem valor/hora resolvido =>
 *   missingPricingInputs. Encargos: laborChargesPct da ficha ou o padrão.
 * - Componente entra pelo custo de produção dele (perda/diretos dele);
 *   indiretos/impostos/taxas/lucro NÃO cascateiam — são do pricing-engine,
 *   aplicados uma vez no produto final. A perda da mãe incide sobre a linha
 *   do componente (perda de outra etapa).
 */
import { Dec, type DecimalInput } from "./decimal";
import { UNITS, type UnitCode } from "./units";

export type { DecimalInput } from "./decimal";
export type { UnitCode } from "./units";

export type SectionKind =
  | "massa"
  | "recheio"
  | "cobertura"
  | "calda"
  | "montagem"
  | "embalagem"
  | "outro";

export const SECTION_KINDS: SectionKind[] = [
  "massa",
  "recheio",
  "cobertura",
  "calda",
  "montagem",
  "embalagem",
  "outro",
];

export const SECTION_TITLES: Record<SectionKind, string> = {
  massa: "Ingredientes da receita (massa/base)",
  recheio: "Ingredientes do recheio",
  cobertura: "Cobertura",
  calda: "Calda",
  montagem: "Montagem e finalização",
  embalagem: "Embalagem",
  outro: "Outro",
};

export interface IngredientCostItem {
  type: "ingrediente";
  ingredientId: string;
  name?: string;
  kind?: string;
  qty: DecimalInput;
  unit: UnitCode;
  baseUnit: UnitCode;
  /** Custo vigente por unidade base; null/ausente = custo incompleto. */
  unitCostBase: DecimalInput | null;
  densityGPerMl?: DecimalInput | null;
  priceHistoryId?: string | null;
}

export interface ComponentCostItem {
  type: "receita";
  componentRecipeId: string;
  componentVersionId: string;
  name?: string;
  qty: DecimalInput;
  unit: UnitCode;
  component: RecipeCostNode;
}

export type RecipeCostItem = IngredientCostItem | ComponentCostItem;

export interface RecipeCostSection {
  kind: SectionKind;
  title?: string;
  items: RecipeCostItem[];
}

export interface RecipeCostNode {
  recipeId: string;
  versionId?: string;
  name?: string;
  yieldQty: DecimalInput;
  yieldUnit: UnitCode;
  densityGPerMl?: DecimalInput | null;
  packagingCost?: DecimalInput;
  gasCost?: DecimalInput;
  energyCost?: DecimalInput;
  /** Água: valor manual por lote (modo manual). */
  waterCost?: DecimalInput;
  /** Água: consumo em litros (modo consumo × tarifa); exclui waterCost > 0. */
  waterLiters?: DecimalInput | null;
  /** Energia: consumo em kWh (modo consumo × tarifa); exclui energyCost > 0. */
  energyKwh?: DecimalInput | null;
  /** Gás: consumo em kg (modo consumo × tarifa); exclui gasCost > 0. */
  gasKg?: DecimalInput | null;
  /** Perda % sobre os itens; null/ausente = padrão da empresa (ou 0). */
  lossPct?: DecimalInput | null;
  laborMinutes?: DecimalInput;
  /** Valor/hora; null = padrão da empresa; ausente = 0 (legado Fase 2). */
  laborRate?: DecimalInput | null;
  /** Encargos % sobre a mão de obra; ausente = padrão da empresa (ou 0). */
  laborChargesPct?: DecimalInput | null;
  prepMinutes?: DecimalInput | null;
  ovenMinutes?: DecimalInput | null;
  restMinutes?: DecimalInput | null;
  markupPct?: DecimalInput;
  sections: RecipeCostSection[];
}

/** Padrões da empresa (configuração de precificação) p/ resolver a ficha. */
export interface RecipePricingDefaults {
  defaultLossPct?: DecimalInput | null;
  laborRateDefault?: DecimalInput | null;
  laborChargesPct?: DecimalInput | null;
  energyTariffPerKwh?: DecimalInput | null;
  gasTariffPerKg?: DecimalInput | null;
  waterTariffPerLiter?: DecimalInput | null;
}

export interface RecipeCostLine {
  type: "ingrediente" | "receita";
  ingredientId?: string;
  componentRecipeId?: string;
  componentVersionId?: string;
  name?: string;
  kind?: string;
  qty: Dec;
  unit: UnitCode;
  /** Quantidade na unidade base do ingrediente / do rendimento do componente. */
  normalizedQty: Dec;
  normalizedUnit: UnitCode;
  unitCostBase?: Dec | null;
  priceHistoryId?: string | null;
  /** Custo da linha; null quando falta custo vigente do ingrediente. */
  cost: Dec | null;
  /** Alias de `cost` (mesmo valor). */
  lineCost: Dec | null;
  isComplete: boolean;
  /** Resultado recursivo do componente (só item_type='receita'). */
  component?: RecipeCostResult;
}

export interface RecipeCostSectionResult {
  kind: SectionKind;
  title: string;
  /** Soma das linhas com custo conhecido da seção. */
  subtotal: Dec;
  items: RecipeCostLine[];
}

export interface RecipeCostResult {
  isComplete: boolean;
  missingIngredientIds: string[];
  /**
   * Premissas de precificação faltantes (ex.: 'tarifa_energia',
   * 'valor_hora_mao_de_obra'); custo parcial e isComplete=false.
   */
  missingPricingInputs: string[];
  packagingDuplicateRisk: boolean;
  sectionSubtotals: RecipeCostSectionResult[];
  /** Soma das linhas de componente deste nível (total de cada um, uma vez). */
  componentsCost: Dec;
  /** Soma das linhas de ingrediente deste nível (custos conhecidos). */
  ingredientsCost: Dec;
  /** ingredientsCost + componentsCost (antes das perdas). */
  itemsCost: Dec;
  /** Perda % efetivamente aplicada (ficha ou padrão da empresa). */
  lossPct: Dec;
  /** itemsCost ÷ (1 − lossPct/100). */
  adjustedItemsCost: Dec;
  /** adjustedItemsCost − itemsCost. */
  lossCost: Dec;
  packagingCost: Dec;
  /** Utilidades resolvidas (manual ou consumo × tarifa). */
  gasCost: Dec;
  energyCost: Dec;
  waterCost: Dec;
  /** packaging + gas + energy + water + laborCost, só desta ficha. */
  directCost: Dec;
  /** Mão de obra sem encargos. */
  laborCostBase: Dec;
  /** Encargos % efetivamente aplicados sobre a mão de obra. */
  laborChargesPct: Dec;
  /** Mão de obra com encargos. */
  laborCost: Dec;
  /** Valor/hora resolvido; null quando faltou padrão da empresa. */
  laborRateUsed: Dec | null;
  laborMinutes: Dec;
  /** prep + oven (descanso fora); null quando a ficha não informa tempos. */
  productionMinutes: Dec | null;
  yieldQty: Dec;
  /** Custo de produção do lote: adjustedItemsCost + directCost. */
  totalCost: Dec;
  unitCost: Dec;
  markupPct: Dec;
  suggestedTotal: Dec;
  suggestedUnit: Dec;
  marginPct: Dec;
  /** 1 = sem componente; +1 por nível de composição. */
  depth: number;
}

export interface LeafIngredient {
  ingredientId: string;
  name?: string;
  kind?: string;
  /** Quantidade agregada na unidade base (`unit`). */
  qty: Dec;
  unit: UnitCode;
}

const DEFAULT_MAX_DEPTH = 10;

/** Conversão exata entre unidades (mesmas regras de units.ts, em Dec). */
export function convertQtyDec(
  qty: DecimalInput,
  from: UnitCode,
  to: UnitCode,
  densityGPerMl?: DecimalInput | null,
): Dec {
  const q = Dec.from(qty);
  if (q.isNegative()) throw new Error("quantidade_invalida");
  const f = UNITS[from];
  const t = UNITS[to];
  if (!f || !t) throw new Error("conversao_incompativel");
  if (f.dimension === t.dimension) {
    return q.mul(f.factorToBase).div(t.factorToBase);
  }
  const massVolume =
    (f.dimension === "massa" && t.dimension === "volume") ||
    (f.dimension === "volume" && t.dimension === "massa");
  if (!massVolume) throw new Error("conversao_incompativel");
  if (densityGPerMl === null || densityGPerMl === undefined) {
    throw new Error("densidade_necessaria");
  }
  const density = Dec.from(densityGPerMl);
  if (!density.isPositive()) throw new Error("densidade_necessaria");
  const grams =
    f.dimension === "massa"
      ? q.mul(f.factorToBase)
      : q.mul(f.factorToBase).mul(density);
  if (t.dimension === "massa") return grams.div(t.factorToBase);
  return grams.div(density).div(t.factorToBase);
}

function nonNegative(value: DecimalInput | undefined, error: string): Dec {
  const d = value === undefined ? Dec.zero() : Dec.from(value);
  if (d.isNegative()) throw new Error(error);
  return d;
}

interface PathEntry {
  recipeId: string;
  label: string;
}

export function computeRecipeCost(
  node: RecipeCostNode,
  opts?: { maxDepth?: number; pricingDefaults?: RecipePricingDefaults | null },
): RecipeCostResult {
  const maxDepth = opts?.maxDepth ?? DEFAULT_MAX_DEPTH;
  return computeNode(node, [], maxDepth, opts?.pricingDefaults ?? null);
}

function resolveUtility(
  manual: DecimalInput | undefined,
  consumption: DecimalInput | null | undefined,
  tariff: DecimalInput | null | undefined,
  missingCode: string,
  missingInputs: string[],
): Dec {
  const manualCost = nonNegative(manual, "custo_invalido");
  if (consumption === null || consumption === undefined) return manualCost;
  const qty = nonNegative(consumption, "custo_invalido");
  if (manualCost.isPositive()) throw new Error("utilidade_duplicada");
  if (qty.isZero()) return Dec.zero();
  if (tariff === null || tariff === undefined) {
    if (!missingInputs.includes(missingCode)) missingInputs.push(missingCode);
    return Dec.zero(); // parcial sinalizado, nunca zero silencioso
  }
  const rate = Dec.from(tariff);
  if (rate.isNegative()) throw new Error("tarifa_invalida");
  return qty.mul(rate);
}

function computeNode(
  node: RecipeCostNode,
  path: PathEntry[],
  maxDepth: number,
  defaults: RecipePricingDefaults | null,
): RecipeCostResult {
  const label = node.name?.trim() || node.recipeId;
  if (path.some((p) => p.recipeId === node.recipeId)) {
    const cycle = [...path.map((p) => p.label), label].join(" -> ");
    throw new Error(`receita_ciclo: ${cycle}`);
  }
  const nextPath = [...path, { recipeId: node.recipeId, label }];
  if (nextPath.length > maxDepth) throw new Error("profundidade_maxima");

  const yieldQty = Dec.from(node.yieldQty);
  if (!yieldQty.isPositive()) throw new Error("rendimento_invalido");
  const markupPct = node.markupPct === undefined ? Dec.zero() : Dec.from(node.markupPct);
  if (markupPct.isNegative() || markupPct.cmp(500) > 0) {
    throw new Error("porcentagem_fora_da_faixa");
  }
  const missingInputs: string[] = [];
  const addMissingInput = (code: string) => {
    if (!missingInputs.includes(code)) missingInputs.push(code);
  };
  const packagingCost = nonNegative(node.packagingCost, "custo_invalido");
  const gasCost = resolveUtility(
    node.gasCost, node.gasKg, defaults?.gasTariffPerKg,
    "tarifa_gas", missingInputs,
  );
  const energyCost = resolveUtility(
    node.energyCost, node.energyKwh, defaults?.energyTariffPerKwh,
    "tarifa_energia", missingInputs,
  );
  const waterCost = resolveUtility(
    node.waterCost, node.waterLiters, defaults?.waterTariffPerLiter,
    "tarifa_agua", missingInputs,
  );
  const laborMinutes = nonNegative(node.laborMinutes, "custo_invalido");
  // laborRate null = padrão da empresa; ausente = 0 (legado); valor = ficha.
  let laborRateUsed: Dec | null;
  if (node.laborRate === null) {
    laborRateUsed =
      defaults?.laborRateDefault === null ||
      defaults?.laborRateDefault === undefined
        ? null
        : nonNegative(defaults.laborRateDefault, "custo_invalido");
  } else {
    laborRateUsed = nonNegative(node.laborRate, "custo_invalido");
  }
  if (laborRateUsed === null && laborMinutes.isPositive()) {
    addMissingInput("valor_hora_mao_de_obra");
  }
  const laborChargesPct = nonNegative(
    node.laborChargesPct ?? defaults?.laborChargesPct ?? undefined,
    "encargos_invalidos",
  );
  const laborCostBase = laborMinutes.div(60).mul(laborRateUsed ?? Dec.zero());
  const laborCost = laborCostBase.mul(
    Dec.one().add(laborChargesPct.div(100)),
  );
  const directCost = packagingCost
    .add(gasCost)
    .add(energyCost)
    .add(waterCost)
    .add(laborCost);

  const lossPctRaw = node.lossPct ?? defaults?.defaultLossPct ?? undefined;
  const lossPct = lossPctRaw === undefined ? Dec.zero() : Dec.from(lossPctRaw);
  if (lossPct.isNegative() || lossPct.cmp(100) >= 0) {
    throw new Error("perda_invalida");
  }
  const productionMinutes =
    node.prepMinutes === null || node.prepMinutes === undefined
      ? node.ovenMinutes === null || node.ovenMinutes === undefined
        ? null
        : nonNegative(node.ovenMinutes, "custo_invalido")
      : nonNegative(node.prepMinutes, "custo_invalido").add(
          nonNegative(node.ovenMinutes ?? undefined, "custo_invalido"),
        );

  const missing: string[] = [];
  const addMissing = (id: string) => {
    if (!missing.includes(id)) missing.push(id);
  };
  let ingredientsCost = Dec.zero();
  let componentsCost = Dec.zero();
  let depth = 1;
  let hasPackagingItem = false;

  const sectionSubtotals: RecipeCostSectionResult[] = (node.sections ?? []).map(
    (section) => {
      let subtotal = Dec.zero();
      const items: RecipeCostLine[] = (section.items ?? []).map((item) => {
        const qty = Dec.from(item.qty);
        if (qty.isNegative()) throw new Error("quantidade_invalida");

        if (item.type === "ingrediente") {
          if (item.kind === "embalagem") hasPackagingItem = true;
          const normalizedQty = convertQtyDec(
            qty,
            item.unit,
            item.baseUnit,
            item.densityGPerMl,
          );
          const unitCostBase =
            item.unitCostBase === null || item.unitCostBase === undefined
              ? null
              : Dec.from(item.unitCostBase);
          if (unitCostBase !== null && unitCostBase.isNegative()) {
            throw new Error("custo_invalido");
          }
          const cost = unitCostBase === null ? null : normalizedQty.mul(unitCostBase);
          if (cost === null) {
            addMissing(item.ingredientId);
          } else {
            ingredientsCost = ingredientsCost.add(cost);
            subtotal = subtotal.add(cost);
          }
          return {
            type: "ingrediente",
            ingredientId: item.ingredientId,
            name: item.name,
            kind: item.kind,
            qty,
            unit: item.unit,
            normalizedQty,
            normalizedUnit: item.baseUnit,
            unitCostBase,
            priceHistoryId: item.priceHistoryId ?? null,
            cost,
            lineCost: cost,
            isComplete: cost !== null,
          };
        }

        // Componente: rejeita ciclo também pelo id declarado no item.
        if (nextPath.some((p) => p.recipeId === item.componentRecipeId)) {
          const cycle = [
            ...nextPath.map((p) => p.label),
            item.name?.trim() || item.component.name?.trim() || item.componentRecipeId,
          ].join(" -> ");
          throw new Error(`receita_ciclo: ${cycle}`);
        }
        const componentResult = computeNode(
          item.component, nextPath, maxDepth, defaults,
        );
        depth = Math.max(depth, componentResult.depth + 1);
        const normalizedQty = convertQtyDec(
          qty,
          item.unit,
          item.component.yieldUnit,
          item.component.densityGPerMl,
        );
        const componentYield = Dec.from(item.component.yieldQty);
        const cost = componentResult.totalCost.mul(normalizedQty).div(componentYield);
        componentsCost = componentsCost.add(cost);
        subtotal = subtotal.add(cost);
        for (const id of componentResult.missingIngredientIds) addMissing(id);
        for (const code of componentResult.missingPricingInputs) {
          addMissingInput(code);
        }
        return {
          type: "receita",
          componentRecipeId: item.componentRecipeId,
          componentVersionId: item.componentVersionId,
          name: item.name ?? item.component.name,
          qty,
          unit: item.unit,
          normalizedQty,
          normalizedUnit: item.component.yieldUnit,
          cost,
          lineCost: cost,
          isComplete: componentResult.isComplete,
          component: componentResult,
        };
      });
      return {
        kind: section.kind,
        title: section.title?.trim() || SECTION_TITLES[section.kind],
        subtotal,
        items,
      };
    },
  );

  const itemsCost = ingredientsCost.add(componentsCost);
  // Perda é fração do comprado/preparado que não vira vendável: divide.
  const adjustedItemsCost = itemsCost.div(
    Dec.one().sub(lossPct.div(100)),
  );
  const lossCost = adjustedItemsCost.sub(itemsCost);
  const totalCost = adjustedItemsCost.add(directCost);
  const unitCost = totalCost.div(yieldQty);
  const factor = Dec.one().add(markupPct.div(100));
  return {
    isComplete: missing.length === 0 && missingInputs.length === 0,
    missingIngredientIds: missing,
    missingPricingInputs: missingInputs,
    packagingDuplicateRisk: hasPackagingItem && packagingCost.isPositive(),
    sectionSubtotals,
    componentsCost,
    ingredientsCost,
    itemsCost,
    lossPct,
    adjustedItemsCost,
    lossCost,
    packagingCost,
    gasCost,
    energyCost,
    waterCost,
    directCost,
    laborCostBase,
    laborChargesPct,
    laborCost,
    laborRateUsed,
    laborMinutes,
    productionMinutes,
    yieldQty,
    totalCost,
    unitCost,
    markupPct,
    suggestedTotal: totalCost.mul(factor),
    suggestedUnit: unitCost.mul(factor),
    marginPct: markupPct.div(Dec.from(100).add(markupPct)).mul(100),
    depth,
  };
}

/**
 * Explosão em ingredientes-folha (contrato p/ estoque/produção, sem baixar
 * estoque): agrega por ingredientId + unidade base, expandindo componentes
 * com escala qtyNormalizada/rendimento, embalagens incluídas.
 * `scale` multiplica a ficha inteira (ex.: scale_factor da variação).
 */
export function expandRecipeLeaves(
  node: RecipeCostNode,
  scale?: DecimalInput,
): LeafIngredient[] {
  const s = scale === undefined ? Dec.one() : Dec.from(scale);
  if (s.isNegative()) throw new Error("quantidade_invalida");
  const acc = new Map<string, LeafIngredient>();
  expandNode(node, s, [], DEFAULT_MAX_DEPTH, acc);
  return [...acc.values()];
}

function expandNode(
  node: RecipeCostNode,
  scale: Dec,
  path: PathEntry[],
  maxDepth: number,
  acc: Map<string, LeafIngredient>,
): void {
  const label = node.name?.trim() || node.recipeId;
  if (path.some((p) => p.recipeId === node.recipeId)) {
    throw new Error(`receita_ciclo: ${[...path.map((p) => p.label), label].join(" -> ")}`);
  }
  const nextPath = [...path, { recipeId: node.recipeId, label }];
  if (nextPath.length > maxDepth) throw new Error("profundidade_maxima");
  const yieldQty = Dec.from(node.yieldQty);
  if (!yieldQty.isPositive()) throw new Error("rendimento_invalido");

  for (const section of node.sections ?? []) {
    for (const item of section.items ?? []) {
      const qty = Dec.from(item.qty);
      if (qty.isNegative()) throw new Error("quantidade_invalida");
      if (item.type === "ingrediente") {
        const normalized = convertQtyDec(qty, item.unit, item.baseUnit, item.densityGPerMl);
        const leafQty = normalized.mul(scale);
        const key = `${item.ingredientId} ${item.baseUnit}`;
        const existing = acc.get(key);
        if (existing) {
          existing.qty = existing.qty.add(leafQty);
          if (!existing.name && item.name) existing.name = item.name;
          if (!existing.kind && item.kind) existing.kind = item.kind;
        } else {
          acc.set(key, {
            ingredientId: item.ingredientId,
            name: item.name,
            kind: item.kind,
            qty: leafQty,
            unit: item.baseUnit,
          });
        }
      } else {
        if (nextPath.some((p) => p.recipeId === item.componentRecipeId)) {
          const cycle = [
            ...nextPath.map((p) => p.label),
            item.name?.trim() || item.component.name?.trim() || item.componentRecipeId,
          ].join(" -> ");
          throw new Error(`receita_ciclo: ${cycle}`);
        }
        const normalized = convertQtyDec(
          qty,
          item.unit,
          item.component.yieldUnit,
          item.component.densityGPerMl,
        );
        const subScale = scale.mul(normalized).div(Dec.from(item.component.yieldQty));
        expandNode(item.component, subScale, nextPath, maxDepth, acc);
      }
    }
  }
}

/**
 * Caminho de startId até targetId seguindo edges[x] = componentes que x usa
 * (todas as versões), ou null se inalcançável. Para checar no servidor se
 * ligar mãe -> componente fecha ciclo: detectCycle(edges, componenteId, maeId)
 * devolve o caminho componente -> ... -> mãe quando há ciclo.
 * startId === targetId devolve [startId, targetId] (auto-referência).
 */
export function detectCycle(
  edges: Map<string, string[]> | Record<string, string[]>,
  startId: string,
  targetId: string,
): string[] | null {
  if (startId === targetId) return [startId, targetId];
  const get = (id: string): string[] =>
    edges instanceof Map ? (edges.get(id) ?? []) : (edges[id] ?? []);
  const visited = new Set<string>([startId]);
  const stack: { id: string; path: string[] }[] = [{ id: startId, path: [startId] }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    // Empilha ao contrário para percorrer na ordem declarada (determinístico).
    const next = get(current.id);
    for (let i = next.length - 1; i >= 0; i--) {
      const id = next[i];
      if (id === targetId) return [...current.path, id];
      if (!visited.has(id)) {
        visited.add(id);
        stack.push({ id, path: [...current.path, id] });
      }
    }
  }
  return null;
}
