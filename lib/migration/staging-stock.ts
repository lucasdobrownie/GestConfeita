/**
 * Migração de abertura do estoque antigo (Fase 4 etapa 3, plano §2.9).
 *
 * Cada item de `legacy_staging_ingredients` vira, uma única vez:
 * - operação `abertura` idempotente por item legado (origem única no
 *   livro-razão + chave determinística), com lote de migração e a
 *   validade preservada;
 * - custo do histórico de preço vigente, ou do payload
 *   (purchasePrice/purchaseQty), ou zero sinalizado com motivo;
 * - `min_qty` como política do item (convertido p/ unidade base).
 * Exemplo rotulado NUNCA migra como saldo real. Saldo inválido,
 * unidade incompatível, ingrediente ausente/inativo e item já
 * movimentado viram pendência relatada no staging — nunca dado real
 * inventado. Reexecutar não duplica (status + origem única).
 */
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import { convertQtyDec } from "@/lib/domain/recipe-cost";
import type { UnitCode } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";
import { audit, requireAdmin, roleOf, type Ctx } from "@/lib/repositories";
import {
  mapStockDbError, postStockOperationTx,
} from "@/lib/repositories/stock";

const dec = (v: unknown) => Dec.from(String(v ?? 0));
const dateOnlyStr = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10);

export interface StagingStockReport {
  migrated: number;
  alreadyMigrated: number;
  pending: { legacyId: string; name: string | null; reason: string }[];
  skippedExamples: number;
  totalQtyValue: number;
  items: {
    legacyId: string;
    name: string | null;
    status: string;
    qty: number | null;
    baseUnitCode: string | null;
    operationId: string | null;
    notes: string | null;
  }[];
}

function isExample(payload: any, ingredientName: string | null): boolean {
  if (payload?.isExample === true || payload?.example === true) return true;
  const name = String(payload?.name ?? ingredientName ?? "");
  return /\(exemplo\)/i.test(name);
}

async function markPendingTx(
  tx: Tx, ctx: Ctx, stagingId: string, reason: string,
) {
  await tx.query(
    `update public.legacy_staging_ingredients
       set migration_status = 'pendencia', migration_notes = $3
     where company_id = $1 and id = $2`,
    [ctx.companyId, stagingId, reason]);
}

