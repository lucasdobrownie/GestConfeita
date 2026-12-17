/**
 * Migração dos lançamentos antigos (`transactions` do sistema
 * anterior) via staging conferido (Fase 7, etapa 4; plano fase7
 * §2.1, §4 etapa 4).
 *
 * O antigo entra primeiro em legacy_staging_financial_entries com o
 * payload original preservado; a migração então, uma única vez por
 * legacy_id:
 * - aberto vira título a receber/pagar (competência = vencimento);
 * - pago vira título + baixa alocada (caixa na data do pagamento,
 *   ou no vencimento quando a data do pagamento não existe);
 * - categoria em texto casa com a categoria do sistema equivalente
 *   ou vira categoria própria com o texto preservado; sem texto,
 *   cai em outras receitas/despesas com pendência registrada;
 * - vínculo com pedido antigo casa com o pagamento da Fase 5
 *   (mesma encomenda, mesmo valor, data próxima) sem duplicar: o
 *   espelho da integração é o lançamento, nada novo nasce;
 * - exemplo rotulado nunca migra como dado real;
 * - valor float converte half-up para centavos uma única vez,
 *   com o arredondamento registrado nas pendências da linha;
 * - contagens e somas são conferidas no relatório (staging
 *   elegível × títulos/baixas criados × casados com a Fase 5).
 *
 * Reexecutar não duplica (legacy_id único + chaves de idempotência
 * derivadas). Linha em período fechado vira pendência relatada,
 * nunca lançamento retroativo silencioso.
 */
import type { Database, Tx } from "@/lib/db/client";
import { centsToNumeric, toCents } from "@/lib/domain/sales-totals";
import {
  dateInTimezone, legacyAmountCents, legacyCategorySystemKey,
  legacyIsExample, legacyKind, legacyMethod, legacyPaid,
} from "@/lib/domain/finance-reports";
import { zonedTimeToUtc } from "@/lib/domain/sales";
import {
  ApiError, type FinanceLegacyImportInput,
  type FinanceLegacyMigrateInput,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireFinancial, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  ensureCategoriesTx, mapFinanceDbError, payloadHash,
} from "@/lib/repositories/finance";
import {
  integrateSalesPaymentTx, integrationAccountTx,
} from "@/lib/repositories/finance-integrations";
import { companyTimezoneTx }
  from "@/lib/repositories/finance-reports";

const clean = (v: unknown) => {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
};
const pick = (row: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null
      && row[key] !== "") return row[key];
  }
  return null;
};
const dateStr = (v: any) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const cents = (v: any) => toCents(String(v ?? 0));

interface ParsedLegacy {
  legacyId: string;
  kind: "receber" | "pagar";
  description: string;
  categoryText: string | null;
  legacyAmount: number;
  amountCents: number | null;
  rounded: boolean;
  dueDate: string | null;
  isPaid: boolean;
  paidAt: Date | null;
  counterpartyName: string | null;
  legacyOrderRef: string | null;
  method: string;
  isExample: boolean;
  issues: string[];
}

function parseLegacyDate(
  raw: unknown, timezone: string,
): { date: string | null; at: Date | null } {
  const s = clean(raw);
  if (!s) return { date: null, at: null };
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    return {
      date: s,
      at: zonedTimeToUtc({
        year: Number(dateOnly[1]), month: Number(dateOnly[2]),
        day: Number(dateOnly[3]), hour: 12, minute: 0, second: 0,
      }, timezone),
    };
  }
  const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (br) {
    const date = `${br[3]}-${br[2]}-${br[1]}`;
    return {
      date,
      at: zonedTimeToUtc({
        year: Number(br[3]), month: Number(br[2]),
        day: Number(br[1]), hour: 12, minute: 0, second: 0,
      }, timezone),
    };
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return { date: null, at: null };
  return { date: dateInTimezone(parsed, timezone), at: parsed };
}

