/**
 * Contrato interno de reserva/baixa/estorno (Fase 4 etapa 3, plano
 * §2.4, §3.8; estendido na Fase 5 etapa 4 para reserva parcial
 * explícita e chamadas transacionais dentro da transação da venda —
 * núcleos `*Tx`, sem abrir transação própria; Fase 6 etapa 3:
 * consumo PARCIAL de reserva por lote, entrada de produto acabado
 * transacional e restauração da parcela consumida no estorno).
 *
 * - reservar(origem, itens, chave): aloca FEFO, reduz o disponível,
 *   falta detalhada por item sem reserva parcial silenciosa;
 * - liberar/expirar: devolve o disponível;
 * - consumir reserva: baixa nos lotes reservados, custo médio;
 * - baixar(origem, itens ou reserva, chave): consumo idempotente
 *   (consumo_producao/saida_producao/venda_revenda e demais saídas),
 *   inclusive por explosão de ficha composta em folhas;
 * - estornar: devolve os mesmos lotes/custo (reverseStockOperation).
 * Retry com a mesma chave devolve o original; mesma chave com outro
 * conteúdo é conflito. Parcial só com allowPartial explícito, com a
 * pendência devolvida ao chamador.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import {
  convertQtyDec, expandRecipeLeaves,
} from "@/lib/domain/recipe-cost";
import {
  allocateFefo, dateOf, stableStringify, type LotState,
} from "@/lib/domain/stock";
import type { UnitCode } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";
import { requireWrite, roleOf, type Ctx } from "@/lib/repositories";
import { readSource }
  from "@/lib/repositories/permissions";
import { loadVersionNode } from "@/lib/repositories/recipes";
import {
  fmtQty, mapStockDbError, operationDetailTx, postStockOperationTx,
  reverseStockOperation, reverseStockOperationTx,
  type StockOperationKind,
} from "@/lib/repositories/stock";

export { reverseStockOperation as reverseStockContractOperation };
export { reverseStockOperationTx as reverseStockContractOperationTx };

const dec = (v: unknown) => Dec.from(String(v ?? 0));
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

function hashPayload(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export interface ContractItemInput {
  stockItemId: string;
  qty: number | string;
  unitCode?: UnitCode;
  /**
   * Local de atendimento (Fase 9): quando informado, só lotes
   * daquele local contam para disponibilidade/alocação FEFO.
   * Sem local, vale o comportamento histórico (todos os locais).
   */
  locationId?: string | null;
}
export interface ContractSource {
  sourceType: string;
  sourceId: string;
  sourceKind?: string;
}
export interface Shortage {
  stockItemId: string;
  locationId?: string | null;
  itemName: string;
  baseUnitCode: string;
  needed: string;
  available: string;
  shortage: string;
}

interface LoadedItem {
  row: any;
  stockItemId: string;
  locationId: string | null;
  name: string;
  lots: LotState[];
  available: Dec;
}

/** Chave item+local: o mesmo item pode ser pedido em locais distintos. */
const itemKey = (stockItemId: string,
  locationId?: string | null) =>
  `${stockItemId}|${locationId ?? ""}`;

function itemName(r: any): string {
  if (r.ingredient_name) return r.ingredient_name;
  return r.variant_name && r.variant_name !== "Padrão"
    ? `${r.product_name} — ${r.variant_name}`
    : (r.product_name ?? "Item");
}

