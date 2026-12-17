import type { Database, Tx } from "@/lib/db/client";
import {
  audit, mapDbError, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  capsOf, requireCommercial, requireCosts,
} from "@/lib/repositories/permissions";
import { loadVersionNode, serializeRecipeCost } from "@/lib/repositories/recipes";
import { Dec } from "@/lib/domain/decimal";
import {
  convertQtyDec, type RecipeCostNode,
} from "@/lib/domain/recipe-cost";
import type { UnitCode } from "@/lib/domain/units";
import {
  applyRoundingMode, computePriceIndicators, computePricing,
  type PaymentMethodInput, type PriceIndicators, type PricingConfigInput,
  type PricingResult, type RoundingMode,
} from "@/lib/domain/pricing-engine";
import {
  ApiError,
  type ApplyPriceInput, type ManualPriceInput, type PricingReportQuery,
  type PricingReviewsQuery, type PricingSettingInput,
  type SaveSimulationInput, type SimulatePricingInput,
  type VariantPricingPreferencesInput,
} from "@/lib/validation";

/**
 * Precificação profissional (Fase 3, etapa 2): repositórios + regras de
 * impacto. O servidor recalcula tudo (pricing-engine) e ignora totais do
 * navegador; a empresa vem do contexto, nunca do payload.
 *
 * Regras centrais (plano §2–§4):
 * - Configuração versionada: rascunho editável, ativa/arquivada imutáveis;
 *   ativar arquiva a anterior na mesma transação e gera revisões.
 * - Aplicar preço é explícito/confirmado, só owner/admin, bloqueado com
 *   custo incompleto, sem configuração ativa ou sem ficha publicada
 *   resolvida, com conferência do preço atual (tela desatualizada recusada);
 *   grava snapshot + histórico + auditoria e muda só a variação alvo.
 * - Preço manual exige motivo e owner/admin.
 * - Impacto nunca altera preço: ingrediente/configuração/receita/vínculo
 *   geram pricing_reviews únicas com antes/depois (inclusive via componente).
 * - Member simula/salva simulação/revisa; viewer só lê.
 */

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const decOrNull = (v: unknown): Dec | null =>
  v === null || v === undefined ? null : Dec.from(String(v));

function mapPricingError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (msg === "deducoes_invalidas") {
    throw new ApiError(400, "deducoes_invalidas",
      "Impostos, taxa de pagamento e comissões somam 100% ou mais do preço de venda: ajuste a configuração para precificar.");
  }
  if (msg === "configuracao_invalida") {
    throw new ApiError(400, "configuracao_invalida",
      "Configuração de precificação inválida: confira o método de rateio de indiretos e os campos exigidos por ele.");
  }
  if (msg === "porcentagem_fora_da_faixa") {
    throw new ApiError(400, "dados_invalidos",
      "markupPct: deve ficar entre 0 e 500 (% de lucro sobre o custo completo).");
  }
  if (msg === "escala_invalida") {
    throw new ApiError(400, "dados_invalidos", "scaleFactor: escala deve ser maior que zero.");
  }
  if (msg === "preco_invalido" || msg === "deducao_invalida") {
    throw new ApiError(400, "dados_invalidos", "Preços, taxas e percentuais não podem ser negativos.");
  }
  if (msg === "perda_invalida") {
    throw new ApiError(400, "dados_invalidos", "lossPct: perdas devem ficar entre 0 e menos de 100%.");
  }
  if (msg === "utilidade_duplicada") {
    throw new ApiError(400, "dados_invalidos",
      "Utilidade em dois modos: informe o consumo ou o valor manual, nunca os dois.");
  }
  if (msg.startsWith("receita_ciclo")) {
    throw new ApiError(400, "receita_ciclo",
      "Ciclo de receitas: uma receita não pode usar a si mesma como componente, direta ou indiretamente.");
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
  return mapDbError(e);
}

async function run<T>(db: Database, ctx: Ctx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, fn);
  } catch (e) {
    return mapPricingError(e);
  }
}

// ---------- Serialização (Dec nunca vaza cru p/ JSON) ----------
function moneyFields(
  out: Record<string, unknown>, key: string, value: Dec | null,
) {
  out[key] = value ? value.toNumber() : null;
  out[`${key}Formatted`] = value ? value.format(2) : null;
}

function serializeIndicators(ind: PriceIndicators | null) {
  if (!ind) return null;
  const out: Record<string, unknown> = {};
  moneyFields(out, "price", ind.price);
  moneyFields(out, "unitPrice", ind.unitPrice);
  moneyFields(out, "taxAmount", ind.taxAmount);
  moneyFields(out, "paymentFeeAmount", ind.paymentFeeAmount);
  moneyFields(out, "commissionAmount", ind.commissionAmount);
  moneyFields(out, "fixedFee", ind.fixedFee);
  moneyFields(out, "deductionsTotal", ind.deductionsTotal);
  moneyFields(out, "contributionMargin", ind.contributionMargin);
  moneyFields(out, "contributionMarginPct", ind.contributionMarginPct);
  moneyFields(out, "profit", ind.profit);
  moneyFields(out, "estimatedProfit", ind.profit);
  moneyFields(out, "profitMarginPct", ind.profitMarginPct);
  moneyFields(out, "realizedMarkupPct", ind.realizedMarkupPct);
  return out;
}

// ---------- Configurações versionadas ----------
export interface PricingConfigBundle {
  row: any;
  items: any[];
  input: PricingConfigInput;
  defaultPaymentItem: any | null;
}

function shapeSettingItem(i: any) {
  return {
    ...i,
    pricingSettingId: i.pricing_setting_id,
    ratePct: num(i.rate_pct),
    fixedFee: num(i.fixed_fee),
    monthlyAmount: num(i.monthly_amount),
    isActive: i.is_active,
    sortOrder: i.sort_order,
    createdAt: i.created_at,
    updatedAt: i.updated_at,
  };
}

function shapeSetting(bundle: PricingConfigBundle) {
  const r = bundle.row;
  const defaultItem = bundle.defaultPaymentItem;
  return {
    ...r,
    versionNumber: r.version_number,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    defaultMarkupPct: num(r.default_markup_pct),
    defaultLossPct: num(r.default_loss_pct),
    laborRateDefault: num(r.labor_rate_default),
    laborChargesPct: num(r.labor_charges_pct),
    energyTariffPerKwh: num(r.energy_tariff_per_kwh),
    gasTariffPerKg: num(r.gas_tariff_per_kg),
    waterTariffPerLiter: num(r.water_tariff_per_liter),
    indirectMethod: r.indirect_method,
    indirectPct: num(r.indirect_pct),
    indirectPerUnit: num(r.indirect_per_unit),
    indirectPerHour: num(r.indirect_per_hour),
    expectedMonthlyUnits: num(r.expected_monthly_units),
    expectedMonthlyHours: num(r.expected_monthly_hours),
    defaultPaymentMethodId: r.default_payment_method_id ?? null,
    defaultPaymentMethodName: defaultItem?.name ?? null,
    roundingMode: r.rounding_mode,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    isActive: r.status === "ativa",
    items: bundle.items.map(shapeSettingItem),
  };
}

function bundleFrom(row: any, items: any[]): PricingConfigBundle {
  const active = items.filter((i) => i.is_active);
  const byKind = (kind: string) => active.filter((i) => i.kind === kind);
  const input: PricingConfigInput = {
    defaultMarkupPct: row.default_markup_pct,
    defaultLossPct: row.default_loss_pct,
    laborRateDefault: row.labor_rate_default,
    laborChargesPct: row.labor_charges_pct,
    energyTariffPerKwh: row.energy_tariff_per_kwh,
    gasTariffPerKg: row.gas_tariff_per_kg,
    waterTariffPerLiter: row.water_tariff_per_liter,
    indirectMethod: row.indirect_method,
    indirectPct: row.indirect_pct,
    indirectPerUnit: row.indirect_per_unit,
    indirectPerHour: row.indirect_per_hour,
    expectedMonthlyUnits: row.expected_monthly_units,
    expectedMonthlyHours: row.expected_monthly_hours,
    indirectItems: byKind("despesa_indireta").map((i) => ({
      name: i.name, monthlyAmount: String(i.monthly_amount), isActive: true,
    })),
    taxItems: byKind("imposto").map((i) => ({
      name: i.name, ratePct: String(i.rate_pct), isActive: true,
    })),
    commissionItems: byKind("comissao").map((i) => ({
      name: i.name, ratePct: String(i.rate_pct), isActive: true,
    })),
    roundingMode: row.rounding_mode,
  };
  const defaultPaymentItem = row.default_payment_method_id
    ? items.find((i) => i.id === row.default_payment_method_id) ?? null
    : null;
  return { row, items, input, defaultPaymentItem };
}

