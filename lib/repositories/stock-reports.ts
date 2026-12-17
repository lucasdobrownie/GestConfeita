/**
 * Relatórios/alertas de estoque com CSV (Fase 4 etapa 3, plano §2.8,
 * §3.10): posição/valorização, abaixo do mínimo, vencendo/vencidos,
 * movimentações por período/item, rastreio de lote, divergências de
 * inventário, sem movimento e divergência custo médio × reposição.
 * Leitura pura sobre saldos/lotes/livro-razão; CSV (;) pt-BR no
 * padrão da Fase 3, mesmos valores da API.
 */
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import { dateOf, daysUntilExpiry, expiryBucket } from "@/lib/domain/stock";
import { ApiError } from "@/lib/validation";
import { roleOf, type Ctx } from "@/lib/repositories";
import { capsOf } from "@/lib/repositories/permissions";
import { scrubShape } from "@/lib/domain/permissions";
import { listStockItems } from "@/lib/repositories/stock";

export const STOCK_REPORT_KINDS = [
  "posicao", "abaixo_minimo", "vencimento", "movimentacoes", "lote",
  "divergencias_inventario", "sem_movimento", "divergencia_custo",
] as const;
export type StockReportKind = (typeof STOCK_REPORT_KINDS)[number];

export interface StockReportOptions {
  kind: StockReportKind;
  from?: string;
  to?: string;
  stockItemId?: string | null;
  lotId?: string | null;
  days?: number;
}

const dec = (v: unknown) => Dec.from(String(v ?? 0));
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

function itemName(r: any): string {
  if (r.ingredient_name) return r.ingredient_name;
  return r.variant_name && r.variant_name !== "Padrão"
    ? `${r.product_name} — ${r.variant_name}`
    : (r.product_name ?? "Item");
}

async function allStockItems(db: Database, ctx: Ctx) {
  const first = await listStockItems(db, ctx, {
    q: "", page: 1, pageSize: 100, trackStock: true,
  });
  let items = first.items;
  for (let page = 2; page <= first.pages; page++) {
    const next = await listStockItems(db, ctx, {
      q: "", page, pageSize: 100, trackStock: true,
    });
    items = items.concat(next.items);
  }
  return items;
}

const movementSelect = `
  select l.*, o.operation_kind, o.status as operation_status,
    o.reason_code, o.reason_notes, o.negative_authorized,
    o.occurred_at, o.source_type, o.source_id, o.reversal_of_id,
    lot.lot_code, lot.expires_at as lot_expires_at,
    lot.supplier_id as lot_supplier_id,
    sup.name as supplier_name,
    i.name as ingredient_name, p.name as product_name,
    v.name as variant_name, s.item_kind, s.base_unit_code
  from public.stock_movement_lines_operational l
  join public.stock_operations_operational o
    on o.company_id = l.company_id and o.id = l.operation_id
  join public.stock_items s
    on s.company_id = l.company_id and s.id = l.stock_item_id
  join public.stock_lots_operational lot
    on lot.company_id = l.company_id and lot.id = l.lot_id
  left join public.suppliers_operational sup
    on sup.company_id = l.company_id and sup.id = lot.supplier_id
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id`;

function shapeMovement(r: any) {
  return {
    operationId: r.operation_id,
    operationKind: r.operation_kind,
    operationStatus: r.operation_status,
    stockItemId: r.stock_item_id,
    itemName: itemName(r),
    itemKind: r.item_kind,
    baseUnitCode: r.base_unit_code,
    lotId: r.lot_id,
    lotCode: r.lot_code,
    lotExpiresAt: dateOnlyStr(r.lot_expires_at),
    supplierName: r.supplier_name ?? null,
    qtyDelta: Number(r.qty_delta),
    unitCost: Number(r.unit_cost),
    totalCost: Number(r.total_cost),
    balanceQtyAfter: Number(r.balance_qty_after),
    lotBalanceQtyAfter: Number(r.lot_balance_qty_after),
    averageCostBefore: Number(r.average_cost_before),
    averageCostAfter: Number(r.average_cost_after),
    reasonCode: r.reason_code,
    reasonNotes: r.reason_notes,
    negativeAuthorized: r.negative_authorized,
    sourceType: r.source_type,
    sourceId: r.source_id,
    reversalOfId: r.reversal_of_id,
    occurredAt: r.occurred_at,
    createdAt: r.created_at,
  };
}

