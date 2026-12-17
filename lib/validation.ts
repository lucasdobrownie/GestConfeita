import { z } from "zod";
const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const money = z.number().min(0).max(1_000_000);
export const paginationSchema = z.object({
  q: z.string().max(120).optional().default(""),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export const categorySchema = z.object({
  scope: z.enum(["produto", "ingrediente"]),
  name: z.string().trim().min(1).max(120),
  parentId: optUuid,
  sortOrder: z.number().int().min(-9999).max(9999).optional().default(0),
  isActive: z.boolean().optional().default(true),
});
// Fase 4 etapa 1: fornecedor completo (plano §2.5). Campos antigos
// (name/phone/email/notes/isActive) continuam válidos; documento é
// validado (formato + dígitos) no repositório, com o domínio.
export const supplierContactSchema = z.object({
  name: z.string().trim().min(1).max(120),
  roleLabel: z.string().trim().max(80).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  whatsapp: z.string().max(40).nullable().optional(),
  email: z.string().email().max(160).nullable().optional().or(z.literal("")),
  isPrimary: z.boolean().optional().default(false),
});
export const supplierSchema = z.object({
  name: z.string().trim().min(1).max(160),
  legalName: z.string().trim().max(200).nullable().optional(),
  tradeName: z.string().trim().max(200).nullable().optional(),
  personType: z.enum(["fisica", "juridica"]).nullable().optional(),
  document: z.string().trim().max(20).nullable().optional(),
  stateRegistration: z.string().trim().max(40).nullable().optional(),
  addressStreet: z.string().trim().max(200).nullable().optional(),
  addressNumber: z.string().trim().max(20).nullable().optional(),
  addressComplement: z.string().trim().max(120).nullable().optional(),
  addressDistrict: z.string().trim().max(120).nullable().optional(),
  addressCity: z.string().trim().max(120).nullable().optional(),
  addressState: z.string().trim().length(2).nullable().optional()
    .transform((v) => (v ? v.toUpperCase() : v)),
  addressZip: z.string().trim().max(10).nullable().optional(),
  paymentTerms: z.string().trim().max(200).nullable().optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  minOrderValue: money.nullable().optional(),
  deliveryFee: money.nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  email: z.string().email().max(160).nullable().optional().or(z.literal("")),
  notes: z.string().max(1000).nullable().optional(),
  isActive: z.boolean().optional().default(true),
  // Quando enviado, substitui o conjunto de contatos (máx. 1 principal).
  contacts: z.array(supplierContactSchema).max(20).optional(),
}).superRefine((data, ctx) => {
  const primaries = (data.contacts ?? []).filter((c) => c.isPrimary).length;
  if (primaries > 1) {
    ctx.addIssue({ code: "custom", path: ["contacts"],
      message: "só um contato pode ser o principal" });
  }
});
export type SupplierInput = z.infer<typeof supplierSchema>;
export const ingredientSchema = z.object({
  name: z.string().trim().min(1).max(160),
  kind: z.enum(["ingrediente", "embalagem", "insumo"]).default("ingrediente"),
  categoryId: optUuid,
  baseUnitCode: z.enum(["g", "kg", "ml", "l", "un"]),
  densityGPerMl: z.number().positive().max(10).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
  isActive: z.boolean().optional().default(true),
  supplierId: optUuid,
  purchaseQty: z.number().positive().max(1_000_000).optional(),
  purchaseUnitCode: z.enum(["g", "kg", "ml", "l", "un"]).optional(),
  purchasePrice: money.optional(),
  // Fase 3: vigência/correção auditável do preço de compra. Correção aponta
  // para o registro vigente substituído e exige motivo; nunca edita histórico.
  priceNotes: z.string().trim().max(1000).nullable().optional(),
  priceValidFrom: z.string().datetime({ offset: true }).optional(),
  priceCorrection: z.object({
    supersedesId: uuid,
    reason: z.string().trim().min(3).max(1000),
  }).optional(),
});
export const variantSchema = z.object({
  id: uuid.optional(),
  name: z.string().trim().min(1).max(120),
  sku: z.string().trim().max(60).nullable().optional(),
  sizeLabel: z.string().max(60).nullable().optional(),
  netWeightG: z.number().positive().max(1_000_000).nullable().optional(),
  yieldQty: z.number().positive().max(1_000_000).nullable().optional(),
  priceOverride: money.nullable().optional(),
  // Motivo gravado no histórico quando owner/admin muda o preço pelo cadastro.
  priceChangeReason: z.string().trim().min(3).max(500).optional(),
  flavorName: z.string().trim().max(80).nullable().optional(),
  isActive: z.boolean().optional().default(true),
});
export const productSchema = z.object({
  name: z.string().trim().min(1).max(180),
  categoryId: optUuid,
  description: z.string().max(3000).nullable().optional(),
  status: z.enum(["rascunho", "ativo", "inativo"]).default("rascunho"),
  productType: z.enum(["produzido", "revenda"]).default("produzido"),
  netWeightG: z.number().positive().max(1_000_000).nullable().optional(),
  yieldQty: z.number().positive().max(1_000_000).nullable().optional(),
  yieldUnit: z.string().max(40).nullable().optional(),
  prepMinutes: z.number().int().min(0).max(100_000).nullable().optional(),
  leadTimeHours: z.number().int().min(0).max(10_000).nullable().optional(),
  isVisibleInStore: z.boolean().optional().default(false),
  flavors: z.array(z.string().trim().min(1).max(80)).max(50).optional().default([]),
  variants: z.array(variantSchema).min(1).max(100).optional(),
});
// ---------- Receitas / fichas técnicas (Fase 2) ----------
// O servidor recalcula tudo: nenhum total/subtotal do navegador é aceito
// como verdade (campos extras de custo são simplesmente ignorados).
export const unitCodeSchema = z.enum(["g", "kg", "ml", "l", "un"]);
export const sectionKindSchema = z.enum(["massa", "recheio", "cobertura", "calda", "montagem", "embalagem", "outro"]);
const minutes = z.number().int().min(0).max(100_000);
const qty = z.number().positive().max(1_000_000);
// strictObject: item é ingrediente XOR receita — mandar os dois vínculos
// (ou o vínculo errado para o tipo) é erro de validação, não silêncio.
export const recipeItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ingrediente"),
    ingredientId: uuid,
    qty,
    unitCode: unitCodeSchema,
    notes: z.string().max(500).nullable().optional(),
  }),
  z.strictObject({
    type: z.literal("receita"),
    componentRecipeId: uuid,
    componentVersionId: uuid,
    qty,
    unitCode: unitCodeSchema,
    notes: z.string().max(500).nullable().optional(),
  }),
]);
export const recipeSectionSchema = z.object({
  kind: sectionKindSchema,
  title: z.string().trim().max(120).nullable().optional(),
  instructions: z.string().max(5000).nullable().optional(),
  items: z.array(recipeItemSchema).max(200).optional().default([]),
});
export const variantLinkSchema = z.object({
  productVariantId: uuid,
  recipeVersionId: optUuid,
  scaleFactor: z.number().positive().max(1_000_000).optional().default(1),
  isPrimary: z.boolean().optional().default(false),
});
const recipeBaseSchema = z.object({
  name: z.string().trim().min(1).max(180),
  purpose: z.enum(["final", "componente", "ambos"]).optional().default("final"),
  categoryId: optUuid,
  description: z.string().max(3000).nullable().optional(),
  status: z.enum(["rascunho", "ativa", "inativa"]).optional(),
  versionId: uuid.optional(),
  yieldQty: qty,
  yieldUnitCode: unitCodeSchema,
  yieldLabel: z.string().trim().max(80).nullable().optional(),
  netWeightG: z.number().positive().max(1_000_000).nullable().optional(),
  densityGPerMl: z.number().positive().max(10).nullable().optional(),
  prepMinutes: minutes.optional().default(0),
  ovenMinutes: minutes.optional().default(0),
  restMinutes: minutes.optional().default(0),
  instructions: z.string().max(10000).nullable().optional(),
  notes: z.string().max(3000).nullable().optional(),
  packagingCost: money.optional().default(0),
  gasCost: money.optional().default(0),
  energyCost: money.optional().default(0),
  // Fase 3: água/perdas/utilidades por consumo. Consumo e valor manual da
  // mesma utilidade são exclusivos (validado abaixo e no banco).
  waterCost: money.optional().default(0),
  waterLiters: z.number().min(0).max(1_000_000).nullable().optional(),
  energyKwh: z.number().min(0).max(1_000_000).nullable().optional(),
  gasKg: z.number().min(0).max(1_000_000).nullable().optional(),
  lossPct: z.number().min(0).lt(100).nullable().optional(),
  laborMinutes: minutes.optional().default(0),
  // null = usa o valor/hora padrão da empresa; ausente = 0 (legado Fase 2).
  laborRate: money.nullable().optional(),
  // % de lucro sobre o custo (markup), faixa validada com o usuário: 0–500.
  markupPct: z.number().min(0).max(500).optional().default(0),
  confirmPackagingDuplicate: z.boolean().optional().default(false),
  sections: z.array(recipeSectionSchema).max(20).optional().default([]),
  variantLink: variantLinkSchema.nullable().optional(),
});
function refineUtilityModes(
  data: { waterLiters?: number | null; waterCost?: number;
    energyKwh?: number | null; energyCost?: number;
    gasKg?: number | null; gasCost?: number },
  ctx: z.RefinementCtx,
) {
  const pairs: [string, number | null | undefined, number][] = [
    ["waterLiters", data.waterLiters, data.waterCost ?? 0],
    ["energyKwh", data.energyKwh, data.energyCost ?? 0],
    ["gasKg", data.gasKg, data.gasCost ?? 0],
  ];
  for (const [field, consumption, manual] of pairs) {
    if (consumption !== null && consumption !== undefined && manual > 0) {
      ctx.addIssue({ code: "custom", path: [field],
        message: "informe o consumo ou o valor manual da utilidade, nunca os dois" });
    }
  }
}
export const recipeSchema = recipeBaseSchema.superRefine(refineUtilityModes);
/** Prévia de custo: mesmo payload, nome ainda pode estar vazio no editor. */
export const recipePreviewSchema = recipeBaseSchema.omit({ name: true }).extend({
  name: z.string().trim().max(180).optional().default("Prévia"),
  recipeId: uuid.optional(),
  id: uuid.optional(),
}).superRefine(refineUtilityModes);
export const publishRecipeSchema = z.object({
  versionId: uuid.optional(),
  confirmPackagingDuplicate: z.boolean().optional().default(false),
});
export const snapshotSchema = z.object({ versionId: uuid.optional() });
export type RecipeInput = z.infer<typeof recipeSchema>;
export type RecipeItemInput = z.infer<typeof recipeItemSchema>;
export type VariantLinkInput = z.infer<typeof variantLinkSchema>;

// ---------- Precificação profissional (Fase 3) ----------
// A empresa é resolvida no servidor e todos os totais são recalculados lá:
// campos extras enviados pelo navegador (suggestedPrice, totalCost etc.) são
// ignorados pelos schemas abaixo. Percentuais de imposto/taxa/comissão são
// sobre o PREÇO BRUTO; markup é lucro sobre o custo completo (0–500%).
const pct4 = z.number().min(0).max(100_000); // numeric(9,4) com folga de validação no repo
const ratePct = z.number().min(0).lt(100);
export const indirectMethodSchema = z.enum([
  "percentual_producao", "valor_unidade", "valor_hora", "bolo_mensal",
]);
export const roundingModeSchema = z.enum(["half_up", "para_cima", "comercial"]);
export const pricingSettingItemSchema = z.object({
  id: uuid.optional(),
  kind: z.enum(["imposto", "taxa_pagamento", "comissao", "despesa_indireta"]),
  name: z.string().trim().min(1).max(120),
  ratePct: ratePct.nullable().optional(),
  fixedFee: money.nullable().optional(),
  monthlyAmount: money.nullable().optional(),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(-9999).max(9999).optional(),
}).superRefine((item, ctx) => {
  const bad = (path: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [path], message });
  if (item.kind === "imposto" || item.kind === "comissao") {
    if (item.ratePct === null || item.ratePct === undefined)
      bad("ratePct", "informe o percentual sobre o preço de venda");
    if (item.fixedFee !== null && item.fixedFee !== undefined)
      bad("fixedFee", "imposto/comissão não tem taxa fixa");
    if (item.monthlyAmount !== null && item.monthlyAmount !== undefined)
      bad("monthlyAmount", "imposto/comissão não tem valor mensal");
  } else if (item.kind === "taxa_pagamento") {
    if (item.ratePct === null || item.ratePct === undefined)
      bad("ratePct", "informe a taxa percentual sobre o preço de venda");
    if (item.fixedFee === null || item.fixedFee === undefined)
      bad("fixedFee", "informe a taxa fixa por transação (0 se não houver)");
    if (item.monthlyAmount !== null && item.monthlyAmount !== undefined)
      bad("monthlyAmount", "taxa de pagamento não tem valor mensal");
  } else {
    if (item.monthlyAmount === null || item.monthlyAmount === undefined)
      bad("monthlyAmount", "informe o valor mensal da despesa indireta");
    if (item.ratePct !== null && item.ratePct !== undefined)
      bad("ratePct", "despesa indireta não tem percentual sobre a venda");
    if (item.fixedFee !== null && item.fixedFee !== undefined)
      bad("fixedFee", "despesa indireta não tem taxa fixa");
  }
});
/**
 * Criar/editar rascunho de configuração. Todos os campos são opcionais:
 * na criação valem os padrões seguros (premissas zero); na edição, campo
 * ausente mantém o valor do rascunho e null limpa campo anulável.
 * O método de pagamento padrão é referenciado pelo nome do item
 * taxa_pagamento do payload (defaultPaymentMethodName), pois os itens são
 * recriados na edição do rascunho.
 */