async function loadSettingBundle(
  tx: Tx, ctx: Ctx, id: string,
): Promise<PricingConfigBundle> {
  const row = (await tx.query(
    `select * from public.pricing_settings where company_id=$1 and id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) {
    throw new ApiError(404, "configuracao_nao_encontrada",
      "Configuração de precificação não encontrada nesta empresa.");
  }
  const items = (await tx.query(
    `select * from public.pricing_setting_items
     where company_id=$1 and pricing_setting_id=$2
     order by kind, sort_order, name`, [ctx.companyId, id])).rows as any[];
  return bundleFrom(row, items);
}

async function loadActiveConfig(
  tx: Tx, ctx: Ctx,
): Promise<PricingConfigBundle | null> {
  const row = (await tx.query(
    `select * from public.pricing_settings
     where company_id=$1 and status='ativa' limit 1`, [ctx.companyId])).rows[0] as any;
  if (!row) return null;
  return loadSettingBundle(tx, ctx, row.id);
}

interface MergedSetting {
  defaultMarkupPct: number;
  defaultLossPct: number;
  laborRateDefault: number | null;
  laborChargesPct: number;
  energyTariffPerKwh: number | null;
  gasTariffPerKg: number | null;
  waterTariffPerLiter: number | null;
  indirectMethod: string;
  indirectPct: number | null;
  indirectPerUnit: number | null;
  indirectPerHour: number | null;
  expectedMonthlyUnits: number | null;
  expectedMonthlyHours: number | null;
  defaultPaymentMethodName: string | null;
  roundingMode: string;
  notes: string | null;
  items: {
    kind: string; name: string; ratePct: number | null;
    fixedFee: number | null; monthlyAmount: number | null;
    isActive: boolean; sortOrder: number;
  }[];
}

function validateMergedSetting(m: MergedSetting) {
  const bad = (field: string, message: string) => {
    throw new ApiError(400, "dados_invalidos", `${field}: ${message}`);
  };
  if (m.defaultMarkupPct < 0 || m.defaultMarkupPct > 500) {
    bad("defaultMarkupPct", "deve ficar entre 0 e 500 (% de lucro sobre o custo completo)");
  }
  if (m.defaultLossPct < 0 || m.defaultLossPct >= 100) {
    bad("defaultLossPct", "perdas padrão devem ficar entre 0 e menos de 100%");
  }
  if (m.indirectMethod === "percentual_producao" && m.indirectPct === null) {
    bad("indirectPct", "método percentual sobre a produção exige o percentual de indiretos");
  }
  if (m.indirectMethod === "valor_unidade" && m.indirectPerUnit === null) {
    bad("indirectPerUnit", "método valor por unidade exige o valor por unidade vendável");
  }
  if (m.indirectMethod === "valor_hora" && m.indirectPerHour === null) {
    bad("indirectPerHour", "método valor por hora exige o valor por hora de produção");
  }
  if (m.indirectMethod === "bolo_mensal"
    && (m.expectedMonthlyUnits === null) === (m.expectedMonthlyHours === null)) {
    bad("expectedMonthlyUnits",
      "bolo mensal rateia por unidades OU por horas: informe exatamente uma base mensal esperada");
  }
  const seen = new Set<string>();
  for (const item of m.items) {
    const key = `${item.kind}:${item.name.trim().toLowerCase()}`;
    if (seen.has(key)) {
      bad("items", `já existe um item "${item.name}" neste tipo de configuração`);
    }
    seen.add(key);
    if ((item.kind === "imposto" || item.kind === "comissao")
      && (item.ratePct === null || item.fixedFee !== null || item.monthlyAmount !== null)) {
      bad("items", `"${item.name}": imposto/comissão é só percentual sobre o preço de venda`);
    }
    if (item.kind === "taxa_pagamento"
      && (item.ratePct === null || item.fixedFee === null || item.monthlyAmount !== null)) {
      bad("items", `"${item.name}": taxa de pagamento exige percentual e taxa fixa (0 se não houver)`);
    }
    if (item.kind === "despesa_indireta"
      && (item.monthlyAmount === null || item.ratePct !== null || item.fixedFee !== null)) {
      bad("items", `"${item.name}": despesa indireta é só valor mensal`);
    }
  }
  if (m.defaultPaymentMethodName !== null) {
    const found = m.items.find((i) => i.kind === "taxa_pagamento"
      && i.name.trim().toLowerCase() === m.defaultPaymentMethodName!.trim().toLowerCase());
    if (!found) {
      bad("defaultPaymentMethodName",
        "o método padrão precisa ser um item taxa_pagamento desta configuração");
    }
    if (found && !found.isActive) {
      bad("defaultPaymentMethodName", "o método de pagamento padrão está inativo");
    }
  }
}

function mergeSetting(
  data: PricingSettingInput, base?: PricingConfigBundle,
): MergedSetting {
  const r = base?.row;
  const pick = <T,>(value: T | undefined, fallback: T): T =>
    value === undefined ? fallback : value;
  const baseItems = (base?.items ?? []).map((i) => ({
    kind: i.kind as string,
    name: i.name as string,
    ratePct: num(i.rate_pct),
    fixedFee: num(i.fixed_fee),
    monthlyAmount: num(i.monthly_amount),
    isActive: Boolean(i.is_active),
    sortOrder: i.sort_order as number,
  }));
  const items = data.items === undefined
    ? baseItems
    : data.items.map((i, idx) => ({
        kind: i.kind,
        name: i.name.trim(),
        ratePct: i.ratePct ?? null,
        fixedFee: i.fixedFee ?? null,
        monthlyAmount: i.monthlyAmount ?? null,
        isActive: i.isActive ?? true,
        sortOrder: i.sortOrder ?? idx,
      }));
  const merged: MergedSetting = {
    defaultMarkupPct: pick(data.defaultMarkupPct, num(r?.default_markup_pct) ?? 0),
    defaultLossPct: pick(data.defaultLossPct, num(r?.default_loss_pct) ?? 0),
    laborRateDefault: pick(data.laborRateDefault, num(r?.labor_rate_default)),
    laborChargesPct: pick(data.laborChargesPct, num(r?.labor_charges_pct) ?? 0),
    energyTariffPerKwh: pick(data.energyTariffPerKwh, num(r?.energy_tariff_per_kwh)),
    gasTariffPerKg: pick(data.gasTariffPerKg, num(r?.gas_tariff_per_kg)),
    waterTariffPerLiter: pick(data.waterTariffPerLiter, num(r?.water_tariff_per_liter)),
    indirectMethod: pick(data.indirectMethod, r?.indirect_method ?? "percentual_producao"),
    // Sem base e sem percentual informado: premissa zero explícita, nunca inventada.
    indirectPct: pick(data.indirectPct,
      r ? num(r.indirect_pct) : 0),
    indirectPerUnit: pick(data.indirectPerUnit, num(r?.indirect_per_unit)),
    indirectPerHour: pick(data.indirectPerHour, num(r?.indirect_per_hour)),
    expectedMonthlyUnits: pick(data.expectedMonthlyUnits, num(r?.expected_monthly_units)),
    expectedMonthlyHours: pick(data.expectedMonthlyHours, num(r?.expected_monthly_hours)),
    defaultPaymentMethodName: pick(data.defaultPaymentMethodName,
      base?.defaultPaymentItem?.name ?? null),
    roundingMode: pick(data.roundingMode, r?.rounding_mode ?? "half_up"),
    notes: pick(data.notes, r?.notes ?? null),
    items,
  };
  validateMergedSetting(merged);
  return merged;
}

async function writeSettingItems(
  tx: Tx, ctx: Ctx, settingId: string, m: MergedSetting,
): Promise<string | null> {
  let defaultItemId: string | null = null;
  for (const item of m.items) {
    const row = (await tx.query(
      `insert into public.pricing_setting_items
         (company_id, pricing_setting_id, kind, name, rate_pct, fixed_fee,
          monthly_amount, is_active, sort_order)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [ctx.companyId, settingId, item.kind, item.name, item.ratePct,
       item.fixedFee, item.monthlyAmount, item.isActive, item.sortOrder])).rows[0] as any;
    if (item.kind === "taxa_pagamento" && m.defaultPaymentMethodName
      && item.name.trim().toLowerCase()
        === m.defaultPaymentMethodName.trim().toLowerCase()) {
      defaultItemId = row.id;
    }
  }
  return defaultItemId;
}

const settingVals = (m: MergedSetting) => [
  m.defaultMarkupPct, m.defaultLossPct, m.laborRateDefault, m.laborChargesPct,
  m.energyTariffPerKwh, m.gasTariffPerKg, m.waterTariffPerLiter,
  m.indirectMethod, m.indirectPct, m.indirectPerUnit, m.indirectPerHour,
  m.expectedMonthlyUnits, m.expectedMonthlyHours, m.roundingMode, m.notes,
];

async function insertSettingTx(
  tx: Tx, ctx: Ctx, m: MergedSetting,
): Promise<PricingConfigBundle> {
  const next = Number((await tx.query(
    `select coalesce(max(version_number),0)+1 as next
     from public.pricing_settings where company_id=$1`,
    [ctx.companyId])).rows[0].next);
  const row = (await tx.query(
    `insert into public.pricing_settings
       (company_id, version_number, status, default_markup_pct, default_loss_pct,
        labor_rate_default, labor_charges_pct, energy_tariff_per_kwh,
        gas_tariff_per_kg, water_tariff_per_liter, indirect_method, indirect_pct,
        indirect_per_unit, indirect_per_hour, expected_monthly_units,
        expected_monthly_hours, rounding_mode, notes, created_by)
     values ($1,$2,'rascunho',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     returning *`,
    [ctx.companyId, next, ...settingVals(m), ctx.userId])).rows[0] as any;
  const defaultItemId = await writeSettingItems(tx, ctx, row.id, m);
  if (defaultItemId) {
    await tx.query(
      `update public.pricing_settings set default_payment_method_id=$3
       where company_id=$1 and id=$2`,
      [ctx.companyId, row.id, defaultItemId]);
  }
  return loadSettingBundle(tx, ctx, row.id);
}

export async function listPricingSettings(db: Database, ctx: Ctx) {
  return run(db, ctx, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireCosts(tx); // matriz: parâmetros de precificação
    const rows = (await tx.query(
      `select * from public.pricing_settings where company_id=$1
       order by version_number desc`, [ctx.companyId])).rows as any[];
    const items = rows.length
      ? (await tx.query(
          `select * from public.pricing_setting_items
           where company_id=$1 and pricing_setting_id = any($2::uuid[])
           order by kind, sort_order, name`,
          [ctx.companyId, rows.map((r) => r.id)])).rows as any[]
      : [];
    const shaped = rows.map((row) => shapeSetting(bundleFrom(
      row, items.filter((i) => i.pricing_setting_id === row.id))));
    return {
      role,
      items: shaped,
      total: shaped.length,
      active: shaped.find((s) => s.status === "ativa") ?? null,
      activeSettingId: shaped.find((s) => s.status === "ativa")?.id ?? null,
    };
  });
}

export async function getPricingSetting(db: Database, ctx: Ctx, id: string) {
  return run(db, ctx, async (tx) => {
    await roleOf(tx, ctx);
    requireCosts(tx); // matriz: parâmetros de precificação
    return shapeSetting(await loadSettingBundle(tx, ctx, id));
  });
}

export async function createPricingSetting(
  db: Database, ctx: Ctx, data: PricingSettingInput,
) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const bundle = await insertSettingTx(tx, ctx, mergeSetting(data));
    await audit(tx, ctx, "create", "pricing_settings", bundle.row.id,
      { versionNumber: bundle.row.version_number, status: "rascunho" });
    return shapeSetting(bundle);
  });
}

export async function clonePricingSetting(db: Database, ctx: Ctx, id: string) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const source = await loadSettingBundle(tx, ctx, id);
    const bundle = await insertSettingTx(tx, ctx, mergeSetting({}, source));
    await audit(tx, ctx, "clone", "pricing_settings", bundle.row.id,
      { sourceSettingId: id, sourceVersionNumber: source.row.version_number,
        versionNumber: bundle.row.version_number });
    return shapeSetting(bundle);
  });
}

export async function updatePricingSetting(
  db: Database, ctx: Ctx, id: string, data: PricingSettingInput,
) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const current = await loadSettingBundle(tx, ctx, id);
    if (current.row.status !== "rascunho") {
      throw new ApiError(409, "configuracao_imutavel",
        "Configuração ativa/arquivada é imutável: clone para um novo rascunho para editar.");
    }
    const m = mergeSetting(data, current);
    await tx.query(
      `update public.pricing_settings set default_payment_method_id=null,
         default_markup_pct=$3, default_loss_pct=$4, labor_rate_default=$5,
         labor_charges_pct=$6, energy_tariff_per_kwh=$7, gas_tariff_per_kg=$8,
         water_tariff_per_liter=$9, indirect_method=$10, indirect_pct=$11,
         indirect_per_unit=$12, indirect_per_hour=$13,
         expected_monthly_units=$14, expected_monthly_hours=$15,
         rounding_mode=$16, notes=$17
       where company_id=$1 and id=$2`,
      [ctx.companyId, id, ...settingVals(m)]);
    // Itens do rascunho são recriados (só o padrão da própria versão os
    // referencia; preferências de variação apontam para itens da ativa).
    await tx.query(
      `delete from public.pricing_setting_items
       where company_id=$1 and pricing_setting_id=$2`, [ctx.companyId, id]);
    const defaultItemId = await writeSettingItems(tx, ctx, id, m);
    if (defaultItemId) {
      await tx.query(
        `update public.pricing_settings set default_payment_method_id=$3
         where company_id=$1 and id=$2`, [ctx.companyId, id, defaultItemId]);
    }
    await audit(tx, ctx, "update", "pricing_settings", id,
      { versionNumber: current.row.version_number });
    return shapeSetting(await loadSettingBundle(tx, ctx, id));
  });
}

export async function activatePricingSetting(db: Database, ctx: Ctx, id: string) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const bundle = await loadSettingBundle(tx, ctx, id);
    if (bundle.row.status === "ativa") {
      throw new ApiError(409, "configuracao_ja_ativa",
        "Esta configuração já é a ativa da empresa.");
    }
    if (bundle.row.status !== "rascunho") {
      throw new ApiError(409, "configuracao_imutavel",
        "Configuração arquivada não pode ser reativada: clone para um novo rascunho e ative o clone.");
    }
    validateMergedSetting(mergeSetting({}, bundle));
    // Deduções sobre o preço bruto precisam somar < 100% com qualquer método
    // de pagamento ativo, senão o gross-up é inválido.
    const activeItems = bundle.items.filter((i) => i.is_active);
    const sumKind = (kind: string) => activeItems
      .filter((i) => i.kind === kind)
      .reduce((acc, i) => acc.add(String(i.rate_pct)), Dec.zero());
    const baseDeductions = sumKind("imposto").add(sumKind("comissao"));
    const paymentItems = activeItems.filter((i) => i.kind === "taxa_pagamento");
    if (baseDeductions.cmp(100) >= 0
      || paymentItems.some((i) => baseDeductions.add(String(i.rate_pct)).cmp(100) >= 0)) {
      throw new ApiError(400, "deducoes_invalidas",
        "Impostos, comissões e taxa de pagamento somam 100% ou mais do preço de venda: ajuste antes de ativar.");
    }
    // Impacto: foto antes (configuração anterior) x depois (nova ativa).
    const variantIds = await eligibleVariantIdsTx(tx, ctx);
    const before = await captureVariantPricingTx(tx, ctx, variantIds);
    const previous = await loadActiveConfig(tx, ctx);
    if (previous) {
      await tx.query(
        `update public.pricing_settings set status='arquivada', valid_to=now()
         where company_id=$1 and id=$2`, [ctx.companyId, previous.row.id]);
    }
    await tx.query(
      `update public.pricing_settings
       set status='ativa', valid_from=now(), valid_to=null
       where company_id=$1 and id=$2`, [ctx.companyId, id]);
    const pricingReviewsCreated = await generatePricingReviewsTx(tx, ctx, {
      triggerKind: "configuracao", triggerRefId: id, before, variantIds,
    });
    await audit(tx, ctx, "activate", "pricing_settings", id, {
      versionNumber: bundle.row.version_number,
      archivedSettingId: previous?.row.id ?? null,
      pricingReviewsCreated,
    });
    return {
      ...shapeSetting(await loadSettingBundle(tx, ctx, id)),
      archivedSettingId: previous?.row.id ?? null,
      pricingReviewsCreated,
    };
  });
}

// ---------- Resolução variação/ficha/método de pagamento ----------
export interface PricingWarning { code: string; message: string; }