async function advisoryLock(tx: Tx, key: string) {
  await tx.query(
    `select pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
}

/** Expira reservas vencidas antes de calcular disponibilidade. */
async function expireDueTx(tx: Tx, ctx: Ctx): Promise<boolean> {
  // 2.8: viewer não expira (função é writer/loja/bootstrap);
  // a leitura dele deriva o vencido sem escrever. Writer e
  // loja expiram de verdade antes de calcular.
  if (ctx.actorKind !== "loja") {
    const row = (await tx.query(
      `select app.actor_role($1) as role`, [ctx.companyId]))
      .rows[0] as any;
    if (row?.role === "viewer") return false;
  }
  await tx.query(`select app.expire_stock_reservations($1)`,
    [ctx.companyId]);
  return true;
}

async function loadItemsTx(
  tx: Tx, ctx: Ctx,
  inputs: { stockItemId: string; locationId?: string | null }[],
): Promise<Map<string, LoadedItem>> {
  const itemIds = [...new Set(inputs.map((i) => i.stockItemId))];
  const rows = (await tx.query(
    `select s.*, i.name as ingredient_name, i.density_g_per_ml,
            p.name as product_name, v.name as variant_name
     from public.stock_items s
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join ${readSource(ctx, "product_variants")} v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     where s.company_id = $1 and s.id = any($2::uuid[])
       and s.deleted_at is null`,
    [ctx.companyId, itemIds])).rows as any[];
  const map = new Map<string, LoadedItem>();
  for (const input of inputs) {
    const key = itemKey(input.stockItemId, input.locationId);
    if (map.has(key)) continue;
    const row = rows.find((r) => r.id === input.stockItemId);
    if (!row) throw new ApiError(404, "item_nao_encontrado",
      "Item de estoque não encontrado nesta empresa.");
    if (!row.is_active) throw new ApiError(409, "item_inativo",
      `Item inativo não movimenta estoque: ${itemName(row)}.`);
    if (!row.track_stock) throw new ApiError(409,
      "item_sem_controle_estoque",
      `Item sem controle de estoque ativado: ${itemName(row)}.`);
    map.set(key, { row, stockItemId: input.stockItemId,
      locationId: input.locationId ?? null,
      name: itemName(row), lots: [], available: Dec.zero() });
  }
  // Views operacionais (038/041): lote sem custo de aquisição e
  // saldo/reservado por quantidade — vale para member/viewer e
  // para a loja, que não leem as tabelas base. Reservas vencidas
  // já foram expiradas por expireDueTx antes desta leitura.
  const lotRows = (await tx.query(
    `select l.*, coalesce(b.qty_on_hand, 0) as qty_on_hand,
            greatest(coalesce(b.qty_reserved, 0)
              - coalesce(exp.qty, 0), 0) as qty_reserved
     from public.stock_lots_operational l
     left join public.stock_lot_balances_operational b
       on b.company_id = l.company_id and b.lot_id = l.id
     left join (
       -- Reserva ativa vencida ainda não expirada (leitura de
       -- viewer não escreve): não segura disponibilidade.
       select rl.lot_id,
              sum(rl.qty_reserved - rl.qty_consumed) as qty
       from public.stock_reservation_lines rl
       join public.stock_reservations r
         on r.company_id = rl.company_id
        and r.id = rl.reservation_id
       where rl.company_id = $1 and r.status = 'ativa'
         and r.expires_at is not null and r.expires_at <= now()
       group by rl.lot_id) exp on exp.lot_id = l.id
     where l.company_id = $1 and l.stock_item_id = any($2::uuid[])`,
    [ctx.companyId, itemIds])).rows as any[];
  const today = dateOf(new Date());
  for (const lot of lotRows) {
    // Lote entra em cada leitura do item cujo local ele atende
    // (sem local = todos; com local = só o local de atendimento).
    const targets = [...map.values()].filter(
      (l) => l.stockItemId === lot.stock_item_id
        && (l.locationId === null
          || l.locationId === lot.location_id));
    for (const loaded of targets) {
    const state: LotState = {
      id: lot.id, lotCode: lot.lot_code, status: lot.status,
      expiresAt: dateOnlyStr(lot.expires_at),
      receivedAt: new Date(lot.received_at).toISOString(),
      qtyOnHand: String(lot.qty_on_hand ?? 0),
      qtyReserved: String(lot.qty_reserved ?? 0),
    };
    (state as any).locationId = lot.location_id;
    loaded.lots.push(state);
    const { allocations } = allocateFefo([state], "999999999999",
      { today, mode: "consumo" });
    loaded.available = loaded.available.add(
      allocations[0]?.qty ?? Dec.zero());
    }
  }
  return map;
}

/** Agrega itens repetidos convertendo para a unidade base. */
function aggregateItems(
  items: ContractItemInput[], loaded: Map<string, LoadedItem>,
): Map<string, Dec> {
  const needed = new Map<string, Dec>();
  for (const line of items) {
    const loadedItem = loaded.get(
      itemKey(line.stockItemId, line.locationId)) as LoadedItem;
    const qty = Dec.from(line.qty);
    if (!qty.isPositive()) throw new ApiError(400, "dados_invalidos",
      "Quantidade precisa ser positiva.");
    let baseQty: Dec;
    try {
      baseQty = convertQtyDec(qty,
        line.unitCode ?? loadedItem.row.base_unit_code,
        loadedItem.row.base_unit_code,
        loadedItem.row.density_g_per_ml === null
          ? null : String(loadedItem.row.density_g_per_ml));
    } catch {
      throw new ApiError(400, "conversao_invalida",
        `Conversão inválida para ${loadedItem.name}: entre massa e volume, informe a densidade (g/ml) no cadastro.`);
    }
    const key = itemKey(line.stockItemId, line.locationId);
    needed.set(key, (needed.get(key) ?? Dec.zero()).add(baseQty));
  }
  return needed;
}

function shortagesOf(
  needed: Map<string, Dec>, loaded: Map<string, LoadedItem>,
): Shortage[] {
  const shortages: Shortage[] = [];
  for (const [key, qty] of needed) {
    const loadedItem = loaded.get(key) as LoadedItem;
    if (qty.cmp(loadedItem.available) > 0) {
      shortages.push({
        stockItemId: loadedItem.stockItemId,
        locationId: loadedItem.locationId,
        itemName: loadedItem.name,
        baseUnitCode: loadedItem.row.base_unit_code,
        needed: qty.toString(),
        available: loadedItem.available.toString(),
        shortage: qty.sub(loadedItem.available).toString(),
      });
    }
  }
  return shortages;
}

function shortageError(shortages: Shortage[]): ApiError {
  const detail = shortages.map((s) =>
    `${s.itemName}: necessário ${fmtQty(s.needed)} ${s.baseUnitCode}, `
    + `disponível ${fmtQty(s.available)} ${s.baseUnitCode}`).join("; ");
  return new ApiError(409, "saldo_insuficiente",
    `Saldo disponível insuficiente (lote vencido/quarentena/reservado não conta): ${detail}.`,
    { shortages });
}

async function reservationDetailTx(
  tx: Tx, ctx: Ctx, reservationId: string,
) {
  const row = (await tx.query(
    `select * from public.stock_reservations
     where company_id = $1 and id = $2`,
    [ctx.companyId, reservationId])).rows[0] as any;
  if (!row) return null;
  const lines = (await tx.query(
    `select rl.*, lot.lot_code, lot.expires_at as lot_expires_at,
            s.base_unit_code, i.name as ingredient_name,
            p.name as product_name, v.name as variant_name
     from public.stock_reservation_lines rl
     join public.stock_items s
       on s.company_id = rl.company_id and s.id = rl.stock_item_id
     join public.stock_lots_operational lot
       on lot.company_id = rl.company_id and lot.id = rl.lot_id
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join ${readSource(ctx, "product_variants")} v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     where rl.company_id = $1 and rl.reservation_id = $2
     order by i.name, p.name, lot.expires_at nulls last`,
    [ctx.companyId, reservationId])).rows as any[];
  return {
    id: row.id,
    status: row.status,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceKind: row.source_kind,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lines: lines.map((l) => ({
      id: l.id,
      stockItemId: l.stock_item_id,
      itemName: itemName(l),
      baseUnitCode: l.base_unit_code,
      lotId: l.lot_id,
      lotCode: l.lot_code,
      lotExpiresAt: dateOnlyStr(l.lot_expires_at),
      locationId: l.location_id,
      qtyReserved: Number(l.qty_reserved),
      qtyConsumed: Number(l.qty_consumed),
      qtyReservedFormatted: fmtQty(String(l.qty_reserved)),
    })),
  };
}

export async function getStockReservation(
  db: Database, ctx: Ctx, reservationId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const expired = await expireDueTx(tx, ctx);
    const detail = await reservationDetailTx(tx, ctx, reservationId);
    if (!detail) throw new ApiError(404, "nao_encontrado");
    if (!expired && detail.status === "ativa" && detail.expiresAt
        && new Date(detail.expiresAt).getTime() <= Date.now()) {
      // Viewer: vencido derivado na leitura, sem escrever.
      return { ...detail, status: "expirada" };
    }
    return detail;
  });
}

/**
 * reservar(origem, itens, chave): FEFO, reduz disponível, idempotente.
 * Falta em qualquer item recusa tudo com detalhe por item — parcial
 * só com allowPartial explícito (Fase 5: autorização registrada pelo
 * chamador), reservando o disponível e devolvendo a falta detalhada.
 * Sem nada reservável no parcial, reservation é null (nada gravado).
 */
export async function reserveStockTx(
  tx: Tx, ctx: Ctx,
  input: ContractSource & {
    idempotencyKey: string;
    expiresAt?: string | null;
    items: ContractItemInput[];
    allowPartial?: boolean;
  },
) {
  if (!input.items?.length) throw new ApiError(400,
    "reserva_sem_itens", "Informe ao menos um item para reservar.");
  const hash = hashPayload({
    sourceType: input.sourceType, sourceId: input.sourceId,
    sourceKind: input.sourceKind ?? "reserva",
    expiresAt: input.expiresAt ?? null,
    ...(input.allowPartial ? { allowPartial: true } : {}),
    items: input.items.map((i) => ({
      stockItemId: i.stockItemId, qty: String(i.qty),
      unitCode: i.unitCode ?? null,
      ...(i.locationId ? { locationId: i.locationId } : {}),
    })),
  });
  await advisoryLock(tx,
    `stock-reservation:${ctx.companyId}:${input.idempotencyKey}`);
  const existing = (await tx.query(
    `select id, payload_hash from public.stock_reservations
     where company_id = $1 and idempotency_key = $2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) {
    if (existing.payload_hash !== hash) throw new ApiError(409,
      "idempotencia_conflito",
      "Esta chave de idempotência já foi usada com outro conteúdo.");
    const detail = await reservationDetailTx(tx, ctx, existing.id);
    return { ...detail!, deduplicated: true,
             shortages: [] as Shortage[], partial: false,
             reserved: reservedOf(detail!) };
  }
  await expireDueTx(tx, ctx);
  const itemIds = [...new Set(
    input.items.map((i) => i.stockItemId))].sort();
  for (const id of itemIds)
    await advisoryLock(tx, `stock-item:${ctx.companyId}:${id}`);
  const loaded = await loadItemsTx(tx, ctx, input.items);
  const needed = aggregateItems(input.items, loaded);
  const shortages = shortagesOf(needed, loaded);
  if (shortages.length > 0 && !input.allowPartial) {
    throw shortageError(shortages);
  }
  const targets = new Map<string, Dec>();
  for (const [key, qty] of needed) {
    const available = (loaded.get(key) as LoadedItem).available;
    const take = qty.cmp(available) <= 0 ? qty : available;
    if (take.isPositive()) targets.set(key, take);
  }
  if (targets.size === 0) {
    return { id: null as string | null, status: "sem_reserva",
             sourceType: input.sourceType, sourceId: input.sourceId,
             sourceKind: input.sourceKind ?? "reserva",
             idempotencyKey: input.idempotencyKey, expiresAt: null,
             createdBy: null, createdAt: null, updatedAt: null,
             lines: [] as any[], deduplicated: false,
             shortages, partial: shortages.length > 0,
             reserved: [] as { stockItemId: string; qty: string }[] };
  }
  const today = dateOf(new Date());
  const lines: any[] = [];
  for (const [key, qty] of targets) {
    const loadedItem = loaded.get(key) as LoadedItem;
    const itemId = loadedItem.stockItemId;
    const { allocations, shortage } = allocateFefo(
      loadedItem.lots, qty, { today, mode: "consumo" });
    if (shortage.isPositive()) {
      throw shortageError(shortagesOf(needed, loaded));
    }
    for (const allocation of allocations) {
      const lot = loadedItem.lots.find(
        (l) => l.id === allocation.lotId) as any;
      lines.push({
        stockItemId: itemId,
        lotId: allocation.lotId,
        locationId: lot.locationId,
        qtyReserved: allocation.qty.format(6),
      });
    }
  }
  // Espera da loja tem teto de 7 dias no SQL (040): prazo de
  // pagamento configurado no teto (10080 min) ou relógio da
  // aplicação à frente do banco não pode estourar a espera —
  // limita ao teto real, sem prorrogar o prazo do pedido.
  let effectiveExpiresAt = input.expiresAt ?? null;
  if (input.sourceType === "loja" && effectiveExpiresAt) {
    const cap = (await tx.query(
      `select (now() + interval '7 days' - interval '1 minute')
         as cap`)).rows[0] as any;
    const capDate = new Date(cap.cap);
    if (new Date(effectiveExpiresAt) > capDate) {
      effectiveExpiresAt = capDate.toISOString();
    }
  }
  const result = (await tx.query<{ result: any }>(
    `select app.create_stock_reservation($1::jsonb) as result`,
    [JSON.stringify({
      companyId: ctx.companyId,
      idempotencyKey: input.idempotencyKey,
      payloadHash: hash,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceKind: input.sourceKind ?? "reserva",
      expiresAt: effectiveExpiresAt,
      lines,
      auditSummary: {
        sourceType: input.sourceType, sourceId: input.sourceId,
        lines: lines.length,
        partial: shortages.length > 0,
      },
    })])).rows[0].result;
  const detail = await reservationDetailTx(tx, ctx, result.reservationId);
  if (!detail) throw new ApiError(500, "reserva_sem_retorno");
  return { ...detail!, deduplicated: result.deduplicated,
           shortages, partial: shortages.length > 0,
           reserved: reservedOf(detail!) };
}