async function reportRows(
  db: Database, ctx: Ctx, o: StockReportOptions,
): Promise<{ rows: Record<string, any>[]; summary: Record<string, any> }> {
  // Consultas SQL rodam na própria transação de usuário (RLS);
  // posição usa listStockItems, que abre a dela — sem aninhar.
  const tx: Tx = {
    query: (sql, params) => db.asUser(ctx.identity ?? ctx.userId,
      (inner) => inner.query(sql, params)),
  };
  const today = dateOf(new Date());
  switch (o.kind) {
    case "posicao":
    case "abaixo_minimo":
    case "sem_movimento":
    case "divergencia_custo": {
      const items = await allStockItems(db, ctx);
      let rows = items.map((item) => ({
        stockItemId: item.id,
        itemName: item.name,
        itemKind: item.itemKind,
        baseUnitCode: item.baseUnitCode,
        qtyOnHand: item.qtyOnHand,
        qtyReserved: item.qtyReserved,
        qtyAvailable: item.qtyAvailable,
        expiredQty: item.expiredQty,
        quarantineQty: item.quarantineQty,
        blockedQty: item.blockedQty,
        minQty: item.minQty,
        targetQty: item.targetQty,
        averageUnitCost: item.averageUnitCost,
        replacementUnitCost: item.replacementUnitCost,
        costDivergencePct: item.costDivergencePct,
        totalValue: item.totalValue,
        nextExpiry: item.nextExpiry,
        lotCount: item.lotCount,
        lastMovementAt: item.lastMovementAt,
        preferredSupplierName: item.preferredSupplierName,
        alertKinds: item.alertKinds,
      }));
      if (o.stockItemId) {
        rows = rows.filter((r) => r.stockItemId === o.stockItemId);
      }
      if (o.kind === "abaixo_minimo") {
        rows = rows.filter((r) => r.minQty !== null
          && r.qtyAvailable < r.minQty);
      }
      if (o.kind === "sem_movimento") {
        const days = o.days ?? 90;
        const cutoff = Date.now() - days * 86_400_000;
        rows = rows.filter((r) => !r.lastMovementAt
          || new Date(r.lastMovementAt).getTime() < cutoff);
      }
      if (o.kind === "divergencia_custo") {
        rows = rows
          .filter((r) => r.costDivergencePct !== null
            && Math.abs(r.costDivergencePct) >= 1)
          .sort((a, b) => Math.abs(b.costDivergencePct ?? 0)
            - Math.abs(a.costDivergencePct ?? 0));
      }
      const totalValue = rows.reduce((s, r) => s + (r.totalValue ?? 0), 0);
      return {
        rows,
        summary: {
          items: rows.length,
          totalValue,
          totalValueFormatted: totalValue.toLocaleString("pt-BR",
            { style: "currency", currency: "BRL" }),
          ...(o.kind === "sem_movimento" ? { days: o.days ?? 90 } : {}),
        },
      };
    }
    case "vencimento": {
      const lots = (await tx.query(
        `select l.*, coalesce(b.qty_on_hand, 0) as qty_on_hand,
                coalesce(b.qty_reserved, 0) as qty_reserved,
                sup.name as supplier_name, s.item_kind,
                s.base_unit_code, s.expiry_alert_days,
                i.name as ingredient_name, p.name as product_name,
                v.name as variant_name,
                coalesce(ib.average_unit_cost, 0) as average_unit_cost
         from public.stock_lots_operational l
         join public.stock_items s
           on s.company_id = l.company_id and s.id = l.stock_item_id
         left join public.stock_lot_balances b
           on b.company_id = l.company_id and b.lot_id = l.id
         left join public.stock_item_balances_operational ib
           on ib.company_id = l.company_id
          and ib.stock_item_id = l.stock_item_id
          and ib.location_id = l.location_id
         left join public.suppliers_operational sup
           on sup.company_id = l.company_id and sup.id = l.supplier_id
         left join public.ingredients i
           on i.company_id = s.company_id and i.id = s.ingredient_id
         left join public.product_variants_operational v
           on v.company_id = s.company_id and v.id = s.product_variant_id
         left join public.products p
           on p.company_id = v.company_id and p.id = v.product_id
         where l.company_id = $1 and l.expires_at is not null
           and coalesce(b.qty_on_hand, 0) > 0
         order by l.expires_at, coalesce(i.name, p.name)`,
        [ctx.companyId])).rows as any[];
      const rows = lots
        .filter((l) => !o.stockItemId
          || l.stock_item_id === o.stockItemId)
        .map((l) => {
          const expiresAt = dateOnlyStr(l.expires_at) as string;
          const days = daysUntilExpiry(expiresAt, today);
          const qty = dec(l.qty_on_hand);
          return {
            stockItemId: l.stock_item_id,
            itemName: itemName(l),
            itemKind: l.item_kind,
            baseUnitCode: l.base_unit_code,
            lotId: l.id,
            lotCode: l.lot_code,
            lotStatus: l.status,
            supplierName: l.supplier_name ?? null,
            expiresAt,
            daysToExpiry: days,
            expiryBucket: expiryBucket(expiresAt, today),
            qtyOnHand: qty.toNumber(),
            qtyReserved: Number(l.qty_reserved),
            acquisitionUnitCost: Number(l.acquisition_unit_cost),
            averageUnitCost: Number(l.average_unit_cost),
            valueAtAverage: qty.mul(String(l.average_unit_cost ?? 0))
              .toNumber(),
            valueAtAcquisition: qty
              .mul(String(l.acquisition_unit_cost ?? 0)).toNumber(),
          };
        })
        .filter((r) => r.daysToExpiry <= 30 || r.expiryBucket === "vencido");
      return {
        rows,
        summary: {
          lots: rows.length,
          expired: rows.filter((r) => r.daysToExpiry < 0).length,
          expiring7: rows.filter(
            (r) => r.daysToExpiry >= 0 && r.daysToExpiry <= 7).length,
          valueAtRisk: rows.reduce((s, r) => s + r.valueAtAverage, 0),
        },
      };
    }
    case "movimentacoes":
    case "lote": {
      if (o.kind === "lote" && !o.lotId) throw new ApiError(400,
        "lote_obrigatorio",
        "Rastreio de lote exige lotId.");
      const params: unknown[] = [ctx.companyId];
      let where = `l.company_id = $1`;
      if (o.stockItemId) {
        params.push(o.stockItemId);
        where += ` and l.stock_item_id = $${params.length}`;
      }
      if (o.lotId) {
        params.push(o.lotId);
        where += ` and l.lot_id = $${params.length}`;
      }
      if (o.from) {
        params.push(o.from);
        where += ` and o.occurred_at >= $${params.length}::date`;
      }
      if (o.to) {
        params.push(o.to);
        where += ` and o.occurred_at < ($${params.length}::date + 1)`;
      }
      const rows = (await tx.query(
        `${movementSelect} where ${where}
         order by o.occurred_at, l.created_at, l.line_number
         limit 5000`,
        params)).rows as any[];
      const shaped = rows.map(shapeMovement);
      const entries = shaped.filter((r) => r.qtyDelta > 0);
      const exits = shaped.filter((r) => r.qtyDelta < 0);
      return {
        rows: shaped,
        summary: {
          movements: shaped.length,
          entries: entries.length,
          exits: exits.length,
          entriesValue: entries.reduce((s, r) => s + r.totalCost, 0),
          exitsValue: exits.reduce((s, r) => s + r.totalCost, 0),
          ...(o.kind === "lote" ? { lotId: o.lotId } : {}),
        },
      };
    }
    case "divergencias_inventario": {
      const params: unknown[] = [ctx.companyId];
      let where = `c.company_id = $1
        and coalesce(l.recount_qty, l.counted_qty) is not null
        and coalesce(app.inventory_line_divergence_qty(
              l.company_id, l.id), 0) <> 0`;
      if (o.stockItemId) {
        params.push(o.stockItemId);
        where += ` and l.stock_item_id = $${params.length}`;
      }
      if (o.from) {
        params.push(o.from);
        where += ` and c.created_at >= $${params.length}::date`;
      }
      if (o.to) {
        params.push(o.to);
        where += ` and c.created_at < ($${params.length}::date + 1)`;
      }
      const rows = (await tx.query(
        `select l.*, c.status as count_status, c.created_at as count_created_at,
                c.posted_at, c.posted_operation_id,
                s.item_kind, s.base_unit_code,
                i.name as ingredient_name, p.name as product_name,
                v.name as variant_name, lot.lot_code,
                coalesce(b.average_unit_cost, 0) as average_unit_cost,
                app.inventory_line_divergence_qty(
                  l.company_id, l.id) as divergence_qty_calc
         from public.inventory_count_lines_operational l
         join public.inventory_counts c
           on c.company_id = l.company_id and c.id = l.inventory_count_id
         join public.stock_items s
           on s.company_id = l.company_id and s.id = l.stock_item_id
         left join public.stock_lots_operational lot
           on lot.company_id = l.company_id and lot.id = l.lot_id
         left join public.stock_item_balances_operational b
           on b.company_id = l.company_id
          and b.stock_item_id = l.stock_item_id
          and b.location_id = l.location_id
         left join public.ingredients i
           on i.company_id = s.company_id and i.id = s.ingredient_id
         left join public.product_variants_operational v
           on v.company_id = s.company_id and v.id = s.product_variant_id
         left join public.products p
           on p.company_id = v.company_id and p.id = v.product_id
         where ${where}
         order by c.created_at desc, l.line_number
         limit 5000`,
        params)).rows as any[];
      const shaped = rows.map((r) => {
        const expected = dec(r.expected_qty);
        const final = dec(r.recount_qty ?? r.counted_qty);
        // 2.7: divergência via definer (esperado mascarado
        // p/ viewer/contagem cega não zera o relatório).
        const divergence = r.divergence_qty_calc === null
          || r.divergence_qty_calc === undefined
          ? final.sub(expected) : dec(r.divergence_qty_calc);
        return {
          inventoryCountId: r.inventory_count_id,
          countStatus: r.count_status,
          countCreatedAt: r.count_created_at,
          postedAt: r.posted_at,
          postedOperationId: r.posted_operation_id,
          stockItemId: r.stock_item_id,
          itemName: itemName(r),
          itemKind: r.item_kind,
          baseUnitCode: r.base_unit_code,
          lotId: r.lot_id,
          lotCode: r.lot_code ?? null,
          expectedQty: (r.expected_qty === null
            || r.expected_qty === undefined
            ? final.sub(divergence) : expected).toNumber(),
          countedQty: r.counted_qty === null
            ? null : Number(r.counted_qty),
          recountQty: r.recount_qty === null
            ? null : Number(r.recount_qty),
          finalQty: final.toNumber(),
          divergenceQty: divergence.toNumber(),
          divergenceReason: r.divergence_reason,
          needsReview: r.needs_review,
          averageUnitCost: Number(r.average_unit_cost),
          divergenceValue: divergence
            .mul(String(r.average_unit_cost)).toNumber(),
        };
      });
      return {
        rows: shaped,
        summary: {
          divergences: shaped.length,
          divergenceValue: shaped.reduce(
            (s, r) => s + r.divergenceValue, 0),
        },
      };
    }
    default:
      throw new ApiError(400, "relatorio_invalido");
  }
}

