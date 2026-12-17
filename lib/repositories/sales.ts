/**
 * Repositório de orçamentos/encomendas (Fase 5, etapa 2; plano §2.3–
 * §2.5, §2.9, §3.1–§3.3, §3.6, §4 etapa 2).
 *
 * - Documento único: aprovar converte o mesmo registro em encomenda
 *   (número próprio, número do orçamento preservado), de forma
 *   idempotente — retry devolve a encomenda já convertida.
 * - Preço, cliente, endereço, condições e configuração são snapshot
 *   congelado na emissão/pedido rápido; catálogo mudar depois não muda
 *   o documento. Totais são calculados aqui, em centavos.
 * - Toda transição exige papel, respeita a máquina de status (também
 *   no trigger), versão esperada (concorrência otimista) e grava evento
 *   imutável + auditoria na mesma transação.
 * - Pagamentos (etapa 3) são lançamentos imutáveis em
 *   sales_order_payments (lib/repositories/sales-payments.ts): saldo,
 *   sinal pendente e payment_status aqui são derivados deles em
 *   centavos. Confirmar é pelo sinal real pago, por sinal zero
 *   confirmado explicitamente ou por dispensa de owner/admin com
 *   motivo. Estoque (etapa 4): confirmar congela a necessidade e
 *   reserva FEFO na mesma transação (falta explícita, parcial só
 *   autorizado), cancelar libera, pronto baixa insumos e entregue
 *   baixa revenda/produto acabado — ver sales-stock.ts.
 * - Produção (Fase 6, etapas 1–2): confirmar gera as demandas por
 *   item na mesma transação (uma única vez por item/revisão, retry
 *   sem duplicar); editar reconcilia, cancelar/aguardar sinal
 *   cancela a demanda não iniciada e suas alocações. O `pronto`
 *   deixou de ser marco manual: exige demandas obrigatórias
 *   concluídas com quantidade boa suficiente (gate da etapa 2) e
 *   continua baixando os insumos reservados uma única vez. Sem
 *   segunda reserva — ver production.ts/production-orders.ts.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  DEFAULT_SALES_SETTINGS, formatPhoneBR, maskDocument,
  type SalesSettings,
} from "@/lib/domain/customers";
import {
  ACTION_TARGET, canTransition, documentNumberLabel, isOverdue,
  isQuoteExpired, quoteValidUntil, yearInTimezone,
  type SalesAction, type SalesStatus,
} from "@/lib/domain/sales";
import {
  SalesTotalsError, centsToNumeric, computeDepositRequiredCents,
  computeSalesTotals, fromCents, toCents,
} from "@/lib/domain/sales-totals";
import {
  computePaymentTotals, summarizePayments, type PaymentTotals,
} from "@/lib/domain/sales-payments";
import { formatBrl } from "@/lib/domain/sales-messages";
import {
  ApiError, type SalesOrderInput, type SalesOrderItemInput,
  type SalesOrderLimitedEditInput, type SalesTransitionInput,
} from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  capsOf, readSource, rereadRowTx,
} from "@/lib/repositories/permissions";
import {
  resolveOrderNotificationsTx, upsertNotificationTx,
} from "@/lib/repositories/notifications-core";
import {
  consumeOrderStockTx, currentRequirementsTx,
  previewOrderStockShortagesTx, releaseOrderStockTx,
  reserveOrderStockTx, shapeRequirement, stockWarningsForItems,
  supersedeRequirementsTx,
} from "@/lib/repositories/sales-stock";
import {
  assertProductionReadyGateTx, syncProductionDemandsTx,
} from "@/lib/repositories/production";
import {
  integrateOrderCancelledTx, integrateOrderConfirmedTx,
  integrateOrderDeliveredTx, orderFinanceSummaryTx,
  syncOrderTitleTx,
} from "@/lib/repositories/finance-integrations";

export {
  resolveOrderNotificationsTx, upsertNotificationTx,
} from "@/lib/repositories/notifications-core";

export interface SalesOpts {
  now?: Date;
  /**
   * Somente leitura (assistente de IA, Fase 10 etapa 2): não
   * expira orçamentos nem sincroniza notificações na leitura.
   * As telas seguem sem a flag, com o comportamento de hoje.
   */
  readOnly?: boolean;
}
const nowOf = (opts?: SalesOpts) => opts?.now ?? new Date();
const isAdmin = (role: string) => ["owner", "admin"].includes(role);
const iso = (v: any) => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : String(v));

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) =>
    `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
const payloadHash = (value: unknown) =>
  createHash("sha256").update(stableStringify(value)).digest("hex");

export function mapSalesDbError(e: unknown): never {
  if (e instanceof SalesTotalsError) {
    throw new ApiError(400, e.code, e.message);
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/transicao_invalida/.test(msg)) {
    throw new ApiError(409, "transicao_invalida",
      "Transição de status não permitida a partir do estado atual.");
  }
  if (/versao_desatualizada/.test(msg)) {
    throw new ApiError(409, "versao_desatualizada",
      "O documento mudou desde a leitura. Recarregue e tente de novo.");
  }
  if (/numero_documento_imutavel/.test(msg)) {
    throw new ApiError(409, "numero_documento_imutavel",
      "Número de documento já emitido não muda.");
  }
  if (/documento_nao_editavel/.test(msg)) {
    throw new ApiError(409, "documento_nao_editavel",
      "Itens deste documento não podem mais ser alterados.");
  }
  if (/item_pai_invalido/.test(msg)) {
    throw new ApiError(400, "item_pai_invalido",
      "Adicional precisa apontar para item do mesmo documento.");
  }
  if (/pagamento_maior_que_saldo/.test(msg)) {
    throw new ApiError(409, "pagamento_maior_que_saldo",
      "Pagamento maior que o saldo da encomenda. Para registrar "
      + "excedente, use crédito do cliente (owner/admin, com motivo).");
  }
  if (/pagamento_encomenda_cancelada/.test(msg)) {
    throw new ApiError(409, "pagamento_encomenda_cancelada",
      "Encomenda cancelada não recebe pagamento; só reembolso, "
      + "retenção, crédito ou estorno.");
  }
  if (/pagamento_documento_invalido/.test(msg)) {
    throw new ApiError(409, "pagamento_documento_invalido",
      "Pagamento só existe em encomenda, não em orçamento.");
  }
  if (/reembolso_maior_que_pago|retencao_maior_que_pendente/.test(msg)) {
    throw new ApiError(409, "valor_maior_que_pendente",
      "Valor maior que o pago líquido pendente de devolução/acerto.");
  }
  if (/estorno_maior_que_original|estorno_maior_que_pago/.test(msg)) {
    throw new ApiError(409, "estorno_invalido",
      "Estorno maior que o lançamento original ou que o pago líquido.");
  }
  if (/estorno_vinculo_invalido|reembolso_vinculo_invalido/.test(msg)) {
    throw new ApiError(400, "vinculo_pagamento_invalido",
      "Lançamento original inválido para esta encomenda.");
  }
  if (/retencao_credito_exige_cancelamento/.test(msg)) {
    throw new ApiError(409, "retencao_credito_exige_cancelamento",
      "Retenção/crédito de acerto só existe em encomenda cancelada.");
  }
  if (/comprovante_invalido/.test(msg)) {
    throw new ApiError(400, "comprovante_invalido",
      "Comprovante precisa ser anexo desta encomenda, não excluído.");
  }
  if (/recebedor_invalido/.test(msg)) {
    throw new ApiError(400, "recebedor_invalido",
      "Quem recebeu precisa ser membro da empresa.");
  }
  if (/sales_payments_external_ref_uq/.test(msg)) {
    throw new ApiError(409, "referencia_externa_duplicada",
      "Já existe pagamento com esta referência externa nesta "
      + "encomenda. Confira se não é o mesmo Pix lançado duas vezes.");
  }
  if (/sales_payments_idempotency_uq|customer_message_log.*idempotency/
    .test(msg)) {
    throw new ApiError(409, "chave_idempotencia_reutilizada",
      "Chave de idempotência já usada com outro conteúdo.");
  }
  if (/anexo_imutavel/.test(msg)) {
    throw new ApiError(409, "anexo_imutavel",
      "Anexo não muda de dono/conteúdo; só exclusão auditada.");
  }
  if (/mensagem_cliente_divergente|notificacao_cliente_divergente/
    .test(msg)) {
    throw new ApiError(400, "cliente_divergente",
      "Documento pertence a outro cliente.");
  }
  if (/requer_administrador/.test(msg)) {
    throw new ApiError(403, "requer_administrador",
      "Esta ação exige owner/admin.");
  }
  if (/periodo_fechado/.test(msg)) {
    throw new ApiError(409, "periodo_fechado",
      "Período financeiro fechado para esta data: corrija com "
      + "estorno no período aberto.");
  }
  if (/sales_orders_idempotency_uq|sales_order_events_idempotency_uq/
    .test(msg)) {
    throw new ApiError(409, "chave_idempotencia_reutilizada",
      "Chave de idempotência já usada com outro conteúdo.");
  }
  mapDbError(e);
}

// ------------------------------------------------------------ settings
export async function settingsTx(tx: Tx, ctx: Ctx): Promise<SalesSettings> {
  const row = (await tx.query(
    `select * from ${readSource(ctx, "company_sales_settings")} where company_id=$1`,
    [ctx.companyId])).rows[0] as any;
  if (!row) return { ...DEFAULT_SALES_SETTINGS };
  return {
    timezone: row.timezone,
    quoteValidityDays: Number(row.quote_validity_days),
    depositRequiredPct: Number(row.deposit_required_pct),
    depositMinAmount: Number(row.deposit_min_amount),
    defaultDeliveryFee: Number(row.default_delivery_fee),
    discountLimitPct: Number(row.discount_limit_pct),
    allowConfirmWithShortage: row.allow_confirm_with_shortage,
    allowDeliveryWithBalance: row.allow_delivery_with_balance,
    quoteTerms: row.quote_terms ?? null,
    cancellationTerms: row.cancellation_terms ?? null,
    messageTemplates: row.message_templates ?? {},
    quoteExpiringNoticeDays: Number(row.quote_expiring_notice_days ?? 2),
    birthdayNoticeDays: Number(row.birthday_notice_days ?? 7),
  };
}

function settingsSnapshot(s: SalesSettings) {
  return {
    timezone: s.timezone, quoteValidityDays: s.quoteValidityDays,
    depositRequiredPct: s.depositRequiredPct,
    depositMinAmount: s.depositMinAmount,
    defaultDeliveryFee: s.defaultDeliveryFee,
    discountLimitPct: s.discountLimitPct,
    allowConfirmWithShortage: s.allowConfirmWithShortage,
    allowDeliveryWithBalance: s.allowDeliveryWithBalance,
    cancellationTerms: s.cancellationTerms,
  };
}

// ------------------------------------------------------------- cliente
async function resolveCustomerTx(
  tx: Tx, ctx: Ctx, customerId: string,
  opts: { blockAnonymized: boolean },
) {
  const customer = (await tx.query(
    `select * from public.customers_operational
     where company_id=$1 and id=$2 and deleted_at is null`,
    [ctx.companyId, customerId])).rows[0] as any;
  if (!customer) {
    throw new ApiError(404, "cliente_nao_encontrado",
      "Cliente não encontrado nesta empresa.");
  }
  if (customer.status === "bloqueado") {
    throw new ApiError(409, "cliente_bloqueado",
      "Cliente bloqueado não recebe novo orçamento/encomenda.");
  }
  if (opts.blockAnonymized && customer.anonymized_at) {
    throw new ApiError(409, "cliente_anonimizado",
      "Cliente anonimizado não recebe novo documento.");
  }
  const contact = (await tx.query(
    `select * from public.customer_contacts_operational
     where company_id=$1 and customer_id=$2 and deleted_at is null
     order by is_primary desc, created_at limit 1`,
    [ctx.companyId, customerId])).rows[0] as any;
  return { customer, contact: contact ?? null };
}

function customerSnapshot(customer: any, contact: any) {
  return {
    customerId: customer.id,
    name: customer.name,
    legalName: customer.legal_name ?? null,
    documentMasked: maskDocument(customer.document),
    contactKind: contact?.kind ?? null,
    contactValue: contact
      ? (contact.kind === "email"
        ? contact.normalized_value
        : formatPhoneBR(contact.normalized_value))
      : null,
    contactNormalized: contact?.normalized_value ?? null,
    canMessage: contact?.can_message ?? null,
  };
}

async function resolveAddressTx(
  tx: Tx, ctx: Ctx, customerId: string,
  input: SalesOrderInput,
): Promise<{ addressId: string | null; snapshot: any | null }> {
  if (input.fulfillment !== "entrega") {
    return { addressId: null, snapshot: null };
  }
  if (input.deliveryAddress
    && Object.values(input.deliveryAddress).some((v) => v?.trim())) {
    const a = input.deliveryAddress;
    return {
      addressId: input.customerAddressId ?? null,
      snapshot: {
        label: a.label?.trim() || null,
        zipCode: a.zipCode?.replace(/\D/g, "") || null,
        street: a.street?.trim() || null,
        number: a.number?.trim() || null,
        complement: a.complement?.trim() || null,
        district: a.district?.trim() || null,
        city: a.city?.trim() || null,
        state: a.state?.trim().toUpperCase() || null,
        reference: a.reference?.trim() || null,
      },
    };
  }
  const row = (await tx.query(
    `select * from public.customer_addresses_operational
     where company_id=$1 and customer_id=$2 and deleted_at is null
       and ($3::uuid is null or id=$3)
     order by is_default desc, created_at limit 1`,
    [ctx.companyId, customerId, input.customerAddressId ?? null],
  )).rows[0] as any;
  if (input.customerAddressId && !row) {
    throw new ApiError(400, "endereco_invalido",
      "Endereço não pertence a este cliente nesta empresa.");
  }
  if (!row) return { addressId: null, snapshot: null };
  return {
    addressId: row.id,
    snapshot: {
      label: row.label, zipCode: row.zip_code ?? null,
      street: row.street ?? null, number: row.number ?? null,
      complement: row.complement ?? null, district: row.district ?? null,
      city: row.city ?? null, state: row.state ?? null,
      reference: row.reference ?? null,
    },
  };
}

// --------------------------------------------------------------- itens
interface ResolvedItem {
  input: SalesOrderItemInput;
  sortOrder: number;
  productId: string | null;
  productVariantId: string | null;
  flavorId: string | null;
  recipeId: string | null;
  recipeVersionId: string | null;
  stockItemId: string | null;
  nameSnapshot: string;
  variantNameSnapshot: string | null;
  flavorNameSnapshot: string | null;
  sizeLabelSnapshot: string | null;
  skuSnapshot: string | null;
  descriptionSnapshot: string | null;
  // Categoria do produto no momento da venda (Fase 8, migração 028):
  // gravada só na inserção do item, com source 'venda'.
  categoryIdSnapshot: string | null;
  categoryNameSnapshot: string | null;
  unitPriceCents: number | null;
  priceSource: string;
  manualPriceReason: string | null;
  recipeScaleFactor: number | null;
  recipeYieldQty: number | null;
  variantYieldQty: number | null;
  stockConsumptionMode: string;
}

async function resolveItemsTx(
  tx: Tx, ctx: Ctx, inputs: SalesOrderItemInput[], role: string,
  opts: {
    existingById: Map<string, any>;
    keepExistingPrices: boolean;
    privilegesPreApproved?: boolean;
  },
): Promise<ResolvedItem[]> {
  const resolved: ResolvedItem[] = [];
  for (const [index, input] of inputs.entries()) {
    const base: ResolvedItem = {
      input, sortOrder: index, productId: null, productVariantId: null,
      flavorId: null, recipeId: null, recipeVersionId: null,
      stockItemId: null, nameSnapshot: input.name?.trim() ?? "",
      variantNameSnapshot: null, flavorNameSnapshot: null,
      sizeLabelSnapshot: null, skuSnapshot: null,
      descriptionSnapshot: input.description?.trim()
        || input.name?.trim() || null,
      categoryIdSnapshot: null, categoryNameSnapshot: null,
      unitPriceCents: null, priceSource: "manual",
      manualPriceReason: input.manualPriceReason?.trim() || null,
      recipeScaleFactor: null, recipeYieldQty: null,
      variantYieldQty: null,
      stockConsumptionMode: "sem_controle",
    };

    if (!input.productVariantId) {
      // Personalizado ou adicional em texto livre: preço informado.
      if (input.unitPrice === null || input.unitPrice === undefined) {
        throw new ApiError(400, "item_sem_preco",
          "Item personalizado/adicional em texto livre exige preço.");
      }
      base.unitPriceCents = toCents(input.unitPrice);
      resolved.push(base);
      continue;
    }

    const variant = (await tx.query(
      `select v.*, p.name as product_name, p.product_type,
         p.status as product_status, f.name as variant_flavor_name,
         p.category_id as product_category_id,
         cat.name as product_category_name
       from public.product_variants_operational v
       join public.products p
         on p.company_id=v.company_id and p.id=v.product_id
       left join public.flavors f
         on f.company_id=v.company_id and f.id=v.flavor_id
       left join public.categories cat
         on cat.company_id=p.company_id and cat.id=p.category_id
       where v.company_id=$1 and v.id=$2 and v.deleted_at is null
         and p.deleted_at is null`,
      [ctx.companyId, input.productVariantId])).rows[0] as any;
    if (!variant) {
      throw new ApiError(400, "variacao_invalida",
        "Variação não encontrada nesta empresa.");
    }
    base.productId = variant.product_id;
    base.productVariantId = variant.id;
    base.variantYieldQty = variant.yield_qty === null
      ? null : Number(variant.yield_qty);
    base.nameSnapshot = variant.product_name;
    base.variantNameSnapshot = variant.name;
    base.sizeLabelSnapshot = variant.size_label ?? null;
    base.skuSnapshot = variant.sku ?? null;
    base.descriptionSnapshot = input.description?.trim() || null;
    // Snapshot de categoria da venda (Fase 8): produto sem categoria
    // fica sem snapshot, nunca com categoria inventada.
    base.categoryIdSnapshot = variant.product_category_id ?? null;
    base.categoryNameSnapshot = variant.product_category_id
      ? (variant.product_category_name ?? null) : null;

    // Sabor: o da variação, ou um sabor do produto escolhido no item.
    let flavorId: string | null = variant.flavor_id ?? null;
    let flavorName: string | null = variant.variant_flavor_name ?? null;
    if (input.flavorId && input.flavorId !== flavorId) {
      const flavor = (await tx.query(
        `select f.id, f.name from public.product_flavors pf
         join public.flavors f
           on f.company_id=pf.company_id and f.id=pf.flavor_id
         where pf.company_id=$1 and pf.product_id=$2 and pf.flavor_id=$3
           and f.deleted_at is null`,
        [ctx.companyId, variant.product_id, input.flavorId],
      )).rows[0] as any;
      if (!flavor) {
        throw new ApiError(400, "sabor_invalido",
          "Sabor não pertence a este produto.");
      }
      flavorId = flavor.id;
      flavorName = flavor.name;
    }
    base.flavorId = flavorId;
    base.flavorNameSnapshot = flavorName;

    // Ficha técnica e estoque: vínculo congelado para a etapa 4.
    const link = (await tx.query(
      `select * from public.product_variant_recipes
       where company_id=$1 and product_variant_id=$2 and deleted_at is null
       order by is_primary desc, created_at limit 1`,
      [ctx.companyId, variant.id])).rows[0] as any;
    if (link) {
      let versionId: string | null = link.recipe_version_id ?? null;
      let yieldQty: number | null = null;
      if (versionId) {
        const v = (await tx.query(
          `select yield_qty from public.recipe_versions_operational
           where company_id=$1 and id=$2`,
          [ctx.companyId, versionId])).rows[0] as any;
        yieldQty = v ? Number(v.yield_qty) : null;
      } else {
        const v = (await tx.query(
          `select id, yield_qty from public.recipe_versions_operational
           where company_id=$1 and recipe_id=$2 and status='publicada'
           order by version_number desc limit 1`,
          [ctx.companyId, link.recipe_id])).rows[0] as any;
        versionId = v?.id ?? null;
        yieldQty = v ? Number(v.yield_qty) : null;
      }
      base.recipeId = link.recipe_id;
      base.recipeVersionId = versionId;
      base.recipeScaleFactor = Number(link.scale_factor);
      base.recipeYieldQty = yieldQty;
    }
    const stockItem = (await tx.query(
      `select id, item_kind, track_stock from public.stock_items
       where company_id=$1 and product_variant_id=$2
         and deleted_at is null`,
      [ctx.companyId, variant.id])).rows[0] as any;
    base.stockItemId = stockItem?.id ?? null;
    base.stockConsumptionMode =
      variant.product_type === "revenda"
        ? (stockItem?.track_stock ? "revenda" : "sem_controle")
        : base.recipeId && base.recipeVersionId
          ? "insumos"
          : stockItem?.track_stock
            && stockItem.item_kind === "produto_acabado"
            ? "produto_acabado"
            : "sem_controle";

    // Preço: congelado do documento, manual justificado ou catálogo.
    const catalogCents = variant.price_override === null
      ? null : toCents(String(variant.price_override));
    const existing = input.id ? opts.existingById.get(input.id) : null;
    const wantsFrozen = input.priceSource === "orcamento"
      || (opts.keepExistingPrices
        && (input.unitPrice === null || input.unitPrice === undefined)
        && existing);
    if (wantsFrozen) {
      if (!existing || existing.product_variant_id !== variant.id) {
        throw new ApiError(400, "preco_orcamento_invalido",
          "Preço congelado exige o item existente deste documento.");
      }
      base.unitPriceCents = existing.unit_price === null
        ? null : toCents(String(existing.unit_price));
      base.priceSource = "orcamento";
      base.manualPriceReason = existing.manual_price_reason ?? null;
    } else if (input.unitPrice !== null
      && input.unitPrice !== undefined
      && (input.priceSource === "manual"
        || catalogCents === null
        || toCents(input.unitPrice) !== catalogCents)) {
      // Preço manual sobre catálogo: owner/admin + motivo (plano §3.3).
      // Emitir rascunho cujo preço manual já foi justificado não exige
      // admin de novo; o motivo continua obrigatório.
      const alreadyJustified = existing
        && existing.unit_price !== null
        && toCents(String(existing.unit_price)) === toCents(input.unitPrice)
        && existing.manual_price_reason;
      if (!opts.privilegesPreApproved && !alreadyJustified) {
        requireAdmin(role);
      }
      if (!base.manualPriceReason) {
        throw new ApiError(400, "preco_manual_sem_motivo",
          "Preço manual exige justificativa.");
      }
      base.unitPriceCents = toCents(input.unitPrice);
      base.priceSource = "manual";
    } else {
      base.unitPriceCents = catalogCents;
      base.priceSource = "catalogo";
      base.manualPriceReason = null;
    }
    resolved.push(base);
  }
  return resolved;
}

// ------------------------------------------------------- montar documento
interface BuiltDocument {
  customer: any;
  contact: any;
  addressId: string | null;
  addressSnapshot: any | null;
  items: ResolvedItem[];
  totals: ReturnType<typeof computeSalesTotals>;
  deliveryFeeCents: number;
  depositRequiredCents: number;
  depositPctSnapshot: number | null;
  settings: SalesSettings;
}

async function buildDocumentTx(
  tx: Tx, ctx: Ctx, input: SalesOrderInput, role: string,
  opts: {
    existingById: Map<string, any>;
    keepExistingPrices: boolean;
    /** Padrões congelados do documento existente (edição/revisão). */
    frozen?: {
      depositPct: number | null;
      depositMinAmount: number;
      deliveryFeeCents: number;
      discountLimitPct: number;
    } | null;
    blockAnonymized: boolean;
    privilegesPreApproved?: boolean;
  },
): Promise<BuiltDocument> {
  const settings = await settingsTx(tx, ctx);
  const { customer, contact } = await resolveCustomerTx(
    tx, ctx, input.customerId,
    { blockAnonymized: opts.blockAnonymized });
  const { addressId, snapshot: addressSnapshot } =
    await resolveAddressTx(tx, ctx, input.customerId, input);
  const items = await resolveItemsTx(tx, ctx, input.items, role, opts);

  const deliveryFeeCents = input.fulfillment === "retirada"
    ? 0
    : input.deliveryFee !== null && input.deliveryFee !== undefined
      ? toCents(input.deliveryFee)
      : opts.frozen
        ? opts.frozen.deliveryFeeCents
        : toCents(settings.defaultDeliveryFee);

  const totals = computeSalesTotals(
    items.map((item) => ({
      quantity: item.input.quantity,
      unitPrice: item.unitPriceCents === null
        ? null : centsToNumeric(item.unitPriceCents),
      discountAmount: item.input.discountAmount ?? 0,
    })),
    {
      orderDiscountType: input.orderDiscountType,
      orderDiscountValue: input.orderDiscountValue,
      deliveryFee: centsToNumeric(deliveryFeeCents),
      fulfillment: input.fulfillment,
    });

  // Desconto acima do limite configurável: owner/admin + motivo.
  const discountLimitPct = opts.frozen?.discountLimitPct
    ?? settings.discountLimitPct;
  if (totals.totalDiscountPct > discountLimitPct
    && totals.totalDiscountPct > 0) {
    if (!opts.privilegesPreApproved) requireAdmin(role);
    if (!input.orderDiscountReason?.trim()) {
      throw new ApiError(400, "desconto_sem_motivo",
        `Desconto de ${totals.totalDiscountPct.toFixed(2)}% acima do `
        + `limite de ${discountLimitPct}% exige justificativa.`);
    }
  }

  const explicitDeposit = input.depositRequiredAmount ?? null;
  const depositPctSnapshot = explicitDeposit !== null
    ? null
    : input.depositRequiredPct ?? opts.frozen?.depositPct
      ?? settings.depositRequiredPct;
  const depositRequiredCents = computeDepositRequiredCents(
    totals.totalCents, {
      pct: depositPctSnapshot,
      minAmount: opts.frozen?.depositMinAmount
        ?? settings.depositMinAmount,
      explicitAmount: explicitDeposit,
    });

  return {
    customer, contact, addressId, addressSnapshot, items, totals,
    deliveryFeeCents, depositRequiredCents, depositPctSnapshot,
    settings,
  };
}

function requireEmittable(built: BuiltDocument, input: SalesOrderInput) {
  if (built.totals.hasUnpricedItems) {
    throw new ApiError(409, "item_sem_preco",
      "Há item de catálogo sem preço vigente. Informe preço manual "
      + "(owner/admin, com justificativa) antes de emitir/converter.");
  }
  if (input.fulfillment === "entrega" && !built.addressSnapshot) {
    throw new ApiError(400, "endereco_entrega_obrigatorio",
      "Entrega exige endereço do cliente ou endereço informado.");
  }
}

// ------------------------------------------------------------ persistência
async function nextNumberTx(
  tx: Tx, ctx: Ctx, kind: "orcamento" | "encomenda", year: number,
): Promise<number> {
  // Numeração pela função definer (Etapa 1): contador não é
  // escrito direto pelo papel da aplicação.
  const row = (await tx.query(
    `select app.next_sales_document_number($1, $2, $3) as number`,
    [ctx.companyId, kind, year])).rows[0] as any;
  return Number(row.number);
}

export async function insertEventTx(
  tx: Tx, ctx: Ctx, orderId: string, eventType: string,
  fromStatus: string | null, toStatus: string | null,
  opts: { reason?: string | null; summary?: unknown;
    idempotencyKey?: string | null } = {},
) {
  await tx.query(
    `insert into public.sales_order_events(
       company_id, sales_order_id, event_type, from_status, to_status,
       actor_user_id, reason, summary, idempotency_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
    [ctx.companyId, orderId, eventType, fromStatus, toStatus, ctx.userId,
      opts.reason ?? null, JSON.stringify(opts.summary ?? {}),
      opts.idempotencyKey ?? null]);
}