function reservedOf(detail: { lines: any[] }) {
  const byItem = new Map<string, Dec>();
  for (const line of detail.lines) {
    byItem.set(line.stockItemId,
      (byItem.get(line.stockItemId) ?? Dec.zero())
        .add(Dec.from(String(line.qtyReserved))));
  }
  return [...byItem.entries()].map(([stockItemId, qty]) => ({
    stockItemId, qty: qty.toString(),
  }));
}

export async function reserveStock(
  db: Database, ctx: Ctx,
  input: ContractSource & {
    idempotencyKey: string;
    expiresAt?: string | null;
    items: ContractItemInput[];
    allowPartial?: boolean;
  },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      return reserveStockTx(tx, ctx, input);
    });
  } catch (e) { mapStockDbError(e); }
}

/**
 * Disponibilidade FEFO por item (vencido/quarentena/reservado fora),
 * para o chamador decidir falta/parcial antes de reservar — dentro
 * da mesma transação, com as travas por item já tomadas.
 */
export async function stockAvailabilityTx(
  tx: Tx, ctx: Ctx, items: ContractItemInput[],
): Promise<{
  shortages: Shortage[];
  available: { stockItemId: string; locationId: string | null;
    itemName: string;
    baseUnitCode: string; needed: string; available: string }[];
}> {
  await expireDueTx(tx, ctx);
  const itemIds = [...new Set(items.map((i) => i.stockItemId))].sort();
  for (const id of itemIds)
    await advisoryLock(tx, `stock-item:${ctx.companyId}:${id}`);
  const loaded = await loadItemsTx(tx, ctx, items);
  const needed = aggregateItems(items, loaded);
  return {
    shortages: shortagesOf(needed, loaded),
    available: [...needed.entries()].map(([key, qty]) => {
      const item = loaded.get(key) as LoadedItem;
      return {
        stockItemId: item.stockItemId,
        locationId: item.locationId, itemName: item.name,
        baseUnitCode: item.row.base_unit_code,
        needed: qty.toString(), available: item.available.toString(),
      };
    }),
  };
}

