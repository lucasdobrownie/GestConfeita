import type { Database, Tx } from "@/lib/db/client";
import {
  audit, mapDbError, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  rereadRowTx, requireCosts,
} from "@/lib/repositories/permissions";
import { slugify, type UnitCode } from "@/lib/domain/units";
import { Dec } from "@/lib/domain/decimal";
import {
  computeRecipeCost, convertQtyDec, detectCycle, SECTION_TITLES,
  type RecipeCostLine, type RecipeCostNode, type RecipeCostResult, type SectionKind,
} from "@/lib/domain/recipe-cost";
import { ApiError, type RecipeInput, type VariantLinkInput } from "@/lib/validation";

/**
 * Receitas/fichas técnicas (Fase 2). O servidor recalcula tudo: custo,
 * normalização de quantidades, ciclo e profundidade nunca vêm do navegador.
 * Composição mora na versão; editar publicada clona para novo rascunho.
 */

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const dec = (v: unknown): Dec => Dec.from(String(v ?? 0));

function mapDomainError(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.startsWith("receita_ciclo")) {
    const path = msg.replace(/^receita_ciclo:?\s*/, "");
    throw new ApiError(400, "receita_ciclo",
      `Ciclo de receitas: ${path || "uma receita não pode usar a si mesma como componente"}.`);
  }
  if (msg === "profundidade_maxima") {
    throw new ApiError(400, "profundidade_maxima",
      "Profundidade máxima de composição atingida (10 níveis de receitas compostas).");
  }
  if (msg === "densidade_necessaria") {
    throw new ApiError(400, "densidade_necessaria",
      "Conversão entre massa e volume exige densidade (g/ml) cadastrada.");
  }
  if (msg === "conversao_incompativel") {
    throw new ApiError(400, "conversao_invalida",
      "Unidade incompatível: contagem (un) não converte para massa/volume.");
  }
  if (msg === "porcentagem_fora_da_faixa") {
    throw new ApiError(400, "dados_invalidos", "markupPct: deve ficar entre 0 e 500 (% de lucro sobre o custo).");
  }
  if (msg === "rendimento_invalido") {
    throw new ApiError(400, "dados_invalidos", "yieldQty: rendimento deve ser maior que zero.");
  }
  if (msg === "quantidade_invalida" || msg === "custo_invalido") {
    throw new ApiError(400, "dados_invalidos", "Quantidades e custos não podem ser negativos.");
  }
  throw e;
}

function computeCost(node: RecipeCostNode): RecipeCostResult {
  try {
    return computeRecipeCost(node);
  } catch (e) {
    return mapDomainError(e);
  }
}

/**
 * Impacto de precificação (Fase 3): publicar versão e trocar vínculo/escala
 * geram revisões de preço, sem alterar preço de venda. Import dinâmico para
 * evitar ciclo (pricing.ts usa loadVersionNode daqui).
 */
async function pricingImpact() {
  return import("./pricing");
}

function normalizeQty(qty: number, from: UnitCode, to: UnitCode, density: unknown): Dec {
  try {
    return convertQtyDec(qty, from, to, density === null || density === undefined ? null : String(density));
  } catch (e) {
    return mapDomainError(e);
  }
}

// ---------- Serialização de custo (Dec nunca vaza cru p/ JSON) ----------
function serializeLine(line: RecipeCostLine): Record<string, unknown> {
  return {
    type: line.type,
    ingredientId: line.ingredientId ?? null,
    componentRecipeId: line.componentRecipeId ?? null,
    componentVersionId: line.componentVersionId ?? null,
    name: line.name ?? null,
    kind: line.kind ?? null,
    qty: line.qty.toNumber(),
    unit: line.unit,
    unitCode: line.unit,
    normalizedQty: line.normalizedQty.toNumber(),
    normalizedUnit: line.normalizedUnit,
    normalizedUnitCode: line.normalizedUnit,
    unitCostBase: line.unitCostBase ? line.unitCostBase.toNumber() : null,
    priceHistoryId: line.priceHistoryId ?? null,
    cost: line.cost ? line.cost.toNumber() : null,
    costFormatted: line.cost ? line.cost.format(2) : null,
    lineCost: line.lineCost ? line.lineCost.toNumber() : null,
    lineCostFormatted: line.lineCost ? line.lineCost.format(2) : null,
    isComplete: line.isComplete,
    ...(line.component ? { component: serializeRecipeCost(line.component) } : {}),
  };
}

export function serializeRecipeCost(cost: RecipeCostResult): Record<string, unknown> {
  const money = (d: Dec) => d.toNumber();
  const fmt = (d: Dec) => d.format(2);
  return {
    isComplete: cost.isComplete,
    missingIngredientIds: cost.missingIngredientIds,
    packagingDuplicateRisk: cost.packagingDuplicateRisk,
    sectionSubtotals: cost.sectionSubtotals.map((s) => ({
      kind: s.kind,
      title: s.title,
      subtotal: money(s.subtotal),
      subtotalFormatted: fmt(s.subtotal),
      items: s.items.map(serializeLine),
    })),
    itemsCost: money(cost.itemsCost),
    itemsCostFormatted: fmt(cost.itemsCost),
    adjustedItemsCost: money(cost.adjustedItemsCost),
    adjustedItemsCostFormatted: fmt(cost.adjustedItemsCost),
    lossPct: money(cost.lossPct),
    lossPctFormatted: fmt(cost.lossPct),
    lossCost: money(cost.lossCost),
    lossCostFormatted: fmt(cost.lossCost),
    packagingCost: money(cost.packagingCost),
    gasCost: money(cost.gasCost),
    energyCost: money(cost.energyCost),
    waterCost: money(cost.waterCost),
    waterCostFormatted: fmt(cost.waterCost),
    laborCostBase: money(cost.laborCostBase),
    laborChargesPct: money(cost.laborChargesPct),
    laborRateUsed: cost.laborRateUsed ? money(cost.laborRateUsed) : null,
    missingPricingInputs: cost.missingPricingInputs,
    productionMinutes: cost.productionMinutes ? money(cost.productionMinutes) : null,
    yieldQty: money(cost.yieldQty),
    componentsCost: money(cost.componentsCost),
    componentsCostFormatted: fmt(cost.componentsCost),
    ingredientsCost: money(cost.ingredientsCost),
    ingredientsCostFormatted: fmt(cost.ingredientsCost),
    directCost: money(cost.directCost),
    directCostFormatted: fmt(cost.directCost),
    laborCost: money(cost.laborCost),
    laborCostFormatted: fmt(cost.laborCost),
    totalCost: money(cost.totalCost),
    totalCostFormatted: fmt(cost.totalCost),
    unitCost: money(cost.unitCost),
    unitCostFormatted: fmt(cost.unitCost),
    markupPct: money(cost.markupPct),
    markupPctFormatted: fmt(cost.markupPct),
    suggestedTotal: money(cost.suggestedTotal),
    suggestedTotalFormatted: fmt(cost.suggestedTotal),
    suggestedUnit: money(cost.suggestedUnit),
    suggestedUnitFormatted: fmt(cost.suggestedUnit),
    marginPct: money(cost.marginPct),
    marginPctFormatted: fmt(cost.marginPct),
    depth: cost.depth,
  };
}

// ---------- Nó de custo a partir do banco ----------
/**
 * Monta o RecipeCostNode recursivo de uma versão, com o custo vigente do
 * ingrediente (lateral join no histórico de preço) e o priceHistoryId.
 */
