/**
 * Cupons internos da loja (Fase 9, etapa 2; plano §2.3, §2.6).
 * owner/admin criam/editam/excluem (soft delete); member lê o
 * operacional (código/valor/usos) para atender o cliente; viewer
 * lê só contagens, sem código nem valor — inclusive por SQL
 * direto (RLS + função de resumo da migração 030). Toda
 * alteração é auditada sem expor código em resumo público.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  normalizeCouponCode, validateCouponConfig,
  type CouponScope, type CouponType,
} from "@/lib/domain/storefront";
import { centsToNumeric, fromCents, toCents }
  from "@/lib/domain/sales-totals";
import {
  ApiError, parseOrThrow, storefrontCouponSchema,
} from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null
    : v instanceof Date ? v.toISOString() : String(v);

function shapeCoupon(r: any) {
  return {
    id: r.id, code: r.code, couponType: r.coupon_type,
    value: r.coupon_type === "percentual"
      ? Number(r.value) : fromCents(toCents(String(r.value))),
    maxDiscountAmount: r.max_discount_amount === null
      ? null : fromCents(toCents(String(r.max_discount_amount))),
    minSubtotalAmount:
      fromCents(toCents(String(r.min_subtotal_amount))),
    scopeType: r.scope_type,
    scopeCategoryId: r.scope_category_id ?? null,
    scopeProductId: r.scope_product_id ?? null,
    scopeVariantId: r.scope_variant_id ?? null,
    scopeLabel: r.scope_label ?? null,
    startsAt: iso(r.starts_at), endsAt: iso(r.ends_at),
    maxUsesTotal: num(r.max_uses_total),
    maxUsesPerCustomer: num(r.max_uses_per_customer),
    firstPurchaseOnly: r.first_purchase_only,
    restoreUseOnCancel: r.restore_use_on_cancel,
    isActive: r.is_active,
    usesReserved: Number(r.uses_reserved ?? 0),
    usesConsumed: Number(r.uses_consumed ?? 0),
    usesReleased: Number(r.uses_released ?? 0),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const COUPON_SELECT = `
  select c.*,
    coalesce(cat.name, p.name, v.name) as scope_label,
    (select count(*) from public.storefront_coupon_redemptions_operational r
      where r.company_id = c.company_id and r.coupon_id = c.id
        and r.status = 'reservado') as uses_reserved,
    (select count(*) from public.storefront_coupon_redemptions_operational r
      where r.company_id = c.company_id and r.coupon_id = c.id
        and r.status = 'consumido') as uses_consumed,
    (select count(*) from public.storefront_coupon_redemptions_operational r
      where r.company_id = c.company_id and r.coupon_id = c.id
        and r.status = 'liberado') as uses_released
  from public.storefront_coupons_operational c
  left join public.categories cat
    on cat.company_id = c.company_id
   and cat.id = c.scope_category_id
  left join public.products p
    on p.company_id = c.company_id and p.id = c.scope_product_id
  left join public.product_variants_operational v
    on v.company_id = c.company_id and v.id = c.scope_variant_id
  where c.company_id = $1 and c.deleted_at is null`;

export async function listStorefrontCoupons(
  db: Database, ctx: Ctx,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      if (role === "viewer") {
        const summary = (await tx.query(
          `select * from app.storefront_coupon_summary($1)`,
          [ctx.companyId])).rows[0] as any;
        return { role, coupons: [], summary: {
          total: Number(summary?.total ?? 0),
          active: Number(summary?.active ?? 0),
          redemptionsActive:
            Number(summary?.redemptions_active ?? 0) } };
      }
      const rows = (await tx.query(
        `${COUPON_SELECT} order by c.is_active desc, c.code`,
        [ctx.companyId])).rows as any[];
      return { role, coupons: rows.map(shapeCoupon),
        summary: null };
    });
  } catch (e) { mapDbError(e); }
}

async function validateScopeTargetTx(
  tx: Tx, ctx: Ctx, input: {
    scopeType: CouponScope;
    scopeCategoryId?: string | null;
    scopeProductId?: string | null;
    scopeVariantId?: string | null;
  },
) {
  const checks: [string | null | undefined, string, string][] = [
    [input.scopeCategoryId, "categories", "Categoria"],
    [input.scopeProductId, "products", "Produto"],
    [input.scopeVariantId, "product_variants_operational",
      "Variação"],
  ];
  for (const [id, table, label] of checks) {
    if (!id) continue;
    const found = (await tx.query(
      `select 1 from public.${table}
       where company_id = $1 and id = $2 and deleted_at is null`,
      [ctx.companyId, id])).rows.length > 0;
    if (!found)
      throw new ApiError(400, "escopo_cupom_invalido",
        `${label} do escopo do cupom não existe nesta empresa.`);
  }
}

export async function saveStorefrontCoupon(
  db: Database, ctx: Ctx, rawInput: unknown, id?: string,
) {
  const input = parseOrThrow(storefrontCouponSchema, rawInput);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const code = normalizeCouponCode(input.code);
      if (!code)
        throw new ApiError(400, "cupom_codigo_invalido",
          "Código do cupom: 3 a 40 caracteres, letras, números, "
          + "hífen ou sublinhado (sem espaço).");
      const valueCents = input.couponType === "percentual"
        ? input.value : toCents(input.value);
      const error = validateCouponConfig({
        couponType: input.couponType as CouponType,
        value: valueCents,
        maxDiscountCents: input.maxDiscountAmount === null
          || input.maxDiscountAmount === undefined
          ? null : toCents(input.maxDiscountAmount),
        minSubtotalCents: toCents(input.minSubtotalAmount),
        scopeType: input.scopeType as CouponScope,
        scopeCategoryId: input.scopeCategoryId ?? null,
        scopeProductId: input.scopeProductId ?? null,
        scopeVariantId: input.scopeVariantId ?? null,
        startsAt: input.startsAt ? new Date(input.startsAt) : null,
        endsAt: input.endsAt ? new Date(input.endsAt) : null,
        maxUsesTotal: input.maxUsesTotal ?? null,
        maxUsesPerCustomer: input.maxUsesPerCustomer ?? null,
      });
      if (error)
        throw new ApiError(400, "cupom_invalido", error);
      await validateScopeTargetTx(tx, ctx, input);
      const values = [
        code, input.couponType,
        input.couponType === "percentual"
          ? String(input.value) : centsToNumeric(valueCents),
        input.maxDiscountAmount === null
          || input.maxDiscountAmount === undefined
          ? null : centsToNumeric(toCents(input.maxDiscountAmount)),
        centsToNumeric(toCents(input.minSubtotalAmount)),
        input.scopeType, input.scopeCategoryId ?? null,
        input.scopeProductId ?? null, input.scopeVariantId ?? null,
        input.startsAt ?? null, input.endsAt ?? null,
        input.maxUsesTotal ?? null,
        input.maxUsesPerCustomer ?? null,
        input.firstPurchaseOnly, input.restoreUseOnCancel,
        input.isActive, ctx.userId,
      ];
      let row: any;
      if (id) {
        row = (await tx.query(
          `update public.storefront_coupons set
             code = $3, coupon_type = $4, value = $5,
             max_discount_amount = $6, min_subtotal_amount = $7,
             scope_type = $8, scope_category_id = $9,
             scope_product_id = $10, scope_variant_id = $11,
             starts_at = $12, ends_at = $13, max_uses_total = $14,
             max_uses_per_customer = $15,
             first_purchase_only = $16,
             restore_use_on_cancel = $17, is_active = $18,
             updated_by = $19
           where company_id = $1 and id = $2
             and deleted_at is null
           returning id`,
          [ctx.companyId, id, ...values])).rows[0] as any;
        if (!row)
          throw new ApiError(404, "nao_encontrado",
            "Cupom não encontrado nesta empresa.");
      } else {
        row = (await tx.query(
          `insert into public.storefront_coupons(
             company_id, code, coupon_type, value,
             max_discount_amount, min_subtotal_amount, scope_type,
             scope_category_id, scope_product_id, scope_variant_id,
             starts_at, ends_at, max_uses_total,
             max_uses_per_customer, first_purchase_only,
             restore_use_on_cancel, is_active, created_by,
             updated_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
                   $14,$15,$16,$17,$18,$18)
           returning id`,
          [ctx.companyId, ...values])).rows[0] as any;
      }
      await audit(tx, ctx, id ? "update" : "create",
        "storefront_coupons", row.id, {
          couponType: input.couponType,
          scopeType: input.scopeType, isActive: input.isActive });
      const saved = (await tx.query(
        `${COUPON_SELECT} and c.id = $2`,
        [ctx.companyId, row.id])).rows[0] as any;
      return shapeCoupon(saved);
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/storefront_coupons_code_uq/.test(msg))
      throw new ApiError(409, "cupom_codigo_duplicado",
        "Já existe cupom com este código nesta loja.");
    mapDbError(e);
  }
}

export async function deleteStorefrontCoupon(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const row = (await tx.query(
        `update public.storefront_coupons
         set deleted_at = now(), is_active = false,
             updated_by = $3
         where company_id = $1 and id = $2 and deleted_at is null
         returning id`,
        [ctx.companyId, id, ctx.userId])).rows[0] as any;
      if (!row)
        throw new ApiError(404, "nao_encontrado",
          "Cupom não encontrado nesta empresa.");
      await audit(tx, ctx, "delete", "storefront_coupons", id, {});
      return { ok: true };
    });
  } catch (e) { mapDbError(e); }
}
