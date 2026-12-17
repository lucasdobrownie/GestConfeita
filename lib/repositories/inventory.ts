/**
 * Repositório de inventário (Fase 4 etapa 3, plano §2.7, §3.6).
 *
 * Sessão com escopo local/categoria/itens; abrir (iniciar) congela o
 * esperado por item/lote e o nº de movimentações de cada linha.
 * Contagem cega: quem conta (member) não vê esperado/divergência —
 * owner/admin revisa com os valores. Postar exige aprovação
 * owner/admin, motivo em toda divergência e gera UMA operação
 * `ajuste_inventario` idempotente pela função única de postagem.
 * Movimento durante a contagem devolve a linha à revisão (marca
 * needs_review e bloqueia a postagem) em vez de postar por cima.
 * Sessão postada/cancelada é imutável (trigger + servidor).
 */
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import { ApiError } from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  fmtBrl, fmtQty, mapStockDbError, postStockOperationTx,
} from "@/lib/repositories/stock";

const num = (v: unknown) =>
  v === null || v === undefined ? null : Number(v);
const dec = (v: unknown) => Dec.from(String(v ?? 0));
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

function mapInventoryDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/registro_imutavel/.test(msg)) throw new ApiError(409,
    "registro_imutavel",
    "Sessão de inventário postada/cancelada é imutável: corrija com nova contagem ou ajuste auditado.");
  if (/transicao_invalida/.test(msg)) throw new ApiError(409,
    "transicao_invalida", "Transição de status inválida para esta sessão.");
  if (/aprovacao_necessaria/.test(msg)) throw new ApiError(409,
    "aprovacao_necessaria",
    "Postar inventário exige aprovação de owner/admin antes.");
  if (/contagem_nao_aberta/.test(msg)) throw new ApiError(409,
    "contagem_nao_aberta",
    "Contagem só se registra com a sessão em contagem/revisão.");
  mapStockDbError(e);
}

const countSelect = `
  select c.*, loc.name as location_name, cat.name as category_name,
    (select count(*) from public.inventory_count_lines_operational l
      where l.company_id = c.company_id
        and l.inventory_count_id = c.id) as lines_count,
    (select count(*) from public.inventory_count_lines_operational l
      where l.company_id = c.company_id
        and l.inventory_count_id = c.id
        and coalesce(l.recount_qty, l.counted_qty) is not null)
      as counted_count,
    (select count(*) from public.inventory_count_lines_operational l
      where l.company_id = c.company_id
        and l.inventory_count_id = c.id
        and coalesce(l.recount_qty, l.counted_qty) is not null
        and coalesce(l.recount_qty, l.counted_qty) <> l.expected_qty)
      as divergence_count,
    (select count(*) from public.inventory_count_lines_operational l
      where l.company_id = c.company_id
        and l.inventory_count_id = c.id and l.needs_review)
      as needs_review_count
  from public.inventory_counts c
  left join public.stock_locations loc
    on loc.company_id = c.company_id and loc.id = c.location_id
  left join public.categories cat
    on cat.company_id = c.company_id and cat.id = c.category_id`;

function shapeCount(r: any, blindForViewer: boolean) {
  return {
    id: r.id,
    status: r.status,
    scopeKind: r.scope_kind,
    locationId: r.location_id,
    locationName: r.location_name ?? null,
    categoryId: r.category_id,
    categoryName: r.category_name ?? null,
    blindCount: r.blind_count,
    blindForViewer,
    recountTolerancePct: num(r.recount_tolerance_pct),
    notes: r.notes,
    openedAt: r.opened_at,
    submittedAt: r.submitted_at,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    postedOperationId: r.posted_operation_id,
    postedAt: r.posted_at,
    cancelledAt: r.cancelled_at,
    cancelReason: r.cancel_reason,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    linesCount: Number(r.lines_count ?? 0),
    countedCount: Number(r.counted_count ?? 0),
    // Contagem cega: quem conta não vê quantas divergências há.
    divergenceCount: blindForViewer
      ? null : Number(r.divergence_count ?? 0),
    needsReviewCount: Number(r.needs_review_count ?? 0),
  };
}