export async function loadVersionNode(
  tx: Tx, ctx: Ctx, versionId: string, path: string[] = [],
): Promise<RecipeCostNode> {
  const v = (await tx.query(
    `select v.*, r.name as recipe_name from public.recipe_versions_operational v
     join public.recipes r on r.company_id=v.company_id and r.id=v.recipe_id
     where v.company_id=$1 and v.id=$2`, [ctx.companyId, versionId])).rows[0] as any;
  if (!v) throw new ApiError(404, "versao_nao_encontrada", "Versão de receita não encontrada nesta empresa.");
  if (path.includes(v.recipe_id)) {
    throw new ApiError(400, "receita_ciclo", `Ciclo de receitas envolvendo "${v.recipe_name}".`);
  }
  const sections = (await tx.query(
    `select * from public.recipe_sections where company_id=$1 and recipe_version_id=$2
     order by sort_order, created_at`, [ctx.companyId, versionId])).rows as any[];
  const items = (await tx.query(
    `select i.*, ing.name as ingredient_name, ing.kind as ingredient_kind,
       ing.base_unit_code as ingredient_base_unit, ing.density_g_per_ml as ingredient_density,
       ph.id as price_history_id, ph.unit_cost_base,
       cr.name as component_name
     from public.recipe_items i
     join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
     left join public.ingredients ing on ing.company_id=i.company_id and ing.id=i.ingredient_id
     left join public.recipes cr on cr.company_id=i.company_id and cr.id=i.component_recipe_id
     left join lateral (
       select h.id, h.unit_cost_base from public.ingredient_price_history h
       where h.company_id=i.company_id and h.ingredient_id=i.ingredient_id and h.deleted_at is null
         and h.valid_from <= now() and (h.valid_to is null or h.valid_to > now())
       order by h.valid_from desc, h.created_at desc limit 1
     ) ph on true
     where i.company_id=$1 and s.recipe_version_id=$2
     order by s.sort_order, s.created_at, i.sort_order, i.created_at`,
    [ctx.companyId, versionId])).rows as any[];

  const node: RecipeCostNode = {
    recipeId: v.recipe_id,
    versionId: v.id,
    name: v.recipe_name,
    yieldQty: String(v.yield_qty),
    yieldUnit: v.yield_unit_code as UnitCode,
    densityGPerMl: v.density_g_per_ml === null ? null : String(v.density_g_per_ml),
    packagingCost: String(v.packaging_cost ?? 0),
    gasCost: String(v.gas_cost ?? 0),
    energyCost: String(v.energy_cost ?? 0),
    waterCost: String(v.water_cost ?? 0),
    waterLiters: v.water_liters === null || v.water_liters === undefined ? null : String(v.water_liters),
    energyKwh: v.energy_kwh === null || v.energy_kwh === undefined ? null : String(v.energy_kwh),
    gasKg: v.gas_kg === null || v.gas_kg === undefined ? null : String(v.gas_kg),
    lossPct: v.loss_pct === null || v.loss_pct === undefined ? null : String(v.loss_pct),
    laborMinutes: v.labor_minutes ?? 0,
    // null = padrão da empresa (Fase 3); valor gravado é o da ficha.
    laborRate: v.labor_rate === null || v.labor_rate === undefined ? null : String(v.labor_rate),
    prepMinutes: v.prep_minutes ?? null,
    ovenMinutes: v.oven_minutes ?? null,
    restMinutes: v.rest_minutes ?? null,
    markupPct: String(v.markup_pct ?? 0),
    sections: [],
  };
  for (const s of sections) {
    const sectionItems: RecipeCostNode["sections"][number]["items"] = [];
    for (const i of items.filter((x) => x.section_id === s.id)) {
      if (i.item_type === "ingrediente") {
        sectionItems.push({
          type: "ingrediente",
          ingredientId: i.ingredient_id,
          name: i.ingredient_name ?? undefined,
          kind: i.ingredient_kind ?? undefined,
          qty: String(i.qty),
          unit: i.unit_code as UnitCode,
          baseUnit: (i.ingredient_base_unit ?? i.normalized_unit_code) as UnitCode,
          unitCostBase: i.unit_cost_base === null || i.unit_cost_base === undefined
            ? null : String(i.unit_cost_base),
          densityGPerMl: i.ingredient_density === null || i.ingredient_density === undefined
            ? null : String(i.ingredient_density),
          priceHistoryId: i.price_history_id ?? null,
        });
      } else {
        const component = await loadVersionNode(tx, ctx, i.component_version_id, [...path, v.recipe_id]);
        sectionItems.push({
          type: "receita",
          componentRecipeId: i.component_recipe_id,
          componentVersionId: i.component_version_id,
          name: i.component_name ?? component.name,
          qty: String(i.qty),
          unit: i.unit_code as UnitCode,
          component,
        });
      }
    }
    node.sections.push({ kind: s.kind as SectionKind, title: s.title, items: sectionItems });
  }
  return node;
}

// ---------- Resolução do payload (valida vínculos e normaliza no servidor) ----------
interface ResolvedItem {
  type: "ingrediente" | "receita";
  ingredientId: string | null;
  componentRecipeId: string | null;
  componentVersionId: string | null;
  qty: number;
  unitCode: UnitCode;
  normalizedQty: Dec;
  normalizedUnitCode: UnitCode;
  notes: string | null;
}
interface ResolvedSection {
  kind: SectionKind;
  title: string;
  instructions: string | null;
  items: ResolvedItem[];
}

async function assertNoCycle(
  tx: Tx, ctx: Ctx, motherId: string, motherName: string, componentIds: string[],
) {
  if (!componentIds.length) return;
  const names = new Map<string, string>();
  for (const r of (await tx.query(
    `select id, name from public.recipes where company_id=$1`, [ctx.companyId])).rows as any[]) {
    names.set(r.id, r.name);
  }
  names.set(motherId, motherName);
  const edges = new Map<string, string[]>();
  for (const e of (await tx.query(
    `select distinct v.recipe_id as mother_id, i.component_recipe_id
     from public.recipe_items i
     join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
     join public.recipe_versions_operational v on v.company_id=s.company_id and v.id=s.recipe_version_id
     where i.company_id=$1 and i.item_type='receita'`, [ctx.companyId])).rows as any[]) {
    const list = edges.get(e.mother_id) ?? [];
    if (!list.includes(e.component_recipe_id)) list.push(e.component_recipe_id);
    edges.set(e.mother_id, list);
  }
  for (const componentId of [...new Set(componentIds)]) {
    const path = detectCycle(edges, componentId, motherId);
    if (path) {
      const label = [motherName, ...path.map((id) => names.get(id) ?? id)].join(" -> ");
      throw new ApiError(400, "receita_ciclo", `Ciclo de receitas: ${label}.`);
    }
  }
}

