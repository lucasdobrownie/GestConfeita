/**
 * Integrações financeiras sem duplicidade (Fase 7, etapa 2; plano
 * fase7 §3.1–§3.2, §4 etapa 2).
 *
 * Cada fato operacional (confirmar/entregar/cancelar encomenda,
 * pagamento da Fase 5, recebimento/estorno de compra, perda de
 * estoque/produção) integra por um financial_integration_events com
 * chave única por fonte: retry e backfill repetido devolvem o que já
 * existe, nunca duplicam título/baixa/posting. Reversão tem evento
 * próprio ligado ao original. Tudo roda na MESMA transação do fato
 * operacional (ganchos nos repositórios de origem), sem tocar nos
 * lançamentos operacionais originais.
 *
 * Conta das baixas espelhadas (regra documentada na migração 025):
 * conta marcada padrão; sem marca, primeira conta ativa não-sistema;
 * sem conta ativa, conta de sistema "A definir (integrações)" com
 * saldo inicial zero. Cartão prefere conta maquininha ativa quando
 * existe (o líquido fica a receber dela até a transferência manual
 * do repasse); sem maquininha, cai na regra geral. Nenhum saldo é
 * inventado e nenhuma taxa é presumida: taxa de cartão só existe se
 * informada no pagamento (fee_amount).
 *
 * Competência mora em financial_accrual_postings: sinal é
 * adiantamento até a entrega; entrega reconhece receita e CMV;
 * compra recebida é título contra estoque; perda é custo uma vez.
 *
 * Etapa 3: título espelhado parcelado continua espelhado — as
 * parcelas herdam o vínculo da fonte e pagamento, cancelamento,
 * entrega e estorno de recebimento operam sobre o conjunto
 * (título de origem reduzido/cancelado + parcelas vigentes), sem
 * duplicar título nem perder alocação/adiantamento.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { Dec } from "@/lib/domain/decimal";
import { centsToNumeric, fromCents, toCents }
  from "@/lib/domain/sales-totals";
import {
  advanceConversionCents, cardNetCents, cmvFromConsumptionCents,
  productionLossTargetCents, recifeDate, roundedCents,
  splitOrderRevenue,
} from "@/lib/domain/finance-integrations";
import { ApiError } from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  readSource, requireFinancial,
} from "@/lib/repositories/permissions";

export interface FinanceIntegrationOpts { now?: Date }
const nowOf = (opts?: FinanceIntegrationOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined ? null
  : v instanceof Date ? v.toISOString() : String(v));
const dateOnly = (v: any) => (v === null || v === undefined ? null
  : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10));
const dec = (v: unknown) => Dec.from(String(v ?? 0));

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) =>
    `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
const payloadHash = (value: unknown) =>
  createHash("sha256").update(stableStringify(value)).digest("hex");
const shortHash = (value: unknown) => payloadHash(value).slice(0, 32);

// ------------------------------------------------------------ primitivas
async function ensureCategoriesTx(tx: Tx, ctx: Ctx) {
  await tx.query(
    `select app.ensure_financial_system_categories($1)`,
    [ctx.companyId]);
}

async function categoryIdTx(tx: Tx, ctx: Ctx, systemKey: string) {
  await ensureCategoriesTx(tx, ctx);
  const row = (await tx.query(
    `select id from public.financial_categories
     where company_id=$1 and system_key=$2`,
    [ctx.companyId, systemKey])).rows[0] as any;
  if (!row) {
    throw new ApiError(500, "categoria_sistema_ausente",
      `Categoria do sistema ${systemKey} não encontrada.`);
  }
  return row.id as string;
}

/** Conta da baixa espelhada (regra no cabeçalho/migração 025). */
export async function integrationAccountTx(
  tx: Tx, ctx: Ctx, method?: string | null,
): Promise<{ id: string; name: string; isSystem: boolean }> {
  if (method === "cartao_credito" || method === "cartao_debito") {
    const maquininha = (await tx.query(
      `select id, name, is_system from public.financial_accounts_operational
       where company_id=$1 and is_active and kind='maquininha'
       order by is_default desc, created_at, id limit 1`,
      [ctx.companyId])).rows[0] as any;
    if (maquininha) {
      return { id: maquininha.id, name: maquininha.name,
        isSystem: maquininha.is_system };
    }
  }
  const row = (await tx.query(
    `select app.ensure_financial_integration_account($1) as id`,
    [ctx.companyId])).rows[0] as any;
  const account = (await tx.query(
    `select id, name, is_system from public.financial_accounts_operational
     where company_id=$1 and id=$2`,
    [ctx.companyId, row.id])).rows[0] as any;
  return { id: account.id, name: account.name,
    isSystem: account.is_system };
}

interface EventClaim {
  id: string;
  status: string;
  replayed: boolean;
  financialEntryId: string | null;
  financialSettlementId: string | null;
}

/**
 * Reivindica o evento-fonte. Processado/ignorado devolve replayed
 * (retry/backfill não duplica); pendente/erro pode reprocessar.
 * Payload divergente com a mesma chave não reescreve o original:
 * a chave é a identidade da fonte e o ajuste tem evento próprio.
 */
async function claimEventTx(tx: Tx, ctx: Ctx, input: {
  sourceType: string;
  eventType: string;
  eventKey: string;
  payload: Record<string, unknown>;
  salesOrderId?: string | null;
  salesOrderPaymentId?: string | null;
  purchaseOrderId?: string | null;
  goodsReceiptId?: string | null;
  stockOperationId?: string | null;
  productionOrderId?: string | null;
  reversalOfEventId?: string | null;
}): Promise<EventClaim> {
  const inserted = (await tx.query(
    `insert into public.financial_integration_events(
       company_id, source_type, event_type, event_key, payload_hash,
       payload, status, reversal_of_event_id, sales_order_id,
       sales_order_payment_id, purchase_order_id, goods_receipt_id,
       stock_operation_id, production_order_id, created_by)
     values ($1,$2,$3,$4,$5,$6::jsonb,'pendente',$7,$8,$9,$10,$11,
       $12,$13,$14)
     on conflict (company_id, event_key) do nothing
     returning id, status, financial_entry_id,
       financial_settlement_id`,
    [ctx.companyId, input.sourceType, input.eventType, input.eventKey,
      payloadHash(input.payload), JSON.stringify(input.payload),
      input.reversalOfEventId ?? null, input.salesOrderId ?? null,
      input.salesOrderPaymentId ?? null,
      input.purchaseOrderId ?? null, input.goodsReceiptId ?? null,
      input.stockOperationId ?? null,
      input.productionOrderId ?? null, ctx.userId])).rows[0] as any;
  if (inserted) {
    return { id: inserted.id, status: inserted.status,
      replayed: false,
      financialEntryId: inserted.financial_entry_id,
      financialSettlementId: inserted.financial_settlement_id };
  }
  const existing = (await tx.query(
    `select id, status, financial_entry_id, financial_settlement_id
     from public.financial_integration_events
     where company_id=$1 and event_key=$2 for update`,
    [ctx.companyId, input.eventKey])).rows[0] as any;
  return { id: existing.id, status: existing.status,
    replayed: ["processado", "ignorado"].includes(existing.status),
    financialEntryId: existing.financial_entry_id,
    financialSettlementId: existing.financial_settlement_id };
}

async function finishEventTx(tx: Tx, ctx: Ctx, eventId: string,
  result: {
    status?: "processado" | "ignorado";
    entryId?: string | null;
    settlementId?: string | null;
    errorMessage?: string | null;
    now: Date;
  }) {
  await tx.query(
    `update public.financial_integration_events
     set status=$3, error_message=$4,
       financial_entry_id=coalesce($5, financial_entry_id),
       financial_settlement_id=coalesce($6, financial_settlement_id),
       processed_at=$7
     where company_id=$1 and id=$2`,
    [ctx.companyId, eventId, result.status ?? "processado",
      result.errorMessage ?? null, result.entryId ?? null,
      result.settlementId ?? null, result.now.toISOString()]);
}

async function eventIdByKeyTx(tx: Tx, ctx: Ctx, eventKey: string) {
  const row = (await tx.query(
    `select id from public.financial_integration_events
     where company_id=$1 and event_key=$2`,
    [ctx.companyId, eventKey])).rows[0] as any;
  return row?.id ?? null;
}

interface EntryInput {
  kind: "receber" | "pagar";
  description: string;
  categoryKey: string;
  customerId?: string | null;
  supplierId?: string | null;
  accrualDate: string;
  dueDate: string;
  amountCents: number;
  origin: string;
  integrationRole: string | null;
  salesOrderId?: string | null;
  salesOrderPaymentId?: string | null;
  purchaseOrderId?: string | null;
  goodsReceiptId?: string | null;
  stockOperationId?: string | null;
  productionOrderId?: string | null;
  notes?: string | null;
  idempotencyKey: string;
}