export function orderSummary(row: any) {
  return {
    status: row.status, documentKind: row.document_kind,
    quoteNumber: row.quote_number, orderNumber: row.order_number,
    quoteRevision: row.quote_revision,
    totalAmount: Number(row.total_amount),
    depositRequiredAmount: Number(row.deposit_required_amount),
    validUntil: iso(row.valid_until),
  };
}


// ------------------------------------------------- pagamentos (etapa 3)
/**
 * Agregado de pagamentos por documento (lateral), nos mesmos termos do
 * domínio: bruto líquido de estorno, reembolsado líquido, acertos de
 * cancelamento e pago líquido — tudo derivado dos lançamentos.
 */
export const PAYMENT_AGG_LATERAL = `
  left join lateral (
    select
      coalesce(sum(case
        when p.kind in ('sinal','saldo','parcial') then p.amount
        when p.kind = 'estorno'
          and t.kind in ('sinal','saldo','parcial') then -p.amount
        else 0 end), 0) as pay_gross,
      coalesce(sum(case
        when p.kind = 'reembolso' then p.amount
        when p.kind = 'estorno' and t.kind = 'reembolso' then -p.amount
        else 0 end), 0) as pay_refunded,
      coalesce(sum(case when p.kind = 'estorno' then p.amount
        else 0 end), 0) as pay_reversed,
      coalesce(sum(case
        when p.kind in ('retencao','credito') then p.amount
        when p.kind = 'estorno'
          and t.kind in ('retencao','credito') then -p.amount
        else 0 end), 0) as pay_settlements,
      coalesce(sum(case
        when p.kind = 'credito' then p.amount
        when p.kind = 'estorno' and t.kind = 'credito' then -p.amount
        else 0 end), 0) as pay_credit_settlements,
      coalesce(sum(case
        when p.kind in ('sinal','saldo','parcial') then p.amount
        when p.kind = 'reembolso' then -p.amount
        when p.kind = 'estorno' and t.kind = 'reembolso' then p.amount
        when p.kind = 'estorno'
          and t.kind in ('sinal','saldo','parcial') then -p.amount
        else 0 end), 0) as pay_net,
      count(p.id) as pay_count
    from public.sales_order_payments_operational p
    left join public.sales_order_payments_operational t
      on t.company_id = p.company_id and t.id = p.reversal_of_id
    where p.company_id = o.company_id and p.sales_order_id = o.id
  ) pay on true`;

