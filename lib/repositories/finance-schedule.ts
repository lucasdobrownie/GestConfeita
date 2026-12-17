/**
 * Financeiro — parcelamento, recorrência e conciliação (Fase 7,
 * etapa 3; plano fase7 §3.4–§3.5).
 *
 * Parcelamento (decisão registrada): parcela só o SALDO ABERTO.
 * Título sem baixa é cancelado com motivo e o grupo cobre o total;
 * título com baixa parcial é reduzido exatamente ao já baixado
 * (alocações intactas, fica baixado) e o grupo cobre o restante —
 * baixado antes + parcelas = total original, em centavos. Título
 * espelhado de encomenda/compra também parcela: as parcelas herdam
 * o vínculo da fonte e a integração aloca/cancela/converte o
 * conjunto, sem duplicar nem quebrar o adiantamento. Reembolso de
 * encomenda, taxa de cartão e crédito do fornecedor não parcelam
 * (acompanham a fonte), com motivo claro. Parcelar/renegociar é
 * owner/admin (cancela títulos, matriz §2.4); member baixa parcelas.
 *
 * Recorrência: regra é owner/admin; gerar ocorrência e baixar é
 * owner/admin/member. Ocorrência é única por regra+data (retry não
 * duplica, cancelada não renasce), valor variável nasce previsão
 * editável antes do vencimento e nunca baixa automática. Pausar/
 * encerrar não apaga títulos já gerados.
 *
 * Conciliação: importar OFX/CSV cria linhas com hash
 * conta+data+valor+descrição normalizada (reimportar não duplica)
 * e NENHUMA linha altera saldo sozinha. O sistema sugere pares por
 * valor/data, a pessoa confirma; desfazer é registro novo. Linha
 * órfã pode gerar título+baixa+conciliação numa ação humana; baixa
 * sem linha fica visível como não conciliada.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  FinanceError, categoryKindsForEntry, categoryKindsForSettlement,
  centsToNumeric, fromCents, toCents,
} from "@/lib/domain/finance";
import {
  addDays, parseStatement, planInstallments, recurringOccurrences,
  suggestMatches, type InstallmentPlanItem,
} from "@/lib/domain/finance-schedule";
import {
  ApiError, type FinanceInstallmentsInput,
  type FinanceReconcileMatchInput, type FinanceReconcileUndoInput,
  type FinanceRecurringGenerateInput, type FinanceRecurringRuleInput,
  type FinanceStatementImportInput,
  type FinanceStatementLineEntryInput,
  type FinanceStatementLineIgnoreInput,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import { requireFinancial } from "@/lib/repositories/permissions";
import {
  ENTRY_SELECT, SETTLEMENT_SELECT, centsOf, checkCategoryTx,
  ensureCategoriesTx, entryTx, financeToday, mapFinanceDbError,
  payloadHash, settlementTx, shapeEntry, shapeSettlement,
  type FinanceOpts,
} from "@/lib/repositories/finance";
import { upsertNotificationTx }
  from "@/lib/repositories/notifications-core";
import { formatBrl } from "@/lib/domain/sales-messages";

const nowOf = (opts?: FinanceOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined
  ? null : v instanceof Date ? v.toISOString() : String(v));
const dateStr = (v: any) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function domainError(e: unknown): never {
  if (e instanceof FinanceError) {
    throw new ApiError(400, e.code, e.message);
  }
  throw e;
}

// --------------------------------------------------------------- shapes
function shapeGroup(r: any) {
  const totalCents = toCents(String(r.total_amount));
  const allocatedBeforeCents =
    toCents(String(r.allocated_before_amount ?? 0));
  return {
    id: r.id, kind: r.kind, description: r.description,
    totalCents, total: fromCents(totalCents),
    installmentCount: r.installment_count,
    categoryId: r.category_id, customerId: r.customer_id,
    supplierId: r.supplier_id, counterpartyName: r.counterparty_name,
    origin: r.origin, status: r.status ?? "ativo",
    sourceEntryId: r.source_entry_id ?? null,
    renegotiatedFromGroupId: r.renegotiated_from_group_id ?? null,
    allocatedBeforeCents,
    statusReason: r.status_reason ?? null,
    statusChangedAt: iso(r.status_changed_at),
    parcels: r.parcels ?? undefined,
    parcelsTotalCents: r.parcels_total_cents ?? undefined,
    openCents: r.open_cents ?? undefined,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

async function groupTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `select * from public.financial_installment_groups
     where company_id=$1 and id=$2`, [ctx.companyId, id])).rows[0] as any;
  if (!row) return null;
  const parcelRows = (await tx.query(
    `${ENTRY_SELECT}
     where e.company_id=$1 and e.installment_group_id=$2
     order by e.installment_number`, [ctx.companyId, id])).rows as any[];
  const parcels = parcelRows.map(shapeEntry);
  const active = parcels.filter((p) => p.status !== "cancelado");
  return shapeGroup({
    ...row, parcels,
    parcels_total_cents: active.reduce((a, p) => a + p.amountCents, 0),
    open_cents: active.reduce((a, p) => a + p.openCents, 0),
  });
}

function shapeRule(r: any) {
  return {
    id: r.id, kind: r.kind, description: r.description,
    categoryId: r.category_id, categoryName: r.category_name ?? null,
    customerId: r.customer_id, supplierId: r.supplier_id,
    counterpartyName: r.counterparty_name,
    amountCents: r.amount === null ? null
      : toCents(String(r.amount)),
    estimatedAmountCents: r.estimated_amount === null ? null
      : toCents(String(r.estimated_amount)),
    amountIsVariable: r.amount_is_variable,
    frequency: r.frequency, intervalCount: r.interval_count,
    dayOfMonth: r.day_of_month, weekday: r.weekday,
    startsOn: dateStr(r.starts_on), endsOn: dateStr(r.ends_on),
    status: r.status ?? (r.is_active ? "ativa" : "pausada"),
    isActive: r.is_active,
    generatedCount: r.generated_count === undefined
      ? undefined : Number(r.generated_count),
    nextDueDate: r.next_due_date === undefined
      ? undefined : dateStr(r.next_due_date),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const RULE_SELECT = `
  select r.*, c.name as category_name,
    (select count(*) from public.financial_entries e
      where e.company_id = r.company_id
        and e.recurring_rule_id = r.id) as generated_count,
    (select min(e.due_date) from public.financial_entries e
      join public.financial_entry_balances b
        on b.company_id = e.company_id and b.entry_id = e.id
      where e.company_id = r.company_id
        and e.recurring_rule_id = r.id
        and e.cancelled_at is null and b.open_amount > 0)
      as next_due_date
  from public.financial_recurring_rules r
  left join public.financial_categories c
    on c.company_id = r.company_id and c.id = r.category_id`;

async function ruleTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `${RULE_SELECT} where r.company_id=$1 and r.id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  return row ? shapeRule(row) : null;
}

function shapeImport(r: any) {
  return {
    id: r.id, accountId: r.account_id,
    accountName: r.account_name ?? null,
    sourceFormat: r.source_format, fileName: r.file_name,
    fileSha256: r.file_sha256,
    periodStart: dateStr(r.period_start),
    periodEnd: dateStr(r.period_end),
    linesCount: r.lines_count,
    insertedCount: r.inserted_count ?? 0,
    duplicatesCount: r.duplicates_count ?? 0,
    createdAt: iso(r.created_at),
  };
}

function shapeLine(r: any) {
  const amountCents = toCents(String(r.amount));
  return {
    id: r.id, importId: r.import_id, accountId: r.account_id,
    postedDate: dateStr(r.posted_date),
    amountCents, amount: fromCents(amountCents),
    description: r.description,
    externalId: r.external_id,
    balanceAfterCents: r.balance_after === null ? null
      : toCents(String(r.balance_after)),
    ignoredAt: iso(r.ignored_at), ignoreReason: r.ignore_reason,
    generatedEntryId: r.generated_entry_id ?? null,
    generatedSettlementId: r.generated_settlement_id ?? null,
    matchId: r.match_id ?? null,
    matchedSettlementId: r.matched_settlement_id ?? null,
    status: r.ignored_at ? "ignorada"
      : r.match_id ? "conciliada" : "pendente",
    suggestions: r.suggestions ?? undefined,
    createdAt: iso(r.created_at),
  };
}

// ---------------------------------------------------------- parcelamento
const BLOCKED_PARCEL_ROLES: Record<string, string> = {
  encomenda_reembolso:
    "Reembolso de encomenda acompanha o pendente do cancelamento "
    + "e não parcela: resolva pela encomenda (reembolso, retenção "
    + "ou crédito).",
  taxa_pagamento:
    "Taxa de cartão já nasce baixada pelo líquido do pagamento e "
    + "não parcela.",
  compra_credito:
    "Crédito com fornecedor não parcela: abata numa próxima compra "
    + "ou registre a devolução.",
};

async function insertParcelsTx(tx: Tx, ctx: Ctx, input: {
  groupId: string;
  template: any;
  plan: InstallmentPlanItem[];
  idempotencyPrefix: string;
}) {
  const { template } = input;
  const baseDescription = String(template.description);
  const ids: string[] = [];
  for (const parcel of input.plan) {
    const suffix = ` — parcela ${parcel.number}/${input.plan.length}`;
    const description = (baseDescription.slice(
      0, 200 - suffix.length) + suffix).trim();
    const row = (await tx.query(
      `insert into public.financial_entries(
         company_id, kind, description, category_id, customer_id,
         supplier_id, counterparty_name, accrual_date, due_date,
         amount, origin, installment_group_id, installment_number,
         sales_order_id, goods_receipt_id, purchase_order_id, notes,
         idempotency_key, payload_hash, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
         $16,$17,$18,$19,$20)
       returning id`,
      [ctx.companyId, template.kind, description,
        template.category_id, template.customer_id,
        template.supplier_id, template.counterparty_name,
        dateStr(template.accrual_date), parcel.dueDate,
        centsToNumeric(parcel.amountCents), template.origin,
        input.groupId, parcel.number,
        template.sales_order_id ?? null,
        template.goods_receipt_id ?? null,
        template.purchase_order_id ?? null,
        `Parcela ${parcel.number}/${input.plan.length} do `
          + `parcelamento.`,
        `${input.idempotencyPrefix}:parcela:${parcel.number}`
          .slice(0, 200),
        payloadHash({
          groupId: input.groupId, number: parcel.number,
          amountCents: parcel.amountCents, dueDate: parcel.dueDate,
        }),
        ctx.userId])).rows[0] as any;
    ids.push(row.id);
  }
  return ids;
}

function installmentsHash(entryId: string | null,
  groupId: string | null, input: FinanceInstallmentsInput) {
  return payloadHash({
    entryId, groupId, count: input.count,
    firstDueDate: input.firstDueDate,
    intervalMonths: input.intervalMonths ?? 1,
    dueDates: input.dueDates ?? null,
    amountsCents: input.amounts
      ? input.amounts.map((a) => centsOf(a)) : null,
    reason: input.reason ?? null,
  });
}

async function existingGroupByKeyTx(
  tx: Tx, ctx: Ctx, key: string, hash: string,
) {
  const row = (await tx.query(
    `select id, payload_hash from public.financial_installment_groups
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, key])).rows[0] as any;
  if (!row) return null;
  if (row.payload_hash !== hash) {
    throw new ApiError(409, "chave_idempotencia_reutilizada",
      "Chave de idempotência já usada com outro conteúdo.");
  }
  return groupTx(tx, ctx, row.id);
}

export async function listInstallmentGroups(
  db: Database, ctx: Ctx,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: parcelas/regras/extrato só com liberação
      const rows = (await tx.query(
        `select id from public.financial_installment_groups
         where company_id=$1 order by created_at desc limit 100`,
        [ctx.companyId])).rows as any[];
      const items = [];
      for (const row of rows) items.push(await groupTx(tx, ctx, row.id));
      return { role, items };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function getInstallmentGroup(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: parcelas/regras/extrato só com liberação
      const group = await groupTx(tx, ctx, id);
      if (!group) throw new ApiError(404, "nao_encontrado");
      return { role, ...group };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Parcela o saldo aberto de um título (manual, encomenda ou compra).
 * Ver decisão no cabeçalho do arquivo.
 */