const lineSelect = `
  select l.*, s.item_kind, s.base_unit_code,
    i.name as ingredient_name, p.name as product_name,
    v.name as variant_name, lot.lot_code, lot.expires_at as lot_expires_at,
    lot.status as lot_status,
    coalesce(b.average_unit_cost, 0) as average_unit_cost
  from public.inventory_count_lines_operational l
  join public.stock_items s
    on s.company_id = l.company_id and s.id = l.stock_item_id
  left join public.ingredients i
    on i.company_id = s.company_id and i.id = s.ingredient_id
  left join public.product_variants_operational v
    on v.company_id = s.company_id and v.id = s.product_variant_id
  left join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  left join public.stock_lots_operational lot
    on lot.company_id = l.company_id and lot.id = l.lot_id
  left join public.stock_item_balances_operational b
    on b.company_id = l.company_id and b.stock_item_id = l.stock_item_id
   and b.location_id = l.location_id`;

function itemName(r: any): string {
  if (r.ingredient_name) return r.ingredient_name;
  return r.variant_name && r.variant_name !== "Padrão"
    ? `${r.product_name} — ${r.variant_name}`
    : (r.product_name ?? "Item");
}

function shapeLine(r: any, blindForViewer: boolean, tolerancePct: Dec) {
  const expected = dec(r.expected_qty);
  const counted = r.counted_qty === null ? null : dec(r.counted_qty);
  const recount = r.recount_qty === null ? null : dec(r.recount_qty);
  const final = recount ?? counted;
  const divergence = final === null ? null : final.sub(expected);
  const average = dec(r.average_unit_cost);
  const needsRecount = divergence !== null && !divergence.isZero()
    && recount === null
    && (expected.isZero()
      ? tolerancePct.cmp(0) >= 0 && divergence.abs().isPositive()
        && tolerancePct.isZero()
      : divergence.abs().div(expected.abs()).mul(100)
          .cmp(tolerancePct) > 0);
  return {
    id: r.id,
    inventoryCountId: r.inventory_count_id,
    stockItemId: r.stock_item_id,
    itemName: itemName(r),
    itemKind: r.item_kind,
    baseUnitCode: r.base_unit_code,
    lotId: r.lot_id,
    lotCode: r.lot_code ?? null,
    lotExpiresAt: dateOnlyStr(r.lot_expires_at),
    lotStatus: r.lot_status ?? null,
    locationId: r.location_id,
    lineNumber: r.line_number,
    // Contagem cega: esperado e divergência ocultos de quem conta.
    expectedQty: blindForViewer ? null : expected.toNumber(),
    countedQty: counted?.toNumber() ?? null,
    recountQty: recount?.toNumber() ?? null,
    finalQty: final?.toNumber() ?? null,
    divergenceQty: blindForViewer || divergence === null
      ? null : divergence.toNumber(),
    divergenceReason: r.divergence_reason,
    needsReview: r.needs_review,
    reviewReason: r.review_reason,
    needsRecount: blindForViewer ? false : needsRecount,
    averageUnitCost: average.toNumber(),
    // Antes/depois em valor (divergência × custo médio vigente).
    divergenceValue: blindForViewer || divergence === null
      ? null : divergence.mul(average).toNumber(),
    countedBy: r.counted_by,
    countedAt: r.counted_at,
    expectedQtyFormatted: blindForViewer
      ? null : fmtQty(expected.toString()),
    countedQtyFormatted: counted ? fmtQty(counted.toString()) : null,
    finalQtyFormatted: final ? fmtQty(final.toString()) : null,
    divergenceQtyFormatted: blindForViewer || divergence === null
      ? null : fmtQty(divergence.toString()),
    divergenceValueFormatted: blindForViewer || divergence === null
      ? null : fmtBrl(divergence.mul(average).toString()),
  };
}