async function insertEntryTx(tx: Tx, ctx: Ctx, input: EntryInput) {
  const categoryId = await categoryIdTx(tx, ctx, input.categoryKey);
  const hash = payloadHash({ ...input, categoryId });
  const existing = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) return { id: existing.id as string, created: false };
  const row = (await tx.query(
    `insert into public.financial_entries(
       company_id, kind, description, category_id, customer_id,
       supplier_id, accrual_date, due_date, amount, origin,
       integration_role, sales_order_id, sales_order_payment_id,
       purchase_order_id, goods_receipt_id, stock_operation_id,
       production_order_id, notes, idempotency_key, payload_hash,
       created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
       $17,$18,$19,$20,$21)
     returning id`,
    [ctx.companyId, input.kind, input.description.slice(0, 200),
      categoryId, input.customerId ?? null, input.supplierId ?? null,
      input.accrualDate, input.dueDate,
      centsToNumeric(input.amountCents), input.origin,
      input.integrationRole, input.salesOrderId ?? null,
      input.salesOrderPaymentId ?? null,
      input.purchaseOrderId ?? null, input.goodsReceiptId ?? null,
      input.stockOperationId ?? null,
      input.productionOrderId ?? null, input.notes ?? null,
      input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
  return { id: row.id as string, created: true };
}

interface SettlementInput {
  accountId: string;
  direction: "entrada" | "saida";
  settlementKind?: "normal" | "estorno";
  amountCents: number;
  settledAt: Date;
  method: string;
  description: string;
  categoryKey?: string | null;
  customerId?: string | null;
  supplierId?: string | null;
  externalReference?: string | null;
  proofAttachmentId?: string | null;
  reversalOfId?: string | null;
  reversalReason?: string | null;
  integrationRole: string;
  salesOrderId?: string | null;
  salesOrderPaymentId?: string | null;
  goodsReceiptId?: string | null;
  notes?: string | null;
  idempotencyKey: string;
}

async function insertSettlementTx(
  tx: Tx, ctx: Ctx, input: SettlementInput,
) {
  const categoryId = input.categoryKey
    ? await categoryIdTx(tx, ctx, input.categoryKey) : null;
  const hash = payloadHash({
    ...input, categoryId,
    settledAt: input.settledAt.toISOString(),
  });
  const existing = (await tx.query(
    `select id from public.financial_settlements
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) return { id: existing.id as string, created: false };
  const row = (await tx.query(
    `insert into public.financial_settlements(
       company_id, account_id, direction, settlement_kind, amount,
       settled_at, method, description, category_id, customer_id,
       supplier_id, external_reference, proof_attachment_id,
       reversal_of_id, reversal_reason, integration_role,
       sales_order_id, sales_order_payment_id, goods_receipt_id,
       notes, idempotency_key, payload_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
       $17,$18,$19,$20,$21,$22,$23)
     returning id`,
    [ctx.companyId, input.accountId, input.direction,
      input.settlementKind ?? "normal",
      centsToNumeric(input.amountCents),
      input.settledAt.toISOString(), input.method,
      input.description.slice(0, 200), categoryId,
      input.customerId ?? null, input.supplierId ?? null,
      input.externalReference ?? null,
      input.proofAttachmentId ?? null, input.reversalOfId ?? null,
      input.reversalReason ?? null, input.integrationRole,
      input.salesOrderId ?? null, input.salesOrderPaymentId ?? null,
      input.goodsReceiptId ?? null, input.notes ?? null,
      input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
  return { id: row.id as string, created: true };
}

async function allocateTx(tx: Tx, ctx: Ctx,
  settlementId: string, entryId: string, amountCents: number) {
  if (amountCents <= 0) return false;
  const existing = (await tx.query(
    `select id from public.financial_settlement_allocations
     where company_id=$1 and settlement_id=$2 and entry_id=$3`,
    [ctx.companyId, settlementId, entryId])).rows[0] as any;
  if (existing) return false;
  await tx.query(
    `insert into public.financial_settlement_allocations(
       company_id, settlement_id, entry_id, amount, created_by)
     values ($1,$2,$3,$4,$5)`,
    [ctx.companyId, settlementId, entryId,
      centsToNumeric(amountCents), ctx.userId]);
  return true;
}

interface PostingInput {
  categoryKey: string;
  accrualDate: string;
  amountCents: number;
  description: string;
  origin: string;
  integrationRole: string;
  integrationBucket?: string | null;
  customerId?: string | null;
  supplierId?: string | null;
  salesOrderId?: string | null;
  salesOrderPaymentId?: string | null;
  purchaseOrderId?: string | null;
  goodsReceiptId?: string | null;
  stockOperationId?: string | null;
  productionOrderId?: string | null;
  financialEntryId?: string | null;
  financialSettlementId?: string | null;
  integrationEventId?: string | null;
  reversalOfId?: string | null;
  notes?: string | null;
  idempotencyKey: string;
}

async function insertPostingTx(tx: Tx, ctx: Ctx, input: PostingInput) {
  if (input.amountCents === 0) return { id: null, created: false };
  const categoryId = await categoryIdTx(tx, ctx, input.categoryKey);
  const hash = payloadHash({ ...input, categoryId });
  const existing = (await tx.query(
    `select id from public.financial_accrual_postings
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) return { id: existing.id as string, created: false };
  const row = (await tx.query(
    `insert into public.financial_accrual_postings(
       company_id, category_id, accrual_date, amount, description,
       origin, integration_role, integration_bucket, customer_id,
       supplier_id, sales_order_id, sales_order_payment_id,
       purchase_order_id, goods_receipt_id, stock_operation_id,
       production_order_id, financial_entry_id,
       financial_settlement_id, integration_event_id,
       reversal_of_id, notes, idempotency_key, payload_hash,
       created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
       $17,$18,$19,$20,$21,$22,$23,$24)
     returning id`,
    [ctx.companyId, categoryId, input.accrualDate,
      centsToNumeric(input.amountCents),
      input.description.slice(0, 200), input.origin,
      input.integrationRole, input.integrationBucket ?? null,
      input.customerId ?? null, input.supplierId ?? null,
      input.salesOrderId ?? null, input.salesOrderPaymentId ?? null,
      input.purchaseOrderId ?? null, input.goodsReceiptId ?? null,
      input.stockOperationId ?? null,
      input.productionOrderId ?? null,
      input.financialEntryId ?? null,
      input.financialSettlementId ?? null,
      input.integrationEventId ?? null, input.reversalOfId ?? null,
      input.notes ?? null, input.idempotencyKey, hash,
      ctx.userId])).rows[0] as any;
  return { id: row.id as string, created: true };
}

async function entryBalanceTx(tx: Tx, ctx: Ctx, entryId: string) {
  // GestConfeita 2.7 (046): loja não lê financial_entry_balances;
  // o saldo é a mesma conta da view sobre alocações/baixas
  // escopadas por RLS. Interno segue pela view.
  const allocated = `(select coalesce(sum(case
      when st.settlement_kind='estorno' then -al.amount
      else al.amount end), 0)
    from public.financial_settlement_allocations al
    join public.financial_settlements st
      on st.company_id=al.company_id and st.id=al.settlement_id
    where al.company_id=e.company_id and al.entry_id=e.id)`;
  const row = (await tx.query(ctx.actorKind === "loja"
    ? `select e.*, ${allocated} as allocated_amount,
         case when e.cancelled_at is not null then 0
              else e.amount - ${allocated} end as open_amount,
         case when e.cancelled_at is not null then 'cancelado'
              when ${allocated} >= e.amount then 'baixado'
              when ${allocated} > 0 then 'parcial'
              else 'aberto' end as derived_status
       from public.financial_entries e
       where e.company_id=$1 and e.id=$2`
    : `select e.*, b.allocated_amount, b.open_amount, b.derived_status
     from public.financial_entries e
     join public.financial_entry_balances b
       on b.company_id=e.company_id and b.entry_id=e.id
     where e.company_id=$1 and e.id=$2`,
    [ctx.companyId, entryId])).rows[0] as any;
  if (!row) return null;
  return {
    ...row,
    amountCents: toCents(String(row.amount)),
    allocatedCents: toCents(String(row.allocated_amount)),
    openCents: toCents(String(row.open_amount)),
  };
}

const orderLabel = (o: any) => o.order_number
  ? `Encomenda ${o.order_number}/${o.order_year}`
  : "Encomenda";

async function orderRowTx(tx: Tx, ctx: Ctx, orderId: string) {
  return (await tx.query(
    `select o.*, c.name as customer_name
     from ${readSource(ctx, "sales_orders")} o
     join ${readSource(ctx, "customers")} c
       on c.company_id=o.company_id and c.id=o.customer_id
     where o.company_id=$1 and o.id=$2`,
    [ctx.companyId, orderId])).rows[0] as any;
}

async function mainOrderEntryTx(tx: Tx, ctx: Ctx, orderId: string) {
  const row = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and sales_order_id=$2
       and integration_role='encomenda_titulo'`,
    [ctx.companyId, orderId])).rows[0] as any;
  return row ? entryBalanceTx(tx, ctx, row.id) : null;
}

/**
 * Títulos a receber vigentes da encomenda: título principal (se não
 * cancelado no parcelamento) + parcelas, em ordem de vencimento.
 */
async function orderReceivableEntriesTx(
  tx: Tx, ctx: Ctx, orderId: string,
) {
  const rows = (await tx.query(
    `select e.id from public.financial_entries e
     where e.company_id=$1 and e.sales_order_id=$2
       and e.kind='receber' and e.cancelled_at is null
       and (e.integration_role='encomenda_titulo'
         or e.installment_group_id is not null)
     order by e.due_date, e.installment_number nulls first,
       e.created_at`,
    [ctx.companyId, orderId])).rows as any[];
  const entries = [];
  for (const row of rows) {
    const entry = await entryBalanceTx(tx, ctx, row.id);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Aloca valor às parcelas/título abertos, vencimento mais antigo. */
async function allocateAcrossEntriesTx(
  tx: Tx, ctx: Ctx, settlementId: string,
  entries: any[], amountCents: number,
): Promise<{ allocatedCents: number; entryId: string | null }> {
  let remaining = amountCents;
  let firstEntryId: string | null = null;
  for (const entry of entries) {
    if (remaining <= 0) break;
    if (entry.cancelled_at || entry.openCents <= 0) continue;
    const amount = Math.min(remaining, entry.openCents);
    if (await allocateTx(tx, ctx, settlementId, entry.id, amount)) {
      remaining -= amount;
      firstEntryId ??= entry.id;
    }
  }
  return { allocatedCents: amountCents - remaining,
    entryId: firstEntryId };
}

/** Marca grupos ativos das parcelas como cancelados (fonte caiu). */
async function cancelInstallmentGroupsTx(
  tx: Tx, ctx: Ctx, entryIds: string[], reason: string, now: Date,
) {
  if (!entryIds.length) return;
  await tx.query(
    `update public.financial_installment_groups g
     set status='cancelado', status_reason=$3,
       status_changed_at=$4, status_changed_by=$5
     where g.company_id=$1 and g.status='ativo'
       and exists (select 1 from public.financial_entries e
         where e.company_id=g.company_id
           and e.installment_group_id=g.id
           and e.id = any($2::uuid[]))`,
    [ctx.companyId, entryIds, reason, now.toISOString(), ctx.userId]);
}

/** Saldo de adiantamento da encomenda pelos postings (passivo). */
async function advanceBalanceTx(tx: Tx, ctx: Ctx, orderId: string) {
  const row = (await tx.query(
    `select coalesce(sum(p.amount),0) as total
     from public.financial_accrual_postings p
     join public.financial_categories c
       on c.company_id=p.company_id and c.id=p.category_id
     where p.company_id=$1 and c.system_key='adiantamento_cliente'
       and (p.sales_order_id=$2 or p.sales_order_payment_id in (
         select id from ${readSource(ctx, "sales_order_payments")}
         where company_id=$1 and sales_order_id=$2))`,
    [ctx.companyId, orderId])).rows[0] as any;
  return toCents(String(row.total));
}

async function paymentTotalsTx(tx: Tx, ctx: Ctx, orderId: string) {
  const rows = (await tx.query(
    `select kind, coalesce(sum(amount),0) as total
     from ${readSource(ctx, "sales_order_payments")}
     where company_id=$1 and sales_order_id=$2 group by kind`,
    [ctx.companyId, orderId])).rows as any[];
  const by = new Map(rows.map((r) => [r.kind,
    toCents(String(r.total))]));
  const paid = (by.get("sinal") ?? 0) + (by.get("saldo") ?? 0)
    + (by.get("parcial") ?? 0);
  // Estorno de reembolso/retenção/crédito devolve o pendente: o
  // líquido abaixo é aproximado pelo alvo do estorno quando existe.
  const reversalRows = (await tx.query(
    `select t.kind as target_kind,
       coalesce(sum(p.amount),0) as total
     from ${readSource(ctx, "sales_order_payments")} p
     join ${readSource(ctx, "sales_order_payments")} t
       on t.company_id=p.company_id and t.id=p.reversal_of_id
     where p.company_id=$1 and p.sales_order_id=$2
       and p.kind='estorno' group by t.kind`,
    [ctx.companyId, orderId])).rows as any[];
  const rev = new Map(reversalRows.map((r) => [r.target_kind,
    toCents(String(r.total))]));
  const netPaid = paid
    - ((rev.get("sinal") ?? 0) + (rev.get("saldo") ?? 0)
      + (rev.get("parcial") ?? 0));
  const settled = ((by.get("reembolso") ?? 0)
      - (rev.get("reembolso") ?? 0))
    + ((by.get("retencao") ?? 0) - (rev.get("retencao") ?? 0))
    + ((by.get("credito") ?? 0) - (rev.get("credito") ?? 0));
  return {
    netPaidCents: netPaid,
    refundPendingCents: Math.max(netPaid - settled, 0),
  };
}

// ---------------------------------------------------------- encomendas
/**
 * Confirmação: título a receber pelo total, vencimento do saldo na
 * entrega agendada (ou na confirmação, sem agenda). Ainda não é
 * faturamento: categoria adiantamento até a entrega converter.
 * Reconcilia também em retry/edição (valor/vencimento atuais).
 */
export async function integrateOrderConfirmedTx(
  tx: Tx, ctx: Ctx, orderId: string,
  opts: FinanceIntegrationOpts & { confirmedAt?: Date } = {},
) {
  const now = nowOf(opts);
  const order = await orderRowTx(tx, ctx, orderId);
  if (!order || order.document_kind !== "encomenda") {
    return { skipped: true as const };
  }
  const totalCents = toCents(String(order.total_amount));
  const confirmedAt = opts.confirmedAt ?? now;
  const dueDate = order.scheduled_start_at
    ? recifeDate(order.scheduled_start_at)
    : recifeDate(confirmedAt);
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "encomenda", eventType: "encomenda_confirmada",
    eventKey: `encomenda_confirmada:${orderId}`,
    payload: {
      orderId, totalCents, dueDate,
      confirmedAt: confirmedAt.toISOString(),
      depositRequiredCents:
        toCents(String(order.deposit_required_amount)),
    },
    salesOrderId: orderId,
  });
  let entry = await mainOrderEntryTx(tx, ctx, orderId);
  if (!entry && totalCents > 0 && order.status !== "cancelado") {
    const inserted = await insertEntryTx(tx, ctx, {
      kind: "receber",
      description: `${orderLabel(order)} — ${order.customer_name}`,
      categoryKey: "adiantamento_cliente",
      customerId: order.customer_id,
      accrualDate: recifeDate(confirmedAt), dueDate,
      amountCents: totalCents, origin: "encomenda",
      integrationRole: "encomenda_titulo", salesOrderId: orderId,
      notes: "Título espelhado da confirmação; sinal é "
        + "adiantamento até a entrega.",
      idempotencyKey: `encomenda_confirmada:${orderId}:titulo`,
    });
    entry = await entryBalanceTx(tx, ctx, inserted.id);
  }
  if (entry && !entry.cancelled_at) {
    await syncOrderTitleTx(tx, ctx, order, entry);
    entry = await mainOrderEntryTx(tx, ctx, orderId);
  }
  // Sinal pago antes da confirmação estava como adiantamento sem
  // título: aloca agora, sem novo caixa. Com parcelamento, aloca
  // nas parcelas em ordem de vencimento.
  const receivableEntries = await orderReceivableEntriesTx(
    tx, ctx, orderId);
  if (receivableEntries.some((e) => e.openCents > 0)) {
    // 2.7 (046): adiantamento inline p/ loja (sem a view de
    // saldos); mesma fórmula de financial_settlement_balances.
    const advanceExpr = `(s.amount
      - coalesce((select sum(r.amount)
          from public.financial_settlements r
          where r.company_id=s.company_id
            and r.reversal_of_id=s.id), 0)
      - (coalesce((select sum(al.amount)
            from public.financial_settlement_allocations al
            where al.company_id=s.company_id
              and al.settlement_id=s.id), 0)
         - coalesce((select sum(al.amount)
              from public.financial_settlement_allocations al
              join public.financial_settlements r
                on r.company_id=al.company_id
               and r.id=al.settlement_id
              where al.company_id=s.company_id
                and r.reversal_of_id=s.id), 0)))`;
    const advances = (await tx.query(ctx.actorKind === "loja"
      ? `select s.id, ${advanceExpr} as advance_amount
         from public.financial_settlements s
         where s.company_id=$1 and s.direction='entrada'
           and s.settlement_kind='normal'
           and s.sales_order_payment_id in (
             select id from ${readSource(ctx, "sales_order_payments")}
             where company_id=$1 and sales_order_id=$2
               and kind in ('sinal','saldo','parcial'))
           and ${advanceExpr} > 0
         order by s.settled_at, s.created_at`
      : `select s.id, b.advance_amount
       from public.financial_settlements s
       join public.financial_settlement_balances b
         on b.company_id=s.company_id and b.settlement_id=s.id
       where s.company_id=$1 and s.direction='entrada'
         and s.settlement_kind='normal'
         and s.sales_order_payment_id in (
           select id from ${readSource(ctx, "sales_order_payments")}
           where company_id=$1 and sales_order_id=$2
             and kind in ('sinal','saldo','parcial'))
         and b.advance_amount > 0
       order by s.settled_at, s.created_at`,
      [ctx.companyId, orderId])).rows as any[];
    let open = receivableEntries
      .reduce((a, e) => a + e.openCents, 0);
    for (const advance of advances) {
      if (open <= 0) break;
      const amount = Math.min(
        open, toCents(String(advance.advance_amount)));
      const fresh = await orderReceivableEntriesTx(tx, ctx, orderId);
      const allocated = await allocateAcrossEntriesTx(
        tx, ctx, advance.id, fresh, amount);
      open -= allocated.allocatedCents;
    }
    entry = await mainOrderEntryTx(tx, ctx, orderId);
  }
  if (!claim.replayed) {
    await finishEventTx(tx, ctx, claim.id, {
      status: totalCents > 0 ? "processado" : "ignorado",
      entryId: entry?.id ?? null,
      errorMessage: totalCents > 0 ? null
        : "Encomenda de total zero: sem título a receber.",
      now,
    });
    await audit(tx, ctx, "finance_order_confirmed",
      "financial_integration_events", claim.id,
      { orderId, totalCents, entryId: entry?.id ?? null });
  }
  return { skipped: false as const, entryId: entry?.id ?? null,
    replayed: claim.replayed };
}

/** Título acompanha total/agenda atuais do documento (edição). */
export async function syncOrderTitleTx(
  tx: Tx, ctx: Ctx, order: any, entry?: any,
) {
  const current = entry ?? await mainOrderEntryTx(tx, ctx, order.id);
  if (!current) return current;
  if (["entregue", "cancelado"].includes(order.status)) return current;
  const totalCents = toCents(String(order.total_amount));
  // Parcelado: vencimentos são do grupo; mudança de total cai na
  // última parcela aberta para o conjunto fechar com o documento.
  // Se a redução não cabe no aberto, a edição é barrada com motivo
  // (renegociar/estornar antes), nunca quebra o espelhamento.
  const receivable = await orderReceivableEntriesTx(tx, ctx, order.id);
  const parcels = receivable.filter(
    (e) => e.installment_group_id);
  if (parcels.length) {
    const conjuntoCents = receivable
      .reduce((a, e) => a + e.amountCents, 0);
    const delta = totalCents - conjuntoCents;
    if (delta === 0 || totalCents <= 0) return current;
    const target = [...parcels].reverse()
      .find((e) => e.openCents > 0);
    if (!target || target.amountCents + delta <= target.allocatedCents
      || target.amountCents + delta <= 0) {
      throw new ApiError(409, "parcelamento_total_divergente",
        "Total da encomenda mudou e a diferença não cabe nas "
        + "parcelas abertas: renegocie o parcelamento ou estorne "
        + "pagamentos antes de editar o total.");
    }
    const claim = await claimEventTx(tx, ctx, {
      sourceType: "encomenda", eventType: "encomenda_titulo_ajustado",
      eventKey: `encomenda_titulo_ajustado:${order.id}:`
        + `v${order.version}:${totalCents}:parcelado`,
      payload: {
        orderId: order.id, fromAmountCents: conjuntoCents,
        toAmountCents: totalCents, parcelEntryId: target.id,
        version: order.version,
      },
      salesOrderId: order.id,
    });
    await tx.query(
      `update public.financial_entries set amount=$3
       where company_id=$1 and id=$2`,
      [ctx.companyId, target.id,
        centsToNumeric(target.amountCents + delta)]);
    // Grupo acompanha o novo total das parcelas vigentes.
    await tx.query(
      `update public.financial_installment_groups g
       set total_amount = (
         select coalesce(sum(e.amount),0)
         from public.financial_entries e
         where e.company_id=g.company_id
           and e.installment_group_id=g.id
           and e.cancelled_at is null)
       where g.company_id=$1 and g.id=$2`,
      [ctx.companyId, target.installment_group_id]);
    if (!claim.replayed) {
      await finishEventTx(tx, ctx, claim.id, {
        entryId: target.id, now: new Date(),
      });
    }
    return mainOrderEntryTx(tx, ctx, order.id);
  }
  if (current.cancelled_at) return current;
  const dueDate = order.scheduled_start_at
    ? recifeDate(order.scheduled_start_at) : dateOnly(current.due_date);
  const amountChanged = totalCents > 0
    && totalCents !== current.amountCents
    && totalCents >= current.allocatedCents;
  const dueChanged = dueDate !== dateOnly(current.due_date);
  if (!amountChanged && !dueChanged) return current;
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "encomenda", eventType: "encomenda_titulo_ajustado",
    eventKey: `encomenda_titulo_ajustado:${order.id}:`
      + `v${order.version}:${totalCents}:${dueDate}`,
    payload: {
      orderId: order.id, fromAmountCents: current.amountCents,
      toAmountCents: totalCents, dueDate, version: order.version,
    },
    salesOrderId: order.id,
  });
  await tx.query(
    `update public.financial_entries
     set amount=$3, due_date=$4
     where company_id=$1 and id=$2`,
    [ctx.companyId, current.id,
      centsToNumeric(amountChanged ? totalCents : current.amountCents),
      dueDate]);
  if (!claim.replayed) {
    await finishEventTx(tx, ctx, claim.id, {
      entryId: current.id, now: new Date(),
    });
  }
  return mainOrderEntryTx(tx, ctx, order.id);
}

/** Reembolso a pagar acompanha o pendente do cancelamento. */
async function syncRefundEntryTx(
  tx: Tx, ctx: Ctx, order: any, now: Date,
) {
  const totals = await paymentTotalsTx(tx, ctx, order.id);
  const desiredOpen = order.status === "cancelado"
    ? totals.refundPendingCents : 0;
  const existingRow = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and sales_order_id=$2
       and integration_role='encomenda_reembolso'
       and cancelled_at is null`,
    [ctx.companyId, order.id])).rows[0] as any;
  let entry = existingRow
    ? await entryBalanceTx(tx, ctx, existingRow.id) : null;
  if (!entry && desiredOpen > 0) {
    const generation = Number((await tx.query(
      `select count(*) as total from public.financial_entries
       where company_id=$1 and sales_order_id=$2
         and integration_role='encomenda_reembolso'`,
      [ctx.companyId, order.id])).rows[0]?.total ?? 0);
    const inserted = await insertEntryTx(tx, ctx, {
      kind: "pagar",
      description: `Reembolso ${orderLabel(order)} — `
        + `${order.customer_name}`,
      categoryKey: "adiantamento_cliente",
      customerId: order.customer_id,
      accrualDate: recifeDate(order.cancelled_at ?? now),
      dueDate: recifeDate(order.cancelled_at ?? now),
      amountCents: desiredOpen, origin: "encomenda",
      integrationRole: "encomenda_reembolso",
      salesOrderId: order.id,
      notes: "Pago em encomenda cancelada aguardando reembolso, "
        + "retenção ou crédito.",
      idempotencyKey: `encomenda_reembolso:${order.id}:`
        + `${shortHash({
          desiredOpen, at: iso(order.cancelled_at), generation,
        })}`,
    });
    entry = await entryBalanceTx(tx, ctx, inserted.id);
  }
  if (entry) {
    const targetAmount = entry.allocatedCents + desiredOpen;
    if (targetAmount <= 0) {
      await tx.query(
        `update public.financial_entries
         set cancelled_at=$3, cancelled_by=$4,
           cancellation_reason=$5
         where company_id=$1 and id=$2 and cancelled_at is null`,
        [ctx.companyId, entry.id, now.toISOString(), ctx.userId,
          "Reembolso resolvido por retenção/crédito/devolução."]);
      entry = await entryBalanceTx(tx, ctx, entry.id);
    } else if (targetAmount !== entry.amountCents) {
      await tx.query(
        `update public.financial_entries set amount=$3
         where company_id=$1 and id=$2`,
        [ctx.companyId, entry.id, centsToNumeric(targetAmount)]);
      entry = await entryBalanceTx(tx, ctx, entry.id);
    }
  }
  return entry;
}

/**
 * Cancelamento: cancela o título (mesmo com sinal alocado — o pago
 * vira reembolso a pagar), adiantamento permanece até reembolso,
 * retenção ou crédito. Sem receita.
 */
export async function integrateOrderCancelledTx(
  tx: Tx, ctx: Ctx, orderId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const order = await orderRowTx(tx, ctx, orderId);
  if (!order || order.document_kind !== "encomenda") {
    return { skipped: true as const };
  }
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "encomenda", eventType: "encomenda_cancelada",
    eventKey: `encomenda_cancelada:${orderId}`,
    payload: {
      orderId, cancelledAt: iso(order.cancelled_at),
      totalCents: toCents(String(order.total_amount)),
    },
    salesOrderId: orderId,
    reversalOfEventId: await eventIdByKeyTx(
      tx, ctx, `encomenda_confirmada:${orderId}`),
  });
  let entry = await mainOrderEntryTx(tx, ctx, orderId);
  const receivable = await orderReceivableEntriesTx(tx, ctx, orderId);
  await cancelInstallmentGroupsTx(tx, ctx,
    receivable.map((e) => e.id),
    "Encomenda cancelada: parcelamento cancelado.", now);
  for (const target of receivable) {
    await tx.query(
      `update public.financial_entries
       set cancelled_at=$3, cancelled_by=$4, cancellation_reason=$5
       where company_id=$1 and id=$2 and cancelled_at is null`,
      [ctx.companyId, target.id,
        (order.cancelled_at
          ? new Date(order.cancelled_at) : now).toISOString(),
        ctx.userId,
        "Encomenda cancelada: título/parcelas cancelados, pago "
        + "vira reembolso a pagar."]);
  }
  entry = await mainOrderEntryTx(tx, ctx, orderId);
  const refund = await syncRefundEntryTx(tx, ctx, order, now);
  if (!claim.replayed) {
    await finishEventTx(tx, ctx, claim.id, {
      entryId: entry?.id ?? refund?.id ?? null, now,
    });
    await audit(tx, ctx, "finance_order_cancelled",
      "financial_integration_events", claim.id,
      { orderId, refundEntryId: refund?.id ?? null });
  }
  return { skipped: false as const, entryId: entry?.id ?? null,
    refundEntryId: refund?.id ?? null, replayed: claim.replayed };
}