async function resolvePayload(
  tx: Tx, ctx: Ctx, data: RecipeInput, motherId?: string,
): Promise<{ sections: ResolvedSection[]; node: RecipeCostNode; cost: RecipeCostResult }> {
  if (!(data.yieldQty > 0)) throw new ApiError(400, "dados_invalidos", "yieldQty: rendimento deve ser maior que zero.");
  if (data.markupPct < 0 || data.markupPct > 500) {
    throw new ApiError(400, "dados_invalidos", "markupPct: deve ficar entre 0 e 500 (% de lucro sobre o custo).");
  }
  // Seções são únicas por kind na versão: payload com kind repetido funde.
  const merged: { kind: SectionKind; title?: string | null; instructions?: string | null; items: RecipeInput["sections"][number]["items"] }[] = [];
  for (const s of data.sections ?? []) {
    const found = merged.find((m) => m.kind === s.kind);
    if (found) {
      found.items.push(...(s.items ?? []));
      if (!found.title && s.title) found.title = s.title;
      if (!found.instructions && s.instructions) found.instructions = s.instructions;
    } else {
      merged.push({ kind: s.kind, title: s.title, instructions: s.instructions, items: [...(s.items ?? [])] });
    }
  }
  const allItems = merged.flatMap((s) => s.items);
  for (const i of allItems) {
    if (!(i.qty > 0)) throw new ApiError(400, "dados_invalidos", "qty: quantidade do item deve ser maior que zero.");
  }

  const ingredientIds = [...new Set(allItems.filter((i) => i.type === "ingrediente")
    .map((i) => (i as { ingredientId: string }).ingredientId))];
  const ingredients = new Map<string, any>();
  if (ingredientIds.length) {
    for (const r of (await tx.query(
      `select ing.*, ph.id as price_history_id, ph.unit_cost_base
       from public.ingredients ing
       left join lateral (
         select h.id, h.unit_cost_base from public.ingredient_price_history h
         where h.company_id=ing.company_id and h.ingredient_id=ing.id and h.deleted_at is null
           and h.valid_from <= now() and (h.valid_to is null or h.valid_to > now())
         order by h.valid_from desc, h.created_at desc limit 1
       ) ph on true
       where ing.company_id=$1 and ing.id = any($2::uuid[]) and ing.deleted_at is null`,
      [ctx.companyId, ingredientIds])).rows as any[]) {
      ingredients.set(r.id, r);
    }
    for (const id of ingredientIds) {
      if (!ingredients.has(id)) {
        throw new ApiError(400, "ingrediente_invalido", "Ingrediente não encontrado nesta empresa (ou excluído).");
      }
    }
  }

  const componentVersionIds = [...new Set(allItems.filter((i) => i.type === "receita")
    .map((i) => (i as { componentVersionId: string }).componentVersionId))];
  const componentVersions = new Map<string, any>();
  const componentNodes = new Map<string, RecipeCostNode>();
  if (componentVersionIds.length) {
    for (const r of (await tx.query(
      `select v.id, v.recipe_id, v.status, v.yield_qty, v.yield_unit_code, v.density_g_per_ml, r.name as recipe_name
       from public.recipe_versions_operational v
       join public.recipes r on r.company_id=v.company_id and r.id=v.recipe_id
       where v.company_id=$1 and v.id = any($2::uuid[]) and r.deleted_at is null`,
      [ctx.companyId, componentVersionIds])).rows as any[]) {
      componentVersions.set(r.id, r);
    }
    for (const i of allItems) {
      if (i.type !== "receita") continue;
      const v = componentVersions.get(i.componentVersionId);
      if (!v || v.recipe_id !== i.componentRecipeId) {
        throw new ApiError(400, "componente_invalido",
          "Receita componente/versão não encontrada nesta empresa (ou versão de outra receita).");
      }
    }
    for (const versionId of componentVersionIds) {
      componentNodes.set(versionId, await loadVersionNode(tx, ctx, versionId));
    }
  }

  if (motherId) {
    await assertNoCycle(tx, ctx, motherId, data.name,
      allItems.filter((i) => i.type === "receita")
        .map((i) => (i as { componentRecipeId: string }).componentRecipeId));
  }

  const sections: ResolvedSection[] = [];
  const nodeSections: RecipeCostNode["sections"] = [];
  for (const s of merged) {
    const resolvedItems: ResolvedItem[] = [];
    const nodeItems: RecipeCostNode["sections"][number]["items"] = [];
    for (const i of s.items) {
      if (i.type === "ingrediente") {
        const ing = ingredients.get(i.ingredientId);
        const normalizedQty = normalizeQty(i.qty, i.unitCode, ing.base_unit_code, ing.density_g_per_ml);
        resolvedItems.push({
          type: "ingrediente", ingredientId: i.ingredientId,
          componentRecipeId: null, componentVersionId: null,
          qty: i.qty, unitCode: i.unitCode,
          normalizedQty, normalizedUnitCode: ing.base_unit_code,
          notes: i.notes ?? null,
        });
        nodeItems.push({
          type: "ingrediente", ingredientId: i.ingredientId, name: ing.name, kind: ing.kind,
          qty: i.qty, unit: i.unitCode, baseUnit: ing.base_unit_code,
          unitCostBase: ing.unit_cost_base === null || ing.unit_cost_base === undefined
            ? null : String(ing.unit_cost_base),
          densityGPerMl: ing.density_g_per_ml === null ? null : String(ing.density_g_per_ml),
          priceHistoryId: ing.price_history_id ?? null,
        });
      } else {
        const v = componentVersions.get(i.componentVersionId);
        const normalizedQty = normalizeQty(i.qty, i.unitCode, v.yield_unit_code, v.density_g_per_ml);
        resolvedItems.push({
          type: "receita", ingredientId: null,
          componentRecipeId: i.componentRecipeId, componentVersionId: i.componentVersionId,
          qty: i.qty, unitCode: i.unitCode,
          normalizedQty, normalizedUnitCode: v.yield_unit_code,
          notes: i.notes ?? null,
        });
        nodeItems.push({
          type: "receita", componentRecipeId: i.componentRecipeId,
          componentVersionId: i.componentVersionId, name: v.recipe_name,
          qty: i.qty, unit: i.unitCode,
          component: componentNodes.get(i.componentVersionId)!,
        });
      }
    }
    sections.push({
      kind: s.kind,
      title: s.title?.trim() || SECTION_TITLES[s.kind],
      instructions: s.instructions ?? null,
      items: resolvedItems,
    });
    nodeSections.push({ kind: s.kind, title: s.title?.trim() || SECTION_TITLES[s.kind], items: nodeItems });
  }

  const node: RecipeCostNode = {
    recipeId: motherId ?? "nova-receita",
    versionId: data.versionId,
    name: data.name,
    yieldQty: data.yieldQty,
    yieldUnit: data.yieldUnitCode,
    densityGPerMl: data.densityGPerMl ?? null,
    packagingCost: data.packagingCost ?? 0,
    gasCost: data.gasCost ?? 0,
    energyCost: data.energyCost ?? 0,
    waterCost: data.waterCost ?? 0,
    waterLiters: data.waterLiters ?? null,
    energyKwh: data.energyKwh ?? null,
    gasKg: data.gasKg ?? null,
    lossPct: data.lossPct ?? null,
    laborMinutes: data.laborMinutes ?? 0,
    laborRate: data.laborRate === undefined ? 0 : data.laborRate,
    prepMinutes: data.prepMinutes ?? null,
    ovenMinutes: data.ovenMinutes ?? null,
    restMinutes: data.restMinutes ?? null,
    markupPct: data.markupPct ?? 0,
    sections: nodeSections,
  };
  const cost = computeCost(node); // ciclo/profundidade/conversão também aqui
  return { sections, node, cost };
}

function assertPackagingConfirmed(cost: RecipeCostResult, confirmed?: boolean) {
  if (cost.packagingDuplicateRisk && !confirmed) {
    throw new ApiError(409, "embalagem_duplicada",
      "Risco de embalagem duplicada: há item de embalagem na ficha e custo manual de embalagem. Confirme para salvar assim mesmo.");
  }
}