export function paymentTotalsFromRow(row: any): PaymentTotals {
  const cents = (v: any) => (v === null || v === undefined
    ? 0 : toCents(String(v)));
  return {
    grossPaidCents: cents(row.pay_gross),
    refundedCents: cents(row.pay_refunded),
    reversedCents: cents(row.pay_reversed),
    settlementsCents: cents(row.pay_settlements),
    creditSettlementsCents: cents(row.pay_credit_settlements),
    netPaidCents: cents(row.pay_net),
  };
}

/** Totais de pagamento de um documento, dos lançamentos (centavos). */
export async function paymentTotalsTx(
  tx: Tx, ctx: Ctx, orderId: string,
): Promise<PaymentTotals> {
  const rows = (await tx.query(
    `select p.kind, p.amount, t.kind as reversal_of_kind
     from ${readSource(ctx, "sales_order_payments")} p
     left join ${readSource(ctx, "sales_order_payments")} t
       on t.company_id = p.company_id and t.id = p.reversal_of_id
     where p.company_id = $1 and p.sales_order_id = $2`,
    [ctx.companyId, orderId])).rows as any[];
  return computePaymentTotals(rows.map((r) => ({
    kind: r.kind, amount: String(r.amount),
    reversalOfKind: r.reversal_of_kind ?? null,
  })));
}

export function shapePayment(r: any) {
  return {
    id: r.id, salesOrderId: r.sales_order_id, kind: r.kind,
    amount: Number(r.amount), method: r.method,
    feeAmount: r.fee_amount === null || r.fee_amount === undefined
      ? null : Number(r.fee_amount),
    netAmount: r.fee_amount === null || r.fee_amount === undefined
      ? Number(r.amount)
      : Number(r.amount) - Number(r.fee_amount),
    paidAt: iso(r.paid_at), receivedBy: r.received_by ?? null,
    externalReference: r.external_reference ?? null,
    notes: r.notes ?? null,
    proofAttachmentId: r.proof_attachment_id ?? null,
    reversalOfId: r.reversal_of_id ?? null,
    reversalOfKind: r.reversal_of_kind ?? null,
    reversalReason: r.reversal_reason ?? null,
    isCustomerCredit: r.is_customer_credit,
    creditReason: r.credit_reason ?? null,
    createdBy: r.created_by, createdAt: iso(r.created_at),
  };
}

export function shapeAttachment(r: any) {
  return {
    id: r.id, customerId: r.customer_id ?? null,
    salesOrderId: r.sales_order_id ?? null,
    salesOrderItemId: r.sales_order_item_id ?? null,
    paymentId: r.payment_id ?? null,
    purpose: r.purpose, originalName: r.original_name,
    mimeType: r.mime_type, sizeBytes: Number(r.size_bytes),
    sha256: r.sha256, uploadedBy: r.uploaded_by,
    createdAt: iso(r.created_at),
    // Leitura sempre pela rota privada (empresa/papel conferidos).
    downloadUrl: `/api/sales/attachments/${r.id}`,
  };
}

export function shapeMessage(r: any) {
  return {
    id: r.id, customerId: r.customer_id,
    salesOrderId: r.sales_order_id ?? null, channel: r.channel,
    templateKey: r.template_key, text: r.message_text,
    phone: r.phone_snapshot, state: r.state,
    createdBy: r.created_by, openedAt: iso(r.opened_at),
    markedSentAt: iso(r.marked_sent_at),
    markedSentBy: r.marked_sent_by ?? null,
    createdAt: iso(r.created_at),
  };
}

export function orderLabelOf(row: any): string {
  return documentNumberLabel("encomenda", row.order_year ?? null,
    row.order_number ?? null)
    ?? documentNumberLabel("orcamento", row.quote_year ?? null,
      row.quote_number ?? null)
    ?? "documento";
}

export { formatBrl };

async function itemsOfTx(tx: Tx, ctx: Ctx, orderId: string) {
  return (await tx.query(
    `select * from public.sales_order_items_operational
     where company_id=$1 and sales_order_id=$2 and deleted_at is null
     order by sort_order, created_at`,
    [ctx.companyId, orderId])).rows as any[];
}

/** Grava itens (insert/update/soft-delete) preservando ids existentes. */
async function persistItemsTx(
  tx: Tx, ctx: Ctx, orderId: string, built: BuiltDocument,
  existing: any[],
) {
  const existingIds = new Set(existing.map((i) => i.id));
  const keptIds = new Set<string>();
  const idByClientKey = new Map<string, string>();

  for (const [i, item] of built.items.entries()) {
    const line = built.totals.lines[i];
    const vals = [
      item.input.itemKind, item.productId, item.productVariantId,
      item.flavorId, item.recipeId, item.recipeVersionId,
      item.stockItemId, item.nameSnapshot, item.variantNameSnapshot,
      item.flavorNameSnapshot, item.sizeLabelSnapshot, item.skuSnapshot,
      item.descriptionSnapshot,
      item.input.customization?.trim() || null,
      item.input.notes?.trim() || null,
      item.input.commercialUnit ?? "un", item.input.quantity,
      item.unitPriceCents === null
        ? null : centsToNumeric(item.unitPriceCents),
      line.grossCents === null ? null : centsToNumeric(line.grossCents),
      centsToNumeric(line.discountCents),
      line.netCents === null ? null : centsToNumeric(line.netCents),
      item.priceSource, item.manualPriceReason, item.recipeScaleFactor,
      item.recipeYieldQty, item.variantYieldQty,
      item.stockConsumptionMode, item.sortOrder,
    ];
    const cols = `item_kind,product_id,product_variant_id,flavor_id,
      recipe_id,recipe_version_id,stock_item_id,name_snapshot,
      variant_name_snapshot,flavor_name_snapshot,size_label_snapshot,
      sku_snapshot,description_snapshot,customization,notes,
      commercial_unit,quantity,unit_price,gross_amount,discount_amount,
      net_amount,price_source,manual_price_reason,recipe_scale_factor,
      recipe_yield_qty,variant_yield_qty,stock_consumption_mode,
      sort_order`;
    let id: string;
    if (item.input.id && existingIds.has(item.input.id)) {
      const sets = cols.split(",")
        .map((c, j) => `${c.trim()}=$${j + 3}`).join(",");
      const row = (await tx.query(
        `update public.sales_order_items set ${sets}, parent_item_id=null
         where company_id=$1 and id=$2 and sales_order_id=$${vals.length + 3}
         returning id`,
        [ctx.companyId, item.input.id, ...vals, orderId])).rows[0] as any;
      id = row.id;
    } else {
      // Item novo grava o snapshot de categoria da venda (Fase 8);
      // edição de item existente não reescreve o snapshot gravado.
      const insertVals = [...vals, item.categoryIdSnapshot,
        item.categoryNameSnapshot,
        item.categoryIdSnapshot ? "venda" : null];
      const row = (await tx.query(
        `insert into public.sales_order_items(
           company_id, sales_order_id, ${cols},
           category_id_snapshot, category_name_snapshot,
           category_snapshot_source)
         values ($1,$2,${insertVals.map((_, j) => `$${j + 3}`).join(",")})
         returning id`,
        [ctx.companyId, orderId, ...insertVals])).rows[0] as any;
      id = row.id;
    }
    keptIds.add(id);
    if (item.input.clientKey) idByClientKey.set(item.input.clientKey, id);
  }

  // Vínculo adicional -> pai (segunda passada, pais já existem).
  for (const item of built.items) {
    if (!item.input.parentClientKey) continue;
    const childId = item.input.clientKey
      ? idByClientKey.get(item.input.clientKey) : null;
    const parentId = idByClientKey.get(item.input.parentClientKey);
    if (!childId || !parentId) {
      throw new ApiError(400, "item_pai_invalido",
        "Adicional precisa de clientKey e item pai no mesmo documento.");
    }
    await tx.query(
      `update public.sales_order_items set parent_item_id=$3
       where company_id=$1 and id=$2`,
      [ctx.companyId, childId, parentId]);
  }

  const removed = existing.filter((i) => !keptIds.has(i.id));
  for (const item of removed) {
    await tx.query(
      `update public.sales_order_items set deleted_at=now(),
         parent_item_id=null
       where company_id=$1 and id=$2`,
      [ctx.companyId, item.id]);
  }
}