/** liberar_reserva: devolve o disponível (idempotente no estado final). */
export async function releaseStockReservation(
  db: Database, ctx: Ctx, reservationId: string,
) {
  return transitionReservation(db, ctx, reservationId, "liberada");
}

export async function releaseStockReservationTx(
  tx: Tx, ctx: Ctx, reservationId: string,
) {
  return transitionReservationTx(tx, ctx, reservationId, "liberada");
}

/** Expira reservas vencidas da empresa; devolve quantas expiraram. */
export async function expireStockReservations(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      const result = (await tx.query<{ result: any }>(
        `select app.expire_stock_reservations($1) as result`,
        [ctx.companyId])).rows[0].result;
      return { expired: Number(result.expired ?? 0) };
    });
  } catch (e) { mapStockDbError(e); }
}

async function transitionReservation(
  db: Database, ctx: Ctx, reservationId: string,
  next: "liberada" | "expirada",
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      return transitionReservationTx(tx, ctx, reservationId, next);
    });
  } catch (e) { mapStockDbError(e); }
}

export async function transitionReservationTx(
  tx: Tx, ctx: Ctx, reservationId: string,
  next: "liberada" | "expirada",
) {
  await advisoryLock(tx,
    `stock-reservation-id:${ctx.companyId}:${reservationId}`);
  const current = await reservationDetailTx(tx, ctx, reservationId);
  if (!current) throw new ApiError(404, "nao_encontrado");
  if (current.status === next) {
    return { ...current, deduplicated: true };
  }
  if (current.status !== "ativa") throw new ApiError(409,
    "reserva_nao_ativa",
    `Reserva em estado ${current.status} não pode ser ${next}.`);
  await tx.query(
    `select app.transition_stock_reservation($1, $2, $3)`,
    [ctx.companyId, reservationId, next]);
  const detail = await reservationDetailTx(tx, ctx, reservationId);
  return { ...detail!, deduplicated: false };
}