// ---------- Escrita de seções/itens do rascunho ----------
async function reconcileSections(
  tx: Tx, ctx: Ctx, versionId: string, sections: ResolvedSection[],
) {
  const existing = (await tx.query(
    `select * from public.recipe_sections where company_id=$1 and recipe_version_id=$2
     order by sort_order, created_at`, [ctx.companyId, versionId])).rows as any[];
  const byKind = new Map(existing.map((s) => [s.kind, s]));
  const keptKinds = new Set<string>();

  for (const [si, section] of sections.entries()) {
    keptKinds.add(section.kind);
    let sectionId: string;
    const found = byKind.get(section.kind);
    if (found) {
      sectionId = found.id;
      await tx.query(
        `update public.recipe_sections set title=$3, instructions=$4, sort_order=$5
         where company_id=$1 and id=$2`,
        [ctx.companyId, sectionId, section.title, section.instructions, si]);
    } else {
      sectionId = (await tx.query(
        `insert into public.recipe_sections(company_id, recipe_version_id, kind, title, instructions, sort_order)
         values ($1,$2,$3,$4,$5,$6) returning id`,
        [ctx.companyId, versionId, section.kind, section.title, section.instructions, si])).rows[0].id as string;
    }
    const existingItems = (await tx.query(
      `select id from public.recipe_items where company_id=$1 and section_id=$2
       order by sort_order, created_at`, [ctx.companyId, sectionId])).rows as any[];
    for (const [ii, item] of section.items.entries()) {
      const vals = [
        item.type, item.ingredientId, item.componentRecipeId, item.componentVersionId,
        item.qty, item.unitCode, item.normalizedQty.toString(), item.normalizedUnitCode,
        item.notes, ii,
      ];
      if (existingItems[ii]) {
        await tx.query(
          `update public.recipe_items set item_type=$3, ingredient_id=$4, component_recipe_id=$5,
             component_version_id=$6, qty=$7, unit_code=$8, normalized_qty=$9,
             normalized_unit_code=$10, notes=$11, sort_order=$12
           where company_id=$1 and id=$2`,
          [ctx.companyId, existingItems[ii].id, ...vals]);
      } else {
        await tx.query(
          `insert into public.recipe_items(company_id, section_id, item_type, ingredient_id,
             component_recipe_id, component_version_id, qty, unit_code, normalized_qty,
             normalized_unit_code, notes, sort_order)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [ctx.companyId, sectionId, ...vals]);
      }
    }
    const excess = existingItems.slice(section.items.length).map((r) => r.id);
    if (excess.length) {
      const deleted = await tx.query(
        `delete from public.recipe_items where company_id=$1 and id = any($2::uuid[]) returning id`,
        [ctx.companyId, excess]);
      if (deleted.rows.length < excess.length) {
        throw new ApiError(403, "requer_administrador",
          "Remover itens da ficha exige papel de administrador (owner/admin).");
      }
    }
  }

  // Seções que saíram do payload: apaga (admin); seção vazia que o RLS não
  // deixa o member apagar fica — não afeta custo e some na próxima edição admin.
  for (const old of existing) {
    if (keptKinds.has(old.kind)) continue;
    const itemCount = Number((await tx.query(
      `select count(*) total from public.recipe_items where company_id=$1 and section_id=$2`,
      [ctx.companyId, old.id])).rows[0].total);
    if (itemCount > 0) {
      const deletedItems = await tx.query(
        `delete from public.recipe_items where company_id=$1 and section_id=$2 returning id`,
        [ctx.companyId, old.id]);
      if (deletedItems.rows.length < itemCount) {
        throw new ApiError(403, "requer_administrador",
          "Remover itens/seções da ficha exige papel de administrador (owner/admin).");
      }
    }
    const deletedSection = await tx.query(
      `delete from public.recipe_sections where company_id=$1 and id=$2 returning id`,
      [ctx.companyId, old.id]);
    if (!deletedSection.rows.length && itemCount > 0) {
      throw new ApiError(403, "requer_administrador",
        "Remover seções da ficha exige papel de administrador (owner/admin).");
    }
  }
}

// ---------- Formas de leitura (snake do banco + camel da API) ----------
function shapeVersionMeta(v: any) {
  return {
    ...v,
    recipeId: v.recipe_id,
    versionNumber: v.version_number,
    yieldQty: num(v.yield_qty),
    yieldUnitCode: v.yield_unit_code,
    yieldUnit: v.yield_unit_code,
    yieldLabel: v.yield_label,
    netWeightG: num(v.net_weight_g),
    densityGPerMl: num(v.density_g_per_ml),
    prepMinutes: v.prep_minutes,
    ovenMinutes: v.oven_minutes,
    restMinutes: v.rest_minutes,
    packagingCost: num(v.packaging_cost),
    gasCost: num(v.gas_cost),
    energyCost: num(v.energy_cost),
    waterCost: num(v.water_cost),
    waterLiters: num(v.water_liters),
    energyKwh: num(v.energy_kwh),
    gasKg: num(v.gas_kg),
    lossPct: num(v.loss_pct),
    laborMinutes: v.labor_minutes,
    laborRate: num(v.labor_rate),
    markupPct: num(v.markup_pct),
    publishedAt: v.published_at,
    createdBy: v.created_by,
    createdAt: v.created_at,
    updatedAt: v.updated_at,
  };
}

function shapeSnapshot(s: any) {
  const fmt = (v: unknown) => (v === null || v === undefined ? null : dec(v).format(2));
  return {
    ...s,
    recipeId: s.recipe_id,
    recipeVersionId: s.recipe_version_id,
    versionId: s.recipe_version_id,
    calculatedAt: s.calculated_at,
    isComplete: s.is_complete,
    sectionSubtotals: s.section_subtotals,
    componentsCost: num(s.components_cost),
    componentsCostFormatted: fmt(s.components_cost),
    directCost: num(s.direct_cost),
    directCostFormatted: fmt(s.direct_cost),
    totalCost: num(s.total_cost),
    totalCostFormatted: fmt(s.total_cost),
    unitCost: num(s.unit_cost),
    unitCostFormatted: fmt(s.unit_cost),
    markupPct: num(s.markup_pct),
    suggestedTotal: num(s.suggested_total),
    suggestedTotalFormatted: fmt(s.suggested_total),
    suggestedUnit: num(s.suggested_unit),
    suggestedUnitFormatted: fmt(s.suggested_unit),
    marginPct: num(s.margin_pct),
    marginPctFormatted: fmt(s.margin_pct),
    createdBy: s.created_by,
    createdAt: s.created_at,
  };
}

function shapeVariantLink(l: any) {
  return {
    ...l,
    productVariantId: l.product_variant_id,
    variantId: l.product_variant_id,
    variantName: l.variant_name ?? null,
    productId: l.product_id ?? null,
    productName: l.product_name ?? null,
    recipeId: l.recipe_id,
    recipeVersionId: l.recipe_version_id,
    scaleFactor: num(l.scale_factor),
    isPrimary: l.is_primary,
    createdAt: l.created_at,
    updatedAt: l.updated_at,
  };
}

const variantLinkSelect = `
  select l.*, v.name as variant_name, v.product_id, p.name as product_name
  from public.product_variant_recipes l
  join public.product_variants_operational v on v.company_id=l.company_id and v.id=l.product_variant_id
  join public.products p on p.company_id=v.company_id and p.id=v.product_id`;

async function variantLinksOf(tx: Tx, ctx: Ctx, recipeId: string) {
  const rows = (await tx.query(
    `${variantLinkSelect} where l.company_id=$1 and l.recipe_id=$2 and l.deleted_at is null
     order by l.is_primary desc, p.name, v.sort_order, v.name`,
    [ctx.companyId, recipeId])).rows as any[];
  return rows.map(shapeVariantLink);
}

async function recipeRow(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `select r.*, c.name as category_name from public.recipes r
     left join public.categories c on c.company_id=r.company_id and c.id=r.category_id
     where r.company_id=$1 and r.id=$2 and r.deleted_at is null`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) throw new ApiError(404, "nao_encontrado", "Receita não encontrada nesta empresa.");
  return row;
}

async function versionsOf(tx: Tx, ctx: Ctx, recipeId: string) {
  return (await tx.query(
    `select * from public.recipe_versions_operational where company_id=$1 and recipe_id=$2
     order by version_number desc`, [ctx.companyId, recipeId])).rows as any[];
}

export async function recipeDetailTx(tx: Tx, ctx: Ctx, id: string) {
  const r = await recipeRow(tx, ctx, id);
  const versions = await versionsOf(tx, ctx, id);
  const published = versions.find((v) => v.status === "publicada") ?? null;
  const draft = versions.find((v) => v.status === "rascunho") ?? null;
  const reference = draft ?? published ?? versions[0] ?? null;

  let version: Record<string, unknown> | null = null;
  let cost: Record<string, unknown> | null = null;
  if (reference) {
    const node = await loadVersionNode(tx, ctx, reference.id);
    const result = computeCost(node);
    cost = serializeRecipeCost(result);
    const sectionRows = (await tx.query(
      `select * from public.recipe_sections where company_id=$1 and recipe_version_id=$2
       order by sort_order, created_at`, [ctx.companyId, reference.id])).rows as any[];
    const itemRows = (await tx.query(
      `select i.*, ing.name as ingredient_name, ing.kind as ingredient_kind, cr.name as component_name
       from public.recipe_items i
       join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
       left join public.ingredients ing on ing.company_id=i.company_id and ing.id=i.ingredient_id
       left join public.recipes cr on cr.company_id=i.company_id and cr.id=i.component_recipe_id
       where i.company_id=$1 and s.recipe_version_id=$2
       order by s.sort_order, s.created_at, i.sort_order, i.created_at`,
      [ctx.companyId, reference.id])).rows as any[];
    const sections = sectionRows.map((s, si) => {
      const subtotal = result.sectionSubtotals[si];
      const rows = itemRows.filter((i) => i.section_id === s.id);
      return {
        ...s,
        recipeVersionId: s.recipe_version_id,
        sortOrder: s.sort_order,
        subtotal: subtotal ? subtotal.subtotal.toNumber() : 0,
        subtotalFormatted: subtotal ? subtotal.subtotal.format(2) : "0.00",
        items: rows.map((i, ii) => {
          const line = subtotal?.items[ii];
          const lineCost = line?.lineCost ? line.lineCost.toNumber() : null;
          return {
            ...i,
            sectionId: i.section_id,
            type: i.item_type,
            itemType: i.item_type,
            ingredientId: i.ingredient_id,
            componentRecipeId: i.component_recipe_id,
            componentVersionId: i.component_version_id,
            name: i.ingredient_name ?? i.component_name ?? line?.name ?? null,
            ingredientName: i.ingredient_name ?? null,
            ingredientKind: i.ingredient_kind ?? null,
            componentName: i.component_name ?? null,
            qty: num(i.qty),
            unitCode: i.unit_code,
            normalizedQty: num(i.normalized_qty),
            normalizedUnitCode: i.normalized_unit_code,
            sortOrder: i.sort_order,
            lineCost,
            lineCostFormatted: line?.lineCost ? line.lineCost.format(2) : null,
            cost: lineCost,
            unitCostBase: line?.unitCostBase ? line.unitCostBase.toNumber() : null,
            priceHistoryId: line?.priceHistoryId ?? null,
            isComplete: line ? line.isComplete : true,
          };
        }),
      };
    });
    version = { ...shapeVersionMeta(reference), sections };
  }

  const images = (await tx.query(
    `select id, alt_text, mime_type, size_bytes, sort_order, is_primary, created_at
     from public.recipe_images_operational where company_id=$1 and recipe_id=$2 and deleted_at is null
     order by sort_order, created_at`, [ctx.companyId, id])).rows as any[];
  const variantLinks = await variantLinksOf(tx, ctx, id);
  const snapshots = ((await tx.query(
    `select * from public.recipe_cost_snapshots where company_id=$1 and recipe_id=$2
     order by calculated_at desc, created_at desc limit 20`,
    [ctx.companyId, id])).rows as any[]).map(shapeSnapshot);

  return {
    ...r,
    categoryId: r.category_id,
    categoryName: r.category_name ?? null,
    currentVersionNumber: r.current_version_number,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    versions: versions.map(shapeVersionMeta),
    version,
    publishedVersionId: published?.id ?? null,
    publishedVersionNumber: published?.version_number ?? null,
    draftVersionId: draft?.id ?? null,
    draftVersionNumber: draft?.version_number ?? null,
    referenceVersionId: reference?.id ?? null,
    cost,
    images: images.map((i) => ({
      ...i, altText: i.alt_text, mimeType: i.mime_type,
      sizeBytes: i.size_bytes, sortOrder: i.sort_order, isPrimary: i.is_primary,
    })),
    variantLinks,
    variantLink: variantLinks[0] ?? null,
    snapshots,
  };
}

export async function getRecipe(db: Database, ctx: Ctx, id: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await roleOf(tx, ctx);
      return recipeDetailTx(tx, ctx, id);
    });
  } catch (e) { return mapDbError(e); }
}

export async function listRecipes(
  db: Database, ctx: Ctx,
  o: { q: string; page: number; pageSize: number; status?: string; purpose?: string; productId?: string },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await roleOf(tx, ctx);
      const params: unknown[] = [ctx.companyId, `%${o.q ?? ""}%`];
      let where = `r.company_id=$1 and r.deleted_at is null and r.name ilike $2`;
      if (o.status) { params.push(o.status); where += ` and r.status=$${params.length}`; }
      if (o.purpose) { params.push(o.purpose); where += ` and r.purpose=$${params.length}`; }
      if (o.productId) {
        params.push(o.productId);
        where += ` and exists (select 1 from public.product_variant_recipes l
          join public.product_variants_operational v on v.company_id=l.company_id and v.id=l.product_variant_id
          where l.company_id=r.company_id and l.recipe_id=r.id and l.deleted_at is null
            and v.product_id=$${params.length})`;
      }
      const total = Number((await tx.query(
        `select count(*) total from public.recipes r where ${where}`, params)).rows[0].total);
      const rows = (await tx.query(
        `select r.*, c.name as category_name from public.recipes r
         left join public.categories c on c.company_id=r.company_id and c.id=r.category_id
         where ${where} order by r.name limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];

      const items = [];
      for (const r of rows) {
        const versions = await versionsOf(tx, ctx, r.id);
        const published = versions.find((v) => v.status === "publicada") ?? null;
        const draft = versions.find((v) => v.status === "rascunho") ?? null;
        // Referência da lista: publicada atual; sem publicada, o rascunho.
        const reference = published ?? draft ?? versions[0] ?? null;
        let cost: Record<string, unknown> | null = null;
        let sections: Record<string, unknown>[] = [];
        if (reference) {
          const result = computeCost(await loadVersionNode(tx, ctx, reference.id));
          cost = serializeRecipeCost(result);
          sections = result.sectionSubtotals
            .filter((s) => s.items.length > 0)
            .map((s) => ({
              kind: s.kind, title: s.title,
              subtotal: s.subtotal.toNumber(), subtotalFormatted: s.subtotal.format(2),
            }));
        }
        const variantLinks = await variantLinksOf(tx, ctx, r.id);
        const primaryLink = variantLinks.find((l) => l.isPrimary) ?? variantLinks[0] ?? null;
        items.push({
          ...r,
          categoryId: r.category_id,
          categoryName: r.category_name ?? null,
          currentVersionNumber: r.current_version_number,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          publishedVersionId: published?.id ?? null,
          publishedVersionNumber: published?.version_number ?? null,
          draftVersionId: draft?.id ?? null,
          draftVersionNumber: draft?.version_number ?? null,
          referenceVersionId: reference?.id ?? null,
          referenceVersionNumber: reference?.version_number ?? null,
          referenceVersionStatus: reference?.status ?? null,
          yieldQty: reference ? num(reference.yield_qty) : null,
          yieldUnitCode: reference?.yield_unit_code ?? null,
          yieldUnit: reference?.yield_unit_code ?? null,
          yieldLabel: reference?.yield_label ?? null,
          cost,
          totalCost: cost ? cost.totalCost : null,
          totalCostFormatted: cost ? cost.totalCostFormatted : null,
          unitCost: cost ? cost.unitCost : null,
          unitCostFormatted: cost ? cost.unitCostFormatted : null,
          isComplete: cost ? cost.isComplete : null,
          sections,
          variantLink: primaryLink,
          primaryLink,
          variantLinks,
          productId: primaryLink?.productId ?? null,
          productName: primaryLink?.productName ?? null,
          variantName: primaryLink?.variantName ?? null,
        });
      }
      return {
        items, total, page: o.page, pageSize: o.pageSize,
        pages: Math.max(1, Math.ceil(total / o.pageSize)),
      };
    });
  } catch (e) { return mapDbError(e); }
}

