/**
 * Repositório de compras e recebimentos (Fase 4 etapa 2, plano §2.6,
 * §3.4, §3.9, §3.10).
 *
 * Pedido nasce em rascunho (member cria/envia/confirma), só vira
 * estoque no recebimento. Receber (parcial/total/avulso) posta numa
 * transação só: conferência aceita/recusada, rateio de
 * frete/desconto/outros proporcional ao valor gravado linha a linha,
 * lotes + entradas idempotentes pela função única de postagem, custo
 * médio recalculado, quantidades/status do pedido, última compra em
 * supplier_items, histórico de preço fonte `compra` uma única vez por
 * item recebido (quando o custo muda) disparando revisão de
 * precificação da Fase 3 sem tocar no preço de venda, e auditoria.
 * Fase 7 etapa 2: pedido não lança; recebimento gera título a pagar
 * contra estoque e estorno cancela/gera crédito do fornecedor.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  allocatePurchaseCosts, purchaseOrderStatusFromQuantities,
  purchaseTotals,
} from "@/lib/domain/purchases";
import { convertQtyDec } from "@/lib/domain/recipe-cost";
import { stableStringify } from "@/lib/domain/stock";
import type { UnitCode } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  fmtBrl, fmtQty, fmtUnitCost, mapStockDbError,
  postStockOperationTx, reverseStockOperationTx,
} from "@/lib/repositories/stock";
import {
  captureIngredientImpactTx, generatePricingReviewsTx,
} from "@/lib/repositories/pricing";
import {
  integrateGoodsReceiptReversalTx, integrateGoodsReceiptTx,
  receiptFinanceSummaryTx,
} from "@/lib/repositories/finance-integrations";

export const PURCHASE_ORDER_STATUSES = [
  "rascunho", "enviado", "confirmado", "parcialmente_recebido",
  "recebido", "cancelado",
] as const;

const num = (v: unknown) =>
  v === null || v === undefined ? null : Number(v);
const dec = (v: unknown) => Dec.from(String(v ?? 0));
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

function hashPayload(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function mapPurchaseDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/pedido_nao_editavel/.test(msg)) throw new ApiError(409,
    "pedido_nao_editavel",
    "Pedido fora do rascunho não se edita: cancele o restante ou crie outro pedido.");
  if (/pedido_cancelado/.test(msg)) throw new ApiError(409,
    "pedido_cancelado", "Pedido cancelado não volta a andar.");
  if (/vinculo_lote_invalido/.test(msg)) throw new ApiError(409,
    "vinculo_lote_invalido", "Lote incompatível com o item do recebimento.");
  if (/periodo_fechado/.test(msg)) throw new ApiError(409,
    "periodo_fechado",
    "Período financeiro fechado para esta data: corrija com "
    + "estorno no período aberto.");
  if (/goods_receipts_idempotency|purchase_orders_order_number/.test(msg))
    throw new ApiError(409, "idempotencia_conflito",
      "Registro duplicado: recarregue e tente de novo.");
  // Erros da postagem/estorno de estoque mantêm código e explicação.
  try { mapStockDbError(e); } catch (mapped) { throw mapped; }
  mapDbError(e);
}

// ------------------------------------------------------------- leituras
const orderSelect = `
  select o.*, sup.name as supplier_name,
    (select count(*) from public.goods_receipts_operational gr
      where gr.company_id = o.company_id
        and gr.purchase_order_id = o.id) as receipts_count
  from public.purchase_orders_operational o
  join public.suppliers_operational sup
    on sup.company_id = o.company_id and sup.id = o.supplier_id`;

const orderItemSelect = `
  select oi.*, s.item_kind, s.base_unit_code, s.ingredient_id,
    s.product_variant_id, s.lot_tracking, s.track_stock,
    i.name as ingredient_name, i.density_g_per_ml,
    p.name as product_name, v.name as variant_name, v.sku as variant_sku,
    si.supplier_sku
  from public.purchase_order_items_operational oi
  join public.stock_items s
    on s.company_id = oi.company_id and s.id = oi.stock_item_id
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  left join public.supplier_items si
    on si.company_id = oi.company_id and si.id = oi.supplier_item_id`;

function itemName(r: any): string {
  if (r.ingredient_name) return r.ingredient_name;
  return r.variant_name && r.variant_name !== "Padrão"
    ? `${r.product_name} — ${r.variant_name}`
    : (r.product_name ?? "Item");
}

function shapeOrderItem(r: any) {
  const ordered = dec(r.ordered_qty);
  const received = dec(r.received_qty);
  const cancelled = dec(r.cancelled_qty);
  const remaining = ordered.sub(received).sub(cancelled);
  return {
    id: r.id,
    purchaseOrderId: r.purchase_order_id,
    stockItemId: r.stock_item_id,
    itemName: itemName(r),
    itemKind: r.item_kind,
    baseUnitCode: r.base_unit_code,
    lotTracking: r.lot_tracking,
    supplierItemId: r.supplier_item_id,
    supplierSku: r.supplier_sku ?? null,
    packageQty: num(r.package_qty),
    packageUnitCode: r.package_unit_code,
    packagePrice: num(r.package_price),
    lineNumber: r.line_number,
    orderedQty: ordered.toNumber(),
    purchaseUnitCode: r.purchase_unit_code,
    unitPrice: num(r.unit_price),
    lineTotal: num(r.line_total),
    receivedQty: received.toNumber(),
    cancelledQty: cancelled.toNumber(),
    remainingQty: remaining.toNumber(),
    notes: r.notes,
    orderedQtyFormatted: fmtQty(ordered.toString()),
    receivedQtyFormatted: fmtQty(received.toString()),
    remainingQtyFormatted: fmtQty(remaining.toString()),
    unitPriceFormatted: fmtUnitCost(String(r.unit_price)),
    lineTotalFormatted: fmtBrl(String(r.line_total)),
  };
}

function shapeOrder(r: any, items?: any[]) {
  return {
    id: r.id,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    orderNumber: r.order_number,
    status: r.status,
    orderDate: dateOnlyStr(r.order_date),
    expectedDeliveryDate: dateOnlyStr(r.expected_delivery_date),
    paymentTerms: r.payment_terms,
    freightAmount: num(r.freight_amount),
    discountAmount: num(r.discount_amount),
    otherCostsAmount: num(r.other_costs_amount),
    subtotalAmount: num(r.subtotal_amount),
    totalAmount: num(r.total_amount),
    notes: r.notes,
    sentAt: r.sent_at,
    confirmedAt: r.confirmed_at,
    cancelledAt: r.cancelled_at,
    cancelReason: r.cancel_reason,
    receiptsCount: Number(r.receipts_count ?? 0),
    originType: r.origin_type ?? null,
    originId: r.origin_id ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    subtotalFormatted: fmtBrl(String(r.subtotal_amount)),
    totalFormatted: fmtBrl(String(r.total_amount)),
    freightFormatted: fmtBrl(String(r.freight_amount)),
    discountFormatted: fmtBrl(String(r.discount_amount)),
    otherCostsFormatted: fmtBrl(String(r.other_costs_amount)),
    items: (items ?? []).map(shapeOrderItem),
  };
}

async function orderDetailTx(tx: Tx, ctx: Ctx, orderId: string) {
  const row = (await tx.query(
    `${orderSelect} where o.company_id = $1 and o.id = $2`,
    [ctx.companyId, orderId])).rows[0] as any;
  if (!row) return null;
  const items = (await tx.query(
    `${orderItemSelect}
     where oi.company_id = $1 and oi.purchase_order_id = $2
     order by oi.line_number, oi.created_at`,
    [ctx.companyId, orderId])).rows as any[];
  const receipts = (await tx.query(
    `${receiptSelect}
     where gr.company_id = $1 and gr.purchase_order_id = $2
     order by gr.created_at desc`,
    [ctx.companyId, orderId])).rows as any[];
  return {
    ...shapeOrder(row, items),
    receipts: receipts.map((r) => shapeReceipt(r)),
  };
}

export async function listPurchaseOrders(
  db: Database, ctx: Ctx,
  o: { q: string; page: number; pageSize: number; status?: string;
       supplierId?: string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `o.company_id = $1
      and (sup.name ilike $2 or cast(o.order_number as text) ilike $2)`;
    if (o.status) {
      params.push(o.status);
      where += ` and o.status = $${params.length}`;
    }
    if (o.supplierId) {
      params.push(o.supplierId);
      where += ` and o.supplier_id = $${params.length}`;
    }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from (${orderSelect} where ${where}) x`,
      params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `${orderSelect} where ${where}
       order by o.created_at desc, o.order_number desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    const items = [];
    for (const row of rows) {
      const orderItems = (await tx.query(
        `${orderItemSelect}
         where oi.company_id = $1 and oi.purchase_order_id = $2
         order by oi.line_number, oi.created_at`,
        [ctx.companyId, row.id])).rows as any[];
      items.push(shapeOrder(row, orderItems));
    }
    return { items, total, page: o.page, pageSize: o.pageSize,
             pages: Math.max(1, Math.ceil(total / o.pageSize)), role };
  });
}

export async function getPurchaseOrder(
  db: Database, ctx: Ctx, orderId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const detail = await orderDetailTx(tx, ctx, orderId);
    if (!detail) throw new ApiError(404, "nao_encontrado");
    return { ...detail, role };
  });
}

// ------------------------------------------------------------- pedido
async function loadSupplierTx(tx: Tx, ctx: Ctx, supplierId: string) {
  const supplier = (await tx.query(
    `select * from public.suppliers_operational
     where company_id = $1 and id = $2 and deleted_at is null`,
    [ctx.companyId, supplierId])).rows[0] as any;
  if (!supplier) throw new ApiError(404, "fornecedor_nao_encontrado",
    "Fornecedor não encontrado nesta empresa.");
  if (!supplier.is_active) throw new ApiError(409, "fornecedor_inativo",
    "Fornecedor inativo: reative o cadastro antes de comprar.");
  return supplier;
}

async function loadStockItemsTx(
  tx: Tx, ctx: Ctx, itemIds: string[],
): Promise<Map<string, any>> {
  const rows = (await tx.query(
    `select s.*, i.name as ingredient_name, i.density_g_per_ml,
            p.name as product_name, v.name as variant_name
     from public.stock_items s
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join public.product_variants_operational v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     where s.company_id = $1 and s.id = any($2::uuid[])
       and s.deleted_at is null`,
    [ctx.companyId, [...new Set(itemIds)]])).rows as any[];
  const map = new Map(rows.map((r) => [r.id, r]));
  for (const id of itemIds) {
    if (!map.has(id)) throw new ApiError(404, "item_nao_encontrado",
      "Item de estoque não encontrado nesta empresa.");
  }
  return map;
}

function convertOrThrow(
  qty: Dec, from: UnitCode, item: any,
): Dec {
  try {
    return convertQtyDec(qty, from, item.base_unit_code as UnitCode,
      item.density_g_per_ml === null
        ? null : String(item.density_g_per_ml));
  } catch {
    throw new ApiError(400, "conversao_invalida",
      `Conversão inválida para ${itemName(item)}: entre massa e volume, informe a densidade (g/ml) no cadastro; contagem não converte para massa/volume.`);
  }
}

/** Cria/edita rascunho. Totais e embalagem snapshot são do servidor. */
export async function savePurchaseOrder(
  db: Database, ctx: Ctx, data: any, orderId?: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      if (!data.items?.length)
        throw new ApiError(400, "pedido_sem_itens",
          "Informe ao menos um item no pedido.");
      // Origem estruturada/idempotência (Fase 6 etapa 3): repetir
      // a geração do rascunho (lista de compras da produção ou
      // reposição) devolve o pedido original, sem duplicar.
      if (!orderId && (data.idempotencyKey
        || (data.originType === "producao_lista_compras"
          && data.originId))) {
        const prior = (await tx.query(
          `select id from public.purchase_orders_operational
           where company_id = $1
             and ((idempotency_key is not null
                    and idempotency_key = $2)
               or (origin_type = 'producao_lista_compras'
                    and origin_id = $3 and supplier_id = $4))
           order by created_at limit 1`,
          [ctx.companyId, data.idempotencyKey ?? null,
            data.originId ?? null, data.supplierId])).rows[0] as any;
        if (prior) {
          const detail = await orderDetailTx(tx, ctx, prior.id);
          if (detail) return { ...detail, deduplicated: true };
        }
      }
      const supplier = await loadSupplierTx(tx, ctx, data.supplierId);
      let existing: any = null;
      if (orderId) {
        existing = (await tx.query(
          `select * from public.purchase_orders_operational
           where company_id = $1 and id = $2`,
          [ctx.companyId, orderId])).rows[0];
        if (!existing) throw new ApiError(404, "nao_encontrado");
        if (existing.status !== "rascunho")
          throw new ApiError(409, "pedido_nao_editavel",
            "Só rascunho se edita: cancele o restante ou crie outro pedido.");
        if (existing.supplier_id !== data.supplierId)
          throw new ApiError(400, "fornecedor_nao_muda",
            "Fornecedor do pedido não muda na edição: crie outro rascunho.");
      }
      const stockItems = await loadStockItemsTx(
        tx, ctx, data.items.map((i: any) => i.stockItemId));
      const preparedItems = [];
      for (const [index, line] of data.items.entries()) {
        const item = stockItems.get(line.stockItemId);
        if (!item.is_active)
          throw new ApiError(409, "item_inativo",
            `Item inativo não entra em pedido: ${itemName(item)}.`);
        if (!item.track_stock)
          throw new ApiError(409, "item_sem_controle_estoque",
            `Item sem controle de estoque ativado: ${itemName(item)}. Ative na política do item (owner/admin) antes de comprar.`);
        const orderedQty = Dec.from(line.orderedQty);
        if (!orderedQty.isPositive())
          throw new ApiError(400, "dados_invalidos",
            "Quantidade pedida precisa ser positiva.");
        // Valida a conversão já no pedido (embalagem -> unidade base).
        convertOrThrow(orderedQty, line.purchaseUnitCode, item);
        let supplierItem: any = null;
        if (line.supplierItemId) {
          supplierItem = (await tx.query(
            `select * from public.supplier_items
             where company_id = $1 and id = $2 and deleted_at is null`,
            [ctx.companyId, line.supplierItemId])).rows[0];
          if (!supplierItem
            || supplierItem.supplier_id !== data.supplierId
            || supplierItem.stock_item_id !== line.stockItemId)
            throw new ApiError(400, "embalagem_invalida",
              "Embalagem de referência não pertence a este fornecedor/item.");
        }
        const unitPrice = Dec.from(line.unitPrice);
        preparedItems.push({
          stockItemId: line.stockItemId,
          supplierItemId: line.supplierItemId ?? null,
          packageQty: supplierItem ? String(supplierItem.purchase_qty) : null,
          packageUnitCode: supplierItem?.purchase_unit_code ?? null,
          packagePrice: supplierItem
            ? String(supplierItem.purchase_price) : null,
          lineNumber: index + 1,
          orderedQty: orderedQty.format(6),
          purchaseUnitCode: line.purchaseUnitCode,
          unitPrice: unitPrice.format(6),
          lineTotal: orderedQty.mul(unitPrice).format(6),
          notes: line.notes ?? null,
        });
      }
      let totals;
      try {
        totals = purchaseTotals(
          preparedItems.map((i) => i.lineTotal),
          { freight: data.freightAmount ?? 0,
            discount: data.discountAmount ?? 0,
            otherCosts: data.otherCostsAmount ?? 0 });
      } catch {
        throw new ApiError(400, "desconto_maior_que_total",
          "Desconto maior que itens + frete + outros custos.");
      }
      const paymentTerms = data.paymentTerms === undefined
        ? (supplier.payment_terms ?? null) : data.paymentTerms;
      const header = [
        data.orderDate ?? null, data.expectedDeliveryDate ?? null,
        paymentTerms, totals.freight.format(2),
        totals.discount.format(2), totals.otherCosts.format(2),
        totals.subtotal.format(6), totals.total.format(6),
        data.notes ?? null, ctx.userId,
      ];
      let row: any;
      if (orderId) {
        row = (await tx.query(
          `update public.purchase_orders set
             order_date = coalesce($3::date, order_date),
             expected_delivery_date = $4, payment_terms = $5,
             freight_amount = $6, discount_amount = $7,
             other_costs_amount = $8, subtotal_amount = $9,
             total_amount = $10, notes = $11, updated_by = $12
           where company_id = $1 and id = $2 returning id, order_number`,
          [ctx.companyId, orderId, ...header])).rows[0];
        await tx.query(
          `delete from public.purchase_order_items
           where company_id = $1 and purchase_order_id = $2`,
          [ctx.companyId, orderId]);
      } else {
        row = (await tx.query(
          `insert into public.purchase_orders(
             company_id, supplier_id, order_number, order_date,
             expected_delivery_date, payment_terms, freight_amount,
             discount_amount, other_costs_amount, subtotal_amount,
             total_amount, notes, created_by, updated_by,
             origin_type, origin_id, idempotency_key, payload_hash)
           values ($1,$2,1,coalesce($3::date, current_date),$4,$5,$6,$7,
                   $8,$9,$10,$11,$12,$12,$13,$14,$15,$16) returning id, order_number`,
          [ctx.companyId, data.supplierId, ...header,
            data.originType ?? null, data.originId ?? null,
            data.idempotencyKey ?? null,
            data.payloadHash ?? null])).rows[0];
      }
      for (const item of preparedItems) {
        await tx.query(
          `insert into public.purchase_order_items(
             company_id, purchase_order_id, stock_item_id,
             supplier_item_id, package_qty, package_unit_code,
             package_price, line_number, ordered_qty,
             purchase_unit_code, unit_price, line_total, notes)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [ctx.companyId, row.id, item.stockItemId, item.supplierItemId,
           item.packageQty, item.packageUnitCode, item.packagePrice,
           item.lineNumber, item.orderedQty, item.purchaseUnitCode,
           item.unitPrice, item.lineTotal, item.notes]);
      }
      await audit(tx, ctx,
        orderId ? "update_purchase_order" : "create_purchase_order",
        "purchase_orders", row.id,
        { orderNumber: row.order_number, supplierId: data.supplierId,
          total: totals.total.format(6), items: preparedItems.length });
      const detail = await orderDetailTx(tx, ctx, row.id);
      if (!detail) throw new ApiError(500, "pedido_sem_retorno");
      return detail;
    });
  } catch (e) { mapPurchaseDbError(e); }
}

/** Enviar (rascunho -> enviado) e confirmar (enviado -> confirmado). */
export async function transitionPurchaseOrder(
  db: Database, ctx: Ctx, orderId: string, action: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      const order = (await tx.query(
        `select * from public.purchase_orders_operational
         where company_id = $1 and id = $2`,
        [ctx.companyId, orderId])).rows[0] as any;
      if (!order) throw new ApiError(404, "nao_encontrado");
      const expected = action === "enviar" ? "rascunho"
        : action === "confirmar" ? "enviado" : null;
      if (!expected) throw new ApiError(400, "acao_invalida");
      if (order.status !== expected)
        throw new ApiError(409, "transicao_invalida",
          action === "enviar"
            ? "Só rascunho pode ser enviado."
            : "Só pedido enviado pode ser confirmado.");
      const next = action === "enviar" ? "enviado" : "confirmado";
      await tx.query(
        `update public.purchase_orders set status = $3,
           sent_at = case when $3 = 'enviado' then now() else sent_at end,
           confirmed_at = case when $3 = 'confirmado' then now()
                               else confirmed_at end,
           updated_by = $4
         where company_id = $1 and id = $2`,
        [ctx.companyId, orderId, next, ctx.userId]);
      await audit(tx, ctx, `${action}_purchase_order`,
        "purchase_orders", orderId,
        { orderNumber: order.order_number, from: order.status, to: next });
      const detail = await orderDetailTx(tx, ctx, orderId);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return detail;
    });
  } catch (e) { mapPurchaseDbError(e); }
}

/**
 * Cancelar: sem recebimento, member+; com recebimento parcial, só
 * owner/admin e cancela o saldo restante com motivo (plano §2.6).
 */
export async function cancelPurchaseOrder(
  db: Database, ctx: Ctx, orderId: string, data: { reason: string },
) {
  try {
    if (!data.reason?.trim() || data.reason.trim().length < 3)
      throw new ApiError(400, "motivo_obrigatorio",
        "Cancelamento exige motivo.");
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`purchase-order:${ctx.companyId}:${orderId}`]);
      const order = (await tx.query(
        `select * from public.purchase_orders_operational
         where company_id = $1 and id = $2`,
        [ctx.companyId, orderId])).rows[0] as any;
      if (!order) throw new ApiError(404, "nao_encontrado");
      if (order.status === "cancelado")
        throw new ApiError(409, "pedido_cancelado",
          "Pedido já está cancelado.");
      if (order.status === "recebido")
        throw new ApiError(409, "pedido_recebido",
          "Pedido totalmente recebido não cancela: estorne o recebimento, se for o caso.");
      const posted = (await tx.query(
        `select count(*) as total from public.goods_receipts_operational
         where company_id = $1 and purchase_order_id = $2
           and status = 'postado'`,
        [ctx.companyId, orderId])).rows[0] as any;
      const hasReceipt = Number(posted.total) > 0;
      if (hasReceipt) requireAdmin(role);
      const items = (await tx.query(
        `select * from public.purchase_order_items_operational
         where company_id = $1 and purchase_order_id = $2`,
        [ctx.companyId, orderId])).rows as any[];
      let cancelledRemaining = Dec.zero();
      for (const item of items) {
        const remaining = dec(item.ordered_qty)
          .sub(item.received_qty).sub(item.cancelled_qty);
        if (remaining.isPositive()) {
          cancelledRemaining = cancelledRemaining.add(remaining);
          await tx.query(
            `update public.purchase_order_items
             set cancelled_qty = cancelled_qty + $3
             where company_id = $1 and id = $2`,
            [ctx.companyId, item.id, remaining.format(6)]);
        }
      }
      await tx.query(
        `update public.purchase_orders set status = 'cancelado',
           cancelled_at = now(), cancelled_by = $3,
           cancel_reason = $4, updated_by = $3
         where company_id = $1 and id = $2`,
        [ctx.companyId, orderId, ctx.userId, data.reason.trim()]);
      await audit(tx, ctx, "cancel_purchase_order", "purchase_orders",
        orderId, { orderNumber: order.order_number,
                   reason: data.reason.trim(), hasReceipt,
                   cancelledRemaining: cancelledRemaining.toString() });
      const detail = await orderDetailTx(tx, ctx, orderId);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return detail;
    });
  } catch (e) { mapPurchaseDbError(e); }
}

// --------------------------------------------------------- recebimentos
const receiptSelect = `
  select gr.*, sup.name as supplier_name,
    o.order_number as purchase_order_number
  from public.goods_receipts_operational gr
  join public.suppliers_operational sup
    on sup.company_id = gr.company_id and sup.id = gr.supplier_id
  left join public.purchase_orders_operational o
    on o.company_id = gr.company_id and o.id = gr.purchase_order_id`;

const receiptItemSelect = `
  select gri.*, s.item_kind, i.name as ingredient_name,
    p.name as product_name, v.name as variant_name,
    lot.id as stock_lot_id, lot.lot_code as stock_lot_code
  from public.goods_receipt_items_operational gri
  join public.stock_items s
    on s.company_id = gri.company_id and s.id = gri.stock_item_id
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  left join public.stock_lots_operational lot
    on lot.company_id = gri.company_id
   and lot.goods_receipt_item_id = gri.id`;

function shapeReceiptItem(r: any) {
  return {
    id: r.id,
    goodsReceiptId: r.goods_receipt_id,
    purchaseOrderItemId: r.purchase_order_item_id,
    stockItemId: r.stock_item_id,
    itemName: itemName(r),
    itemKind: r.item_kind,
    supplierItemId: r.supplier_item_id,
    lineNumber: r.line_number,
    acceptedQty: num(r.accepted_qty),
    rejectedQty: num(r.rejected_qty),
    rejectionReason: r.rejection_reason,
    purchaseUnitCode: r.purchase_unit_code,
    unitPrice: num(r.unit_price),
    goodsAmount: num(r.goods_amount),
    allocatedFreight: num(r.allocated_freight),
    allocatedDiscount: num(r.allocated_discount),
    allocatedOtherCosts: num(r.allocated_other_costs),
    acquisitionTotalAmount: num(r.acquisition_total_amount),
    acceptedQtyBase: num(r.accepted_qty_base),
    baseUnitCode: r.base_unit_code,
    acquisitionUnitCostBase: num(r.acquisition_unit_cost_base),
    lotCode: r.lot_code,
    expiresAt: dateOnlyStr(r.expires_at),
    manufacturedAt: dateOnlyStr(r.manufactured_at),
    stockLotId: r.stock_lot_id ?? null,
    priceHistoryId: r.price_history_id,
    notes: r.notes,
    acceptedQtyFormatted: fmtQty(String(r.accepted_qty)),
    rejectedQtyFormatted: fmtQty(String(r.rejected_qty)),
    goodsAmountFormatted: fmtBrl(String(r.goods_amount)),
    allocatedFreightFormatted: fmtBrl(String(r.allocated_freight)),
    allocatedDiscountFormatted: fmtBrl(String(r.allocated_discount)),
    allocatedOtherCostsFormatted: fmtBrl(String(r.allocated_other_costs)),
    acquisitionTotalFormatted: fmtBrl(String(r.acquisition_total_amount)),
    acquisitionUnitCostFormatted: fmtUnitCost(
      String(r.acquisition_unit_cost_base)),
  };
}

function shapeReceipt(r: any, items?: any[]) {
  return {
    id: r.id,
    purchaseOrderId: r.purchase_order_id,
    purchaseOrderNumber: r.purchase_order_number ?? null,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    status: r.status,
    receivedAt: r.received_at,
    documentNumber: r.document_number,
    reason: r.reason,
    notes: r.notes,
    freightAmount: num(r.freight_amount),
    discountAmount: num(r.discount_amount),
    otherCostsAmount: num(r.other_costs_amount),
    subtotalAmount: num(r.subtotal_amount),
    totalAmount: num(r.total_amount),
    stockOperationId: r.stock_operation_id,
    reversalOperationId: r.reversal_operation_id,
    reversedAt: r.reversed_at,
    reversalReason: r.reversal_reason,
    createdBy: r.created_by,
    createdAt: r.created_at,
    subtotalFormatted: fmtBrl(String(r.subtotal_amount)),
    totalFormatted: fmtBrl(String(r.total_amount)),
    freightFormatted: fmtBrl(String(r.freight_amount)),
    discountFormatted: fmtBrl(String(r.discount_amount)),
    otherCostsFormatted: fmtBrl(String(r.other_costs_amount)),
    items: (items ?? []).map(shapeReceiptItem),
  };
}

async function receiptDetailTx(tx: Tx, ctx: Ctx, receiptId: string) {
  const row = (await tx.query(
    `${receiptSelect} where gr.company_id = $1 and gr.id = $2`,
    [ctx.companyId, receiptId])).rows[0] as any;
  if (!row) return null;
  const items = (await tx.query(
    `${receiptItemSelect}
     where gri.company_id = $1 and gri.goods_receipt_id = $2
     order by gri.line_number, gri.created_at`,
    [ctx.companyId, receiptId])).rows as any[];
  return {
    ...shapeReceipt(row, items),
    finance: await receiptFinanceSummaryTx(tx, ctx, receiptId),
  };
}

export async function listGoodsReceipts(
  db: Database, ctx: Ctx,
  o: { q: string; page: number; pageSize: number;
       purchaseOrderId?: string; supplierId?: string; status?: string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `gr.company_id = $1
      and (sup.name ilike $2
           or coalesce(gr.document_number, '') ilike $2)`;
    if (o.purchaseOrderId) {
      params.push(o.purchaseOrderId);
      where += ` and gr.purchase_order_id = $${params.length}`;
    }
    if (o.supplierId) {
      params.push(o.supplierId);
      where += ` and gr.supplier_id = $${params.length}`;
    }
    if (o.status) {
      params.push(o.status);
      where += ` and gr.status = $${params.length}`;
    }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from (${receiptSelect} where ${where}) x`,
      params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `${receiptSelect} where ${where}
       order by gr.created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    const items = [];
    for (const row of rows) {
      const detail = await receiptDetailTx(tx, ctx, row.id);
      if (detail) items.push(detail);
    }
    return { items, total, page: o.page, pageSize: o.pageSize,
             pages: Math.max(1, Math.ceil(total / o.pageSize)), role };
  });
}

export async function getGoodsReceipt(
  db: Database, ctx: Ctx, receiptId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const detail = await receiptDetailTx(tx, ctx, receiptId);
    if (!detail) throw new ApiError(404, "nao_encontrado");
    return { ...detail, role };
  });
}

async function currentIngredientPriceTx(
  tx: Tx, ctx: Ctx, ingredientId: string,
) {
  return (await tx.query(
    `select * from public.ingredient_price_history
     where company_id = $1 and ingredient_id = $2 and deleted_at is null
       and valid_from <= now() and (valid_to is null or valid_to > now())
     order by valid_from desc, created_at desc limit 1`,
    [ctx.companyId, ingredientId])).rows[0] as any;
}

/**
 * Posta o recebimento numa transação só (ver cabeçalho do arquivo).
 * Retry com a mesma chave/conteúdo devolve o recebimento original sem
 * duplicar entrada, histórico ou revisão; mesma chave com outro
 * conteúdo é conflito 409.
 */
export async function createGoodsReceipt(
  db: Database, ctx: Ctx, data: any,
) {
  try {
    if (!data.items?.length)
      throw new ApiError(400, "recebimento_sem_itens",
        "Informe ao menos um item conferido.");
    const receivedAt = data.receivedAt
      ? new Date(data.receivedAt) : new Date();
    if (Number.isNaN(receivedAt.getTime())
      || receivedAt.getTime() > Date.now() + 86_400_000)
      throw new ApiError(400, "data_invalida",
        "Data do recebimento inválida ou futura.");
    const hash = hashPayload({
      purchaseOrderId: data.purchaseOrderId ?? null,
      supplierId: data.supplierId ?? null,
      reason: data.reason ?? null,
      receivedAt: data.receivedAt ?? null,
      documentNumber: data.documentNumber ?? null,
      notes: data.notes ?? null,
      freightAmount: data.freightAmount ?? 0,
      discountAmount: data.discountAmount ?? 0,
      otherCostsAmount: data.otherCostsAmount ?? 0,
      items: data.items.map((i: any) => ({
        purchaseOrderItemId: i.purchaseOrderItemId ?? null,
        stockItemId: i.stockItemId ?? null,
        supplierItemId: i.supplierItemId ?? null,
        acceptedQty: i.acceptedQty,
        rejectedQty: i.rejectedQty ?? 0,
        rejectionReason: i.rejectionReason ?? null,
        purchaseUnitCode: i.purchaseUnitCode ?? null,
        unitPrice: i.unitPrice ?? null,
        lotCode: i.lotCode ?? null,
        expiresAt: i.expiresAt ?? null,
        manufacturedAt: i.manufacturedAt ?? null,
        notes: i.notes ?? null,
      })),
    });

    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`goods-receipt:${ctx.companyId}:${data.idempotencyKey}`]);
      const existing = (await tx.query(
        `select id, payload_hash from public.goods_receipts_operational
         where company_id = $1 and idempotency_key = $2`,
        [ctx.companyId, data.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash)
          throw new ApiError(409, "idempotencia_conflito",
            "Esta chave de idempotência já foi usada com outro recebimento. Recarregue e tente de novo.");
        await integrateGoodsReceiptTx(tx, ctx, existing.id,
          { now: receivedAt });
        const existingRow = (await tx.query(
          `select status from public.goods_receipts_operational
           where company_id=$1 and id=$2`,
          [ctx.companyId, existing.id])).rows[0] as any;
        if (existingRow?.status === "estornado") {
          await integrateGoodsReceiptReversalTx(
            tx, ctx, existing.id, { now: receivedAt });
        }
        const detail = await receiptDetailTx(tx, ctx, existing.id);
        if (!detail) throw new ApiError(404, "nao_encontrado");
        return { ...detail, deduplicated: true,
                 pricingReviewsCreated: 0, priceHistoryIds: [] };
      }

      // Pedido (com trava) ou compra avulsa com fornecedor + motivo.
      let order: any = null;
      let orderItems = new Map<string, any>();
      let supplierId: string;
      if (data.purchaseOrderId) {
        await tx.query(
          `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
          [`purchase-order:${ctx.companyId}:${data.purchaseOrderId}`]);
        order = (await tx.query(
          `select * from public.purchase_orders_operational
           where company_id = $1 and id = $2`,
          [ctx.companyId, data.purchaseOrderId])).rows[0];
        if (!order) throw new ApiError(404, "pedido_nao_encontrado",
          "Pedido de compra não encontrado nesta empresa.");
        if (!["enviado", "confirmado", "parcialmente_recebido"]
            .includes(order.status))
          throw new ApiError(409, "pedido_nao_recebivel",
            order.status === "rascunho"
              ? "Pedido em rascunho não recebe: envie/confirme antes."
              : `Pedido ${order.status} não recebe mais.`);
        supplierId = order.supplier_id;
        if (data.supplierId && data.supplierId !== supplierId)
          throw new ApiError(400, "fornecedor_divergente",
            "Fornecedor do recebimento difere do fornecedor do pedido.");
        const rows = (await tx.query(
          `${orderItemSelect}
           where oi.company_id = $1 and oi.purchase_order_id = $2`,
          [ctx.companyId, order.id])).rows as any[];
        // GestConfeita 2.7: preço unitário real das linhas
        // vem da função definer da 045 (na view operacional
        // vem mascarado sem liberação financeira); o
        // recebimento computa com o valor real sem expor o
        // preço no shape de quem não tem liberação.
        const priceRows = (await tx.query(
          `select * from app.purchase_order_item_prices($1, $2)`,
          [ctx.companyId, order.id])).rows as any[];
        const priceByItem = new Map(priceRows.map((r) => [
          r.id ?? r.purchase_order_item_id,
          r.unit_price ?? r.price,
        ]));
        for (const r of rows) {
          if (priceByItem.has(r.id))
            r.unit_price = priceByItem.get(r.id);
        }
        orderItems = new Map(rows.map((r) => [r.id, r]));
      } else {
        if (!data.supplierId || !data.reason?.trim())
          throw new ApiError(400, "compra_avulsa_invalida",
            "Compra avulsa exige fornecedor e motivo.");
        supplierId = data.supplierId;
      }
      await loadSupplierTx(tx, ctx, supplierId);

      // Prepara linhas conferidas (conversão embalagem -> base).
      const prepared: any[] = [];
      for (const [index, line] of data.items.entries()) {
        const orderItem = line.purchaseOrderItemId
          ? orderItems.get(line.purchaseOrderItemId) : null;
        if (line.purchaseOrderItemId && !orderItem)
          throw new ApiError(400, "linha_pedido_invalida",
            "Linha não pertence a este pedido de compra.");
        if (order && !line.purchaseOrderItemId)
          throw new ApiError(400, "linha_pedido_obrigatoria",
            "Recebimento de pedido confere linha a linha do pedido.");
        const stockItemId = orderItem?.stock_item_id ?? line.stockItemId;
        if (!stockItemId)
          throw new ApiError(400, "item_obrigatorio",
            "Informe o item de estoque da compra avulsa.");
        if (line.stockItemId && line.stockItemId !== stockItemId)
          throw new ApiError(400, "item_divergente",
            "Item informado difere do item da linha do pedido.");
        const acceptedQty = Dec.from(line.acceptedQty ?? 0);
        const rejectedQty = Dec.from(line.rejectedQty ?? 0);
        if (acceptedQty.isNegative() || rejectedQty.isNegative()
          || acceptedQty.add(rejectedQty).isZero())
          throw new ApiError(400, "quantidade_invalida",
            "Informe quantidade aceita e/ou recusada positiva.");
        if (rejectedQty.isPositive() && !line.rejectionReason?.trim())
          throw new ApiError(400, "motivo_recusa_obrigatorio",
            "Quantidade recusada exige motivo (fica fora do estoque).");
        if (orderItem) {
          const remaining = dec(orderItem.ordered_qty)
            .sub(orderItem.received_qty).sub(orderItem.cancelled_qty);
          if (acceptedQty.cmp(remaining) > 0)
            throw new ApiError(409, "recebido_maior_que_pedido",
              `Aceito maior que o restante do pedido para ${itemName(orderItem)}: restante ${remaining} ${orderItem.purchase_unit_code}.`,
              { purchaseOrderItemId: orderItem.id,
                remaining: remaining.toString() });
        }
        const purchaseUnitCode = (line.purchaseUnitCode
          ?? orderItem?.purchase_unit_code) as UnitCode | undefined;
        if (!purchaseUnitCode)
          throw new ApiError(400, "unidade_compra_obrigatoria",
            "Informe a unidade de compra da linha.");
        const unitPrice = line.unitPrice === null
            || line.unitPrice === undefined
          ? (orderItem ? dec(orderItem.unit_price) : null)
          : Dec.from(line.unitPrice);
        if (unitPrice === null || unitPrice.isNegative())
          throw new ApiError(400, "preco_obrigatorio",
            "Informe o preço real por unidade de compra.");
        prepared.push({
          id: randomUUID(),
          lineNumber: index + 1,
          orderItem, stockItemId,
          supplierItemId: line.supplierItemId
            ?? orderItem?.supplier_item_id ?? null,
          acceptedQty, rejectedQty,
          rejectionReason: line.rejectionReason ?? null,
          purchaseUnitCode, unitPrice,
          lotCode: line.lotCode ?? null,
          expiresAt: line.expiresAt ?? null,
          manufacturedAt: line.manufacturedAt ?? null,
          notes: line.notes ?? null,
        });
      }
      const stockItems = await loadStockItemsTx(
        tx, ctx, prepared.map((l) => l.stockItemId));
      for (const line of prepared) {
        const item = stockItems.get(line.stockItemId);
        line.stockItem = item;
        if (line.acceptedQty.isPositive()) {
          if (!item.is_active)
            throw new ApiError(409, "item_inativo",
              `Item inativo não recebe estoque: ${itemName(item)}.`);
          if (!item.track_stock)
            throw new ApiError(409, "item_sem_controle_estoque",
              `Item sem controle de estoque ativado: ${itemName(item)}. Ative na política do item (owner/admin) antes de receber.`);
          if (item.lot_tracking === "obrigatorio"
            && (!line.lotCode || !line.expiresAt))
            throw new ApiError(400, "lote_obrigatorio",
              `${itemName(item)} exige código do lote e validade no recebimento.`);
          if (item.lot_tracking === "nenhum"
            && (line.lotCode || line.expiresAt))
            throw new ApiError(400, "politica_lote",
              `${itemName(item)} não controla lote: não informe código/validade.`);
        }
        line.acceptedQtyBase = line.acceptedQty.isPositive()
          ? convertOrThrow(line.acceptedQty, line.purchaseUnitCode, item)
          : Dec.zero();
        line.goodsAmount = line.acceptedQty.mul(line.unitPrice);
        if (line.supplierItemId) {
          const link = (await tx.query(
            `select * from public.supplier_items
             where company_id = $1 and id = $2 and deleted_at is null`,
            [ctx.companyId, line.supplierItemId])).rows[0] as any;
          if (!link || link.supplier_id !== supplierId
            || link.stock_item_id !== line.stockItemId)
            throw new ApiError(400, "embalagem_invalida",
              "Embalagem de referência não pertence a este fornecedor/item.");
          line.supplierItem = link;
        }
      }

      // Rateio exato sobre o valor aceito (recusada fora do custo).
      let allocation;
      try {
        allocation = allocatePurchaseCosts(
          prepared.map((l) => ({
            goodsAmount: l.goodsAmount, qtyBase: l.acceptedQtyBase })),
          { freight: data.freightAmount ?? 0,
            discount: data.discountAmount ?? 0,
            otherCosts: data.otherCostsAmount ?? 0 });
      } catch {
        throw new ApiError(400, "desconto_maior_que_total",
          "Desconto maior que itens aceitos + frete + outros custos.");
      }
      prepared.forEach((line, index) => {
        const a = allocation.lines[index];
        line.allocatedFreight = a.allocatedFreight;
        line.allocatedDiscount = a.allocatedDiscount;
        line.allocatedOtherCosts = a.allocatedOtherCosts;
        line.acquisitionTotal = a.acquisitionTotal;
        line.acquisitionUnitCostBase = line.acceptedQtyBase.isPositive()
          ? a.acquisitionTotal.div(line.acceptedQtyBase) : Dec.zero();
        if (line.acceptedQty.isPositive()
          && a.acquisitionTotal.isZero()
          && !data.notes?.trim() && !data.reason?.trim())
          throw new ApiError(400, "custo_zero_exige_motivo",
            `Recebimento com custo zero (${itemName(line.stockItem)}) exige motivo nas observações (doação/amostra).`);
      });

      // Impacto na precificação: foto antes, por ingrediente afetado.
      const impacts = new Map<string, any>();
      for (const line of prepared) {
        const ingredientId = line.stockItem.ingredient_id;
        if (ingredientId && line.acceptedQty.isPositive()
          && !impacts.has(ingredientId)) {
          impacts.set(ingredientId,
            await captureIngredientImpactTx(tx, ctx, ingredientId));
        }
      }

      const receiptId = randomUUID();
      // Histórico fonte `compra`: uma vez por item recebido, quando o
      // custo de aquisição (6 casas) muda em relação ao vigente.
      const priceHistoryIds: string[] = [];
      const lastHistoryByIngredient = new Map<string, string>();
      for (const line of prepared) {
        line.priceHistoryId = null;
        const ingredientId = line.stockItem.ingredient_id;
        if (!ingredientId || !line.acceptedQty.isPositive()) continue;
        const unitCostBase = line.acquisitionUnitCostBase.format(6);
        const current = await currentIngredientPriceTx(
          tx, ctx, ingredientId);
        if (current
          && dec(current.unit_cost_base).equals(unitCostBase)) continue;
        const historyId = randomUUID();
        await tx.query(
          `insert into public.ingredient_price_history(
             id, company_id, ingredient_id, supplier_id, purchase_qty,
             purchase_unit_code, purchase_price, unit_cost_base, source,
             valid_from, notes, created_by, goods_receipt_item_id,
             created_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,'compra',now(),$9,$10,$11,
                   clock_timestamp())`,
          [historyId, ctx.companyId, ingredientId, supplierId,
           line.acceptedQty.format(4), line.purchaseUnitCode,
           line.acquisitionTotal.format(2), unitCostBase,
           `Recebimento de compra ${order
             ? `do pedido nº ${order.order_number}` : "avulso"}`,
           ctx.userId, line.id]);
        line.priceHistoryId = historyId;
        priceHistoryIds.push(historyId);
        lastHistoryByIngredient.set(ingredientId, historyId);
      }

      await tx.query(
        `insert into public.goods_receipts(
           id, company_id, purchase_order_id, supplier_id, received_at,
           document_number, reason, notes, freight_amount,
           discount_amount, other_costs_amount, subtotal_amount,
           total_amount, idempotency_key, payload_hash, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [receiptId, ctx.companyId, order?.id ?? null, supplierId,
         receivedAt.toISOString(), data.documentNumber ?? null,
         data.reason ?? null, data.notes ?? null,
         allocation.totals.freight.format(2),
         allocation.totals.discount.format(2),
         allocation.totals.otherCosts.format(2),
         allocation.totals.subtotal.format(6),
         allocation.totals.total.format(6),
         data.idempotencyKey, hash, ctx.userId]);
      for (const line of prepared) {
        await tx.query(
          `insert into public.goods_receipt_items(
             id, company_id, goods_receipt_id, purchase_order_item_id,
             stock_item_id, supplier_item_id, line_number, accepted_qty,
             rejected_qty, rejection_reason, purchase_unit_code,
             unit_price, goods_amount, allocated_freight,
             allocated_discount, allocated_other_costs,
             acquisition_total_amount, accepted_qty_base, base_unit_code,
             acquisition_unit_cost_base, lot_code, expires_at,
             manufactured_at, price_history_id, notes)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
                   $16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
          [line.id, ctx.companyId, receiptId,
           line.orderItem?.id ?? null, line.stockItemId,
           line.supplierItemId, line.lineNumber,
           line.acceptedQty.format(6), line.rejectedQty.format(6),
           line.rejectionReason, line.purchaseUnitCode,
           line.unitPrice.format(6), line.goodsAmount.format(6),
           line.allocatedFreight.format(6),
           line.allocatedDiscount.format(6),
           line.allocatedOtherCosts.format(6),
           line.acquisitionTotal.format(6),
           line.acceptedQtyBase.format(6),
           line.stockItem.base_unit_code,
           line.acquisitionUnitCostBase.format(10),
           line.lotCode, line.expiresAt, line.manufacturedAt,
           line.priceHistoryId, line.notes]);
      }

      // Entrada no livro-razão (só aceitas), mesma transação.
      const acceptedLines = prepared.filter(
        (l) => l.acceptedQty.isPositive());
      let operation: any = null;
      if (acceptedLines.length) {
        const existingLots = new Set(((await tx.query(
          `select id from public.stock_lots_operational
           where company_id = $1 and stock_item_id = any($2::uuid[])`,
          [ctx.companyId,
           [...new Set(acceptedLines.map((l) => l.stockItemId))]],
        )).rows as any[]).map((r) => r.id));
        operation = await postStockOperationTx(tx, ctx, {
          operationKind: "recebimento_compra",
          idempotencyKey: `goods-receipt:${data.idempotencyKey}`,
          sourceType: "goods_receipt",
          sourceId: receiptId,
          sourceKind: "recebimento_compra",
          reasonCode: order ? "recebimento_pedido" : "compra_avulsa",
          reasonNotes: data.notes ?? data.reason ?? null,
          occurredAt: receivedAt.toISOString(),
          lines: acceptedLines.map((line) => ({
            stockItemId: line.stockItemId,
            qty: line.acceptedQtyBase.format(6),
            unitCode: line.stockItem.base_unit_code as UnitCode,
            unitCost: line.acquisitionUnitCostBase.format(10),
            lotCode: line.lotCode,
            expiresAt: line.expiresAt,
            manufacturedAt: line.manufacturedAt,
            supplierId,
          })),
        });
        await tx.query(
          `update public.goods_receipts set stock_operation_id = $3
           where company_id = $1 and id = $2`,
          [ctx.companyId, receiptId, operation.id]);
        // Lote novo nasce vinculado ao item do recebimento; lote
        // implícito/existente compartilhado não é religado.
        const newLotLines = (operation.lines as any[])
          .filter((l) => !existingLots.has(l.lotId));
        for (const line of acceptedLines) {
          // Sem código/validade a entrada usa o lote padrão implícito
          // compartilhado, que não pertence a uma entrega só.
          if (!line.lotCode && !line.expiresAt) continue;
          const match = newLotLines.find((l) =>
            l.stockItemId === line.stockItemId
            && (l.lotCode ?? null) === (line.lotCode ?? null));
          if (match) {
            await tx.query(
              `select app.link_stock_lot_receipt_item($1,$2,$3)`,
              [ctx.companyId, match.lotId, line.id]);
            newLotLines.splice(newLotLines.indexOf(match), 1);
          }
        }
      }

      // Quantidades/status do pedido.
      if (order) {
        for (const line of prepared) {
          if (!line.orderItem || !line.acceptedQty.isPositive()) continue;
          await tx.query(
            `update public.purchase_order_items
             set received_qty = received_qty + $3
             where company_id = $1 and id = $2`,
            [ctx.companyId, line.orderItem.id,
             line.acceptedQty.format(6)]);
        }
        const items = (await tx.query(
          `select ordered_qty, received_qty, cancelled_qty
           from public.purchase_order_items_operational
           where company_id = $1 and purchase_order_id = $2`,
          [ctx.companyId, order.id])).rows as any[];
        const status = purchaseOrderStatusFromQuantities(
          items.map((i) => ({ orderedQty: String(i.ordered_qty),
            receivedQty: String(i.received_qty),
            cancelledQty: String(i.cancelled_qty) })),
          order.status);
        await tx.query(
          `update public.purchase_orders set status = $3, updated_by = $4
           where company_id = $1 and id = $2`,
          [ctx.companyId, order.id, status, ctx.userId]);
      }

      // Última compra/preço do item fornecido (cria vínculo se faltar).
      for (const line of acceptedLines) {
        // Embalagem do vínculo existente manda no preço da última
        // compra; sem vínculo, usa o snapshot do pedido ou o aceito.
        const existingLink = line.supplierItem ?? (await tx.query(
          `select * from public.supplier_items
           where company_id = $1 and supplier_id = $2
             and stock_item_id = $3 and deleted_at is null`,
          [ctx.companyId, supplierId, line.stockItemId])).rows[0];
        const packageQty = existingLink
          ? dec(existingLink.purchase_qty)
          : line.orderItem?.package_qty
            ? dec(line.orderItem.package_qty) : line.acceptedQty;
        const packageUnit = existingLink?.purchase_unit_code
          ?? line.orderItem?.package_unit_code
          ?? line.purchaseUnitCode;
        const packagePrice = line.unitPrice.mul(
          convertOrThrow(packageQty, packageUnit, line.stockItem)
            .div(line.acceptedQtyBase).mul(line.acceptedQty));
        await tx.query(
          `insert into public.supplier_items(
             company_id, supplier_id, stock_item_id, purchase_qty,
             purchase_unit_code, purchase_price, is_preferred,
             last_purchase_at, last_purchase_price)
           values ($1,$2,$3,$4,$5,$6,false,$7,$8)
           on conflict (company_id, supplier_id, stock_item_id)
             where deleted_at is null
           do update set last_purchase_at = excluded.last_purchase_at,
             last_purchase_price = excluded.last_purchase_price`,
          [ctx.companyId, supplierId, line.stockItemId,
           packageQty.format(6), packageUnit, packagePrice.format(2),
           receivedAt.toISOString(), packagePrice.format(2)]);
      }

      // Revisões de precificação (preço de venda intacto).
      let pricingReviewsCreated = 0;
      for (const [ingredientId, historyId]
          of lastHistoryByIngredient) {
        const impact = impacts.get(ingredientId);
        if (!impact) continue;
        pricingReviewsCreated += await generatePricingReviewsTx(
          tx, ctx, {
            triggerKind: "preco_ingrediente",
            triggerRefId: historyId,
            before: impact.before,
            variantIds: impact.variantIds,
          });
      }

      await integrateGoodsReceiptTx(tx, ctx, receiptId,
        { now: receivedAt });
      await audit(tx, ctx, "create_goods_receipt", "goods_receipts",
        receiptId, {
          purchaseOrderId: order?.id ?? null,
          orderNumber: order?.order_number ?? null,
          supplierId, total: allocation.totals.total.format(6),
          stockOperationId: operation?.id ?? null,
          priceHistoryIds, pricingReviewsCreated,
          lines: prepared.map((l) => ({
            stockItemId: l.stockItemId,
            acceptedQty: l.acceptedQty.toString(),
            rejectedQty: l.rejectedQty.toString(),
            purchaseUnitCode: l.purchaseUnitCode,
            acquisitionTotal: l.acquisitionTotal.format(6),
          })),
        });
      const detail = await receiptDetailTx(tx, ctx, receiptId);
      if (!detail) throw new ApiError(500, "recebimento_sem_retorno");
      return { ...detail, deduplicated: false, pricingReviewsCreated,
               priceHistoryIds };
    });
  } catch (e) { mapPurchaseDbError(e); }
}