export type DeductKind = Extract<StockOperationKind,
  "consumo_producao" | "venda_revenda" | "saida_manual"
  | "devolucao_fornecedor">;

/**
 * baixar(origem, itens ou reserva, chave): postagem idempotente pelo
 * custo médio, lotes FEFO (ou os lotes da reserva consumida).
 * `saida_producao` é entrada de produto acabado: use
 * postFinishedGoodsEntry. Falta detalhada sem parcial silencioso;
 * parcial só com allowPartial, devolvendo a pendência.
 */
export async function deductStockTx(
  tx: Tx, ctx: Ctx,
  input: ContractSource & {
    operationKind: DeductKind;
    idempotencyKey: string;
    items?: ContractItemInput[];
    reservationId?: string;
    reasonCode?: string | null;
    reasonNotes?: string | null;
    allowPartial?: boolean;
  },
) {
  await expireDueTx(tx, ctx);
  const sourceKind = input.sourceKind ?? input.operationKind;

  if (input.reservationId) {
    await advisoryLock(tx,
      `stock-reservation-id:${ctx.companyId}:${input.reservationId}`);
    const reservation = await reservationDetailTx(
      tx, ctx, input.reservationId);
    if (!reservation) throw new ApiError(404, "nao_encontrado");
    if (reservation.status === "consumida") {
      // Retry do consumo: a operação original volta pela chave;
      // reserva já totalmente consumida (ex.: baixa parcial da
      // produção, Fase 6 etapa 3) não baixa de novo.
      const existingOp = (await tx.query(
        `select * from public.stock_operations_operational
         where company_id = $1 and idempotency_key = $2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (!existingOp) {
        throw new ApiError(409, "reserva_ja_consumida",
          "Esta reserva já foi totalmente consumida; nada resta "
          + "para baixar.");
      }
      if (existingOp.operation_kind !== input.operationKind
        || existingOp.source_type !== input.sourceType
        || existingOp.source_id !== input.sourceId
        || existingOp.source_kind !== sourceKind) {
        throw new ApiError(409, "chave_idempotencia_conflito",
          "Chave de idempotência já usada com outro conteúdo.");
      }
      const detail = await operationDetailTx(tx, ctx, existingOp.id);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return { operation: { ...detail, deduplicated: true },
               reservation, shortages: [] as Shortage[],
               partial: false };
    }
    if (reservation.status !== "ativa") throw new ApiError(409,
      "reserva_nao_ativa",
      `Reserva em estado ${reservation.status} não pode ser consumida.`);
    // Consome primeiro (libera o reservado) e baixa nos mesmos
    // lotes na mesma transação: falha na baixa desfaz tudo.
    await tx.query(
      `select app.transition_stock_reservation($1, $2, 'consumida')`,
      [ctx.companyId, input.reservationId]);
    // Só o restante reservado baixa: parcela já consumida na
    // produção (consumo parcial) não repete no pronto/entrega.
    const operation = await postStockOperationTx(tx, ctx, {
      operationKind: input.operationKind,
      idempotencyKey: input.idempotencyKey,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceKind,
      reasonCode: input.reasonCode ?? "contrato_baixa",
      reasonNotes: input.reasonNotes ?? null,
      lines: reservation.lines
        .filter((l) => dec(l.qtyReserved)
          .sub(String(l.qtyConsumed)).isPositive())
        .map((l) => ({
          stockItemId: l.stockItemId,
          qty: dec(l.qtyReserved).sub(String(l.qtyConsumed))
            .toString(),
          lotId: l.lotId,
        })),
    });
    const consumed = await reservationDetailTx(
      tx, ctx, input.reservationId);
    return { operation, reservation: consumed,
             shortages: [] as Shortage[], partial: false };
  }

  if (!input.items?.length) throw new ApiError(400,
    "baixa_sem_itens",
    "Informe itens ou uma reserva para baixar.");
  // Retry idempotente antes da conferência de saldo: a primeira
  // baixa já reduziu o disponível e não pode virar "falta".
  const existingOp = (await tx.query(
    `select * from public.stock_operations_operational
     where company_id = $1 and idempotency_key = $2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existingOp) {
    if (existingOp.operation_kind !== input.operationKind
      || existingOp.source_type !== input.sourceType
      || existingOp.source_id !== input.sourceId) {
      throw new ApiError(409, "idempotencia_conflito",
        "Esta chave de idempotência já foi usada com outro conteúdo.");
    }
    const opLines = (await tx.query(
      `select * from public.stock_movement_lines_operational
       where company_id = $1 and operation_id = $2
       order by line_number, created_at`,
      [ctx.companyId, existingOp.id])).rows as any[];
    return {
      operation: {
        id: existingOp.id,
        operationKind: existingOp.operation_kind,
        status: existingOp.status,
        deduplicated: true,
        lines: opLines.map((l) => ({
          id: l.id, stockItemId: l.stock_item_id, lotId: l.lot_id,
          qtyDelta: Number(l.qty_delta),
          unitCost: Number(l.unit_cost),
          totalCost: Number(l.total_cost),
        })),
      },
      reservation: null, shortages: [] as Shortage[],
      partial: false,
    };
  }
  const itemIds = [...new Set(
    input.items.map((i) => i.stockItemId))].sort();
  for (const id of itemIds)
    await advisoryLock(tx, `stock-item:${ctx.companyId}:${id}`);
  const loaded = await loadItemsTx(tx, ctx, input.items);
  const needed = aggregateItems(input.items, loaded);
  const shortages = shortagesOf(needed, loaded);
  if (shortages.length > 0 && !input.allowPartial) {
    throw shortageError(shortages);
  }
  const lines = [...needed.entries()]
    .map(([key, qty]) => {
      const item = loaded.get(key) as LoadedItem;
      const take = qty.cmp(item.available) <= 0
        ? qty : item.available;
      return { stockItemId: item.stockItemId, qty: take };
    })
    .filter((l) => l.qty.isPositive())
    .map((l) => ({ stockItemId: l.stockItemId,
                   qty: l.qty.toString() }));
  if (lines.length === 0) throw shortageError(shortages);
  const operation = await postStockOperationTx(tx, ctx, {
    operationKind: input.operationKind,
    idempotencyKey: input.idempotencyKey,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceKind,
    reasonCode: input.reasonCode ?? "contrato_baixa",
    reasonNotes: input.reasonNotes ?? null,
    lines,
  });
  return { operation, reservation: null, shortages,
           partial: shortages.length > 0 };
}

export async function deductStock(
  db: Database, ctx: Ctx,
  input: ContractSource & {
    operationKind: DeductKind;
    idempotencyKey: string;
    items?: ContractItemInput[];
    reservationId?: string;
    reasonCode?: string | null;
    reasonNotes?: string | null;
    allowPartial?: boolean;
  },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      return deductStockTx(tx, ctx, input);
    });
  } catch (e) { mapStockDbError(e); }
}

