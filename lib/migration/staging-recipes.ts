import type { Database, Tx } from "@/lib/db/client";
import { mapDbError, requireWrite, roleOf, type Ctx } from "@/lib/repositories";
import { createSnapshotTx, saveRecipeTx } from "@/lib/repositories/recipes";
import { slugify, type UnitCode } from "@/lib/domain/units";
import type { RecipeInput } from "@/lib/validation";
import type { SectionKind } from "@/lib/domain/recipe-cost";

/**
 * Migração das receitas legadas em staging (Fase 1) para fichas técnicas
 * reais (Fase 2). Idempotente: migration_status='migrada' pula; quem já tem
 * migrated_recipe_id nunca é recriado. Preço de venda NUNCA é alterado —
 * ele já vive em price_override da variação desde a Fase 1.
 * Markup legado fora de 0–500 é limitado à faixa (clamp) com nota no
 * relatório e em migration_notes — nunca silencioso.
 */

export interface StagingMigrationDetail {
  legacyId: string;
  status: "migrada" | "pendencia";
  notes: string[];
  recipeId?: string;
}
export interface StagingMigrationReport {
  migrated: number;
  pending: number;
  skippedExamples: number;
  details: StagingMigrationDetail[];
}

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function inferYieldUnit(raw: unknown, notes: string[]): UnitCode {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return "un";
  if (["un", "und", "unid", "unidade", "unidades", "unidade(s)"].includes(text)) return "un";
  if (["g", "grama", "gramas"].includes(text)) return "g";
  if (["kg", "quilo", "quilos", "quilograma", "quilogramas"].includes(text)) return "kg";
  if (text === "ml") return "ml";
  if (["l", "litro", "litros"].includes(text)) return "l";
  notes.push(`unidade de rendimento legada "${String(raw)}" não reconhecida; usado "un"`);
  return "un";
}

const SECTION_MAP: Record<string, SectionKind> = {
  receita: "massa", massa: "massa", recheio: "recheio", cobertura: "cobertura",
  calda: "calda", montagem: "montagem", embalagem: "embalagem", outro: "outro",
};

async function updateStaging(
  tx: Tx, ctx: Ctx, stagingId: string,
  o: { status: "migrada" | "pendencia"; recipeId?: string | null; notes: string[] },
) {
  await tx.query(
    `update public.legacy_staging_recipes
     set migration_status=$3,
         migrated_recipe_id=coalesce($4, migrated_recipe_id),
         migrated_at=case when $3='migrada' then coalesce(migrated_at, now()) else migrated_at end,
         migration_notes=$5
     where company_id=$1 and id=$2`,
    [ctx.companyId, stagingId, o.status, o.recipeId ?? null,
     o.notes.length ? o.notes.join(" | ") : null]);
}

async function categoryIdFor(tx: Tx, ctx: Ctx, rawName: unknown): Promise<string | null> {
  const name = String(rawName ?? "").trim();
  if (!name) return null;
  const found = (await tx.query(
    `select id from public.categories
     where company_id=$1 and scope='produto' and lower(name)=lower($2) and deleted_at is null`,
    [ctx.companyId, name])).rows[0] as any;
  if (found) return found.id;
  const inserted = (await tx.query(
    `insert into public.categories(company_id, scope, name, slug) values ($1,'produto',$2,$3)
     on conflict (company_id, scope, slug) where deleted_at is null do nothing returning id`,
    [ctx.companyId, name, slugify(name)])).rows[0] as any;
  if (inserted) return inserted.id;
  const bySlug = (await tx.query(
    `select id from public.categories
     where company_id=$1 and scope='produto' and slug=$2 and deleted_at is null`,
    [ctx.companyId, slugify(name)])).rows[0] as any;
  return bySlug?.id ?? null;
}

