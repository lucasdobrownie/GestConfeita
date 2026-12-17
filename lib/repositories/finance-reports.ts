/**
 * Financeiro — relatórios, fechamento e correção (Fase 7, etapa 4;
 * plano fase7 §3.3, §3.6–§3.8, §4 etapa 4).
 *
 * Caixa × competência lado a lado, dos mesmos lançamentos:
 * - Caixa: baixas realizadas no período (data no fuso da empresa),
 *   transferência neutra, saldo inicial/final reconstruível.
 * - Competência: postings das integrações (receita na entrega,
 *   CMV, perdas, taxa real, adiantamento) + títulos não espelhados
 *   pela data de competência (manual, recorrência confirmada,
 *   legado, importação) + baixa direta sem título pela data da
 *   baixa enquanto não alocada (ao alocar, a competência passa a
 *   ser a do título). Título espelhado nunca conta de novo: quem
 *   conta é o posting. Previsão de recorrência variável fica fora
 *   do resultado até confirmar. Sinal sem entrega é adiantamento
 *   (passivo), fora de faturamento e lucro.
 * - Resultado separa faturamento, recebimentos, custos, despesas
 *   e lucro; margem da encomenda é contribuição rotulada e lucro
 *   por produto rateia CMV/perdas/taxas pela receita do item
 *   (rotulado), com custo incompleto sem margem inventada.
 * - Imposto da precificação aparece só como estimativa rotulada.
 *
 * Fechamento: fechar o mês (owner/admin) congela saldos por conta
 * e o relatório inteiro; a trava das etapas anteriores impede
 * lançamento com data no período (fuso da empresa, migração 027).
 * Relatório de mês fechado devolve a versão congelada. Correção é
 * estorno datado no período aberto referenciando o original, com
 * posting de competência inverso quando o título é do mês fechado.
 * Reabrir é só owner, com motivo e auditoria.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  centsToNumeric, forecastCashFlow, fromCents,
  reversalRemainingCents, summarizeCashFlow, toCents,
  type SettlementLike,
} from "@/lib/domain/finance";
import {
  allocateByWeights, buildReportCsv, dateInTimezone,
  estimatedTaxCents, monthOfDate, monthRange, orderMarginCents,
  summarizeCompetence, type CompetenceLine, type CsvRow,
} from "@/lib/domain/finance-reports";
import { FinanceError } from "@/lib/domain/finance";
import {
  ApiError, type FinanceClosePeriodInput,
  type FinanceCorrectionInput, type FinanceReopenPeriodInput,
  type FinanceReportQuery,
} from "@/lib/validation";
import {
  audit, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";
import { requireFinancial } from "@/lib/repositories/permissions";
import {
  centsOf, ensureCategoriesTx, insertReversalTx,
  mapFinanceDbError, payloadHash, settlementTx,
  type FinanceOpts,
} from "@/lib/repositories/finance";

const nowOf = (opts?: FinanceOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined
  ? null : v instanceof Date ? v.toISOString() : String(v));
const dateStr = (v: any) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const cents = (v: any) => toCents(String(v ?? 0));

export async function companyTimezoneTx(tx: Tx, ctx: Ctx) {
  const row = (await tx.query(
    `select app.company_timezone($1) as timezone`,
    [ctx.companyId])).rows[0] as any;
  return String(row?.timezone ?? "America/Recife");
}

function resolvePeriod(query: FinanceReportQuery, today: string) {
  if (query.month) {
    try {
      const range = monthRange(query.month);
      return { ...range, isMonth: true };
    } catch (e) {
      if (e instanceof FinanceError) {
        throw new ApiError(400, e.code, e.message);
      }
      throw e;
    }
  }
  const from = query.from ?? `${monthOfDate(today)}-01`;
  const to = query.to ?? monthRange(monthOfDate(from)).to;
  if (to < from) {
    throw new ApiError(400, "dados_invalidos",
      "Fim do período antes do início.");
  }
  const month = monthOfDate(from);
  const range = monthRange(month);
  return {
    month, from, to,
    isMonth: from === range.from && to === range.to,
  };
}

// ------------------------------------------------------------- relatório
async function competenceLinesTx(
  tx: Tx, ctx: Ctx, from: string, to: string, timezone: string,
): Promise<CompetenceLine[]> {
  const postings = (await tx.query(
    `select c.kind, c.system_key, c.name as category_name,
       coalesce(sum(p.amount),0) as total
     from public.financial_accrual_postings p
     join public.financial_categories c
       on c.company_id=p.company_id and c.id=p.category_id
     where p.company_id=$1 and p.accrual_date between $2::date and $3::date
     group by c.kind, c.system_key, c.name`,
    [ctx.companyId, from, to])).rows as any[];
  // Título não espelhado: manual/recorrência/legado/importação.
  // Espelhado (papel de integração ou vínculo operacional) já
  // conta pelo posting — contar aqui duplicaria receita/CMV/taxa.
  const entries = (await tx.query(
    `select c.kind, c.system_key, c.name as category_name,
       coalesce(sum(e.amount),0) as total
     from public.financial_entries e
     join public.financial_categories c
       on c.company_id=e.company_id and c.id=e.category_id
     where e.company_id=$1 and e.cancelled_at is null
       and not e.is_estimate
       and e.integration_role is null
       and e.sales_order_id is null and e.goods_receipt_id is null
       and e.purchase_order_id is null
       and e.stock_operation_id is null
       and e.production_order_id is null
       and e.accrual_date between $2::date and $3::date
     group by c.kind, c.system_key, c.name`,
    [ctx.companyId, from, to])).rows as any[];
  // Baixa direta sem título (porção não alocada), pela data da
  // baixa no fuso da empresa; estorno entra com sinal invertido
  // pela própria direção/categoria copiada do original.
  const direct = (await tx.query(
    `select s.direction, s.settlement_kind, s.amount,
       c.kind, c.system_key, c.name as category_name,
       coalesce((select sum(al.amount)
         from public.financial_settlement_allocations al
         where al.company_id=s.company_id
           and al.settlement_id=s.id),0) as allocated
     from public.financial_settlements s
     join public.financial_categories c
       on c.company_id=s.company_id and c.id=s.category_id
     where s.company_id=$1 and s.integration_role is null
       and s.settlement_kind in ('normal','estorno')
       and (s.settled_at at time zone $4)::date
         between $2::date and $3::date`,
    [ctx.companyId, from, to, timezone])).rows as any[];
  const lines = new Map<string, CompetenceLine>();
  const add = (kind: string, systemKey: string | null,
    name: string, amountCents: number) => {
    if (amountCents === 0) return;
    const key = `${kind}|${systemKey ?? ""}|${name}`;
    const current = lines.get(key) ?? {
      kind, systemKey, categoryName: name, amountCents: 0,
    };
    current.amountCents += amountCents;
    lines.set(key, current);
  };
  for (const r of [...postings, ...entries]) {
    add(r.kind, r.system_key, r.category_name, cents(r.total));
  }
  for (const r of direct) {
    const unallocated = cents(r.amount) - cents(r.allocated);
    if (unallocated <= 0) continue;
    // Sinal na direção da categoria.
    let sign = 1;
    if (r.kind === "receita") {
      sign = r.direction === "entrada" ? 1 : -1;
    } else if (r.kind === "custo" || r.kind === "despesa") {
      sign = r.direction === "saida" ? 1 : -1;
    } else if (r.system_key === "adiantamento_cliente") {
      sign = r.direction === "entrada" ? 1 : -1;
    } else if (r.system_key === "credito_fornecedor") {
      sign = r.direction === "saida" ? 1 : -1;
    } else if (r.kind === "ativo") {
      sign = r.direction === "saida" ? 1 : -1;
    } else if (r.kind === "adiantamento") {
      sign = r.direction === "entrada" ? 1 : -1;
    }
    add(r.kind, r.system_key, r.category_name, sign * unallocated);
  }
  return [...lines.values()]
    .filter((l) => l.amountCents !== 0)
    .sort((a, b) => a.kind.localeCompare(b.kind)
      || b.amountCents - a.amountCents);
}

async function orderMarginsTx(
  tx: Tx, ctx: Ctx, from: string, to: string, timezone: string,
) {
  const orders = (await tx.query(
    `select o.id, o.order_number, o.order_year, o.status,
       o.delivered_at, o.total_amount, o.delivery_fee_amount,
       o.origin, o.customer_id,
       cu.name as customer_name
     from public.sales_orders_operational o
     join public.customers_operational cu
       on cu.company_id=o.company_id and cu.id=o.customer_id
     where o.company_id=$1 and o.document_kind='encomenda'
       and o.deleted_at is null and o.status='entregue'
       and (o.delivered_at at time zone $4)::date
         between $2::date and $3::date
     order by o.delivered_at, o.created_at`,
    [ctx.companyId, from, to, timezone])).rows as any[];
  const result = [];
  for (const order of orders) {
    const sums = (await tx.query(
      `select c.system_key, coalesce(sum(p.amount),0) as total,
         bool_or(p.notes ilike '%custo incompleto%') as incomplete_note
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1
         and (p.sales_order_id=$2 or p.sales_order_payment_id in (
           select id from public.sales_order_payments_operational
           where company_id=$1 and sales_order_id=$2))
       group by c.system_key`,
      [ctx.companyId, order.id])).rows as any[];
    const by = new Map(sums.map((r) => [r.system_key, cents(r.total)]));
    const revenueCents = (by.get("venda_produtos") ?? 0)
      + (by.get("taxa_entrega") ?? 0);
    const cmvCents = by.get("cmv") ?? 0;
    const lossCents = by.get("perdas") ?? 0;
    const feeCents = by.get("taxas_pagamento") ?? 0;
    const delivery = (await tx.query(
      `select coalesce(sum(e.amount),0) as total
       from public.financial_entries e
       join public.financial_categories c
         on c.company_id=e.company_id and c.id=e.category_id
       where e.company_id=$1 and e.sales_order_id=$2
         and e.cancelled_at is null
         and c.system_key='custo_entrega'`,
      [ctx.companyId, order.id])).rows[0] as any;
    const deliveryCostCents = cents(delivery.total);
    const flags = (await tx.query(
      `select
         exists (select 1 from public.sales_order_items_operational i
           where i.company_id=$1 and i.sales_order_id=$2
             and i.deleted_at is null
             and i.stock_consumption_mode='sem_controle')
           as uncontrolled,
         exists (select 1 from public.sales_order_items_operational i
           where i.company_id=$1 and i.sales_order_id=$2
             and i.deleted_at is null
             and i.stock_consumption_mode <> 'sem_controle')
           as controlled,
         coalesce((select sum(qty_pending)
           from public.sales_order_stock_requirements
           where company_id=$1 and sales_order_id=$2
             and is_current),0) as pending_qty,
         exists (select 1 from public.financial_accrual_postings p
           join public.financial_categories c
             on c.company_id=p.company_id and c.id=p.category_id
           where p.company_id=$1 and p.sales_order_id=$2
             and c.system_key='cmv') as has_cmv_posting,
         exists (select 1 from public.financial_accrual_postings p
           where p.company_id=$1 and p.sales_order_id=$2
             and p.integration_role in
               ('receita_produtos','receita_entrega'))
           as has_revenue_posting`,
      [ctx.companyId, order.id])).rows[0] as any;
    const incompleteNote = sums.some((r) => r.incomplete_note);
    const costIncomplete = !!flags.uncontrolled
      || Number(flags.pending_qty) > 0
      || incompleteNote
      || (!!flags.controlled && !flags.has_cmv_posting);
    const marginCents = orderMarginCents({
      revenueCents, cmvCents, lossCents, feeCents,
      deliveryCostCents, costIncomplete,
    });
    result.push({
      orderId: order.id,
      // Origem da encomenda (Fase 9, etapa 4): relatórios por
      // origem reutilizam esta receita, sem segunda verdade.
      origin: order.origin,
      customerId: order.customer_id,
      label: order.order_number
        ? `Encomenda ${order.order_number}/${order.order_year}`
        : "Encomenda",
      customerName: order.customer_name,
      deliveredAt: iso(order.delivered_at),
      totalCents: cents(order.total_amount),
      revenueCents,
      productsRevenueCents: by.get("venda_produtos") ?? 0,
      deliveryFeeRevenueCents: by.get("taxa_entrega") ?? 0,
      cmvCents, lossCents, feeCents,
      deliveryCostCents,
      advanceCents: by.get("adiantamento_cliente") ?? 0,
      costIncomplete,
      revenuePostingMissing: !flags.has_revenue_posting,
      marginCents,
      marginLabel: costIncomplete
        ? "Custo incompleto — margem não calculada"
        : "Margem de contribuição",
    });
  }
  return result;
}

async function productMarginsTx(
  tx: Tx, ctx: Ctx, orders: any[],
) {
  if (!orders.length) return [];
  const byProduct = new Map<string, any>();
  for (const order of orders) {
    const items = (await tx.query(
      `select i.id, i.product_id, i.product_variant_id,
         i.name_snapshot, i.variant_name_snapshot,
         i.size_label_snapshot, i.quantity, i.net_amount
       from public.sales_order_items_operational i
       where i.company_id=$1 and i.sales_order_id=$2
         and i.deleted_at is null
       order by i.sort_order, i.created_at`,
      [ctx.companyId, order.orderId])).rows as any[];
    if (!items.length) continue;
    // Receita de produtos da encomenda (sem taxa de entrega),
    // rateada pelo valor líquido congelado do item.
    const itemWeights = items.map((i) => cents(i.net_amount ?? 0));
    const revenueShares = allocateByWeights(
      order.productsRevenueCents ?? order.revenueCents, itemWeights);
    const costTotal = order.cmvCents + order.lossCents
      + order.feeCents + order.deliveryCostCents;
    const costShares = allocateByWeights(costTotal, revenueShares);
    items.forEach((item, index) => {
      const key = item.product_variant_id ?? item.product_id
        ?? `nome:${item.name_snapshot}|${item.variant_name_snapshot ?? ""}`;
      const current = byProduct.get(key) ?? {
        productKey: key,
        productId: item.product_id,
        productVariantId: item.product_variant_id,
        name: item.name_snapshot,
        variantName: item.variant_name_snapshot,
        sizeLabel: item.size_label_snapshot,
        quantity: 0, ordersCount: 0,
        revenueCents: 0, costCents: 0,
        costIncomplete: false,
      };
      current.quantity += Number(item.quantity);
      current.ordersCount += 1;
      current.revenueCents += revenueShares[index];
      current.costCents += costShares[index];
      if (order.costIncomplete) current.costIncomplete = true;
      byProduct.set(key, current);
    });
  }
  return [...byProduct.values()]
    .map((p) => ({
      ...p,
      quantity: Math.round(p.quantity * 10000) / 10000,
      marginCents: p.costIncomplete
        ? null : p.revenueCents - p.costCents,
      marginLabel: p.costIncomplete
        ? "Custo incompleto — margem não calculada"
        : "Margem estimada (rateio pela receita do item)",
    }))
    .sort((a, b) => b.revenueCents - a.revenueCents);
}

async function reportTx(
  tx: Tx, ctx: Ctx, query: FinanceReportQuery, now: Date,
  readOnly = false,
) {
  const role = await roleOf(tx, ctx);
  requireFinancial(tx); // matriz: relatório/CSV financeiro só com liberação
  // IA (somente leitura) não cria categoria ao consultar; a
  // tela continua garantindo as categorias de sistema.
  if (!readOnly) await ensureCategoriesTx(tx, ctx);
  const timezone = await companyTimezoneTx(tx, ctx);
  const today = dateInTimezone(now, timezone);
  const period = resolvePeriod(query, today);
  const { from, to } = period;

  // Mês fechado: devolve a versão congelada, sem recalcular.
  if (period.isMonth) {
    const closing = (await tx.query(
      `select * from public.financial_period_closings
       where company_id=$1 and period_start=$2::date
         and period_end=$3::date and status='fechado'
       order by closed_at desc limit 1`,
      [ctx.companyId, from, to])).rows[0] as any;
    if (closing?.totals_snapshot?.report) {
      return {
        ...closing.totals_snapshot.report,
        role, frozen: true,
        closing: shapeClosing(closing),
      };
    }
  }

  const settlementRows = (await tx.query(
    `select s.direction, s.settlement_kind, s.amount,
       (s.settled_at at time zone $4)::date as day,
       s.account_id, a.name as account_name
     from public.financial_settlements s
     join public.financial_accounts_operational a
       on a.company_id=s.company_id and a.id=s.account_id
     where s.company_id=$1
       and (s.settled_at at time zone $4)::date
         between $2::date and $3::date
     order by s.settled_at, s.created_at`,
    [ctx.companyId, from, to, timezone])).rows as any[];
  const settlements: SettlementLike[] = settlementRows.map((r) => ({
    direction: r.direction,
    settlementKind: r.settlement_kind,
    amountCents: cents(r.amount),
  }));
  const cashTotals = summarizeCashFlow(settlements);
  const byDayMap = new Map<string, SettlementLike[]>();
  settlementRows.forEach((r, i) => {
    const day = dateStr(r.day)!;
    byDayMap.set(day, [...(byDayMap.get(day) ?? []), settlements[i]]);
  });
  const cashByDay = [...byDayMap.keys()].sort().map((day) => ({
    date: day, ...summarizeCashFlow(byDayMap.get(day)!),
  }));

  const accountRows = (await tx.query(
    `select a.id, a.name, a.kind, a.is_active, a.opening_balance,
       a.opening_date,
       coalesce(sum(case
         when (s.settled_at at time zone $4)::date < $2::date
         then case when s.direction='entrada'
           then s.amount else -s.amount end else 0 end),0)
         as before_net,
       coalesce(sum(case
         when (s.settled_at at time zone $4)::date
           between $2::date and $3::date
         then case when s.direction='entrada'
           then s.amount else -s.amount end else 0 end),0)
         as period_net,
       coalesce(sum(case
         when (s.settled_at at time zone $4)::date <= $3::date
         then case when s.direction='entrada'
           then s.amount else -s.amount end else 0 end),0)
         as until_net
     from public.financial_accounts_operational a
     left join public.financial_settlements s
       on s.company_id=a.company_id and s.account_id=a.id
     where a.company_id=$1
     group by a.id, a.name, a.kind, a.is_active,
       a.opening_balance, a.opening_date
     order by a.is_active desc, a.name`,
    [ctx.companyId, from, to, timezone])).rows as any[];
  const accounts = accountRows.map((r) => {
    const openingCents = cents(r.opening_balance);
    const openedInPeriod = dateStr(r.opening_date)! >= from
      && dateStr(r.opening_date)! <= to;
    const openedAfter = dateStr(r.opening_date)! > to;
    return {
      accountId: r.id, name: r.name, kind: r.kind,
      isActive: r.is_active,
      openingBalanceCents: openingCents,
      openingDate: dateStr(r.opening_date),
      balanceBeforeCents: openedInPeriod || openedAfter
        ? 0 : openingCents + cents(r.before_net),
      periodNetCents: cents(r.period_net),
      balanceAtPeriodEndCents: openedAfter
        ? 0 : openingCents + cents(r.until_net),
    };
  });
  const cashOpeningCents = accounts
    .reduce((a, x) => a + x.balanceBeforeCents, 0);
  const cashClosingCents = accounts
    .reduce((a, x) => a + x.balanceAtPeriodEndCents, 0);
  const openingBalancesInPeriodCents = accountRows
    .filter((r) => dateStr(r.opening_date)! >= from
      && dateStr(r.opening_date)! <= to)
    .reduce((a, r) => a + cents(r.opening_balance), 0);

  const lines = await competenceLinesTx(tx, ctx, from, to, timezone);
  const competence = summarizeCompetence(lines);

  const advanceRow = (await tx.query(
    `select
       coalesce((select sum(p.amount)
         from public.financial_accrual_postings p
         join public.financial_categories c
           on c.company_id=p.company_id and c.id=p.category_id
         where p.company_id=$1
           and c.system_key='adiantamento_cliente'
           and p.accrual_date <= $2::date),0) as posting_balance,
       coalesce((select sum(case when s.direction='entrada'
           then b.advance_amount else -b.advance_amount end)
         from public.financial_settlements s
         join public.financial_settlement_balances b
           on b.company_id=s.company_id and b.settlement_id=s.id
         where s.company_id=$1 and s.integration_role is null
           and s.settlement_kind='normal'
           and (s.settled_at at time zone $3)::date <= $2::date),0)
         as manual_advance`,
    [ctx.companyId, to, timezone])).rows[0] as any;
  const advanceBalanceCents = cents(advanceRow.posting_balance)
    + cents(advanceRow.manual_advance);

  const openAtEnd = (await tx.query(
    `select e.kind,
       coalesce(sum(e.amount - coalesce((
         select sum(case when s.settlement_kind='estorno'
             then -al.amount else al.amount end)
         from public.financial_settlement_allocations al
         join public.financial_settlements s
           on s.company_id=al.company_id and s.id=al.settlement_id
         where al.company_id=e.company_id and al.entry_id=e.id
           and (s.settled_at at time zone $3)::date <= $2::date
       ),0)),0) as open_total,
       count(*) as total_count
     from public.financial_entries e
     where e.company_id=$1 and e.accrual_date <= $2::date
       and (e.cancelled_at is null
         or (e.cancelled_at at time zone $3)::date > $2::date)
     group by e.kind`,
    [ctx.companyId, to, timezone])).rows as any[];
  const openAtPeriodEnd = {
    receivableCents: Math.max(0, cents(openAtEnd
      .find((r) => r.kind === "receber")?.open_total ?? 0)),
    payableCents: Math.max(0, cents(openAtEnd
      .find((r) => r.kind === "pagar")?.open_total ?? 0)),
  };

  // Previsto a partir de hoje (realizado atual + vencimentos).
  const balanceRow = (await tx.query(
    `select coalesce(sum(b.balance),0) as balance
     from public.financial_accounts_operational a
     join public.financial_account_balances b
       on b.company_id=a.company_id and b.account_id=a.id
     where a.company_id=$1 and a.is_active`,
    [ctx.companyId])).rows[0] as any;
  const currentBalanceCents = cents(balanceRow.balance);
  const openRows = (await tx.query(
    `select e.kind, e.due_date, b.open_amount, e.is_estimate
     from public.financial_entries e
     join public.financial_entry_balances b
       on b.company_id=e.company_id and b.entry_id=e.id
     where e.company_id=$1 and e.cancelled_at is null
       and b.open_amount > 0`,
    [ctx.companyId])).rows as any[];
  const forecast = forecastCashFlow({
    balanceCents: currentBalanceCents, today,
    entries: openRows.map((r) => ({
      kind: r.kind, dueDate: dateStr(r.due_date)!,
      openCents: cents(r.open_amount),
    })),
  });

  const orders = await orderMarginsTx(tx, ctx, from, to, timezone);
  const products = await productMarginsTx(tx, ctx, orders);

  const taxRow = (await tx.query(
    `select ps.version_number,
       coalesce(sum(i.rate_pct),0) as rate_pct,
       count(i.id) as items_count
     from public.pricing_settings ps
     left join public.pricing_setting_items i
       on i.company_id=ps.company_id
      and i.pricing_setting_id=ps.id
      and i.kind='imposto' and i.is_active
     where ps.company_id=$1 and ps.status='ativa'
     group by ps.version_number`,
    [ctx.companyId])).rows[0] as any;
  const taxEstimate = taxRow && Number(taxRow.items_count) > 0
    ? {
      label: "Estimativa de imposto da precificação "
        + "(não é apuração fiscal)",
      pricingVersion: taxRow.version_number,
      ratePct: Number(taxRow.rate_pct),
      baseCents: competence.faturamentoCents,
      estimatedCents: estimatedTaxCents(
        competence.faturamentoCents, String(taxRow.rate_pct)),
    }
    : null;

  const pendencyRow = (await tx.query(
    `select
       (select count(*) from public.sales_order_payments_operational p
         where p.company_id=$1
           and p.method in ('cartao_credito','cartao_debito')
           and p.kind in ('sinal','saldo','parcial')
           and app.sales_payment_fee(p.company_id, p.id) is null
           and (p.paid_at at time zone $4)::date
             between $2::date and $3::date) as card_fee_unknown,
       (select coalesce(sum(amount),0) from public.financial_entries
         where company_id=$1 and cancelled_at is null
           and is_estimate
           and accrual_date between $2::date and $3::date)
         as estimate_total,
       (select coalesce(sum(amount),0) from public.financial_entries
         where company_id=$1 and cancelled_at is null
           and category_id is null and integration_role is null
           and accrual_date between $2::date and $3::date)
         as unclassified_entries,
       (select count(*) from public.financial_entries
         where company_id=$1 and cancelled_at is null
           and integration_role is null
           and (sales_order_id is not null
             or goods_receipt_id is not null)
           and accrual_date between $2::date and $3::date)
         as linked_legacy_entries`,
    [ctx.companyId, from, to, timezone])).rows[0] as any;
  const unclassifiedCash = (await tx.query(
    `select coalesce(sum(case when s.direction='entrada'
         then s.amount - coalesce((
           select sum(al.amount)
           from public.financial_settlement_allocations al
           where al.company_id=s.company_id
             and al.settlement_id=s.id),0)
         else -(s.amount - coalesce((
           select sum(al.amount)
           from public.financial_settlement_allocations al
           where al.company_id=s.company_id
             and al.settlement_id=s.id),0)) end),0) as total
     from public.financial_settlements s
     where s.company_id=$1 and s.integration_role is null
       and s.settlement_kind='normal' and s.category_id is null
       and (s.settled_at at time zone $4)::date
         between $2::date and $3::date`,
    [ctx.companyId, from, to, timezone])).rows[0] as any;

  const closingRow = period.isMonth
    ? (await tx.query(
      `select * from public.financial_period_closings
       where company_id=$1 and period_start=$2::date
         and period_end=$3::date
       order by closed_at desc limit 1`,
      [ctx.companyId, from, to])).rows[0] as any
    : null;

  return {
    role, timezone, today,
    period: {
      month: period.month, from, to, isMonth: period.isMonth,
    },
    frozen: false,
    closing: closingRow ? shapeClosing(closingRow) : null,
    cash: {
      inflowCents: cashTotals.inflowCents,
      outflowCents: cashTotals.outflowCents,
      netCents: cashTotals.netCents,
      transferInCents: cashTotals.transferInCents,
      transferOutCents: cashTotals.transferOutCents,
      openingBalanceCents: cashOpeningCents,
      openingBalancesInPeriodCents,
      closingBalanceCents: cashClosingCents,
      currentBalanceCents,
      byDay: cashByDay,
      accounts,
    },
    competence: {
      ...competence,
      lines: lines.map((l) => ({
        kind: l.kind, systemKey: l.systemKey,
        categoryName: l.categoryName, amountCents: l.amountCents,
        amount: fromCents(l.amountCents),
      })),
      advanceBalanceCents,
    },
    result: {
      faturamentoCents: competence.faturamentoCents,
      recebimentosCents: cashTotals.inflowCents,
      pagamentosCents: cashTotals.outflowCents,
      custosCents: competence.custosCents,
      despesasCents: competence.despesasCents,
      lucroCents: competence.lucroCents,
      caixaLiquidoCents: cashTotals.netCents,
    },
    openAtPeriodEnd,
    forecast: {
      today, balanceCents: currentBalanceCents,
      overdueReceivableCents: forecast.overdueReceivableCents,
      overduePayableCents: forecast.overduePayableCents,
      dueTodayReceivableCents: forecast.dueTodayReceivableCents,
      dueTodayPayableCents: forecast.dueTodayPayableCents,
      buckets: forecast.buckets.slice(0, 92),
      note: "Previsto é vencimento de título aberto sobre o "
        + "saldo realizado atual; não é dinheiro em caixa.",
    },
    orders,
    ordersMarginCents: orders
      .filter((o) => o.marginCents !== null)
      .reduce((a, o) => a + (o.marginCents ?? 0), 0),
    ordersIncompleteCount: orders
      .filter((o) => o.costIncomplete).length,
    products,
    taxEstimate,
    pendencies: {
      cardFeeUnknown: Number(pendencyRow.card_fee_unknown),
      estimateEntriesCents: cents(pendencyRow.estimate_total),
      unclassifiedEntriesCents: cents(
        pendencyRow.unclassified_entries),
      unclassifiedCashCents: cents(unclassifiedCash.total),
      linkedLegacyEntries: Number(
        pendencyRow.linked_legacy_entries),
      ordersCostIncomplete: orders
        .filter((o) => o.costIncomplete).length,
      ordersRevenuePostingMissing: orders
        .filter((o) => o.revenuePostingMissing).length,
    },
    notes: [
      "Sinal sem entrega é adiantamento de cliente: fora do "
        + "faturamento e do lucro até a entrega.",
      "Margem da encomenda é margem de contribuição (antes das "
        + "despesas indiretas do período).",
      "Lucro por produto rateia CMV/perdas/taxas da encomenda "
        + "pela receita do item; custo incompleto não tem margem.",
      "Imposto exibido é estimativa da precificação, não "
        + "apuração fiscal.",
    ],
  };
}

export async function getFinanceReport(
  db: Database, ctx: Ctx, query: FinanceReportQuery = {},
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, (tx) =>
      reportTx(tx, ctx, query, nowOf(opts), opts?.readOnly));
  } catch (e) { mapFinanceDbError(e); }
}

export function financeReportCsvRows(report: any): CsvRow[] {
  const rows: CsvRow[] = [];
  const period = `${report.period.from} a ${report.period.to}`
    + (report.frozen ? " (versão congelada do fechamento)" : "");
  rows.push({ secao: "periodo", item: "Período", detalhe: period });
  rows.push({ secao: "periodo", item: "Fuso",
    detalhe: report.timezone });
  const cash = report.cash;
  rows.push(
    { secao: "caixa", item: "Saldo inicial do período",
      valorCents: cash.openingBalanceCents },
    { secao: "caixa", item: "Entradas realizadas (recebimentos)",
      valorCents: cash.inflowCents },
    { secao: "caixa", item: "Saídas realizadas (pagamentos)",
      valorCents: cash.outflowCents },
    { secao: "caixa", item: "Caixa líquido do período",
      valorCents: cash.netCents },
    { secao: "caixa", item: "Transferências entre contas (neutras)",
      detalhe: "entrada/saída",
      valorCents: cash.transferInCents },
    { secao: "caixa", item: "Saldo no fim do período",
      valorCents: cash.closingBalanceCents },
  );
  for (const day of cash.byDay ?? []) {
    rows.push({ secao: "caixa_dia", item: day.date,
      detalhe: `entradas ${day.inflowCents} centavos; `
        + `saídas ${day.outflowCents} centavos`,
      valorCents: day.netCents });
  }
  for (const account of cash.accounts ?? []) {
    rows.push({ secao: "caixa_conta", item: account.name,
      detalhe: "saldo no fim do período",
      valorCents: account.balanceAtPeriodEndCents });
  }
  const comp = report.competence;
  rows.push(
    { secao: "competencia", item: "Faturamento",
      valorCents: comp.faturamentoCents },
    { secao: "competencia", item: "Outras receitas",
      valorCents: comp.outrasReceitasCents },
    { secao: "competencia", item: "Custos",
      valorCents: comp.custosCents },
    { secao: "competencia", item: "CMV",
      valorCents: comp.cmvCents },
    { secao: "competencia", item: "Perdas",
      valorCents: comp.perdasCents },
    { secao: "competencia", item: "Despesas",
      valorCents: comp.despesasCents },
    { secao: "competencia", item: "Lucro do período",
      valorCents: comp.lucroCents },
    { secao: "competencia",
      item: "Adiantamento de cliente (saldo, passivo)",
      valorCents: comp.advanceBalanceCents },
  );
  for (const line of comp.lines ?? []) {
    rows.push({ secao: "competencia_categoria",
      item: line.categoryName, detalhe: line.kind,
      valorCents: line.amountCents });
  }
  rows.push(
    { secao: "previsto", item: "A receber atrasado",
      valorCents: report.forecast.overdueReceivableCents },
    { secao: "previsto", item: "A pagar atrasado",
      valorCents: report.forecast.overduePayableCents },
    { secao: "previsto", item: "A receber aberto no fim do período",
      valorCents: report.openAtPeriodEnd.receivableCents },
    { secao: "previsto", item: "A pagar aberto no fim do período",
      valorCents: report.openAtPeriodEnd.payableCents },
  );
  for (const bucket of report.forecast.buckets ?? []) {
    rows.push({ secao: "previsto_vencimento", item: bucket.date,
      detalhe: "saldo projetado",
      valorCents: bucket.projectedBalanceCents });
  }
  for (const order of report.orders ?? []) {
    rows.push({ secao: "encomenda", item: order.label,
      detalhe: `${order.customerName}; receita `
        + `${order.revenueCents} centavos; CMV ${order.cmvCents}; `
        + `perdas ${order.lossCents}; taxas ${order.feeCents}; `
        + order.marginLabel,
      valorCents: order.marginCents });
  }
  for (const product of report.products ?? []) {
    rows.push({ secao: "produto",
      item: [product.name, product.variantName]
        .filter(Boolean).join(" — "),
      detalhe: product.marginLabel,
      valorCents: product.marginCents,
      quantidade: product.quantity });
  }
  if (report.taxEstimate) {
    rows.push({ secao: "estimativa",
      item: report.taxEstimate.label,
      detalhe: `${report.taxEstimate.ratePct}% sobre o faturamento`,
      valorCents: report.taxEstimate.estimatedCents });
  }
  return rows;
}

export async function getFinanceReportCsv(
  db: Database, ctx: Ctx, query: FinanceReportQuery = {},
  opts?: FinanceOpts,
) {
  const report = await getFinanceReport(db, ctx, query, opts);
  return {
    report,
    csv: buildReportCsv(financeReportCsvRows(report)),
    fileName: `financeiro-${report!.period.month}.csv`,
  };
}

// ------------------------------------------------------------ fechamento
function shapeClosing(r: any) {
  return {
    id: r.id,
    periodStart: dateStr(r.period_start),
    periodEnd: dateStr(r.period_end),
    month: monthOfDate(dateStr(r.period_start)!),
    status: r.status,
    timezone: r.timezone ?? "America/Recife",
    closeReason: r.close_reason ?? null,
    closedBy: r.closed_by,
    closedAt: iso(r.closed_at),
    reopenedBy: r.reopened_by,
    reopenedAt: iso(r.reopened_at),
    reopenReason: r.reopen_reason,
    balancesSnapshot: r.balances_snapshot ?? {},
    totalsSnapshot: r.totals_snapshot ?? {},
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listFinancePeriodClosings(
  db: Database, ctx: Ctx,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: fechamento/saldos só com liberação
      const timezone = await companyTimezoneTx(tx, ctx);
      const rows = (await tx.query(
        `select * from public.financial_period_closings
         where company_id=$1 order by period_start desc, closed_at desc
         limit 60`, [ctx.companyId])).rows as any[];
      return {
        role, timezone,
        items: rows.map((r) => {
          const shaped = shapeClosing(r);
          // Lista não carrega o relatório inteiro congelado.
          return { ...shaped, totalsSnapshot: undefined,
            balancesSnapshot: shaped.balancesSnapshot };
        }),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function closeFinancePeriod(
  db: Database, ctx: Ctx, input: FinanceClosePeriodInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const now = nowOf(opts);
      const timezone = await companyTimezoneTx(tx, ctx);
      const today = dateInTimezone(now, timezone);
      let range;
      try { range = monthRange(input.month); } catch (e) {
        if (e instanceof FinanceError) {
          throw new ApiError(400, e.code, e.message);
        }
        throw e;
      }
      if (range.from > today) {
        throw new ApiError(400, "periodo_futuro",
          "Não fecha mês futuro: feche mês corrente ou passado.");
      }
      const hash = payloadHash({
        month: input.month, reason: input.reason ?? null,
      });
      const existing = (await tx.query(
        `select * from public.financial_period_closings
         where company_id=$1 and idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return { closing: shapeClosing(existing), replayed: true };
      }
      const active = (await tx.query(
        `select id from public.financial_period_closings
         where company_id=$1 and period_start=$2::date
           and status='fechado'`,
        [ctx.companyId, range.from])).rows[0] as any;
      if (active) {
        throw new ApiError(409, "periodo_ja_fechado",
          "Período já fechado: reabra (owner, com motivo) "
          + "para fechar de novo.");
      }
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1,0))`,
        [`finance-close:${ctx.companyId}:${input.month}`]);
      const report = await reportTx(
        tx, ctx, { month: input.month }, now);
      const balancesSnapshot = {
        timezone,
        accounts: report.cash.accounts,
        openingBalanceCents: report.cash.openingBalanceCents,
        closingBalanceCents: report.cash.closingBalanceCents,
        openAtPeriodEnd: report.openAtPeriodEnd,
        advanceBalanceCents: report.competence.advanceBalanceCents,
      };
      const totalsSnapshot = {
        version: 1,
        frozenAt: now.toISOString(),
        report: { ...report, role: undefined, frozen: true },
      };
      const row = (await tx.query(
        `insert into public.financial_period_closings(
           company_id, period_start, period_end, status,
           balances_snapshot, totals_snapshot, closed_by, closed_at,
           idempotency_key, payload_hash, close_reason, timezone)
         values ($1,$2::date,$3::date,'fechado',$4::jsonb,$5::jsonb,
           $6,$7,$8,$9,$10,$11)
         returning *`,
        [ctx.companyId, range.from, range.to,
          JSON.stringify(balancesSnapshot),
          JSON.stringify(totalsSnapshot),
          ctx.userId, now.toISOString(), input.idempotencyKey,
          hash, input.reason ?? null, timezone])).rows[0] as any;
      await audit(tx, ctx, "finance_period_close",
        "financial_period_closings", row.id, {
          month: input.month, timezone,
          lucroCents: report.competence.lucroCents,
          caixaLiquidoCents: report.cash.netCents,
          closingBalanceCents: report.cash.closingBalanceCents,
          reason: input.reason ?? null,
        });
      return { closing: shapeClosing(row), replayed: false };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function reopenFinancePeriod(
  db: Database, ctx: Ctx, id: string,
  input: FinanceReopenPeriodInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      if (role !== "owner") {
        throw new ApiError(403, "requer_proprietario",
          "Reabrir período é só do owner, com motivo.");
      }
      const current = (await tx.query(
        `select * from public.financial_period_closings
         where company_id=$1 and id=$2`,
        [ctx.companyId, id])).rows[0] as any;
      if (!current) throw new ApiError(404, "nao_encontrado");
      if (current.status !== "fechado") {
        throw new ApiError(409, "transicao_invalida",
          "Só período fechado reabre.");
      }
      const now = nowOf(opts);
      const row = (await tx.query(
        `update public.financial_period_closings
         set status='reaberto', reopened_by=$3, reopened_at=$4,
           reopen_reason=$5
         where company_id=$1 and id=$2 and status='fechado'
         returning *`,
        [ctx.companyId, id, ctx.userId, now.toISOString(),
          input.reason.trim()])).rows[0] as any;
      if (!row) {
        throw new ApiError(409, "transicao_invalida",
          "Período já reaberto.");
      }
      await audit(tx, ctx, "finance_period_reopen",
        "financial_period_closings", id, {
          month: monthOfDate(dateStr(current.period_start)!),
          reason: input.reason.trim(),
        });
      return { closing: shapeClosing(row) };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Correção de erro de período fechado: estorno da baixa datado no
 * período aberto, referenciando a original, mais posting de
 * competência inverso (no período aberto) para os títulos cuja
 * competência é do mês fechado. O mês fechado não muda; o aberto
 * mostra a correção. Baixa espelhada corrige na origem.
 */