/** Custo consumido dos itens entregues, sem dupla contagem. */
async function orderCmvTx(tx: Tx, ctx: Ctx, orderId: string) {
  // GestConfeita 2.7: total_cost real por operação vem da
  // função definer da 045 (na view vem mascarado sem
  // liberação financeira); CMV computa sem expor custo.
  const finished = (await tx.query(
    `select coalesce(-sum(
       app.stock_movement_total_cost($1, o.id)),0) as cost,
       count(distinct o.id) as operations
     from public.stock_operations_operational o
     where o.company_id=$1 and o.source_type='encomenda'
       and o.source_id=$2 and o.source_kind='baixa_produtos'
       and o.status='postada'`,
    [ctx.companyId, orderId])).rows[0] as any;
  const insumos = (await tx.query(
    `with ops as (
       select consumption_operation_id as id
       from public.sales_order_stock_requirements
       where company_id=$1 and sales_order_id=$2
         and requirement_kind='insumo'
         and consumption_operation_id is not null
       union
       select stock_operation_id as id
       from public.production_material_consumptions
       where company_id=$1 and sales_order_id=$2
         and consumption_kind in ('planejado','extra_perda',
           'retrabalho')
     )
     select coalesce(-sum(
       app.stock_movement_total_cost($1, o.id)),0) as cost,
       count(distinct o.id) as operations
     from ops
     join public.stock_operations_operational o
       on o.company_id=$1 and o.id=ops.id
       and o.operation_kind='consumo_producao'
       and o.status='postada'`,
    [ctx.companyId, orderId])).rows[0] as any;
  const lossRow = (await tx.query(
    `select coalesce(sum(p.amount),0) as total
     from public.financial_accrual_postings p
     join public.financial_categories c
       on c.company_id=p.company_id and c.id=p.category_id
     where p.company_id=$1 and p.sales_order_id=$2
       and c.system_key='perdas'`,
    [ctx.companyId, orderId])).rows[0] as any;
  const recognizedLossCents = toCents(String(lossRow.total));
  const finishedCents = roundedCents(String(finished.cost));
  const insumosCents = cmvFromConsumptionCents(
    String(insumos.cost), recognizedLossCents);
  const items = (await tx.query(
    `select stock_consumption_mode, count(*) as total
     from public.sales_order_items_operational
     where company_id=$1 and sales_order_id=$2 and deleted_at is null
     group by stock_consumption_mode`,
    [ctx.companyId, orderId])).rows as any[];
  const pending = (await tx.query(
    `select coalesce(sum(qty_pending),0) as qty
     from public.sales_order_stock_requirements
     where company_id=$1 and sales_order_id=$2 and is_current`,
    [ctx.companyId, orderId])).rows[0] as any;
  const hasControlled = items.some(
    (i) => i.stock_consumption_mode !== "sem_controle");
  const hasUncontrolled = items.some(
    (i) => i.stock_consumption_mode === "sem_controle");
  const cmvCents = finishedCents + insumosCents;
  return {
    cmvCents, finishedCents, insumosCents, recognizedLossCents,
    consumptionCost: String(insumos.cost),
    finishedCost: String(finished.cost),
    operations: Number(finished.operations)
      + Number(insumos.operations),
    incomplete: hasUncontrolled
      || dec(pending.qty).isPositive()
      || (hasControlled && cmvCents === 0),
  };
}

/**
 * Entrega: reconhece receita (produtos + taxa de entrega, líquidos
 * de desconto), converte o adiantamento e reconhece o CMV dos itens
 * entregues. Consumo anterior não vira despesa de novo.
 */
export async function integrateOrderDeliveredTx(
  tx: Tx, ctx: Ctx, orderId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const order = await orderRowTx(tx, ctx, orderId);
  if (!order || order.document_kind !== "encomenda") {
    return { skipped: true as const };
  }
  const deliveredAt = order.delivered_at
    ? new Date(order.delivered_at) : now;
  const accrualDate = recifeDate(deliveredAt);
  // Perdas de produção da encomenda fecham antes do CMV.
  await integrateProductionLossesForSalesOrderTx(tx, ctx, orderId, now);
  await integrateOrderConfirmedTx(tx, ctx, orderId, {
    now, confirmedAt: order.converted_at
      ? new Date(order.converted_at) : deliveredAt,
  });
  const split = splitOrderRevenue({
    subtotalCents: toCents(String(order.subtotal_amount)),
    itemDiscountCents: toCents(String(order.item_discount_amount)),
    orderDiscountCents: toCents(String(order.order_discount_amount)),
    deliveryFeeCents: toCents(String(order.delivery_fee_amount)),
    totalCents: toCents(String(order.total_amount)),
  });
  const cmv = await orderCmvTx(tx, ctx, orderId);
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "encomenda", eventType: "encomenda_entregue",
    eventKey: `encomenda_entregue:${orderId}`,
    payload: {
      orderId, deliveredAt: deliveredAt.toISOString(),
      productsCents: split.productsCents,
      deliveryFeeCents: split.deliveryFeeCents,
      totalCents: split.totalCents, cmvCents: cmv.cmvCents,
      cmvIncomplete: cmv.incomplete,
      recognizedLossCents: cmv.recognizedLossCents,
    },
    salesOrderId: orderId,
  });
  const entry = await mainOrderEntryTx(tx, ctx, orderId);
  const receivable = await orderReceivableEntriesTx(tx, ctx, orderId);
  if (receivable.length) {
    const categoryId = await categoryIdTx(tx, ctx, "venda_produtos");
    for (const target of receivable) {
      await tx.query(
        `update public.financial_entries
         set category_id=$3, accrual_date=$4
         where company_id=$1 and id=$2`,
        [ctx.companyId, target.id, categoryId, accrualDate]);
    }
  }
  await insertPostingTx(tx, ctx, {
    categoryKey: "venda_produtos", accrualDate,
    amountCents: split.productsCents,
    description: `Receita ${orderLabel(order)} — produtos`,
    origin: "encomenda", integrationRole: "receita_produtos",
    customerId: order.customer_id, salesOrderId: orderId,
    financialEntryId: entry?.id ?? null,
    integrationEventId: claim.id,
    notes: "Líquida dos descontos congelados no documento.",
    idempotencyKey: `encomenda_entregue:${orderId}:receita_produtos`,
  });
  await insertPostingTx(tx, ctx, {
    categoryKey: "taxa_entrega", accrualDate,
    amountCents: split.deliveryFeeCents,
    description: `Receita ${orderLabel(order)} — taxa de entrega`,
    origin: "encomenda", integrationRole: "receita_entrega",
    customerId: order.customer_id, salesOrderId: orderId,
    financialEntryId: entry?.id ?? null,
    integrationEventId: claim.id,
    idempotencyKey: `encomenda_entregue:${orderId}:receita_entrega`,
  });
  const advance = await advanceBalanceTx(tx, ctx, orderId);
  const conversion = advanceConversionCents(advance, split.totalCents);
  await insertPostingTx(tx, ctx, {
    categoryKey: "adiantamento_cliente", accrualDate,
    amountCents: -conversion,
    description: `Conversão de adiantamento ${orderLabel(order)}`,
    origin: "encomenda",
    integrationRole: "conversao_adiantamento",
    customerId: order.customer_id, salesOrderId: orderId,
    financialEntryId: entry?.id ?? null,
    integrationEventId: claim.id,
    notes: "Sinal/saldo recebido antes da entrega vira receita; "
      + "excedente permanece crédito do cliente.",
    idempotencyKey:
      `encomenda_entregue:${orderId}:conversao_adiantamento`,
  });
  await insertPostingTx(tx, ctx, {
    categoryKey: "cmv", accrualDate, amountCents: cmv.cmvCents,
    description: `CMV ${orderLabel(order)}`,
    origin: "encomenda", integrationRole: "cmv",
    customerId: order.customer_id, salesOrderId: orderId,
    financialEntryId: entry?.id ?? null,
    integrationEventId: claim.id,
    notes: cmv.incomplete
      ? "Custo incompleto: item sem controle, baixa pendente ou "
        + "consumo sem custo registrado (pendência, sem inventar)."
      : "Custo médio baixado dos itens entregues, líquido das "
        + "perdas já reconhecidas.",
    idempotencyKey: `encomenda_entregue:${orderId}:cmv`,
  });
  if (!claim.replayed) {
    await finishEventTx(tx, ctx, claim.id, {
      entryId: entry?.id ?? null, now,
    });
    await audit(tx, ctx, "finance_order_delivered",
      "financial_integration_events", claim.id, {
        orderId, totalCents: split.totalCents,
        cmvCents: cmv.cmvCents, cmvIncomplete: cmv.incomplete,
      });
  }
  return { skipped: false as const, entryId: entry?.id ?? null,
    cmvCents: cmv.cmvCents, cmvIncomplete: cmv.incomplete,
    replayed: claim.replayed };
}