export async function stockReport(
  db: Database, ctx: Ctx, o: StockReportOptions,
) {
  const { role, caps } = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    return { role, caps: capsOf(tx) };
  });
  // Matriz: divergência de custo é relatório de custo; sem
  // liberação financeira, negado (API e CSV, que passa aqui).
  if (o.kind === "divergencia_custo" && !caps?.costs) {
    throw new ApiError(403, "custos_restritos",
      "Custos restritos a owner/admin ou member com liberação "
      + "financeira expressa.");
  }
  const { rows, summary } = await reportRows(db, ctx, o);
  const result = { kind: o.kind, role, rows,
    total: rows.length, summary };
  // Matriz: relatório montado fora da transação; custo/valor só
  // com liberação financeira, quantidades operacionais visíveis.
  return caps ? scrubShape(caps, result) : result;
}

// ------------------------------------------------------------------ CSV
const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined
    ? "" : Array.isArray(value) ? value.join(" | ") : String(value);
  return /[";\n\r]/.test(text)
    ? `"${text.replace(/"/g, '""')}"` : text;
};
const csvNumber = (value: unknown, places = 6): string =>
  value === null || value === undefined || value === ""
    ? ""
    : Dec.from(String(value)).format(places).replace(".", ",");

interface CsvColumn {
  header: string;
  key: string;
  places?: number;
  numeric?: boolean;
}