async function loadVariantRow(tx: Tx, ctx: Ctx, variantId: string) {
  const row = (await tx.query(
    `select v.*, p.name as product_name, p.status as product_status,
       p.product_type, p.category_id, c.name as category_name
     from public.product_variants_operational v
     join public.products p on p.company_id=v.company_id and p.id=v.product_id
     left join public.categories c on c.company_id=p.company_id and c.id=p.category_id
     where v.company_id=$1 and v.id=$2 and v.deleted_at is null and p.deleted_at is null`,
    [ctx.companyId, variantId])).rows[0] as any;
  if (!row) {
    throw new ApiError(404, "variacao_nao_encontrada",
      "Variação de produto não encontrada nesta empresa.");
  }
  return row;
}

async function eligibleVariantIdsTx(tx: Tx, ctx: Ctx): Promise<string[]> {
  const rows = (await tx.query(
    `select v.id from public.product_variants_operational v
     join public.products p on p.company_id=v.company_id and p.id=v.product_id
     where v.company_id=$1 and v.deleted_at is null and v.is_active
       and p.deleted_at is null and p.status <> 'inativo'
     order by p.name, v.sort_order, v.name`, [ctx.companyId])).rows as any[];
  return rows.map((r) => r.id as string);
}

interface RecipeMeta {
  recipeId: string;
  recipeName: string;
  versionId: string;
  versionNumber: number;
  versionStatus: string;
  markupPct: number | null;
}

async function versionMeta(
  tx: Tx, ctx: Ctx, versionId: string,
): Promise<RecipeMeta | null> {
  const v = (await tx.query(
    `select v.*, r.name as recipe_name, r.deleted_at as recipe_deleted_at
     from public.recipe_versions_operational v
     join public.recipes r on r.company_id=v.company_id and r.id=v.recipe_id
     where v.company_id=$1 and v.id=$2`, [ctx.companyId, versionId])).rows[0] as any;
  if (!v || v.recipe_deleted_at) return null;
  return {
    recipeId: v.recipe_id, recipeName: v.recipe_name, versionId: v.id,
    versionNumber: v.version_number, versionStatus: v.status,
    markupPct: num(v.markup_pct),
  };
}

/**
 * Ficha principal da variação. Vínculo com versão fixada usa aquela versão;
 * sem fixação resolve a publicada atual. allowDraft permite simulação
 * exploratória com rascunho (rotulada, nunca aplicável); relatório/impacto
 * usam só publicada resolvida.
 */
async function resolveVariantRecipe(
  tx: Tx, ctx: Ctx, variantId: string, allowDraft: boolean,
): Promise<{ link: any | null; recipe: RecipeMeta | null }> {
  const link = (await tx.query(
    `select l.* from public.product_variant_recipes l
     where l.company_id=$1 and l.product_variant_id=$2
       and l.is_primary and l.deleted_at is null
     order by l.created_at limit 1`, [ctx.companyId, variantId])).rows[0] as any;
  if (!link) return { link: null, recipe: null };
  if (link.recipe_version_id) {
    const meta = await versionMeta(tx, ctx, link.recipe_version_id);
    if (!meta) return { link, recipe: null };
    if (meta.versionStatus !== "publicada" && !allowDraft) {
      return { link, recipe: null };
    }
    return { link, recipe: meta };
  }
  const published = (await tx.query(
    `select id from public.recipe_versions_operational
     where company_id=$1 and recipe_id=$2 and status='publicada'
     order by version_number desc limit 1`,
    [ctx.companyId, link.recipe_id])).rows[0] as any;
  if (published) return { link, recipe: await versionMeta(tx, ctx, published.id) };
  if (!allowDraft) return { link, recipe: null };
  const latest = (await tx.query(
    `select id from public.recipe_versions_operational
     where company_id=$1 and recipe_id=$2
     order by version_number desc limit 1`,
    [ctx.companyId, link.recipe_id])).rows[0] as any;
  if (!latest) return { link, recipe: null };
  return { link, recipe: await versionMeta(tx, ctx, latest.id) };
}

interface PaymentResolution {
  item: any | null;
  source: "simulador" | "variacao" | "padrao_configuracao" | "nenhum";
  fallback: boolean;
  requestedItemId: string | null;
  warnings: PricingWarning[];
}

async function resolvePaymentMethod(
  tx: Tx, ctx: Ctx,
  opts: {
    config: PricingConfigBundle | null;
    explicitItemId?: string | null;
    variantPreferenceId?: string | null;
  },
): Promise<PaymentResolution> {
  const warnings: PricingWarning[] = [];
  const { config } = opts;
  const defaultItem = (): PaymentResolution => {
    const item = config?.defaultPaymentItem ?? null;
    if (item && !item.is_active) {
      warnings.push({
        code: "metodo_padrao_inativo",
        message: "O método de pagamento padrão da configuração está inativo; simulação sem taxa de pagamento.",
      });
      return { item: null, source: "nenhum", fallback: true,
        requestedItemId: opts.variantPreferenceId ?? null, warnings };
    }
    return {
      item, source: item ? "padrao_configuracao" : "nenhum",
      fallback: false, requestedItemId: opts.variantPreferenceId ?? null, warnings,
    };
  };

  if (opts.explicitItemId) {
    if (!config) {
      throw new ApiError(409, "sem_configuracao_ativa",
        "Sem configuração de precificação ativa: método de pagamento não pode ser escolhido.");
    }
    const item = config.items.find((i) => i.id === opts.explicitItemId);
    if (!item) {
      const elsewhere = (await tx.query(
        `select id, kind from public.pricing_setting_items
         where company_id=$1 and id=$2`, [ctx.companyId, opts.explicitItemId])).rows[0] as any;
      if (!elsewhere || elsewhere.kind !== "taxa_pagamento") {
        throw new ApiError(400, "metodo_pagamento_invalido",
          "Método de pagamento não encontrado nesta empresa.");
      }
      throw new ApiError(400, "metodo_de_outra_configuracao",
        "Método de pagamento pertence a outra versão de configuração: escolha um método da configuração em uso.");
    }
    if (item.kind !== "taxa_pagamento") {
      throw new ApiError(400, "metodo_pagamento_invalido",
        "O item escolhido não é um método de pagamento.");
    }
    if (!item.is_active) {
      throw new ApiError(400, "metodo_pagamento_inativo",
        `Método de pagamento "${item.name}" está inativo nesta configuração.`);
    }
    return { item, source: "simulador", fallback: false,
      requestedItemId: opts.explicitItemId, warnings };
  }

  if (opts.variantPreferenceId) {
    const preferred = config?.items.find((i) => i.id === opts.variantPreferenceId);
    if (preferred && preferred.kind === "taxa_pagamento" && preferred.is_active) {
      return { item: preferred, source: "variacao", fallback: false,
        requestedItemId: opts.variantPreferenceId, warnings };
    }
    // Preferência aponta para item de versão arquivada/inativo: resolve para
    // o padrão da configuração ativa e sinaliza (nunca usa taxa velha calado).
    const resolved = defaultItem();
    warnings.push({
      code: "metodo_pagamento_fallback",
      message: config
        ? "O método de pagamento salvo na variação é de uma configuração arquivada (ou está inativo); usando o método padrão da configuração ativa."
        : "O método de pagamento salvo na variação não pôde ser usado sem configuração ativa; simulação sem taxa de pagamento.",
    });
    return { ...resolved, fallback: true,
      requestedItemId: opts.variantPreferenceId, warnings };
  }

  return defaultItem();
}

export interface ResaleCostBasis {
  stockItemId: string;
  /** Custo de compra por unidade usado como base (reposição). */
  unitCost: Dec;
  /** Custo médio do estoque, para comparação rotulada. */
  averageUnitCost: Dec | null;
  source: "fornecedor_preferido" | "custo_medio" | "ultimo_lote";
  supplierName: string | null;
}

export interface PricingComputation {
  variant: any | null;
  link: any | null;
  recipe: RecipeMeta | null;
  /** Base do custo: ficha técnica ou custo de compra da revenda. */
  costBasis?: "ficha" | "revenda_compra" | null;
  resale?: ResaleCostBasis | null;
  config: PricingConfigBundle | null;
  payment: PaymentResolution;
  result: PricingResult | null;
  blockers: string[];
  warnings: PricingWarning[];
  canApplyPrice: boolean;
}

interface ComputeOpts {
  markupPct?: number | null;
  paymentMethodItemId?: string | null;
  pricingSettingId?: string | null;
  configOverride?: PricingConfigBundle | null;
  expectedUnitsPerSale?: number;
  roundingMode?: RoundingMode;
  simulatedPrice?: number | null;
  appliedPrice?: number | null;
  allowDraftRecipe?: boolean;
}

async function resolveConfig(
  tx: Tx, ctx: Ctx, opts: ComputeOpts,
): Promise<PricingConfigBundle | null> {
  if (opts.pricingSettingId) return loadSettingBundle(tx, ctx, opts.pricingSettingId);
  if (opts.configOverride !== undefined) return opts.configOverride;
  return loadActiveConfig(tx, ctx);
}

function finishComputation(
  base: Omit<PricingComputation, "blockers" | "canApplyPrice" | "warnings"> & {
    warnings: PricingWarning[];
  },
): PricingComputation {
  const blockers: string[] = [];
  if (!base.variant) blockers.push("sem_variacao");
  if (!base.recipe && base.costBasis !== "revenda_compra") {
    blockers.push("sem_ficha_publicada");
  }
  else if (base.recipe && base.recipe.versionStatus !== "publicada") {
    blockers.push("sem_ficha_publicada");
  }
  if (!base.config) blockers.push("sem_configuracao_ativa");
  else if (base.config.row.status !== "ativa") blockers.push("configuracao_nao_ativa");
  if (base.result && !base.result.isComplete) blockers.push("custo_incompleto");
  if (base.result && base.result.fullCost.isZero()) blockers.push("custo_zero");
  const canApplyPrice = !!base.result?.canApplyPrice && blockers.length === 0;
  return { ...base, blockers, canApplyPrice };
}

async function computeWithRecipe(
  tx: Tx, ctx: Ctx,
  args: {
    variant: any | null;
    link: any | null;
    recipe: RecipeMeta | null;
    opts: ComputeOpts;
  },
): Promise<PricingComputation> {
  const { variant, link, recipe, opts } = args;
  const config = await resolveConfig(tx, ctx, opts);
  const payment = await resolvePaymentMethod(tx, ctx, {
    config,
    explicitItemId: opts.paymentMethodItemId ?? null,
    variantPreferenceId: variant?.pricing_payment_method_id ?? null,
  });
  const warnings = [...payment.warnings];
  if (config && config.row.status !== "ativa") {
    warnings.push({
      code: "configuracao_nao_ativa",
      message: `Prévia com configuração em ${config.row.status} (versão ${config.row.version_number}); aplicar/salvar exige a configuração ativa.`,
    });
  }
  if (recipe && recipe.versionStatus !== "publicada") {
    warnings.push({
      code: "ficha_nao_publicada",
      message: `Ficha em ${recipe.versionStatus}: simulação exploratória, preço oficial exige ficha publicada.`,
    });
  }
  // Revenda sem ficha (Fase 4 etapa 3, plano §3.10): o custo de
  // compra mais recente (fornecedor preferido) ou o custo médio do
  // estoque alimentam relatório/simulador com a base rotulada.
  // Variação com ficha continua precificando pela ficha.
  let resale: ResaleCostBasis | null = null;
  let node: RecipeCostNode;
  if (!recipe) {
    resale = variant?.product_type === "revenda"
      ? await loadResaleCostBasisTx(tx, ctx, variant.id) : null;
    if (!resale) {
      warnings.push({
        code: "sem_ficha",
        message: variant
          ? "Variação sem ficha principal publicada resolvida e sem custo de compra de revenda: não precificável."
          : "Receita sem versão para precificar.",
      });
      return finishComputation({
        variant, link, recipe, config, payment, result: null, warnings,
        costBasis: null, resale: null,
      });
    }
    warnings.push({
      code: "revenda_custo_compra",
      message: `Base de custo: compra de revenda (${resale.source === "fornecedor_preferido" ? "fornecedor preferido" : resale.source === "custo_medio" ? "custo médio do estoque" : "último lote"}), sem ficha técnica.`,
    });
    node = {
      recipeId: `revenda:${variant.id}`,
      name: variant.product_name,
      yieldQty: 1,
      yieldUnit: "un",
      sections: [{
        kind: "outro",
        title: "Custo de compra (revenda)",
        items: [{
          type: "ingrediente",
          ingredientId: resale.stockItemId,
          name: variant.product_name,
          kind: "revenda",
          qty: 1, unit: "un", baseUnit: "un",
          unitCostBase: resale.unitCost.toString(),
        }],
      }],
    };
  } else {
    node = await loadVersionNode(tx, ctx, recipe.versionId);
  }
  const paymentMethod: PaymentMethodInput | null = payment.item
    ? {
        name: payment.item.name,
        ratePct: String(payment.item.rate_pct),
        fixedFee: String(payment.item.fixed_fee ?? 0),
      }
    : null;
  let result: PricingResult;
  try {
    result = computePricing({
      recipe: node,
      config: config?.input ?? null,
      markupPct: opts.markupPct ?? null,
      variantTargetMarkupPct: variant?.target_markup_pct ?? null,
      paymentMethod,
      expectedUnitsPerSale: opts.expectedUnitsPerSale,
      scaleFactor: resale ? 1 : (link ? String(link.scale_factor) : 1),
      variantYieldQty: resale ? 1 : (variant?.yield_qty ?? null),
      currentPrice: variant?.price_override ?? null,
      appliedPrice: opts.appliedPrice ?? opts.simulatedPrice ?? null,
    });
  } catch (e) {
    return mapPricingError(e);
  }
  if (opts.roundingMode && opts.roundingMode !== result.roundingMode) {
    const rounded = applyRoundingMode(result.suggestedPrice, opts.roundingMode);
    result = {
      ...result,
      roundingMode: opts.roundingMode,
      suggestedRoundedPrice: rounded,
      atSuggestedRounded: computePriceIndicators({
        price: rounded,
        productionCost: result.productionCost,
        indirectCost: result.indirectCost,
        fullCost: result.fullCost,
        taxPct: result.taxPct,
        paymentFeePct: result.paymentFeePct,
        commissionPct: result.commissionPct,
        fixedFee: result.fixedFee,
        variantYieldQty: result.variantYieldQty,
      }),
    };
  }
  if (!result.hasConfig) {
    warnings.push({
      code: "sem_configuracao",
      message: "Sem configuração de precificação ativa: valores só com o custo da ficha (premissas zero), sem impostos/taxas/indiretos.",
    });
  }
  if (!result.isComplete) {
    warnings.push({
      code: "custo_incompleto",
      message: "Custo incompleto (subtotal parcial conhecido): aplicar preço oficial está bloqueado até completar as premissas.",
    });
  }
  return finishComputation({
    variant, link, recipe, config, payment, result, warnings,
    costBasis: resale ? "revenda_compra" : "ficha", resale,
  });
}