async function settlementByPaymentTx(
  tx: Tx, ctx: Ctx, paymentId: string, role: string,
) {
  // 2.7 (046): loja calcula advance/reversed inline, sem a
  // view de saldos revogada; interno segue pela view.
  const reversedExpr = `coalesce((select sum(r.amount)
      from public.financial_settlements r
      where r.company_id=s.company_id
        and r.reversal_of_id=s.id), 0)`;
  const advanceExpr = `case when s.settlement_kind='normal'
    then (s.amount - ${reversedExpr}
      - (coalesce((select sum(al.amount)
            from public.financial_settlement_allocations al
            where al.company_id=s.company_id
              and al.settlement_id=s.id), 0)
         - coalesce((select sum(al.amount)
              from public.financial_settlement_allocations al
              join public.financial_settlements r
                on r.company_id=al.company_id
               and r.id=al.settlement_id
              where al.company_id=s.company_id
                and r.reversal_of_id=s.id), 0)))
    else 0 end`;
  return (await tx.query(ctx.actorKind === "loja"
    ? `select s.*, c.system_key as category_key,
         ${advanceExpr} as advance_amount,
         ${reversedExpr} as reversed_amount
       from public.financial_settlements s
       left join public.financial_categories c
         on c.company_id=s.company_id and c.id=s.category_id
       where s.company_id=$1 and s.sales_order_payment_id=$2
         and s.integration_role=$3
       order by s.created_at limit 1`
    : `select s.*, c.system_key as category_key,
       b.advance_amount, b.reversed_amount
     from public.financial_settlements s
     left join public.financial_categories c
       on c.company_id=s.company_id and c.id=s.category_id
     join public.financial_settlement_balances b
       on b.company_id=s.company_id and b.settlement_id=s.id
     where s.company_id=$1 and s.sales_order_payment_id=$2
       and s.integration_role=$3
     order by s.created_at limit 1`,
    [ctx.companyId, paymentId, role])).rows[0] as any;
}

/** Espelha alocações num estorno: adiantamento volta primeiro. */
async function mirrorAllocationsTx(
  tx: Tx, ctx: Ctx, original: any, reversalId: string,
  amountCents: number,
) {
  const allocations = (await tx.query(
    `select al.entry_id, al.amount, e.cancelled_at
     from public.financial_settlement_allocations al
     join public.financial_entries e
       on e.company_id=al.company_id and e.id=al.entry_id
     where al.company_id=$1 and al.settlement_id=$2
     order by e.due_date, e.created_at`,
    [ctx.companyId, original.id])).rows as any[];
  const reversed = (await tx.query(
    `select al.entry_id, coalesce(sum(al.amount),0) as total
     from public.financial_settlement_allocations al
     join public.financial_settlements r
       on r.company_id=al.company_id and r.id=al.settlement_id
     where al.company_id=$1 and r.reversal_of_id=$2
     group by al.entry_id`,
    [ctx.companyId, original.id])).rows as any[];
  const reversedBy = new Map(reversed.map((r) => [r.entry_id,
    toCents(String(r.total))]));
  const advanceNet = Math.max(
    toCents(String(original.advance_amount ?? 0)), 0);
  let toAllocate = Math.max(amountCents - advanceNet, 0);
  for (const allocation of allocations) {
    if (toAllocate <= 0) break;
    if (allocation.cancelled_at) continue;
    const available = toCents(String(allocation.amount))
      - (reversedBy.get(allocation.entry_id) ?? 0);
    const amount = Math.min(available, toAllocate);
    if (amount <= 0) continue;
    await allocateTx(tx, ctx, reversalId, allocation.entry_id, amount);
    toAllocate -= amount;
  }
}

/**
 * Pagamento da encomenda espelhado no financeiro: nunca editável
 * aqui, só na origem. Sinal/saldo/parcial é caixa alocado ao título
 * + adiantamento até a entrega; reembolso é saída alocada ao
 * reembolso a pagar; retenção vira outra receita; crédito permanece
 * adiantamento; estorno estorna a baixa espelhada uma única vez.
 */