// ---------- Vínculo ficha ↔ variação ----------
export async function saveVariantLinkTx(
  tx: Tx, ctx: Ctx, recipeId: string, data: VariantLinkInput,
) {
  if (!(data.scaleFactor > 0)) {
    throw new ApiError(400, "dados_invalidos", "scaleFactor: escala deve ser maior que zero.");
  }
  const variant = (await tx.query(
    `select v.id from public.product_variants_operational v
     join public.products p on p.company_id=v.company_id and p.id=v.product_id
     where v.company_id=$1 and v.id=$2 and v.deleted_at is null and p.deleted_at is null`,
    [ctx.companyId, data.productVariantId])).rows[0] as any;
  if (!variant) throw new ApiError(400, "variacao_invalida", "Variação de produto não encontrada nesta empresa.");
  if (data.recipeVersionId) {
    const v = (await tx.query(
      `select id from public.recipe_versions_operational where company_id=$1 and recipe_id=$2 and id=$3`,
      [ctx.companyId, recipeId, data.recipeVersionId])).rows[0];
    if (!v) throw new ApiError(400, "versao_invalida", "Versão fixada não pertence a esta receita.");
  }
  const existing = (await tx.query(
    `select * from public.product_variant_recipes
     where company_id=$1 and product_variant_id=$2 and recipe_id=$3 and deleted_at is null
     order by created_at limit 1`,
    [ctx.companyId, data.productVariantId, recipeId])).rows[0] as any;
  const pricing = await pricingImpact();
  const beforePricing = await pricing.captureVariantPricingTx(
    tx, ctx, [data.productVariantId]);
  if (data.isPrimary) {
    // Uma principal por variação: as demais viram vínculo secundário.
    await tx.query(
      `update public.product_variant_recipes set is_primary=false
       where company_id=$1 and product_variant_id=$2 and deleted_at is null and is_primary
         and ($3::uuid is null or id <> $3)`,
      [ctx.companyId, data.productVariantId, existing?.id ?? null]);
  }
  let linkId: string;
  if (existing) {
    linkId = existing.id;
    await tx.query(
      `update public.product_variant_recipes
       set recipe_version_id=$3, scale_factor=$4, is_primary=$5
       where company_id=$1 and id=$2`,
      [ctx.companyId, linkId, data.recipeVersionId ?? null, data.scaleFactor, data.isPrimary ?? false]);
  } else {
    linkId = (await tx.query(
      `insert into public.product_variant_recipes(company_id, product_variant_id, recipe_id,
         recipe_version_id, scale_factor, is_primary)
       values ($1,$2,$3,$4,$5,$6) returning id`,
      [ctx.companyId, data.productVariantId, recipeId, data.recipeVersionId ?? null,
       data.scaleFactor, data.isPrimary ?? false])).rows[0].id as string;
  }
  const row = (await tx.query(
    `${variantLinkSelect} where l.company_id=$1 and l.id=$2`, [ctx.companyId, linkId])).rows[0] as any;
  // Troca de vínculo/escala gera revisão (só se o vínculo mudou de fato e o
  // custo/sugerido da variação mudou); preço de venda nunca muda sozinho.
  const linkChanged = !existing
    || existing.recipe_version_id !== (data.recipeVersionId ?? null)
    || Number(existing.scale_factor) !== Number(data.scaleFactor)
    || Boolean(existing.is_primary) !== Boolean(data.isPrimary ?? false);
  let pricingReviewsCreated = 0;
  if (linkChanged) {
    pricingReviewsCreated = await pricing.generatePricingReviewsTx(tx, ctx, {
      triggerKind: "vinculo_escala",
      triggerRefId: crypto.randomUUID(),
      before: beforePricing,
      variantIds: [data.productVariantId],
    });
  }
  return { ...shapeVariantLink(row), pricingReviewsCreated };
}