async function loadCountTx(tx: Tx, ctx: Ctx, countId: string) {
  const row = (await tx.query(
    `${countSelect} where c.company_id = $1 and c.id = $2`,
    [ctx.companyId, countId])).rows[0] as any;
  return row ?? null;
}

async function countDetailTx(
  tx: Tx, ctx: Ctx, countId: string, role: string,
) {
  const row = await loadCountTx(tx, ctx, countId);
  if (!row) return null;
  const isAdmin = role === "owner" || role === "admin";
  const blindForViewer = !!row.blind_count && !isAdmin
    && row.status !== "postada";
  const lines = (await tx.query(
    `${lineSelect} where l.company_id = $1
       and l.inventory_count_id = $2
     order by l.line_number, l.created_at`,
    [ctx.companyId, countId])).rows as any[];
  const tolerance = dec(row.recount_tolerance_pct);
  const shaped = lines.map((l) => shapeLine(l, blindForViewer, tolerance));
  const divergenceValue = blindForViewer ? null
    : shaped.reduce((sum, l) => sum + (l.divergenceValue ?? 0), 0);
  return {
    ...shapeCount(row, blindForViewer),
    role,
    lines: shaped,
    summary: {
      lines: shaped.length,
      counted: shaped.filter((l) => l.finalQty !== null).length,
      divergences: blindForViewer ? null
        : shaped.filter((l) => (l.divergenceQty ?? 0) !== 0).length,
      divergenceValue,
      divergenceValueFormatted: divergenceValue === null
        ? null : fmtBrl(String(divergenceValue)),
      needsReview: shaped.filter((l) => l.needsReview).length,
      needsRecount: shaped.filter((l) => l.needsRecount).length,
    },
  };
}

export async function listInventoryCounts(
  db: Database, ctx: Ctx,
  o: { page: number; pageSize: number; status?: string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const isAdmin = role === "owner" || role === "admin";
    const params: unknown[] = [ctx.companyId];
    let where = `c.company_id = $1`;
    if (o.status) {
      params.push(o.status);
      where += ` and c.status = $${params.length}`;
    }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from (${countSelect} where ${where}) x`,
      params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `${countSelect} where ${where}
       order by c.created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    return {
      items: rows.map((r) => shapeCount(
        r, !!r.blind_count && !isAdmin && r.status !== "postada")),
      total, page: o.page, pageSize: o.pageSize,
      pages: Math.max(1, Math.ceil(total / o.pageSize)), role,
    };
  });
}

export async function getInventoryCount(
  db: Database, ctx: Ctx, countId: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const detail = await countDetailTx(tx, ctx, countId, role);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return detail;
    });
  } catch (e) { mapInventoryDbError(e); }
}

/**
 * Cria a sessão em rascunho já com as linhas do escopo e o esperado
 * congelado (saldo físico por lote; item sem lote entra com esperado 0
 * para o achado ser contável). Iniciar abre a contagem.
 */