function parseRow(
  row: Record<string, unknown>, timezone: string,
): { parsed: ParsedLegacy } | { rejected: string; legacyId: string } {
  const legacyId = clean(pick(row, ["id", "legacyId", "legacy_id"]));
  if (!legacyId) {
    return { rejected: "sem_id: linha sem id antigo",
      legacyId: "(sem id)" };
  }
  const kind = legacyKind(pick(row,
    ["type", "kind", "tipo", "natureza"]));
  if (!kind) {
    return { rejected: "tipo_desconhecido: tipo antigo não é "
      + "receber/pagar reconhecível", legacyId };
  }
  const description = clean(pick(row,
    ["description", "descricao", "title", "titulo", "name", "nome"]));
  if (!description) {
    return { rejected: "sem_descricao: linha sem descrição",
      legacyId };
  }
  const rawAmount = pick(row, ["amount", "valor", "value", "total"]);
  const converted = legacyAmountCents(rawAmount);
  const issues: string[] = [];
  if (!converted) {
    issues.push("valor_invalido: valor antigo ausente, zero, "
      + "negativo ou não numérico");
  } else if (converted.rounded) {
    issues.push("valor_arredondado: float antigo convertido "
      + "half-up para centavos uma única vez");
  }
  const due = parseLegacyDate(pick(row,
    ["dueDate", "due_date", "vencimento", "date", "data",
      "competenceDate", "competencia"]), timezone);
  const paid = parseLegacyDate(pick(row,
    ["paidAt", "paid_at", "dataPagamento", "paymentDate"]),
    timezone);
  const isPaid = legacyPaid(pick(row,
    ["paid", "pago", "isPaid", "is_paid", "settled"]))
    || !!paid.at && pick(row, ["paid", "pago", "isPaid"]) === null
      && !!pick(row, ["paidAt", "paid_at"]);
  if (!due.date && !paid.date) {
    issues.push("sem_data: sem vencimento nem data de pagamento");
  }
  if (isPaid && !paid.at && due.date) {
    issues.push("pago_sem_data: baixa datada no vencimento");
  }
  return {
    parsed: {
      legacyId, kind,
      description: description.slice(0, 300),
      categoryText: clean(pick(row, ["category", "categoria"])),
      legacyAmount: Number(String(rawAmount ?? 0).replace(",", ".")),
      amountCents: converted?.cents ?? null,
      rounded: converted?.rounded ?? false,
      dueDate: due.date ?? paid.date,
      isPaid,
      paidAt: paid.at ?? (isPaid ? due.at : null),
      counterpartyName: clean(pick(row,
        ["counterparty", "counterpartyName", "cliente", "fornecedor",
          "customer", "supplier", "nomeContraparte"])),
      legacyOrderRef: clean(pick(row,
        ["orderId", "order_id", "pedidoId", "legacyOrderId",
          "encomendaId", "salesOrderId"])),
      method: legacyMethod(pick(row,
        ["method", "metodo", "formaPagamento", "paymentMethod"])),
      isExample: legacyIsExample(row),
      issues,
    },
  };
}

/**
 * Carrega as transactions antigas para o staging (idempotente por
 * legacy_id; linha já importada nunca é reescrita).
 */