export async function saveVariantLink(db: Database, ctx: Ctx, recipeId: string, data: VariantLinkInput) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      await recipeRow(tx, ctx, recipeId);
      const link = await saveVariantLinkTx(tx, ctx, recipeId, data);
      await audit(tx, ctx, "upsert", "product_variant_recipes", link.id as string,
        { recipeId, productVariantId: data.productVariantId, isPrimary: data.isPrimary });
      return link;
    });
  } catch (e) { return mapDbError(e); }
}

export async function deleteVariantLink(db: Database, ctx: Ctx, recipeId: string, linkId: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      // Desvincular é edição da ficha: quem escreve pode (migração 008).
      requireWrite(await roleOf(tx, ctx));
      const link = (await tx.query(
        `select product_variant_id from public.product_variant_recipes
         where company_id=$1 and recipe_id=$2 and id=$3 and deleted_at is null`,
        [ctx.companyId, recipeId, linkId])).rows[0] as any;
      if (!link) throw new ApiError(404, "nao_encontrado", "Vínculo não encontrado.");
      const pricing = await pricingImpact();
      const beforePricing = await pricing.captureVariantPricingTx(
        tx, ctx, [link.product_variant_id]);
      const r = await tx.query(
        `update public.product_variant_recipes set deleted_at=now(), is_primary=false
         where company_id=$1 and recipe_id=$2 and id=$3 and deleted_at is null returning id`,
        [ctx.companyId, recipeId, linkId]);
      if (!r.rows.length) throw new ApiError(404, "nao_encontrado", "Vínculo não encontrado.");
      const pricingReviewsCreated = await pricing.generatePricingReviewsTx(tx, ctx, {
        triggerKind: "vinculo_escala",
        triggerRefId: crypto.randomUUID(),
        before: beforePricing,
        variantIds: [link.product_variant_id],
      });
      await audit(tx, ctx, "delete", "product_variant_recipes", linkId,
        { recipeId, pricingReviewsCreated });
      return { ok: true, pricingReviewsCreated };
    });
  } catch (e) { return mapDbError(e); }
}

// ---------- Snapshots de custo (imutáveis) ----------
function snapshotDetail(cost: RecipeCostResult) {
  const priceHistory: Record<string, unknown>[] = [];
  const components: Record<string, unknown>[] = [];
  const walk = (result: RecipeCostResult) => {
    for (const s of result.sectionSubtotals) {
      for (const line of s.items) {
        if (line.type === "ingrediente") {
          priceHistory.push({
            ingredientId: line.ingredientId, name: line.name ?? null,
            priceHistoryId: line.priceHistoryId ?? null,
            unitCostBase: line.unitCostBase ? line.unitCostBase.toNumber() : null,
            normalizedQty: line.normalizedQty.toNumber(), normalizedUnit: line.normalizedUnit,
          });
        } else {
          components.push({
            componentRecipeId: line.componentRecipeId,
            componentVersionId: line.componentVersionId,
            name: line.name ?? null,
            normalizedQty: line.normalizedQty.toNumber(), normalizedUnit: line.normalizedUnit,
            componentTotalCost: line.component ? line.component.totalCost.toNumber() : null,
          });
          if (line.component) walk(line.component);
        }
      }
    }
  };
  walk(cost);
  return {
    priceHistory, components,
    missingIngredientIds: cost.missingIngredientIds,
    ingredientsCost: cost.ingredientsCost.toNumber(),
    laborCost: cost.laborCost.toNumber(),
    packagingDuplicateRisk: cost.packagingDuplicateRisk,
    depth: cost.depth,
  };
}

export async function createSnapshotTx(
  tx: Tx, ctx: Ctx, recipeId: string,
  o: { versionId?: string; reason: "publicacao" | "manual" | "migracao"; cost?: RecipeCostResult },
) {
  let version: any;
  if (o.versionId) {
    version = (await tx.query(
      `select * from public.recipe_versions_operational where company_id=$1 and recipe_id=$2 and id=$3`,
      [ctx.companyId, recipeId, o.versionId])).rows[0];
    if (!version) throw new ApiError(400, "versao_invalida", "Versão não pertence a esta receita.");
  } else {
    const versions = await versionsOf(tx, ctx, recipeId);
    version = versions.find((v) => v.status === "rascunho")
      ?? versions.find((v) => v.status === "publicada") ?? versions[0];
    if (!version) throw new ApiError(404, "versao_nao_encontrada", "Receita sem versão para registrar custo.");
  }
  const cost = o.cost ?? computeCost(await loadVersionNode(tx, ctx, version.id));
  const serialized = serializeRecipeCost(cost);
  const row = (await tx.query(
    `insert into public.recipe_cost_snapshots(company_id, recipe_id, recipe_version_id, reason,
       is_complete, section_subtotals, components_cost, direct_cost, total_cost, unit_cost,
       markup_pct, suggested_total, suggested_unit, margin_pct, detail, created_by)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16) returning *`,
    [ctx.companyId, recipeId, version.id, o.reason, cost.isComplete,
     JSON.stringify(serialized.sectionSubtotals),
     cost.componentsCost.toString(), cost.directCost.toString(),
     cost.totalCost.toString(), cost.unitCost.toString(), cost.markupPct.toString(),
     cost.suggestedTotal.toString(), cost.suggestedUnit.toString(), cost.marginPct.toString(),
     JSON.stringify(snapshotDetail(cost)), ctx.userId])).rows[0] as any;
  return shapeSnapshot(row);
}