export async function integrateSalesPaymentTx(
  tx: Tx, ctx: Ctx, paymentId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const payment = (await tx.query(
    `select p.*,
       app.sales_payment_fee(p.company_id, p.id) as fee_amount_real
     from public.sales_order_payments_operational p
     where p.company_id=$1 and p.id=$2`,
    [ctx.companyId, paymentId])).rows[0] as any;
  if (!payment) return { skipped: true as const };
  const order = await orderRowTx(tx, ctx, payment.sales_order_id);
  if (!order) return { skipped: true as const };
  const amountCents = toCents(String(payment.amount));
  // Taxa real via definer (2.7): member sem liberação registra
  // o pagamento, mas a integração posta o líquido correto sem
  // expor a taxa no shape dele.
  const feeCents = payment.fee_amount_real === null
    || payment.fee_amount_real === undefined
    ? null : toCents(String(payment.fee_amount_real));
  const paidAt = new Date(payment.paid_at);
  const accrualDate = recifeDate(paidAt);
  const deliveredBefore = !!order.delivered_at
    && paidAt.getTime() >= new Date(order.delivered_at).getTime();
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "pagamento_encomenda",
    eventType: `pagamento_${payment.kind}`,
    eventKey: `pagamento_encomenda:${paymentId}`,
    payload: {
      paymentId, orderId: order.id, kind: payment.kind,
      amountCents, method: payment.method, feeCents,
      paidAt: paidAt.toISOString(),
      reversalOfId: payment.reversal_of_id ?? null,
    },
    salesOrderPaymentId: paymentId,
    reversalOfEventId: payment.reversal_of_id
      ? await eventIdByKeyTx(tx, ctx,
        `pagamento_encomenda:${payment.reversal_of_id}`) : null,
  });
  if (claim.replayed) {
    return { skipped: false as const, replayed: true,
      settlementId: claim.financialSettlementId };
  }
  let settlementId: string | null = null;
  let entryId: string | null = null;
  const label = orderLabel(order);

  if (["sinal", "saldo", "parcial"].includes(payment.kind)) {
    const account = await integrationAccountTx(
      tx, ctx, payment.method);
    const settlement = await insertSettlementTx(tx, ctx, {
      accountId: account.id, direction: "entrada", amountCents,
      settledAt: paidAt, method: payment.method,
      description: `${payment.kind === "sinal" ? "Sinal"
        : payment.kind === "saldo" ? "Saldo" : "Pagamento parcial"} `
        + `${label} — ${order.customer_name}`,
      categoryKey: deliveredBefore
        ? "venda_produtos" : "adiantamento_cliente",
      customerId: order.customer_id,
      externalReference: payment.external_reference ?? null,
      proofAttachmentId: payment.proof_attachment_id ?? null,
      integrationRole: "pagamento_encomenda",
      salesOrderPaymentId: paymentId,
      notes: account.isSystem
        ? "Conta a definir: transfira para a conta real."
        : "Baixa espelhada do pagamento da encomenda.",
      idempotencyKey: `pagamento_encomenda:${paymentId}:baixa`,
    });
    settlementId = settlement.id;
    const receivable = await orderReceivableEntriesTx(
      tx, ctx, order.id);
    const allocated = await allocateAcrossEntriesTx(
      tx, ctx, settlement.id, receivable, amountCents);
    entryId = allocated.entryId;
    if (!deliveredBefore) {
      await insertPostingTx(tx, ctx, {
        categoryKey: "adiantamento_cliente", accrualDate,
        amountCents,
        description: `Adiantamento ${label} — ${payment.kind}`,
        origin: "encomenda", integrationRole: "adiantamento",
        customerId: order.customer_id, salesOrderId: order.id,
        salesOrderPaymentId: paymentId,
        financialSettlementId: settlement.id,
        integrationEventId: claim.id,
        notes: "Dinheiro em caixa, receita só na entrega.",
        idempotencyKey: `pagamento_encomenda:${paymentId}:adiantamento`,
      });
    }
    const { feeCents: fee } = cardNetCents(amountCents, feeCents);
    if (fee > 0) {
      const feeEntry = await insertEntryTx(tx, ctx, {
        kind: "pagar",
        description: `Taxa de cartão ${label}`,
        categoryKey: "taxas_pagamento",
        customerId: order.customer_id,
        accrualDate, dueDate: accrualDate, amountCents: fee,
        origin: "encomenda", integrationRole: "taxa_pagamento",
        salesOrderPaymentId: paymentId,
        notes: "Taxa real informada no pagamento; líquido = "
          + "bruto − taxa, sem percentual presumido.",
        idempotencyKey: `pagamento_encomenda:${paymentId}:taxa_titulo`,
      });
      const feeSettlement = await insertSettlementTx(tx, ctx, {
        accountId: account.id, direction: "saida", amountCents: fee,
        settledAt: paidAt, method: payment.method,
        description: `Taxa de cartão ${label}`,
        categoryKey: "taxas_pagamento",
        customerId: order.customer_id,
        integrationRole: "taxa_pagamento",
        salesOrderPaymentId: paymentId,
        idempotencyKey: `pagamento_encomenda:${paymentId}:taxa_baixa`,
      });
      await allocateTx(tx, ctx, feeSettlement.id, feeEntry.id, fee);
      await insertPostingTx(tx, ctx, {
        categoryKey: "taxas_pagamento", accrualDate,
        amountCents: fee,
        description: `Taxa de cartão ${label}`,
        origin: "encomenda", integrationRole: "taxa_pagamento",
        customerId: order.customer_id, salesOrderId: order.id,
        salesOrderPaymentId: paymentId,
        financialEntryId: feeEntry.id,
        financialSettlementId: feeSettlement.id,
        integrationEventId: claim.id,
        idempotencyKey: `pagamento_encomenda:${paymentId}:taxa`,
      });
    }
  } else if (payment.kind === "reembolso") {
    const account = await integrationAccountTx(
      tx, ctx, payment.method);
    // Garante o reembolso a pagar cobrindo esta devolução + o
    // pendente restante, para a alocação fechar.
    let refundEntry: any = null;
    if (order.status === "cancelado") {
      const totals = await paymentTotalsTx(tx, ctx, order.id);
      const existingRow = (await tx.query(
        `select id from public.financial_entries
         where company_id=$1 and sales_order_id=$2
           and integration_role='encomenda_reembolso'
           and cancelled_at is null`,
        [ctx.companyId, order.id])).rows[0] as any;
      refundEntry = existingRow
        ? await entryBalanceTx(tx, ctx, existingRow.id) : null;
      const target = (refundEntry?.allocatedCents ?? 0)
        + amountCents + totals.refundPendingCents;
      if (!refundEntry) {
        const inserted = await insertEntryTx(tx, ctx, {
          kind: "pagar",
          description: `Reembolso ${label} — ${order.customer_name}`,
          categoryKey: "adiantamento_cliente",
          customerId: order.customer_id,
          accrualDate: recifeDate(order.cancelled_at ?? paidAt),
          dueDate: recifeDate(order.cancelled_at ?? paidAt),
          amountCents: target, origin: "encomenda",
          integrationRole: "encomenda_reembolso",
          salesOrderId: order.id,
          idempotencyKey: `encomenda_reembolso:${order.id}:`
            + `${shortHash({ target, paymentId })}`,
        });
        refundEntry = await entryBalanceTx(tx, ctx, inserted.id);
      } else if (target !== refundEntry.amountCents) {
        await tx.query(
          `update public.financial_entries set amount=$3
           where company_id=$1 and id=$2`,
          [ctx.companyId, refundEntry.id, centsToNumeric(target)]);
        refundEntry = await entryBalanceTx(tx, ctx, refundEntry.id);
      }
    } else {
      const inserted = await insertEntryTx(tx, ctx, {
        kind: "pagar",
        description: `Reembolso ${label} — ${order.customer_name}`,
        categoryKey: "adiantamento_cliente",
        customerId: order.customer_id,
        accrualDate, dueDate: accrualDate, amountCents,
        origin: "encomenda", integrationRole: null,
        salesOrderPaymentId: paymentId,
        notes: "Devolução registrada na encomenda.",
        idempotencyKey: `pagamento_encomenda:${paymentId}:reembolso_titulo`,
      });
      // Título avulso já nasce para esta devolução; o papel de
      // reembolso ativo da encomenda é só do cancelamento.
      refundEntry = await entryBalanceTx(tx, ctx, inserted.id);
    }
    const settlement = await insertSettlementTx(tx, ctx, {
      accountId: account.id, direction: "saida", amountCents,
      settledAt: paidAt, method: payment.method,
      description: `Reembolso ${label} — ${order.customer_name}`,
      categoryKey: "adiantamento_cliente",
      customerId: order.customer_id,
      externalReference: payment.external_reference ?? null,
      proofAttachmentId: payment.proof_attachment_id ?? null,
      integrationRole: "reembolso_encomenda",
      salesOrderPaymentId: paymentId,
      idempotencyKey: `pagamento_encomenda:${paymentId}:baixa`,
    });
    settlementId = settlement.id;
    if (refundEntry && !refundEntry.cancelled_at) {
      await allocateTx(tx, ctx, settlement.id, refundEntry.id,
        Math.min(amountCents, refundEntry.openCents));
      entryId = refundEntry.id;
    }
    const advance = await advanceBalanceTx(tx, ctx, order.id);
    const advancePart = order.status === "cancelado"
      ? amountCents
      : Math.min(amountCents, Math.max(advance, 0));
    await insertPostingTx(tx, ctx, {
      categoryKey: "adiantamento_cliente", accrualDate,
      amountCents: -advancePart,
      description: `Devolução de adiantamento ${label}`,
      origin: "encomenda", integrationRole: "adiantamento",
      customerId: order.customer_id, salesOrderId: order.id,
      salesOrderPaymentId: paymentId,
      financialSettlementId: settlement.id,
      integrationEventId: claim.id,
      idempotencyKey: `pagamento_encomenda:${paymentId}:adiantamento`,
    });
    if (amountCents > advancePart) {
      await insertPostingTx(tx, ctx, {
        categoryKey: "venda_produtos", accrualDate,
        amountCents: -(amountCents - advancePart),
        description: `Estorno de receita por reembolso ${label}`,
        origin: "encomenda", integrationRole: "estorno",
        customerId: order.customer_id, salesOrderId: order.id,
        salesOrderPaymentId: paymentId,
        financialSettlementId: settlement.id,
        integrationEventId: claim.id,
        idempotencyKey: `pagamento_encomenda:${paymentId}:receita_estorno`,
      });
    }
    if (order.status === "cancelado") {
      await syncRefundEntryTx(tx, ctx, order, now);
    }
  } else if (payment.kind === "retencao") {
    await insertPostingTx(tx, ctx, {
      categoryKey: "adiantamento_cliente", accrualDate,
      amountCents: -amountCents,
      description: `Retenção de cancelamento ${label}`,
      origin: "encomenda", integrationRole: "adiantamento",
      customerId: order.customer_id, salesOrderId: order.id,
      salesOrderPaymentId: paymentId,
      integrationEventId: claim.id,
      idempotencyKey: `pagamento_encomenda:${paymentId}:adiantamento`,
    });
    await insertPostingTx(tx, ctx, {
      categoryKey: "retencao_cancelamento", accrualDate,
      amountCents,
      description: `Retenção de cancelamento ${label}`,
      origin: "encomenda", integrationRole: "retencao",
      customerId: order.customer_id, salesOrderId: order.id,
      salesOrderPaymentId: paymentId,
      integrationEventId: claim.id,
      notes: "Outra receita na data do acordo de retenção.",
      idempotencyKey: `pagamento_encomenda:${paymentId}:retencao`,
    });
    const refund = await syncRefundEntryTx(tx, ctx, order, now);
    entryId = refund?.id ?? null;
  } else if (payment.kind === "credito") {
    // Crédito permanece adiantamento do cliente, sem caixa novo.
    const refund = await syncRefundEntryTx(tx, ctx, order, now);
    entryId = refund?.id ?? null;
  } else if (payment.kind === "estorno") {
    const target = (await tx.query(
      `select * from public.sales_order_payments_operational
       where company_id=$1 and id=$2`,
      [ctx.companyId, payment.reversal_of_id])).rows[0] as any;
    if (target && ["sinal", "saldo", "parcial", "reembolso"]
      .includes(target.kind)) {
      let original = await settlementByPaymentTx(
        tx, ctx, target.id,
        target.kind === "reembolso"
          ? "reembolso_encomenda" : "pagamento_encomenda");
      if (!original) {
        await integrateSalesPaymentTx(tx, ctx, target.id, opts);
        original = await settlementByPaymentTx(
          tx, ctx, target.id,
          target.kind === "reembolso"
            ? "reembolso_encomenda" : "pagamento_encomenda");
      }
      if (original) {
        const reversal = await insertSettlementTx(tx, ctx, {
          accountId: original.account_id,
          direction: original.direction === "entrada"
            ? "saida" : "entrada",
          settlementKind: "estorno", amountCents,
          settledAt: paidAt, method: original.method,
          description: `Estorno ${label} — ${target.kind}`,
          // Estorno de caixa não carrega a categoria do original:
          // a direção inverte e receita/despesa ficaria incompatível;
          // a competência é revertida pelo posting ligado.
          categoryKey: null,
          customerId: order.customer_id,
          reversalOfId: original.id,
          reversalReason: payment.reversal_reason
            ?? "Estorno registrado na encomenda.",
          integrationRole: "estorno_pagamento",
          salesOrderPaymentId: paymentId,
          idempotencyKey: `pagamento_encomenda:${paymentId}:baixa`,
        });
        settlementId = reversal.id;
        await mirrorAllocationsTx(
          tx, ctx, original, reversal.id, amountCents);
      }
      if (target.kind !== "reembolso") {
        const advance = await advanceBalanceTx(tx, ctx, order.id);
        const advancePart = Math.min(
          amountCents, Math.max(advance, 0));
        await insertPostingTx(tx, ctx, {
          categoryKey: "adiantamento_cliente", accrualDate,
          amountCents: -advancePart,
          description: `Estorno de adiantamento ${label}`,
          origin: "encomenda", integrationRole: "adiantamento",
          customerId: order.customer_id, salesOrderId: order.id,
          salesOrderPaymentId: paymentId,
          financialSettlementId: settlementId,
          integrationEventId: claim.id,
          idempotencyKey:
            `pagamento_encomenda:${paymentId}:adiantamento`,
        });
        // Taxa do cartão estorna proporcionalmente ao estornado.
        const targetFeeRow = (await tx.query(
          `select app.sales_payment_fee($1,$2) as fee`,
          [ctx.companyId, target.id])).rows[0] as any;
        const targetFee = targetFeeRow?.fee === null
          || targetFeeRow?.fee === undefined
          ? 0 : toCents(String(targetFeeRow.fee));
        if (targetFee > 0) {
          const cumulative = Number((await tx.query(
            `select coalesce(sum(amount),0) as total
             from public.sales_order_payments_operational
             where company_id=$1 and kind='estorno'
               and reversal_of_id=$2`,
            [ctx.companyId, target.id])).rows[0]?.total ?? 0);
          const shouldReverse = roundedCents(
            dec(targetFee).mul(toCents(String(cumulative)))
              .div(toCents(String(target.amount))).div(100));
          const feeSettlement = await settlementByPaymentTx(
            tx, ctx, target.id, "taxa_pagamento");
          if (feeSettlement) {
            const already = toCents(String(
              feeSettlement.reversed_amount ?? 0));
            const delta = Math.max(shouldReverse - already, 0);
            if (delta > 0) {
              const feeReversal = await insertSettlementTx(tx, ctx, {
                accountId: feeSettlement.account_id,
                direction: "entrada", settlementKind: "estorno",
                amountCents: delta, settledAt: paidAt,
                method: feeSettlement.method,
                description: `Estorno de taxa de cartão ${label}`,
                categoryKey: null,
                customerId: order.customer_id,
                reversalOfId: feeSettlement.id,
                reversalReason: payment.reversal_reason
                  ?? "Estorno do pagamento no cartão.",
                integrationRole: "estorno_taxa",
                salesOrderPaymentId: paymentId,
                idempotencyKey:
                  `pagamento_encomenda:${paymentId}:taxa_baixa`,
              });
              await mirrorAllocationsTx(
                tx, ctx, feeSettlement, feeReversal.id, delta);
              await insertPostingTx(tx, ctx, {
                categoryKey: "taxas_pagamento", accrualDate,
                amountCents: -delta,
                description: `Estorno de taxa de cartão ${label}`,
                origin: "encomenda",
                integrationRole: "taxa_pagamento",
                customerId: order.customer_id,
                salesOrderId: order.id,
                salesOrderPaymentId: paymentId,
                financialSettlementId: feeReversal.id,
                integrationEventId: claim.id,
                idempotencyKey:
                  `pagamento_encomenda:${paymentId}:taxa`,
              });
            }
          }
        }
      } else {
        const advancePart = amountCents;
        await insertPostingTx(tx, ctx, {
          categoryKey: "adiantamento_cliente", accrualDate,
          amountCents: order.status === "cancelado"
            ? advancePart : 0,
          description: `Estorno de reembolso ${label}`,
          origin: "encomenda", integrationRole: "adiantamento",
          customerId: order.customer_id, salesOrderId: order.id,
          salesOrderPaymentId: paymentId,
          financialSettlementId: settlementId,
          integrationEventId: claim.id,
          idempotencyKey:
            `pagamento_encomenda:${paymentId}:adiantamento`,
        });
      }
    } else if (target?.kind === "retencao") {
      await insertPostingTx(tx, ctx, {
        categoryKey: "retencao_cancelamento", accrualDate,
        amountCents: -amountCents,
        description: `Estorno de retenção ${label}`,
        origin: "encomenda", integrationRole: "retencao",
        customerId: order.customer_id, salesOrderId: order.id,
        salesOrderPaymentId: paymentId,
        integrationEventId: claim.id,
        idempotencyKey: `pagamento_encomenda:${paymentId}:retencao`,
      });
      await insertPostingTx(tx, ctx, {
        categoryKey: "adiantamento_cliente", accrualDate,
        amountCents,
        description: `Estorno de retenção ${label}`,
        origin: "encomenda", integrationRole: "adiantamento",
        customerId: order.customer_id, salesOrderId: order.id,
        salesOrderPaymentId: paymentId,
        integrationEventId: claim.id,
        idempotencyKey:
          `pagamento_encomenda:${paymentId}:adiantamento`,
      });
    }
    if (order.status === "cancelado") {
      const refund = await syncRefundEntryTx(tx, ctx, order, now);
      entryId = refund?.id ?? entryId;
    }
  }

  await finishEventTx(tx, ctx, claim.id, {
    entryId, settlementId, now,
  });
  await audit(tx, ctx, `finance_payment_${payment.kind}`,
    "financial_integration_events", claim.id, {
      paymentId, orderId: order.id, amountCents, feeCents,
      settlementId,
    });
  return { skipped: false as const, replayed: false, settlementId };
}

// ------------------------------------------------------------- compras
/**
 * Recebimento gera título a pagar ao fornecedor pelo total recebido
 * (frete/desconto rateados já gravados) contra estoque — ativo, não
 * despesa. Pedido de compra não lança nada. Vencimento nasce na data
 * do recebimento (condições são texto no pedido; ajustar vencimento
 * e parcelar são permitidos, etapa 3).
 */