/**
 * Estorno de recebimento: estorno comum da operação de entrada
 * (owner/admin, motivo, saldo do lote), recalculando quantidades/
 * status do pedido e custo médio, sem apagar o recebimento.
 * Entrada já consumida bloqueia com explicação (sem parcial escondido).
 */
export async function reverseGoodsReceipt(
  db: Database, ctx: Ctx, receiptId: string,
  input: { idempotencyKey: string; reasonCode: string;
           reasonNotes?: string | null },
) {
  try {
    if (!input.reasonCode?.trim())
      throw new ApiError(400, "motivo_obrigatorio",
        "Estorno de recebimento exige motivo codificado.");
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`goods-receipt-reverse:${ctx.companyId}:${receiptId}`]);
      const receipt = (await tx.query(
        `select * from public.goods_receipts_operational
         where company_id = $1 and id = $2`,
        [ctx.companyId, receiptId])).rows[0] as any;
      if (!receipt) throw new ApiError(404, "nao_encontrado");
      if (receipt.status === "estornado") {
        // Retry idempotente do mesmo estorno devolve o estado atual.
        const reversal = receipt.reversal_operation_id
          ? (await tx.query(
              `select idempotency_key from public.stock_operations_operational
               where company_id = $1 and id = $2`,
              [ctx.companyId, receipt.reversal_operation_id],
            )).rows[0] as any
          : null;
        if (!receipt.stock_operation_id
          || reversal?.idempotency_key
            === `goods-receipt-reverse:${input.idempotencyKey}`) {
          await integrateGoodsReceiptTx(tx, ctx, receiptId);
          await integrateGoodsReceiptReversalTx(tx, ctx, receiptId);
          const detail = await receiptDetailTx(tx, ctx, receiptId);
          if (!detail) throw new ApiError(404, "nao_encontrado");
          return { ...detail, deduplicated: true };
        }
        throw new ApiError(409, "recebimento_estornado",
          "Recebimento já estornado.");
      }
      let reversal: any = null;
      if (receipt.stock_operation_id) {
        reversal = await reverseStockOperationTx(
          tx, ctx, receipt.stock_operation_id, {
            idempotencyKey:
              `goods-receipt-reverse:${input.idempotencyKey}`,
            reasonCode: input.reasonCode,
            reasonNotes: input.reasonNotes ?? null,
          });
      }
      const items = (await tx.query(
        `select * from public.goods_receipt_items_operational
         where company_id = $1 and goods_receipt_id = $2`,
        [ctx.companyId, receiptId])).rows as any[];
      if (receipt.purchase_order_id) {
        await tx.query(
          `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
          [`purchase-order:${ctx.companyId}:${receipt.purchase_order_id}`]);
        for (const item of items) {
          if (!item.purchase_order_item_id
            || !dec(item.accepted_qty).isPositive()) continue;
          await tx.query(
            `update public.purchase_order_items
             set received_qty = received_qty - $3
             where company_id = $1 and id = $2`,
            [ctx.companyId, item.purchase_order_item_id,
             String(item.accepted_qty)]);
        }
        const order = (await tx.query(
          `select * from public.purchase_orders_operational
           where company_id = $1 and id = $2`,
          [ctx.companyId, receipt.purchase_order_id])).rows[0] as any;
        const orderItems = (await tx.query(
          `select ordered_qty, received_qty, cancelled_qty
           from public.purchase_order_items_operational
           where company_id = $1 and purchase_order_id = $2`,
          [ctx.companyId, receipt.purchase_order_id])).rows as any[];
        const status = purchaseOrderStatusFromQuantities(
          orderItems.map((i) => ({ orderedQty: String(i.ordered_qty),
            receivedQty: String(i.received_qty),
            cancelledQty: String(i.cancelled_qty) })),
          order.status);
        await tx.query(
          `update public.purchase_orders set status = $3, updated_by = $4
           where company_id = $1 and id = $2`,
          [ctx.companyId, receipt.purchase_order_id, status, ctx.userId]);
      }
      await tx.query(
        `update public.goods_receipts set status = 'estornado',
           reversal_operation_id = $3, reversed_at = now(),
           reversed_by = $4, reversal_reason = $5
         where company_id = $1 and id = $2`,
        [ctx.companyId, receiptId, reversal?.id ?? null, ctx.userId,
         input.reasonNotes?.trim()
           ? `${input.reasonCode}: ${input.reasonNotes.trim()}`
           : input.reasonCode]);
      // Última compra volta ao recebimento postado anterior (se houver).
      for (const item of items) {
        if (!dec(item.accepted_qty).isPositive()) continue;
        const previous = (await tx.query(
          `select gri.unit_price, gri.purchase_unit_code,
                  gri.accepted_qty, gr.received_at,
                  si.purchase_qty as package_qty,
                  si.purchase_unit_code as package_unit_code
           from public.goods_receipt_items_operational gri
           join public.goods_receipts_operational gr
             on gr.company_id = gri.company_id
            and gr.id = gri.goods_receipt_id
           left join public.supplier_items si
             on si.company_id = gri.company_id
            and si.supplier_id = gr.supplier_id
            and si.stock_item_id = gri.stock_item_id
            and si.deleted_at is null
           where gri.company_id = $1 and gr.supplier_id = $2
             and gri.stock_item_id = $3 and gr.status = 'postado'
             and gri.accepted_qty > 0
           order by gr.received_at desc, gr.created_at desc limit 1`,
          [ctx.companyId, receipt.supplier_id, item.stock_item_id],
        )).rows[0] as any;
        await tx.query(
          `update public.supplier_items
           set last_purchase_at = $4, last_purchase_price = $5
           where company_id = $1 and supplier_id = $2
             and stock_item_id = $3 and deleted_at is null`,
          [ctx.companyId, receipt.supplier_id, item.stock_item_id,
           previous?.received_at ?? null,
           previous
             ? dec(previous.unit_price)
                 .mul(previous.package_qty ?? previous.accepted_qty)
                 .format(2)
             : null]);
      }
      await integrateGoodsReceiptTx(tx, ctx, receiptId);
      await integrateGoodsReceiptReversalTx(tx, ctx, receiptId);
      await audit(tx, ctx, "reverse_goods_receipt", "goods_receipts",
        receiptId, {
          purchaseOrderId: receipt.purchase_order_id,
          stockOperationId: receipt.stock_operation_id,
          reversalOperationId: reversal?.id ?? null,
          reasonCode: input.reasonCode,
          reasonNotes: input.reasonNotes ?? null,
        });
      const detail = await receiptDetailTx(tx, ctx, receiptId);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return { ...detail, deduplicated: reversal?.deduplicated ?? false };
    });
  } catch (e) { mapPurchaseDbError(e); }
}