export async function createSnapshot(
  db: Database, ctx: Ctx, id: string, o: { versionId?: string } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      await recipeRow(tx, ctx, id);
      const snapshot = await createSnapshotTx(tx, ctx, id, { versionId: o.versionId, reason: "manual" });
      await audit(tx, ctx, "create", "recipe_cost_snapshots", snapshot.id as string,
        { recipeId: id, reason: "manual" });
      return snapshot;
    });
  } catch (e) { return mapDbError(e); }
}

export async function listSnapshots(db: Database, ctx: Ctx, id: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await roleOf(tx, ctx);
      requireCosts(tx); // matriz: custo da ficha só com liberação
      await recipeRow(tx, ctx, id);
      const rows = (await tx.query(
        `select * from public.recipe_cost_snapshots where company_id=$1 and recipe_id=$2
         order by calculated_at desc, created_at desc limit 50`,
        [ctx.companyId, id])).rows as any[];
      return { items: rows.map(shapeSnapshot), total: rows.length };
    });
  } catch (e) { return mapDbError(e); }
}

// ---------- Salvar / publicar / excluir / prévia ----------
const versionVals = (data: RecipeInput) => [
  data.yieldQty, data.yieldUnitCode, data.yieldLabel ?? null, data.netWeightG ?? null,
  data.densityGPerMl ?? null, data.prepMinutes ?? 0, data.ovenMinutes ?? 0,
  data.restMinutes ?? 0, data.instructions ?? null, data.notes ?? null,
  data.packagingCost ?? 0, data.gasCost ?? 0, data.energyCost ?? 0,
  data.waterCost ?? 0, data.waterLiters ?? null, data.energyKwh ?? null,
  data.gasKg ?? null, data.lossPct ?? null,
  data.laborMinutes ?? 0, data.laborRate === undefined ? 0 : data.laborRate,
  data.markupPct ?? 0,
];

export async function saveRecipeTx(
  tx: Tx, ctx: Ctx, data: RecipeInput, id?: string,
  opts: { auditSummary?: Record<string, unknown> } = {},
) {
  requireWrite(await roleOf(tx, ctx));
  const resolved = await resolvePayload(tx, ctx, data, id);
  assertPackagingConfirmed(resolved.cost, data.confirmPackagingDuplicate);

  let recipeId: string;
  let versionId: string;
  if (!id) {
    const row = (await tx.query(
      `insert into public.recipes(company_id, name, slug, purpose, category_id, description, status)
       values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [ctx.companyId, data.name, slugify(data.name), data.purpose ?? "final",
       data.categoryId ?? null, data.description ?? null, data.status ?? "rascunho"])).rows[0] as any;
    recipeId = row.id;
    versionId = (await tx.query(
      `insert into public.recipe_versions(company_id, recipe_id, version_number, status,
         yield_qty, yield_unit_code, yield_label, net_weight_g, density_g_per_ml,
         prep_minutes, oven_minutes, rest_minutes, instructions, notes,
         packaging_cost, gas_cost, energy_cost, water_cost, water_liters,
         energy_kwh, gas_kg, loss_pct, labor_minutes, labor_rate, markup_pct, created_by)
       values ($1,$2,1,'rascunho',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       returning id`,
      [ctx.companyId, recipeId, ...versionVals(data), ctx.userId])).rows[0].id as string;
  } else {
    const existing = await recipeRow(tx, ctx, id);
    recipeId = id;
    await tx.query(
      `update public.recipes set name=$3, slug=$4, purpose=$5, category_id=$6,
         description=$7, status=$8
       where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, id, data.name, slugify(data.name), data.purpose ?? existing.purpose,
       data.categoryId ?? null, data.description ?? null, data.status ?? existing.status]);

    const versions = await versionsOf(tx, ctx, id);
    const published = versions.find((v) => v.status === "publicada") ?? null;
    const latestDraft = versions.find((v) => v.status === "rascunho") ?? null;
    let target: any = null;
    if (data.versionId) {
      target = versions.find((v) => v.id === data.versionId) ?? null;
      if (!target) throw new ApiError(400, "versao_invalida", "Versão informada não pertence a esta receita.");
      if (target.status !== "rascunho") target = null; // publicada/arquivada: clona p/ novo rascunho
    } else if (latestDraft && (!published || latestDraft.version_number > published.version_number)) {
      target = latestDraft;
    }
    if (target) {
      versionId = target.id;
      await tx.query(
        `update public.recipe_versions set yield_qty=$3, yield_unit_code=$4, yield_label=$5,
           net_weight_g=$6, density_g_per_ml=$7, prep_minutes=$8, oven_minutes=$9,
           rest_minutes=$10, instructions=$11, notes=$12, packaging_cost=$13, gas_cost=$14,
           energy_cost=$15, water_cost=$16, water_liters=$17, energy_kwh=$18,
           gas_kg=$19, loss_pct=$20, labor_minutes=$21, labor_rate=$22, markup_pct=$23
         where company_id=$1 and id=$2`,
        [ctx.companyId, versionId, ...versionVals(data)]);
    } else {
      const nextNumber = (versions[0]?.version_number ?? 0) + 1;
      versionId = (await tx.query(
        `insert into public.recipe_versions(company_id, recipe_id, version_number, status,
           yield_qty, yield_unit_code, yield_label, net_weight_g, density_g_per_ml,
           prep_minutes, oven_minutes, rest_minutes, instructions, notes,
           packaging_cost, gas_cost, energy_cost, water_cost, water_liters,
           energy_kwh, gas_kg, loss_pct, labor_minutes, labor_rate, markup_pct, created_by)
         values ($1,$2,$3,'rascunho',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
         returning id`,
        [ctx.companyId, recipeId, nextNumber, ...versionVals(data), ctx.userId])).rows[0].id as string;
    }
  }

  await reconcileSections(tx, ctx, versionId, resolved.sections);

  if (data.variantLink !== undefined) {
    if (data.variantLink === null) {
      // null explícito = desvincular; undefined = não mexer nos vínculos.
      const active = (await tx.query(
        `select id, product_variant_id from public.product_variant_recipes
         where company_id=$1 and recipe_id=$2 and deleted_at is null`,
        [ctx.companyId, recipeId])).rows as any[];
      const pricing = await pricingImpact();
      const affectedVariantIds = [...new Set(active.map((l) => l.product_variant_id as string))];
      const beforePricing = await pricing.captureVariantPricingTx(
        tx, ctx, affectedVariantIds);
      if (active.length) {
        const removed = await tx.query(
          `update public.product_variant_recipes set deleted_at=now(), is_primary=false
           where company_id=$1 and recipe_id=$2 and deleted_at is null returning id`,
          [ctx.companyId, recipeId]);
        if (removed.rows.length < active.length) {
          throw new ApiError(403, "requer_administrador",
            "Desvincular a ficha da variação exige papel de administrador (owner/admin).");
        }
        await pricing.generatePricingReviewsTx(tx, ctx, {
          triggerKind: "vinculo_escala",
          triggerRefId: crypto.randomUUID(),
          before: beforePricing,
          variantIds: affectedVariantIds,
        });
      }
    } else {
      await saveVariantLinkTx(tx, ctx, recipeId, data.variantLink);
    }
  }

  await audit(tx, ctx, id ? "update" : "create", "recipes", recipeId,
    { name: data.name, purpose: data.purpose ?? "final", versionId, ...(opts.auditSummary ?? {}) });
  return recipeDetailTx(tx, ctx, recipeId);
}

export async function saveRecipe(db: Database, ctx: Ctx, data: RecipeInput, id?: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, (tx) => saveRecipeTx(tx, ctx, data, id));
  } catch (e) { return mapDbError(e); }
}