function documentColumns(
  input: SalesOrderInput, built: BuiltDocument,
  opts: { freezeSnapshot: boolean; terms: string | null },
) {
  return {
    customer_id: input.customerId,
    fulfillment: input.fulfillment,
    scheduled_start_at: input.scheduledStartAt ?? null,
    scheduled_end_at: input.scheduledEndAt ?? null,
    customer_address_id: built.addressId,
    customer_snapshot: opts.freezeSnapshot
      ? JSON.stringify(customerSnapshot(built.customer, built.contact))
      : null,
    delivery_address_snapshot: opts.freezeSnapshot
      && built.addressSnapshot
      ? JSON.stringify(built.addressSnapshot) : null,
    settings_snapshot: opts.freezeSnapshot
      ? JSON.stringify(settingsSnapshot(built.settings)) : null,
    terms_snapshot: opts.freezeSnapshot ? opts.terms : null,
    subtotal_amount: centsToNumeric(built.totals.subtotalCents),
    item_discount_amount: centsToNumeric(built.totals.itemDiscountCents),
    order_discount_type: input.orderDiscountType,
    order_discount_value: input.orderDiscountValue,
    order_discount_amount: centsToNumeric(built.totals.orderDiscountCents),
    order_discount_reason: input.orderDiscountReason?.trim() || null,
    delivery_fee_amount: centsToNumeric(built.deliveryFeeCents),
    total_amount: centsToNumeric(built.totals.totalCents),
    has_unpriced_items: built.totals.hasUnpricedItems,
    deposit_required_amount: centsToNumeric(built.depositRequiredCents),
    deposit_required_pct_snapshot: built.depositPctSnapshot,
    notes: input.notes?.trim() || null,
    internal_notes: input.internalNotes?.trim() || null,
  };
}

// ---------------------------------------------------------------- shapes
function shapeItem(r: any) {
  const num = (v: any) => (v === null || v === undefined
    ? null : Number(v));
  return {
    id: r.id, parentItemId: r.parent_item_id ?? null,
    itemKind: r.item_kind, productId: r.product_id ?? null,
    productVariantId: r.product_variant_id ?? null,
    flavorId: r.flavor_id ?? null, recipeId: r.recipe_id ?? null,
    recipeVersionId: r.recipe_version_id ?? null,
    stockItemId: r.stock_item_id ?? null,
    name: r.name_snapshot, variantName: r.variant_name_snapshot ?? null,
    flavorName: r.flavor_name_snapshot ?? null,
    sizeLabel: r.size_label_snapshot ?? null, sku: r.sku_snapshot ?? null,
    description: r.description_snapshot ?? null,
    customization: r.customization ?? null, notes: r.notes ?? null,
    commercialUnit: r.commercial_unit, quantity: Number(r.quantity),
    unitPrice: num(r.unit_price), grossAmount: num(r.gross_amount),
    discountAmount: Number(r.discount_amount),
    netAmount: num(r.net_amount), priceSource: r.price_source,
    manualPriceReason: r.manual_price_reason ?? null,
    stockConsumptionMode: r.stock_consumption_mode,
    recipeScaleFactor: num(r.recipe_scale_factor),
    recipeYieldQty: num(r.recipe_yield_qty),
    variantYieldQty: num(r.variant_yield_qty),
    sortOrder: r.sort_order,
  };
}

export function shapeOrder(row: any, now: Date, extra: any = {}) {
  const total = Number(row.total_amount);
  // Saldo/sinal/status de pagamento derivados dos lançamentos
  // imutáveis (etapa 3), em centavos — nunca do navegador.
  const totals = paymentTotalsFromRow(row);
  const summary = summarizePayments({
    documentKind: row.document_kind, status: row.status,
    totalCents: toCents(String(row.total_amount ?? 0)),
    depositRequiredCents: toCents(String(row.deposit_required_amount ?? 0)),
    totals,
  });
  return {
    id: row.id, companyId: row.company_id, customerId: row.customer_id,
    customerName: row.customer_snapshot?.name
      ?? row.live_customer_name ?? null,
    documentKind: row.document_kind, status: row.status,
    origin: row.origin,
    quoteNumber: row.quote_number ?? null, quoteYear: row.quote_year ?? null,
    quoteLabel: documentNumberLabel("orcamento",
      row.quote_year ?? null, row.quote_number ?? null),
    orderNumber: row.order_number ?? null, orderYear: row.order_year ?? null,
    orderLabel: documentNumberLabel("encomenda",
      row.order_year ?? null, row.order_number ?? null),
    quoteRevision: row.quote_revision,
    issuedAt: iso(row.issued_at), validUntil: iso(row.valid_until),
    validityDays: row.validity_days_snapshot ?? null,
    timezone: row.timezone_snapshot ?? null,
    approvedAt: iso(row.approved_at),
    approvalChannel: row.approval_channel ?? null,
    convertedAt: iso(row.converted_at),
    rejectedAt: iso(row.rejected_at),
    rejectionReasonCode: row.rejection_reason_code ?? null,
    expiredAt: iso(row.expired_at),
    isExpired: isQuoteExpired(row.status, row.valid_until, now),
    fulfillment: row.fulfillment,
    scheduledStartAt: iso(row.scheduled_start_at),
    scheduledEndAt: iso(row.scheduled_end_at),
    isOverdue: isOverdue(row.status, row.scheduled_end_at,
      row.scheduled_start_at, now),
    customerAddressId: row.customer_address_id ?? null,
    customerSnapshot: row.customer_snapshot ?? null,
    deliveryAddressSnapshot: row.delivery_address_snapshot ?? null,
    settingsSnapshot: row.settings_snapshot ?? null,
    termsSnapshot: row.terms_snapshot ?? null,
    subtotalAmount: Number(row.subtotal_amount),
    itemDiscountAmount: Number(row.item_discount_amount),
    orderDiscountType: row.order_discount_type,
    orderDiscountValue: Number(row.order_discount_value),
    orderDiscountAmount: Number(row.order_discount_amount),
    orderDiscountReason: row.order_discount_reason ?? null,
    deliveryFeeAmount: Number(row.delivery_fee_amount),
    totalAmount: total,
    hasUnpricedItems: row.has_unpriced_items,
    depositRequiredAmount: Number(row.deposit_required_amount),
    depositRequiredPct: row.deposit_required_pct_snapshot === null
      ? null : Number(row.deposit_required_pct_snapshot),
    depositWaivedAt: iso(row.deposit_waived_at),
    depositWaiverReason: row.deposit_waiver_reason ?? null,
    paymentStatus: summary.paymentStatus,
    stockStatus: row.stock_status,
    paidAmount: fromCents(summary.netPaidCents),
    grossPaidAmount: fromCents(totals.grossPaidCents),
    refundedAmount: fromCents(totals.refundedCents),
    reversedAmount: fromCents(totals.reversedCents),
    balanceAmount: fromCents(summary.balanceCents),
    creditAmount: fromCents(summary.creditCents),
    refundPendingAmount: fromCents(summary.refundPendingCents),
    depositPendingAmount: fromCents(summary.depositPendingCents),
    depositCovered: summary.depositCovered,
    paymentsCount: Number(row.pay_count ?? 0),
    notes: row.notes ?? null, internalNotes: row.internal_notes ?? null,
    cancelledAt: iso(row.cancelled_at),
    cancellationReasonCode: row.cancellation_reason_code ?? null,
    cancellationNotes: row.cancellation_notes ?? null,
    deliveredAt: iso(row.delivered_at),
    deliveryOverrideReason: row.delivery_override_reason ?? null,
    duplicatedFromId: row.duplicated_from_id ?? null,
    version: row.version, createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...extra,
  };
}

export async function orderRowTx(tx: Tx, ctx: Ctx, id: string) {
  return (await tx.query(
    `select o.*, c.name as live_customer_name, pay.*
     from public.sales_orders_operational o
     join public.customers_operational c
       on c.company_id=o.company_id and c.id=o.customer_id
     ${PAYMENT_AGG_LATERAL}
     where o.company_id=$1 and o.id=$2 and o.deleted_at is null`,
    [ctx.companyId, id])).rows[0] as any;
}

export async function detailTx(
  tx: Tx, ctx: Ctx, id: string, now: Date, extra: any = {},
) {
  const row = await orderRowTx(tx, ctx, id);
  if (!row) return null;
  const items = await itemsOfTx(tx, ctx, id);
  const events = (await tx.query(
    `select * from public.sales_order_events_operational
     where company_id=$1 and sales_order_id=$2
     order by created_at, id limit 200`,
    [ctx.companyId, id])).rows as any[];
  const payments = (await tx.query(
    `select p.*, t.kind as reversal_of_kind
     from public.sales_order_payments_operational p
     left join public.sales_order_payments_operational t
       on t.company_id = p.company_id and t.id = p.reversal_of_id
     where p.company_id=$1 and p.sales_order_id=$2
     order by p.paid_at, p.created_at, p.id limit 500`,
    [ctx.companyId, id])).rows as any[];
  const attachments = (await tx.query(
    `select a.* from public.sales_attachments_operational a
     where a.company_id=$1 and a.deleted_at is null and (
       a.sales_order_id=$2
       or a.sales_order_item_id in (
         select i.id from public.sales_order_items_operational i
         where i.company_id=$1 and i.sales_order_id=$2)
       or a.payment_id in (
         select p.id from public.sales_order_payments_operational p
         where p.company_id=$1 and p.sales_order_id=$2))
     order by a.created_at, a.id limit 500`,
    [ctx.companyId, id])).rows as any[];
  const messages = (await tx.query(
    `select * from public.customer_message_log
     where company_id=$1 and sales_order_id=$2
     order by created_at desc, id desc limit 100`,
    [ctx.companyId, id])).rows as any[];
  const stockRequirements = await currentRequirementsTx(tx, ctx, id);
  const finance = row.document_kind === "encomenda"
    ? await orderFinanceSummaryTx(tx, ctx, id) : null;
  return shapeOrder(row, now, {
    finance,
    items: items.map(shapeItem),
    stockRequirements: stockRequirements.map(shapeRequirement),
    stockShortages: stockRequirements
      .filter((r) => Number(r.qty_pending) > 0)
      .map((r) => ({
        stockItemId: r.stock_item_id,
        itemName: r.item_name_snapshot ?? "Item de estoque",
        baseUnitCode: r.base_unit_code ?? "un",
        requirementKind: r.requirement_kind,
        required: String(Number(r.qty_required)),
        reserved: String(Number(r.qty_reserved)),
        consumed: String(Number(r.qty_consumed)),
        pending: String(Number(r.qty_pending)),
        shortage: String(Number(r.qty_pending)),
      })),
    stockWarnings: stockWarningsForItems(items),
    payments: payments.map(shapePayment),
    attachments: attachments.map(shapeAttachment),
    messages: messages.map(shapeMessage),
    events: events.map((e) => ({
      id: e.id, eventType: e.event_type, fromStatus: e.from_status,
      toStatus: e.to_status, actorUserId: e.actor_user_id,
      reason: e.reason ?? null, summary: e.summary ?? {},
      createdAt: iso(e.created_at),
    })),
    ...extra,
  });
}

export async function requireOrderTx(tx: Tx, ctx: Ctx, id: string) {
  const row = await orderRowTx(tx, ctx, id);
  if (!row) {
    throw new ApiError(404, "nao_encontrado",
      "Documento não encontrado nesta empresa.");
  }
  return row;
}

function checkExpectedVersion(row: any, expected?: number) {
  if (expected !== undefined && expected !== row.version) {
    throw new ApiError(409, "versao_desatualizada",
      "O documento mudou desde a leitura. Recarregue e tente de novo.",
      { currentVersion: row.version, status: row.status });
  }
}

/**
 * Expiração preguiçosa (plano §3.2): aplicada ao ler/transicionar por
 * quem pode escrever; viewer vê isExpired derivado. Notificação
 * deduplicada é da etapa 3.
 */
export async function expireQuotesTx(
  tx: Tx, ctx: Ctx, now: Date, onlyId?: string,
): Promise<number> {
  const rows = (await tx.query(
    `select id, version from public.sales_orders_operational
     where company_id=$1 and status='orcamento' and deleted_at is null
       and valid_until is not null and valid_until < $2
       and ($3::uuid is null or id=$3)`,
    [ctx.companyId, now.toISOString(), onlyId ?? null])).rows as any[];
  for (const row of rows) {
    const updated = await tx.query(
      `update public.sales_orders
       set status='orcamento_expirado', expired_at=$3,
           version=version+1, updated_by=$4
       where company_id=$1 and id=$2 and status='orcamento'
       returning id`,
      [ctx.companyId, row.id, now.toISOString(), ctx.userId]);
    if (updated.rows.length) {
      await insertEventTx(tx, ctx, row.id, "expirado",
        "orcamento", "orcamento_expirado",
        { summary: { automatico: true } });
      await resolveOrderNotificationsTx(tx, ctx, row.id,
        ["orcamento_vencendo"]);
    }
  }
  return rows.length;
}