export async function loadLegacyFinanceStaging(
  db: Database, ctx: Ctx, input: FinanceLegacyImportInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const timezone = await companyTimezoneTx(tx, ctx);
      let staged = 0;
      let updated = 0;
      let alreadyImported = 0;
      const rejected: Array<{ legacyId: string; reason: string }> = [];
      for (const row of input.transactions) {
        const result = parseRow(row, timezone);
        if ("rejected" in result) {
          rejected.push({ legacyId: result.legacyId,
            reason: result.rejected });
          continue;
        }
        const p = result.parsed;
        const existing = (await tx.query(
          `select id, status from public.legacy_staging_financial_entries
           where company_id=$1 and legacy_id=$2`,
          [ctx.companyId, p.legacyId])).rows[0] as any;
        if (existing?.status === "importado") {
          alreadyImported += 1;
          continue;
        }
        const values = [
          ctx.companyId, p.legacyId, p.kind, p.description,
          p.categoryText,
          Number.isFinite(p.legacyAmount) ? p.legacyAmount : 0,
          p.amountCents === null
            ? null : centsToNumeric(p.amountCents),
          p.dueDate, p.isPaid,
          p.paidAt ? p.paidAt.toISOString() : null,
          p.counterpartyName, p.legacyOrderRef, p.isExample,
          JSON.stringify(p.issues), input.batchKey ?? null,
          p.method, JSON.stringify(row), ctx.userId,
        ];
        if (existing) {
          await tx.query(
            `update public.legacy_staging_financial_entries
             set kind=$3, description=$4, category_text=$5,
               legacy_amount=$6, amount=$7, due_date=$8,
               is_paid=$9, paid_at=$10, counterparty_name=$11,
               legacy_sales_order_ref=$12, is_example=$13,
               issues=$14::jsonb, batch_key=$15, method=$16,
               source_payload=$17::jsonb,
               status=case when status='importado'
                 then status else 'pendente' end
             where company_id=$1 and legacy_id=$2`,
            values);
          updated += 1;
        } else {
          await tx.query(
            `insert into public.legacy_staging_financial_entries(
               company_id, legacy_id, kind, description,
               category_text, legacy_amount, amount, due_date,
               is_paid, paid_at, counterparty_name,
               legacy_sales_order_ref, is_example, issues, batch_key,
               method, source_payload, created_by)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
               $14::jsonb,$15,$16,$17::jsonb,$18)`,
            values);
          staged += 1;
        }
      }
      await audit(tx, ctx, "legacy_finance_staging_load",
        "legacy_staging_financial_entries", null, {
          staged, updated, alreadyImported,
          rejected: rejected.length, batchKey: input.batchKey ?? null,
        });
      return {
        staged, updated, alreadyImported, rejected,
        total: input.transactions.length,
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

async function resolveCategoryTx(
  tx: Tx, ctx: Ctx, categoryText: string | null,
  kind: "receber" | "pagar", issues: string[],
) {
  await ensureCategoriesTx(tx, ctx);
  const systemKey = legacyCategorySystemKey(categoryText, kind);
  if (systemKey) {
    const row = (await tx.query(
      `select id from public.financial_categories
       where company_id=$1 and system_key=$2`,
      [ctx.companyId, systemKey])).rows[0] as any;
    if (row) return row.id as string;
  }
  if (!categoryText) {
    issues.push("categoria_ausente: caiu em outras "
      + (kind === "receber" ? "receitas" : "despesas"));
    const fallback = kind === "receber"
      ? "outras_receitas" : "outras_despesas";
    const row = (await tx.query(
      `select id from public.financial_categories
       where company_id=$1 and system_key=$2`,
      [ctx.companyId, fallback])).rows[0] as any;
    return row.id as string;
  }
  // Texto preservado como categoria própria (nunca descartado).
  const categoryKind = kind === "receber" ? "receita" : "despesa";
  const name = categoryText.slice(0, 120);
  const existing = (await tx.query(
    `select id from public.financial_categories
     where company_id=$1 and kind=$2
       and lower(trim(name))=lower(trim($3)) and parent_id is null`,
    [ctx.companyId, categoryKind, name])).rows[0] as any;
  if (existing) return existing.id as string;
  const row = (await tx.query(
    `insert into public.financial_categories(
       company_id, kind, name, sort_order, created_by)
     values ($1,$2,$3,90,$4) returning id`,
    [ctx.companyId, categoryKind, name, ctx.userId])).rows[0] as any;
  issues.push(`categoria_criada: "${name}" virou categoria própria`);
  return row.id as string;
}

async function findOrderTx(
  tx: Tx, ctx: Ctx, legacyOrderRef: string | null,
) {
  if (!legacyOrderRef) return null;
  const direct = (await tx.query(
    `select id, status, customer_id from public.sales_orders_operational
     where company_id=$1 and legacy_id=$2 and deleted_at is null`,
    [ctx.companyId, legacyOrderRef])).rows[0] as any;
  if (direct) return direct;
  const staged = (await tx.query(
    `select migrated_sales_order_id as id
     from public.legacy_staging_sales_orders
     where company_id=$1 and legacy_id=$2
       and migrated_sales_order_id is not null`,
    [ctx.companyId, legacyOrderRef])).rows[0] as any;
  if (!staged?.id) return null;
  return (await tx.query(
    `select id, status, customer_id from public.sales_orders_operational
     where company_id=$1 and id=$2`,
    [ctx.companyId, staged.id])).rows[0] as any;
}

/**
 * Casa a transaction paga vinculada a pedido com o pagamento da
 * Fase 5: mesma encomenda, mesmo valor em centavos, data a até 3
 * dias, ainda não casado por outra linha do staging. Sem chute:
 * ambiguidade (mais de um candidato) vira pendência.
 */
async function matchSalesPaymentTx(
  tx: Tx, ctx: Ctx, input: {
    orderId: string; kind: "receber" | "pagar";
    amountCents: number; paidAt: Date | null; dueDate: string | null;
  },
) {
  const kinds = input.kind === "receber"
    ? ["sinal", "saldo", "parcial"] : ["reembolso"];
  const reference = input.paidAt
    ?? (input.dueDate ? new Date(`${input.dueDate}T12:00:00Z`) : null);
  const rows = (await tx.query(
    `select p.id, p.amount, p.paid_at, p.kind
     from public.sales_order_payments_operational p
     where p.company_id=$1 and p.sales_order_id=$2
       and p.kind = any($3::text[])
       and not exists (
         select 1 from public.legacy_staging_financial_entries s
         where s.company_id=p.company_id
           and s.matched_sales_order_payment_id=p.id
           and s.status='importado')
     order by p.paid_at, p.created_at`,
    [ctx.companyId, input.orderId, kinds])).rows as any[];
  const candidates = rows.filter((r) => {
    if (cents(r.amount) !== input.amountCents) return false;
    if (!reference) return true;
    const diffDays = Math.abs(
      new Date(r.paid_at).getTime() - reference.getTime())
      / 86400000;
    return diffDays <= 3;
  });
  if (candidates.length === 1) {
    return { payment: candidates[0], ambiguous: false };
  }
  return { payment: null, ambiguous: candidates.length > 1 };
}

export async function getLegacyFinanceStatus(
  db: Database, ctx: Ctx,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      // Status carrega somas financeiras do staging: mesma
      // liberação do financeiro (038), viewer fora.
      await requireFinancial(tx);
      const rows = (await tx.query(
        `select status, kind, is_paid, is_example, count(*) as total,
           coalesce(sum(amount),0) as total_amount
         from public.legacy_staging_financial_entries
         where company_id=$1
         group by status, kind, is_paid, is_example
         order by status, kind`,
        [ctx.companyId])).rows as any[];
      const pending = (await tx.query(
        `select legacy_id, description, status, issues, batch_key
         from public.legacy_staging_financial_entries
         where company_id=$1 and status in ('pendente','erro')
         order by created_at limit 100`,
        [ctx.companyId])).rows as any[];
      return {
        role,
        summary: rows.map((r) => ({
          status: r.status, kind: r.kind, isPaid: r.is_paid,
          isExample: r.is_example, count: Number(r.total),
          amountCents: cents(r.total_amount),
        })),
        pendencies: pending.map((r) => ({
          legacyId: r.legacy_id, description: r.description,
          status: r.status, issues: r.issues ?? [],
          batchKey: r.batch_key,
        })),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Migra o staging pendente (owner/admin), linha a linha com
 * savepoint: erro de uma não derruba as outras e vira pendência
 * relatada. Relatório com contagens/somas conferidas.
 */
export async function migrateLegacyFinance(
  db: Database, ctx: Ctx, input: FinanceLegacyMigrateInput = {},
  opts: { now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1,0))`,
        [`legacy-finance:${ctx.companyId}`]);
      const timezone = await companyTimezoneTx(tx, ctx);
      const params: unknown[] = [ctx.companyId];
      let where = `company_id=$1`;
      if (input.batchKey) {
        params.push(input.batchKey);
        where += ` and batch_key=$${params.length}`;
      }
      const all = (await tx.query(
        `select * from public.legacy_staging_financial_entries
         where ${where} order by due_date nulls last, created_at`,
        params)).rows as any[];
      const report = {
        scanned: all.length,
        imported: 0, alreadyImported: 0, examplesSkipped: 0,
        matchedSalesPayment: 0, errors: 0,
        createdEntries: 0, createdSettlements: 0,
        sums: {
          stagingEligibleCents: 0, entryCents: 0,
          settlementCents: 0, matchedCents: 0,
          openCents: 0, paidCents: 0,
          errorCents: 0, errorPaidCents: 0,
        },
        pendencies: [] as Array<{
          legacyId: string; issues: string[];
        }>,
        checks: [] as Array<{
          key: string; label: string; ok: boolean;
          expectedCents: number; actualCents: number;
        }>,
      };
      let accountId = input.accountId ?? null;
      if (accountId) {
        const account = (await tx.query(
          `select id, is_active from public.financial_accounts_operational
           where company_id=$1 and id=$2`,
          [ctx.companyId, accountId])).rows[0] as any;
        if (!account) {
          throw new ApiError(400, "vinculo_invalido",
            "Conta da migração não encontrada nesta empresa.");
        }
        if (!account.is_active) {
          throw new ApiError(409, "conta_inativa",
            "Conta inativa não recebe baixa migrada.");
        }
      }
      let savepointSeq = 0;
      for (const staging of all) {
        const amountCents = staging.amount === null
          ? null : cents(staging.amount);
        if (staging.status === "importado") {
          report.alreadyImported += 1;
          continue;
        }
        if (staging.is_example) {
          await tx.query(
            `update public.legacy_staging_financial_entries
             set status='ignorado',
               issues=$3::jsonb, processed_at=$4
             where company_id=$1 and id=$2`,
            [ctx.companyId, staging.id,
              JSON.stringify([...(staging.issues ?? []),
                "exemplo_rotulado: exemplo nunca migra como "
                + "dado real"]),
              now.toISOString()]);
          report.examplesSkipped += 1;
          continue;
        }
        if (amountCents !== null) {
          report.sums.stagingEligibleCents += amountCents;
          if (staging.is_paid) {
            report.sums.paidCents += amountCents;
          } else {
            report.sums.openCents += amountCents;
          }
        }
        const sp = `legacy_fin_${++savepointSeq}`;
        await tx.query(`savepoint ${sp}`);
        try {
          const issues: string[] = [...(staging.issues ?? [])];
          if (amountCents === null || amountCents <= 0) {
            throw new Error("valor_invalido");
          }
          const dueDate = dateStr(staging.due_date);
          if (!dueDate) throw new Error("sem_data");
          const paidAt = staging.paid_at
            ? new Date(staging.paid_at)
            : staging.is_paid
              ? zonedTimeToUtc({
                year: Number(dueDate.slice(0, 4)),
                month: Number(dueDate.slice(5, 7)),
                day: Number(dueDate.slice(8, 10)),
                hour: 12, minute: 0, second: 0,
              }, timezone)
              : null;
          const order = await findOrderTx(
            tx, ctx, staging.legacy_sales_order_ref);
          if (staging.legacy_sales_order_ref && !order) {
            issues.push("vinculo_pedido_nao_encontrado: migrou "
              + "sem vínculo com encomenda");
          }
          // Casamento com pagamento da Fase 5: sem duplicar.
          if (order && staging.is_paid) {
            const match = await matchSalesPaymentTx(tx, ctx, {
              orderId: order.id, kind: staging.kind,
              amountCents, paidAt, dueDate,
            });
            if (match.ambiguous) {
              issues.push("vinculo_ambiguo: mais de um pagamento "
                + "da Fase 5 com mesmo valor/data; conferência "
                + "manual necessária");
            } else if (match.payment) {
              const integrated = await integrateSalesPaymentTx(
                tx, ctx, match.payment.id, { now });
              const settlementRow = (await tx.query(
                `select id from public.financial_settlements
                 where company_id=$1 and sales_order_payment_id=$2
                   and integration_role in
                     ('pagamento_encomenda','reembolso_encomenda')
                 order by created_at limit 1`,
                [ctx.companyId, match.payment.id])).rows[0] as any;
              const entryRow = (await tx.query(
                `select id from public.financial_entries
                 where company_id=$1 and sales_order_id=$2
                   and integration_role in
                     ('encomenda_titulo','encomenda_reembolso')
                 order by created_at limit 1`,
                [ctx.companyId, order.id])).rows[0] as any;
              issues.push("casado_pagamento_fase5: lançamento já "
                + "existia pela integração, nada duplicado");
              await tx.query(
                `update public.legacy_staging_financial_entries
                 set status='importado', sales_order_id=$3,
                   matched_sales_order_payment_id=$4,
                   imported_entry_id=$5, imported_settlement_id=$6,
                   issues=$7::jsonb, processed_at=$8
                 where company_id=$1 and id=$2`,
                [ctx.companyId, staging.id, order.id,
                  match.payment.id, entryRow?.id ?? null,
                  settlementRow?.id
                    ?? (integrated as any).settlementId ?? null,
                  JSON.stringify(issues), now.toISOString()]);
              report.imported += 1;
              report.matchedSalesPayment += 1;
              report.sums.matchedCents += amountCents;
              if (issues.length) {
                report.pendencies.push({
                  legacyId: staging.legacy_id, issues });
              }
              await tx.query(`release savepoint ${sp}`);
              continue;
            }
          }
          if (order && !staging.is_paid) {
            issues.push("vinculo_encomenda_aberto: título legado "
              + "vinculado à encomenda; confira contra o título "
              + "da integração para não cobrar duas vezes");
          }
          const categoryId = await resolveCategoryTx(
            tx, ctx, staging.category_text, staging.kind, issues);
          const entryKey = `legado:${staging.legacy_id}:titulo`
            .slice(0, 200);
          let entry = (await tx.query(
            `select id from public.financial_entries
             where company_id=$1 and legacy_id=$2`,
            [ctx.companyId, staging.legacy_id])).rows[0] as any;
          if (!entry) {
            entry = (await tx.query(
              `insert into public.financial_entries(
                 company_id, kind, description, category_id,
                 customer_id, counterparty_name, accrual_date,
                 due_date, amount, origin, sales_order_id,
                 legacy_id, notes, idempotency_key, payload_hash,
                 created_by)
               values ($1,$2,$3,$4,$5,$6,$7::date,$7::date,$8,
                 'legado',$9,$10,$11,$12,$13,$14)
               returning id`,
              [ctx.companyId, staging.kind,
                String(staging.description).slice(0, 200),
                categoryId,
                order && staging.kind === "receber"
                  ? order.customer_id : null,
                staging.counterparty_name, dueDate,
                centsToNumeric(amountCents),
                order?.id ?? null, staging.legacy_id,
                `Migrado do sistema anterior (transaction `
                  + `${staging.legacy_id}).`,
                entryKey,
                payloadHash({
                  legacyId: staging.legacy_id,
                  kind: staging.kind, amountCents, dueDate,
                }),
                ctx.userId])).rows[0] as any;
            report.createdEntries += 1;
          }
          report.sums.entryCents += amountCents;
          let settlementId: string | null = null;
          if (staging.is_paid) {
            if (!accountId) {
              const account = await integrationAccountTx(tx, ctx);
              accountId = account.id;
              if (account.isSystem) {
                issues.push("conta_a_definir: baixa migrada caiu "
                  + "na conta de sistema; transfira para a real");
              }
            }
            let settlement = (await tx.query(
              `select id from public.financial_settlements
               where company_id=$1 and legacy_id=$2`,
              [ctx.companyId, staging.legacy_id])).rows[0] as any;
            if (!settlement) {
              settlement = (await tx.query(
                `insert into public.financial_settlements(
                   company_id, account_id, direction,
                   settlement_kind, amount, settled_at, method,
                   description, category_id, customer_id,
                   counterparty_name, sales_order_id, legacy_id,
                   notes, idempotency_key, payload_hash, created_by)
                 values ($1,$2,$3,'normal',$4,$5,$6,$7,$8,$9,$10,
                   $11,$12,$13,$14,$15,$16)
                 returning id`,
                [ctx.companyId, accountId,
                  staging.kind === "receber" ? "entrada" : "saida",
                  centsToNumeric(amountCents),
                  (paidAt ?? now).toISOString(),
                  staging.method ?? "outro",
                  String(staging.description).slice(0, 200),
                  categoryId,
                  order && staging.kind === "receber"
                    ? order.customer_id : null,
                  staging.counterparty_name, order?.id ?? null,
                  staging.legacy_id,
                  "Baixa migrada do sistema anterior (pago).",
                  `legado:${staging.legacy_id}:baixa`.slice(0, 200),
                  payloadHash({
                    legacyId: staging.legacy_id, amountCents,
                    paidAt: (paidAt ?? now).toISOString(),
                  }),
                  ctx.userId])).rows[0] as any;
              report.createdSettlements += 1;
              await tx.query(
                `insert into public.financial_settlement_allocations(
                   company_id, settlement_id, entry_id, amount,
                   created_by)
                 values ($1,$2,$3,$4,$5)
                 on conflict (company_id, settlement_id, entry_id)
                   do nothing`,
                [ctx.companyId, settlement.id, entry.id,
                  centsToNumeric(amountCents), ctx.userId]);
            }
            settlementId = settlement.id;
            report.sums.settlementCents += amountCents;
          }
          await tx.query(
            `update public.legacy_staging_financial_entries
             set status='importado', sales_order_id=$3,
               category_id=$4, account_id=$5,
               imported_entry_id=$6, imported_settlement_id=$7,
               issues=$8::jsonb, processed_at=$9
             where company_id=$1 and id=$2`,
            [ctx.companyId, staging.id, order?.id ?? null,
              categoryId, staging.is_paid ? accountId : null,
              entry.id, settlementId, JSON.stringify(issues),
              now.toISOString()]);
          report.imported += 1;
          if (issues.length) {
            report.pendencies.push({
              legacyId: staging.legacy_id, issues });
          }
          await tx.query(`release savepoint ${sp}`);
        } catch (e: any) {
          await tx.query(`rollback to savepoint ${sp}`);
          await tx.query(`release savepoint ${sp}`);
          const message = String(e?.message ?? e);
          const issue = /periodo_fechado/.test(message)
            ? "periodo_fechado: data em mês fechado; reabra "
              + "(owner) ou corrija a data antes de migrar"
            : message.slice(0, 300);
          await tx.query(
            `update public.legacy_staging_financial_entries
             set status='erro', issues=$3::jsonb, processed_at=$4
             where company_id=$1 and id=$2`,
            [ctx.companyId, staging.id,
              JSON.stringify([...(staging.issues ?? []), issue]),
              now.toISOString()]);
          report.errors += 1;
          if (amountCents !== null) {
            report.sums.errorCents += amountCents;
            if (staging.is_paid) {
              report.sums.errorPaidCents += amountCents;
            }
          }
          report.pendencies.push({
            legacyId: staging.legacy_id,
            issues: [...(staging.issues ?? []), issue],
          });
        }
      }
      report.checks = [
        {
          key: "titulos_mais_casados",
          label: "Títulos criados + casados com a Fase 5 "
            + "× staging elegível sem erro",
          expectedCents: report.sums.stagingEligibleCents
            - report.sums.errorCents,
          actualCents: report.sums.entryCents
            + report.sums.matchedCents,
          ok: false,
        },
        {
          key: "baixas_pagas",
          label: "Baixas criadas + casadas × staging pago sem erro",
          expectedCents: report.sums.paidCents
            - report.sums.errorPaidCents,
          actualCents: report.sums.settlementCents
            + report.sums.matchedCents,
          ok: false,
        },
      ].map((c) => ({ ...c, ok: c.expectedCents === c.actualCents }));
      await audit(tx, ctx, "legacy_finance_migrate",
        "legacy_staging_financial_entries", null, {
          scanned: report.scanned, imported: report.imported,
          alreadyImported: report.alreadyImported,
          examplesSkipped: report.examplesSkipped,
          matchedSalesPayment: report.matchedSalesPayment,
          errors: report.errors, sums: report.sums,
          checksOk: report.checks.every((c) => c.ok),
        });
      return report;
    });
  } catch (e) { mapFinanceDbError(e); }
}