export async function createInventoryCount(
  db: Database, ctx: Ctx, data: any,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const location = data.locationId
        ? (await tx.query(
            `select id from public.stock_locations
             where company_id = $1 and id = $2 and deleted_at is null`,
            [ctx.companyId, data.locationId])).rows[0] as any
        : (await tx.query(
            `select id from public.stock_locations
             where company_id = $1 and is_default and deleted_at is null`,
            [ctx.companyId])).rows[0] as any;
      if (!location) throw new ApiError(404, "local_nao_encontrado",
        "Local de estoque não encontrado nesta empresa.");
      if (data.scopeKind === "categoria") {
        const category = (await tx.query(
          `select id from public.categories
           where company_id = $1 and id = $2 and deleted_at is null`,
          [ctx.companyId, data.categoryId])).rows[0] as any;
        if (!category) throw new ApiError(404, "categoria_nao_encontrada",
          "Categoria não encontrada nesta empresa.");
      }

      const params: unknown[] = [ctx.companyId];
      let itemWhere = `s.company_id = $1 and s.deleted_at is null
        and s.track_stock and s.is_active`;
      if (data.scopeKind === "categoria") {
        params.push(data.categoryId);
        itemWhere += ` and (i.category_id = $${params.length}
          or p.category_id = $${params.length})`;
      } else if (data.scopeKind === "itens") {
        params.push([...new Set(data.stockItemIds as string[])]);
        itemWhere += ` and s.id = any($${params.length}::uuid[])`;
      }
      const items = (await tx.query(
        `select s.id, i.name as ingredient_name,
                p.name as product_name, v.name as variant_name
         from public.stock_items s
         left join public.ingredients i
           on i.company_id = s.company_id and i.id = s.ingredient_id
         left join public.product_variants_operational v
           on v.company_id = s.company_id and v.id = s.product_variant_id
         left join public.products p
           on p.company_id = v.company_id and p.id = v.product_id
         where ${itemWhere}
         order by coalesce(i.name, p.name), coalesce(v.name, '')`,
        params)).rows as any[];
      if (data.scopeKind === "itens"
        && items.length !== new Set(data.stockItemIds).size) {
        throw new ApiError(404, "item_nao_encontrado",
          "Algum item do escopo não existe, está inativo ou sem controle de estoque nesta empresa.");
      }
      if (items.length === 0) throw new ApiError(400, "escopo_vazio",
        "Nenhum item com controle de estoque neste escopo.");

      const count = (await tx.query(
        `insert into public.inventory_counts(
           company_id, status, scope_kind, location_id, category_id,
           blind_count, recount_tolerance_pct, notes, created_by)
         values ($1, 'rascunho', $2, $3, $4, $5, $6, $7, $8)
         returning id`,
        [ctx.companyId, data.scopeKind, location.id,
         data.scopeKind === "categoria" ? data.categoryId : null,
         !!data.blindCount, data.recountTolerancePct ?? 0,
         data.notes ?? null, ctx.userId])).rows[0] as any;

      let lineNumber = 0;
      for (const item of items) {
        const lots = (await tx.query(
          `select l.id, coalesce(b.qty_on_hand, 0) as qty,
                  (select count(*) from public.stock_movement_lines_operational m
                    where m.company_id = l.company_id
                      and m.lot_id = l.id) as movement_count
           from public.stock_lots_operational l
           left join public.stock_lot_balances_operational b
             on b.company_id = l.company_id and b.lot_id = l.id
           where l.company_id = $1 and l.stock_item_id = $2
             and l.location_id = $3
           order by l.expires_at nulls last, l.received_at, l.id`,
          [ctx.companyId, item.id, location.id])).rows as any[];
        const withBalance = lots.filter((l) => !dec(l.qty).isZero());
        if (withBalance.length === 0) {
          const movementCount = Number((await tx.query(
            `select count(*) as total
             from public.stock_movement_lines_operational
             where company_id = $1 and stock_item_id = $2
               and location_id = $3`,
            [ctx.companyId, item.id, location.id])).rows[0]?.total ?? 0);
          await tx.query(
            `insert into public.inventory_count_lines(
               company_id, inventory_count_id, stock_item_id, lot_id,
               location_id, line_number, expected_qty,
               baseline_movement_count)
             values ($1, $2, $3, null, $4, $5, 0, $6)`,
            [ctx.companyId, count.id, item.id, location.id,
             ++lineNumber, movementCount]);
        } else {
          for (const lot of withBalance) {
            await tx.query(
              `insert into public.inventory_count_lines(
                 company_id, inventory_count_id, stock_item_id, lot_id,
                 location_id, line_number, expected_qty,
                 baseline_movement_count)
               values ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [ctx.companyId, count.id, item.id, lot.id, location.id,
               ++lineNumber, String(lot.qty),
               Number(lot.movement_count)]);
          }
        }
      }
      await audit(tx, ctx, "create_inventory_count", "inventory_counts",
        count.id, { scopeKind: data.scopeKind, lines: lineNumber,
                    blindCount: !!data.blindCount });
      const detail = await countDetailTx(tx, ctx, count.id, role);
      if (!detail) throw new ApiError(500, "inventario_sem_retorno");
      return detail;
    });
  } catch (e) { mapInventoryDbError(e); }
}

/** Registra contagem/recontagem/motivo das linhas (member+). */
export async function updateInventoryCountLines(
  db: Database, ctx: Ctx, countId: string, data: any,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const count = await loadCountTx(tx, ctx, countId);
      if (!count) throw new ApiError(404, "nao_encontrado");
      if (!["contando", "em_revisao"].includes(count.status))
        throw new ApiError(409, "contagem_nao_aberta",
          "Contagem só se registra com a sessão em contagem/revisão. Inicie a sessão antes.");
      for (const line of data.lines as any[]) {
        const current = (await tx.query(
          `select * from public.inventory_count_lines_operational
           where company_id = $1 and inventory_count_id = $2 and id = $3`,
          [ctx.companyId, countId, line.lineId])).rows[0] as any;
        if (!current) throw new ApiError(404, "linha_nao_encontrada",
          "Linha de contagem não encontrada nesta sessão.");
        await tx.query(
          `update public.inventory_count_lines set
             counted_qty = case when $4::boolean then $5::numeric
                                else counted_qty end,
             recount_qty = case when $6::boolean then $7::numeric
                                else recount_qty end,
             divergence_reason = case when $8::boolean then $9
                                      else divergence_reason end,
             needs_review = false, review_reason = null,
             counted_by = $10, counted_at = now()
           where company_id = $1 and inventory_count_id = $2 and id = $3`,
          [ctx.companyId, countId, line.lineId,
           line.countedQty !== undefined, line.countedQty ?? null,
           line.recountQty !== undefined, line.recountQty ?? null,
           line.divergenceReason !== undefined,
           line.divergenceReason ?? null, ctx.userId]);
      }
      await audit(tx, ctx, "count_inventory_lines", "inventory_counts",
        countId, { lines: (data.lines as any[]).length });
      const detail = await countDetailTx(tx, ctx, countId, role);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return detail;
    });
  } catch (e) { mapInventoryDbError(e); }
}

/**
 * Ações da sessão: iniciar (rascunho->contando), enviar_revisao
 * (contando->em_revisao, exige tudo contado), voltar_contagem,
 * aprovar (owner/admin, em revisão) e cancelar (com motivo).
 */
export async function transitionInventoryCount(
  db: Database, ctx: Ctx, countId: string, data: any,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const count = await loadCountTx(tx, ctx, countId);
      if (!count) throw new ApiError(404, "nao_encontrado");
      const action = data.action as string;
      if (action === "aprovar") {
        requireAdmin(role);
        if (count.status !== "em_revisao")
          throw new ApiError(409, "transicao_invalida",
            "Aprovação é na revisão: envie a contagem para revisão antes.");
        await assertReadyToPostTx(tx, ctx, count, { forApproval: true });
        await tx.query(
          `update public.inventory_counts
             set approved_by = $3, approved_at = now()
           where company_id = $1 and id = $2`,
          [ctx.companyId, countId, ctx.userId]);
      } else if (action === "iniciar") {
        if (count.status !== "rascunho")
          throw new ApiError(409, "transicao_invalida",
            "Só sessão em rascunho pode iniciar a contagem.");
        await tx.query(
          `update public.inventory_counts
             set status = 'contando', opened_at = now()
           where company_id = $1 and id = $2`,
          [ctx.companyId, countId]);
      } else if (action === "enviar_revisao") {
        if (count.status !== "contando")
          throw new ApiError(409, "transicao_invalida",
            "Só sessão em contagem vai para revisão.");
        const pending = Number((await tx.query(
          `select count(*) as total from public.inventory_count_lines_operational
           where company_id = $1 and inventory_count_id = $2
             and coalesce(recount_qty, counted_qty) is null`,
          [ctx.companyId, countId])).rows[0]?.total ?? 0);
        if (pending > 0) throw new ApiError(409, "contagem_incompleta",
          `Faltam ${pending} linha(s) para contar antes da revisão.`,
          { pending });
        await tx.query(
          `update public.inventory_counts
             set status = 'em_revisao', submitted_at = now(),
                 approved_by = null, approved_at = null
           where company_id = $1 and id = $2`,
          [ctx.companyId, countId]);
      } else if (action === "voltar_contagem") {
        if (count.status !== "em_revisao")
          throw new ApiError(409, "transicao_invalida",
            "Só sessão em revisão volta para contagem.");
        await tx.query(
          `update public.inventory_counts
             set status = 'contando', approved_by = null,
                 approved_at = null
           where company_id = $1 and id = $2`,
          [ctx.companyId, countId]);
      } else if (action === "cancelar") {
        if (["postada", "cancelada"].includes(count.status))
          throw new ApiError(409, "registro_imutavel",
            "Sessão postada/cancelada não cancela.");
        if (!data.reason?.trim() || data.reason.trim().length < 3)
          throw new ApiError(400, "motivo_obrigatorio",
            "Cancelamento de inventário exige motivo.");
        await tx.query(
          `update public.inventory_counts
             set status = 'cancelada', cancelled_at = now(),
                 cancel_reason = $3
           where company_id = $1 and id = $2`,
          [ctx.companyId, countId, data.reason.trim()]);
      } else {
        throw new ApiError(400, "acao_invalida");
      }
      await audit(tx, ctx, `${action}_inventory_count`,
        "inventory_counts", countId, { from: count.status });
      const detail = await countDetailTx(tx, ctx, countId, role);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return detail;
    });
  } catch (e) { mapInventoryDbError(e); }
}

async function assertReadyToPostTx(
  tx: Tx, ctx: Ctx, count: any, _opts: { forApproval?: boolean } = {},
) {
  const lines = (await tx.query(
    `select * from public.inventory_count_lines_operational
     where company_id = $1 and inventory_count_id = $2
     order by line_number`,
    [ctx.companyId, count.id])).rows as any[];
  const uncounted = lines.filter(
    (l) => (l.recount_qty ?? l.counted_qty) === null);
  if (uncounted.length > 0) throw new ApiError(409,
    "contagem_incompleta",
    `Faltam ${uncounted.length} linha(s) para contar.`,
    { lineIds: uncounted.map((l) => l.id) });
  // Divergência via definer (2.7): na contagem cega o esperado
  // não aparece para quem conta, mas a validação de motivo
  // continua exata sem revelar o valor.
  const divergenceFlags = (await tx.query(
    `select l.id,
       app.inventory_line_has_divergence(l.company_id, l.id) as d
     from public.inventory_count_lines_operational l
     where l.company_id = $1 and l.inventory_count_id = $2`,
    [ctx.companyId, count.id])).rows as any[];
  const divergent = new Set(
    divergenceFlags.filter((r) => r.d).map((r) => r.id));
  const withoutReason = lines.filter((l) =>
    divergent.has(l.id) && !l.divergence_reason?.trim());
  if (withoutReason.length > 0) throw new ApiError(400,
    "motivo_divergencia_obrigatorio",
    "Toda divergência exige motivo antes de aprovar/postar.",
    { lineIds: withoutReason.map((l) => l.id) });
  return lines;
}

/**
 * Posta o inventário (owner/admin, aprovado): uma operação
 * `ajuste_inventario` idempotente com as divergências por lote.
 * Movimento durante a contagem marca a linha para revisão e bloqueia
 * (a marcação é commitada; o erro vem depois, com as linhas).
 * Retry com a mesma chave devolve a sessão postada original.
 */
export async function postInventoryCount(
  db: Database, ctx: Ctx, countId: string, data: any,
): Promise<any> {
  let blocked: { lineIds: string[] } | null = null;
  try {
    const result = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`inventory-count:${ctx.companyId}:${countId}`]);
      const count = await loadCountTx(tx, ctx, countId);
      if (!count) throw new ApiError(404, "nao_encontrado");
      if (count.status === "postada") {
        // Idempotência: mesma sessão já postada devolve o original.
        const detail = await countDetailTx(tx, ctx, countId, role);
        return { ...detail, deduplicated: true };
      }
      if (count.status !== "em_revisao")
        throw new ApiError(409, "transicao_invalida",
          "Postar exige sessão em revisão (contada e enviada).");
      if (!count.approved_by)
        throw new ApiError(409, "aprovacao_necessaria",
          "Postar inventário exige aprovação de owner/admin antes.");
      const lines = await assertReadyToPostTx(tx, ctx, count);

      // Movimento durante a contagem: o nº de movimentações da linha
      // cresceu desde a abertura -> volta para revisão, não posta.
      const moved: string[] = [];
      for (const line of lines) {
        const current = Number((await tx.query(
          line.lot_id
            ? `select count(*) as total
               from public.stock_movement_lines_operational
               where company_id = $1 and lot_id = $2`
            : `select count(*) as total
               from public.stock_movement_lines_operational
               where company_id = $1 and stock_item_id = $2
                 and location_id = $3`,
          line.lot_id
            ? [ctx.companyId, line.lot_id]
            : [ctx.companyId, line.stock_item_id, line.location_id],
        )).rows[0]?.total ?? 0);
        if (current !== Number(line.baseline_movement_count)) {
          moved.push(line.id);
        }
      }
      if (moved.length > 0) {
        for (const lineId of moved) {
          await tx.query(
            `update public.inventory_count_lines
               set needs_review = true,
                   review_reason = 'Movimento de estoque durante a contagem: confira o novo saldo, reconte e envie de novo.'
             where company_id = $1 and id = $2`,
            [ctx.companyId, lineId]);
        }
        await tx.query(
          `update public.inventory_counts
             set approved_by = null, approved_at = null
           where company_id = $1 and id = $2`,
          [ctx.companyId, countId]);
        await audit(tx, ctx, "inventory_count_movement_block",
          "inventory_counts", countId, { lineIds: moved });
        blocked = { lineIds: moved };
        return null;
      }

      const divergences = lines
        .map((l) => ({
          line: l,
          delta: dec(l.recount_qty ?? l.counted_qty)
            .sub(l.expected_qty),
        }))
        .filter((d) => !d.delta.isZero());
      let operationId: string | null = null;
      let deduplicated = false;
      if (divergences.length > 0) {
        const operation = await postStockOperationTx(tx, ctx, {
          operationKind: "ajuste_inventario",
          idempotencyKey: data.idempotencyKey,
          sourceType: "inventory_count",
          sourceId: countId,
          sourceKind: "ajuste_inventario",
          reasonCode: "inventario",
          reasonNotes: data.reasonNotes
            ?? `Inventário ${countId}: ${divergences.length} divergência(s) aprovada(s).`,
          lines: divergences.map(({ line, delta }) => ({
            stockItemId: line.stock_item_id,
            qtyDelta: delta.toString(),
            lotId: line.lot_id ?? null,
          })),
        });
        operationId = operation.id;
        deduplicated = operation.deduplicated;
      }
      // Sem divergência: posta sem operação (nada para ajustar);
      // posted_operation_id fica nulo e o retry devolve a sessão.
      await tx.query(
        `update public.inventory_counts
           set status = 'postada', posted_operation_id = $3,
               posted_at = now()
         where company_id = $1 and id = $2`,
        [ctx.companyId, countId, operationId]);
      await audit(tx, ctx, "post_inventory_count", "inventory_counts",
        countId, { operationId, divergences: divergences.length });
      const detail = await countDetailTx(tx, ctx, countId, role);
      return { ...detail, deduplicated };
    });
    if (blocked) {
      throw new ApiError(409, "movimento_durante_contagem",
        "Houve movimento de estoque durante a contagem: as linhas afetadas voltaram para revisão e nada foi postado. Confira o novo saldo, reconte e aprove de novo.",
        blocked);
    }
    return result;
  } catch (e) { mapInventoryDbError(e); }
}