// ---------------------------------------------------------------- leitura
export async function listSalesOrders(
  db: Database, ctx: Ctx,
  o: {
    q: string; page: number; pageSize: number;
    kind?: string; status?: string; customerId?: string;
    fulfillment?: string; scheduledFrom?: string;
    scheduledTo?: string; overdueOnly?: boolean;
    balanceOnly?: boolean; depositPendingOnly?: boolean;
    paymentStatus?: string; stockPendingOnly?: boolean;
    origin?: string;
  },
  opts?: SalesOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    if (role !== "viewer" && !opts?.readOnly) {
      await expireQuotesTx(tx, ctx, now);
    }
    const params: unknown[] = [ctx.companyId, `%${o.q}%`,
      o.q.replace(/\D/g, "")];
    // Matriz: busca não vira oráculo de nome/contato do cliente.
    const caps = capsOf(tx);
    const nameSearch = caps?.customerNames
      ? `coalesce(o.customer_snapshot->>'name', c.name) ilike $2 or `
      : "";
    const contactSearch = caps?.contacts
      ? `coalesce(o.customer_snapshot->>'contactNormalized','') ilike $2 or `
      : "";
    const contactDigits = caps?.contacts
      ? `or coalesce(o.customer_snapshot->>'contactNormalized','')
          like '%' || $3 || '%'`
      : "";
    let where = `o.company_id=$1 and o.deleted_at is null and (
      ${nameSearch}${contactSearch}($3 <> '' and (
        coalesce(o.quote_number::text,'') like '%' || $3 || '%'
        or coalesce(o.order_number::text,'') like '%' || $3 || '%'
        ${contactDigits}))
      or exists (select 1 from public.sales_order_items_operational i
        where i.company_id=o.company_id and i.sales_order_id=o.id
          and i.deleted_at is null and i.name_snapshot ilike $2))`;
    const add = (cond: string, value: unknown) => {
      params.push(value);
      where += ` and ${cond.replace("?", `$${params.length}`)}`;
    };
    if (o.kind) add("o.document_kind=?", o.kind);
    if (o.status) add("o.status=?", o.status);
    if (o.customerId) add("o.customer_id=?", o.customerId);
    if (o.fulfillment) add("o.fulfillment=?", o.fulfillment);
    if (o.scheduledFrom) add("o.scheduled_start_at>=?", o.scheduledFrom);
    if (o.scheduledTo) add("o.scheduled_start_at<=?", o.scheduledTo);
    if (o.balanceOnly) {
      where += ` and o.document_kind='encomenda'
        and o.status in ('aguardando_sinal','confirmado','em_producao',
          'pronto','entregue')
        and o.total_amount > coalesce((
          select sum(case
            when p.kind in ('sinal','saldo','parcial') then p.amount
            when p.kind = 'reembolso' then -p.amount
            when p.kind = 'estorno' and t.kind = 'reembolso'
              then p.amount
            when p.kind = 'estorno'
              and t.kind in ('sinal','saldo','parcial') then -p.amount
            else 0 end)
          from public.sales_order_payments_operational p
          left join public.sales_order_payments_operational t
            on t.company_id = p.company_id and t.id = p.reversal_of_id
          where p.company_id = o.company_id
            and p.sales_order_id = o.id), 0)`;
    }
    if (o.depositPendingOnly) {
      where += ` and o.status='aguardando_sinal'
        and o.deposit_required_amount > coalesce((
          select sum(case
            when p.kind in ('sinal','saldo','parcial') then p.amount
            when p.kind = 'reembolso' then -p.amount
            when p.kind = 'estorno' and t.kind = 'reembolso'
              then p.amount
            when p.kind = 'estorno'
              and t.kind in ('sinal','saldo','parcial') then -p.amount
            else 0 end)
          from public.sales_order_payments_operational p
          left join public.sales_order_payments_operational t
            on t.company_id = p.company_id and t.id = p.reversal_of_id
          where p.company_id = o.company_id
            and p.sales_order_id = o.id), 0)`;
    }
    if (o.paymentStatus) add("o.payment_status=?", o.paymentStatus);
    if (o.origin) add("o.origin=?", o.origin);
    if (o.stockPendingOnly) {
      where += ` and o.stock_status in ('pendente','parcial')
        and o.status in ('aguardando_sinal','confirmado',
          'em_producao','pronto')`;
    }
    if (o.overdueOnly) {
      params.push(now.toISOString());
      where += ` and o.status in ('aguardando_sinal','confirmado',
        'em_producao','pronto')
        and coalesce(o.scheduled_end_at, o.scheduled_start_at)
          < $${params.length}`;
    }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from public.sales_orders_operational o
       join public.customers_operational c
         on c.company_id=o.company_id and c.id=o.customer_id
       where ${where}`, params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `select o.*, c.name as live_customer_name, pay.*,
         (select count(*) from public.sales_order_items_operational i
          where i.company_id=o.company_id and i.sales_order_id=o.id
            and i.deleted_at is null) as items_count
       from public.sales_orders_operational o
       join public.customers_operational c
         on c.company_id=o.company_id and c.id=o.customer_id
       ${PAYMENT_AGG_LATERAL}
       where ${where}
       order by coalesce(o.scheduled_start_at, o.created_at) desc,
         o.created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    return {
      items: rows.map((r) => shapeOrder(r, now,
        { itemsCount: Number(r.items_count) })),
      total, page: o.page, pageSize: o.pageSize,
      pages: Math.max(1, Math.ceil(total / o.pageSize)), role,
    };
  });
}

export async function getSalesOrder(
  db: Database, ctx: Ctx, id: string, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    if (role !== "viewer" && !opts?.readOnly) {
      await expireQuotesTx(tx, ctx, now, id);
    }
    const detail = await detailTx(tx, ctx, id, now, { role });
    if (!detail) {
      throw new ApiError(404, "nao_encontrado",
        "Documento não encontrado nesta empresa.");
    }
    return detail;
  });
}

// ---------------------------------------------------------------- criação
export async function createSalesOrder(
  db: Database, ctx: Ctx, input: SalesOrderInput, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const hash = payloadHash(input);
      if (input.idempotencyKey) {
        const existing = (await tx.query(
          `select id, payload_hash from public.sales_orders_operational
           where company_id=$1 and idempotency_key=$2`,
          [ctx.companyId, input.idempotencyKey])).rows[0] as any;
        if (existing) {
          if (existing.payload_hash !== hash) {
            throw new ApiError(409, "chave_idempotencia_reutilizada",
              "Chave de idempotência já usada com outro conteúdo.");
          }
          return detailTx(tx, ctx, existing.id, now,
            { role, replayed: true });
        }
      }
      const quick = input.mode === "pedido_rapido";
      const built = await buildDocumentTx(tx, ctx, input, role, {
        existingById: new Map(), keepExistingPrices: false,
        blockAnonymized: true,
      });
      if (quick) requireEmittable(built, input);
      const cols = documentColumns(input, built, {
        freezeSnapshot: quick,
        terms: input.terms?.trim() || built.settings.quoteTerms,
      });
      const year = yearInTimezone(now, built.settings.timezone);
      const orderNumber = quick
        ? await nextNumberTx(tx, ctx, "encomenda", year) : null;
      const hasStockControl = built.items.some(
        (i) => i.stockConsumptionMode !== "sem_controle");
      const keys = Object.keys(cols);
      const inserted = (await tx.query(
        `insert into public.sales_orders(
           company_id, document_kind, status, origin, order_number,
           order_year, validity_days_snapshot, timezone_snapshot,
           stock_status, idempotency_key, payload_hash, created_by,
           updated_by, ${keys.join(",")})
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,
           ${keys.map((_, i) => `$${i + 13}`).join(",")})
         returning id`,
        [ctx.companyId, quick ? "encomenda" : "orcamento",
          quick ? "aguardando_sinal" : "orcamento_rascunho",
          quick ? "pedido_rapido" : "orcamento",
          orderNumber, quick ? year : null,
          input.validityDays ?? null,
          quick ? built.settings.timezone : null,
          quick && hasStockControl ? "nao_reservado" : "nao_aplicavel",
          input.idempotencyKey ?? null, hash, ctx.userId,
          ...keys.map((k) => (cols as any)[k])])).rows[0] as any;
      // 2.7: relê pela view operacional mascarada.
      const row = await rereadRowTx(
        tx, ctx, "sales_orders", inserted.id);
      await persistItemsTx(tx, ctx, row.id, built, []);
      await insertEventTx(tx, ctx, row.id, "criado", null, row.status, {
        idempotencyKey: input.idempotencyKey ?? null,
        summary: { ...orderSummary(row), mode: input.mode },
      });
      await audit(tx, ctx, "create", "sales_orders", row.id,
        orderSummary(row));
      if (quick && built.depositRequiredCents > 0) {
        await upsertNotificationTx(tx, ctx, {
          type: "sinal_pendente",
          dedupKey: `sinal_pendente:${row.id}`,
          title: `Sinal pendente · ${orderLabelOf(row)}`,
          body: `${built.customer.name}: sinal de `
            + `${formatBrl(built.depositRequiredCents)} aguardando `
            + `pagamento.`,
          salesOrderId: row.id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      }
      return detailTx(tx, ctx, row.id, now, { role });
    });
  } catch (e) { mapSalesDbError(e); }
}

// ---------------------------------------------------------------- edição
export async function updateSalesOrder(
  db: Database, ctx: Ctx, id: string, input: SalesOrderInput,
  opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      if (role !== "viewer") await expireQuotesTx(tx, ctx, now, id);
      const before = await requireOrderTx(tx, ctx, id);
      checkExpectedVersion(before, input.expectedVersion);
      const status = before.status as SalesStatus;
      if (status === "orcamento") {
        throw new ApiError(409, "use_revisar",
          "Orçamento emitido se altera por revisão, preservando a "
          + "versão anterior no histórico.");
      }
      if (!["orcamento_rascunho", "aguardando_sinal", "confirmado"]
        .includes(status)) {
        throw new ApiError(409, "documento_nao_editavel",
          `Documento em ${status} não aceita edição de itens/valores.`);
      }
      const isDraft = status === "orcamento_rascunho";
      if (!isDraft) requireAdmin(role);
      if (input.customerId !== before.customer_id && !isDraft) {
        requireAdmin(role);
        if (!input.changeReason?.trim()) {
          throw new ApiError(400, "troca_cliente_sem_motivo",
            "Trocar o cliente de documento emitido/confirmado exige "
            + "motivo; o snapshot anterior fica no histórico.");
        }
      }
      const existingItems = await itemsOfTx(tx, ctx, id);
      const snapshot = before.settings_snapshot ?? {};
      const built = await buildDocumentTx(tx, ctx, input, role, {
        existingById: new Map(existingItems.map((i) => [i.id, i])),
        keepExistingPrices: !isDraft,
        frozen: isDraft ? null : {
          depositPct: before.deposit_required_pct_snapshot === null
            ? null : Number(before.deposit_required_pct_snapshot),
          depositMinAmount: Number(snapshot.depositMinAmount ?? 0),
          deliveryFeeCents: toCents(String(before.delivery_fee_amount)),
          discountLimitPct: Number(snapshot.discountLimitPct
            ?? builtDiscountLimitFallback),
        },
        blockAnonymized: isDraft,
      });
      if (!isDraft) requireEmittable(built, input);
      const cols = documentColumns(input, built, {
        freezeSnapshot: !isDraft,
        terms: input.terms?.trim() || before.terms_snapshot
          || built.settings.quoteTerms,
      });
      // Confirmado cujo sinal exigido aumentou e ficou descoberto
      // pelo pago líquido volta a aguardar sinal (plano §3.6); a
      // dispensa anterior não cobre o novo valor. Aguardando sinal
      // cujo novo sinal já está coberto pelo pago confirma direto.
      const payTotals = await paymentTotalsTx(tx, ctx, id);
      const depositIncreased = status === "confirmado"
        && built.depositRequiredCents
          > toCents(String(before.deposit_required_amount))
        && built.depositRequiredCents > payTotals.netPaidCents;
      const autoConfirmed = status === "aguardando_sinal"
        && payTotals.netPaidCents > 0
        && payTotals.netPaidCents >= built.depositRequiredCents;
      const nextStatus = depositIncreased
        ? "aguardando_sinal"
        : autoConfirmed ? "confirmado" : status;
      const nextPaymentStatus = summarizePayments({
        documentKind: before.document_kind, status: nextStatus,
        totalCents: built.totals.totalCents,
        depositRequiredCents: built.depositRequiredCents,
        totals: payTotals,
      }).paymentStatus;
      const keys = Object.keys(cols);
      const sets = keys.map((k, i) => `${k}=$${i + 3}`).join(",");
      const updatedId = (await tx.query(
        `update public.sales_orders set ${sets},
           status=$${keys.length + 3},
           deposit_waived_at = case when $${keys.length + 4}
             then null else $${keys.length + 9}::timestamptz end,
           deposit_waived_by = case when $${keys.length + 4}
             then null else $${keys.length + 10}::uuid end,
           deposit_waiver_reason = case when $${keys.length + 4}
             then null else $${keys.length + 11} end,
           validity_days_snapshot = coalesce($${keys.length + 5},
             $${keys.length + 12}::int),
           payment_status=$${keys.length + 6},
           version=version+1, updated_by=$${keys.length + 7}
         where company_id=$1 and id=$2 and version=$${keys.length + 8}
         returning id`,
        [ctx.companyId, id, ...keys.map((k) => (cols as any)[k]),
          nextStatus, depositIncreased, input.validityDays ?? null,
          nextPaymentStatus, ctx.userId, before.version,
          before.deposit_waived_at ?? null,
          before.deposit_waived_by ?? null,
          before.deposit_waiver_reason ?? null,
          before.validity_days_snapshot ?? null])).rows[0] as any;
      if (!updatedId) {
        throw new ApiError(409, "versao_desatualizada",
          "O documento mudou desde a leitura. Recarregue e tente de novo.");
      }
      const row = await rereadRowTx(tx, ctx, "sales_orders", id);
      // Estoque (etapa 4): encomenda que já tinha necessidade
      // vigente (confirmada, ou revertida a aguardar sinal) tem a
      // reserva liberada e recalculada dos itens novos; confirmação
      // automática pela edição reserva na hora. Baixa já feita
      // bloqueia a edição de itens.
      const hadRequirements = !isDraft
        && (await currentRequirementsTx(tx, ctx, id)).length > 0;
      if (hadRequirements) {
        await supersedeRequirementsTx(tx, ctx, before);
      }
      await persistItemsTx(tx, ctx, id, built, existingItems);
      let stockOutcome: Awaited<
        ReturnType<typeof reserveOrderStockTx>> | null = null;
      if (hadRequirements || autoConfirmed) {
        stockOutcome = await reserveOrderStockTx(tx, ctx, row, {
          allowPartial: input.stockShortageMode === "parcial",
          reason: input.changeReason?.trim() || null,
          eventTypeOverride: hadRequirements
            ? "estoque_recalculado" : undefined,
        });
      }
      // Produção (Fase 6, etapa 1): edição reconcilia as demandas
      // na mesma transação — conteúdo novo substitui a revisão,
      // confirmação automática gera, voltar a aguardar sinal
      // cancela a demanda não iniciada. Sem segunda reserva.
      const productionSync = ["confirmado", "aguardando_sinal"]
        .includes(nextStatus)
        ? await syncProductionDemandsTx(tx, ctx, {
          now, source: autoConfirmed
            ? "confirmacao_edicao" : "edicao_encomenda",
          salesOrderId: id,
          reason: input.changeReason?.trim() || null,
        })
        : null;
      await insertEventTx(tx, ctx, id, "editado", status, nextStatus, {
        reason: input.changeReason?.trim() || null,
        summary: {
          before: orderSummary(before), after: orderSummary(row),
          customerChanged: input.customerId !== before.customer_id,
          depositIncreased, autoConfirmed,
          netPaidAmount: fromCents(payTotals.netPaidCents),
          stockStatus: stockOutcome?.stockStatus ?? row.stock_status,
          stockShortages: stockOutcome?.shortages ?? [],
          productionDemands: productionSync
            ? {
              created: productionSync.created,
              updated: productionSync.updated,
              superseded: productionSync.superseded,
              cancelled: productionSync.cancelled,
            } : null,
        },
      });
      await audit(tx, ctx, "update", "sales_orders", id,
        orderSummary(row));
      if (autoConfirmed) {
        await resolveOrderNotificationsTx(tx, ctx, id,
          ["sinal_pendente"]);
      }
      // Financeiro (Fase 7 etapa 2): confirmação automática cria o
      // título; edição de confirmada ajusta valor/vencimento.
      if (autoConfirmed) {
        await integrateOrderConfirmedTx(tx, ctx, id, { now });
      } else if (["confirmado", "aguardando_sinal"]
        .includes(nextStatus)) {
        await syncOrderTitleTx(tx, ctx, row);
      }
      if (depositIncreased) {
        await upsertNotificationTx(tx, ctx, {
          type: "sinal_pendente",
          dedupKey: `sinal_pendente:${id}`,
          title: `Sinal pendente · ${orderLabelOf(row)}`,
          body: `Sinal exigido aumentou para `
            + `${formatBrl(built.depositRequiredCents)} e ficou `
            + `descoberto pelo pago líquido.`,
          salesOrderId: id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      }
      return detailTx(tx, ctx, id, now, { role });
    });
  } catch (e) { mapSalesDbError(e); }
}
const builtDiscountLimitFallback =
  DEFAULT_SALES_SETTINGS.discountLimitPct;