export async function migrateStagingStock(
  db: Database, ctx: Ctx,
): Promise<StagingStockReport> {
  const report: StagingStockReport = {
    migrated: 0, alreadyMigrated: 0, pending: [],
    skippedExamples: 0, totalQtyValue: 0, items: [],
  };
  const stagingRows = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    return (await tx.query(
      `select st.*, i.name as ingredient_name, i.base_unit_code,
              i.density_g_per_ml, i.is_active as ingredient_active,
              i.deleted_at as ingredient_deleted_at,
              s.id as stock_item_id, s.lot_tracking, s.track_stock,
              s.min_qty as current_min_qty
       from public.legacy_staging_ingredients st
       left join public.ingredients i
         on i.company_id = st.company_id and i.id = st.ingredient_id
       left join public.stock_items s
         on s.company_id = st.company_id
        and s.ingredient_id = st.ingredient_id
        and s.deleted_at is null
       where st.company_id = $1
       order by st.created_at, st.legacy_id`,
      [ctx.companyId])).rows as any[];
  });

  for (const staging of stagingRows) {
    const payload = staging.payload ?? {};
    const name = payload.name ?? staging.ingredient_name ?? null;
    const baseItem = {
      legacyId: staging.legacy_id, name,
      baseUnitCode: staging.base_unit_code ?? null,
    };
    if (staging.migration_status === "migrado") {
      report.alreadyMigrated++;
      report.items.push({ ...baseItem, status: "migrado",
        qty: staging.stock_qty === null
          ? null : Number(staging.stock_qty),
        operationId: staging.migrated_operation_id,
        notes: staging.migration_notes });
      continue;
    }
    if (isExample(payload, staging.ingredient_name)) {
      report.skippedExamples++;
      const reason = "exemplo_rotulado: exemplo nunca migra como saldo real";
      await db.asUser(ctx.identity ?? ctx.userId, (tx) =>
        markPendingTx(tx, ctx, staging.id, reason));
      report.pending.push({ legacyId: staging.legacy_id, name, reason });
      report.items.push({ ...baseItem, status: "pendencia", qty: null,
        operationId: null, notes: reason });
      continue;
    }

    try {
      const outcome = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
        requireAdmin(await roleOf(tx, ctx));
        await tx.query(
          `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
          [`legacy-stock:${ctx.companyId}:${staging.id}`]);
        const fresh = (await tx.query(
          `select migration_status, migrated_operation_id
           from public.legacy_staging_ingredients
           where company_id = $1 and id = $2`,
          [ctx.companyId, staging.id])).rows[0] as any;
        if (fresh?.migration_status === "migrado") {
          return { status: "ja_migrado" as const,
                   operationId: fresh.migrated_operation_id,
                   qty: null as Dec | null, value: Dec.zero(),
                   notes: null as string | null };
        }
        if (!staging.ingredient_id || !staging.stock_item_id) {
          throw new ApiError(409, "pendencia_migracao",
            "ingrediente_nao_migrado: staging sem ingrediente/item de estoque vinculado");
        }
        if (!staging.ingredient_active || staging.ingredient_deleted_at) {
          throw new ApiError(409, "pendencia_migracao",
            "ingrediente_inativo: reative o cadastro antes de migrar o saldo");
        }
        if (!staging.track_stock) {
          throw new ApiError(409, "pendencia_migracao",
            "item_sem_controle_estoque: ative o controle na política do item");
        }
        const payloadUnit = (payload.unit
          ?? staging.base_unit_code) as UnitCode;
        const density = staging.density_g_per_ml === null
          ? null : String(staging.density_g_per_ml);
        const convert = (qty: Dec) => {
          try {
            return convertQtyDec(qty, payloadUnit,
              staging.base_unit_code as UnitCode, density);
          } catch {
            throw new ApiError(409, "pendencia_migracao",
              `unidade_incompativel: saldo em ${payloadUnit} não converte para ${staging.base_unit_code} (densidade/contagem)`);
          }
        };
        const stockQtyRaw = staging.stock_qty === null
          ? Dec.zero() : dec(staging.stock_qty);
        if (stockQtyRaw.isNegative()) {
          throw new ApiError(409, "pendencia_migracao",
            "saldo_invalido: quantidade antiga negativa");
        }
        const stockQty = convert(stockQtyRaw);
        const minQty = staging.min_qty === null
          ? null : convert(dec(staging.min_qty));
        if (minQty !== null && minQty.isNegative()) {
          throw new ApiError(409, "pendencia_migracao",
            "minimo_invalido: quantidade mínima antiga negativa");
        }

        // Item já movimentado não recebe abertura por cima: a
        // conferência é manual (inventário/ajuste auditado).
        const movements = Number((await tx.query(
          `select count(*) as total from public.stock_movement_lines_operational
           where company_id = $1 and stock_item_id = $2`,
          [ctx.companyId, staging.stock_item_id])).rows[0]?.total ?? 0);
        if (movements > 0 && stockQty.isPositive()) {
          throw new ApiError(409, "pendencia_migracao",
            "item_ja_movimentado: abertura não posta por cima de estoque em uso; confira por inventário");
        }

        // Custo: histórico vigente > payload > zero sinalizado.
        const history = (await tx.query(
          `select unit_cost_base from public.ingredient_price_history
           where company_id = $1 and ingredient_id = $2
             and deleted_at is null and valid_from <= now()
             and (valid_to is null or valid_to > now())
           order by valid_from desc, created_at desc limit 1`,
          [ctx.companyId, staging.ingredient_id])).rows[0] as any;
        let unitCost: Dec;
        let costSource: string;
        if (history) {
          unitCost = dec(history.unit_cost_base);
          costSource = "historico_vigente";
        } else if (Number(payload.purchaseQty) > 0
          && Number(payload.purchasePrice) >= 0) {
          const purchaseBaseQty = convert(dec(payload.purchaseQty));
          unitCost = purchaseBaseQty.isPositive()
            ? dec(payload.purchasePrice).div(purchaseBaseQty)
            : Dec.zero();
          costSource = "payload_legado";
        } else {
          unitCost = Dec.zero();
          costSource = "sem_custo_registrado";
        }

        // Política: mínimo antigo vira min_qty; validade antiga exige
        // controle de lote ao menos opcional.
        const expiresAt = dateOnlyStr(staging.expires_at)
          ?? dateOnlyStr(payload.expiresAt);
        await tx.query(
          `update public.stock_items set
             min_qty = coalesce($3::numeric, min_qty),
             lot_tracking = case
               when $4::boolean and lot_tracking = 'nenhum'
               then 'opcional' else lot_tracking end
           where company_id = $1 and id = $2`,
          [ctx.companyId, staging.stock_item_id,
           minQty ? minQty.format(6) : null, !!expiresAt]);

        let operationId: string | null = null;
        if (stockQty.isPositive()) {
          const operation = await postStockOperationTx(tx, ctx, {
            operationKind: "abertura",
            idempotencyKey: `abertura-legado-${staging.id}`,
            sourceType: "legacy_staging_ingredient",
            sourceId: staging.id,
            sourceKind: "abertura",
            reasonCode: "migracao_abertura",
            reasonNotes: `Abertura migrada do sistema anterior (legado ${staging.legacy_id}); custo: ${costSource}.`,
            lines: [{
              stockItemId: staging.stock_item_id,
              qty: stockQty.toString(),
              unitCost: unitCost.toString(),
              // Lote de migração quando há validade ou controle de
              // lote; item sem controle usa o lote padrão implícito.
              lotCode: expiresAt || staging.lot_tracking !== "nenhum"
                ? `MIGRACAO-${staging.legacy_id}`.slice(0, 80) : null,
              expiresAt,
            }],
          });
          operationId = operation.id;
        }
        const notes = stockQty.isPositive()
          ? `Abertura migrada: ${stockQty} ${staging.base_unit_code}`
            + (expiresAt ? `, validade ${expiresAt}` : "")
            + `, custo ${costSource}.`
          : "Sem saldo antigo: só a política (mínimo) foi migrada.";
        await tx.query(
          `update public.legacy_staging_ingredients set
             migration_status = 'migrado',
             migrated_operation_id = $3,
             migrated_at = now(),
             migration_notes = $4
           where company_id = $1 and id = $2`,
          [ctx.companyId, staging.id, operationId, notes]);
        await audit(tx, ctx, "migrate_legacy_stock",
          "legacy_staging_ingredients", staging.id,
          { legacyId: staging.legacy_id, qty: stockQty.toString(),
            operationId, costSource });
        return { status: "migrado" as const, operationId,
                 qty: stockQty, value: stockQty.mul(unitCost), notes };
      });
      if (outcome.status === "ja_migrado") {
        report.alreadyMigrated++;
        report.items.push({ ...baseItem, status: "migrado", qty: null,
          operationId: outcome.operationId, notes: null });
      } else {
        report.migrated++;
        report.totalQtyValue += outcome.value.toNumber();
        report.items.push({ ...baseItem, status: "migrado",
          qty: outcome.qty?.toNumber() ?? null,
          operationId: outcome.operationId, notes: outcome.notes });
      }
    } catch (e) {
      const reason = e instanceof ApiError
        ? e.message : (e instanceof Error ? e.message : String(e));
      await db.asUser(ctx.identity ?? ctx.userId, (tx) =>
        markPendingTx(tx, ctx, staging.id, reason)).catch(() => {});
      report.pending.push({ legacyId: staging.legacy_id, name, reason });
      report.items.push({ ...baseItem, status: "pendencia", qty: null,
        operationId: null, notes: reason });
    }
  }
  return report;
}