export async function correctFinanceSettlement(
  db: Database, ctx: Ctx, input: FinanceCorrectionInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const now = nowOf(opts);
      const timezone = await companyTimezoneTx(tx, ctx);
      const original = await settlementTx(tx, ctx, input.settlementId);
      if (!original) throw new ApiError(404, "nao_encontrado");
      if (original.settlementKind === "estorno") {
        throw new ApiError(409, "estorno_de_estorno",
          "Estorno não se estorna: lance uma nova baixa.");
      }
      if (original.settlementKind === "transferencia") {
        throw new ApiError(409, "correcao_transferencia",
          "Transferência corrige estornando o par na aba de baixas.");
      }
      if (original.integrationRole) {
        throw new ApiError(409, "lancamento_espelhado",
          "Baixa espelhada corrige na origem (encomenda/compra), "
          + "nunca no financeiro.");
      }
      const settledAt = input.settledAt
        ? new Date(input.settledAt) : now;
      const correctionDate = dateInTimezone(settledAt, timezone);
      const locked = (await tx.query(
        `select app.financial_period_locked($1,$2::date) as locked`,
        [ctx.companyId, correctionDate])).rows[0] as any;
      if (locked?.locked) {
        throw new ApiError(409, "periodo_fechado",
          "Correção precisa de data em período aberto.");
      }
      const hash = payloadHash({
        correctionOfId: input.settlementId,
        amountCents: input.amount !== undefined
          ? centsOf(input.amount) : null,
        reason: input.reason.trim(),
        settledAt: input.settledAt ?? null,
      });
      const existing = (await tx.query(
        `select id, payload_hash from public.financial_settlements
         where company_id=$1 and idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return {
          settlement: await settlementTx(tx, ctx, existing.id),
          postingsCreated: 0, replayed: true,
        };
      }
      const remaining = reversalRemainingCents(
        original.amountCents, original.reversedCents ?? 0);
      const amountCents = input.amount !== undefined
        ? centsOf(input.amount) : remaining;
      if (amountCents <= 0 || amountCents > remaining) {
        throw new ApiError(409, "estorno_maior_que_original",
          "Correção maior que o restante da baixa original.");
      }
      const reversal = await insertReversalTx(tx, ctx, {
        original, amountCents, reason: input.reason.trim(),
        settledAt, idempotencyKey: input.idempotencyKey, hash,
      });
      // Posting inverso só para título cuja competência está em
      // período fechado; título de período aberto continua devido
      // e a competência dele não muda com o estorno do caixa.
      const mirrored = (await tx.query(
        `select al.entry_id, al.amount, e.accrual_date,
           e.category_id, c.kind as category_kind,
           app.financial_period_locked($1, e.accrual_date)
             as accrual_locked
         from public.financial_settlement_allocations al
         join public.financial_entries e
           on e.company_id=al.company_id and e.id=al.entry_id
         left join public.financial_categories c
           on c.company_id=e.company_id and c.id=e.category_id
         where al.company_id=$1 and al.settlement_id=$2`,
        [ctx.companyId, reversal.id])).rows as any[];
      let postingsCreated = 0;
      for (const row of mirrored) {
        if (!row.accrual_locked || !row.category_id
          || !["receita", "custo", "despesa"]
            .includes(row.category_kind)) continue;
        await tx.query(
          `insert into public.financial_accrual_postings(
             company_id, category_id, accrual_date, amount,
             description, origin, integration_role,
             financial_entry_id, financial_settlement_id, notes,
             idempotency_key, payload_hash, created_by)
           values ($1,$2,$3::date,$4,$5,'manual','estorno',$6,$7,$8,
             $9,$10,$11)
           on conflict (company_id, idempotency_key) do nothing`,
          [ctx.companyId, row.category_id, correctionDate,
            centsToNumeric(-cents(row.amount)),
            `Correção de período fechado: ${input.reason.trim()}`
              .slice(0, 200),
            row.entry_id, reversal.id,
            `Estorno da baixa ${original.id} (competência `
              + `${dateStr(row.accrual_date)} em período fechado); `
              + "correção datada no período aberto.",
            `correcao:${input.idempotencyKey}:titulo:${row.entry_id}`
              .slice(0, 240),
            payloadHash({
              correctionOfId: original.id,
              entryId: row.entry_id,
              amountCents: cents(row.amount),
            }),
            ctx.userId]);
        postingsCreated += 1;
      }
      await audit(tx, ctx, "finance_period_correction",
        "financial_settlements", reversal.id, {
          correctionOfId: original.id, amountCents,
          correctionDate, postingsCreated,
          reason: input.reason.trim(),
        });
      return {
        settlement: await settlementTx(tx, ctx, reversal.id),
        postingsCreated, replayed: false,
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}