export async function publishRecipe(
  db: Database, ctx: Ctx, id: string,
  o: { versionId?: string; confirmPackagingDuplicate?: boolean } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      await recipeRow(tx, ctx, id);
      const versions = await versionsOf(tx, ctx, id);
      let target: any;
      if (o.versionId) {
        target = versions.find((v) => v.id === o.versionId) ?? null;
        if (!target) throw new ApiError(400, "versao_invalida", "Versão informada não pertence a esta receita.");
        if (target.status !== "rascunho") {
          throw new ApiError(409, "versao_imutavel",
            target.status === "publicada"
              ? "Esta versão já está publicada."
              : "Versão arquivada não pode ser publicada; crie um novo rascunho.");
        }
      } else {
        target = versions.find((v) => v.status === "rascunho") ?? null;
        if (!target) {
          throw new ApiError(409, "sem_rascunho_para_publicar",
            "Não há rascunho para publicar nesta receita.");
        }
      }
      const itemCount = Number((await tx.query(
        `select count(*) total from public.recipe_items i
         join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
         where i.company_id=$1 and s.recipe_version_id=$2`,
        [ctx.companyId, target.id])).rows[0].total);
      if (itemCount < 1) {
        throw new ApiError(400, "receita_sem_itens",
          "Ficha sem itens não pode ser publicada: adicione ao menos um ingrediente ou componente.");
      }
      const draftComponents = (await tx.query(
        `select distinct cr.name from public.recipe_items i
         join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
         join public.recipe_versions_operational cv on cv.company_id=i.company_id and cv.id=i.component_version_id
         join public.recipes cr on cr.company_id=i.company_id and cr.id=i.component_recipe_id
         where i.company_id=$1 and s.recipe_version_id=$2 and i.item_type='receita'
           and cv.status='rascunho'`,
        [ctx.companyId, target.id])).rows as any[];
      if (draftComponents.length) {
        throw new ApiError(400, "componente_em_rascunho",
          `Componente em rascunho: publique antes ${draftComponents.map((r) => `"${r.name}"`).join(", ")}.`);
      }
      const cost = computeCost(await loadVersionNode(tx, ctx, target.id));
      assertPackagingConfirmed(cost, o.confirmPackagingDuplicate);
      // Fase 3: nova versão publicada gera revisões nas variações cuja ficha
      // principal resolve para a publicada atual (vínculo sem versão fixada).
      const pricing = await pricingImpact();
      const affectedVariantIds = await pricing.variantIdsForRecipePublishTx(tx, ctx, id);
      const beforePricing = await pricing.captureVariantPricingTx(
        tx, ctx, affectedVariantIds);

      await tx.query(
        `update public.recipe_versions set status='arquivada'
         where company_id=$1 and recipe_id=$2 and status='publicada' and id <> $3`,
        [ctx.companyId, id, target.id]);
      await tx.query(
        `update public.recipe_versions set status='publicada', published_at=now()
         where company_id=$1 and id=$2`,
        [ctx.companyId, target.id]);
      await tx.query(
        `update public.recipes set status='ativa', current_version_number=$3
         where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, id, target.version_number]);
      await createSnapshotTx(tx, ctx, id, { versionId: target.id, reason: "publicacao", cost });
      const pricingReviewsCreated = await pricing.generatePricingReviewsTx(tx, ctx, {
        triggerKind: "nova_versao_receita",
        triggerRefId: target.id,
        before: beforePricing,
        variantIds: affectedVariantIds,
      });
      await audit(tx, ctx, "publish", "recipes", id,
        { versionId: target.id, versionNumber: target.version_number,
          totalCost: cost.totalCost.toNumber(), pricingReviewsCreated });
      return { ...(await recipeDetailTx(tx, ctx, id)), pricingReviewsCreated };
    });
  } catch (e) { return mapDbError(e); }
}

export async function deleteRecipe(db: Database, ctx: Ctx, id: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      await recipeRow(tx, ctx, id);
      const asComponent = Number((await tx.query(
        `select count(*) total from public.recipe_items i
         join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
         join public.recipe_versions_operational v on v.company_id=s.company_id and v.id=s.recipe_version_id
         where i.company_id=$1 and i.component_recipe_id=$2 and v.recipe_id <> $2
           and v.status in ('rascunho','publicada')`,
        [ctx.companyId, id])).rows[0].total);
      if (asComponent > 0) {
        throw new ApiError(409, "receita_em_uso",
          "Receita usada como componente em outra ficha (rascunho ou publicada): remova o componente antes de excluir.");
      }
      const linked = Number((await tx.query(
        `select count(*) total from public.product_variant_recipes
         where company_id=$1 and recipe_id=$2 and deleted_at is null`,
        [ctx.companyId, id])).rows[0].total);
      if (linked > 0) {
        throw new ApiError(409, "receita_em_uso",
          "Receita vinculada a variação de produto: desvincule antes de excluir.");
      }
      const r = await tx.query(
        `update public.recipes set deleted_at=now(), status='inativa'
         where company_id=$1 and id=$2 and deleted_at is null returning id`,
        [ctx.companyId, id]);
      if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
      await audit(tx, ctx, "delete", "recipes", id, {});
      return { ok: true };
    });
  } catch (e) { return mapDbError(e); }
}

export async function previewRecipeCost(
  db: Database, ctx: Ctx, data: RecipeInput & { recipeId?: string; id?: string },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await roleOf(tx, ctx);
      requireCosts(tx); // matriz: custo da ficha só com liberação
      const resolved = await resolvePayload(tx, ctx, data, data.recipeId ?? data.id);
      const cost = serializeRecipeCost(resolved.cost);
      return { ...cost, sections: cost.sectionSubtotals };
    });
  } catch (e) { return mapDbError(e); }
}

export async function addRecipeImage(
  db: Database, ctx: Ctx, recipeId: string,
  img: { storagePath: string; altText?: string; mimeType: string; sizeBytes: number },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      await recipeRow(tx, ctx, recipeId);
      const priorId = (await tx.query(
        `select app.find_file_row_by_storage_path($1,$2,$3) as id`,
        [ctx.companyId, "recipe", img.storagePath])).rows[0] as any;
      const prior = priorId?.id ? { id: priorId.id } : null;
      if (prior) {
        const row = await rereadRowTx(
          tx, ctx, "recipe_images", prior.id);
        const { storage_path: _p, ...safeRow } = row;
        return {
          ...safeRow, recipeId: row.recipe_id,
          altText: row.alt_text, mimeType: row.mime_type,
          sizeBytes: row.size_bytes, sortOrder: row.sort_order,
          isPrimary: row.is_primary,
        };
      }
      const count = Number((await tx.query(
        `select count(*) total from public.recipe_images_operational
         where company_id=$1 and recipe_id=$2 and deleted_at is null`,
        [ctx.companyId, recipeId])).rows[0].total);
      const inserted = (await tx.query(
        `insert into public.recipe_images(company_id, recipe_id, storage_path, alt_text,
           mime_type, size_bytes, sort_order, is_primary)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [ctx.companyId, recipeId, img.storagePath, img.altText ?? null, img.mimeType,
         img.sizeBytes, count, count === 0])).rows[0] as any;
      // 2.7: relê pela view operacional; caminho de storage
      // nunca sai no shape (só pela função definer ao servir).
      const row = await rereadRowTx(
        tx, ctx, "recipe_images", inserted.id);
      await audit(tx, ctx, "create", "recipe_images", row.id, { recipeId });
      const { storage_path: _storagePath, ...safeRow } = row;
      return {
        ...safeRow, recipeId: row.recipe_id,
        altText: row.alt_text, mimeType: row.mime_type, sizeBytes: row.size_bytes,
        sortOrder: row.sort_order, isPrimary: row.is_primary,
      };
    });
  } catch (e) { return mapDbError(e); }
}