/**
 * Custo de compra da revenda: embalagem do fornecedor preferido
 * convertida p/ unidade; sem preferido, custo médio do estoque;
 * sem saldo, custo de aquisição do lote mais recente.
 */
async function loadResaleCostBasisTx(
  tx: Tx, ctx: Ctx, variantId: string,
): Promise<ResaleCostBasis | null> {
  const item = (await tx.query(
    `select s.id, s.base_unit_code,
            coalesce(b.average_unit_cost, 0) as average_unit_cost,
            coalesce(b.qty_on_hand, 0) as qty_on_hand
     from public.stock_items s
     left join public.stock_item_balances_operational b
       on b.company_id = s.company_id and b.stock_item_id = s.id
     where s.company_id = $1 and s.product_variant_id = $2
       and s.deleted_at is null`,
    [ctx.companyId, variantId])).rows[0] as any;
  if (!item) return null;
  const average = Dec.from(String(item.average_unit_cost ?? 0));
  const preferred = (await tx.query(
    `select si.purchase_qty, si.purchase_unit_code, si.purchase_price,
            sup.name as supplier_name
     from public.supplier_items si
     join public.suppliers_operational sup
       on sup.company_id = si.company_id and sup.id = si.supplier_id
      and sup.deleted_at is null and sup.is_active
     where si.company_id = $1 and si.stock_item_id = $2
       and si.is_preferred and si.deleted_at is null
     limit 1`,
    [ctx.companyId, item.id])).rows[0] as any;
  if (preferred && Dec.from(String(preferred.purchase_qty)).isPositive()) {
    try {
      const baseQty = convertQtyDec(
        String(preferred.purchase_qty),
        preferred.purchase_unit_code as UnitCode,
        item.base_unit_code as UnitCode, null);
      const unitCost = Dec.from(String(preferred.purchase_price))
        .div(baseQty);
      if (unitCost.isPositive()) {
        return { stockItemId: item.id, unitCost,
                 averageUnitCost: average.isPositive() ? average : null,
                 source: "fornecedor_preferido",
                 supplierName: preferred.supplier_name };
      }
    } catch { /* embalagem incompatível: cai para o médio/lote */ }
  }
  if (average.isPositive() && Dec.from(String(item.qty_on_hand)).isPositive()) {
    return { stockItemId: item.id, unitCost: average,
             averageUnitCost: average, source: "custo_medio",
             supplierName: null };
  }
  const lot = (await tx.query(
    `select acquisition_unit_cost from public.stock_lots_operational
     where company_id = $1 and stock_item_id = $2
       and acquisition_unit_cost > 0
     order by received_at desc, created_at desc limit 1`,
    [ctx.companyId, item.id])).rows[0] as any;
  if (lot) {
    const unitCost = Dec.from(String(lot.acquisition_unit_cost));
    return { stockItemId: item.id, unitCost,
             averageUnitCost: average.isPositive() ? average : null,
             source: "ultimo_lote", supplierName: null };
  }
  if (average.isPositive()) {
    return { stockItemId: item.id, unitCost: average,
             averageUnitCost: average, source: "custo_medio",
             supplierName: null };
  }
  return null;
}

export async function computeVariantPricingTx(
  tx: Tx, ctx: Ctx, variantId: string, opts: ComputeOpts = {},
): Promise<PricingComputation> {
  const variant = await loadVariantRow(tx, ctx, variantId);
  const { link, recipe } = await resolveVariantRecipe(
    tx, ctx, variantId, opts.allowDraftRecipe ?? true);
  return computeWithRecipe(tx, ctx, { variant, link, recipe, opts });
}

function serializeComputation(c: PricingComputation) {
  const r = c.result;
  const out: Record<string, unknown> = {
    variantId: c.variant?.id ?? null,
    productId: c.variant?.product_id ?? null,
    productName: c.variant?.product_name ?? null,
    variantName: c.variant?.name ?? null,
    sku: c.variant?.sku ?? null,
    variantTargetMarkupPct: num(c.variant?.target_markup_pct),
    variantPricingPaymentMethodId: c.variant?.pricing_payment_method_id ?? null,
    recipeId: c.recipe?.recipeId ?? null,
    recipeName: c.recipe?.recipeName ?? null,
    recipeVersionId: c.recipe?.versionId ?? null,
    recipeVersionNumber: c.recipe?.versionNumber ?? null,
    recipeVersionStatus: c.recipe?.versionStatus ?? null,
    productType: c.variant?.product_type ?? null,
    costBasis: c.costBasis ?? (c.recipe ? "ficha" : null),
    costBasisLabel: c.costBasis === "revenda_compra"
      ? "Custo de compra (revenda)" : c.recipe ? "Ficha técnica" : null,
    resaleUnitCost: c.resale ? c.resale.unitCost.toNumber() : null,
    resaleAverageUnitCost: c.resale?.averageUnitCost
      ? c.resale.averageUnitCost.toNumber() : null,
    resaleCostSource: c.resale?.source ?? null,
    resaleSupplierName: c.resale?.supplierName ?? null,
    linkId: c.link?.id ?? null,
    scaleFactor: c.link ? num(c.link.scale_factor) : 1,
    pricingSettingId: c.config?.row.id ?? null,
    pricingSettingVersion: c.config?.row.version_number ?? null,
    pricingSettingStatus: c.config?.row.status ?? null,
    hasConfig: !!c.config,
    paymentMethod: c.payment.item
      ? {
          id: c.payment.item.id,
          name: c.payment.item.name,
          ratePct: num(c.payment.item.rate_pct),
          fixedFee: num(c.payment.item.fixed_fee),
          source: c.payment.source,
        }
      : null,
    paymentMethodSource: c.payment.source,
    paymentMethodFallback: c.payment.fallback,
    requestedPaymentMethodItemId: c.payment.requestedItemId,
    warnings: c.warnings,
    applyBlockers: c.blockers,
    canApplyPrice: c.canApplyPrice,
    isComplete: r ? r.isComplete : false,
    missingIngredientIds: r?.missingIngredientIds ?? [],
    missingPricingInputs: r?.missingPricingInputs ?? [],
    alerts: r?.alerts ?? [],
  };
  moneyFields(out, "currentPrice", decOrNull(c.variant?.price_override));
  if (!r) {
    out.pricing = null;
    return out;
  }
  moneyFields(out, "markupPct", r.markupPct);
  moneyFields(out, "variantYieldQty", r.variantYieldQty);
  moneyFields(out, "productionMinutes", r.productionMinutes);
  moneyFields(out, "itemsCost", r.itemsCost);
  moneyFields(out, "lossCost", r.lossCost);
  moneyFields(out, "adjustedItemsCost", r.adjustedItemsCost);
  moneyFields(out, "directCost", r.directCost);
  moneyFields(out, "productionCost", r.productionCost);
  moneyFields(out, "indirectCost", r.indirectCost);
  moneyFields(out, "monthlyIndirectTotal", r.monthlyIndirectTotal);
  moneyFields(out, "fullCost", r.fullCost);
  moneyFields(out, "unitProductionCost", r.unitProductionCost);
  moneyFields(out, "unitFullCost", r.unitFullCost);
  moneyFields(out, "taxPct", r.taxPct);
  moneyFields(out, "paymentFeePct", r.paymentFeePct);
  moneyFields(out, "commissionPct", r.commissionPct);
  moneyFields(out, "totalDeductionPct", r.totalDeductionPct);
  moneyFields(out, "fixedFee", r.fixedFee);
  moneyFields(out, "desiredProfit", r.desiredProfit);
  moneyFields(out, "minimumPrice", r.minimumPrice);
  moneyFields(out, "minimumUnitPrice", r.minimumUnitPrice);
  moneyFields(out, "minimumApplicablePrice", r.minimumApplicablePrice);
  moneyFields(out, "suggestedPrice", r.suggestedPrice);
  moneyFields(out, "suggestedUnitPrice", r.suggestedUnitPrice);
  moneyFields(out, "suggestedRoundedPrice", r.suggestedRoundedPrice);
  moneyFields(out, "suggestedRoundedUnitPrice",
    r.suggestedRoundedPrice.div(r.variantYieldQty));
  out.indirectMethod = r.indirectMethod;
  out.roundingMode = r.roundingMode;
  out.current = serializeIndicators(r.current);
  out.atMinimum = serializeIndicators(r.atMinimum);
  out.atSuggested = serializeIndicators(r.atSuggested);
  out.atSuggestedRounded = serializeIndicators(r.atSuggestedRounded);
  out.simulated = serializeIndicators(r.applied);
  out.recipeCost = serializeRecipeCost(r.recipeCost);
  return out;
}