export async function createInstallmentsForEntry(
  db: Database, ctx: Ctx, entryId: string,
  input: FinanceInstallmentsInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const hash = installmentsHash(entryId, null, input);
      const replay = await existingGroupByKeyTx(
        tx, ctx, input.idempotencyKey, hash);
      if (replay) {
        return { group: replay, replayed: true,
          sourceEntry: replay.sourceEntryId
            ? await entryTx(tx, ctx, replay.sourceEntryId) : null };
      }
      const entry = await entryTx(tx, ctx, entryId);
      if (!entry) throw new ApiError(404, "nao_encontrado");
      if (entry.status === "cancelado") {
        throw new ApiError(409, "titulo_cancelado",
          "Título cancelado não parcela.");
      }
      if (entry.installmentGroupId) {
        throw new ApiError(409, "ja_e_parcela",
          "Este título já é parcela: renegocie o grupo de parcelas.");
      }
      if (entry.integrationRole
        && BLOCKED_PARCEL_ROLES[entry.integrationRole]) {
        throw new ApiError(409, "parcelamento_bloqueado",
          BLOCKED_PARCEL_ROLES[entry.integrationRole]);
      }
      if (entry.isEstimate) {
        throw new ApiError(409, "parcelamento_bloqueado",
          "Previsão de recorrência variável não parcela: confirme "
          + "o valor real antes.");
      }
      if (entry.openCents <= 0) {
        throw new ApiError(409, "sem_saldo_aberto",
          "Título já baixado: não há saldo aberto para parcelar "
          + "(o já baixado nunca parcela).");
      }
      let plan: InstallmentPlanItem[];
      try {
        plan = planInstallments({
          totalCents: entry.openCents, count: input.count,
          firstDueDate: input.firstDueDate,
          intervalMonths: input.intervalMonths,
          dueDates: input.dueDates,
          amountsCents: input.amounts
            ? input.amounts.map((a) => centsOf(a)) : undefined,
        });
      } catch (e) { domainError(e); }
      const raw = (await tx.query(
        `select * from public.financial_entries
         where company_id=$1 and id=$2 for update`,
        [ctx.companyId, entryId])).rows[0] as any;
      const groupRow = (await tx.query(
        `insert into public.financial_installment_groups(
           company_id, kind, description, total_amount,
           installment_count, category_id, customer_id, supplier_id,
           counterparty_name, origin, source_entry_id,
           allocated_before_amount, idempotency_key, payload_hash,
           created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         returning id`,
        [ctx.companyId, entry.kind, entry.description,
          centsToNumeric(entry.openCents), input.count,
          entry.categoryId, entry.customerId, entry.supplierId,
          entry.counterpartyName, entry.origin, entryId,
          centsToNumeric(entry.allocatedCents),
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      const now = nowOf(opts);
      if (entry.allocatedCents === 0) {
        await tx.query(
          `update public.financial_entries
           set cancelled_at=$3, cancelled_by=$4,
             cancellation_reason=$5
           where company_id=$1 and id=$2 and cancelled_at is null`,
          [ctx.companyId, entryId, now.toISOString(), ctx.userId,
            `Parcelado em ${input.count} parcelas`
              + (input.reason ? `: ${input.reason}` : ".")]);
      } else {
        const note = `Saldo aberto parcelado em ${input.count}×; `
          + "título reduzido ao já baixado.";
        await tx.query(
          `update public.financial_entries
           set amount=$3, notes=$4
           where company_id=$1 and id=$2`,
          [ctx.companyId, entryId,
            centsToNumeric(entry.allocatedCents),
            [entry.notes, note].filter(Boolean).join(" ")
              .slice(0, 1000)]);
      }
      await insertParcelsTx(tx, ctx, {
        groupId: groupRow.id, template: raw, plan: plan!,
        idempotencyPrefix: input.idempotencyKey,
      });
      const group = await groupTx(tx, ctx, groupRow.id);
      if (!group || group.parcelsTotalCents !== entry.openCents) {
        throw new ApiError(500, "parcelas_nao_fecham",
          "Soma das parcelas não fechou com o saldo aberto.");
      }
      await audit(tx, ctx, "installments_create",
        "financial_installment_groups", groupRow.id, {
          entryId, count: input.count,
          totalCents: entry.openCents,
          allocatedBeforeCents: entry.allocatedCents,
          mirrored: entry.mirrored,
        });
      await syncFinanceNotificationsTx(tx, ctx, now);
      return {
        group, replayed: false,
        sourceEntry: await entryTx(tx, ctx, entryId),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Renegocia: cancela/reduz as parcelas abertas do grupo vigente e
 * gera grupo novo ligado ao antigo, com o mesmo saldo aberto total.
 */
export async function renegotiateInstallmentGroup(
  db: Database, ctx: Ctx, groupId: string,
  input: FinanceInstallmentsInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const hash = installmentsHash(null, groupId, input);
      const replay = await existingGroupByKeyTx(
        tx, ctx, input.idempotencyKey, hash);
      if (replay) return { group: replay, replayed: true };
      const current = await groupTx(tx, ctx, groupId);
      if (!current) throw new ApiError(404, "nao_encontrado");
      if (current.status !== "ativo") {
        throw new ApiError(409, "grupo_nao_ativo",
          "Só grupo de parcelas ativo renegocia.");
      }
      const openParcels = (current.parcels ?? [])
        .filter((p: any) => p.openCents > 0);
      const totalOpen = openParcels
        .reduce((a: number, p: any) => a + p.openCents, 0);
      if (totalOpen <= 0) {
        throw new ApiError(409, "sem_saldo_aberto",
          "Grupo sem saldo aberto: nada para renegociar.");
      }
      let plan: InstallmentPlanItem[];
      try {
        plan = planInstallments({
          totalCents: totalOpen, count: input.count,
          firstDueDate: input.firstDueDate,
          intervalMonths: input.intervalMonths,
          dueDates: input.dueDates,
          amountsCents: input.amounts
            ? input.amounts.map((a) => centsOf(a)) : undefined,
        });
      } catch (e) { domainError(e); }
      const template = (await tx.query(
        `select * from public.financial_entries
         where company_id=$1 and id=$2`,
        [ctx.companyId, openParcels[0].id])).rows[0] as any;
      // Descrição-base sem o sufixo "— parcela i/N".
      template.description = current.description;
      const allocatedBefore = (current.parcels ?? [])
        .reduce((a: number, p: any) => a + p.allocatedCents, 0);
      const now = nowOf(opts);
      const groupRow = (await tx.query(
        `insert into public.financial_installment_groups(
           company_id, kind, description, total_amount,
           installment_count, category_id, customer_id, supplier_id,
           counterparty_name, origin, renegotiated_from_group_id,
           allocated_before_amount, idempotency_key, payload_hash,
           created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         returning id`,
        [ctx.companyId, current.kind, current.description,
          centsToNumeric(totalOpen), input.count,
          current.categoryId, current.customerId, current.supplierId,
          current.counterpartyName, current.origin, groupId,
          centsToNumeric(allocatedBefore),
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      await tx.query(
        `update public.financial_installment_groups
         set status='renegociado', status_reason=$3,
           status_changed_at=$4, status_changed_by=$5
         where company_id=$1 and id=$2 and status='ativo'`,
        [ctx.companyId, groupId,
          input.reason ?? "Renegociação do saldo aberto.",
          now.toISOString(), ctx.userId]);
      for (const parcel of openParcels) {
        if (parcel.allocatedCents === 0) {
          await tx.query(
            `update public.financial_entries
             set cancelled_at=$3, cancelled_by=$4,
               cancellation_reason=$5
             where company_id=$1 and id=$2 and cancelled_at is null`,
            [ctx.companyId, parcel.id, now.toISOString(), ctx.userId,
              "Parcela cancelada na renegociação do grupo."]);
        } else {
          await tx.query(
            `update public.financial_entries
             set amount=$3, notes=$4
             where company_id=$1 and id=$2`,
            [ctx.companyId, parcel.id,
              centsToNumeric(parcel.allocatedCents),
              [parcel.notes,
                "Saldo aberto renegociado; parcela reduzida ao "
                + "já baixado."].filter(Boolean).join(" ")
                .slice(0, 1000)]);
        }
      }
      await insertParcelsTx(tx, ctx, {
        groupId: groupRow.id, template, plan: plan!,
        idempotencyPrefix: input.idempotencyKey,
      });
      const group = await groupTx(tx, ctx, groupRow.id);
      if (!group || group.parcelsTotalCents !== totalOpen) {
        throw new ApiError(500, "parcelas_nao_fecham",
          "Soma das novas parcelas não fechou com o saldo aberto.");
      }
      await audit(tx, ctx, "installments_renegotiate",
        "financial_installment_groups", groupRow.id, {
          previousGroupId: groupId, count: input.count,
          totalCents: totalOpen, reason: input.reason ?? null,
        });
      await syncFinanceNotificationsTx(tx, ctx, now);
      return { group, replayed: false,
        previousGroup: await groupTx(tx, ctx, groupId) };
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ---------------------------------------------------------- recorrência
export async function listRecurringRules(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: parcelas/regras/extrato só com liberação
      const rows = (await tx.query(
        `${RULE_SELECT} where r.company_id=$1
         order by r.status, r.description`, [ctx.companyId])).rows as any[];
      return { role, items: rows.map(shapeRule) };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function saveRecurringRule(
  db: Database, ctx: Ctx, input: FinanceRecurringRuleInput,
  id?: string, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      await ensureCategoriesTx(tx, ctx);
      await checkCategoryTx(tx, ctx, input.categoryId,
        categoryKindsForEntry(input.kind));
      const amountCents = input.amountIsVariable
        ? null : centsOf(input.amount!);
      const estimatedCents = input.amountIsVariable
        ? centsOf(input.estimatedAmount!) : null;
      const startsOn = input.startsOn;
      const dayOfMonth = input.frequency === "mensal"
        || input.frequency === "anual"
        ? input.dayOfMonth ?? Number(startsOn.slice(8, 10)) : null;
      const weekday = input.frequency === "semanal"
        ? input.weekday
          ?? new Date(`${startsOn}T00:00:00Z`).getUTCDay()
        : null;
      let ruleId = id;
      if (id) {
        const current = await ruleTx(tx, ctx, id);
        if (!current) throw new ApiError(404, "nao_encontrado");
        const status = input.status ?? current.status;
        if (current.status === "encerrada" && status !== "encerrada") {
          throw new ApiError(409, "transicao_invalida",
            "Regra encerrada não reabre: crie uma nova regra.");
        }
        const structuralChanged =
          input.kind !== current.kind
          || input.frequency !== current.frequency
          || (input.intervalCount ?? 1) !== current.intervalCount
          || dayOfMonth !== current.dayOfMonth
          || weekday !== current.weekday
          || startsOn !== current.startsOn;
        if (structuralChanged && (current.generatedCount ?? 0) > 0) {
          throw new ApiError(409, "recorrencia_em_uso",
            "Frequência/dia/início não mudam depois da primeira "
            + "ocorrência; encerre esta regra e crie outra.");
        }
        await tx.query(
          `update public.financial_recurring_rules
           set kind=$3, description=$4, category_id=$5,
             customer_id=$6, supplier_id=$7, counterparty_name=$8,
             amount=$9, estimated_amount=$10, amount_is_variable=$11,
             frequency=$12, interval_count=$13, day_of_month=$14,
             weekday=$15, starts_on=$16, ends_on=$17, status=$18,
             is_active=$19
           where company_id=$1 and id=$2`,
          [ctx.companyId, id, input.kind, input.description.trim(),
            input.categoryId ?? null, input.customerId ?? null,
            input.supplierId ?? null, input.counterpartyName ?? null,
            amountCents === null ? null : centsToNumeric(amountCents),
            estimatedCents === null
              ? null : centsToNumeric(estimatedCents),
            input.amountIsVariable, input.frequency,
            input.intervalCount ?? 1, dayOfMonth, weekday, startsOn,
            input.endsOn ?? null, status, status === "ativa"]);
      } else {
        const status = input.status ?? "ativa";
        const row = (await tx.query(
          `insert into public.financial_recurring_rules(
             company_id, kind, description, category_id, customer_id,
             supplier_id, counterparty_name, amount, estimated_amount,
             amount_is_variable, frequency, interval_count,
             day_of_month, weekday, starts_on, ends_on, status,
             is_active, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
             $15,$16,$17,$18,$19)
           returning id`,
          [ctx.companyId, input.kind, input.description.trim(),
            input.categoryId ?? null, input.customerId ?? null,
            input.supplierId ?? null, input.counterpartyName ?? null,
            amountCents === null ? null : centsToNumeric(amountCents),
            estimatedCents === null
              ? null : centsToNumeric(estimatedCents),
            input.amountIsVariable, input.frequency,
            input.intervalCount ?? 1, dayOfMonth, weekday, startsOn,
            input.endsOn ?? null, status, status === "ativa",
            ctx.userId])).rows[0] as any;
        ruleId = row.id;
      }
      await audit(tx, ctx, id ? "update" : "create",
        "financial_recurring_rules", ruleId!, {
          description: input.description, frequency: input.frequency,
          amountIsVariable: input.amountIsVariable,
        });
      const generation = await generateRecurringTx(tx, ctx, {
        ruleId: ruleId!, horizon: addDays(financeToday(nowOf(opts)), 62),
        now: nowOf(opts),
      });
      await syncFinanceNotificationsTx(tx, ctx, nowOf(opts));
      return { rule: await ruleTx(tx, ctx, ruleId!), generation };
    });
  } catch (e) { mapFinanceDbError(e); }
}

async function generateRecurringTx(tx: Tx, ctx: Ctx, input: {
  ruleId?: string; horizon: string; now: Date;
}) {
  const params: unknown[] = [ctx.companyId];
  let where = `r.company_id=$1 and r.status='ativa'`;
  if (input.ruleId) {
    params.push(input.ruleId);
    where += ` and r.id=$${params.length}`;
  }
  const rules = (await tx.query(
    `select r.* from public.financial_recurring_rules r
     where ${where} order by r.created_at`, params)).rows as any[];
  const results = [];
  let createdTotal = 0;
  for (const rule of rules) {
    const { dates, truncated } = recurringOccurrences({
      frequency: rule.frequency,
      intervalCount: rule.interval_count,
      dayOfMonth: rule.day_of_month, weekday: rule.weekday,
      startsOn: dateStr(rule.starts_on)!,
      endsOn: dateStr(rule.ends_on),
    }, input.horizon);
    const amountCents = rule.amount_is_variable
      ? toCents(String(rule.estimated_amount))
      : toCents(String(rule.amount));
    let created = 0;
    let skipped = 0;
    const pendencies: string[] = [];
    if (rule.category_id) {
      const cat = (await tx.query(
        `select is_active from public.financial_categories
         where company_id=$1 and id=$2`,
        [ctx.companyId, rule.category_id])).rows[0] as any;
      if (!cat?.is_active) {
        pendencies.push("Categoria da regra inativa/inexistente: "
          + "ocorrências não geradas.");
        results.push({
          ruleId: rule.id, description: rule.description,
          created: 0, skipped: dates.length, truncated, pendencies,
        });
        continue;
      }
    }
    for (const date of dates) {
      const existing = (await tx.query(
        `select id from public.financial_entries
         where company_id=$1 and recurring_rule_id=$2
           and occurrence_key=$3`,
        [ctx.companyId, rule.id, date])).rows[0] as any;
      if (existing) { skipped++; continue; }
      const locked = (await tx.query(
        `select app.financial_period_locked($1,$2::date) as locked`,
        [ctx.companyId, date])).rows[0] as any;
      if (locked?.locked) {
        skipped++;
        pendencies.push(`Ocorrência ${date} em período fechado: `
          + "não gerada retroativamente.");
        continue;
      }
      await tx.query(
        `insert into public.financial_entries(
           company_id, kind, description, category_id, customer_id,
           supplier_id, counterparty_name, accrual_date, due_date,
           amount, origin, recurring_rule_id, occurrence_key,
           is_estimate, notes, idempotency_key, payload_hash,
           created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,'recorrencia',$10,
           $11,$12,$13,$14,$15,$16)
         on conflict (company_id, recurring_rule_id, occurrence_key)
           where recurring_rule_id is not null do nothing`,
        [ctx.companyId, rule.kind, rule.description,
          rule.category_id, rule.customer_id, rule.supplier_id,
          rule.counterparty_name, date,
          centsToNumeric(amountCents), rule.id, date,
          rule.amount_is_variable,
          rule.amount_is_variable
            ? "Previsão de recorrência variável: confirme o valor "
              + "real antes do vencimento."
            : "Ocorrência de recorrência.",
          `recorrencia:${rule.id}:${date}`,
          payloadHash({
            ruleId: rule.id, date, amountCents,
            amountIsVariable: rule.amount_is_variable,
          }),
          ctx.userId]);
      created++;
    }
    createdTotal += created;
    results.push({
      ruleId: rule.id, description: rule.description,
      created, skipped, truncated, pendencies,
    });
  }
  return { horizon: input.horizon, createdTotal, rules: results };
}

export async function generateRecurringEntries(
  db: Database, ctx: Ctx, input: FinanceRecurringGenerateInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const today = financeToday(nowOf(opts));
      const horizon = input.horizonDate ?? addDays(today, 62);
      if (horizon > addDays(today, 732)) {
        throw new ApiError(400, "horizonte_invalido",
          "Horizonte de geração máximo de 2 anos.");
      }
      if (input.ruleId) {
        const rule = await ruleTx(tx, ctx, input.ruleId);
        if (!rule) throw new ApiError(404, "nao_encontrado");
        if (rule.status !== "ativa") {
          return {
            role, horizon, createdTotal: 0,
            rules: [{
              ruleId: rule.id, description: rule.description,
              created: 0, skipped: 0, truncated: false,
              pendencies: [
                `Regra ${rule.status}: nenhuma ocorrência gerada; `
                + "títulos já gerados permanecem."],
            }],
          };
        }
      }
      const generation = await generateRecurringTx(tx, ctx, {
        ruleId: input.ruleId, horizon, now: nowOf(opts),
      });
      await syncFinanceNotificationsTx(tx, ctx, nowOf(opts));
      return { role, ...generation };
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ------------------------------------------------------------ extrato
export async function importStatement(
  db: Database, ctx: Ctx, input: FinanceStatementImportInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const account = (await tx.query(
        `select * from public.financial_accounts_operational
         where company_id=$1 and id=$2`,
        [ctx.companyId, input.accountId])).rows[0] as any;
      if (!account) throw new ApiError(400, "vinculo_invalido",
        "Conta não encontrada nesta empresa.");
      if (!account.is_active) throw new ApiError(409, "conta_inativa",
        "Conta inativa não recebe importação de extrato.");
      const fileName = input.fileName
        ? input.fileName.split(/[\\/]/).pop()!.slice(0, 200) : null;
      if (fileName && !/\.(ofx|csv|txt)$/i.test(fileName)) {
        throw new ApiError(400, "extrato_formato_invalido",
          "Arquivo deve ser extrato .ofx ou .csv do banco.");
      }
      let parsed;
      try {
        parsed = parseStatement(input.content, input.format, fileName);
      } catch (e) { domainError(e); }
      const fileSha256 = sha256(input.content);
      const existing = (await tx.query(
        `select i.*, a.name as account_name
         from public.bank_statement_imports i
         join public.financial_accounts_operational a
           on a.company_id = i.company_id and a.id = i.account_id
         where i.company_id=$1 and i.account_id=$2
           and i.file_sha256=$3`,
        [ctx.companyId, input.accountId, fileSha256])).rows[0] as any;
      const balanceRow = (await tx.query(
        `select balance from public.financial_account_balances
         where company_id=$1 and account_id=$2`,
        [ctx.companyId, input.accountId])).rows[0] as any;
      const accountBalanceCents =
        toCents(String(balanceRow?.balance ?? 0));
      if (existing) {
        return {
          role, import: shapeImport(existing), replayed: true,
          inserted: 0, duplicates: existing.lines_count,
          errors: [], accountBalanceCents,
        };
      }
      const dates = parsed!.lines.map((l) => l.postedDate).sort();
      const importRow = (await tx.query(
        `insert into public.bank_statement_imports(
           company_id, account_id, source_format, file_name,
           file_sha256, period_start, period_end, lines_count,
           imported_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
        [ctx.companyId, input.accountId, parsed!.format, fileName,
          fileSha256, dates[0], dates[dates.length - 1],
          parsed!.lines.length, ctx.userId])).rows[0] as any;
      let inserted = 0;
      let duplicates = 0;
      for (const line of parsed!.lines) {
        const lineHash = sha256(
          `${input.accountId}|${line.postedDate}|${line.amountCents}`
          + `|${line.normalizedDescription}`);
        const row = (await tx.query(
          `insert into public.bank_statement_lines(
             company_id, import_id, account_id, posted_date, amount,
             description, normalized_description, external_id,
             line_hash, balance_after)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           on conflict (company_id, account_id, line_hash) do nothing
           returning id`,
          [ctx.companyId, importRow.id, input.accountId,
            line.postedDate, centsToNumeric(line.amountCents),
            line.description, line.normalizedDescription,
            line.externalId, lineHash,
            line.balanceAfterCents === null
              ? null : centsToNumeric(line.balanceAfterCents)]))
          .rows[0] as any;
        if (row) inserted++;
        else duplicates++;
      }
      const updated = (await tx.query(
        `update public.bank_statement_imports
         set inserted_count=$3, duplicates_count=$4
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, importRow.id, inserted, duplicates]))
        .rows[0] as any;
      await audit(tx, ctx, "statement_import",
        "bank_statement_imports", importRow.id, {
          accountId: input.accountId, format: parsed!.format,
          lines: parsed!.lines.length, inserted, duplicates,
          errors: parsed!.errors.length,
        });
      return {
        role,
        import: shapeImport({ ...updated,
          account_name: account.name }),
        replayed: false, inserted, duplicates,
        errors: parsed!.errors,
        // Importação não altera saldo: o saldo continua nascendo
        // só das baixas; conciliar apenas confere.
        accountBalanceCents,
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function listStatementImports(
  db: Database, ctx: Ctx, accountId?: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: parcelas/regras/extrato só com liberação
      const params: unknown[] = [ctx.companyId];
      let where = "i.company_id=$1";
      if (accountId) {
        params.push(accountId);
        where += ` and i.account_id=$${params.length}`;
      }
      const rows = (await tx.query(
        `select i.*, a.name as account_name
         from public.bank_statement_imports i
         join public.financial_accounts_operational a
           on a.company_id = i.company_id and a.id = i.account_id
         where ${where} order by i.created_at desc limit 50`,
        params)).rows as any[];
      return { role, items: rows.map(shapeImport) };
    });
  } catch (e) { mapFinanceDbError(e); }
}

// --------------------------------------------------------- conciliação
export async function getReconciliation(
  db: Database, ctx: Ctx,
  o: { accountId?: string } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: parcelas/regras/extrato só com liberação
      const accounts = (await tx.query(
        `select a.id, a.name, a.kind, a.is_active, b.balance
         from public.financial_accounts_operational a
         join public.financial_account_balances b
           on b.company_id = a.company_id and b.account_id = a.id
         where a.company_id=$1 order by a.is_active desc, a.name`,
        [ctx.companyId])).rows as any[];
      const accountId = o.accountId
        ?? accounts.find((a) => a.is_active)?.id
        ?? accounts[0]?.id ?? null;
      if (!accountId) {
        return {
          role, accountId: null, accounts: [], lines: [],
          unmatchedSettlements: [], matched: [],
          totals: { linesPending: 0, linesMatched: 0,
            linesIgnored: 0, settlementsUnmatched: 0 },
        };
      }
      const lineRows = (await tx.query(
        `select l.*, m.id as match_id,
           m.settlement_id as matched_settlement_id
         from public.bank_statement_lines l
         left join public.financial_reconciliation_active m
           on m.company_id = l.company_id
           and m.statement_line_id = l.id
         where l.company_id=$1 and l.account_id=$2
         order by l.posted_date desc, l.created_at desc
         limit 300`,
        [ctx.companyId, accountId])).rows as any[];
      const settlementRows = (await tx.query(
        `${SETTLEMENT_SELECT}
         where s.company_id=$1 and s.account_id=$2
         order by s.settled_at desc, s.created_at desc limit 500`,
        [ctx.companyId, accountId])).rows as any[];
      const settlements = settlementRows.map(shapeSettlement);
      const matchedSettlementIds = new Set(
        lineRows.filter((l) => l.match_id)
          .map((l) => l.matched_settlement_id));
      const settlementDate = new Map(settlementRows.map((r) => [
        r.id,
        new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/Recife", year: "numeric",
          month: "2-digit", day: "2-digit",
        }).format(new Date(r.settled_at)),
      ]));
      const unmatchedSettlements = settlements
        .filter((s) => !matchedSettlementIds.has(s.id));
      const lines = lineRows.map((row) => {
        const line = shapeLine(row);
        if (line.status === "pendente") {
          const suggestion = suggestMatches({
            line: {
              postedDate: line.postedDate!,
              amountCents: line.amountCents,
              description: line.description,
            },
            settlements: unmatchedSettlements.map((s) => ({
              id: s.id,
              settledDate: settlementDate.get(s.id)!,
              signedAmountCents: s.direction === "entrada"
                ? s.amountCents : -s.amountCents,
              description: s.description,
            })),
          });
          const byId = new Map(settlements.map((s) => [s.id, s]));
          line.suggestions = {
            ambiguous: suggestion.ambiguous,
            suggestedSettlementId: suggestion.suggestedSettlementId,
            candidates: suggestion.candidates.map((c) => ({
              ...c,
              settlement: byId.get(c.settlementId),
              settledDate: settlementDate.get(c.settlementId),
            })),
          };
        }
        return line;
      });
      const matched = lines.filter((l) => l.status === "conciliada")
        .map((l) => ({
          line: l,
          settlement: settlements.find(
            (s) => s.id === l.matchedSettlementId) ?? null,
        }));
      return {
        role, accountId,
        accounts: accounts.map((a) => ({
          id: a.id, name: a.name, kind: a.kind,
          isActive: a.is_active,
          balanceCents: toCents(String(a.balance)),
        })),
        lines, unmatchedSettlements, matched,
        totals: {
          linesPending: lines.filter(
            (l) => l.status === "pendente").length,
          linesMatched: matched.length,
          linesIgnored: lines.filter(
            (l) => l.status === "ignorada").length,
          settlementsUnmatched: unmatchedSettlements.length,
        },
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function confirmReconciliationMatch(
  db: Database, ctx: Ctx, input: FinanceReconcileMatchInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const row = (await tx.query(
        `insert into public.financial_reconciliation_matches(
           company_id, statement_line_id, settlement_id, match_kind,
           matched_by)
         values ($1,$2,$3,'conciliacao',$4) returning *`,
        [ctx.companyId, input.statementLineId, input.settlementId,
          ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "reconcile_match",
        "financial_reconciliation_matches", row.id, {
          statementLineId: input.statementLineId,
          settlementId: input.settlementId,
        });
      return {
        role,
        match: {
          id: row.id, statementLineId: row.statement_line_id,
          settlementId: row.settlement_id, matchKind: row.match_kind,
          createdAt: iso(row.created_at),
        },
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function undoReconciliationMatch(
  db: Database, ctx: Ctx, input: FinanceReconcileUndoInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const target = (await tx.query(
        `select * from public.financial_reconciliation_matches
         where company_id=$1 and id=$2`,
        [ctx.companyId, input.matchId])).rows[0] as any;
      if (!target) throw new ApiError(404, "nao_encontrado");
      const row = (await tx.query(
        `insert into public.financial_reconciliation_matches(
           company_id, statement_line_id, settlement_id, match_kind,
           reversal_of_id, reason, matched_by)
         values ($1,$2,$3,'desfazer',$4,$5,$6) returning *`,
        [ctx.companyId, target.statement_line_id,
          target.settlement_id, target.id, input.reason.trim(),
          ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "reconcile_undo",
        "financial_reconciliation_matches", row.id, {
          reversalOfId: target.id, reason: input.reason.trim(),
        });
      return {
        role,
        match: {
          id: row.id, statementLineId: row.statement_line_id,
          settlementId: row.settlement_id, matchKind: row.match_kind,
          reversalOfId: row.reversal_of_id, reason: row.reason,
          createdAt: iso(row.created_at),
        },
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

async function lineTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `select l.*, m.id as match_id,
       m.settlement_id as matched_settlement_id
     from public.bank_statement_lines l
     left join public.financial_reconciliation_active m
       on m.company_id = l.company_id and m.statement_line_id = l.id
     where l.company_id=$1 and l.id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  return row ? { raw: row, line: shapeLine(row) } : null;
}

export async function ignoreStatementLine(
  db: Database, ctx: Ctx, id: string,
  input: FinanceStatementLineIgnoreInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const found = await lineTx(tx, ctx, id);
      if (!found) throw new ApiError(404, "nao_encontrado");
      if (found.line.status === "conciliada") {
        throw new ApiError(409, "ja_conciliado",
          "Linha conciliada não ignora: desfaça a conciliação antes.");
      }
      await tx.query(
        `update public.bank_statement_lines
         set ignored_at=$3, ignored_by=$4, ignore_reason=$5
         where company_id=$1 and id=$2`,
        [ctx.companyId, id, nowOf(opts).toISOString(), ctx.userId,
          input.reason.trim()]);
      await audit(tx, ctx, "statement_line_ignore",
        "bank_statement_lines", id, { reason: input.reason.trim() });
      return { role, line: (await lineTx(tx, ctx, id))!.line };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function unignoreStatementLine(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const found = await lineTx(tx, ctx, id);
      if (!found) throw new ApiError(404, "nao_encontrado");
      await tx.query(
        `update public.bank_statement_lines
         set ignored_at=null, ignored_by=null, ignore_reason=null
         where company_id=$1 and id=$2`,
        [ctx.companyId, id]);
      await audit(tx, ctx, "statement_line_unignore",
        "bank_statement_lines", id, {});
      return { role, line: (await lineTx(tx, ctx, id))!.line };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Linha órfã gera lançamento: título + baixa alocada + conciliação
 * numa única ação humana. É a baixa (não a importação) que altera
 * o saldo da conta.
 */
export async function generateEntryFromStatementLine(
  db: Database, ctx: Ctx, id: string,
  input: FinanceStatementLineEntryInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      await ensureCategoriesTx(tx, ctx);
      const found = await lineTx(tx, ctx, id);
      if (!found) throw new ApiError(404, "nao_encontrado");
      const { line } = found;
      if (line.generatedEntryId) {
        const existing = (await tx.query(
          `select idempotency_key from public.financial_settlements
           where company_id=$1 and id=$2`,
          [ctx.companyId, line.generatedSettlementId])).rows[0] as any;
        if (existing?.idempotency_key === input.idempotencyKey) {
          return {
            role, replayed: true, line,
            entry: await entryTx(tx, ctx, line.generatedEntryId),
            settlement: await settlementTx(
              tx, ctx, line.generatedSettlementId!),
          };
        }
        throw new ApiError(409, "linha_ja_gerou_lancamento",
          "Esta linha já gerou um lançamento.");
      }
      if (line.status === "ignorada") {
        throw new ApiError(409, "linha_ignorada",
          "Linha ignorada não gera lançamento: desfaça o ignorar.");
      }
      if (line.status === "conciliada") {
        throw new ApiError(409, "ja_conciliado",
          "Linha já conciliada com uma baixa existente.");
      }
      const direction = line.amountCents > 0 ? "entrada" : "saida";
      const kind = direction === "entrada" ? "receber" : "pagar";
      const amountCents = Math.abs(line.amountCents);
      await checkCategoryTx(tx, ctx, input.categoryId,
        categoryKindsForEntry(kind));
      await checkCategoryTx(tx, ctx, input.categoryId,
        categoryKindsForSettlement(direction));
      const description = (input.description ?? line.description)
        .slice(0, 200);
      const hash = payloadHash({
        statementLineId: id, categoryId: input.categoryId ?? null,
        description, method: input.method,
        counterpartyName: input.counterpartyName ?? null,
      });
      const entryRow = (await tx.query(
        `insert into public.financial_entries(
           company_id, kind, description, category_id,
           counterparty_name, accrual_date, due_date, amount, origin,
           notes, idempotency_key, payload_hash, created_by)
         values ($1,$2,$3,$4,$5,$6,$6,$7,'importacao',$8,$9,$10,$11)
         returning id`,
        [ctx.companyId, kind, description, input.categoryId ?? null,
          input.counterpartyName ?? null, line.postedDate,
          centsToNumeric(amountCents),
          "Gerado a partir de linha do extrato importado.",
          `${input.idempotencyKey}:titulo`.slice(0, 200), hash,
          ctx.userId])).rows[0] as any;
      const settlementRow = (await tx.query(
        `insert into public.financial_settlements(
           company_id, account_id, direction, settlement_kind, amount,
           settled_at, method, description, category_id,
           counterparty_name, external_reference, notes,
           idempotency_key, payload_hash, created_by)
         values ($1,$2,$3,'normal',$4,$5,$6,$7,$8,$9,$10,$11,$12,
           $13,$14)
         returning id`,
        [ctx.companyId, line.accountId, direction,
          centsToNumeric(amountCents),
          `${line.postedDate}T15:00:00.000Z`, input.method,
          description, input.categoryId ?? null,
          input.counterpartyName ?? null, line.externalId,
          "Baixa gerada a partir de linha do extrato importado.",
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      await tx.query(
        `insert into public.financial_settlement_allocations(
           company_id, settlement_id, entry_id, amount, created_by)
         values ($1,$2,$3,$4,$5)`,
        [ctx.companyId, settlementRow.id, entryRow.id,
          centsToNumeric(amountCents), ctx.userId]);
      const matchRow = (await tx.query(
        `insert into public.financial_reconciliation_matches(
           company_id, statement_line_id, settlement_id, match_kind,
           matched_by)
         values ($1,$2,$3,'conciliacao',$4) returning id`,
        [ctx.companyId, id, settlementRow.id, ctx.userId]))
        .rows[0] as any;
      await tx.query(
        `update public.bank_statement_lines
         set generated_entry_id=$3, generated_settlement_id=$4
         where company_id=$1 and id=$2`,
        [ctx.companyId, id, entryRow.id, settlementRow.id]);
      await audit(tx, ctx, "statement_line_generate_entry",
        "bank_statement_lines", id, {
          entryId: entryRow.id, settlementId: settlementRow.id,
          matchId: matchRow.id, amountCents,
        });
      await syncFinanceNotificationsTx(tx, ctx, nowOf(opts));
      return {
        role, replayed: false,
        line: (await lineTx(tx, ctx, id))!.line,
        entry: await entryTx(tx, ctx, entryRow.id),
        settlement: await settlementTx(tx, ctx, settlementRow.id),
        matchId: matchRow.id,
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ------------------------------------------------------- notificações
/**
 * Vencendo em até 3 dias / atrasado, deduplicado por título e
 * vencimento, resolvendo quando a condição some. Notificação é só
 * interna: nenhum envio externo é fingido.
 */
export async function syncFinanceNotificationsTx(
  tx: Tx, ctx: Ctx, now: Date,
): Promise<number> {
  const today = financeToday(now);
  const horizon = addDays(today, 3);
  const rows = (await tx.query(
    `${ENTRY_SELECT}
     where e.company_id=$1 and e.cancelled_at is null
       and b.open_amount > 0 and e.due_date <= $2::date
     order by e.due_date, e.created_at`,
    [ctx.companyId, horizon])).rows as any[];
  const desiredKeys: string[] = [];
  for (const row of rows) {
    const entry = shapeEntry(row);
    const overdue = entry.dueDate! < today;
    const type = overdue
      ? "financeiro_atrasado" : "financeiro_vencendo";
    const dedupKey = `${type}:${entry.id}:${entry.dueDate}`;
    desiredKeys.push(dedupKey);
    const what = entry.kind === "receber" ? "A receber" : "A pagar";
    const dueLabel = entry.dueDate!.split("-").reverse().join("/");
    await upsertNotificationTx(tx, ctx, {
      type, dedupKey,
      title: `${what} ${overdue ? "atrasado" : "vencendo"} · `
        + entry.description,
      body: `${formatBrl(entry.openCents)} em aberto, vencimento `
        + `${dueLabel}${entry.isEstimate ? " (previsão)" : ""}.`,
      salesOrderId: entry.salesOrderId,
      customerId: entry.customerId,
      financialEntryId: entry.id,
      dueAt: `${entry.dueDate}T15:00:00.000Z`,
    });
  }
  await tx.query(
    `update public.internal_notifications
     set resolved_at = now()
     where company_id=$1 and resolved_at is null
       and type in ('financeiro_vencendo','financeiro_atrasado')
       and not (dedup_key = any($2))`,
    [ctx.companyId, desiredKeys]);
  return desiredKeys.length;
}

/** Geração de recorrências + notificações (leitura de quem escreve). */
export async function syncFinanceScheduleTx(
  tx: Tx, ctx: Ctx, now: Date,
) {
  const generation = await generateRecurringTx(tx, ctx, {
    horizon: addDays(financeToday(now), 62), now,
  });
  const notifications = await syncFinanceNotificationsTx(tx, ctx, now);
  return { generation, notifications };
}

export async function syncFinanceSchedule(
  db: Database, ctx: Ctx, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // financeiro manual/extrato: liberação financeira ou owner/admin
      const result = await syncFinanceScheduleTx(
        tx, ctx, nowOf(opts));
      return { role, ...result };
    });
  } catch (e) { mapFinanceDbError(e); }
}
