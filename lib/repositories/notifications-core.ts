/**
 * Núcleo das notificações internas (Fase 5, etapas 3–4): cria/reabre
 * notificação deduplicada por condição e resolve quando a condição
 * some. Fica separado para vendas, pagamentos, agenda e estoque da
 * venda usarem sem import circular.
 */
import type { Tx } from "@/lib/db/client";
import type { Ctx } from "@/lib/repositories";

/** Cria/reabre notificação deduplicada (uma viva por condição). */
export async function upsertNotificationTx(
  tx: Tx, ctx: Ctx,
  n: {
    type: string; dedupKey: string; title: string; body?: string | null;
    salesOrderId?: string | null; customerId?: string | null;
    productionOrderId?: string | null;
    productionDemandId?: string | null;
    financialEntryId?: string | null;
    dueAt?: string | null;
  },
) {
  if (ctx.actorKind === "loja") {
    // Loja não lê/atualiza notificações (038): upsert
    // deduplicado pela função controlada escopada ao pedido
    // originado na loja.
    await tx.query(
      `select app.storefront_notify($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ctx.companyId, n.type, n.salesOrderId ?? null,
        n.customerId ?? null, n.title, n.body ?? null,
        n.dueAt ?? null, n.dedupKey]);
    return;
  }
  await tx.query(
    `insert into public.internal_notifications(
       company_id, type, sales_order_id, customer_id, title, body,
       due_at, dedup_key, production_order_id, production_demand_id,
       financial_entry_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     on conflict (company_id, dedup_key) do update set
       type = excluded.type,
       sales_order_id = excluded.sales_order_id,
       customer_id = excluded.customer_id,
       title = excluded.title,
       body = excluded.body,
       due_at = excluded.due_at,
       production_order_id = excluded.production_order_id,
       production_demand_id = excluded.production_demand_id,
       financial_entry_id = excluded.financial_entry_id,
       resolved_at = null,
       read_at = case when public.internal_notifications.resolved_at
           is not null
         or public.internal_notifications.body is distinct from
           excluded.body
         then null::timestamptz
         else public.internal_notifications.read_at end,
       read_by = case when public.internal_notifications.resolved_at
           is not null
         or public.internal_notifications.body is distinct from
           excluded.body
         then null::uuid
         else public.internal_notifications.read_by end`,
    [ctx.companyId, n.type, n.salesOrderId ?? null,
      n.customerId ?? null, n.title, n.body ?? null, n.dueAt ?? null,
      n.dedupKey, n.productionOrderId ?? null,
      n.productionDemandId ?? null, n.financialEntryId ?? null]);
}

/** Resolve notificações de um documento (condição deixou de existir). */
export async function resolveOrderNotificationsTx(
  tx: Tx, ctx: Ctx, orderId: string, types: string[],
) {
  if (!types.length) return;
  if (ctx.actorKind === "loja") {
    await tx.query(
      `select app.storefront_resolve_notifications($1,$2,$3)`,
      [ctx.companyId, orderId, types]);
    return;
  }
  await tx.query(
    `update public.internal_notifications
     set resolved_at = now()
     where company_id = $1 and sales_order_id = $2
       and type = any($3) and resolved_at is null`,
    [ctx.companyId, orderId, types]);
}