// ---------- Snapshots de precificação (imutáveis/reconstruíveis) ----------
function snapshotDetail(
  c: PricingComputation,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const r = c.result;
  const priceSources: Record<string, unknown>[] = [];
  const components: Record<string, unknown>[] = [];
  const walk = (cost: PricingResult["recipeCost"]) => {
    for (const s of cost.sectionSubtotals) {
      for (const line of s.items) {
        if (line.type === "ingrediente") {
          priceSources.push({
            ingredientId: line.ingredientId, name: line.name ?? null,
            priceHistoryId: line.priceHistoryId ?? null,
            unitCostBase: line.unitCostBase?.toString() ?? null,
            normalizedQty: line.normalizedQty.toString(),
            normalizedUnit: line.normalizedUnit,
            lineCost: line.lineCost?.toString() ?? null,
          });
        } else {
          components.push({
            componentRecipeId: line.componentRecipeId,
            componentVersionId: line.componentVersionId,
            name: line.name ?? null,
            normalizedQty: line.normalizedQty.toString(),
            normalizedUnit: line.normalizedUnit,
            componentProductionCost: line.component?.totalCost.toString() ?? null,
          });
          if (line.component) walk(line.component);
        }
      }
    }
  };
  if (r) walk(r.recipeCost);
  const exact = (d: Dec | null | undefined) => (d ? d.toString() : null);
  return {
    version: 1,
    variant: c.variant ? {
      id: c.variant.id, productId: c.variant.product_id,
      productName: c.variant.product_name, name: c.variant.name,
      yieldQty: c.variant.yield_qty, targetMarkupPct: c.variant.target_markup_pct,
      pricingPaymentMethodId: c.variant.pricing_payment_method_id,
      currentPriceBefore: c.variant.price_override,
    } : null,
    recipe: c.recipe,
    costBasis: c.costBasis ?? (c.recipe ? "ficha" : null),
    resale: c.resale ? {
      stockItemId: c.resale.stockItemId,
      unitCost: c.resale.unitCost.toString(),
      averageUnitCost: c.resale.averageUnitCost?.toString() ?? null,
      source: c.resale.source,
      supplierName: c.resale.supplierName,
    } : null,
    link: c.link ? {
      id: c.link.id, scaleFactor: c.link.scale_factor,
      isPrimary: c.link.is_primary, recipeVersionId: c.link.recipe_version_id,
    } : null,
    config: c.config ? {
      id: c.config.row.id, versionNumber: c.config.row.version_number,
      status: c.config.row.status,
      defaultMarkupPct: c.config.row.default_markup_pct,
      defaultLossPct: c.config.row.default_loss_pct,
      laborRateDefault: c.config.row.labor_rate_default,
      laborChargesPct: c.config.row.labor_charges_pct,
      energyTariffPerKwh: c.config.row.energy_tariff_per_kwh,
      gasTariffPerKg: c.config.row.gas_tariff_per_kg,
      waterTariffPerLiter: c.config.row.water_tariff_per_liter,
      indirectMethod: c.config.row.indirect_method,
      indirectPct: c.config.row.indirect_pct,
      indirectPerUnit: c.config.row.indirect_per_unit,
      indirectPerHour: c.config.row.indirect_per_hour,
      expectedMonthlyUnits: c.config.row.expected_monthly_units,
      expectedMonthlyHours: c.config.row.expected_monthly_hours,
      roundingMode: c.config.row.rounding_mode,
      items: c.config.items.map((i) => ({
        id: i.id, kind: i.kind, name: i.name, ratePct: i.rate_pct,
        fixedFee: i.fixed_fee, monthlyAmount: i.monthly_amount,
        isActive: i.is_active,
      })),
    } : null,
    paymentMethod: {
      itemId: c.payment.item?.id ?? null,
      name: c.payment.item?.name ?? null,
      ratePct: c.payment.item?.rate_pct ?? null,
      fixedFee: c.payment.item?.fixed_fee ?? null,
      source: c.payment.source,
      fallback: c.payment.fallback,
      requestedItemId: c.payment.requestedItemId,
    },
    warnings: c.warnings,
    applyBlockers: c.blockers,
    priceSources,
    components,
    sectionSubtotals: r
      ? serializeRecipeCost(r.recipeCost).sectionSubtotals : null,
    exact: r ? {
      markupPct: exact(r.markupPct),
      itemsCost: exact(r.itemsCost), lossCost: exact(r.lossCost),
      adjustedItemsCost: exact(r.adjustedItemsCost),
      directCost: exact(r.directCost), productionCost: exact(r.productionCost),
      indirectCost: exact(r.indirectCost), fullCost: exact(r.fullCost),
      unitFullCost: exact(r.unitFullCost),
      taxPct: exact(r.taxPct), paymentFeePct: exact(r.paymentFeePct),
      commissionPct: exact(r.commissionPct), fixedFee: exact(r.fixedFee),
      minimumPrice: exact(r.minimumPrice),
      minimumApplicablePrice: exact(r.minimumApplicablePrice),
      suggestedPrice: exact(r.suggestedPrice),
      suggestedRoundedPrice: exact(r.suggestedRoundedPrice),
      suggestedUnitPrice: exact(r.suggestedUnitPrice),
      missingIngredientIds: r.missingIngredientIds,
      missingPricingInputs: r.missingPricingInputs,
      alerts: r.alerts,
    } : null,
    ...extra,
  };
}

function shapeSnapshot(s: any) {
  const out: Record<string, unknown> = {
    ...s,
    productVariantId: s.product_variant_id,
    recipeId: s.recipe_id,
    recipeVersionId: s.recipe_version_id,
    pricingSettingId: s.pricing_setting_id,
    paymentMethodItemId: s.payment_method_item_id,
    calculatedAt: s.calculated_at,
    isComplete: s.is_complete,
    scaleFactor: num(s.scale_factor),
    yieldQty: num(s.yield_qty),
    markupPct: num(s.markup_pct),
    createdBy: s.created_by,
    createdAt: s.created_at,
  };
  for (const [camel, snake] of [
    ["itemsCost", "items_cost"], ["lossCost", "loss_cost"],
    ["directCost", "direct_cost"], ["productionCost", "production_cost"],
    ["indirectCost", "indirect_cost"], ["fullCost", "full_cost"],
    ["unitFullCost", "unit_full_cost"], ["taxPct", "tax_pct"],
    ["paymentFeePct", "payment_fee_pct"], ["commissionPct", "commission_pct"],
    ["fixedFee", "fixed_fee"], ["minimumPrice", "minimum_price"],
    ["suggestedPrice", "suggested_price"],
    ["suggestedUnitPrice", "suggested_unit_price"],
    ["currentPriceBefore", "current_price_before"],
    ["appliedPrice", "applied_price"],
    ["estimatedProfit", "estimated_profit"],
    ["contributionMargin", "contribution_margin"],
    ["contributionMarginPct", "contribution_margin_pct"],
    ["profitMarginPct", "profit_margin_pct"],
    ["realizedMarkupPct", "realized_markup_pct"],
  ] as const) {
    moneyFields(out, camel, decOrNull(s[snake]));
  }
  return out;
}

async function insertSnapshotTx(
  tx: Tx, ctx: Ctx, c: PricingComputation,
  o: {
    reason: "simulacao_salva" | "aplicacao" | "manual" | "revisao";
    appliedPrice?: Dec | null;
    detailExtra?: Record<string, unknown>;
  },
) {
  if (!c.variant) throw new ApiError(400, "sem_variacao", "Snapshot exige uma variação.");
  const r = c.result;
  const applied = o.appliedPrice ?? null;
  // Indicadores gravados: preço aplicado > preço vigente > sugerido arredondado.
  const basis = applied && r
    ? { label: "aplicado", ind: r.applied }
    : r?.current
      ? { label: "atual", ind: r.current }
      : { label: "sugerido_arredondado", ind: r?.atSuggestedRounded ?? null };
  const detail = snapshotDetail(c, {
    reason: o.reason,
    indicatorsBasis: basis.label,
    appliedPrice: applied?.toString() ?? null,
    ...(o.detailExtra ?? {}),
  });
  const dec = (d: Dec | null | undefined) => (d ? d.toString() : null);
  const row = (await tx.query(
    `insert into public.pricing_snapshots
       (company_id, product_variant_id, recipe_id, recipe_version_id,
        pricing_setting_id, payment_method_item_id, reason, is_complete,
        scale_factor, yield_qty, markup_pct, items_cost, loss_cost, direct_cost,
        production_cost, indirect_cost, full_cost, unit_full_cost, tax_pct,
        payment_fee_pct, commission_pct, fixed_fee, minimum_price,
        suggested_price, suggested_unit_price, current_price_before,
        applied_price, estimated_profit, contribution_margin,
        contribution_margin_pct, profit_margin_pct, realized_markup_pct,
        detail, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
             $19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33::jsonb,$34)
     returning *`,
    [ctx.companyId, c.variant.id, c.recipe?.recipeId ?? null,
     c.recipe?.versionId ?? null, c.config?.row.id ?? null,
     c.payment.item?.id ?? null, o.reason, r ? r.isComplete : false,
     c.link ? String(c.link.scale_factor) : "1",
     r ? r.variantYieldQty.toString() : c.variant.yield_qty,
     r ? r.markupPct.toString() : "0",
     dec(r?.itemsCost), dec(r?.lossCost), dec(r?.directCost),
     dec(r?.productionCost), dec(r?.indirectCost), dec(r?.fullCost),
     dec(r?.unitFullCost), dec(r?.taxPct) ?? "0",
     dec(r?.paymentFeePct) ?? "0", dec(r?.commissionPct) ?? "0",
     dec(r?.fixedFee) ?? "0", dec(r?.minimumPrice), dec(r?.suggestedPrice),
     dec(r?.suggestedUnitPrice), c.variant.price_override,
     applied?.toString() ?? null,
     dec(basis.ind?.profit), dec(basis.ind?.contributionMargin),
     dec(basis.ind?.contributionMarginPct), dec(basis.ind?.profitMarginPct),
     dec(basis.ind?.realizedMarkupPct),
     JSON.stringify(detail), ctx.userId])).rows[0] as any;
  return shapeSnapshot(row);
}

// ---------- Simular / salvar simulação / aplicar / manual ----------
function assertExpectedCurrentPrice(variant: any, expected: number | null) {
  const current = decOrNull(variant.price_override);
  const expectedDec = expected === null ? null : Dec.from(expected);
  const same = (current === null) === (expectedDec === null)
    && (current === null || current.equals(expectedDec as Dec));
  if (!same) {
    throw new ApiError(409, "preco_desatualizado",
      `O preço atual da variação mudou (agora ${current ? `R$ ${current.format(2)}` : "sem preço"}): recarregue a simulação antes de aplicar.`);
  }
}

async function resolvePendingReviewsTx(
  tx: Tx, ctx: Ctx, variantId: string,
): Promise<number> {
  const rows = (await tx.query(
    `update public.pricing_reviews
     set status='revisada', reviewed_by=$3, reviewed_at=now()
     where company_id=$1 and product_variant_id=$2 and status='pendente'
     returning id`, [ctx.companyId, variantId, ctx.userId])).rows as any[];
  return rows.length;
}

export async function simulateVariantPricing(
  db: Database, ctx: Ctx, variantId: string, data: SimulatePricingInput,
) {
  return run(db, ctx, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    requireCosts(tx); // custo/precificação: liberação financeira ou owner/admin
    const c = await computeVariantPricingTx(tx, ctx, variantId, {
      markupPct: data.markupPct ?? null,
      paymentMethodItemId: data.paymentMethodItemId ?? null,
      pricingSettingId: data.pricingSettingId ?? null,
      expectedUnitsPerSale: data.expectedUnitsPerSale,
      roundingMode: data.roundingMode,
      simulatedPrice: data.simulatedPrice ?? null,
      allowDraftRecipe: true,
    });
    return serializeComputation(c);
  });
}