export async function integrateGoodsReceiptTx(
  tx: Tx, ctx: Ctx, receiptId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const receipt = (await tx.query(
    `select gr.*, sup.name as supplier_name,
       po.order_number, po.payment_terms
     from public.goods_receipts_operational gr
     join public.suppliers_operational sup
       on sup.company_id=gr.company_id and sup.id=gr.supplier_id
     left join public.purchase_orders_operational po
       on po.company_id=gr.company_id and po.id=gr.purchase_order_id
     where gr.company_id=$1 and gr.id=$2`,
    [ctx.companyId, receiptId])).rows[0] as any;
  if (!receipt) return { skipped: true as const };
  // Valores via definer (2.7): member recebe a mercadoria sem
  // liberação de custo, mas o título nasce pelo total real.
  const amounts = (await tx.query(
    `select * from app.goods_receipt_amounts($1,$2)`,
    [ctx.companyId, receiptId])).rows[0] as any;
  if (amounts) Object.assign(receipt, amounts);
  const totalCents = roundedCents(String(receipt.total_amount));
  const receivedDate = recifeDate(receipt.received_at);
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "recebimento", eventType: "recebimento_compra",
    eventKey: `recebimento_compra:${receiptId}`,
    payload: {
      receiptId, purchaseOrderId: receipt.purchase_order_id,
      supplierId: receipt.supplier_id,
      totalExact: String(receipt.total_amount), totalCents,
      rounding: "half-up para centavos, uma única vez",
      freightCents: toCents(String(receipt.freight_amount)),
      discountCents: toCents(String(receipt.discount_amount)),
      otherCostsCents: toCents(String(receipt.other_costs_amount)),
      paymentTerms: receipt.payment_terms ?? null,
    },
    goodsReceiptId: receiptId,
  });
  let entry: any = null;
  const existingRow = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and goods_receipt_id=$2
       and integration_role='compra_titulo'`,
    [ctx.companyId, receiptId])).rows[0] as any;
  if (existingRow) {
    entry = await entryBalanceTx(tx, ctx, existingRow.id);
  } else if (totalCents > 0) {
    const inserted = await insertEntryTx(tx, ctx, {
      kind: "pagar",
      description: receipt.order_number
        ? `Compra pedido ${receipt.order_number} — `
          + `${receipt.supplier_name}`
        : `Compra avulsa — ${receipt.supplier_name}`,
      categoryKey: "estoque_insumos",
      supplierId: receipt.supplier_id,
      accrualDate: receivedDate, dueDate: receivedDate,
      amountCents: totalCents, origin: "compra",
      integrationRole: "compra_titulo",
      goodsReceiptId: receiptId,
      notes: "Contra estoque (ativo), não despesa. "
        + (receipt.payment_terms
          ? `Condições do pedido: ${receipt.payment_terms}. `
            + "Ajuste o vencimento/parcele se combinado."
          : "Vencimento na data do recebimento; ajuste se "
            + "combinado a prazo."),
      idempotencyKey: `recebimento_compra:${receiptId}:titulo`,
    });
    entry = await entryBalanceTx(tx, ctx, inserted.id);
  }
  if (!claim.replayed) {
    await finishEventTx(tx, ctx, claim.id, {
      status: totalCents > 0 ? "processado" : "ignorado",
      entryId: entry?.id ?? null,
      errorMessage: totalCents > 0 ? null
        : "Recebimento de total zero (tudo recusado/sem custo): "
          + "sem título a pagar.",
      now,
    });
    await audit(tx, ctx, "finance_goods_receipt",
      "financial_integration_events", claim.id,
      { receiptId, totalCents, entryId: entry?.id ?? null });
  }
  return { skipped: false as const, entryId: entry?.id ?? null,
    totalCents, replayed: claim.replayed };
}

/**
 * Estorno de recebimento: cancela o título; se já pago (total ou
 * parcial), o pago vira crédito a receber do fornecedor.
 */
export async function integrateGoodsReceiptReversalTx(
  tx: Tx, ctx: Ctx, receiptId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const receipt = (await tx.query(
    `select gr.*, sup.name as supplier_name
     from public.goods_receipts_operational gr
     join public.suppliers_operational sup
       on sup.company_id=gr.company_id and sup.id=gr.supplier_id
     where gr.company_id=$1 and gr.id=$2`,
    [ctx.companyId, receiptId])).rows[0] as any;
  if (!receipt) return { skipped: true as const };
  await integrateGoodsReceiptTx(tx, ctx, receiptId, opts);
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "recebimento",
    eventType: "recebimento_compra_estornado",
    eventKey: `recebimento_compra_estornado:${receiptId}`,
    payload: {
      receiptId, reversedAt: iso(receipt.reversed_at),
      reason: receipt.reversal_reason ?? null,
    },
    goodsReceiptId: receiptId,
    reversalOfEventId: await eventIdByKeyTx(
      tx, ctx, `recebimento_compra:${receiptId}`),
  });
  const entryRow = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and goods_receipt_id=$2
       and integration_role='compra_titulo'`,
    [ctx.companyId, receiptId])).rows[0] as any;
  let entry = entryRow
    ? await entryBalanceTx(tx, ctx, entryRow.id) : null;
  // Conjunto parcelado: pago é o alocado do título + parcelas.
  const payableRows = (await tx.query(
    `select e.id from public.financial_entries e
     where e.company_id=$1 and e.goods_receipt_id=$2
       and e.kind='pagar' and e.cancelled_at is null
       and (e.integration_role='compra_titulo'
         or e.installment_group_id is not null)
     order by e.due_date, e.created_at`,
    [ctx.companyId, receiptId])).rows as any[];
  const payable = [];
  for (const row of payableRows) {
    const target = await entryBalanceTx(tx, ctx, row.id);
    if (target) payable.push(target);
  }
  const paidCents = payable
    .reduce((a, e) => a + e.allocatedCents, 0);
  await cancelInstallmentGroupsTx(tx, ctx,
    payable.map((e) => e.id),
    "Recebimento estornado: parcelamento cancelado.", now);
  for (const target of payable) {
    await tx.query(
      `update public.financial_entries
       set cancelled_at=$3, cancelled_by=$4, cancellation_reason=$5
       where company_id=$1 and id=$2 and cancelled_at is null`,
      [ctx.companyId, target.id,
        (receipt.reversed_at
          ? new Date(receipt.reversed_at) : now).toISOString(),
        ctx.userId,
        "Recebimento estornado: título/parcelas cancelados"
        + (paidCents > 0
          ? ", pago vira crédito com o fornecedor." : ".")]);
  }
  entry = entryRow
    ? await entryBalanceTx(tx, ctx, entryRow.id) : null;
  let creditEntryId: string | null = null;
  if (paidCents > 0) {
    const reversalDate = recifeDate(receipt.reversed_at ?? now);
    const inserted = await insertEntryTx(tx, ctx, {
      kind: "receber",
      description: `Crédito com fornecedor — ${receipt.supplier_name}`,
      categoryKey: "credito_fornecedor",
      supplierId: receipt.supplier_id,
      accrualDate: reversalDate, dueDate: reversalDate,
      amountCents: paidCents, origin: "compra",
      integrationRole: "compra_credito",
      goodsReceiptId: receiptId,
      notes: "Recebimento já pago foi estornado: valor a recuperar "
        + "do fornecedor (devolução ou abatimento).",
      idempotencyKey:
        `recebimento_compra_estornado:${receiptId}:credito`,
    });
    creditEntryId = inserted.id;
    await insertPostingTx(tx, ctx, {
      categoryKey: "credito_fornecedor", accrualDate: reversalDate,
      amountCents: paidCents,
      description: `Crédito com fornecedor — ${receipt.supplier_name}`,
      origin: "compra", integrationRole: "credito_fornecedor",
      supplierId: receipt.supplier_id, goodsReceiptId: receiptId,
      financialEntryId: creditEntryId,
      integrationEventId: claim.id,
      idempotencyKey:
        `recebimento_compra_estornado:${receiptId}:credito_posting`,
    });
  }
  if (!claim.replayed) {
    await finishEventTx(tx, ctx, claim.id, {
      entryId: creditEntryId ?? entry?.id ?? null, now,
    });
    await audit(tx, ctx, "finance_goods_receipt_reversed",
      "financial_integration_events", claim.id,
      { receiptId, paidCents, creditEntryId });
  }
  return { skipped: false as const, entryId: entry?.id ?? null,
    creditEntryId, paidCents, replayed: claim.replayed };
}

// ------------------------------------------------- perdas de estoque
/**
 * Perda/vencimento/ajuste de inventário viram custo de perdas pelo
 * custo médio baixado, uma vez por operação. Ajuste positivo de
 * inventário é ganho (outras receitas), nunca saldo inventado.
 * Consumo e saída manual não geram despesa aqui: consumo transfere
 * custo (CMV na entrega) e saída manual sem classificação vira
 * pendência do backfill.
 */
export async function integrateStockOperationTx(
  tx: Tx, ctx: Ctx, operationId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const operation = (await tx.query(
    `select o.*,
       coalesce(app.stock_movement_total_cost($1, o.id),0)
         as total_cost
     from public.stock_operations_operational o
     where o.company_id=$1 and o.id=$2`,
    [ctx.companyId, operationId])).rows[0] as any;
  if (!operation) return { skipped: true as const };
  const kind = operation.operation_kind as string;
  if (!["perda", "vencimento", "ajuste_inventario"].includes(kind)) {
    return { skipped: true as const };
  }
  const netCost = dec(operation.total_cost);
  const lossCents = netCost.isNegative()
    ? roundedCents(netCost.neg()) : 0;
  const gainCents = netCost.isPositive()
    ? roundedCents(netCost) : 0;
  const accrualDate = recifeDate(operation.occurred_at);
  const claim = await claimEventTx(tx, ctx, {
    sourceType: "estoque", eventType: `estoque_${kind}`,
    eventKey: `estoque_operacao:${operationId}:perda`,
    payload: {
      operationId, kind, totalCostExact: String(operation.total_cost),
      lossCents, gainCents, reasonCode: operation.reason_code,
      rounding: "half-up para centavos, uma única vez",
    },
    stockOperationId: operationId,
  });
  if (claim.replayed) return { skipped: false as const,
    replayed: true, lossCents, gainCents };
  const label = kind === "vencimento" ? "Perda por vencimento"
    : kind === "ajuste_inventario" ? "Ajuste de inventário"
      : "Perda de estoque";
  if (lossCents > 0) {
    await insertPostingTx(tx, ctx, {
      categoryKey: "perdas", accrualDate, amountCents: lossCents,
      description: label, origin: "estoque",
      integrationRole: "perdas", stockOperationId: operationId,
      integrationEventId: claim.id,
      notes: "Custo médio baixado no livro-razão de estoque.",
      idempotencyKey: `estoque_operacao:${operationId}:perda_posting`,
    });
  }
  if (gainCents > 0) {
    await insertPostingTx(tx, ctx, {
      categoryKey: "outras_receitas", accrualDate,
      amountCents: gainCents,
      description: "Ganho de inventário", origin: "estoque",
      integrationRole: "ganho_inventario",
      stockOperationId: operationId,
      integrationEventId: claim.id,
      notes: "Divergência positiva aprovada na contagem.",
      idempotencyKey: `estoque_operacao:${operationId}:ganho_posting`,
    });
  }
  await finishEventTx(tx, ctx, claim.id, {
    status: lossCents + gainCents > 0 ? "processado" : "ignorado",
    errorMessage: lossCents + gainCents > 0 ? null
      : "Operação sem custo registrado: perda sem valor "
        + "(pendência de custo, nada inventado).",
    now,
  });
  await audit(tx, ctx, "finance_stock_loss",
    "financial_integration_events", claim.id,
    { operationId, kind, lossCents, gainCents });
  return { skipped: false as const, replayed: false,
    lossCents, gainCents };
}

/**
 * Estorno de operação de estoque: desfaz perda/ganho reconhecido e,
 * se o CMV da encomenda já tinha sido reconhecido sobre a baixa
 * estornada, estorna o CMV correspondente uma única vez.
 */
export async function integrateStockOperationReversalTx(
  tx: Tx, ctx: Ctx, reversalOperationId: string,
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  const reversal = (await tx.query(
    `select * from public.stock_operations_operational
     where company_id=$1 and id=$2`,
    [ctx.companyId, reversalOperationId])).rows[0] as any;
  if (!reversal || reversal.operation_kind !== "estorno"
    || !reversal.reversal_of_id) {
    return { skipped: true as const };
  }
  const original = (await tx.query(
    `select o.*,
       coalesce(app.stock_movement_total_cost($1, o.id),0)
         as total_cost
     from public.stock_operations_operational o
     where o.company_id=$1 and o.id=$2`,
    [ctx.companyId, reversal.reversal_of_id])).rows[0] as any;
  if (!original) return { skipped: true as const };
  const accrualDate = recifeDate(reversal.occurred_at);
  const kind = original.operation_kind as string;

  if (["perda", "vencimento", "ajuste_inventario"].includes(kind)) {
    await integrateStockOperationTx(tx, ctx, original.id, opts);
    const claim = await claimEventTx(tx, ctx, {
      sourceType: "estoque", eventType: "estoque_perda_estornada",
      eventKey: `estoque_operacao:${reversalOperationId}:estorno_perda`,
      payload: {
        reversalOperationId, originalOperationId: original.id, kind,
      },
      stockOperationId: reversalOperationId,
      reversalOfEventId: await eventIdByKeyTx(
        tx, ctx, `estoque_operacao:${original.id}:perda`),
    });
    if (claim.replayed) return { skipped: false as const,
      replayed: true };
    const postings = (await tx.query(
      `select p.id, p.amount, c.system_key
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1 and p.stock_operation_id=$2
         and p.integration_role in ('perdas','ganho_inventario')`,
      [ctx.companyId, original.id])).rows as any[];
    for (const posting of postings) {
      await insertPostingTx(tx, ctx, {
        categoryKey: posting.system_key, accrualDate,
        amountCents: -toCents(String(posting.amount)),
        description: "Estorno de perda de estoque",
        origin: "estoque", integrationRole: "estorno",
        stockOperationId: reversalOperationId,
        integrationEventId: claim.id, reversalOfId: posting.id,
        idempotencyKey:
          `estoque_operacao:${reversalOperationId}:estorno:${posting.id}`,
      });
    }
    await finishEventTx(tx, ctx, claim.id, { now });
    return { skipped: false as const, replayed: false };
  }

  // Baixa de produtos/insumos já virada CMV: estorna o CMV.
  if (["venda_revenda", "consumo_producao"].includes(kind)
    && original.source_type === "encomenda" && original.source_id) {
    const orderId = original.source_id as string;
    const cmvRow = (await tx.query(
      `select coalesce(sum(p.amount),0) as total
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1 and p.sales_order_id=$2
         and c.system_key='cmv'`,
      [ctx.companyId, orderId])).rows[0] as any;
    const cmvNet = toCents(String(cmvRow.total));
    if (cmvNet <= 0) return { skipped: true as const };
    const claim = await claimEventTx(tx, ctx, {
      sourceType: "estoque", eventType: "estoque_cmv_estornado",
      eventKey: `estoque_operacao:${reversalOperationId}:estorno_cmv`,
      payload: {
        reversalOperationId, originalOperationId: original.id,
        orderId, kind,
      },
      stockOperationId: reversalOperationId,
      reversalOfEventId: await eventIdByKeyTx(
        tx, ctx, `encomenda_entregue:${orderId}`),
    });
    if (claim.replayed) return { skipped: false as const,
      replayed: true };
    const amount = Math.min(
      roundedCents(dec(original.total_cost).neg()), cmvNet);
    await insertPostingTx(tx, ctx, {
      categoryKey: "cmv", accrualDate, amountCents: -amount,
      description: "Estorno de CMV por baixa estornada",
      origin: "estoque", integrationRole: "estorno",
      salesOrderId: orderId, stockOperationId: reversalOperationId,
      integrationEventId: claim.id,
      idempotencyKey:
        `estoque_operacao:${reversalOperationId}:cmv_estorno`,
    });
    await finishEventTx(tx, ctx, claim.id, { now });
    return { skipped: false as const, replayed: false };
  }
  return { skipped: true as const };
}

// ------------------------------------------------ perdas de produção
/**
 * Reconcilia a perda de produção por alocação (alvo acumulado):
 * custo de material consumido × perdida/(boa+perdida) + material
 * extra de perda de material. Diferença vira posting de ajuste;
 * repetir sem mudança não lança nada. Sem mão de obra inventada:
 * só material realmente baixado do estoque.
 */