/**
 * Entrada de produto acabado (`saida_producao`): o custo vem da
 * ficha/snapshot na Fase 6; aqui o contrato aceita o custo informado
 * pelo chamador interno, idempotente por origem/chave.
 */
export async function postFinishedGoodsEntry(
  db: Database, ctx: Ctx,
  input: ContractSource & {
    idempotencyKey: string;
    items: (ContractItemInput & { unitCost: number | string })[];
    reasonNotes?: string | null;
  },
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      return postFinishedGoodsEntryTx(tx, ctx, input);
    });
  } catch (e) { mapStockDbError(e); }
}

/**
 * Entrada de produto acabado dentro da transação do chamador
 * (Fase 6 etapa 3): concluir produção, baixar insumos, entrar o
 * excedente/manual e gravar eventos atomicamente. Custo unitário
 * vem do chamador (materiais consumidos + custos diretos da
 * ficha, sem indiretos da precificação).
 */
export async function postFinishedGoodsEntryTx(
  tx: Tx, ctx: Ctx,
  input: ContractSource & {
    idempotencyKey: string;
    items: (ContractItemInput & {
      unitCost: number | string;
      lotCode?: string | null;
      expiresAt?: string | null;
      manufacturedAt?: string | null;
    })[];
    reasonNotes?: string | null;
  },
) {
  const operation = await postStockOperationTx(tx, ctx, {
    operationKind: "saida_producao",
    idempotencyKey: input.idempotencyKey,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceKind: input.sourceKind ?? "saida_producao",
    reasonCode: "producao",
    reasonNotes: input.reasonNotes ?? null,
    lines: input.items.map((i) => ({
      stockItemId: i.stockItemId, qty: i.qty,
      unitCode: i.unitCode, unitCost: i.unitCost,
      lotCode: i.lotCode ?? null,
      expiresAt: i.expiresAt ?? null,
      manufacturedAt: i.manufacturedAt ?? null,
    })),
  });
  return { operation };
}

export interface ReservationConsumptionLine {
  reservationLineId: string;
  stockItemId: string;
  lotId: string;
  qty: string;
}