export async function simulateRecipePricing(
  db: Database, ctx: Ctx, recipeId: string,
  data: SimulatePricingInput & { versionId?: string },
) {
  return run(db, ctx, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    requireCosts(tx); // custo/precificação: liberação financeira ou owner/admin
    const recipe = (await tx.query(
      `select id, name from public.recipes
       where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, recipeId])).rows[0] as any;
    if (!recipe) {
      throw new ApiError(404, "nao_encontrado", "Receita não encontrada nesta empresa.");
    }
    let meta: RecipeMeta | null = null;
    if (data.versionId) {
      meta = await versionMeta(tx, ctx, data.versionId);
      if (!meta || meta.recipeId !== recipeId) {
        throw new ApiError(400, "versao_invalida", "Versão informada não pertence a esta receita.");
      }
    } else {
      const version = (await tx.query(
        `select id from public.recipe_versions_operational
         where company_id=$1 and recipe_id=$2
         order by (status='publicada') desc, version_number desc limit 1`,
        [ctx.companyId, recipeId])).rows[0] as any;
      if (version) meta = await versionMeta(tx, ctx, version.id);
    }
    const c = await computeWithRecipe(tx, ctx, {
      variant: null, link: null, recipe: meta,
      opts: {
        markupPct: data.markupPct ?? null,
        paymentMethodItemId: data.paymentMethodItemId ?? null,
        pricingSettingId: data.pricingSettingId ?? null,
        expectedUnitsPerSale: data.expectedUnitsPerSale,
        roundingMode: data.roundingMode,
        simulatedPrice: data.simulatedPrice ?? null,
      },
    });
    return serializeComputation(c);
  });
}

export async function savePricingSimulation(
  db: Database, ctx: Ctx, variantId: string, data: SaveSimulationInput,
) {
  return run(db, ctx, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    requireCosts(tx); // custo/precificação: liberação financeira ou owner/admin
    const c = await computeVariantPricingTx(tx, ctx, variantId, {
      markupPct: data.markupPct ?? null,
      paymentMethodItemId: data.paymentMethodItemId ?? null,
      pricingSettingId: data.pricingSettingId ?? null,
      expectedUnitsPerSale: data.expectedUnitsPerSale,
      roundingMode: data.roundingMode,
      allowDraftRecipe: true,
    });
    if (!c.result) {
      throw new ApiError(409, "sem_ficha_publicada",
        "Variação sem ficha vinculada resolvida: nada para salvar como simulação.");
    }
    if (c.config && c.config.row.status !== "ativa") {
      throw new ApiError(409, "configuracao_nao_ativa",
        "Salvar simulação exige a configuração ativa; prévia de rascunho não é salva.");
    }
    const snapshot = await insertSnapshotTx(tx, ctx, c, {
      reason: "simulacao_salva",
      detailExtra: { expectedUnitsPerSale: data.expectedUnitsPerSale ?? 1 },
    });
    await audit(tx, ctx, "create", "pricing_snapshots", snapshot.id as string,
      { variantId, reason: "simulacao_salva", isComplete: c.result.isComplete });
    return { snapshot, pricing: serializeComputation(c) };
  });
}

export async function applyVariantPrice(
  db: Database, ctx: Ctx, variantId: string, data: ApplyPriceInput,
) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    if (data.confirm !== true) {
      throw new ApiError(400, "confirmacao_necessaria",
        "Confirme explicitamente a aplicação do preço (confirm: true).");
    }
    const confirmed = Dec.from(data.confirmedPrice);
    if (!confirmed.isPositive()) {
      throw new ApiError(400, "dados_invalidos", "confirmedPrice: preço aplicado deve ser maior que zero.");
    }
    const c = await computeVariantPricingTx(tx, ctx, variantId, {
      markupPct: data.markupPct ?? null,
      paymentMethodItemId: data.paymentMethodItemId ?? null,
      pricingSettingId: data.pricingSettingId ?? null,
      expectedUnitsPerSale: data.expectedUnitsPerSale,
      roundingMode: data.roundingMode,
      appliedPrice: data.confirmedPrice,
      allowDraftRecipe: true,
    });
    assertExpectedCurrentPrice(c.variant, data.expectedCurrentPrice);
    if (!c.result || c.blockers.length > 0) {
      const messages: Record<string, string> = {
        sem_ficha_publicada: "sem ficha principal publicada resolvida para a variação",
        sem_configuracao_ativa: "sem configuração de precificação ativa",
        configuracao_nao_ativa: "a configuração informada não é a ativa",
        custo_incompleto: "custo incompleto (ingrediente/premissa faltante)",
        custo_zero: "custo completo zerado",
        sem_variacao: "variação não encontrada",
      };
      throw new ApiError(409, "preco_nao_aplicavel",
        `Preço oficial bloqueado: ${c.blockers.map((b) => messages[b] ?? b).join("; ")}.`);
    }
    const r = c.result;
    const allowed = [
      r.suggestedRoundedPrice,
      r.minimumApplicablePrice,
      applyRoundingMode(r.suggestedPrice, "half_up"),
      applyRoundingMode(r.suggestedPrice, "para_cima"),
      applyRoundingMode(r.suggestedPrice, "comercial"),
    ];
    if (!allowed.some((price) => price.equals(confirmed))) {
      throw new ApiError(409, "preco_confirmado_divergente",
        `O preço confirmado (R$ ${confirmed.format(2)}) não é o sugerido arredondado (R$ ${r.suggestedRoundedPrice.format(2)}) nem o mínimo aplicável (R$ ${r.minimumApplicablePrice.format(2)}) recalculados no servidor. Para preço livre, use o preço manual com motivo.`);
    }
    const oldPrice = num(c.variant.price_override);
    const snapshot = await insertSnapshotTx(tx, ctx, c, {
      reason: "aplicacao",
      appliedPrice: confirmed,
      detailExtra: {
        expectedUnitsPerSale: data.expectedUnitsPerSale ?? 1,
        expectedCurrentPrice: data.expectedCurrentPrice,
      },
    });
    await tx.query(
      `update public.product_variants set price_override=$3
       where company_id=$1 and id=$2`,
      [ctx.companyId, variantId, confirmed.format(2)]);
    await tx.query(
      `insert into public.product_variant_price_history
         (company_id, product_variant_id, old_price, new_price, source,
          pricing_snapshot_id, created_by)
       values ($1,$2,$3,$4,'aplicacao_sugerido',$5,$6)`,
      [ctx.companyId, variantId, oldPrice, confirmed.format(2),
       snapshot.id, ctx.userId]);
    const pricingReviewsResolved = await resolvePendingReviewsTx(tx, ctx, variantId);
    await audit(tx, ctx, "apply_price", "product_variants", variantId, {
      oldPrice, newPrice: confirmed.toNumber(), snapshotId: snapshot.id,
      markupPct: r.markupPct.toNumber(), pricingReviewsResolved,
    });
    return {
      variantId, oldPrice, newPrice: confirmed.toNumber(),
      newPriceFormatted: confirmed.format(2),
      snapshot, pricing: serializeComputation(c), pricingReviewsResolved,
    };
  });
}

export async function manualVariantPrice(
  db: Database, ctx: Ctx, variantId: string, data: ManualPriceInput,
) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const reason = data.reason?.trim() ?? "";
    if (reason.length < 3) {
      throw new ApiError(400, "motivo_obrigatorio",
        "Preço manual exige motivo (reason) com pelo menos 3 caracteres.");
    }
    const variant = await loadVariantRow(tx, ctx, variantId);
    assertExpectedCurrentPrice(variant, data.expectedCurrentPrice);
    let c: PricingComputation;
    try {
      c = await computeVariantPricingTx(tx, ctx, variantId, {
        markupPct: data.markupPct ?? null,
        paymentMethodItemId: data.paymentMethodItemId ?? null,
        expectedUnitsPerSale: data.expectedUnitsPerSale,
        appliedPrice: data.price,
        allowDraftRecipe: true,
      });
    } catch (e) {
      // Preço manual é a decisão consciente do owner/admin: configuração com
      // deduções inválidas não o bloqueia, mas fica registrada no snapshot.
      if (e instanceof ApiError
        && ["deducoes_invalidas", "configuracao_invalida"].includes(e.code)) {
        const { link, recipe } = await resolveVariantRecipe(tx, ctx, variantId, true);
        c = finishComputation({
          variant, link, recipe, config: await loadActiveConfig(tx, ctx),
          payment: { item: null, source: "nenhum", fallback: false,
            requestedItemId: data.paymentMethodItemId ?? null, warnings: [] },
          result: null,
          warnings: [{ code: e.code, message: e.message }],
        });
      } else {
        throw e;
      }
    }
    const price = Dec.from(data.price);
    const oldPrice = num(variant.price_override);
    const snapshot = await insertSnapshotTx(tx, ctx, c, {
      reason: "manual",
      appliedPrice: price,
      detailExtra: { reason, expectedCurrentPrice: data.expectedCurrentPrice },
    });
    await tx.query(
      `update public.product_variants set price_override=$3
       where company_id=$1 and id=$2`,
      [ctx.companyId, variantId, price.format(2)]);
    await tx.query(
      `insert into public.product_variant_price_history
         (company_id, product_variant_id, old_price, new_price, source,
          pricing_snapshot_id, reason, created_by)
       values ($1,$2,$3,$4,'manual',$5,$6,$7)`,
      [ctx.companyId, variantId, oldPrice, price.format(2),
       snapshot.id, reason, ctx.userId]);
    const pricingReviewsResolved = await resolvePendingReviewsTx(tx, ctx, variantId);
    await audit(tx, ctx, "manual_price", "product_variants", variantId, {
      oldPrice, newPrice: price.toNumber(), reason,
      snapshotId: snapshot.id, pricingReviewsResolved,
    });
    return {
      variantId, oldPrice, newPrice: price.toNumber(),
      newPriceFormatted: price.format(2), reason,
      snapshot, pricing: serializeComputation(c), pricingReviewsResolved,
    };
  });
}

export async function updateVariantPricingPreferences(
  db: Database, ctx: Ctx, variantId: string,
  data: VariantPricingPreferencesInput,
) {
  return run(db, ctx, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const variant = await loadVariantRow(tx, ctx, variantId);
    let targetMarkupPct = num(variant.target_markup_pct);
    let pricingPaymentMethodId = variant.pricing_payment_method_id ?? null;
    if (data.targetMarkupPct !== undefined) {
      targetMarkupPct = data.targetMarkupPct;
    }
    if (data.pricingPaymentMethodId !== undefined) {
      pricingPaymentMethodId = data.pricingPaymentMethodId;
      if (pricingPaymentMethodId) {
        const active = await loadActiveConfig(tx, ctx);
        const item = active?.items.find((i) => i.id === pricingPaymentMethodId);
        if (!item || item.kind !== "taxa_pagamento" || !item.is_active) {
          throw new ApiError(400, "metodo_pagamento_invalido",
            "Escolha um método de pagamento ativo da configuração vigente (ou null para usar o padrão).");
        }
      }
    }
    await tx.query(
      `update public.product_variants
       set target_markup_pct=$3, pricing_payment_method_id=$4
       where company_id=$1 and id=$2`,
      [ctx.companyId, variantId, targetMarkupPct, pricingPaymentMethodId]);
    await audit(tx, ctx, "update", "product_variants", variantId,
      { targetMarkupPct, pricingPaymentMethodId, pricingPreferences: true });
    return {
      variantId, targetMarkupPct, pricingPaymentMethodId,
      currentPrice: num(variant.price_override),
    };
  });
}

export async function listVariantPriceHistory(
  db: Database, ctx: Ctx, variantId: string,
  o: { page: number; pageSize: number },
) {
  return run(db, ctx, async (tx) => {
    await roleOf(tx, ctx);
    requireCommercial(tx); // matriz: histórico de preços
    await loadVariantRow(tx, ctx, variantId);
    const total = Number((await tx.query(
      `select count(*) total from public.product_variant_price_history_operational
       where company_id=$1 and product_variant_id=$2`,
      [ctx.companyId, variantId])).rows[0].total);
    const rows = (await tx.query(
      `select h.*, s.reason as snapshot_reason
       from public.product_variant_price_history_operational h
       left join public.pricing_snapshots s
         on s.company_id=h.company_id and s.id=h.pricing_snapshot_id
       where h.company_id=$1 and h.product_variant_id=$2
       order by h.created_at desc, h.id desc limit $3 offset $4`,
      [ctx.companyId, variantId, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    const items = rows.map((h) => {
      const out: Record<string, unknown> = {
        ...h,
        productVariantId: h.product_variant_id,
        pricingSnapshotId: h.pricing_snapshot_id,
        snapshotReason: h.snapshot_reason ?? null,
        createdBy: h.created_by,
        createdAt: h.created_at,
      };
      moneyFields(out, "oldPrice", decOrNull(h.old_price));
      moneyFields(out, "newPrice", decOrNull(h.new_price));
      return out;
    });
    return {
      items, total, page: o.page, pageSize: o.pageSize,
      pages: Math.max(1, Math.ceil(total / o.pageSize)),
    };
  });
}

export async function listVariantPricingSnapshots(
  db: Database, ctx: Ctx, variantId: string,
  o: { page: number; pageSize: number },
) {
  return run(db, ctx, async (tx) => {
    await roleOf(tx, ctx);
    requireCosts(tx); // matriz: snapshot de custo/margem
    await loadVariantRow(tx, ctx, variantId);
    const total = Number((await tx.query(
      `select count(*) total from public.pricing_snapshots
       where company_id=$1 and product_variant_id=$2`,
      [ctx.companyId, variantId])).rows[0].total);
    const rows = (await tx.query(
      `select * from public.pricing_snapshots
       where company_id=$1 and product_variant_id=$2
       order by calculated_at desc, created_at desc limit $3 offset $4`,
      [ctx.companyId, variantId, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    return {
      items: rows.map(shapeSnapshot), total, page: o.page, pageSize: o.pageSize,
      pages: Math.max(1, Math.ceil(total / o.pageSize)),
    };
  });
}

// ---------- Relatório de precificação ----------
export const PRICING_STATES = [
  "abaixo_do_custo", "abaixo_da_meta", "sem_preco", "incompleto",
  "desatualizado", "sem_ficha", "sem_configuracao", "ok",
] as const;
export type PricingState = (typeof PRICING_STATES)[number];

const STATE_PRIORITY: PricingState[] = [
  "sem_ficha", "incompleto", "abaixo_do_custo", "sem_preco",
  "desatualizado", "abaixo_da_meta", "sem_configuracao", "ok",
];
export const PRICING_STATE_LABELS: Record<PricingState, string> = {
  abaixo_do_custo: "Abaixo do custo",
  abaixo_da_meta: "Abaixo da meta",
  sem_preco: "Sem preço",
  incompleto: "Custo incompleto",
  desatualizado: "Desatualizado",
  sem_ficha: "Sem ficha",
  sem_configuracao: "Sem configuração",
  ok: "OK",
};

async function pricingReportRowsTx(
  tx: Tx, ctx: Ctx, query: PricingReportQuery,
) {
  const params: unknown[] = [ctx.companyId, `%${query.q ?? ""}%`];
  let where = `v.company_id=$1 and v.deleted_at is null and p.deleted_at is null
    and (p.name ilike $2 or v.name ilike $2 or coalesce(v.sku,'') ilike $2)`;
  if (query.includeInactive !== "true") {
    where += ` and v.is_active and p.status <> 'inativo'`;
  }
  if (query.productId) {
    params.push(query.productId);
    where += ` and p.id=$${params.length}`;
  }
  if (query.categoryId) {
    params.push(query.categoryId);
    where += ` and p.category_id=$${params.length}`;
  }
  const variants = (await tx.query(
    `select v.id from public.product_variants_operational v
     join public.products p on p.company_id=v.company_id and p.id=v.product_id
     where ${where} order by p.name, v.sort_order, v.name`, params)).rows as any[];

  const pending = new Map<string, { count: number; latest: string | null }>();
  for (const row of (await tx.query(
    `select product_variant_id, count(*) as total, max(created_at) as latest
     from public.pricing_reviews
     where company_id=$1 and status='pendente'
     group by product_variant_id`, [ctx.companyId])).rows as any[]) {
    pending.set(row.product_variant_id, {
      count: Number(row.total), latest: row.latest ?? null,
    });
  }
  const activeConfig = await loadActiveConfig(tx, ctx);

  const rows: Record<string, any>[] = [];
  for (const { id } of variants) {
    const variant = await loadVariantRow(tx, ctx, id);
    const { link, recipe } = await resolveVariantRecipe(tx, ctx, id, false);
    const c = await computeWithRecipe(tx, ctx, {
      variant, link, recipe, opts: { configOverride: activeConfig },
    });
    const r = c.result;
    const currentPrice = decOrNull(variant.price_override);
    const states: PricingState[] = [];
    // Revenda com custo de compra é precificável sem ficha (§3.10).
    if ((!recipe && c.costBasis !== "revenda_compra") || !r) {
      states.push("sem_ficha");
    }
    else if (!r.isComplete) states.push("incompleto");
    if (!activeConfig) states.push("sem_configuracao");
    if (currentPrice === null || currentPrice.isZero()) {
      states.push("sem_preco");
    } else if (r) {
      if (currentPrice.cmp(r.minimumPrice) < 0) states.push("abaixo_do_custo");
      if (r.current?.realizedMarkupPct
        && r.current.realizedMarkupPct.cmp(r.markupPct) < 0) {
        states.push("abaixo_da_meta");
      }
    }
    const pendingInfo = pending.get(id);
    if (pendingInfo && pendingInfo.count > 0) states.push("desatualizado");
    if (states.length === 0) states.push("ok");
    const state = STATE_PRIORITY.find((s) => states.includes(s)) ?? "ok";

    const row: Record<string, any> = {
      productId: variant.product_id,
      productName: variant.product_name,
      productStatus: variant.product_status,
      productType: variant.product_type ?? null,
      costBasis: c.costBasis ?? (recipe ? "ficha" : null),
      costBasisLabel: c.costBasis === "revenda_compra"
        ? "Custo de compra (revenda)" : recipe ? "Ficha técnica" : null,
      resaleCostSource: c.resale?.source ?? null,
      resaleSupplierName: c.resale?.supplierName ?? null,
      categoryId: variant.category_id ?? null,
      categoryName: variant.category_name ?? null,
      variantId: variant.id,
      variantName: variant.name,
      sku: variant.sku ?? null,
      isActive: variant.is_active,
      state,
      stateLabel: PRICING_STATE_LABELS[state],
      states,
      stateLabels: states.map((s) => PRICING_STATE_LABELS[s]),
      pendingReviews: pendingInfo?.count ?? 0,
      lastPendingReviewAt: pendingInfo?.latest ?? null,
      recipeId: recipe?.recipeId ?? null,
      recipeName: recipe?.recipeName ?? null,
      recipeVersionId: recipe?.versionId ?? null,
      recipeVersionNumber: recipe?.versionNumber ?? null,
      scaleFactor: link ? num(link.scale_factor) : null,
      hasConfig: !!activeConfig,
      pricingSettingId: activeConfig?.row.id ?? null,
      paymentMethod: c.payment.item
        ? { id: c.payment.item.id, name: c.payment.item.name,
            ratePct: num(c.payment.item.rate_pct),
            fixedFee: num(c.payment.item.fixed_fee) }
        : null,
      paymentMethodFallback: c.payment.fallback,
      warnings: c.warnings,
      applyBlockers: c.blockers,
      canApplyPrice: c.canApplyPrice,
      isComplete: r ? r.isComplete : false,
      missingIngredientIds: r?.missingIngredientIds ?? [],
      missingPricingInputs: r?.missingPricingInputs ?? [],
      alerts: r?.alerts ?? [],
      indirectMethod: r?.indirectMethod ?? null,
      roundingMode: r?.roundingMode ?? null,
      current: serializeIndicators(r?.current ?? null),
    };
    moneyFields(row, "currentPrice", currentPrice);
    moneyFields(row, "variantYieldQty", r?.variantYieldQty ?? decOrNull(variant.yield_qty));
    moneyFields(row, "unitCurrentPrice",
      currentPrice && r ? currentPrice.div(r.variantYieldQty) : null);
    moneyFields(row, "targetMarkupPct", r?.markupPct ?? decOrNull(variant.target_markup_pct));
    moneyFields(row, "resaleUnitCost", c.resale?.unitCost ?? null);
    moneyFields(row, "resaleAverageUnitCost",
      c.resale?.averageUnitCost ?? null);
    moneyFields(row, "itemsCost", r?.itemsCost ?? null);
    moneyFields(row, "lossCost", r?.lossCost ?? null);
    moneyFields(row, "directCost", r?.directCost ?? null);
    moneyFields(row, "productionCost", r?.productionCost ?? null);
    moneyFields(row, "indirectCost", r?.indirectCost ?? null);
    moneyFields(row, "fullCost", r?.fullCost ?? null);
    moneyFields(row, "unitProductionCost", r?.unitProductionCost ?? null);
    moneyFields(row, "unitFullCost", r?.unitFullCost ?? null);
    moneyFields(row, "minimumPrice", r?.minimumPrice ?? null);
    moneyFields(row, "minimumUnitPrice", r?.minimumUnitPrice ?? null);
    moneyFields(row, "minimumApplicablePrice", r?.minimumApplicablePrice ?? null);
    moneyFields(row, "suggestedPrice", r?.suggestedPrice ?? null);
    moneyFields(row, "suggestedUnitPrice", r?.suggestedUnitPrice ?? null);
    moneyFields(row, "suggestedRoundedPrice", r?.suggestedRoundedPrice ?? null);
    moneyFields(row, "suggestedRoundedUnitPrice",
      r ? r.suggestedRoundedPrice.div(r.variantYieldQty) : null);
    moneyFields(row, "minimumApplicableUnitPrice",
      r ? r.minimumApplicablePrice.div(r.variantYieldQty) : null);
    moneyFields(row, "estimatedProfit", r?.current?.profit ?? null);
    moneyFields(row, "contributionMargin", r?.current?.contributionMargin ?? null);
    moneyFields(row, "contributionMarginPct", r?.current?.contributionMarginPct ?? null);
    moneyFields(row, "profitMarginPct", r?.current?.profitMarginPct ?? null);
    moneyFields(row, "realizedMarkupPct", r?.current?.realizedMarkupPct ?? null);
    moneyFields(row, "taxPct", r?.taxPct ?? null);
    moneyFields(row, "paymentFeePct", r?.paymentFeePct ?? null);
    moneyFields(row, "commissionPct", r?.commissionPct ?? null);
    moneyFields(row, "fixedFee", r?.fixedFee ?? null);
    rows.push(row);
  }
  return { rows, activeConfig };
}

function sortReportRows(rows: Record<string, any>[], query: PricingReportQuery) {
  const keyBySort: Record<string, string> = {
    nome: "productName",
    preco_atual: "currentPrice",
    custo_unitario: "unitFullCost",
    preco_sugerido: "suggestedRoundedPrice",
    lucro_estimado: "estimatedProfit",
    markup_realizado: "realizedMarkupPct",
    margem_lucro: "profitMarginPct",
    estado: "state",
  };
  const key = keyBySort[query.sort ?? "nome"] ?? "productName";
  const dir = query.order === "desc" ? -1 : 1;
  const stateRank = (row: Record<string, any>) =>
    STATE_PRIORITY.indexOf(row.state as PricingState);
  return [...rows].sort((a, b) => {
    if (key === "state") {
      const diff = stateRank(a) - stateRank(b);
      if (diff !== 0) return diff * dir;
    } else if (key === "productName") {
      const diff = `${a.productName} ${a.variantName}`
        .localeCompare(`${b.productName} ${b.variantName}`, "pt-BR");
      if (diff !== 0) return diff * dir;
    } else {
      const av = a[key] as number | null;
      const bv = b[key] as number | null;
      if (av === null && bv === null) { /* desempate abaixo */ }
      else if (av === null) return 1; // nulos sempre por último
      else if (bv === null) return -1;
      else if (av !== bv) return (av - bv) * dir;
    }
    return `${a.productName} ${a.variantName}`
      .localeCompare(`${b.productName} ${b.variantName}`, "pt-BR");
  });
}

function parseStateFilter(state: string | undefined): PricingState[] {
  if (!state) return [];
  const states = state.split(",").map((s) => s.trim()).filter(Boolean);
  for (const s of states) {
    if (!(PRICING_STATES as readonly string[]).includes(s)) {
      throw new ApiError(400, "dados_invalidos",
        `state: estado desconhecido "${s}". Use: ${PRICING_STATES.join(", ")}.`);
    }
  }
  return states as PricingState[];
}

export async function pricingReport(
  db: Database, ctx: Ctx, query: PricingReportQuery,
) {
  return run(db, ctx, async (tx) => {
    const role = await roleOf(tx, ctx);
    const stateFilter = parseStateFilter(query.state);
    const { rows, activeConfig } = await pricingReportRowsTx(tx, ctx, query);
    const summary = Object.fromEntries(
      PRICING_STATES.map((s) => [s, rows.filter((r) => r.states.includes(s)).length]));
    const filtered = stateFilter.length
      ? rows.filter((r) => stateFilter.some((s) => r.states.includes(s)))
      : rows;
    const sorted = sortReportRows(filtered, query);
    const total = sorted.length;
    const items = sorted.slice(
      (query.page - 1) * query.pageSize, query.page * query.pageSize);
    // Sem liberação de custos, nem o estado derivado do custo
    // ("abaixo do custo") nem o resumo por estado vazam.
    const visibleItems = capsOf(tx)?.costs ? items
      : items.map((item: any) => {
          const { state, states, stateLabel, stateLabels,
            pendingReviews, ...rest } = item;
          return rest;
        });
    return {
      role,
      items: visibleItems, total, page: query.page,
      pageSize: query.pageSize,
      pages: Math.max(1, Math.ceil(total / query.pageSize)),
      summary: capsOf(tx)?.costs ? summary : {},
      hasActiveConfig: !!activeConfig,
      activeSettingId: activeConfig?.row.id ?? null,
      activeSettingVersion: activeConfig?.row.version_number ?? null,
    };
  });
}

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? "" : String(value);
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const csvNumber = (value: number | null | undefined): string =>
  value === null || value === undefined
    ? ""
    : Dec.from(value).format(2).replace(".", ",");

/** CSV (;) com decimal pt-BR, mesmos valores/filtros/ordenação da API. */
export function pricingReportCsv(rows: Record<string, any>[]): string {
  const headers = [
    "Produto", "Variação", "SKU", "Estado", "Estados",
    "Preço atual (variação)", "Preço atual unitário",
    "Custo completo (variação)", "Custo completo unitário",
    "Preço mínimo (variação)", "Preço mínimo unitário",
    "Preço sugerido (variação)", "Preço sugerido unitário",
    "Lucro estimado", "Margem de contribuição",
    "Margem de contribuição %", "Margem de lucro %",
    "Markup realizado %", "Meta de markup %",
    "Ficha", "Versão da ficha", "Base de custo",
    "Custo compra revenda", "Revisões pendentes",
  ];
  const lines = rows.map((r) => [
    r.productName, r.variantName, r.sku ?? "", r.stateLabel,
    (r.stateLabels as string[]).join(" | "),
    csvNumber(r.currentPrice), csvNumber(r.unitCurrentPrice),
    csvNumber(r.fullCost), csvNumber(r.unitFullCost),
    csvNumber(r.minimumPrice), csvNumber(r.unitMinimumPrice ?? r.minimumUnitPrice),
    csvNumber(r.suggestedRoundedPrice), csvNumber(r.suggestedRoundedUnitPrice),
    csvNumber(r.estimatedProfit), csvNumber(r.contributionMargin),
    csvNumber(r.contributionMarginPct), csvNumber(r.profitMarginPct),
    csvNumber(r.realizedMarkupPct), csvNumber(r.targetMarkupPct),
    r.recipeName ?? "", r.recipeVersionNumber ?? "",
    r.costBasisLabel ?? "", csvNumber(r.resaleUnitCost),
    r.pendingReviews,
  ].map(csvCell).join(";"));
  return `\uFEFF${headers.map(csvCell).join(";")}\n${lines.join("\n")}\n`;
}

/** CSV mascarado da matriz: sem colunas de custo/margem/estado. */
export function pricingReportCsvMasked(
  rows: Record<string, any>[],
): string {
  const headers = [
    "Produto", "Variação", "SKU",
    "Preço atual (variação)", "Preço atual unitário",
    "Ficha", "Versão da ficha",
  ];
  const lines = rows.map((r) => [
    r.productName, r.variantName, r.sku ?? "",
    csvNumber(r.currentPrice), csvNumber(r.unitCurrentPrice),
    r.recipeName ?? "", r.recipeVersionNumber ?? "",
  ].map(csvCell).join(";"));
  return `\uFEFF${headers.map(csvCell).join(";")}\n${lines.join("\n")}\n`;
}

export async function pricingReportCsvExport(
  db: Database, ctx: Ctx, query: PricingReportQuery,
): Promise<string> {
  return run(db, ctx, async (tx) => {
    await roleOf(tx, ctx);
    const caps = capsOf(tx);
    if (!caps?.orderValues) {
      throw new ApiError(403, "valores_restritos",
        "CSV de precificação restrito a quem vê valores de venda.");
    }
    const stateFilter = parseStateFilter(query.state);
    const { rows } = await pricingReportRowsTx(tx, ctx, query);
    const filtered = stateFilter.length
      ? rows.filter((r) => stateFilter.some((s) => r.states.includes(s)))
      : rows;
    const sorted = sortReportRows(filtered, query);
    // Sem liberação de custos: CSV mascarado, só produto/preço
    // de venda/ficha — sem custo, margem, markup ou estado.
    return caps.costs ? pricingReportCsv(sorted)
      : pricingReportCsvMasked(sorted);
  });
}

// ---------- Revisões de preço ----------
function shapeReview(r: any) {
  const out: Record<string, unknown> = {
    ...r,
    productVariantId: r.product_variant_id,
    variantId: r.product_variant_id,
    variantName: r.variant_name ?? null,
    productId: r.product_id ?? null,
    productName: r.product_name ?? null,
    triggerKind: r.trigger_kind,
    triggerRefId: r.trigger_ref_id,
    createdBy: r.created_by,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  moneyFields(out, "fullCostBefore", decOrNull(r.full_cost_before));
  moneyFields(out, "fullCostAfter", decOrNull(r.full_cost_after));
  moneyFields(out, "suggestedBefore", decOrNull(r.suggested_before));
  moneyFields(out, "suggestedAfter", decOrNull(r.suggested_after));
  moneyFields(out, "currentPrice", decOrNull(r.current_price));
  moneyFields(out, "liveCurrentPrice", decOrNull(r.live_current_price));
  moneyFields(out, "estimatedProfitAfter", decOrNull(r.estimated_profit_after));
  const before = decOrNull(r.suggested_before);
  const after = decOrNull(r.suggested_after);
  moneyFields(out, "suggestedDiff",
    before && after ? after.sub(before) : null);
  return out;
}

const reviewSelect = `
  select r.*, v.name as variant_name, v.product_id, p.name as product_name,
    v.price_override as live_current_price
  from public.pricing_reviews r
  join public.product_variants_operational v
    on v.company_id=r.company_id and v.id=r.product_variant_id
  join public.products p on p.company_id=v.company_id and p.id=v.product_id`;

export async function listPricingReviews(
  db: Database, ctx: Ctx, query: PricingReviewsQuery,
) {
  return run(db, ctx, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireCosts(tx); // revisão expõe custo/sugerido
    const params: unknown[] = [ctx.companyId];
    let where = `r.company_id=$1`;
    if (query.status !== "todas") {
      params.push(query.status);
      where += ` and r.status=$${params.length}`;
    }
    if (query.variantId) {
      params.push(query.variantId);
      where += ` and r.product_variant_id=$${params.length}`;
    }
    if (query.triggerKind) {
      params.push(query.triggerKind);
      where += ` and r.trigger_kind=$${params.length}`;
    }
    const total = Number((await tx.query(
      `select count(*) total from public.pricing_reviews r where ${where}`,
      params)).rows[0].total);
    const rows = (await tx.query(
      `${reviewSelect} where ${where}
       order by r.created_at desc, r.id desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize])).rows as any[];
    return {
      role,
      items: rows.map(shapeReview), total,
      page: query.page, pageSize: query.pageSize,
      pages: Math.max(1, Math.ceil(total / query.pageSize)),
    };
  });
}