export async function migrateStagingRecipes(
  db: Database, ctx: Ctx, o: { includeExamples?: boolean } = {},
): Promise<StagingMigrationReport> {
  const report: StagingMigrationReport = { migrated: 0, pending: 0, skippedExamples: 0, details: [] };
  const stagingIds = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    const rows = (await tx.query(
      `select id from public.legacy_staging_recipes
       where company_id=$1 and migration_status <> 'migrada'
       order by created_at, legacy_id`, [ctx.companyId])).rows as any[];
    return rows.map((r) => r.id as string);
  });

  for (const stagingId of stagingIds) {
    try {
      const detail = await db.asUser(ctx.identity ?? ctx.userId, async (tx): Promise<StagingMigrationDetail & { skippedExample?: boolean }> => {
        requireWrite(await roleOf(tx, ctx));
        const staging = (await tx.query(
          `select * from public.legacy_staging_recipes where company_id=$1 and id=$2`,
          [ctx.companyId, stagingId])).rows[0] as any;
        if (!staging || staging.migration_status === "migrada") {
          return { legacyId: String(staging?.legacy_id ?? stagingId), status: "migrada", notes: ["já migrada; ignorada"] };
        }
        const legacyId = String(staging.legacy_id);
        const payload = (staging.payload ?? {}) as Record<string, any>;
        const notes: string[] = [];

        if (staging.migrated_recipe_id) {
          notes.push("já tinha receita migrada vinculada; status corrigido sem recriar");
          await updateStaging(tx, ctx, stagingId,
            { status: "migrada", recipeId: staging.migrated_recipe_id, notes });
          return { legacyId, status: "migrada", notes, recipeId: staging.migrated_recipe_id };
        }

        const rawName = String(payload.name ?? "").trim() || `Receita legada ${legacyId}`;
        const isExample = /\(exemplo\)/i.test(rawName);
        if (isExample && !o.includeExamples) {
          notes.push("exemplo rotulado não migra como dado real");
          await updateStaging(tx, ctx, stagingId, { status: "pendencia", notes });
          return { legacyId, status: "pendencia", notes, skippedExample: true };
        }
        let name = isExample ? rawName.replace(/\s*\(exemplo\)\s*/i, "").trim() || rawName : rawName;
        const slugTaken = (await tx.query(
          `select id from public.recipes where company_id=$1 and slug=$2 and deleted_at is null`,
          [ctx.companyId, slugify(name)])).rows[0];
        if (slugTaken) {
          name = `${name} (${legacyId})`;
          notes.push("nome ajustado com o id legado por já existir receita com o mesmo nome");
        }

        // Itens: ingrediente pelo mapa legado; quantidade na unidade base dele.
        const ingredientMap = new Map<string, any>();
        for (const r of (await tx.query(
          `select ls.legacy_id, ing.id as ingredient_id, ing.base_unit_code, ing.name
           from public.legacy_staging_ingredients ls
           join public.ingredients ing on ing.company_id=ls.company_id and ing.id=ls.ingredient_id
           where ls.company_id=$1 and ing.deleted_at is null`, [ctx.companyId])).rows as any[]) {
          ingredientMap.set(String(r.legacy_id), r);
        }
        const sectionsByKind = new Map<SectionKind, RecipeInput["sections"][number]>();
        const sectionFor = (kind: SectionKind) => {
          if (!sectionsByKind.has(kind)) sectionsByKind.set(kind, { kind, items: [] });
          return sectionsByKind.get(kind)!;
        };
        const rawItems = Array.isArray(payload.items) ? payload.items : [];
        for (const raw of rawItems) {
          const itemLegacyId = String(raw?.ingredientId ?? raw?.ingredient_id ?? "");
          const qty = toNum(raw?.qty);
          const rawSection = String(raw?.section ?? "receita").trim().toLowerCase() || "receita";
          let kind = SECTION_MAP[rawSection];
          if (!kind) {
            kind = "massa";
            notes.push(`seção legada desconhecida "${rawSection}" caiu em massa (ingrediente legado ${itemLegacyId})`);
          }
          const ingredient = ingredientMap.get(itemLegacyId);
          if (!ingredient) {
            notes.push(`item pulado: ingrediente legado ${itemLegacyId || "(sem id)"} não migrado/encontrado`);
            continue;
          }
          if (qty === null || qty <= 0) {
            notes.push(`item pulado: quantidade inválida (${String(raw?.qty)}) de "${ingredient.name}"`);
            continue;
          }
          sectionFor(kind).items.push({
            type: "ingrediente", ingredientId: ingredient.ingredient_id,
            qty, unitCode: ingredient.base_unit_code as UnitCode,
          });
        }
        const sections = [...sectionsByKind.values()].filter((s) => s.items.length > 0);
        if (!sections.length) {
          notes.push("nenhum item válido para migrar; receita não criada");
          await updateStaging(tx, ctx, stagingId, { status: "pendencia", notes });
          return { legacyId, status: "pendencia", notes };
        }

        const nonNeg = (value: unknown, field: string): number => {
          const n = toNum(value);
          if (n === null) return 0;
          if (n < 0) { notes.push(`${field} negativo (${n}) ajustado para 0`); return 0; }
          return n;
        };
        let markupPct = toNum(payload.markupPct ?? payload.marginPct) ?? 0;
        if (markupPct > 500) {
          notes.push(`markup legado ${markupPct}% acima do teto; limitado a 500%`);
          markupPct = 500;
        } else if (markupPct < 0) {
          notes.push(`markup legado ${markupPct}% negativo; ajustado para 0%`);
          markupPct = 0;
        }
        let yieldQty = toNum(payload.yieldQty);
        if (yieldQty === null || yieldQty <= 0) {
          notes.push("rendimento legado ausente/inválido; usado 1");
          yieldQty = 1;
        }
        const yieldUnitCode = inferYieldUnit(payload.yieldUnit, notes);
        const description = payload.description ? String(payload.description) : null;
        const flavors = String(payload.flavors ?? "").trim();

        let variantLink: RecipeInput["variantLink"] = undefined;
        if (staging.product_id) {
          const variant = (await tx.query(
            `select v.id from public.product_variants_operational v
             where v.company_id=$1 and v.product_id=$2 and v.deleted_at is null
             order by v.sort_order, v.created_at limit 1`,
            [ctx.companyId, staging.product_id])).rows[0] as any;
          if (variant) {
            variantLink = {
              productVariantId: variant.id, recipeVersionId: null,
              scaleFactor: 1, isPrimary: true,
            };
          } else {
            notes.push("produto legado sem variação padrão; ficha criada sem vínculo");
          }
        } else {
          notes.push("staging sem produto vinculado; ficha criada sem vínculo com variação");
        }

        const data: RecipeInput = {
          name,
          purpose: "final",
          categoryId: await categoryIdFor(tx, ctx, payload.category),
          description,
          status: "rascunho",
          yieldQty,
          yieldUnitCode,
          yieldLabel: payload.yieldUnit ? String(payload.yieldUnit) : null,
          netWeightG: null,
          densityGPerMl: null,
          prepMinutes: Math.round(nonNeg(payload.prepMinutes, "prepMinutes")),
          ovenMinutes: Math.round(nonNeg(payload.ovenMinutes, "ovenMinutes")),
          restMinutes: Math.round(nonNeg(payload.restMinutes, "restMinutes")),
          instructions: description,
          notes: flavors ? `Sabores: ${flavors}` : null,
          packagingCost: nonNeg(payload.packagingCost, "packagingCost"),
          gasCost: nonNeg(payload.gasCost, "gasCost"),
          energyCost: nonNeg(payload.energyCost, "energyCost"),
          waterCost: 0,
          laborMinutes: Math.round(nonNeg(payload.laborMinutes, "laborMinutes")),
          laborRate: nonNeg(payload.laborRate, "laborRate"),
          markupPct,
          // Migração não bloqueia por embalagem duplicada legada; fica a nota.
          confirmPackagingDuplicate: true,
          sections,
          variantLink,
        };
        const detail = await saveRecipeTx(tx, ctx, data, undefined,
          { auditSummary: { legacyId, migration: "orbe-recipes" } });
        if ((detail.cost as any)?.packagingDuplicateRisk) {
          notes.push("risco de embalagem duplicada herdado do legado (item de embalagem + custo manual)");
        }
        await createSnapshotTx(tx, ctx, detail.id as string,
          { versionId: (detail.version as any)?.id, reason: "migracao" });
        await updateStaging(tx, ctx, stagingId,
          { status: "migrada", recipeId: detail.id as string, notes });
        return { legacyId, status: "migrada", notes, recipeId: detail.id as string };
      });

      const { skippedExample, ...clean } = detail;
      report.details.push(clean);
      if (skippedExample) report.skippedExamples++;
      else if (clean.status === "migrada") report.migrated++;
      else report.pending++;
    } catch (e) {
      // Falha de uma receita não derruba as demais: vira pendência relatada.
      let message = e instanceof Error ? e.message : String(e);
      try { mapDbError(e); } catch (mapped) {
        message = mapped instanceof Error ? mapped.message : message;
      }
      const legacyId = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
        const row = (await tx.query(
          `select legacy_id from public.legacy_staging_recipes where company_id=$1 and id=$2`,
          [ctx.companyId, stagingId])).rows[0] as any;
        const notes = [`erro ao migrar: ${message}`];
        await updateStaging(tx, ctx, stagingId, { status: "pendencia", notes });
        return String(row?.legacy_id ?? stagingId);
      }).catch(() => stagingId);
      report.pending++;
      report.details.push({ legacyId, status: "pendencia", notes: [`erro ao migrar: ${message}`] });
    }
  }
  return report;
}