export async function integrateProductionLossesTx(
  tx: Tx, ctx: Ctx, productionOrderId: string, now: Date,
) {
  const buckets = (await tx.query(
    `with consumption as (
       select allocation_id,
         max(sales_order_id::text) as sales_order_id,
         sum(cost) as material_cost,
         sum(incident_extra) as incident_extra_cost
       from (
         select distinct on (c2.stock_operation_id,
             coalesce(c2.allocation_id::text,'excedente'))
           c2.allocation_id, c2.sales_order_id,
           c2.stock_operation_id,
           coalesce(-app.stock_movement_total_cost(
             c2.company_id, c2.stock_operation_id),0) as cost,
           case when exists (
             select 1 from public.production_incidents i
             where i.company_id=c2.company_id
               and i.stock_operation_id=c2.stock_operation_id
               and i.kind='perda_material')
             then coalesce(-app.stock_movement_total_cost(
               c2.company_id, c2.stock_operation_id),0)
             else 0 end as incident_extra
         from public.production_material_consumptions c2
         join public.stock_operations_operational o
           on o.company_id=c2.company_id
           and o.id=c2.stock_operation_id and o.status='postada'
         where c2.company_id=$1
           and c2.production_order_id=$2
           and c2.consumption_kind <> 'estorno'
         group by c2.allocation_id, c2.sales_order_id,
           c2.stock_operation_id, c2.company_id
       ) distinct_cost
       group by allocation_id
     ),
     outputs as (
       select allocation_id,
         max(sales_order_id::text) as sales_order_id,
         coalesce(sum(case
           when destination in ('encomenda','estoque','retrabalho',
             'outra_demanda') then qty_good else 0 end),0) as qty_good,
         coalesce(sum(case
           when destination='perda' then qty_lost
           when destination='perda_planejada' then qty_good
           else 0 end),0) as qty_lost,
         max(manufactured_at)::text as last_output_date
       from public.production_outputs_operational
       where company_id=$1 and production_order_id=$2
         and status <> 'estornada'
       group by allocation_id
     )
     select coalesce(c.allocation_id, o.allocation_id)
         as allocation_id,
       coalesce(c.sales_order_id, o.sales_order_id) as sales_order_id,
       coalesce(c.material_cost,0) as material_cost,
       coalesce(c.incident_extra_cost,0) as incident_extra_cost,
       coalesce(o.qty_good,0) as qty_good,
       coalesce(o.qty_lost,0) as qty_lost,
       o.last_output_date
     from consumption c
     full join outputs o
       on coalesce(c.allocation_id::text,'excedente')
         = coalesce(o.allocation_id::text,'excedente')`,
    [ctx.companyId, productionOrderId])).rows as any[];

  const results = [];
  for (const bucket of buckets) {
    const bucketKey = `producao:${productionOrderId}:`
      + `${bucket.allocation_id ?? "excedente"}`;
    const targetCents = productionLossTargetCents({
      materialCost: String(bucket.material_cost),
      incidentExtraCost: String(bucket.incident_extra_cost),
      qtyGood: String(bucket.qty_good),
      qtyLost: String(bucket.qty_lost),
    });
    const existingRow = (await tx.query(
      `select coalesce(sum(amount),0) as total, count(*) as total_count
       from public.financial_accrual_postings
       where company_id=$1 and integration_bucket=$2`,
      [ctx.companyId, bucketKey])).rows[0] as any;
    const existingCents = toCents(String(existingRow.total));
    const delta = targetCents - existingCents;
    if (delta === 0) {
      results.push({ bucketKey, targetCents, deltaCents: 0,
        salesOrderId: bucket.sales_order_id ?? null });
      continue;
    }
    const accrualDate = bucket.last_output_date
      ? String(bucket.last_output_date).slice(0, 10)
      : recifeDate(now);
    const claim = await claimEventTx(tx, ctx, {
      sourceType: "producao", eventType: "producao_perda",
      eventKey: `producao_perda:${bucketKey}:`
        + `${existingCents}->${targetCents}:`
        + `${Number(existingRow.total_count)}:`
        + shortHash({
          material: String(bucket.material_cost),
          good: String(bucket.qty_good),
          lost: String(bucket.qty_lost),
        }),
      payload: {
        productionOrderId, allocationId: bucket.allocation_id,
        salesOrderId: bucket.sales_order_id ?? null,
        materialCostExact: String(bucket.material_cost),
        incidentExtraCostExact: String(bucket.incident_extra_cost),
        qtyGood: String(bucket.qty_good),
        qtyLost: String(bucket.qty_lost),
        fromCents: existingCents, targetCents, deltaCents: delta,
        rounding: "half-up para centavos, uma única vez",
      },
      productionOrderId,
    });
    if (!claim.replayed) {
      await insertPostingTx(tx, ctx, {
        categoryKey: "perdas", accrualDate, amountCents: delta,
        description: delta > 0
          ? "Perda de produção" : "Ajuste de perda de produção",
        origin: "producao", integrationRole: "perdas",
        integrationBucket: bucketKey,
        salesOrderId: bucket.sales_order_id ?? null,
        productionOrderId,
        integrationEventId: claim.id,
        notes: "Custo de material consumido proporcional às "
          + "unidades perdidas; sem mão de obra presumida.",
        idempotencyKey: `producao_perda:${bucketKey}:`
          + `${existingCents}->${targetCents}:`
          + `${Number(existingRow.total_count)}`,
      });
      await finishEventTx(tx, ctx, claim.id, { now });
      await audit(tx, ctx, "finance_production_loss",
        "financial_integration_events", claim.id, {
          productionOrderId, bucketKey, targetCents,
          deltaCents: delta,
        });
    }
    results.push({ bucketKey, targetCents, deltaCents: delta,
      salesOrderId: bucket.sales_order_id ?? null });
  }
  return results;
}

async function integrateProductionLossesForSalesOrderTx(
  tx: Tx, ctx: Ctx, salesOrderId: string, now: Date,
) {
  const orders = (await tx.query(
    `select distinct production_order_id as id
     from public.production_material_consumptions
     where company_id=$1 and sales_order_id=$2
     union
     select distinct production_order_id as id
     from public.production_outputs_operational
     where company_id=$1 and sales_order_id=$2`,
    [ctx.companyId, salesOrderId])).rows as any[];
  for (const row of orders) {
    await integrateProductionLossesTx(tx, ctx, row.id, now);
  }
}