async function closePricingReview(
  db: Database, ctx: Ctx, id: string, status: "revisada" | "descartada",
) {
  return run(db, ctx, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    requireCosts(tx); // resolver revisão exige custo/admin (auditoria 041 idem)
    const updated = (await tx.query(
      `update public.pricing_reviews
       set status=$3, reviewed_by=$4, reviewed_at=now()
       where company_id=$1 and id=$2 and status='pendente' returning id`,
      [ctx.companyId, id, status, ctx.userId])).rows[0] as any;
    if (!updated) {
      const exists = (await tx.query(
        `select status from public.pricing_reviews
         where company_id=$1 and id=$2`, [ctx.companyId, id])).rows[0] as any;
      if (!exists) {
        throw new ApiError(404, "revisao_nao_encontrada",
          "Revisão de preço não encontrada nesta empresa.");
      }
      throw new ApiError(409, "revisao_encerrada",
        "Esta revisão de preço já foi encerrada.");
    }
    const row = (await tx.query(
      `${reviewSelect} where r.company_id=$1 and r.id=$2`,
      [ctx.companyId, id])).rows[0] as any;
    await audit(tx, ctx, status === "revisada" ? "resolve_review" : "discard_review",
      "pricing_reviews", id, { variantId: row.product_variant_id, status });
    return shapeReview(row);
  });
}