export const pricingSettingSchema = z.object({
  defaultMarkupPct: z.number().min(0).max(500).optional(),
  defaultLossPct: z.number().min(0).lt(100).optional(),
  laborRateDefault: money.nullable().optional(),
  laborChargesPct: pct4.optional(),
  energyTariffPerKwh: z.number().min(0).max(1_000_000).nullable().optional(),
  gasTariffPerKg: z.number().min(0).max(1_000_000).nullable().optional(),
  waterTariffPerLiter: z.number().min(0).max(1_000_000).nullable().optional(),
  indirectMethod: indirectMethodSchema.optional(),
  indirectPct: pct4.nullable().optional(),
  indirectPerUnit: money.nullable().optional(),
  indirectPerHour: money.nullable().optional(),
  expectedMonthlyUnits: z.number().positive().max(1_000_000_000).nullable().optional(),
  expectedMonthlyHours: z.number().positive().max(1_000_000).nullable().optional(),
  defaultPaymentMethodName: z.string().trim().min(1).max(120).nullable().optional(),
  roundingMode: roundingModeSchema.optional(),
  notes: z.string().max(3000).nullable().optional(),
  items: z.array(pricingSettingItemSchema).max(100).optional(),
}).superRefine((data, ctx) => {
  // Nomes únicos por tipo (mesma regra do índice no banco), erro claro antes.
  const seen = new Set<string>();
  for (const [i, item] of (data.items ?? []).entries()) {
    const key = `${item.kind}:${item.name.trim().toLowerCase()}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", path: ["items", i, "name"],
        message: "já existe um item com esse nome neste tipo de configuração" });
    }
    seen.add(key);
  }
  if (data.defaultPaymentMethodName && data.items) {
    const found = data.items.some((i) =>
      i.kind === "taxa_pagamento" &&
      i.name.trim().toLowerCase() === data.defaultPaymentMethodName!.trim().toLowerCase());
    if (!found) {
      ctx.addIssue({ code: "custom", path: ["defaultPaymentMethodName"],
        message: "o método padrão precisa ser um item taxa_pagamento desta configuração" });
    }
  }
});
export type PricingSettingInput = z.input<typeof pricingSettingSchema>;
export type PricingSettingItemInput = z.input<typeof pricingSettingItemSchema>;

const simulateFields = {
  markupPct: z.number().min(0).max(500).nullable().optional(),
  paymentMethodItemId: optUuid,
  // Simular com um rascunho/arquivada é prévia rotulada; aplicar/salvar exige ativa.
  pricingSettingId: optUuid,
  expectedUnitsPerSale: z.number().positive().max(1_000_000).optional(),
  roundingMode: roundingModeSchema.optional(),
};
export const simulatePricingSchema = z.object({
  ...simulateFields,
  simulatedPrice: money.nullable().optional(),
});
export type SimulatePricingInput = z.infer<typeof simulatePricingSchema>;
export const saveSimulationSchema = z.object({ ...simulateFields });
export type SaveSimulationInput = z.infer<typeof saveSimulationSchema>;
/**
 * Aplicar preço: explícito e confirmado. expectedCurrentPrice é a conferência
 * contra tela desatualizada (null = variação estava sem preço) e
 * confirmedPrice precisa ser o sugerido arredondado ou o mínimo aplicável
 * recalculados no servidor — preço livre é o fluxo manual com motivo.
 */
export const applyPriceSchema = z.object({
  ...simulateFields,
  expectedCurrentPrice: money.nullable(),
  confirmedPrice: z.number().positive().max(1_000_000),
  confirm: z.literal(true, {
    message: "confirme explicitamente a aplicação do preço (confirm: true)",
  }),
});
export type ApplyPriceInput = z.infer<typeof applyPriceSchema>;
export const manualPriceSchema = z.object({
  price: money,
  reason: z.string().trim().min(3).max(500),
  expectedCurrentPrice: money.nullable(),
  markupPct: z.number().min(0).max(500).nullable().optional(),
  paymentMethodItemId: optUuid,
  expectedUnitsPerSale: z.number().positive().max(1_000_000).optional(),
});
export type ManualPriceInput = z.infer<typeof manualPriceSchema>;
export const variantPricingPreferencesSchema = z.object({
  targetMarkupPct: z.number().min(0).max(500).nullable().optional(),
  pricingPaymentMethodId: optUuid,
});
export type VariantPricingPreferencesInput =
  z.infer<typeof variantPricingPreferencesSchema>;
export const pricingReportQuerySchema = z.object({
  q: z.string().max(120).optional().default(""),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  state: z.string().max(300).optional(),
  productId: uuid.optional(),
  categoryId: uuid.optional(),
  sort: z.enum([
    "nome", "preco_atual", "custo_unitario", "preco_sugerido",
    "lucro_estimado", "markup_realizado", "margem_lucro", "estado",
  ]).optional().default("nome"),
  order: z.enum(["asc", "desc"]).optional().default("asc"),
  includeInactive: z.enum(["true", "false"]).optional().default("false"),
  format: z.enum(["json", "csv"]).optional().default("json"),
});
export type PricingReportQuery = z.infer<typeof pricingReportQuerySchema>;
export const pricingReviewsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["pendente", "revisada", "descartada", "todas"])
    .optional().default("pendente"),
  variantId: uuid.optional(),
  triggerKind: z.enum([
    "preco_ingrediente", "configuracao", "nova_versao_receita", "vinculo_escala",
  ]).optional(),
});
export type PricingReviewsQuery = z.infer<typeof pricingReviewsQuerySchema>;


// ---------- Estoque (Fase 4 etapa 1) ----------
// O navegador nunca manda saldo/total como verdade: manda a intenção
// (item, quantidade, unidade, custo de entrada, lote, motivo) e o
// servidor converte, aloca FEFO, valoriza pelo custo médio e posta.
export const supplierItemSchema = z.object({
  stockItemId: uuid,
  supplierSku: z.string().trim().max(80).nullable().optional(),
  purchaseQty: z.number().positive().max(1_000_000),
  purchaseUnitCode: unitCodeSchema,
  purchasePrice: money,
  minPurchaseQty: z.number().positive().max(1_000_000).nullable().optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  isPreferred: z.boolean().optional().default(false),
});
export type SupplierItemInput = z.infer<typeof supplierItemSchema>;

export const stockPolicySchema = z.object({
  trackStock: z.boolean().optional(),
  lotTracking: z.enum(["nenhum", "opcional", "obrigatorio"]).optional(),
  allowNegative: z.boolean().optional(),
  minQty: z.number().min(0).max(1_000_000_000).nullable().optional(),
  targetQty: z.number().min(0).max(1_000_000_000).nullable().optional(),
  maxQty: z.number().min(0).max(1_000_000_000).nullable().optional(),
  reorderLeadDays: z.number().int().min(0).max(3650).nullable().optional(),
  expiryAlertDays: z.number().int().min(0).max(365).optional(),
  isActive: z.boolean().optional(),
}).superRefine((data, ctx) => {
  const pairs: [string, number | null | undefined, number | null | undefined][] = [
    ["targetQty", data.minQty, data.targetQty],
    ["maxQty", data.targetQty, data.maxQty],
    ["maxQty", data.minQty, data.maxQty],
  ];
  for (const [path, low, high] of pairs) {
    if (low !== null && low !== undefined
      && high !== null && high !== undefined && high < low) {
      ctx.addIssue({ code: "custom", path: [path],
        message: "estoque mínimo ≤ alvo ≤ máximo" });
    }
  }
});
export type StockPolicyInput = z.infer<typeof stockPolicySchema>;

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/,
  "data no formato AAAA-MM-DD");
export const stockOperationLineSchema = z.object({
  stockItemId: uuid,
  // Quantidade positiva (entrada/saída/perda/vencimento) OU delta com
  // sinal (ajuste). O servidor exige o campo certo para o tipo.
  qty: z.number().positive().max(1_000_000_000).optional(),
  qtyDelta: z.number().refine((v) => v !== 0, "delta não pode ser zero")
    .refine((v) => Math.abs(v) <= 1_000_000_000).optional(),
  unitCode: unitCodeSchema.optional(),
  // Custo de aquisição por unidade informada (só entrada/ajuste p/ mais
  // sem médio). Saída sempre sai pelo custo médio do servidor.
  unitCost: z.number().min(0).max(1_000_000).nullable().optional(),
  // Lote manual (saída/ajuste) ou lote novo (entrada).
  lotId: uuid.nullable().optional(),
  lotCode: z.string().trim().min(1).max(80).nullable().optional(),
  expiresAt: dateOnly.nullable().optional(),
  manufacturedAt: dateOnly.nullable().optional(),
  supplierId: optUuid,
});
export type StockOperationLineInput =
  z.infer<typeof stockOperationLineSchema>;

/** Operações manuais da etapa 1 (compra/inventário são etapas 2–3). */
export const manualStockOperationSchema = z.object({
  operationKind: z.enum([
    "entrada_manual", "saida_manual", "ajuste_inventario",
    "perda", "vencimento",
  ]),
  idempotencyKey: z.string().trim().min(8).max(200),
  reasonCode: z.string().trim().min(1).max(60),
  reasonNotes: z.string().trim().max(1000).nullable().optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
  // Exceção de saldo negativo: política do item + owner/admin + motivo.
  authorizeNegative: z.boolean().optional().default(false),
  lines: z.array(stockOperationLineSchema).min(1).max(50),
});
export type ManualStockOperationInput =
  z.infer<typeof manualStockOperationSchema>;

export const reverseStockOperationSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  reasonCode: z.string().trim().min(1).max(60),
  reasonNotes: z.string().trim().max(1000).nullable().optional(),
});
export type ReverseStockOperationInput =
  z.infer<typeof reverseStockOperationSchema>;

export const lotStatusSchema = z.object({
  status: z.enum(["ativo", "quarentena", "bloqueado"]),
  reason: z.string().trim().max(500).nullable().optional(),
});
export type LotStatusInput = z.infer<typeof lotStatusSchema>;


// ---------- Compras e recebimentos (Fase 4 etapa 2) ----------
// O navegador manda intenção (fornecedor, item, quantidade, unidade,
// preço); totais, rateio, conversão e status são recalculados no
// servidor. Pagamento não gera conta a pagar (Fase 7): condições são
// snapshot informativo do pedido.
export const purchaseOrderItemSchema = z.object({
  stockItemId: uuid,
  // Embalagem de referência do fornecedor (opcional).
  supplierItemId: optUuid,
  orderedQty: z.number().positive().max(1_000_000_000),
  purchaseUnitCode: unitCodeSchema,
  // Preço por unidade de compra.
  unitPrice: z.number().min(0).max(1_000_000),
  notes: z.string().trim().max(500).nullable().optional(),
});
export type PurchaseOrderItemInput =
  z.infer<typeof purchaseOrderItemSchema>;

export const purchaseOrderSchema = z.object({
  supplierId: uuid,
  orderDate: dateOnly.optional(),
  expectedDeliveryDate: dateOnly.nullable().optional(),
  // Snapshot; ausente = condições atuais do fornecedor.
  paymentTerms: z.string().trim().max(200).nullable().optional(),
  freightAmount: money.optional().default(0),
  discountAmount: money.optional().default(0),
  otherCostsAmount: money.optional().default(0),
  notes: z.string().trim().max(1000).nullable().optional(),
  items: z.array(purchaseOrderItemSchema).min(1).max(100),
});
export type PurchaseOrderInput = z.infer<typeof purchaseOrderSchema>;

export const purchaseOrderTransitionSchema = z.object({
  action: z.enum(["enviar", "confirmar"]),
});
export type PurchaseOrderTransitionInput =
  z.infer<typeof purchaseOrderTransitionSchema>;

export const cancelPurchaseOrderSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});
export type CancelPurchaseOrderInput =
  z.infer<typeof cancelPurchaseOrderSchema>;

export const goodsReceiptItemSchema = z.object({
  // Recebimento de pedido: linha do pedido. Avulso: item de estoque.
  purchaseOrderItemId: optUuid,
  stockItemId: optUuid,
  supplierItemId: optUuid,
  acceptedQty: z.number().min(0).max(1_000_000_000),
  rejectedQty: z.number().min(0).max(1_000_000_000).optional().default(0),
  rejectionReason: z.string().trim().max(500).nullable().optional(),
  purchaseUnitCode: unitCodeSchema.optional(),
  // Preço real por unidade de compra; ausente no pedido = preço pedido.
  unitPrice: z.number().min(0).max(1_000_000).nullable().optional(),
  lotCode: z.string().trim().min(1).max(80).nullable().optional(),
  expiresAt: dateOnly.nullable().optional(),
  manufacturedAt: dateOnly.nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.acceptedQty + data.rejectedQty <= 0) {
    ctx.addIssue({ code: "custom", path: ["acceptedQty"],
      message: "informe quantidade aceita e/ou recusada" });
  }
  if (data.rejectedQty > 0 && !data.rejectionReason?.trim()) {
    ctx.addIssue({ code: "custom", path: ["rejectionReason"],
      message: "quantidade recusada exige motivo" });
  }
  if (!data.purchaseOrderItemId && !data.stockItemId) {
    ctx.addIssue({ code: "custom", path: ["stockItemId"],
      message: "informe a linha do pedido ou o item de estoque" });
  }
});
export type GoodsReceiptItemInput =
  z.infer<typeof goodsReceiptItemSchema>;

export const goodsReceiptSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  // Com pedido, fornecedor é o do pedido; avulso exige fornecedor+motivo.
  purchaseOrderId: optUuid,
  supplierId: optUuid,
  reason: z.string().trim().max(500).nullable().optional(),
  receivedAt: z.string().datetime({ offset: true }).optional(),
  documentNumber: z.string().trim().max(80).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  freightAmount: money.optional().default(0),
  discountAmount: money.optional().default(0),
  otherCostsAmount: money.optional().default(0),
  items: z.array(goodsReceiptItemSchema).min(1).max(100),
}).superRefine((data, ctx) => {
  if (!data.purchaseOrderId) {
    if (!data.supplierId) {
      ctx.addIssue({ code: "custom", path: ["supplierId"],
        message: "compra avulsa exige fornecedor" });
    }
    if (!data.reason?.trim()) {
      ctx.addIssue({ code: "custom", path: ["reason"],
        message: "compra avulsa exige motivo" });
    }
  }
});
export type GoodsReceiptInput = z.infer<typeof goodsReceiptSchema>;

export const reverseGoodsReceiptSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  reasonCode: z.string().trim().min(1).max(60),
  reasonNotes: z.string().trim().max(1000).nullable().optional(),
});
export type ReverseGoodsReceiptInput =
  z.infer<typeof reverseGoodsReceiptSchema>;

// ---------- Inventário, reposição e relatórios (Fase 4 etapa 3) ----------
// Contagem manda quantidade encontrada; esperado/divergência/ajuste são
// do servidor. Reposição manda só a simulação informada (fichas/variações
// planejadas ou consumo direto); sugestão/embalagem/valor são do servidor.
export const inventoryCountCreateSchema = z.object({
  scopeKind: z.enum(["local", "categoria", "itens"]).default("local"),
  locationId: optUuid,
  categoryId: optUuid,
  stockItemIds: z.array(uuid).max(500).optional().default([]),
  blindCount: z.boolean().optional().default(false),
  recountTolerancePct: z.number().min(0).max(1000).optional().default(0),
  notes: z.string().trim().max(1000).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.scopeKind === "categoria" && !data.categoryId) {
    ctx.addIssue({ code: "custom", path: ["categoryId"],
      message: "escopo por categoria exige a categoria" });
  }
  if (data.scopeKind === "itens" && data.stockItemIds.length === 0) {
    ctx.addIssue({ code: "custom", path: ["stockItemIds"],
      message: "escopo por itens exige ao menos um item" });
  }
});
export type InventoryCountCreateInput =
  z.infer<typeof inventoryCountCreateSchema>;

export const inventoryCountLineUpdateSchema = z.object({
  lineId: uuid,
  countedQty: z.number().min(0).max(1_000_000_000).nullable().optional(),
  recountQty: z.number().min(0).max(1_000_000_000).nullable().optional(),
  divergenceReason: z.string().trim().max(500).nullable().optional(),
});
export const inventoryCountLinesSchema = z.object({
  lines: z.array(inventoryCountLineUpdateSchema).min(1).max(500),
});
export type InventoryCountLinesInput =
  z.infer<typeof inventoryCountLinesSchema>;

export const inventoryCountActionSchema = z.object({
  action: z.enum(["iniciar", "enviar_revisao", "voltar_contagem",
                  "aprovar", "cancelar"]),
  reason: z.string().trim().max(500).nullable().optional(),
});
export type InventoryCountActionInput =
  z.infer<typeof inventoryCountActionSchema>;

export const postInventoryCountSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  reasonNotes: z.string().trim().max(1000).nullable().optional(),
});
export type PostInventoryCountInput =
  z.infer<typeof postInventoryCountSchema>;

export const replenishmentSimulationItemSchema = z.object({
  recipeVersionId: optUuid,
  variantId: optUuid,
  stockItemId: optUuid,
  // Fichas: nº de lotes da ficha. Variação: unidades planejadas.
  // Item direto: quantidade na unidade base.
  qty: z.number().positive().max(1_000_000_000),
}).superRefine((data, ctx) => {
  const kinds = [data.recipeVersionId, data.variantId, data.stockItemId]
    .filter(Boolean).length;
  if (kinds !== 1) {
    ctx.addIssue({ code: "custom", path: ["qty"],
      message: "informe exatamente um de recipeVersionId, variantId ou stockItemId" });
  }
});
export const replenishmentQuerySchema = z.object({
  simulation: z.array(replenishmentSimulationItemSchema)
    .max(100).optional().default([]),
  onlySuggested: z.boolean().optional().default(true),
});
export type ReplenishmentQueryInput =
  z.infer<typeof replenishmentQuerySchema>;

export const replenishmentDraftsSchema = z.object({
  simulation: z.array(replenishmentSimulationItemSchema)
    .max(100).optional().default([]),
  supplierIds: z.array(uuid).max(100).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});
export type ReplenishmentDraftsInput =
  z.infer<typeof replenishmentDraftsSchema>;

export const STOCK_REPORT_KINDS = [
  "posicao", "abaixo_minimo", "vencimento", "movimentacoes", "lote",
  "divergencias_inventario", "sem_movimento", "divergencia_custo",
] as const;
export const stockReportQuerySchema = z.object({
  kind: z.enum(STOCK_REPORT_KINDS).default("posicao"),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  stockItemId: optUuid,
  lotId: optUuid,
  days: z.coerce.number().int().min(1).max(3650).optional().default(90),
  format: z.enum(["json", "csv"]).optional().default("json"),
});
export type StockReportQueryInput =
  z.infer<typeof stockReportQuerySchema>;

// ---------- Clientes e configurações de venda (Fase 5, etapa 1) ----------
// Normalização (telefone/e-mail/documento/aniversário) e duplicidade são
// do servidor/domínio; aqui só forma e limites. A empresa nunca vem do
// navegador. contacts/addresses, quando enviados, substituem o conjunto.
export const customerContactSchema = z.object({
  kind: z.enum(["whatsapp", "telefone", "email"]),
  value: z.string().trim().min(3).max(254),
  isPrimary: z.boolean().optional().default(false),
  canMessage: z.boolean().optional().default(true),
  notes: z.string().trim().max(500).nullable().optional(),
});
export type CustomerContactInput = z.infer<typeof customerContactSchema>;
export const customerAddressSchema = z.object({
  label: z.string().trim().min(1).max(60).optional().default("Principal"),
  zipCode: z.string().trim().max(10).nullable().optional(),
  street: z.string().trim().max(200).nullable().optional(),
  number: z.string().trim().max(20).nullable().optional(),
  complement: z.string().trim().max(120).nullable().optional(),
  district: z.string().trim().max(120).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  state: z.string().trim().max(2).nullable().optional(),
  reference: z.string().trim().max(200).nullable().optional(),
  isDefault: z.boolean().optional().default(false),
});
export type CustomerAddressInput = z.infer<typeof customerAddressSchema>;
export const customerSchema = z.object({
  personType: z.enum(["fisica", "juridica"]).optional().default("fisica"),
  name: z.string().trim().min(1).max(180),
  legalName: z.string().trim().max(200).nullable().optional(),
  document: z.string().trim().max(20).nullable().optional(),
  status: z.enum(["ativo", "inativo", "bloqueado"]).optional()
    .default("ativo"),
  source: z.enum(["manual", "indicacao", "instagram", "whatsapp", "loja",
    "migracao", "outro"]).optional().default("manual"),
  birthdayMonth: z.number().int().min(1).max(12).nullable().optional(),
  birthdayDay: z.number().int().min(1).max(31).nullable().optional(),
  birthdayYear: z.number().int().min(1900).max(2100).nullable().optional(),
  preferences: z.string().trim().max(2000).nullable().optional(),
  dietaryRestrictions: z.string().trim().max(2000).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional()
    .default([]),
  // Consentimento é registrado pelo servidor (timestamp dele, não do
  // navegador): true marca agora se ainda não havia; false revoga.
  marketingConsent: z.boolean().optional(),
  marketingConsentSource: z.string().trim().max(80).nullable().optional(),
  privacyNoticeAck: z.boolean().optional(),
  contacts: z.array(customerContactSchema).max(20).optional(),
  addresses: z.array(customerAddressSchema).max(20).optional(),
  // Telefone/e-mail/documento já usado por outro cliente só entra com
  // confirmação explícita de compartilhamento (plano §2.2/§3.7).
  confirmDuplicate: z.boolean().optional().default(false),
}).superRefine((data, ctx) => {
  if ((data.contacts ?? []).filter((c) => c.isPrimary).length > 1) {
    ctx.addIssue({ code: "custom", path: ["contacts"],
      message: "só um contato pode ser o principal" });
  }
  if ((data.addresses ?? []).filter((a) => a.isDefault).length > 1) {
    ctx.addIssue({ code: "custom", path: ["addresses"],
      message: "só um endereço pode ser o padrão" });
  }
});
export type CustomerInput = z.infer<typeof customerSchema>;
export const customerAnonymizeSchema = z.object({
  confirm: z.literal(true),
  reason: z.string().trim().min(3).max(500),
});
export type CustomerAnonymizeInput =
  z.infer<typeof customerAnonymizeSchema>;
export const salesSettingsSchema = z.object({
  timezone: z.string().trim().min(1).max(80),
  quoteValidityDays: z.number().int().min(1).max(365),
  depositRequiredPct: z.number().min(0).max(100),
  depositMinAmount: money,
  defaultDeliveryFee: money,
  discountLimitPct: z.number().min(0).max(100),
  allowConfirmWithShortage: z.boolean(),
  allowDeliveryWithBalance: z.boolean(),
  quoteTerms: z.string().trim().max(5000).nullable().optional(),
  cancellationTerms: z.string().trim().max(5000).nullable().optional(),
  messageTemplates: z.record(
    z.string().max(60), z.string().max(2000)).optional().default({}),
  // Prazos dos alertas internos (etapa 3); ausentes = padrões.
  quoteExpiringNoticeDays: z.number().int().min(0).max(30).optional(),
  birthdayNoticeDays: z.number().int().min(0).max(60).optional(),
});
export type SalesSettingsInput = z.infer<typeof salesSettingsSchema>;

// ---------- Orçamentos/encomendas (Fase 5, etapa 2) ----------
// Totais, preço congelado, transições e permissões são do servidor/
// domínio; aqui só forma e limites. A empresa nunca vem do navegador e
// nenhum total enviado pelo cliente é aceito como verdade.
const dateTime = z.string().datetime({ offset: true });
export const salesOrderItemSchema = z.object({
  // clientKey/parentClientKey ligam adicional ao item pai no payload;
  // id identifica item existente (revisão/edição, preço 'orcamento').
  clientKey: z.string().trim().min(1).max(60).optional(),
  parentClientKey: z.string().trim().min(1).max(60).nullable().optional(),
  id: optUuid,
  itemKind: z.enum(["catalogo", "personalizado", "adicional"]),
  productVariantId: optUuid,
  flavorId: optUuid,
  name: z.string().trim().min(1).max(200).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  customization: z.string().trim().max(1000).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  commercialUnit: z.string().trim().min(1).max(20).optional()
    .default("un"),
  quantity: z.number().positive().max(1_000_000),
  // Ausente em item de catálogo = preço vigente do catálogo no servidor.
  unitPrice: money.nullable().optional(),
  priceSource: z.enum(["catalogo", "manual", "orcamento"]).optional(),
  manualPriceReason: z.string().trim().max(500).nullable().optional(),
  discountAmount: money.optional().default(0),
}).superRefine((item, ctx) => {
  if (item.itemKind === "catalogo" && !item.productVariantId) {
    ctx.addIssue({ code: "custom", path: ["productVariantId"],
      message: "item de catálogo exige a variação" });
  }
  if (item.itemKind === "personalizado") {
    if (!item.name) ctx.addIssue({ code: "custom", path: ["name"],
      message: "item personalizado exige nome/descrição" });
    if (item.unitPrice === null || item.unitPrice === undefined) {
      ctx.addIssue({ code: "custom", path: ["unitPrice"],
        message: "item personalizado exige preço" });
    }
  }
  if (item.itemKind === "adicional" && !item.productVariantId
    && !item.name) {
    ctx.addIssue({ code: "custom", path: ["name"],
      message: "adicional exige variação do catálogo ou nome" });
  }
  if (item.itemKind !== "adicional" && item.parentClientKey) {
    ctx.addIssue({ code: "custom", path: ["parentClientKey"],
      message: "só adicional tem item pai" });
  }
});
export type SalesOrderItemInput = z.infer<typeof salesOrderItemSchema>;

export const salesDeliveryAddressSchema = z.object({
  label: z.string().trim().max(60).nullable().optional(),
  zipCode: z.string().trim().max(10).nullable().optional(),
  street: z.string().trim().max(200).nullable().optional(),
  number: z.string().trim().max(20).nullable().optional(),
  complement: z.string().trim().max(120).nullable().optional(),
  district: z.string().trim().max(120).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  state: z.string().trim().max(2).nullable().optional(),
  reference: z.string().trim().max(200).nullable().optional(),
});
export type SalesDeliveryAddressInput =
  z.infer<typeof salesDeliveryAddressSchema>;

export const salesOrderSchema = z.object({
  // 'orcamento' nasce rascunho; 'pedido_rapido' nasce encomenda.
  mode: z.enum(["orcamento", "pedido_rapido"]).optional()
    .default("orcamento"),
  customerId: uuid,
  fulfillment: z.enum(["retirada", "entrega"]).optional()
    .default("retirada"),
  scheduledStartAt: dateTime.nullable().optional(),
  scheduledEndAt: dateTime.nullable().optional(),
  customerAddressId: optUuid,
  deliveryAddress: salesDeliveryAddressSchema.nullable().optional(),
  items: z.array(salesOrderItemSchema).min(1).max(100),
  orderDiscountType: z.enum(["valor", "percentual"]).optional()
    .default("valor"),
  orderDiscountValue: z.number().min(0).max(1_000_000).optional()
    .default(0),
  orderDiscountReason: z.string().trim().max(500).nullable().optional(),
  // Ausente em entrega = taxa padrão da configuração; retirada é zero.
  deliveryFee: money.nullable().optional(),
  depositRequiredPct: z.number().min(0).max(100).nullable().optional(),
  depositRequiredAmount: money.nullable().optional(),
  validityDays: z.number().int().min(1).max(365).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  internalNotes: z.string().trim().max(2000).nullable().optional(),
  terms: z.string().trim().max(5000).nullable().optional(),
  // Motivo de alteração combinada (obrigatório ao trocar o cliente de
  // documento emitido/confirmado; plano §3.6).
  changeReason: z.string().trim().max(1000).nullable().optional(),
  // Edição de encomenda confirmada com falta: parcial só explícito
  // (owner/admin já é exigido na edição); sem escolha, pendente.
  stockShortageMode: z.enum(["parcial", "sem_reserva"]).nullable()
    .optional(),
  expectedVersion: z.number().int().min(1).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
}).superRefine((data, ctx) => {
  if (data.scheduledStartAt && data.scheduledEndAt
    && data.scheduledEndAt < data.scheduledStartAt) {
    ctx.addIssue({ code: "custom", path: ["scheduledEndAt"],
      message: "fim da janela não pode ser antes do início" });
  }
  const keys = new Set<string>();
  for (const item of data.items) {
    if (item.clientKey) {
      if (keys.has(item.clientKey)) {
        ctx.addIssue({ code: "custom", path: ["items"],
          message: "clientKey repetida nos itens" });
      }
      keys.add(item.clientKey);
    }
  }
  for (const item of data.items) {
    if (item.parentClientKey && !keys.has(item.parentClientKey)) {
      ctx.addIssue({ code: "custom", path: ["items"],
        message: "adicional aponta para item pai inexistente" });
    }
  }
});
export type SalesOrderInput = z.infer<typeof salesOrderSchema>;

/** Edição limitada (member em encomenda confirmada; plano §2.9). */
export const salesOrderLimitedEditSchema = z.object({
  notes: z.string().trim().max(2000).nullable().optional(),
  internalNotes: z.string().trim().max(2000).nullable().optional(),
  scheduledStartAt: dateTime.nullable().optional(),
  scheduledEndAt: dateTime.nullable().optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type SalesOrderLimitedEditInput =
  z.infer<typeof salesOrderLimitedEditSchema>;

export const salesTransitionSchema = z.object({
  action: z.enum(["emitir", "revisar", "aprovar", "recusar", "expirar",
    "confirmar", "iniciar_producao", "pronto", "entregar", "cancelar"]),
  expectedVersion: z.number().int().min(1).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
  approvalChannel: z.enum(["whatsapp", "telefone", "presencial",
    "email", "outro"]).optional().default("whatsapp"),
  rejectionReasonCode: z.enum(["preco", "prazo", "sem_resposta",
    "escolheu_outro", "outro"]).nullable().optional(),
  cancellationReasonCode: z.enum(["cliente_desistiu", "sem_resposta",
    "erro_cadastro", "sem_estoque", "data_inviavel", "outro"])
    .nullable().optional(),
  reason: z.string().trim().max(1000).nullable().optional(),
  // Confirmar sem sinal pago é dispensa explícita de owner/admin, ou
  // sinal exigido zero confirmado. Com sinal pago, confirmar é direto.
  waiveDeposit: z.boolean().optional().default(false),
  confirmZeroDeposit: z.boolean().optional().default(false),
  // Confirmar com falta de estoque: ciência explícita de owner/admin
  // + política da empresa + escolha (parcial ou sem reservar o que
  // falta). Baixar com falta no pronto/entrega: override com motivo.
  stockShortageMode: z.enum(["parcial", "sem_reserva"]).nullable()
    .optional(),
  stockOverrideReason: z.string().trim().max(1000).nullable()
    .optional(),
  // Entregar com saldo pendente: política + owner/admin + motivo.
  deliveryOverrideReason: z.string().trim().max(1000).nullable()
    .optional(),
  // Revisar orçamento emitido: payload completo + renovar validade?
  renewValidity: z.boolean().optional().default(false),
  document: salesOrderSchema.optional(),
}).superRefine((data, ctx) => {
  if (data.action === "revisar" && !data.document) {
    ctx.addIssue({ code: "custom", path: ["document"],
      message: "revisar exige o documento revisado" });
  }
  if (data.action === "cancelar" && !data.cancellationReasonCode) {
    ctx.addIssue({ code: "custom", path: ["cancellationReasonCode"],
      message: "cancelar exige o motivo codificado" });
  }
});
export type SalesTransitionInput = z.infer<typeof salesTransitionSchema>;

export const salesDuplicateSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});
export type SalesDuplicateInput = z.infer<typeof salesDuplicateSchema>;

/** Completar reserva de estoque (Fase 5, etapa 4). */
export const salesStockActionSchema = z.object({
  action: z.enum(["completar_reserva"]).optional()
    .default("completar_reserva"),
  allowPartial: z.boolean().optional().default(false),
  reason: z.string().trim().max(1000).nullable().optional(),
  expectedVersion: z.number().int().min(1).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});
export type SalesStockActionInput =
  z.infer<typeof salesStockActionSchema>;

// ---------- Pagamentos/anexos/mensagens (Fase 5, etapa 3) ----------
// Lançamento imutável e idempotente: a chave é obrigatória para retry
// nunca duplicar sinal/saldo. Saldo, sinal coberto e status são do
// servidor; nenhum valor derivado vem do navegador.
export const salesPaymentSchema = z.object({
  kind: z.enum(["sinal", "saldo", "parcial", "reembolso", "estorno",
    "retencao", "credito"]),
  amount: z.number().positive().max(1_000_000),
  // Taxa real do cartão informada por quem registra (Fase 7 etapa
  // 2): ausente = não informada, nunca percentual presumido.
  feeAmount: z.number().min(0).max(1_000_000).nullable().optional(),
  method: z.enum(["pix", "dinheiro", "cartao_credito",
    "cartao_debito", "transferencia", "outro"]),
  paidAt: dateTime.nullable().optional(),
  receivedBy: optUuid,
  externalReference: z.string().trim().min(1).max(120)
    .nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  proofAttachmentId: optUuid,
  reversalOfId: optUuid,
  reversalReason: z.string().trim().max(1000).nullable().optional(),
  // Acima do saldo só como crédito do cliente (owner/admin + motivo).
  isCustomerCredit: z.boolean().optional().default(false),
  creditReason: z.string().trim().max(1000).nullable().optional(),
  idempotencyKey: z.string().trim().min(8).max(200),
}).superRefine((data, ctx) => {
  if (data.kind === "estorno" && !data.reversalOfId) {
    ctx.addIssue({ code: "custom", path: ["reversalOfId"],
      message: "estorno exige o lançamento original" });
  }
  if (["estorno", "reembolso", "retencao", "credito"]
    .includes(data.kind) && !data.reversalReason) {
    ctx.addIssue({ code: "custom", path: ["reversalReason"],
      message: "estorno/reembolso/retenção/crédito exige motivo" });
  }
  if (["retencao", "credito"].includes(data.kind)
    && data.method !== "outro") {
    ctx.addIssue({ code: "custom", path: ["method"],
      message: "retenção/crédito é acerto sem movimento: método outro" });
  }
  if (data.feeAmount !== null && data.feeAmount !== undefined) {
    if (!["cartao_credito", "cartao_debito"].includes(data.method)
      || !["sinal", "saldo", "parcial"].includes(data.kind)) {
      ctx.addIssue({ code: "custom", path: ["feeAmount"],
        message: "taxa só existe em sinal/saldo/parcial no cartão" });
    }
    if (data.feeAmount >= data.amount) {
      ctx.addIssue({ code: "custom", path: ["feeAmount"],
        message: "taxa do cartão deve ser menor que o valor pago" });
    }
  }
  if (data.isCustomerCredit && !data.creditReason) {
    ctx.addIssue({ code: "custom", path: ["creditReason"],
      message: "crédito acima do saldo exige motivo" });
  }
});
export type SalesPaymentInput = z.infer<typeof salesPaymentSchema>;

export const salesAttachmentMetaSchema = z.object({
  purpose: z.enum(["referencia", "comprovante", "outro"]),
  salesOrderItemId: optUuid,
});
export type SalesAttachmentMetaInput =
  z.infer<typeof salesAttachmentMetaSchema>;

export const salesMessagePrepareSchema = z.object({
  templateKey: z.string().trim().regex(/^[a-z0-9_]{1,60}$/),
  // Texto editado pela pessoa antes de preparar; ausente = modelo.
  customText: z.string().trim().min(1).max(4000).nullable().optional(),
  idempotencyKey: z.string().trim().min(8).max(200),
});
export type SalesMessagePrepareInput =
  z.infer<typeof salesMessagePrepareSchema>;

export const salesMessageStateSchema = z.object({
  state: z.enum(["aberta_no_whatsapp", "marcada_enviada"]),
});
export type SalesMessageStateInput =
  z.infer<typeof salesMessageStateSchema>;

export const notificationReadSchema = z.object({
  read: z.boolean().optional().default(true),
});
export type NotificationReadInput =
  z.infer<typeof notificationReadSchema>;

// ---------- Produção (Fase 6, etapa 1) ----------
// Configurações, calendário, capacidade, modelos de checklist e
// sincronização de demandas. Data planejada, prioridade, lotes e
// status são do servidor/domínio; a empresa nunca vem do navegador
// e nenhum total do cliente é aceito como verdade.
const workingDays = z.array(z.number().int().min(1).max(7))
  .min(1).max(7)
  .refine((days) => new Set(days).size === days.length,
    "dias de trabalho repetidos");
const timeOfDay = z.string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "horário deve ser HH:MM");
export const productionSettingsSchema = z.object({
  workingDays,
  // null = capacidade ainda não configurada (não inventar).
  dailyCapacityMinutes: z.number().int().min(1).max(10080)
    .nullable().optional().default(null),
  defaultStartTime: timeOfDay.nullable().optional().default(null),
  defaultEndTime: timeOfDay.nullable().optional().default(null),
  leadTimeHours: z.number().int().min(0).max(720),
  generationHorizonDays: z.number().int().min(1).max(365),
  groupingWindowDays: z.number().int().min(0).max(30),
  groupingMode: z.enum(["sugestao", "automatico", "manual"]),
  batchIncrement: z.enum(["exato", "0.25", "0.5", "1"]),
  surplusDestination: z.enum(
    ["nao_gerar", "estoque", "perda_planejada"]),
  deliveryBufferMinutes: z.number().int().min(0).max(10080),
  requireChecklist: z.boolean(),
  shortageCompletionAdminOnly: z.boolean(),
}).superRefine((data, ctx) => {
  if (data.defaultStartTime && data.defaultEndTime
    && data.defaultEndTime <= data.defaultStartTime) {
    ctx.addIssue({ code: "custom", path: ["defaultEndTime"],
      message: "fim deve ser depois do início" });
  }
});
export type ProductionSettingsInput =
  z.infer<typeof productionSettingsSchema>;

export const productionCapacityDaySchema = z.object({
  capacityDate: dateOnly,
  isOpen: z.boolean().optional().default(true),
  capacityMinutes: z.number().int().min(0).max(10080)
    .nullable().optional().default(null),
  startTime: timeOfDay.nullable().optional().default(null),
  endTime: timeOfDay.nullable().optional().default(null),
  reason: z.string().trim().max(500).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.startTime && data.endTime
    && data.endTime <= data.startTime) {
    ctx.addIssue({ code: "custom", path: ["endTime"],
      message: "fim deve ser depois do início" });
  }
  if (!data.isOpen && (data.capacityMinutes ?? 0) > 0) {
    ctx.addIssue({ code: "custom", path: ["capacityMinutes"],
      message: "dia fechado não tem capacidade" });
  }
});
export type ProductionCapacityDayInput =
  z.infer<typeof productionCapacityDaySchema>;

export const productionMemberCapacitySchema = z.object({
  userId: uuid,
  dailyCapacityMinutes: z.number().int().min(1).max(1440)
    .nullable().optional().default(null),
  workingDays: workingDays.nullable().optional().default(null),
  isActive: z.boolean().optional().default(true),
  notes: z.string().trim().max(500).nullable().optional(),
});
export type ProductionMemberCapacityInput =
  z.infer<typeof productionMemberCapacitySchema>;

export const productionChecklistStepSchema = z.object({
  title: z.string().trim().min(1).max(160),
  instruction: z.string().trim().max(2000).nullable().optional(),
  stepKind: z.enum(["separacao", "preparo", "forno", "descanso",
    "montagem", "finalizacao", "embalagem", "conferencia", "outro"])
    .optional().default("outro"),
  isRequired: z.boolean().optional().default(true),
  estimatedActiveMinutes: z.number().int().min(0).max(100000)
    .optional().default(0),
  estimatedPassiveMinutes: z.number().int().min(0).max(100000)
    .optional().default(0),
});
export type ProductionChecklistStepInput =
  z.infer<typeof productionChecklistStepSchema>;

export const productionChecklistTemplateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  productCategoryId: optUuid,
  recipeId: optUuid,
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(-9999).max(9999)
    .optional().default(0),
  // Quando enviado, substitui o conjunto de etapas do modelo.
  steps: z.array(productionChecklistStepSchema).max(100).optional(),
});
export type ProductionChecklistTemplateInput =
  z.infer<typeof productionChecklistTemplateSchema>;

/** Sincronização/backfill idempotente de demandas (etapa 1). */
export const productionSyncSchema = z.object({
  salesOrderId: optUuid,
}).optional().default({});
export type ProductionSyncInput =
  z.infer<typeof productionSyncSchema>;

export const productionDemandPatchSchema = z.object({
  manualPriorityAdjustment: z.number().int().min(-100).max(100),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
});
export type ProductionDemandPatchInput =
  z.infer<typeof productionDemandPatchSchema>;

export const productionDemandsQuerySchema = z.object({
  q: z.string().max(120).optional().default(""),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["pendente", "planejada", "em_producao",
    "parcialmente_concluida", "concluida", "bloqueada", "cancelada",
    "substituida"]).optional(),
  mode: z.enum(["insumos", "manual_sem_ficha", "sem_controle",
    "produto_acabado", "revenda"]).optional(),
  salesOrderId: optUuid,
  plannedFrom: dateOnly.optional(),
  plannedTo: dateOnly.optional(),
  onlyCurrent: z.union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .optional().default(true),
  onlyOpen: z.union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .optional().default(false),
});
export type ProductionDemandsQuery =
  z.infer<typeof productionDemandsQuerySchema>;

export const productionCapacityQuerySchema = z.object({
  from: dateOnly,
  to: dateOnly,
}).superRefine((data, ctx) => {
  if (data.to < data.from) {
    ctx.addIssue({ code: "custom", path: ["to"],
      message: "fim do período antes do início" });
  }
});
export type ProductionCapacityQuery =
  z.infer<typeof productionCapacityQuerySchema>;

// ---------- Produção (Fase 6, etapa 2) ----------
// Ordens/fornadas, alocações, agenda e checklist executável.
// Quantidades planejadas, lotes, excedente, status e tempos são
// calculados no servidor; o cliente só informa demandas,
// quantidades alocadas, divisão em fornadas e escolhas explícitas
// (incremento/destino do excedente, responsável, datas).
const productionQty = z.number().positive().max(1_000_000);
const productionQtyOrZero = z.number().min(0).max(1_000_000);
export const productionOrderCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  allocations: z.array(z.object({
    demandId: uuid,
    // Omitida = todo o restante ainda não alocado da demanda.
    qty: productionQty.optional(),
  })).min(1).max(100),
  // Divisão em fornadas iguais (última recebe o resíduo).
  splitInto: z.number().int().min(1).max(50).optional().default(1),
  plannedDate: dateOnly.nullable().optional(),
  plannedStartTime: timeOfDay.nullable().optional(),
  plannedEndTime: timeOfDay.nullable().optional(),
  assigneeUserId: optUuid,
  checklistTemplateId: optUuid,
  // Omitidos = configuração da empresa (lote exato por padrão).
  batchIncrement: z.enum(["exato", "0.25", "0.5", "1"]).optional(),
  surplusDestination: z.enum(
    ["nao_gerar", "estoque", "perda_planejada"]).optional(),
  manualPriorityAdjustment: z.number().int().min(-100).max(100)
    .optional().default(0),
  notes: z.string().trim().max(2000).nullable().optional(),
}).superRefine((data, ctx) => {
  const ids = data.allocations.map((a) => a.demandId);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: "custom", path: ["allocations"],
      message: "demanda repetida na mesma ordem" });
  }
  if (data.plannedStartTime && data.plannedEndTime
    && data.plannedEndTime <= data.plannedStartTime) {
    ctx.addIssue({ code: "custom", path: ["plannedEndTime"],
      message: "fim planejado deve ser depois do início" });
  }
});
export type ProductionOrderCreateInput =
  z.infer<typeof productionOrderCreateSchema>;

export const productionOrderPatchSchema = z.object({
  plannedDate: dateOnly.nullable().optional(),
  plannedStartTime: timeOfDay.nullable().optional(),
  plannedEndTime: timeOfDay.nullable().optional(),
  assigneeUserId: optUuid,
  manualPriorityAdjustment: z.number().int().min(-100).max(100)
    .optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.plannedStartTime && data.plannedEndTime
    && data.plannedEndTime <= data.plannedStartTime) {
    ctx.addIssue({ code: "custom", path: ["plannedEndTime"],
      message: "fim planejado deve ser depois do início" });
  }
});
export type ProductionOrderPatchInput =
  z.infer<typeof productionOrderPatchSchema>;

export const productionOrderActionSchema = z.object({
  action: z.enum(["iniciar", "pausar", "retomar", "bloquear",
    "desbloquear", "cancelar", "concluir", "concluir_parcial",
    "desagrupar"]),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
  // Iniciar/concluir com falta de material na reserva exige
  // ciência registrada (plano §3.7); concluir com falta pode ser
  // só owner/admin conforme a configuração.
  acknowledgeShortage: z.boolean().optional().default(false),
  // Conclusão (parcial ou final): boa/perdida por alocação e
  // excedente bom/perdido explícitos. Omitido numa alocação =
  // nada registrado nela nesta conclusão.
  allocations: z.array(z.object({
    allocationId: uuid,
    qtyGood: productionQtyOrZero.optional().default(0),
    qtyLost: productionQtyOrZero.optional().default(0),
  })).max(100).optional(),
  surplusQtyGood: productionQtyOrZero.optional().default(0),
  surplusQtyLost: productionQtyOrZero.optional().default(0),
  // Desagrupar: alocação que sai da ordem não iniciada.
  allocationId: uuid.optional(),
  // Saída para estoque na conclusão (excedente/manual): lote e
  // validade do produto acabado, quando informados/exigidos.
  outputLotCode: z.string().trim().min(1).max(80)
    .nullable().optional(),
  outputExpiresAt: dateOnly.nullable().optional(),
  // Etapa 4: cancelar ordem iniciada com WIP/consumo exige
  // disposição explícita na mesma ação (ou fica pendente para
  // disposição posterior registrada por owner/admin).
  disposition: z.enum(["perda", "estoque", "retrabalho",
    "outra_demanda", "pendente"]).optional(),
  dispositionQtyToStock: productionQtyOrZero.optional().default(0),
  dispositionQtyLost: productionQtyOrZero.optional().default(0),
  dispositionQtyRework: productionQtyOrZero.optional().default(0),
  dispositionQtyOtherDemand: productionQtyOrZero.optional()
    .default(0),
  dispositionTargetDemandId: uuid.optional(),
});
export type ProductionOrderActionInput =
  z.infer<typeof productionOrderActionSchema>;

export const productionStepActionSchema = z.object({
  action: z.enum(["iniciar", "pausar", "retomar", "concluir",
    "ignorar", "bloquear", "desbloquear", "atribuir"]),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  assigneeUserId: optUuid,
  acknowledgeShortage: z.boolean().optional().default(false),
});
export type ProductionStepActionInput =
  z.infer<typeof productionStepActionSchema>;

const productionOrderStatusEnum = z.enum(["planejada",
  "aguardando_material", "pronta_para_iniciar", "em_andamento",
  "pausada", "bloqueada", "concluida", "cancelada"]);
export const productionOrdersQuerySchema = z.object({
  q: z.string().max(120).optional().default(""),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: productionOrderStatusEnum.optional(),
  assigneeUserId: optUuid,
  plannedFrom: dateOnly.optional(),
  plannedTo: dateOnly.optional(),
  onlyOpen: z.union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .optional().default(false),
  onlyUnassigned: z.union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .optional().default(false),
});
export type ProductionOrdersQuery =
  z.infer<typeof productionOrdersQuerySchema>;

export const productionAgendaQuerySchema = z.object({
  date: dateOnly.optional(),
  view: z.enum(["dia", "semana"]).optional().default("dia"),
  status: productionOrderStatusEnum.optional(),
  assigneeUserId: optUuid,
});
export type ProductionAgendaQuery =
  z.infer<typeof productionAgendaQuerySchema>;

// ---------- Produção (Fase 6, etapa 3) ----------
// Materiais, lista de compras, produção manual para estoque e
// estornos. Quantidades necessárias/reservadas/pendentes, falta
// de compras, custo do produto acabado e status são do servidor;
// o cliente só informa escolhas explícitas (período/ordens,
// variação/quantidade manual, lote/validade, motivo do estorno).
export const productionManualOrderSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  productVariantId: uuid,
  qty: productionQty,
  plannedDate: dateOnly.nullable().optional(),
  plannedStartTime: timeOfDay.nullable().optional(),
  plannedEndTime: timeOfDay.nullable().optional(),
  assigneeUserId: optUuid,
  checklistTemplateId: optUuid,
  batchIncrement: z.enum(["exato", "0.25", "0.5", "1"]).optional(),
  manualPriorityAdjustment: z.number().int().min(-100).max(100)
    .optional().default(0),
  notes: z.string().trim().max(2000).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.plannedStartTime && data.plannedEndTime
    && data.plannedEndTime <= data.plannedStartTime) {
    ctx.addIssue({ code: "custom", path: ["plannedEndTime"],
      message: "fim planejado deve ser depois do início" });
  }
});
export type ProductionManualOrderInput =
  z.infer<typeof productionManualOrderSchema>;

export const productionMaterialsQuerySchema = z.object({
  date: dateOnly.optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
}).superRefine((data, ctx) => {
  if (data.from && data.to && data.to < data.from) {
    ctx.addIssue({ code: "custom", path: ["to"],
      message: "fim do período antes do início" });
  }
});
export type ProductionMaterialsQuery =
  z.infer<typeof productionMaterialsQuerySchema>;

export const productionShoppingListCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  periodFrom: dateOnly.nullable().optional(),
  periodTo: dateOnly.nullable().optional(),
  // Conjunto explícito de ordens; omitido = ordens abertas do
  // período (sem período = todas as abertas) + demandas não
  // alocadas do período, salvo includeUnallocatedDemands=false.
  orderIds: z.array(uuid).max(200).optional(),
  includeUnallocatedDemands: z.boolean().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.periodFrom && data.periodTo
    && data.periodTo < data.periodFrom) {
    ctx.addIssue({ code: "custom", path: ["periodTo"],
      message: "fim do período antes do início" });
  }
  if (data.orderIds
    && new Set(data.orderIds).size !== data.orderIds.length) {
    ctx.addIssue({ code: "custom", path: ["orderIds"],
      message: "ordem repetida na lista" });
  }
});
export type ProductionShoppingListCreateInput =
  z.infer<typeof productionShoppingListCreateSchema>;

export const productionShoppingListActionSchema = z.object({
  action: z.enum(["revisar", "descartar", "converter"]),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
  supplierIds: z.array(uuid).max(100).optional(),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
});
export type ProductionShoppingListActionInput =
  z.infer<typeof productionShoppingListActionSchema>;

export const productionShoppingListsQuerySchema = z.object({
  status: z.enum(["rascunho", "revisada", "convertida",
    "descartada"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ProductionShoppingListsQuery =
  z.infer<typeof productionShoppingListsQuerySchema>;

export const productionCompleteReservationSchema = z.object({
  // Parcial explícito só owner/admin com motivo (como na venda).
  allowPartial: z.boolean().optional().default(false),
  reason: z.string().trim().max(500).nullable().optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});
export type ProductionCompleteReservationInput =
  z.infer<typeof productionCompleteReservationSchema>;

export const productionReverseMaterialSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  reason: z.string().trim().min(3).max(500),
});
export type ProductionReverseMaterialInput =
  z.infer<typeof productionReverseMaterialSchema>;

export const productionPostOutputSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  lotCode: z.string().trim().min(1).max(80).nullable().optional(),
  expiresAt: dateOnly.nullable().optional(),
});
export type ProductionPostOutputInput =
  z.infer<typeof productionPostOutputSchema>;

// ---------- Produção (Fase 6, etapa 4) ----------
// Perdas/retrabalho/ocorrências, disposição de WIP, notificações
// internas e relatórios operacionais. Quantidades contabilizadas,
// material extra, ordem filha/complementar e destino do produto
// aproveitável são validados no servidor; o cliente só informa a
// ocorrência, o motivo e as escolhas explícitas.
export const productionIncidentCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  kind: z.enum(["perda_material", "perda_produto", "retrabalho",
    "falta_material", "equipamento", "atraso", "outro"]),
  qty: productionQty.optional(),
  unitCode: z.string().trim().min(1).max(20).optional(),
  allocationId: uuid.optional(),
  reason: z.string().trim().min(3).max(500),
  notes: z.string().trim().max(2000).nullable().optional(),
  // perda_produto: gerar fornada complementar para completar a
  // demanda. retrabalho: gerar ordem filha ligada à original.
  createOrder: z.boolean().optional().default(false),
  // retrabalho refazer = ficha/material extra rastreável;
  // corrigir = tarefa manual sem ingredientes inventados.
  reworkMode: z.enum(["refazer", "corrigir"]).optional(),
  plannedDate: dateOnly.nullable().optional(),
  assigneeUserId: optUuid,
  // Falta/equipamento/atraso podem bloquear a ordem na hora.
  blockOrder: z.boolean().optional().default(false),
  // Perda de material realmente usado: consumo extra identificado
  // do estoque livre (owner/admin). Sem isso, é só ocorrência.
  consumeExtraMaterial: z.boolean().optional().default(false),
  extraMaterials: z.array(z.object({
    stockItemId: uuid,
    qty: productionQty,
  })).max(50).optional(),
}).superRefine((data, ctx) => {
  if (["perda_produto", "retrabalho"].includes(data.kind)
    && data.qty === undefined) {
    ctx.addIssue({ code: "custom", path: ["qty"],
      message: "perda de produto/retrabalho exige quantidade" });
  }
  if (data.createOrder
    && !["perda_produto", "retrabalho"].includes(data.kind)) {
    ctx.addIssue({ code: "custom", path: ["createOrder"],
      message: "ordem complementar/filha só nasce de perda de "
        + "produto ou retrabalho" });
  }
  if (data.consumeExtraMaterial
    && !(data.extraMaterials?.length)) {
    ctx.addIssue({ code: "custom", path: ["extraMaterials"],
      message: "consumo extra exige os itens e quantidades" });
  }
  const ids = (data.extraMaterials ?? []).map((m) => m.stockItemId);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: "custom", path: ["extraMaterials"],
      message: "item de material repetido" });
  }
});
export type ProductionIncidentCreateInput =
  z.infer<typeof productionIncidentCreateSchema>;

export const productionIncidentResolveSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  expectedVersion: z.number().int().min(1).optional(),
});
export type ProductionIncidentResolveInput =
  z.infer<typeof productionIncidentResolveSchema>;

export const productionIncidentsQuerySchema = z.object({
  kind: z.enum(["perda_material", "perda_produto", "retrabalho",
    "falta_material", "equipamento", "atraso", "outro",
    "disposicao_wip"]).optional(),
  status: z.enum(["aberta", "registrada", "resolvida"]).optional(),
  productionOrderId: uuid.optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).superRefine((data, ctx) => {
  if (data.from && data.to && data.to < data.from) {
    ctx.addIssue({ code: "custom", path: ["to"],
      message: "fim do período antes do início" });
  }
});
export type ProductionIncidentsQuery =
  z.infer<typeof productionIncidentsQuerySchema>;

/**
 * Disposição completa/parcial do WIP, material consumido e produto
 * aproveitável (owner/admin, motivo): quantidades por destino
 * fecham com o total a dispor calculado no servidor, ou a
 * disposição fica parcial e pendente — nada some em silêncio.
 */
export const productionDispositionSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  reason: z.string().trim().min(3).max(500),
  qtyToStock: productionQtyOrZero.optional().default(0),
  qtyLost: productionQtyOrZero.optional().default(0),
  qtyRework: productionQtyOrZero.optional().default(0),
  qtyOtherDemand: productionQtyOrZero.optional().default(0),
  targetDemandId: uuid.optional(),
  plannedDate: dateOnly.nullable().optional(),
  assigneeUserId: optUuid,
  reworkMode: z.enum(["refazer", "corrigir"]).optional(),
  outputLotCode: z.string().trim().min(1).max(80)
    .nullable().optional(),
  outputExpiresAt: dateOnly.nullable().optional(),
  expectedVersion: z.number().int().min(1).optional(),
}).superRefine((data, ctx) => {
  const total = data.qtyToStock + data.qtyLost + data.qtyRework
    + data.qtyOtherDemand;
  if (total <= 0) {
    ctx.addIssue({ code: "custom", path: ["qtyLost"],
      message: "disposição exige quantidade em algum destino" });
  }
  if (data.qtyOtherDemand > 0 && !data.targetDemandId) {
    ctx.addIssue({ code: "custom", path: ["targetDemandId"],
      message: "aproveitar em outra demanda exige a demanda destino" });
  }
});
export type ProductionDispositionInput =
  z.infer<typeof productionDispositionSchema>;

export const productionReportsQuerySchema = z.object({
  from: dateOnly.optional(),
  to: dateOnly.optional(),
}).superRefine((data, ctx) => {
  if (data.from && data.to && data.to < data.from) {
    ctx.addIssue({ code: "custom", path: ["to"],
      message: "fim do período antes do início" });
  }
});
export type ProductionReportsQuery =
  z.infer<typeof productionReportsQuerySchema>;

export function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new ApiError(400, "dados_invalidos", r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    public details?: unknown,
  ) { super(message || code); }
}

// ---------- Financeiro (Fase 7, etapa 1; plano fase7 §2–§3) ----------
// Valores monetários são conferidos em centavos exatos no domínio;
// aqui só forma e limites. Empresa/papel nunca vêm do navegador.
const financeMoney = z.number().positive().max(100_000_000);
const financeIdempotencyKey = z.string().trim().min(8).max(200);
export const financeAccountSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["caixa", "banco", "carteira", "maquininha", "outro"])
    .default("caixa"),
  openingBalance: z.number().min(-100_000_000).max(100_000_000)
    .default(0),
  openingDate: dateOnly.optional(),
  isActive: z.boolean().optional().default(true),
  // Conta padrão das baixas espelhadas das integrações (etapa 2).
  isDefault: z.boolean().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});
export type FinanceAccountInput = z.infer<typeof financeAccountSchema>;

export const financeCategorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["receita", "custo", "despesa", "adiantamento", "ativo"]),
  parentId: optUuid,
  sortOrder: z.number().int().min(-9999).max(9999).optional().default(0),
  isActive: z.boolean().optional().default(true),
});
export type FinanceCategoryInput = z.infer<typeof financeCategorySchema>;

export const financeEntrySchema = z.object({
  kind: z.enum(["receber", "pagar"]),
  description: z.string().trim().min(1).max(200),
  categoryId: optUuid,
  customerId: optUuid,
  supplierId: optUuid,
  counterpartyName: z.string().trim().min(1).max(160)
    .nullable().optional(),
  accrualDate: dateOnly,
  dueDate: dateOnly,
  amount: financeMoney,
  notes: z.string().trim().max(1000).nullable().optional(),
  idempotencyKey: financeIdempotencyKey,
}).superRefine((data, ctx) => {
  if (data.customerId && data.supplierId) {
    ctx.addIssue({ code: "custom", path: ["supplierId"],
      message: "título é de cliente ou de fornecedor, não dos dois" });
  }
});
export type FinanceEntryInput = z.infer<typeof financeEntrySchema>;

export const financeEntryUpdateSchema = z.object({
  description: z.string().trim().min(1).max(200).optional(),
  categoryId: optUuid,
  customerId: optUuid,
  supplierId: optUuid,
  counterpartyName: z.string().trim().min(1).max(160)
    .nullable().optional(),
  accrualDate: dateOnly.optional(),
  dueDate: dateOnly.optional(),
  amount: financeMoney.optional(),
  // Confirmar previsão de recorrência variável (true -> false).
  isEstimate: z.boolean().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});
export type FinanceEntryUpdateInput =
  z.infer<typeof financeEntryUpdateSchema>;

export const financeCancelEntrySchema = z.object({
  reason: z.string().trim().min(3).max(1000),
});
export type FinanceCancelEntryInput =
  z.infer<typeof financeCancelEntrySchema>;

export const financeSettlementSchema = z.object({
  accountId: uuid,
  direction: z.enum(["entrada", "saida"]),
  amount: financeMoney,
  settledAt: dateTime.optional(),
  method: z.enum(["pix", "dinheiro", "cartao_credito", "cartao_debito",
    "transferencia", "boleto", "outro"]).default("pix"),
  description: z.string().trim().min(1).max(200).nullable().optional(),
  categoryId: optUuid,
  customerId: optUuid,
  supplierId: optUuid,
  counterpartyName: z.string().trim().min(1).max(160)
    .nullable().optional(),
  externalReference: z.string().trim().min(1).max(120)
    .nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  allocations: z.array(z.object({
    entryId: uuid,
    amount: financeMoney,
  })).max(100).optional().default([]),
  idempotencyKey: financeIdempotencyKey,
}).superRefine((data, ctx) => {
  if (data.customerId && data.supplierId) {
    ctx.addIssue({ code: "custom", path: ["supplierId"],
      message: "baixa é de cliente ou de fornecedor, não dos dois" });
  }
});
export type FinanceSettlementInput =
  z.infer<typeof financeSettlementSchema>;

export const financeReverseSettlementSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
  // Ausente = estorna o restante inteiro da baixa.
  amount: financeMoney.optional(),
  settledAt: dateTime.optional(),
  idempotencyKey: financeIdempotencyKey,
});
export type FinanceReverseSettlementInput =
  z.infer<typeof financeReverseSettlementSchema>;

export const financeAllocateAdvanceSchema = z.object({
  entryId: uuid,
  amount: financeMoney,
});
export type FinanceAllocateAdvanceInput =
  z.infer<typeof financeAllocateAdvanceSchema>;

export const financeTransferSchema = z.object({
  fromAccountId: uuid,
  toAccountId: uuid,
  amount: financeMoney,
  transferredAt: dateTime.optional(),
  description: z.string().trim().min(1).max(200).nullable().optional(),
  idempotencyKey: financeIdempotencyKey,
}).superRefine((data, ctx) => {
  if (data.fromAccountId === data.toAccountId) {
    ctx.addIssue({ code: "custom", path: ["toAccountId"],
      message: "transferência exige contas diferentes" });
  }
});
export type FinanceTransferInput = z.infer<typeof financeTransferSchema>;

export const financeBackfillSchema = z.object({
  idempotencyKey: financeIdempotencyKey.optional(),
});
export type FinanceBackfillInput = z.infer<typeof financeBackfillSchema>;

// ---------- Financeiro etapa 3: parcelamento/recorrência/conciliação
export const financeInstallmentsSchema = z.object({
  count: z.number().int().min(2).max(360),
  firstDueDate: dateOnly,
  intervalMonths: z.number().int().min(1).max(12).optional()
    .default(1),
  dueDates: z.array(dateOnly).max(360).optional(),
  amounts: z.array(financeMoney).max(360).optional(),
  reason: z.string().trim().min(3).max(1000).optional(),
  idempotencyKey: financeIdempotencyKey,
});
export type FinanceInstallmentsInput =
  z.infer<typeof financeInstallmentsSchema>;

export const financeRecurringRuleSchema = z.object({
  kind: z.enum(["receber", "pagar"]),
  description: z.string().trim().min(1).max(200),
  categoryId: optUuid,
  customerId: optUuid,
  supplierId: optUuid,
  counterpartyName: z.string().trim().min(1).max(160)
    .nullable().optional(),
  amount: financeMoney.nullable().optional(),
  estimatedAmount: financeMoney.nullable().optional(),
  amountIsVariable: z.boolean().optional().default(false),
  frequency: z.enum(["semanal", "quinzenal", "mensal", "anual"])
    .default("mensal"),
  intervalCount: z.number().int().min(1).max(60).optional()
    .default(1),
  dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
  weekday: z.number().int().min(0).max(6).nullable().optional(),
  startsOn: dateOnly,
  endsOn: dateOnly.nullable().optional(),
  status: z.enum(["ativa", "pausada", "encerrada"]).optional(),
}).superRefine((data, ctx) => {
  if (data.customerId && data.supplierId) {
    ctx.addIssue({ code: "custom", path: ["supplierId"],
      message: "regra é de cliente ou de fornecedor, não dos dois" });
  }
  if (data.amountIsVariable && !data.estimatedAmount) {
    ctx.addIssue({ code: "custom", path: ["estimatedAmount"],
      message: "valor variável exige estimativa para a previsão" });
  }
  if (!data.amountIsVariable && !data.amount) {
    ctx.addIssue({ code: "custom", path: ["amount"],
      message: "valor fixo exige o valor da ocorrência" });
  }
  if (data.endsOn && data.endsOn < data.startsOn) {
    ctx.addIssue({ code: "custom", path: ["endsOn"],
      message: "fim da recorrência antes do início" });
  }
});
export type FinanceRecurringRuleInput =
  z.infer<typeof financeRecurringRuleSchema>;

export const financeRecurringGenerateSchema = z.object({
  ruleId: uuid.optional(),
  horizonDate: dateOnly.optional(),
});
export type FinanceRecurringGenerateInput =
  z.infer<typeof financeRecurringGenerateSchema>;

export const financeStatementImportSchema = z.object({
  accountId: uuid,
  format: z.enum(["ofx", "csv", "auto"]).default("auto"),
  fileName: z.string().trim().min(1).max(200).nullable().optional(),
  // Conteúdo textual do extrato; o arquivo em si não é guardado,
  // só o hash e as linhas conferidas (limite no domínio).
  content: z.string().min(1).max(2_100_000),
});
export type FinanceStatementImportInput =
  z.infer<typeof financeStatementImportSchema>;

export const financeReconcileMatchSchema = z.object({
  statementLineId: uuid,
  settlementId: uuid,
});
export type FinanceReconcileMatchInput =
  z.infer<typeof financeReconcileMatchSchema>;

export const financeReconcileUndoSchema = z.object({
  matchId: uuid,
  reason: z.string().trim().min(3).max(1000),
});
export type FinanceReconcileUndoInput =
  z.infer<typeof financeReconcileUndoSchema>;

export const financeStatementLineIgnoreSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
});
export type FinanceStatementLineIgnoreInput =
  z.infer<typeof financeStatementLineIgnoreSchema>;

export const financeStatementLineEntrySchema = z.object({
  categoryId: optUuid,
  description: z.string().trim().min(1).max(200).optional(),
  counterpartyName: z.string().trim().min(1).max(160)
    .nullable().optional(),
  method: z.enum(["pix", "dinheiro", "cartao_credito",
    "cartao_debito", "transferencia", "boleto", "outro"])
    .default("outro"),
  idempotencyKey: financeIdempotencyKey,
});
export type FinanceStatementLineEntryInput =
  z.infer<typeof financeStatementLineEntrySchema>;

// ---------- Financeiro etapa 4: relatórios/fechamento/migração antiga
export const financeReportQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
});
export type FinanceReportQuery =
  z.infer<typeof financeReportQuerySchema>;

export const financeClosePeriodSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  reason: z.string().trim().min(3).max(1000).nullable().optional(),
  idempotencyKey: financeIdempotencyKey,
});
export type FinanceClosePeriodInput =
  z.infer<typeof financeClosePeriodSchema>;

export const financeReopenPeriodSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
});
export type FinanceReopenPeriodInput =
  z.infer<typeof financeReopenPeriodSchema>;

/** Correção de baixa de período fechado: estorno no período aberto. */
export const financeCorrectionSchema = z.object({
  settlementId: uuid,
  reason: z.string().trim().min(3).max(1000),
  amount: financeMoney.optional(),
  settledAt: dateTime.optional(),
  idempotencyKey: financeIdempotencyKey,
});
export type FinanceCorrectionInput =
  z.infer<typeof financeCorrectionSchema>;

export const financeLegacyImportSchema = z.object({
  batchKey: z.string().trim().min(1).max(120).nullable().optional(),
  // transactions do sistema anterior, como vieram (aliases aceitos
  // no domínio); o staging preserva o payload original.
  transactions: z.array(z.record(z.string(), z.unknown()))
    .min(1).max(10000),
});
export type FinanceLegacyImportInput =
  z.infer<typeof financeLegacyImportSchema>;

export const financeLegacyMigrateSchema = z.object({
  accountId: optUuid,
  batchKey: z.string().trim().min(1).max(120).nullable().optional(),
});
export type FinanceLegacyMigrateInput =
  z.infer<typeof financeLegacyMigrateSchema>;

// ---------- Loja virtual (Fase 9, etapa 1; plano §2.1/§2.2/§2.6)
// TODOS os schemas novos são estritos: campo extra (preço, total,
// companyId, papel...) é recusado, não ignorado em silêncio —
// vale para a entrada do visitante e para a interna.
const storefrontMoney = z.number().min(0).max(1_000_000);
const storefrontText = (max: number) =>
  z.string().trim().max(max).nullable().optional()
    .transform((v) => (v === "" ? null : v));
const timeHHMM = z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/);
const dateOnlyStorefront = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/);

export const storefrontSettingsSchema = z.strictObject({
  slug: z.string().trim().min(3).max(63).optional(),
  isEnabled: z.boolean().optional(),
  displayName: storefrontText(120),
  description: storefrontText(2000),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  whatsapp: storefrontText(20),
  instagram: storefrontText(60),
  pickupAddress: storefrontText(500),
  minLeadTimeHours: z.number().int().min(0).max(8760).optional(),
  bookingHorizonDays: z.number().int().min(1).max(365).optional(),
  slotIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  maxOrdersPerSlot: z.number().int().min(1).max(10000)
    .nullable().optional(),
  depositPaymentDeadlineMinutes: z.number().int().min(5)
    .max(10080).optional(),
  acceptsPickup: z.boolean().optional(),
  acceptsDelivery: z.boolean().optional(),
  acceptsPayOnPickup: z.boolean().optional(),
  acceptsPayOnDelivery: z.boolean().optional(),
  acceptMadeToOrderWithoutCapacity: z.boolean().optional(),
  showLowStock: z.boolean().optional(),
  lowStockThreshold: z.number().int().min(1).max(10000).optional(),
  reviewsEnabled: z.boolean().optional(),
  reviewModerationRequired: z.boolean().optional(),
  termsText: storefrontText(10000),
  cancellationPolicyText: storefrontText(10000),
  // Pix vai para a tabela privada; null limpa o conjunto.
  pixKey: storefrontText(200),
  pixKeyType: z.enum(["cpf", "cnpj", "email", "telefone",
    "aleatoria"]).nullable().optional(),
  pixReceiverName: storefrontText(120),
  maxPayOnDeliveryAmount: storefrontMoney.nullable().optional(),
});
export type StorefrontSettingsInput =
  z.infer<typeof storefrontSettingsSchema>;

export const storefrontHourSchema = z.strictObject({
  weekday: z.number().int().min(0).max(6),
  opensAt: timeHHMM,
  closesAt: timeHHMM,
  allowsPickup: z.boolean().optional().default(true),
  allowsDelivery: z.boolean().optional().default(true),
  isActive: z.boolean().optional().default(true),
});
export type StorefrontHourInput = z.infer<typeof storefrontHourSchema>;

export const storefrontExceptionSchema = z.strictObject({
  exceptionDate: dateOnlyStorefront,
  kind: z.enum(["fechado", "horario_especial"]),
  opensAt: timeHHMM.nullable().optional(),
  closesAt: timeHHMM.nullable().optional(),
  allowsPickup: z.boolean().optional().default(true),
  allowsDelivery: z.boolean().optional().default(true),
  maxOrders: z.number().int().min(0).max(10000)
    .nullable().optional(),
  publicMessage: storefrontText(500),
  internalReason: storefrontText(1000),
  isActive: z.boolean().optional().default(true),
});
export type StorefrontExceptionInput =
  z.infer<typeof storefrontExceptionSchema>;

export const storefrontCepRangeSchema = z.strictObject({
  start: z.string().regex(/^[0-9]{8}$/),
  end: z.string().regex(/^[0-9]{8}$/),
});
export const storefrontZoneSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  neighborhoods: z.array(z.string().trim().min(1).max(120))
    .max(200).optional().default([]),
  cepRanges: z.array(storefrontCepRangeSchema).max(100)
    .optional().default([]),
  deliveryFee: storefrontMoney.optional().default(0),
  minOrderAmount: storefrontMoney.optional().default(0),
  freeShippingFrom: storefrontMoney.nullable().optional(),
  extraLeadTimeHours: z.number().int().min(0).max(8760)
    .optional().default(0),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(-9999).max(9999)
    .optional().default(0),
});
export type StorefrontZoneInput = z.infer<typeof storefrontZoneSchema>;

export const storefrontProductPublicationSchema = z.strictObject({
  isPublished: z.boolean(),
  isFeatured: z.boolean().optional().default(false),
  sortOrder: z.number().int().min(-9999).max(9999)
    .optional().default(0),
  displayTitle: storefrontText(180),
  displayDescription: storefrontText(3000),
  minQty: z.number().int().min(1).max(10000).optional().default(1),
  maxQty: z.number().int().min(1).max(10000).nullable().optional(),
  leadTimeHoursOverride: z.number().int().min(0).max(8760)
    .nullable().optional(),
});
export type StorefrontProductPublicationInput =
  z.infer<typeof storefrontProductPublicationSchema>;

export const storefrontVariantPublicationSchema = z.strictObject({
  isPublished: z.boolean(),
  sortOrder: z.number().int().min(-9999).max(9999)
    .optional().default(0),
  saleMode: z.enum(["pronta_entrega", "sob_encomenda"])
    .optional().default("sob_encomenda"),
  stockLocationId: optUuid,
  maxQty: z.number().int().min(1).max(10000).nullable().optional(),
  showLowStock: z.boolean().optional().default(true),
  lowStockThreshold: z.number().int().min(1).max(10000)
    .nullable().optional(),
});
export type StorefrontVariantPublicationInput =
  z.infer<typeof storefrontVariantPublicationSchema>;

export const storefrontAddonGroupSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: storefrontText(1000),
  minChoices: z.number().int().min(0).max(100).optional().default(0),
  maxChoices: z.number().int().min(1).max(100).optional().default(1),
  sortOrder: z.number().int().min(-9999).max(9999)
    .optional().default(0),
  isActive: z.boolean().optional().default(true),
});
export type StorefrontAddonGroupInput =
  z.infer<typeof storefrontAddonGroupSchema>;

export const storefrontAddonOptionSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: storefrontText(1000),
  price: storefrontMoney.optional().default(0),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(-9999).max(9999)
    .optional().default(0),
  linkedVariantId: optUuid,
  stockQtyPerUnit: z.number().positive().max(1_000_000)
    .optional().default(1),
});
export type StorefrontAddonOptionInput =
  z.infer<typeof storefrontAddonOptionSchema>;

export const storefrontProductAddonGroupsSchema = z.strictObject({
  groupIds: z.array(uuid).max(100),
});
export type StorefrontProductAddonGroupsInput =
  z.infer<typeof storefrontProductAddonGroupsSchema>;

// Entrada pública (visitante): só busca/filtro de catálogo nesta
// etapa. Qualquer outro parâmetro é recusado pela rota.
export const storefrontPublicCatalogQuerySchema = z.strictObject({
  q: z.string().trim().max(120).optional().default(""),
  categoria: z.string().trim().max(120).optional().default(""),
});
export type StorefrontPublicCatalogQuery =
  z.infer<typeof storefrontPublicCatalogQuerySchema>;

// ---------- Loja virtual (Fase 9, etapa 2; plano §2.3/§2.4/§3.3)
// Entrada do visitante é ESTRITA e só carrega IDs, quantidades,
// opções e observação curta: price/total/companyId/desconto
// enviados pelo navegador são recusados, nunca ignorados.
export const storefrontCartItemSchema = z.strictObject({
  variantId: uuid,
  flavorId: optUuid,
  quantity: z.number().int().min(1).max(10000),
  addonOptionIds: z.array(uuid).max(100).optional().default([]),
  note: z.string().trim().max(200).nullable().optional()
    .transform((v) => (v === "" ? null : v)),
});
export type StorefrontCartItemInput =
  z.infer<typeof storefrontCartItemSchema>;

export const storefrontQuoteSchema = z.strictObject({
  items: z.array(storefrontCartItemSchema).min(1).max(50),
  fulfillment: z.enum(["retirada", "entrega"]),
  // Só bairro/CEP para resolver a zona; endereço completo é do
  // checkout e precisa cair na mesma zona/taxa da cotação.
  neighborhood: z.string().trim().max(120).nullable().optional(),
  cep: z.string().trim().max(10).nullable().optional(),
  couponCode: z.string().trim().max(40).nullable().optional(),
  // WhatsApp opcional na cotação: exigido só para validar cupom
  // com limite por cliente/primeira compra antes do checkout.
  whatsapp: z.string().trim().max(30).nullable().optional(),
  windowStartAt: z.string().datetime({ offset: true }),
});
export type StorefrontQuoteInput =
  z.infer<typeof storefrontQuoteSchema>;

export const storefrontWindowsQuerySchema = z.strictObject({
  fulfillment: z.enum(["retirada", "entrega"]),
  // Carrinho opcional (JSON codificado) para antecedência/
  // capacidade dos itens sob encomenda; sem ele, só horários.
  items: z.string().max(20000).optional(),
  neighborhood: z.string().trim().max(120).optional().default(""),
  cep: z.string().trim().max(10).optional().default(""),
});
export type StorefrontWindowsQuery =
  z.infer<typeof storefrontWindowsQuerySchema>;

export const storefrontCheckoutSchema = z.strictObject({
  quoteToken: z.string().trim().min(16).max(200),
  idempotencyKey: z.string().trim().min(16).max(200),
  paymentMethod: z.enum(["pix_manual", "na_retirada", "na_entrega"]),
  customer: z.strictObject({
    name: z.string().trim().min(2).max(160),
    whatsapp: z.string().trim().min(8).max(30),
  }),
  address: z.strictObject({
    zipCode: z.string().trim().max(10).nullable().optional(),
    street: z.string().trim().min(1).max(200),
    number: z.string().trim().min(1).max(20),
    complement: z.string().trim().max(120).nullable().optional(),
    district: z.string().trim().min(1).max(120),
    city: z.string().trim().min(1).max(120),
    state: z.string().trim().length(2)
      .transform((v) => v.toUpperCase()),
    reference: z.string().trim().max(200).nullable().optional(),
  }).nullable().optional(),
  // Ciência de privacidade obrigatória; marketing é opt-in
  // separado e nasce desmarcado (false quando não enviado).
  privacyAck: z.literal(true),
  marketingConsent: z.boolean().optional().default(false),
  saveAddress: z.boolean().optional().default(false),
  shareOrigin: z.string().trim().max(60).nullable().optional(),
  // Campo-armadilha anti-robô (etapa 4): invisível na tela;
  // humano deixa vazio. Preenchido = recusa genérica.
  website: z.string().max(200).nullable().optional(),
});
export type StorefrontCheckoutInput =
  z.infer<typeof storefrontCheckoutSchema>;

// Cupom interno (owner/admin). Valor em R$ ou % conforme o tipo;
// o repositório converte para centavos e valida o conjunto.
export const storefrontCouponSchema = z.strictObject({
  code: z.string().trim().min(3).max(40),
  couponType: z.enum(["percentual", "valor_fixo", "frete_gratis"]),
  value: z.number().min(0).max(1_000_000).optional().default(0),
  maxDiscountAmount: storefrontMoney.nullable().optional(),
  minSubtotalAmount: storefrontMoney.optional().default(0),
  scopeType: z.enum(["tudo", "categoria", "produto", "variacao"])
    .optional().default("tudo"),
  scopeCategoryId: optUuid,
  scopeProductId: optUuid,
  scopeVariantId: optUuid,
  startsAt: z.string().datetime({ offset: true })
    .nullable().optional(),
  endsAt: z.string().datetime({ offset: true })
    .nullable().optional(),
  maxUsesTotal: z.number().int().min(1).max(1000000)
    .nullable().optional(),
  maxUsesPerCustomer: z.number().int().min(1).max(1000000)
    .nullable().optional(),
  firstPurchaseOnly: z.boolean().optional().default(false),
  restoreUseOnCancel: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
});
export type StorefrontCouponInput =
  z.infer<typeof storefrontCouponSchema>;

// ---------- Loja virtual (Fase 9, etapa 3; plano §3.4/§3.5)
// Cliente pelo token: declaração, cancelamento antes da
// confirmação. Estrito como o resto da entrada pública — valor,
// estado ou empresa enviados pelo navegador são recusados.
export const storefrontDeclarePaymentSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(200),
});
export type StorefrontDeclarePaymentInput =
  z.infer<typeof storefrontDeclarePaymentSchema>;

export const storefrontCustomerCancelSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(200),
  reason: z.string().trim().max(500).nullable().optional(),
});
export type StorefrontCustomerCancelInput =
  z.infer<typeof storefrontCustomerCancelSchema>;

// Equipe (member+): verificar/recusar/prorrogar/cancelar/expirar.
// Verificação registra o sinal pelo fluxo existente — o valor é
// o sinal congelado do pedido, nunca informado aqui.
export const storefrontVerifyPaymentSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(200),
  externalReference: z.string().trim().min(1).max(120)
    .nullable().optional(),
  paidAt: z.string().datetime({ offset: true })
    .nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
});
export type StorefrontVerifyPaymentInput =
  z.infer<typeof storefrontVerifyPaymentSchema>;

export const storefrontRejectProofSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(200),
  reason: z.string().trim().min(1).max(1000),
  // Regra explícita: sem cancelar, devolve o prazo restante
  // (piso de 30 min); cancelando, libera estoque/janela/cupom.
  cancelOrder: z.boolean().optional().default(false),
});
export type StorefrontRejectProofInput =
  z.infer<typeof storefrontRejectProofSchema>;

export const storefrontExtendDeadlineSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(200),
  minutes: z.number().int().min(5).max(10080),
  reason: z.string().trim().min(1).max(1000),
});
export type StorefrontExtendDeadlineInput =
  z.infer<typeof storefrontExtendDeadlineSchema>;

export const storefrontInternalCancelSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(200),
  reason: z.string().trim().min(1).max(1000),
  cancellationReasonCode: z.enum(["cliente_desistiu",
    "sem_resposta", "erro_cadastro", "sem_estoque",
    "data_inviavel", "outro", "cliente_loja"])
    .optional().default("outro"),
  // Acerto pós-confirmação (owner/admin): reembolso, retenção ou
  // crédito pelo fluxo existente de pagamentos, com motivo.
  settlement: z.strictObject({
    kind: z.enum(["reembolso", "retencao", "credito"]),
    amount: z.number().positive().max(1_000_000),
    reason: z.string().trim().min(1).max(1000),
    externalReference: z.string().trim().min(1).max(120)
      .nullable().optional(),
  }).nullable().optional(),
  // Disposição de produção: observação registrada; a disposição
  // em si segue o fluxo da Fase 6 (pendente até registrar lá).
  productionDispositionNote: z.string().trim().max(1000)
    .nullable().optional(),
});
export type StorefrontInternalCancelInput =
  z.infer<typeof storefrontInternalCancelSchema>;

export const storefrontShareQuerySchema = z.strictObject({
  produto: z.string().trim().max(120).optional().default(""),
});
export type StorefrontShareQuery =
  z.infer<typeof storefrontShareQuerySchema>;

// ---------- Loja virtual (Fase 9, etapa 4; plano §2.5/§3.5)
// Avaliação do cliente pelo token: nota, texto opcional e produto
// opcional (item do próprio pedido). Nome de exibição, estado e
// média são do servidor — campo extra é recusado.
export const storefrontReviewSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(220),
  rating: z.number().int().min(1).max(5),
  text: z.string().trim().max(2000).nullable().optional()
    .transform((v) => (v === "" ? null : v)),
  productId: optUuid,
  // Campo-armadilha anti-robô, como no checkout.
  website: z.string().max(200).nullable().optional(),
});
export type StorefrontReviewInput =
  z.infer<typeof storefrontReviewSchema>;

// Moderação interna (member+): aprovar/recusar/ocultar com motivo
// obrigatório para recusar/ocultar; resposta da loja opcional.
export const storefrontReviewModerationSchema = z.strictObject({
  action: z.enum(["aprovar", "recusar", "ocultar"]),
  reason: z.string().trim().max(1000).nullable().optional()
    .transform((v) => (v === "" ? null : v)),
});
export type StorefrontReviewModerationInput =
  z.infer<typeof storefrontReviewModerationSchema>;

export const storefrontReviewReplySchema = z.strictObject({
  reply: z.string().trim().min(1).max(2000),
});
export type StorefrontReviewReplyInput =
  z.infer<typeof storefrontReviewReplySchema>;

// ---------- Assistente de IA (Fase 10, etapa 1; plano fase10 §2.1) ----------
// Schema estrito em toda rota do assistente: o cliente não manda
// modelo, cota, empresa, usuário nem papel — campo extra é erro
// de validação, não silêncio. Empresa/usuário/papel vêm só do
// contexto do servidor.
export const aiSettingsSchema = z.strictObject({
  isEnabled: z.boolean().optional(),
  testMode: z.boolean().optional(),
  monthlyCallQuota: z.number().int().min(0).max(100000).optional(),
  monthlyTokenQuota: z.number().int().min(0).max(100000000).optional(),
  maxQuestionChars: z.number().int().min(100).max(10000).optional(),
  maxMessagesPerConversation:
    z.number().int().min(2).max(1000).optional(),
  maxTokensPerCall: z.number().int().min(100).max(32000).optional(),
  historyRetentionDays: z.number().int().min(1).max(3650).optional(),
}).refine((data) => Object.keys(data).length > 0, {
  message: "nenhum campo de configuração enviado",
});
export type AiSettingsInput = z.infer<typeof aiSettingsSchema>;

export const aiConversationCreateSchema = z.strictObject({
  title: z.string().trim().min(1).max(160).optional(),
});
export type AiConversationCreateInput =
  z.infer<typeof aiConversationCreateSchema>;

// Pergunta com teto absoluto aqui (10000) e teto da empresa no
// repositório (maxQuestionChars). A chave de idempotência é do
// cliente por tentativa de envio; retry com a mesma chave e o
// mesmo conteúdo devolve a resposta original sem cobrar de novo.
export const aiMessageCreateSchema = z.strictObject({
  question: z.string().trim().min(1).max(10000),
  idempotencyKey: z.string().trim().min(8).max(200),
  conversationId: optUuid,
});
export type AiMessageCreateInput =
  z.infer<typeof aiMessageCreateSchema>;

// Rascunhos do assistente (Fase 10, etapa 3): schema estrito
// por rota; campos aceitos por tipo são conferidos de novo no
// domínio (validateAiDraftGenerateInput). O cliente nunca
// manda conteúdo gerado, valor, empresa, usuário nem papel —
// o rascunho nasce da fonte real no servidor.
export const aiDraftGenerateSchema = z.strictObject({
  kind: z.enum([
    "texto_cliente", "descricao", "preco", "compras",
    "resposta_avaliacao",
  ]),
  idempotencyKey: z.string().trim().min(8).max(200),
  conversationId: optUuid,
  clienteId: optUuid,
  encomendaId: optUuid,
  objetivo: z.enum([
    "cobranca_gentil", "confirmacao", "aniversario",
  ]).optional(),
  produtoId: optUuid,
  loja: z.boolean().optional(),
  variacaoId: optUuid,
  markupPct: z.number().min(0).max(500).nullable().optional(),
  avaliacaoId: optUuid,
  limite: z.number().int().min(1).max(50).optional(),
});
export type AiDraftGenerateInputSchema =
  z.infer<typeof aiDraftGenerateSchema>;

export const aiDraftEditSchema = z.strictObject({
  title: z.string().trim().min(1).max(160).optional(),
  content: z.string().trim().min(1).max(10000).optional(),
}).refine((data) => Object.keys(data).length > 0, {
  message: "nenhum campo de edição enviado",
});
export type AiDraftEditInput = z.infer<typeof aiDraftEditSchema>;

// Aprovar e aplicar exige confirmação explícita da pessoa; a
// aplicação passa pelo fluxo existente da área.
export const aiDraftApplySchema = z.strictObject({
  confirm: z.literal(true, {
    message:
      "confirme explicitamente a aprovação (confirm: true)",
  }),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});
export type AiDraftApplyInput = z.infer<typeof aiDraftApplySchema>;