/**
 * Consumo parcial de reserva (Fase 6 etapa 3, plano §3.7): baixa
 * só a parcela pedida, nos lotes já reservados (FEFO entre as
 * linhas da reserva), mantendo o restante reservado para o
 * `pronto`/próxima fornada — sem liberar e recriar a reserva e
 * sem segunda reserva. Idempotente pela chave da operação:
 * retry devolve a operação original sem consumir de novo.
 * Pedir mais do que o restante reservado é erro detalhado (o
 * chamador decide falta/override antes, nunca parcial silencioso
 * aqui dentro).
 */
export async function consumeReservationPartialTx(
  tx: Tx, ctx: Ctx,
  input: ContractSource & {
    reservationId: string;
    operationKind: DeductKind;
    idempotencyKey: string;
    items: ContractItemInput[];
    reasonCode?: string | null;
    reasonNotes?: string | null;
  },
) {
  const sourceKind = input.sourceKind ?? input.operationKind;
  await advisoryLock(tx,
    `stock-reservation-id:${ctx.companyId}:${input.reservationId}`);
  const existingOp = (await tx.query(
    `select * from public.stock_operations_operational
     where company_id = $1 and idempotency_key = $2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existingOp) {
    if (existingOp.operation_kind !== input.operationKind
      || existingOp.source_type !== input.sourceType
      || existingOp.source_id !== input.sourceId) {
      throw new ApiError(409, "idempotencia_conflito",
        "Esta chave de idempotência já foi usada com outro conteúdo.");
    }
    const opLines = (await tx.query(
      `select * from public.stock_movement_lines_operational
       where company_id = $1 and operation_id = $2
       order by line_number, created_at`,
      [ctx.companyId, existingOp.id])).rows as any[];
    const reservation = await reservationDetailTx(
      tx, ctx, input.reservationId);
    return {
      operation: {
        id: existingOp.id,
        operationKind: existingOp.operation_kind,
        status: existingOp.status, deduplicated: true,
        lines: opLines.map((l) => ({
          id: l.id, stockItemId: l.stock_item_id, lotId: l.lot_id,
          qtyDelta: Number(l.qty_delta),
          unitCost: Number(l.unit_cost),
          totalCost: Number(l.total_cost),
        })),
      },
      reservation,
      consumedLines: [] as ReservationConsumptionLine[],
      deduplicated: true,
    };
  }
  await expireDueTx(tx, ctx);
  const reservation = await reservationDetailTx(
    tx, ctx, input.reservationId);
  if (!reservation) throw new ApiError(404, "nao_encontrado");
  if (reservation.status !== "ativa") {
    throw new ApiError(409, "reserva_nao_ativa",
      `Reserva em estado ${reservation.status} não pode ser consumida.`);
  }
  // Linhas restantes em ordem FEFO (validade, recebimento, código).
  const lineRows = (await tx.query(
    `select rl.*, lot.lot_code, lot.expires_at as lot_expires_at,
            lot.received_at as lot_received_at, lot.status as lot_status
     from public.stock_reservation_lines rl
     join public.stock_lots_operational lot
       on lot.company_id = rl.company_id and lot.id = rl.lot_id
     where rl.company_id = $1 and rl.reservation_id = $2
       and rl.qty_reserved > rl.qty_consumed
     order by lot.expires_at nulls last, lot.received_at,
       lot.lot_code nulls last, rl.id`,
    [ctx.companyId, input.reservationId])).rows as any[];
  const wanted = new Map<string, Dec>();
  for (const item of input.items) {
    const qty = Dec.from(item.qty);
    if (!qty.isPositive()) throw new ApiError(400, "dados_invalidos",
      "Quantidade de consumo precisa ser positiva.");
    wanted.set(item.stockItemId,
      (wanted.get(item.stockItemId) ?? Dec.zero()).add(qty));
  }
  const consumedLines: ReservationConsumptionLine[] = [];
  for (const [stockItemId, qty] of wanted) {
    let remaining = qty;
    for (const line of lineRows.filter(
      (l) => l.stock_item_id === stockItemId)) {
      if (!remaining.isPositive()) break;
      const lineRemaining = dec(line.qty_reserved)
        .sub(String(line.qty_consumed));
      const take = lineRemaining.cmp(remaining) <= 0
        ? lineRemaining : remaining;
      if (!take.isPositive()) continue;
      consumedLines.push({
        reservationLineId: line.id, stockItemId,
        lotId: line.lot_id, qty: take.format(6),
      });
      remaining = remaining.sub(take);
    }
    if (remaining.isPositive()) {
      const detail = reservation.lines.find(
        (l) => l.stockItemId === stockItemId);
      throw new ApiError(409, "consumo_excede_reserva",
        `Consumo de ${detail?.itemName ?? "item"} passa do restante `
        + `reservado: faltam ${fmtQty(remaining.toString())} `
        + `${detail?.baseUnitCode ?? ""} na reserva.`,
        { stockItemId, shortage: remaining.toString() });
    }
  }
  // Consome as parcelas primeiro (libera o reservado delas) e
  // baixa nos mesmos lotes na mesma transação: falha na baixa
  // (lote vencido/quarentena) desfaz tudo.
  await tx.query(
    `select app.consume_stock_reservation_partial($1::jsonb)`,
    [JSON.stringify({
      companyId: ctx.companyId,
      reservationId: input.reservationId,
      lines: consumedLines.map((l) => ({
        reservationLineId: l.reservationLineId, qty: l.qty,
      })),
      auditSummary: {
        sourceType: input.sourceType, sourceId: input.sourceId,
        lines: consumedLines.length,
      },
    })]);
  const operation = await postStockOperationTx(tx, ctx, {
    operationKind: input.operationKind,
    idempotencyKey: input.idempotencyKey,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceKind,
    reasonCode: input.reasonCode ?? "contrato_baixa",
    reasonNotes: input.reasonNotes ?? null,
    lines: consumedLines.map((l) => ({
      stockItemId: l.stockItemId, qty: l.qty, lotId: l.lotId,
    })),
  });
  const after = await reservationDetailTx(tx, ctx, input.reservationId);
  return {
    operation, reservation: after, consumedLines,
    deduplicated: false,
  };
}

/**
 * Restaura parcelas consumidas de uma reserva no estorno do
 * consumo (owner/admin, função do banco confere o papel): a
 * reserva volta a ativa e o reservado materializado acompanha.
 * A operação inversa do livro-razão é postada pelo chamador na
 * mesma transação.
 */
export async function restoreReservationConsumptionTx(
  tx: Tx, ctx: Ctx,
  input: {
    reservationId: string;
    lines: { reservationLineId: string; qty: string }[];
    auditSummary?: unknown;
  },
) {
  await advisoryLock(tx,
    `stock-reservation-id:${ctx.companyId}:${input.reservationId}`);
  const result = (await tx.query<{ result: any }>(
    `select app.restore_stock_reservation_consumption($1::jsonb)
       as result`,
    [JSON.stringify({
      companyId: ctx.companyId,
      reservationId: input.reservationId,
      lines: input.lines,
      auditSummary: input.auditSummary ?? {},
    })])).rows[0].result;
  return result as { reservationId: string; status: string };
}

/**
 * Explosão de ficha composta em folhas -> itens do contrato.
 * `batches` = nº de lotes da ficha (escala). Folha sem item de
 * estoque vira falta detalhada, nunca some em silêncio.
 */
export async function explodeRecipeToContractItems(
  db: Database, ctx: Ctx,
  input: { recipeVersionId: string; batches: number | string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    return explodeRecipeTx(tx, ctx, input);
  });
}

export async function explodeRecipeTx(
  tx: Tx, ctx: Ctx,
  input: { recipeVersionId: string; batches: number | string },
): Promise<{ items: ContractItemInput[]; leaves: any[] }> {
  const node = await loadVersionNode(tx, ctx, input.recipeVersionId);
  let leaves;
  try {
    leaves = expandRecipeLeaves(node, Dec.from(input.batches));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("receita_ciclo")) throw new ApiError(400,
      "receita_ciclo", "Ciclo de receitas na explosão da ficha.");
    if (msg === "profundidade_maxima") throw new ApiError(400,
      "profundidade_maxima", "Profundidade máxima de composição (10).");
    throw new ApiError(400, "explosao_invalida", msg);
  }
  const ingredientIds = leaves.map((l) => l.ingredientId);
  const stockItems = ingredientIds.length === 0 ? [] : (await tx.query(
    `select id, ingredient_id from public.stock_items
     where company_id = $1 and ingredient_id = any($2::uuid[])
       and deleted_at is null`,
    [ctx.companyId, ingredientIds])).rows as any[];
  const byIngredient = new Map(
    stockItems.map((s) => [s.ingredient_id, s.id]));
  const items: ContractItemInput[] = [];
  const shapedLeaves = leaves.map((leaf) => {
    const stockItemId = byIngredient.get(leaf.ingredientId) ?? null;
    if (stockItemId && leaf.qty.isPositive()) {
      items.push({ stockItemId, qty: leaf.qty.toString(),
                   unitCode: leaf.unit });
    }
    return {
      ingredientId: leaf.ingredientId,
      stockItemId,
      name: leaf.name ?? null,
      kind: leaf.kind ?? null,
      qty: leaf.qty.toNumber(),
      qtyExact: leaf.qty.toString(),
      unit: leaf.unit,
    };
  });
  const missing = shapedLeaves.filter((l) => !l.stockItemId);
  if (missing.length > 0) throw new ApiError(409,
    "folha_sem_item_estoque",
    `Ingrediente-folha sem item de estoque: ${missing.map((m) => m.name ?? m.ingredientId).join(", ")}.`,
    { leaves: missing });
  return { items, leaves: shapedLeaves };
}

/** Baixa prevista por explosão de ficha composta (consumo_producao). */
export async function deductRecipeLeaves(
  db: Database, ctx: Ctx,
  input: ContractSource & {
    idempotencyKey: string;
    recipeVersionId: string;
    batches: number | string;
    reasonNotes?: string | null;
    allowPartial?: boolean;
  },
) {
  const exploded = await explodeRecipeToContractItems(db, ctx, input);
  const result = await deductStock(db, ctx, {
    operationKind: "consumo_producao",
    idempotencyKey: input.idempotencyKey,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceKind: input.sourceKind ?? "consumo_producao",
    reasonCode: "producao",
    reasonNotes: input.reasonNotes ?? null,
    allowPartial: input.allowPartial,
    items: exploded.items,
  });
  return { ...result, leaves: exploded.leaves };
}