/** Edição limitada do member em encomenda confirmada (plano §2.9). */
export async function limitedEditSalesOrder(
  db: Database, ctx: Ctx, id: string,
  input: SalesOrderLimitedEditInput, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      await expireQuotesTx(tx, ctx, now, id);
      const before = await requireOrderTx(tx, ctx, id);
      checkExpectedVersion(before, input.expectedVersion);
      if (!["orcamento_rascunho", "orcamento", "aguardando_sinal",
        "confirmado", "em_producao", "pronto"].includes(before.status)) {
        throw new ApiError(409, "documento_nao_editavel",
          "Documento encerrado não aceita edição.");
      }
      if (input.scheduledStartAt && input.scheduledEndAt
        && input.scheduledEndAt < input.scheduledStartAt) {
        throw new ApiError(400, "janela_invalida",
          "Fim da janela não pode ser antes do início.");
      }
      const updatedId = (await tx.query(
        `update public.sales_orders set
           notes = case when $3 then $4 else $13 end,
           internal_notes = case when $5 then $6 else $14 end,
           scheduled_start_at = case when $7 then $8
             else scheduled_start_at end,
           scheduled_end_at = case when $9 then $10
             else scheduled_end_at end,
           version=version+1, updated_by=$11
         where company_id=$1 and id=$2 and version=$12
         returning id`,
        [ctx.companyId, id,
          input.notes !== undefined, input.notes?.trim() || null,
          input.internalNotes !== undefined,
          input.internalNotes?.trim() || null,
          input.scheduledStartAt !== undefined,
          input.scheduledStartAt ?? null,
          input.scheduledEndAt !== undefined,
          input.scheduledEndAt ?? null,
          ctx.userId, before.version,
          before.notes ?? null, before.internal_notes ?? null])).rows[0] as any;
      if (!updatedId)
        throw new ApiError(409, "versao_desatualizada");
      const row = await rereadRowTx(tx, ctx, "sales_orders", id);
      await insertEventTx(tx, ctx, id, "editado",
        before.status, before.status,
        { summary: { limited: true, ...orderSummary(row) } });
      await audit(tx, ctx, "update", "sales_orders", id,
        { limited: true, ...orderSummary(row) });
      if (input.scheduledStartAt !== undefined
        || input.scheduledEndAt !== undefined) {
        await resolveOrderNotificationsTx(tx, ctx, id,
          ["entrega_hoje", "entrega_atrasada"]);
      }
      // Data mudou: demanda não iniciada reagenda e reprioriza;
      // iniciada não move sozinha (alerta na demanda, plano §3.8).
      if (["confirmado", "em_producao"].includes(before.status)
        && (input.scheduledStartAt !== undefined
          || input.scheduledEndAt !== undefined)) {
        await syncProductionDemandsTx(tx, ctx, {
          now, source: "edicao_data", salesOrderId: id,
        });
      }
      await syncOrderTitleTx(tx, ctx, row);
      return detailTx(tx, ctx, id, now, { role });
    });
  } catch (e) { mapSalesDbError(e); }
}

export async function deleteSalesOrder(
  db: Database, ctx: Ctx, id: string, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const before = await requireOrderTx(tx, ctx, id);
      if (before.status !== "orcamento_rascunho") {
        throw new ApiError(409, "documento_nao_excluivel",
          "Só rascunho nunca emitido pode ser excluído; os demais "
          + "documentos são cancelados com histórico.");
      }
      await tx.query(
        `update public.sales_orders
         set deleted_at=now(), version=version+1, updated_by=$3
         where company_id=$1 and id=$2`,
        [ctx.companyId, id, ctx.userId]);
      await insertEventTx(tx, ctx, id, "excluido",
        before.status, before.status, { summary: orderSummary(before) });
      await audit(tx, ctx, "delete", "sales_orders", id,
        orderSummary(before));
      return { ok: true, deletedAt: now.toISOString() };
    });
  } catch (e) { mapSalesDbError(e); }
}

// ------------------------------------------------------------- transições
const ACTION_EVENT: Record<SalesAction, string> = {
  emitir: "emitido", revisar: "revisado", aprovar: "aprovado_convertido",
  recusar: "recusado", expirar: "expirado", confirmar: "confirmado",
  iniciar_producao: "em_producao", pronto: "pronto",
  entregar: "entregue", cancelar: "cancelado",
};

/** Retry de ação já aplicada devolve o documento, sem duplicar efeito. */
function alreadyApplied(action: SalesAction, row: any): boolean {
  const s = row.status as SalesStatus;
  switch (action) {
    case "emitir": return s === "orcamento"
      || (row.quote_number !== null && s !== "orcamento_rascunho");
    case "aprovar": return row.document_kind === "encomenda"
      && row.approved_at !== null;
    case "recusar": return s === "orcamento_recusado";
    case "expirar": return s === "orcamento_expirado";
    case "confirmar": return ["confirmado", "em_producao", "pronto",
      "entregue"].includes(s);
    case "iniciar_producao": return ["em_producao", "pronto",
      "entregue"].includes(s);
    case "pronto": return ["pronto", "entregue"].includes(s);
    case "entregar": return s === "entregue";
    case "cancelar": return s === "cancelado";
    default: return false;
  }
}