export async function resolvePricingReview(db: Database, ctx: Ctx, id: string) {
  return closePricingReview(db, ctx, id, "revisada");
}
export async function discardPricingReview(db: Database, ctx: Ctx, id: string) {
  return closePricingReview(db, ctx, id, "descartada");
}

// ---------- Impacto: revisões antes/depois, sem alterar preço ----------
export interface PricingStateCapture {
  variantId: string;
  hasRecipe: boolean;
  isComplete: boolean;
  fullCost: Dec | null;
  suggested: Dec | null;
  currentPrice: Dec | null;
  estimatedProfit: Dec | null;
  errorCode: string | null;
}

export async function captureVariantPricingTx(
  tx: Tx, ctx: Ctx, variantIds: string[],
): Promise<Map<string, PricingStateCapture>> {
  const captures = new Map<string, PricingStateCapture>();
  const activeConfig = await loadActiveConfig(tx, ctx);
  for (const variantId of [...new Set(variantIds)]) {
    try {
      const variant = await loadVariantRow(tx, ctx, variantId);
      const { link, recipe } = await resolveVariantRecipe(tx, ctx, variantId, false);
      const c = await computeWithRecipe(tx, ctx, {
        variant, link, recipe, opts: { configOverride: activeConfig },
      });
      captures.set(variantId, {
        variantId,
        hasRecipe: !!recipe,
        isComplete: c.result?.isComplete ?? false,
        fullCost: c.result?.fullCost ?? null,
        suggested: c.result?.suggestedPrice ?? null,
        currentPrice: decOrNull(variant.price_override),
        estimatedProfit: c.result?.current?.profit ?? null,
        errorCode: null,
      });
    } catch (e) {
      captures.set(variantId, {
        variantId, hasRecipe: false, isComplete: false,
        fullCost: null, suggested: null, currentPrice: null,
        estimatedProfit: null,
        errorCode: e instanceof ApiError ? e.code : "erro_precificacao",
      });
    }
  }
  return captures;
}

const decChanged = (a: Dec | null, b: Dec | null): boolean =>
  (a === null) !== (b === null) || (a !== null && b !== null && !a.equals(b));

/**
 * Gera revisões únicas por evento (unique no banco + on conflict) apenas
 * quando custo completo/sugerido/completude mudaram de fato. Nenhum preço
 * de venda é alterado aqui.
 */
export async function generatePricingReviewsTx(
  tx: Tx, ctx: Ctx,
  o: {
    triggerKind: "preco_ingrediente" | "configuracao"
      | "nova_versao_receita" | "vinculo_escala";
    triggerRefId: string;
    before: Map<string, PricingStateCapture>;
    variantIds: string[];
  },
): Promise<number> {
  const after = await captureVariantPricingTx(tx, ctx, o.variantIds);
  let created = 0;
  for (const variantId of [...new Set(o.variantIds)]) {
    const before = o.before.get(variantId);
    const current = after.get(variantId);
    if (!before || !current) continue;
    const changed = before.hasRecipe !== current.hasRecipe
      || before.isComplete !== current.isComplete
      || before.errorCode !== current.errorCode
      || decChanged(before.fullCost, current.fullCost)
      || decChanged(before.suggested, current.suggested);
    if (!changed) continue;
    const inserted = (await tx.query(
      `insert into public.pricing_reviews
         (company_id, product_variant_id, trigger_kind, trigger_ref_id,
          full_cost_before, full_cost_after, suggested_before, suggested_after,
          current_price, estimated_profit_after, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (company_id, trigger_kind, trigger_ref_id, product_variant_id)
       do nothing returning id`,
      [ctx.companyId, variantId, o.triggerKind, o.triggerRefId,
       before.fullCost?.toString() ?? null,
       current.fullCost?.toString() ?? null,
       before.suggested?.toString() ?? null,
       current.suggested?.toString() ?? null,
       current.currentPrice?.toString() ?? null,
       current.estimatedProfit?.toString() ?? null,
       ctx.userId])).rows as any[];
    created += inserted.length;
  }
  return created;
}

/** Variações cuja ficha principal publicada usa o ingrediente (via componente). */
export async function captureIngredientImpactTx(
  tx: Tx, ctx: Ctx, ingredientId: string,
): Promise<{ variantIds: string[]; before: Map<string, PricingStateCapture> }> {
  const versionStatus = new Map<string, string>();
  for (const v of (await tx.query(
    `select id, status from public.recipe_versions_operational where company_id=$1`,
    [ctx.companyId])).rows as any[]) {
    versionStatus.set(v.id, v.status);
  }
  const graph = new Map<string, { ingredients: Set<string>; components: string[] }>();
  for (const item of (await tx.query(
    `select s.recipe_version_id, i.item_type, i.ingredient_id, i.component_version_id
     from public.recipe_items i
     join public.recipe_sections s
       on s.company_id=i.company_id and s.id=i.section_id
     where i.company_id=$1`, [ctx.companyId])).rows as any[]) {
    let node = graph.get(item.recipe_version_id);
    if (!node) {
      node = { ingredients: new Set(), components: [] };
      graph.set(item.recipe_version_id, node);
    }
    if (item.item_type === "ingrediente" && item.ingredient_id) {
      node.ingredients.add(item.ingredient_id);
    } else if (item.component_version_id) {
      node.components.push(item.component_version_id);
    }
  }
  const usesIngredient = (versionId: string, seen = new Set<string>()): boolean => {
    if (seen.has(versionId)) return false;
    seen.add(versionId);
    const node = graph.get(versionId);
    if (!node) return false;
    if (node.ingredients.has(ingredientId)) return true;
    return node.components.some((id) => usesIngredient(id, seen));
  };

  const links = (await tx.query(
    `select v.id as variant_id, l.recipe_id, l.recipe_version_id,
       pv.id as published_version_id
     from public.product_variants_operational v
     join public.products p on p.company_id=v.company_id and p.id=v.product_id
     join public.product_variant_recipes l
       on l.company_id=v.company_id and l.product_variant_id=v.id
      and l.is_primary and l.deleted_at is null
     left join public.recipe_versions_operational pv
       on pv.company_id=l.company_id and pv.recipe_id=l.recipe_id
      and pv.status='publicada'
     where v.company_id=$1 and v.deleted_at is null and v.is_active
       and p.deleted_at is null and p.status <> 'inativo'`,
    [ctx.companyId])).rows as any[];
  const variantIds: string[] = [];
  for (const link of links) {
    const resolvedVersionId = link.recipe_version_id
      ? (versionStatus.get(link.recipe_version_id) === "publicada"
          ? link.recipe_version_id : null)
      : link.published_version_id;
    if (resolvedVersionId && usesIngredient(resolvedVersionId)) {
      variantIds.push(link.variant_id);
    }
  }
  const before = await captureVariantPricingTx(tx, ctx, variantIds);
  return { variantIds, before };
}

/** Variações afetadas ao publicar: ficha principal sem versão fixada. */
export async function variantIdsForRecipePublishTx(
  tx: Tx, ctx: Ctx, recipeId: string,
): Promise<string[]> {
  const rows = (await tx.query(
    `select v.id from public.product_variants_operational v
     join public.products p on p.company_id=v.company_id and p.id=v.product_id
     join public.product_variant_recipes l
       on l.company_id=v.company_id and l.product_variant_id=v.id
      and l.is_primary and l.deleted_at is null
     where v.company_id=$1 and l.recipe_id=$2 and l.recipe_version_id is null
       and v.deleted_at is null and v.is_active
       and p.deleted_at is null and p.status <> 'inativo'`,
    [ctx.companyId, recipeId])).rows as any[];
  return rows.map((r) => r.id as string);
}