// ------------------------------------------------------------ resumos
export async function orderFinanceSummaryTx(
  tx: Tx, ctx: Ctx, orderId: string,
) {
  const entry = await mainOrderEntryTx(tx, ctx, orderId);
  const refundRow = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and sales_order_id=$2
       and integration_role='encomenda_reembolso'
     order by created_at desc limit 1`,
    [ctx.companyId, orderId])).rows[0] as any;
  const refund = refundRow
    ? await entryBalanceTx(tx, ctx, refundRow.id) : null;
  const sums = (await tx.query(
    `select c.system_key, coalesce(sum(p.amount),0) as total
     from public.financial_accrual_postings p
     join public.financial_categories c
       on c.company_id=p.company_id and c.id=p.category_id
     where p.company_id=$1
       and (p.sales_order_id=$2 or p.sales_order_payment_id in (
         select id from public.sales_order_payments_operational
         where company_id=$1 and sales_order_id=$2))
     group by c.system_key`,
    [ctx.companyId, orderId])).rows as any[];
  const by = new Map(sums.map((r) => [r.system_key,
    toCents(String(r.total))]));
  const events = (await tx.query(
    `select status, count(*) as total
     from public.financial_integration_events
     where company_id=$1
       and (sales_order_id=$2 or sales_order_payment_id in (
         select id from public.sales_order_payments_operational
         where company_id=$1 and sales_order_id=$2))
     group by status`,
    [ctx.companyId, orderId])).rows as any[];
  const shape = (e: any) => e ? {
    id: e.id, status: e.derived_status,
    amountCents: e.amountCents, allocatedCents: e.allocatedCents,
    openCents: e.openCents, dueDate: dateOnly(e.due_date),
  } : null;
  // Parcelado: o resumo do título é o conjunto vigente.
  const receivable = await orderReceivableEntriesTx(tx, ctx, orderId);
  const entrySummary = entry && receivable.length > 1 ? {
    id: entry.id,
    status: receivable.every((e) => e.openCents === 0)
      ? "baixado"
      : receivable.some((e) => e.allocatedCents > 0)
        ? "parcial" : "aberto",
    amountCents: receivable.reduce((a, e) => a + e.amountCents, 0),
    allocatedCents: receivable
      .reduce((a, e) => a + e.allocatedCents, 0),
    openCents: receivable.reduce((a, e) => a + e.openCents, 0),
    dueDate: dateOnly(receivable
      .find((e) => e.openCents > 0)?.due_date ?? entry.due_date),
    installmentCount: receivable
      .filter((e) => e.installment_group_id).length,
  } : shape(entry);
  return {
    integrated: !!entry || events.length > 0,
    entry: entrySummary,
    refundEntry: shape(refund),
    advanceCents: by.get("adiantamento_cliente") ?? 0,
    revenueCents: (by.get("venda_produtos") ?? 0)
      + (by.get("taxa_entrega") ?? 0)
      + (by.get("retencao_cancelamento") ?? 0),
    cmvCents: by.get("cmv") ?? 0,
    lossCents: by.get("perdas") ?? 0,
    feeCents: by.get("taxas_pagamento") ?? 0,
    events: Object.fromEntries(events.map((e) => [
      e.status, Number(e.total)])),
  };
}

export async function receiptFinanceSummaryTx(
  tx: Tx, ctx: Ctx, receiptId: string,
) {
  const row = (await tx.query(
    `select id from public.financial_entries
     where company_id=$1 and goods_receipt_id=$2
       and integration_role in ('compra_titulo','compra_credito')
     order by integration_role`,
    [ctx.companyId, receiptId])).rows as any[];
  const entries = [];
  for (const r of row) {
    const e = await entryBalanceTx(tx, ctx, r.id);
    if (!e) continue;
    if (e.integration_role === "compra_titulo") {
      // Parcelado: resumo é o conjunto título + parcelas vigentes.
      const parcelRows = (await tx.query(
        `select id from public.financial_entries
         where company_id=$1 and goods_receipt_id=$2
           and kind='pagar' and cancelled_at is null
           and installment_group_id is not null
         order by due_date, created_at`,
        [ctx.companyId, receiptId])).rows as any[];
      if (parcelRows.length) {
        // Origem cancelada no parcelamento (sem baixa) fica fora;
        // origem reduzida ao baixado entra no conjunto.
        const conjunto = e.cancelled_at ? [] : [e];
        for (const pr of parcelRows) {
          const parcel = await entryBalanceTx(tx, ctx, pr.id);
          if (parcel) conjunto.push(parcel);
        }
        entries.push({
          id: e.id, role: e.integration_role, kind: e.kind,
          status: conjunto.every((x) => x.openCents === 0)
            ? "baixado"
            : conjunto.some((x) => x.allocatedCents > 0)
              ? "parcial" : "aberto",
          amountCents: conjunto
            .reduce((a, x) => a + x.amountCents, 0),
          allocatedCents: conjunto
            .reduce((a, x) => a + x.allocatedCents, 0),
          openCents: conjunto.reduce((a, x) => a + x.openCents, 0),
          dueDate: dateOnly(conjunto
            .find((x) => x.openCents > 0)?.due_date ?? e.due_date),
          installmentCount: parcelRows.length,
        });
        continue;
      }
    }
    entries.push({
      id: e.id, role: e.integration_role, kind: e.kind,
      status: e.derived_status, amountCents: e.amountCents,
      allocatedCents: e.allocatedCents, openCents: e.openCents,
      dueDate: dateOnly(e.due_date),
    });
  }
  return { integrated: entries.length > 0, entries };
}

export async function getFinanceIntegrationsStatus(
  db: Database, ctx: Ctx,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    requireFinancial(tx); // matriz: status financeiro só com liberação
    await ensureCategoriesTx(tx, ctx);
    const events = (await tx.query(
      `select source_type, status, count(*) as total
       from public.financial_integration_events
       where company_id=$1 group by source_type, status
       order by source_type, status`,
      [ctx.companyId])).rows as any[];
    const postings = (await tx.query(
      `select c.kind, c.system_key, c.name,
         coalesce(sum(p.amount),0) as total, count(*) as total_count
       from public.financial_accrual_postings p
       join public.financial_categories c
         on c.company_id=p.company_id and c.id=p.category_id
       where p.company_id=$1
       group by c.kind, c.system_key, c.name
       order by c.kind, c.name`,
      [ctx.companyId])).rows as any[];
    const accounts = (await tx.query(
      `select a.id, a.name, a.kind, a.is_default, a.is_system,
         a.is_active, b.balance
       from public.financial_accounts_operational a
       join public.financial_account_balances b
         on b.company_id=a.company_id and b.account_id=a.id
       where a.company_id=$1
       order by a.is_default desc, a.is_system asc, a.created_at`,
      [ctx.companyId])).rows as any[];
    const pendingCounts = (await tx.query(
      `select
        (select count(*) from public.sales_order_payments_operational p
          where p.company_id=$1
            and p.method in ('cartao_credito','cartao_debito')
            and p.kind in ('sinal','saldo','parcial')
            and app.sales_payment_fee(p.company_id, p.id) is null)
          as card_fee_unknown,
        (select count(*) from public.stock_operations_operational
          where company_id=$1 and status='postada'
            and operation_kind in ('saida_manual','entrada_manual'))
          as manual_stock_unclassified,
        (select count(*) from public.financial_integration_events
          where company_id=$1 and status in ('erro','pendente'))
          as events_pending`,
      [ctx.companyId])).rows[0] as any;
    const lastBackfill = (await tx.query(
      `select payload, processed_at, created_at
       from public.financial_integration_events
       where company_id=$1 and source_type='backfill'
         and status='processado'
       order by created_at desc limit 1`,
      [ctx.companyId])).rows[0] as any;
    return {
      role,
      accountRule: "Baixas espelhadas caem na conta marcada como "
        + "padrão; sem marca, na primeira conta ativa; sem conta "
        + "ativa, na conta de sistema \"A definir (integrações)\" "
        + "(saldo inicial zero). Cartão prefere conta maquininha "
        + "ativa quando existe.",
      accounts: accounts.map((a) => ({
        id: a.id, name: a.name, kind: a.kind,
        isDefault: a.is_default, isSystem: a.is_system,
        isActive: a.is_active,
        balanceCents: toCents(String(a.balance)),
      })),
      events: events.map((e) => ({
        sourceType: e.source_type, status: e.status,
        total: Number(e.total),
      })),
      accrual: postings.map((p) => ({
        kind: p.kind, systemKey: p.system_key, name: p.name,
        totalCents: toCents(String(p.total)),
        count: Number(p.total_count),
      })),
      pending: {
        cardFeeUnknown: Number(pendingCounts.card_fee_unknown),
        manualStockUnclassified:
          Number(pendingCounts.manual_stock_unclassified),
        eventsPending: Number(pendingCounts.events_pending),
      },
      lastBackfill: lastBackfill ? {
        at: iso(lastBackfill.processed_at ?? lastBackfill.created_at),
        report: lastBackfill.payload?.report ?? null,
      } : null,
    };
  });
}

// ------------------------------------------------------------- backfill
interface BackfillPendency {
  type: string;
  id: string | null;
  message: string;
}

async function financeCountsTx(tx: Tx, ctx: Ctx) {
  const row = (await tx.query(
    `select
      (select count(*) from public.financial_integration_events
        where company_id=$1) as events,
      (select count(*) from public.financial_entries
        where company_id=$1) as entries,
      (select count(*) from public.financial_settlements
        where company_id=$1) as settlements,
      (select count(*) from public.financial_accrual_postings
        where company_id=$1) as postings,
      (select coalesce(sum(amount),0) from public.financial_entries
        where company_id=$1 and cancelled_at is null) as entries_open_sum,
      (select coalesce(sum(amount),0)
        from public.financial_settlements
        where company_id=$1) as settlements_sum`,
    [ctx.companyId])).rows[0] as any;
  return {
    events: Number(row.events), entries: Number(row.entries),
    settlements: Number(row.settlements),
    postings: Number(row.postings),
    entriesSumCents: toCents(String(row.entries_open_sum)),
    settlementsSumCents: toCents(String(row.settlements_sum)),
  };
}

/**
 * Backfill conferido das Fases 4–6: integra o que já existe sem
 * tocar nos lançamentos operacionais, com relatório de contagens,
 * somas conferidas e pendências. Repetir não duplica (eventos por
 * fonte). Owner/admin: é operação administrativa sobre o histórico.
 */
export async function runFinanceBackfill(
  db: Database, ctx: Ctx,
  input: { idempotencyKey?: string } = {},
  opts: FinanceIntegrationOpts = {},
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1,0))`,
        [`finance-backfill:${ctx.companyId}`]);
      if (input.idempotencyKey) {
        const prior = (await tx.query(
          `select payload from public.financial_integration_events
           where company_id=$1 and event_key=$2
             and status='processado'`,
          [ctx.companyId,
            `backfill:${input.idempotencyKey}`])).rows[0] as any;
        if (prior) {
          return { ...prior.payload.report, replayed: true };
        }
      }
      await ensureCategoriesTx(tx, ctx);
      const before = await financeCountsTx(tx, ctx);
      const pendencies: BackfillPendency[] = [];
      const errors: BackfillPendency[] = [];
      const scanned = {
        receipts: 0, stockLossOperations: 0, productionOrders: 0,
        salesOrders: 0, salesPayments: 0,
      };
      let savepointSeq = 0;
      const attempt = async (
        type: string, id: string, fn: () => Promise<unknown>,
      ) => {
        const sp = `bf_${++savepointSeq}`;
        await tx.query(`savepoint ${sp}`);
        try {
          await fn();
          await tx.query(`release savepoint ${sp}`);
        } catch (e: any) {
          await tx.query(`rollback to savepoint ${sp}`);
          await tx.query(`release savepoint ${sp}`);
          const message = e?.message ?? String(e);
          errors.push({ type, id, message });
          await tx.query(
            `insert into public.financial_integration_events(
               company_id, source_type, event_type, event_key,
               payload_hash, payload, status, error_message,
               created_by)
             values ($1,'backfill','backfill_erro',$2,$3,$4::jsonb,
               'erro',$5,$6)
             on conflict (company_id, event_key) do nothing`,
            [ctx.companyId,
              `backfill_erro:${type}:${id}:${shortHash(message)}`,
              payloadHash({ type, id, message }),
              JSON.stringify({ type, id }), message.slice(0, 1000),
              ctx.userId]);
        }
      };

      // Compras: recebimento (e estorno) na ordem cronológica.
      const receipts = (await tx.query(
        `select gr.id, gr.status, gr.total_amount,
           po.payment_terms, gr.received_at
         from public.goods_receipts_operational gr
         left join public.purchase_orders_operational po
           on po.company_id=gr.company_id
          and po.id=gr.purchase_order_id
         where gr.company_id=$1
         order by gr.received_at, gr.created_at`,
        [ctx.companyId])).rows as any[];
      scanned.receipts = receipts.length;
      for (const receipt of receipts) {
        await attempt("recebimento", receipt.id, async () => {
          await integrateGoodsReceiptTx(tx, ctx, receipt.id,
            { now });
          if (receipt.status === "estornado") {
            await integrateGoodsReceiptReversalTx(
              tx, ctx, receipt.id, { now });
          }
        });
        if (receipt.payment_terms) {
          pendencies.push({
            type: "compra_vencimento_a_conferir", id: receipt.id,
            message: "Condições de pagamento em texto no pedido "
              + `("${receipt.payment_terms}"): vencimento do título `
              + "nasceu no recebimento, ajuste/parcele se combinado.",
          });
        }
      }

      // Perdas de estoque/inventário e seus estornos.
      const stockOps = (await tx.query(
        `select id from public.stock_operations_operational
         where company_id=$1
           and operation_kind in ('perda','vencimento',
             'ajuste_inventario')
         order by occurred_at, created_at`,
        [ctx.companyId])).rows as any[];
      scanned.stockLossOperations = stockOps.length;
      for (const op of stockOps) {
        await attempt("estoque_perda", op.id, () =>
          integrateStockOperationTx(tx, ctx, op.id, { now }));
      }
      const stockReversals = (await tx.query(
        `select r.id from public.stock_operations_operational r
         join public.stock_operations_operational o
           on o.company_id=r.company_id and o.id=r.reversal_of_id
         where r.company_id=$1 and r.operation_kind='estorno'
           and o.operation_kind in ('perda','vencimento',
             'ajuste_inventario','venda_revenda','consumo_producao')
         order by r.occurred_at, r.created_at`,
        [ctx.companyId])).rows as any[];
      for (const op of stockReversals) {
        await attempt("estoque_estorno", op.id, () =>
          integrateStockOperationReversalTx(tx, ctx, op.id, { now }));
      }

      // Perdas de produção (alvo acumulado por alocação).
      const productionOrders = (await tx.query(
        `select id from public.production_orders
         where company_id=$1 order by created_at`,
        [ctx.companyId])).rows as any[];
      scanned.productionOrders = productionOrders.length;
      for (const order of productionOrders) {
        await attempt("producao_perda", order.id, () =>
          integrateProductionLossesTx(tx, ctx, order.id, now));
      }

      // Encomendas: linha do tempo confirmar → pagamentos →
      // entrega/cancelamento, sem tocar nos originais.
      const orders = (await tx.query(
        `select * from public.sales_orders_operational
         where company_id=$1 and document_kind='encomenda'
           and deleted_at is null
         order by created_at`,
        [ctx.companyId])).rows as any[];
      scanned.salesOrders = orders.length;
      let expectedTitleCents = 0;
      let expectedRevenueCents = 0;
      for (const order of orders) {
        const confirmRow = (await tx.query(
          `select min(created_at) as at
           from public.sales_order_events_operational
           where company_id=$1 and sales_order_id=$2
             and (event_type in ('confirmado','sinal_dispensado',
               'em_producao','pronto','entregue')
               or to_status in ('confirmado','em_producao','pronto',
                 'entregue')
               or summary->>'autoConfirmed' = 'true')`,
          [ctx.companyId, order.id])).rows[0] as any;
        const everConfirmed = !!confirmRow?.at
          || ["confirmado", "em_producao", "pronto", "entregue"]
            .includes(order.status);
        const confirmAt = confirmRow?.at
          ? new Date(confirmRow.at)
          : order.converted_at ? new Date(order.converted_at)
            : new Date(order.created_at);
        if (everConfirmed && order.status !== "cancelado") {
          expectedTitleCents += toCents(String(order.total_amount));
        }
        if (order.status === "entregue") {
          expectedRevenueCents += toCents(String(order.total_amount));
        }
        const payments = (await tx.query(
          `select id, kind, method,
             app.sales_payment_fee(company_id, id) as fee_amount,
             paid_at, created_at
           from public.sales_order_payments_operational
           where company_id=$1 and sales_order_id=$2
           order by paid_at, created_at, id`,
          [ctx.companyId, order.id])).rows as any[];
        scanned.salesPayments += payments.length;
        type Action = {
          at: number; priority: number; type: string; id: string;
          run: () => Promise<unknown>;
        };
        const actions: Action[] = [];
        if (everConfirmed) {
          actions.push({
            at: confirmAt.getTime(), priority: 0,
            type: "encomenda_confirmada", id: order.id,
            run: () => integrateOrderConfirmedTx(tx, ctx, order.id,
              { now, confirmedAt: confirmAt }),
          });
        }
        for (const payment of payments) {
          actions.push({
            at: new Date(payment.paid_at).getTime(), priority: 2,
            type: "pagamento_encomenda", id: payment.id,
            run: () => integrateSalesPaymentTx(
              tx, ctx, payment.id, { now }),
          });
          if (["cartao_credito", "cartao_debito"]
              .includes(payment.method)
            && ["sinal", "saldo", "parcial"].includes(payment.kind)
            && payment.fee_amount === null) {
            pendencies.push({
              type: "cartao_taxa_nao_informada", id: payment.id,
              message: "Pagamento no cartão sem taxa real "
                + "informada: líquido presumido igual ao bruto, "
                + "sem percentual inventado.",
            });
          }
        }
        if (order.status === "entregue" && order.delivered_at) {
          actions.push({
            at: new Date(order.delivered_at).getTime(), priority: 3,
            type: "encomenda_entregue", id: order.id,
            run: () => integrateOrderDeliveredTx(
              tx, ctx, order.id, { now }),
          });
        }
        if (order.status === "cancelado" && order.cancelled_at) {
          actions.push({
            at: new Date(order.cancelled_at).getTime(), priority: 1,
            type: "encomenda_cancelada", id: order.id,
            run: () => integrateOrderCancelledTx(
              tx, ctx, order.id, { now }),
          });
        }
        actions.sort((a, b) => a.at - b.at
          || a.priority - b.priority);
        for (const action of actions) {
          await attempt(action.type, action.id, action.run);
        }
        if (order.status === "entregue") {
          const cmv = await orderCmvTx(tx, ctx, order.id);
          if (cmv.incomplete) {
            pendencies.push({
              type: "cmv_incompleto", id: order.id,
              message: "Encomenda entregue com custo incompleto "
                + "(item sem controle, baixa pendente ou consumo "
                + "sem custo): CMV parcial, lucro a conferir.",
            });
          }
        }
        if (order.status === "cancelado") {
          const cmv = await orderCmvTx(tx, ctx, order.id);
          if (cmv.cmvCents > 0) {
            pendencies.push({
              type: "cancelada_com_consumo", id: order.id,
              message: "Encomenda cancelada com material consumido "
                + "sem CMV: classifique o destino (perda, estoque "
                + "ou outra demanda) na disposição.",
            });
          }
        }
      }

      // Pendências de classificação que o backfill não inventa.
      const manualOps = (await tx.query(
        `select id, operation_kind, reason_code
         from public.stock_operations_operational
         where company_id=$1 and status='postada'
           and operation_kind in ('saida_manual','entrada_manual')
         order by occurred_at limit 100`,
        [ctx.companyId])).rows as any[];
      for (const op of manualOps) {
        pendencies.push({
          type: "estoque_manual_sem_classificacao", id: op.id,
          message: `Movimentação manual (${op.operation_kind}, `
            + `${op.reason_code ?? "sem motivo"}) sem categoria `
            + "financeira definida: não virou receita/despesa.",
        });
      }
      const systemAccount = (await tx.query(
        `select a.id, b.balance from public.financial_accounts_operational a
         join public.financial_account_balances b
           on b.company_id=a.company_id and b.account_id=a.id
         where a.company_id=$1 and a.is_system`,
        [ctx.companyId])).rows[0] as any;
      if (systemAccount
        && toCents(String(systemAccount.balance)) !== 0) {
        pendencies.push({
          type: "conta_a_definir_com_saldo", id: systemAccount.id,
          message: "Conta \"A definir (integrações)\" com saldo "
            + "espelhado: cadastre/marque a conta real e transfira.",
        });
      }

      const after = await financeCountsTx(tx, ctx);
      // Conferências: esperado da fonte × gravado no financeiro.
      const checkRow = (await tx.query(
        `select
          (select coalesce(sum(amount),0) from public.financial_entries
            where company_id=$1
              and integration_role='encomenda_titulo'
              and cancelled_at is null) as title_sum,
          (select coalesce(sum(amount),0)
            from public.sales_order_payments_operational
            where company_id=$1
              and kind in ('sinal','saldo','parcial')) as payments_sum,
          (select coalesce(sum(amount),0)
            from public.financial_settlements
            where company_id=$1
              and integration_role='pagamento_encomenda')
            as payment_settlements_sum,
          (select coalesce(sum(amount),0)
            from public.sales_order_payments_operational
            where company_id=$1 and kind='reembolso') as refunds_sum,
          (select coalesce(sum(amount),0)
            from public.financial_settlements
            where company_id=$1
              and integration_role='reembolso_encomenda')
            as refund_settlements_sum,
          (select coalesce(sum(amount),0) from public.financial_entries
            where company_id=$1
              and integration_role='compra_titulo') as receipt_title_sum,
          (select coalesce(sum(p.amount),0)
            from public.financial_accrual_postings p
            where p.company_id=$1
              and p.integration_role in ('receita_produtos',
                'receita_entrega')) as revenue_sum,
          (select coalesce(sum(p.amount),0)
            from public.financial_accrual_postings p
            join public.financial_categories c
              on c.company_id=p.company_id and c.id=p.category_id
            where p.company_id=$1
              and c.system_key='adiantamento_cliente')
            as advance_sum`,
        [ctx.companyId])).rows[0] as any;
      const expectedReceiptTitleCents = receipts.reduce(
        (sum, r) => sum + roundedCents(String(r.total_amount)), 0);
      const checks = [
        { key: "titulos_encomenda",
          label: "Títulos de encomendas confirmadas × total dos documentos",
          expectedCents: expectedTitleCents,
          actualCents: toCents(String(checkRow.title_sum)) },
        { key: "pagamentos_caixa",
          label: "Sinal/saldo/parcial da Fase 5 × baixas espelhadas",
          expectedCents: toCents(String(checkRow.payments_sum)),
          actualCents:
            toCents(String(checkRow.payment_settlements_sum)) },
        { key: "reembolsos_caixa",
          label: "Reembolsos da Fase 5 × saídas espelhadas",
          expectedCents: toCents(String(checkRow.refunds_sum)),
          actualCents:
            toCents(String(checkRow.refund_settlements_sum)) },
        { key: "titulos_compra",
          label: "Recebimentos × títulos a pagar (centavos half-up)",
          expectedCents: expectedReceiptTitleCents,
          actualCents: toCents(String(checkRow.receipt_title_sum)) },
        { key: "receita_entrega",
          label: "Encomendas entregues × receita reconhecida",
          expectedCents: expectedRevenueCents,
          actualCents: toCents(String(checkRow.revenue_sum)) },
      ].map((c) => ({ ...c, ok: c.expectedCents === c.actualCents }));
      const pendencyCounts: Record<string, number> = {};
      for (const p of pendencies) {
        pendencyCounts[p.type] = (pendencyCounts[p.type] ?? 0) + 1;
      }
      const report = {
        replayed: false,
        at: now.toISOString(),
        scanned,
        created: {
          events: after.events - before.events + 1,
          entries: after.entries - before.entries,
          settlements: after.settlements - before.settlements,
          postings: after.postings - before.postings,
        },
        totals: after,
        advanceBalanceCents: toCents(String(checkRow.advance_sum)),
        checks,
        pendencyCounts,
        pendencies: pendencies.slice(0, 100),
        errors,
      };
      const claim = await claimEventTx(tx, ctx, {
        sourceType: "backfill", eventType: "backfill_executado",
        eventKey: `backfill:${input.idempotencyKey ?? randomUUID()}`,
        payload: { report },
      });
      await finishEventTx(tx, ctx, claim.id, { now });
      await audit(tx, ctx, "finance_backfill",
        "financial_integration_events", claim.id, {
          scanned, created: report.created,
          checksOk: checks.every((c) => c.ok),
          pendencies: pendencies.length, errors: errors.length,
        });
      return report;
    });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw e;
  }
}