export async function transitionSalesOrder(
  db: Database, ctx: Ctx, id: string, input: SalesTransitionInput,
  opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      // Validade vencida expira antes de qualquer ação (aprovar vencido
      // não aprova silenciosamente com preço antigo — plano §3.2).
      await expireQuotesTx(tx, ctx, now, id);
      const before = await requireOrderTx(tx, ctx, id);
      const action = input.action;

      // Retry reconcilia as demandas sem duplicar (inclusive
      // encomenda confirmada antes da Fase 6): gerar é idempotente
      // por item/revisão.
      const reconcileRetry = async () => {
        // Financeiro reconcilia no retry sem duplicar (etapa 2).
        if (action === "confirmar") {
          await integrateOrderConfirmedTx(tx, ctx, id, { now });
        } else if (action === "entregar") {
          await integrateOrderDeliveredTx(tx, ctx, id, { now });
        } else if (action === "cancelar") {
          await integrateOrderCancelledTx(tx, ctx, id, { now });
        }
        const source = {
          confirmar: "confirmacao",
          iniciar_producao: "iniciar_producao",
          pronto: "pronto", entregar: "entrega",
          cancelar: "cancelamento",
        }[action as string];
        if (source) {
          await syncProductionDemandsTx(tx, ctx, {
            now, source, salesOrderId: id,
          });
        }
      };
      if (input.idempotencyKey) {
        const prior = (await tx.query(
          `select event_type from public.sales_order_events_operational
           where company_id=$1 and sales_order_id=$2
             and idempotency_key=$3`,
          [ctx.companyId, id, input.idempotencyKey])).rows[0] as any;
        if (prior) {
          if (prior.event_type !== ACTION_EVENT[action]
            && !(action === "confirmar"
              && prior.event_type === "sinal_dispensado")) {
            throw new ApiError(409, "chave_idempotencia_reutilizada",
              "Chave de idempotência já usada em outra ação.");
          }
          await reconcileRetry();
          return detailTx(tx, ctx, id, now, { role, replayed: true });
        }
      }
      if (alreadyApplied(action, before)) {
        await reconcileRetry();
        return detailTx(tx, ctx, id, now, { role, replayed: true });
      }
      checkExpectedVersion(before, input.expectedVersion);
      const from = before.status as SalesStatus;
      const target = ACTION_TARGET[action];
      if (action !== "revisar"
        && (!target || !canTransition(from, target))) {
        throw new ApiError(409, "transicao_invalida",
          `Não é possível ${action} um documento em ${from}.`,
          { status: from });
      }

      const settings = await settingsTx(tx, ctx);
      const sets: string[] = [];
      const params: unknown[] = [ctx.companyId, id];
      const set = (fragment: string, value?: unknown) => {
        if (value === undefined) { sets.push(fragment); return; }
        params.push(value);
        sets.push(fragment.replace("?", `$${params.length}`));
      };
      let eventType = ACTION_EVENT[action];
      let summary: any = { before: orderSummary(before) };
      let built: BuiltDocument | null = null;
      let existingItems: any[] = [];

      if (action === "emitir") {
        existingItems = await itemsOfTx(tx, ctx, id);
        const docInput = documentInputFromRow(before, existingItems);
        built = await buildDocumentTx(tx, ctx, docInput, role, {
          existingById: new Map(existingItems.map((i) => [i.id, i])),
          keepExistingPrices: true, blockAnonymized: true,
          privilegesPreApproved: true,
        });
        requireEmittable(built, docInput);
        const validityDays = before.validity_days_snapshot
          ?? settings.quoteValidityDays;
        const year = yearInTimezone(now, settings.timezone);
        const quoteNumber = await nextNumberTx(tx, ctx, "orcamento", year);
        const cols = documentColumns(docInput, built, {
          freezeSnapshot: true,
          terms: before.terms_snapshot ?? settings.quoteTerms,
        });
        for (const [k, v] of Object.entries(cols)) set(`${k}=?`, v);
        set("quote_number=?", quoteNumber);
        set("quote_year=?", year);
        set("quote_revision=1");
        set("issued_at=?", now.toISOString());
        set("valid_until=?",
          quoteValidUntil(now, validityDays, settings.timezone)
            .toISOString());
        set("validity_days_snapshot=?", validityDays);
        set("timezone_snapshot=?", settings.timezone);
        set("status='orcamento'");
      } else if (action === "revisar") {
        if (from !== "orcamento") {
          throw new ApiError(409, "transicao_invalida",
            "Só orçamento emitido pode ser revisado.", { status: from });
        }
        const docInput = input.document!;
        if (docInput.customerId !== before.customer_id) {
          requireAdmin(role);
          if (!docInput.changeReason?.trim()) {
            throw new ApiError(400, "troca_cliente_sem_motivo",
              "Trocar o cliente na revisão exige motivo.");
          }
        }
        existingItems = await itemsOfTx(tx, ctx, id);
        const snapshot = before.settings_snapshot ?? {};
        built = await buildDocumentTx(tx, ctx, docInput, role, {
          existingById: new Map(existingItems.map((i) => [i.id, i])),
          keepExistingPrices: true,
          frozen: {
            depositPct: before.deposit_required_pct_snapshot === null
              ? null : Number(before.deposit_required_pct_snapshot),
            depositMinAmount: Number(snapshot.depositMinAmount ?? 0),
            deliveryFeeCents: toCents(String(before.delivery_fee_amount)),
            discountLimitPct: Number(snapshot.discountLimitPct
              ?? settings.discountLimitPct),
          },
          blockAnonymized: true,
        });
        requireEmittable(built, docInput);
        const cols = documentColumns(docInput, built, {
          freezeSnapshot: true,
          terms: docInput.terms?.trim() || before.terms_snapshot,
        });
        for (const [k, v] of Object.entries(cols)) set(`${k}=?`, v);
        set("quote_revision=quote_revision+1");
        if (input.renewValidity) {
          const validityDays = docInput.validityDays
            ?? before.validity_days_snapshot
            ?? settings.quoteValidityDays;
          set("validity_days_snapshot=?", validityDays);
          set("valid_until=?",
            quoteValidUntil(now, validityDays,
              before.timezone_snapshot ?? settings.timezone)
              .toISOString());
        }
        summary = {
          ...summary, renewedValidity: input.renewValidity,
          previousItems: existingItems.map(shapeItem),
        };
      } else if (action === "aprovar") {
        await resolveCustomerTx(tx, ctx, before.customer_id,
          { blockAnonymized: false });
        const tz = before.timezone_snapshot ?? settings.timezone;
        const year = yearInTimezone(now, tz);
        const orderNumber = await nextNumberTx(tx, ctx, "encomenda", year);
        existingItems = await itemsOfTx(tx, ctx, id);
        const hasStockControl = existingItems.some(
          (i) => i.stock_consumption_mode !== "sem_controle");
        set("document_kind='encomenda'");
        set("status='aguardando_sinal'");
        set("order_number=?", orderNumber);
        set("order_year=?", year);
        set("approved_at=?", now.toISOString());
        set("approved_by=?", ctx.userId);
        set("approval_channel=?", input.approvalChannel);
        set("converted_at=?", now.toISOString());
        set("stock_status=?",
          hasStockControl ? "nao_reservado" : "nao_aplicavel");
        summary = { ...summary,
          depositRequiredAmount:
            Number(before.deposit_required_amount) };
      } else if (action === "recusar") {
        set("status='orcamento_recusado'");
        set("rejected_at=?", now.toISOString());
        set("rejection_reason_code=?", input.rejectionReasonCode ?? null);
        set("rejection_notes=?", input.reason?.trim() || null);
      } else if (action === "expirar") {
        // expireQuotesTx acima já expirou se vencido; chegar aqui é
        // tentar expirar antes da validade.
        throw new ApiError(409, "orcamento_nao_vencido",
          "Orçamento ainda dentro da validade não expira.",
          { validUntil: before.valid_until });
      } else if (action === "confirmar") {
        const depositCents = toCents(
          String(before.deposit_required_amount));
        const payTotals = await paymentTotalsTx(tx, ctx, id);
        const covered = payTotals.netPaidCents >= depositCents
          && payTotals.netPaidCents > 0;
        summary = { ...summary,
          netPaidAmount: fromCents(payTotals.netPaidCents),
          depositRequiredAmount: fromCents(depositCents) };
        if (covered) {
          // Sinal real pago (etapa 3): confirma direto, qualquer
          // papel de escrita. O pagamento já costuma ter confirmado
          // automaticamente; aqui cobre dispensa/edição posterior.
          summary = { ...summary, depositCoveredByPayments: true };
        } else if (depositCents === 0) {
          if (!input.confirmZeroDeposit && !input.waiveDeposit) {
            throw new ApiError(409, "sinal_zero_nao_confirmado",
              "Sinal exigido é zero: confirme explicitamente para "
              + "confirmar sem sinal.");
          }
        } else {
          if (!input.waiveDeposit) {
            throw new ApiError(409, "sinal_pendente",
              `Sinal pendente de `
              + `${formatBrl(depositCents - payTotals.netPaidCents)}. `
              + `Registre o pagamento ou dispense com owner/admin.`,
              { depositPendingAmount:
                  fromCents(depositCents - payTotals.netPaidCents) });
          }
          requireAdmin(role);
          if (!input.reason?.trim()) {
            throw new ApiError(400, "dispensa_sem_motivo",
              "Dispensar o sinal exige motivo.");
          }
          eventType = "sinal_dispensado";
          set("deposit_waived_at=?", now.toISOString());
          set("deposit_waived_by=?", ctx.userId);
          set("deposit_waiver_reason=?", input.reason.trim());
        }
        // Estoque (etapa 4): falta na confirmação manual exige
        // ciência explícita de owner/admin, política da empresa e
        // escolha registrada — parcial ou sem reservar o que falta.
        // Sem escolha, nada confirma e a falta detalhada volta.
        const preview = await previewOrderStockShortagesTx(
          tx, ctx, before);
        summary = { ...summary,
          stockShortages: preview.shortages,
          stockWarnings: preview.warnings,
          stockShortageMode: input.stockShortageMode ?? null };
        if (preview.shortages.length > 0) {
          if (!input.stockShortageMode) {
            const detail = preview.shortages.map((x) =>
              `${x.itemName}: faltam ${x.shortage} `
              + `${x.baseUnitCode}`).join("; ");
            throw new ApiError(409, "estoque_insuficiente",
              `Estoque insuficiente para confirmar: ${detail}. `
              + "Owner/admin pode confirmar com reserva parcial "
              + "explícita ou sem reservar o que falta, se a "
              + "empresa permitir confirmar com falta.",
              { shortages: preview.shortages });
          }
          requireAdmin(role);
          // Política vigente no ato da confirmação (não o snapshot
          // da emissão): é a empresa autorizando agora.
          const allow = settings.allowConfirmWithShortage;
          if (!allow) {
            throw new ApiError(409,
              "confirmar_com_falta_nao_permitido",
              "A configuração da empresa não permite confirmar "
              + "encomenda com falta de estoque.");
          }
          if (!input.reason?.trim()) {
            throw new ApiError(400, "falta_sem_ciencia",
              "Confirmar com falta de estoque exige motivo "
              + "(ciência registrada de owner/admin).");
          }
        }
        set("status='confirmado'");
      } else if (action === "iniciar_producao") {
        set("status='em_producao'");
      } else if (action === "pronto") {
        // Gate da produção (Fase 6, etapa 2): pronto só com toda
        // demanda obrigatória concluída com quantidade boa
        // suficiente. Bloqueio desfaz a transição inteira, sem
        // baixar insumo nem mudar status.
        await assertProductionReadyGateTx(tx, ctx, id);
        const payTotals = await paymentTotalsTx(tx, ctx, id);
        summary = { ...summary,
          balanceAmount: fromCents(Math.max(
            toCents(String(before.total_amount))
              - payTotals.netPaidCents, 0)) };
        set("status='pronto'");
      } else if (action === "entregar") {
        const payTotals = await paymentTotalsTx(tx, ctx, id);
        const balanceCents = Math.max(
          toCents(String(before.total_amount))
            - payTotals.netPaidCents, 0);
        summary = { ...summary,
          netPaidAmount: fromCents(payTotals.netPaidCents),
          balanceAmount: fromCents(balanceCents) };
        if (balanceCents > 0) {
          const allow = before.settings_snapshot
            ?.allowDeliveryWithBalance
            ?? settings.allowDeliveryWithBalance;
          if (!allow) {
            throw new ApiError(409, "saldo_pendente",
              "Entrega com saldo pendente não é permitida pela "
              + "configuração da empresa.");
          }
          requireAdmin(role);
          if (!input.deliveryOverrideReason?.trim()) {
            throw new ApiError(400, "entrega_com_saldo_sem_motivo",
              "Entregar com saldo pendente exige motivo.");
          }
          set("delivery_override_reason=?",
            input.deliveryOverrideReason.trim());
        }
        set("status='entregue'");
        set("delivered_at=?", now.toISOString());
        set("delivered_by=?", ctx.userId);
      } else if (action === "cancelar") {
        const payTotals = await paymentTotalsTx(tx, ctx, id);
        const refundPendingCents = Math.max(
          payTotals.netPaidCents - payTotals.settlementsCents, 0);
        summary = { ...summary,
          netPaidAmount: fromCents(payTotals.netPaidCents),
          refundPendingAmount: fromCents(refundPendingCents) };
        // Cancelar com sinal pago, em produção ou pronto: owner/admin
        // (plano §2.9). Pagamento não é apagado: vira reembolso
        // pendente até reembolso/retenção/crédito explícito (§3.6).
        if (["em_producao", "pronto"].includes(from)
          || refundPendingCents > 0) requireAdmin(role);
        if ((["confirmado", "em_producao", "pronto"].includes(from)
          || refundPendingCents > 0) && !input.reason?.trim()) {
          throw new ApiError(400, "cancelamento_sem_observacao",
            "Cancelar documento confirmado/em produção/pronto ou com "
            + "sinal pago exige observação além do motivo codificado.");
        }
        set("payment_status=?", summarizePayments({
          documentKind: before.document_kind, status: "cancelado",
          totalCents: toCents(String(before.total_amount)),
          depositRequiredCents:
            toCents(String(before.deposit_required_amount)),
          totals: payTotals,
        }).paymentStatus);
        set("status='cancelado'");
        set("cancelled_at=?", now.toISOString());
        set("cancelled_by=?", ctx.userId);
        set("cancellation_reason_code=?", input.cancellationReasonCode);
        set("cancellation_notes=?", input.reason?.trim() || null);
      }

      params.push(ctx.userId, before.version);
      const updatedId = (await tx.query(
        `update public.sales_orders set ${sets.join(",")},
           version=version+1, updated_by=$${params.length - 1}
         where company_id=$1 and id=$2 and version=$${params.length}
         returning id`, params)).rows[0] as any;
      if (!updatedId) {
        throw new ApiError(409, "versao_desatualizada",
          "O documento mudou desde a leitura. Recarregue e tente de novo.");
      }
      const row = await rereadRowTx(tx, ctx, "sales_orders", id);
      if (built && (action === "emitir" || action === "revisar")) {
        const docInput = action === "emitir"
          ? documentInputFromRow(before, existingItems)
          : input.document!;
        await persistItemsTx(tx, ctx, id,
          { ...built, items: built.items }, existingItems);
        void docInput;
      }
      summary = { ...summary, after: orderSummary(row) };
      await insertEventTx(tx, ctx, id, eventType, from, row.status, {
        reason: input.reason?.trim()
          || input.document?.changeReason?.trim() || null,
        summary, idempotencyKey: input.idempotencyKey ?? null,
      });
      await audit(tx, ctx, action, "sales_orders", id, orderSummary(row));
      const label = orderLabelOf(row);
      const customerName = row.customer_snapshot?.name
        ?? before.live_customer_name ?? "";
      if (action === "aprovar"
        && Number(row.deposit_required_amount) > 0) {
        await upsertNotificationTx(tx, ctx, {
          type: "sinal_pendente", dedupKey: `sinal_pendente:${id}`,
          title: `Sinal pendente · ${label}`,
          body: `${customerName}: sinal de `
            + `${formatBrl(toCents(String(row.deposit_required_amount)))}`
            + ` aguardando pagamento.`,
          salesOrderId: id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      }
      if (action === "confirmar") {
        await resolveOrderNotificationsTx(tx, ctx, id,
          ["sinal_pendente"]);
      }
      if ((action === "pronto" || action === "entregar")
        && summary.balanceAmount > 0) {
        await upsertNotificationTx(tx, ctx, {
          type: "saldo_pendente", dedupKey: `saldo_pendente:${id}`,
          title: `Saldo pendente · ${label}`,
          body: `${customerName}: saldo de `
            + `${formatBrl(toCents(summary.balanceAmount))} `
            + (action === "entregar"
              ? "após a entrega." : "para a entrega."),
          salesOrderId: id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      }
      if (action === "entregar" && !(summary.balanceAmount > 0)) {
        await resolveOrderNotificationsTx(tx, ctx, id,
          ["saldo_pendente", "entrega_hoje", "entrega_atrasada"]);
      }
      if (action === "cancelar") {
        await resolveOrderNotificationsTx(tx, ctx, id,
          ["sinal_pendente", "entrega_hoje", "entrega_atrasada",
            "orcamento_vencendo", "estoque_insuficiente"]);
        if (summary.refundPendingAmount > 0) {
          await upsertNotificationTx(tx, ctx, {
            type: "reembolso_pendente",
            dedupKey: `reembolso_pendente:${id}`,
            title: `Reembolso pendente · ${label}`,
            body: `${customerName}: `
              + `${formatBrl(toCents(summary.refundPendingAmount))} `
              + `pagos em encomenda cancelada aguardando reembolso, `
              + `retenção ou crédito.`,
            salesOrderId: id, customerId: row.customer_id,
          });
        }
      }
      if (action === "recusar") {
        await resolveOrderNotificationsTx(tx, ctx, id,
          ["orcamento_vencendo"]);
      }
      // Estoque na mesma transação (etapa 4): confirmar reserva,
      // pronto baixa insumos, entregue baixa produtos, cancelar
      // libera. Falta na baixa desfaz a transição inteira.
      if (action === "confirmar") {
        await reserveOrderStockTx(tx, ctx, row, {
          allowPartial: input.stockShortageMode === "parcial",
          reason: input.reason?.trim() || null,
        });
      } else if (action === "pronto") {
        await consumeOrderStockTx(tx, ctx, row, "insumos", {
          overrideReason: input.stockOverrideReason ?? null, role,
        });
      } else if (action === "entregar") {
        await consumeOrderStockTx(tx, ctx, row, "produtos", {
          overrideReason: input.stockOverrideReason ?? null, role,
        });
      } else if (action === "cancelar") {
        await releaseOrderStockTx(tx, ctx, row, {
          reason: input.reason?.trim() || null,
        });
      }
      // Produção na mesma transação (Fase 6, etapas 1–2): confirmar
      // gera as demandas depois da reserva (falta vira alerta na
      // demanda, sem segunda reserva); iniciar reflete nas ordens,
      // pronto já passou pelo gate de demandas concluídas e
      // entregar preserva o histórico; cancelar cancela a demanda
      // aberta e suas alocações, preservando a concluída.
      const productionSource = {
        confirmar: "confirmacao",
        iniciar_producao: "iniciar_producao",
        pronto: "pronto", entregar: "entrega",
        cancelar: "cancelamento",
      }[action as string];
      if (productionSource) {
        await syncProductionDemandsTx(tx, ctx, {
          now, source: productionSource, salesOrderId: id,
          reason: input.reason?.trim() || null,
        });
      }
      // Financeiro na mesma transação (Fase 7 etapa 2): confirmar
      // cria título, entregar reconhece receita/CMV, cancelar
      // cancela título e gera reembolso a pagar.
      if (action === "confirmar") {
        await integrateOrderConfirmedTx(tx, ctx, id, { now });
      } else if (action === "entregar") {
        await integrateOrderDeliveredTx(tx, ctx, id, { now });
      } else if (action === "cancelar") {
        await integrateOrderCancelledTx(tx, ctx, id, { now });
      }
      return detailTx(tx, ctx, id, now, { role });
    });
  } catch (e) { mapSalesDbError(e); }
}

/** Reconstrói o payload a partir do rascunho gravado (para emitir). */
function documentInputFromRow(row: any, items: any[]): SalesOrderInput {
  return {
    mode: "orcamento",
    customerId: row.customer_id,
    fulfillment: row.fulfillment,
    scheduledStartAt: row.scheduled_start_at
      ? new Date(row.scheduled_start_at).toISOString() : null,
    scheduledEndAt: row.scheduled_end_at
      ? new Date(row.scheduled_end_at).toISOString() : null,
    customerAddressId: row.customer_address_id ?? null,
    deliveryAddress: null,
    items: items.map((i) => ({
      clientKey: i.id,
      parentClientKey: i.parent_item_id ?? null,
      id: i.id,
      itemKind: i.item_kind,
      productVariantId: i.product_variant_id ?? null,
      flavorId: i.flavor_id ?? null,
      name: i.name_snapshot,
      description: i.description_snapshot ?? null,
      customization: i.customization ?? null,
      notes: i.notes ?? null,
      commercialUnit: i.commercial_unit,
      quantity: Number(i.quantity),
      unitPrice: i.unit_price === null ? null : Number(i.unit_price),
      priceSource: i.product_variant_id
        ? (i.price_source === "manual" ? "manual" : "orcamento")
        : "manual",
      manualPriceReason: i.manual_price_reason ?? null,
      discountAmount: Number(i.discount_amount),
    })),
    orderDiscountType: row.order_discount_type,
    orderDiscountValue: Number(row.order_discount_value),
    orderDiscountReason: row.order_discount_reason ?? null,
    deliveryFee: Number(row.delivery_fee_amount),
    depositRequiredPct: row.deposit_required_pct_snapshot === null
      ? null : Number(row.deposit_required_pct_snapshot),
    depositRequiredAmount: row.deposit_required_pct_snapshot === null
      ? Number(row.deposit_required_amount) : null,
    validityDays: row.validity_days_snapshot ?? null,
    notes: row.notes ?? null,
    internalNotes: row.internal_notes ?? null,
    terms: row.terms_snapshot ?? null,
  } as SalesOrderInput;
}

// --------------------------------------------------------------- duplicar
export async function duplicateSalesOrder(
  db: Database, ctx: Ctx, id: string,
  input: { idempotencyKey?: string } = {}, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      await expireQuotesTx(tx, ctx, now, id);
      const source = await requireOrderTx(tx, ctx, id);
      const hash = payloadHash({ duplicateOf: id });
      if (input.idempotencyKey) {
        const existing = (await tx.query(
          `select id, payload_hash from public.sales_orders_operational
           where company_id=$1 and idempotency_key=$2`,
          [ctx.companyId, input.idempotencyKey])).rows[0] as any;
        if (existing) {
          if (existing.payload_hash !== hash) {
            throw new ApiError(409, "chave_idempotencia_reutilizada",
              "Chave de idempotência já usada com outro conteúdo.");
          }
          return detailTx(tx, ctx, existing.id, now,
            { role, replayed: true });
        }
      }
      await resolveCustomerTx(tx, ctx, source.customer_id,
        { blockAnonymized: true });
      const sourceItems = await itemsOfTx(tx, ctx, id);
      // Novo rascunho de orçamento com os snapshots do documento de
      // origem; números/validade/aprovação não são copiados.
      const row = (await tx.query(
        `insert into public.sales_orders(
           company_id, customer_id, document_kind, status, origin,
           fulfillment, scheduled_start_at, scheduled_end_at,
           customer_address_id, subtotal_amount, item_discount_amount,
           order_discount_type, order_discount_value,
           order_discount_amount, order_discount_reason,
           delivery_fee_amount, total_amount, has_unpriced_items,
           deposit_required_amount, deposit_required_pct_snapshot,
           validity_days_snapshot, notes, internal_notes,
           duplicated_from_id, idempotency_key, payload_hash,
           created_by, updated_by)
         values ($1,$2,'orcamento','orcamento_rascunho','duplicado',
           $3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
           $19,$20,$21,$22,$23,$24,$24)
         returning id`,
        [ctx.companyId, source.customer_id, source.fulfillment,
          source.scheduled_start_at, source.scheduled_end_at,
          source.customer_address_id, source.subtotal_amount,
          source.item_discount_amount, source.order_discount_type,
          source.order_discount_value, source.order_discount_amount,
          source.order_discount_reason, source.delivery_fee_amount,
          source.total_amount, source.has_unpriced_items,
          source.deposit_required_amount,
          source.deposit_required_pct_snapshot,
          source.validity_days_snapshot, source.notes,
          source.internal_notes, id, input.idempotencyKey ?? null, hash,
          ctx.userId])).rows[0] as any;
      const newIdByOld = new Map<string, string>();
      for (const item of sourceItems) {
        const inserted = (await tx.query(
          `insert into public.sales_order_items(
             company_id, sales_order_id, item_kind, product_id,
             product_variant_id, flavor_id, recipe_id, recipe_version_id,
             stock_item_id, name_snapshot, variant_name_snapshot,
             flavor_name_snapshot, size_label_snapshot, sku_snapshot,
             description_snapshot, customization, notes, commercial_unit,
             quantity, unit_price, gross_amount, discount_amount,
             net_amount, price_source, manual_price_reason,
             recipe_scale_factor, recipe_yield_qty, variant_yield_qty,
             stock_consumption_mode, sort_order, category_id_snapshot,
             category_name_snapshot, category_snapshot_source)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
             $16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,
             $30,$31,$32,$33)
           returning id`,
          [ctx.companyId, row.id, item.item_kind, item.product_id,
            item.product_variant_id, item.flavor_id, item.recipe_id,
            item.recipe_version_id, item.stock_item_id, item.name_snapshot,
            item.variant_name_snapshot, item.flavor_name_snapshot,
            item.size_label_snapshot, item.sku_snapshot,
            item.description_snapshot, item.customization, item.notes,
            item.commercial_unit, item.quantity, item.unit_price,
            item.gross_amount, item.discount_amount, item.net_amount,
            item.product_variant_id ? "orcamento" : item.price_source,
            item.manual_price_reason, item.recipe_scale_factor,
            item.recipe_yield_qty, item.variant_yield_qty,
            item.stock_consumption_mode,
            item.sort_order,
            // Duplicar copia os snapshots, inclusive o de categoria
            // com a origem dele (Fase 8).
            item.category_id_snapshot ?? null,
            item.category_name_snapshot ?? null,
            item.category_snapshot_source ?? null])).rows[0] as any;
        newIdByOld.set(item.id, inserted.id);
      }
      for (const item of sourceItems) {
        if (!item.parent_item_id) continue;
        await tx.query(
          `update public.sales_order_items set parent_item_id=$3
           where company_id=$1 and id=$2`,
          [ctx.companyId, newIdByOld.get(item.id),
            newIdByOld.get(item.parent_item_id)]);
      }
      await insertEventTx(tx, ctx, row.id, "duplicado", null,
        "orcamento_rascunho", {
          idempotencyKey: input.idempotencyKey ?? null,
          summary: { duplicatedFromId: id, ...orderSummary(row) },
        });
      await audit(tx, ctx, "duplicate", "sales_orders", row.id,
        { duplicatedFromId: id, ...orderSummary(row) });
      return detailTx(tx, ctx, row.id, now, { role });
    });
  } catch (e) { mapSalesDbError(e); }
}