const CSV_COLUMNS: Record<StockReportKind, CsvColumn[]> = {
  posicao: [
    { header: "Item", key: "itemName" },
    { header: "Tipo", key: "itemKind" },
    { header: "Unidade base", key: "baseUnitCode" },
    { header: "Físico", key: "qtyOnHand", numeric: true },
    { header: "Reservado", key: "qtyReserved", numeric: true },
    { header: "Disponível", key: "qtyAvailable", numeric: true },
    { header: "Vencido", key: "expiredQty", numeric: true },
    { header: "Mínimo", key: "minQty", numeric: true },
    { header: "Alvo", key: "targetQty", numeric: true },
    { header: "Custo médio", key: "averageUnitCost", numeric: true },
    { header: "Custo reposição", key: "replacementUnitCost", numeric: true },
    { header: "Divergência custo %", key: "costDivergencePct", numeric: true, places: 2 },
    { header: "Valor total", key: "totalValue", numeric: true, places: 2 },
    { header: "Próxima validade", key: "nextExpiry" },
    { header: "Alertas", key: "alertKinds" },
  ],
  abaixo_minimo: [],
  sem_movimento: [],
  divergencia_custo: [],
  vencimento: [
    { header: "Item", key: "itemName" },
    { header: "Lote", key: "lotCode" },
    { header: "Fornecedor", key: "supplierName" },
    { header: "Validade", key: "expiresAt" },
    { header: "Dias para vencer", key: "daysToExpiry", numeric: true, places: 0 },
    { header: "Faixa", key: "expiryBucket" },
    { header: "Quantidade", key: "qtyOnHand", numeric: true },
    { header: "Unidade base", key: "baseUnitCode" },
    { header: "Custo aquisição", key: "acquisitionUnitCost", numeric: true },
    { header: "Custo médio", key: "averageUnitCost", numeric: true },
    { header: "Valor (médio)", key: "valueAtAverage", numeric: true, places: 2 },
  ],
  movimentacoes: [
    { header: "Data", key: "occurredAt" },
    { header: "Item", key: "itemName" },
    { header: "Tipo operação", key: "operationKind" },
    { header: "Lote", key: "lotCode" },
    { header: "Quantidade", key: "qtyDelta", numeric: true },
    { header: "Unidade base", key: "baseUnitCode" },
    { header: "Custo unitário", key: "unitCost", numeric: true },
    { header: "Custo total", key: "totalCost", numeric: true, places: 2 },
    { header: "Saldo após", key: "balanceQtyAfter", numeric: true },
    { header: "Motivo", key: "reasonCode" },
    { header: "Origem", key: "sourceType" },
  ],
  lote: [],
  divergencias_inventario: [
    { header: "Inventário", key: "inventoryCountId" },
    { header: "Status", key: "countStatus" },
    { header: "Item", key: "itemName" },
    { header: "Lote", key: "lotCode" },
    { header: "Esperado", key: "expectedQty", numeric: true },
    { header: "Contado", key: "countedQty", numeric: true },
    { header: "Recontagem", key: "recountQty", numeric: true },
    { header: "Divergência", key: "divergenceQty", numeric: true },
    { header: "Unidade base", key: "baseUnitCode" },
    { header: "Motivo", key: "divergenceReason" },
    { header: "Valor divergência", key: "divergenceValue", numeric: true, places: 2 },
  ],
};
CSV_COLUMNS.abaixo_minimo = CSV_COLUMNS.posicao;
CSV_COLUMNS.sem_movimento = CSV_COLUMNS.posicao;
CSV_COLUMNS.divergencia_custo = CSV_COLUMNS.posicao;
CSV_COLUMNS.lote = CSV_COLUMNS.movimentacoes;

const COST_CSV_KEYS = new Set([
  "averageUnitCost", "replacementUnitCost", "costDivergencePct",
  "totalValue", "acquisitionUnitCost", "valueAtAverage",
  "unitCost", "totalCost", "divergenceValue",
]);

export function stockReportCsv(
  kind: StockReportKind, rows: Record<string, any>[],
  opts: { includeCosts?: boolean } = {},
): string {
  // Matriz: sem liberação de custos, a coluna nem aparece.
  const columns = CSV_COLUMNS[kind].filter((col) =>
    opts.includeCosts !== false || !COST_CSV_KEYS.has(col.key));
  const lines = rows.map((row) => columns.map((col) =>
    col.numeric
      ? csvNumber(row[col.key], col.places ?? 6)
      : csvCell(row[col.key])).join(";"));
  return `\uFEFF${columns.map((c) => csvCell(c.header)).join(";")}\n`
    + `${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export async function stockReportCsvExport(
  db: Database, ctx: Ctx, o: StockReportOptions,
): Promise<string> {
  const caps = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    return capsOf(tx);
  });
  const report = await stockReport(db, ctx, o);
  return stockReportCsv(o.kind, report.rows,
    { includeCosts: !!caps?.costs });
}