/**
 * "Tentar reservar novamente" / completar reserva (plano §3.5):
 * completa a pendência quando a compra chega, sem duplicar a parte
 * já reservada. Parcial só owner/admin com motivo. Idempotente por
 * chave (evento) e por estado (já reservado devolve sem duplicar).
 */
export async function completeSalesOrderStock(
  db: Database, ctx: Ctx, id: string,
  input: {
    allowPartial?: boolean;
    reason?: string | null;
    idempotencyKey?: string;
    expectedVersion?: number;
  } = {}, opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const order = await requireOrderTx(tx, ctx, id);
      if (input.idempotencyKey) {
        const prior = (await tx.query(
          `select event_type from public.sales_order_events_operational
           where company_id=$1 and sales_order_id=$2
             and idempotency_key=$3`,
          [ctx.companyId, id, input.idempotencyKey])).rows[0] as any;
        if (prior) {
          if (!prior.event_type.startsWith("estoque_")) {
            throw new ApiError(409, "chave_idempotencia_reutilizada",
              "Chave de idempotência já usada em outra ação.");
          }
          return detailTx(tx, ctx, id, now,
            { role, replayed: true });
        }
      }
      checkExpectedVersion(order, input.expectedVersion);
      const requirements = await currentRequirementsTx(tx, ctx, id);
      const reservable = ["confirmado", "em_producao", "pronto"]
        .includes(order.status)
        || (order.status === "aguardando_sinal"
          && requirements.length > 0);
      if (!reservable) {
        throw new ApiError(409, "estoque_nao_reservavel",
          "Reserva de estoque nasce na confirmação da encomenda; "
          + `documento em ${order.status} não reserva agora.`,
          { status: order.status });
      }
      if (input.allowPartial) {
        requireAdmin(role);
        if (!input.reason?.trim()) {
          throw new ApiError(400, "parcial_sem_motivo",
            "Reserva parcial explícita exige motivo de owner/admin.");
        }
      }
      const outcome = await reserveOrderStockTx(tx, ctx, order, {
        allowPartial: !!input.allowPartial,
        reason: input.reason?.trim() || null,
        idempotencyKey: input.idempotencyKey ?? null,
        eventOnlyIfChanged: !input.idempotencyKey,
      });
      // Alerta de falta na demanda acompanha a reserva completada.
      await syncProductionDemandsTx(tx, ctx, {
        now, source: "completar_reserva", salesOrderId: id,
      });
      return detailTx(tx, ctx, id, now, {
        role, stockShortages: outcome.shortages,
        stockWarnings: outcome.warnings,
      });
    });
  } catch (e) { mapSalesDbError(e); }
}
