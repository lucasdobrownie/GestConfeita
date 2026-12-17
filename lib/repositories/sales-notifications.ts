/**
 * Agenda de entregas, filas de atenção e notificações internas
 * (Fase 5, etapa 3; plano §2.7, §3.7, §3.8, §4 etapa 3).
 *
 * Notificação é deduplicada por condição (dedup_key única por
 * empresa): sincronizar de novo não cria outra, condição que some
 * resolve a notificação e condição que volta reabre a mesma linha.
 * A sincronização roda na leitura da agenda/notificações por quem pode
 * escrever (viewer só lê) e os eventos de pagamento/cancelamento já
 * criam/resolvem as suas na hora. Aniversário e entrega próxima são
 * alertas internos, nunca campanha automática. Estoque insuficiente
 * (etapa 4) é sincronizado da necessidade pendente vigente.
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  addDaysToDateKey, dateKeyInTimezone, diffDateKeys, nextBirthday,
  startOfDayInTimezone,
} from "@/lib/domain/sales";
import { formatBrl } from "@/lib/domain/sales-messages";
import { toCents } from "@/lib/domain/sales-totals";
import { ApiError } from "@/lib/validation";
import {
  audit, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import { capsOf } from "@/lib/repositories/permissions";
import {
  PAYMENT_AGG_LATERAL, expireQuotesTx, mapSalesDbError,
  orderLabelOf, paymentTotalsFromRow, settingsTx, shapeOrder,
  upsertNotificationTx, type SalesOpts,
} from "@/lib/repositories/sales";
import { summarizePayments } from "@/lib/domain/sales-payments";
import { stockShortageBody }
  from "@/lib/repositories/sales-stock";
import { syncProductionNotificationsTx }
  from "@/lib/repositories/production-incidents";
import { PRODUCTION_NOTIFICATION_TYPES }
  from "@/lib/domain/production";
import { syncFinanceNotificationsTx }
  from "@/lib/repositories/finance-schedule";

const nowOf = (opts?: SalesOpts) => opts?.now ?? new Date();
const iso = (v: any) => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : String(v));

export const NOTIFICATION_TYPES = [
  "orcamento_vencendo", "sinal_pendente", "entrega_hoje",
  "entrega_atrasada", "estoque_insuficiente", "aniversario_cliente",
  "saldo_pendente", "reembolso_pendente",
  "financeiro_vencendo", "financeiro_atrasado",
  ...PRODUCTION_NOTIFICATION_TYPES,
] as const;

const MANAGED_TYPES = [
  "orcamento_vencendo", "sinal_pendente", "entrega_hoje",
  "entrega_atrasada", "aniversario_cliente", "saldo_pendente",
  "reembolso_pendente", "estoque_insuficiente",
];

const ORDER_SELECT = `
  select o.*, c.name as live_customer_name, pay.*
  from public.sales_orders_operational o
  join public.customers_operational c
    on c.company_id = o.company_id and c.id = o.customer_id
  ${PAYMENT_AGG_LATERAL}`;

function summaryOf(row: any) {
  return summarizePayments({
    documentKind: row.document_kind, status: row.status,
    totalCents: toCents(String(row.total_amount ?? 0)),
    depositRequiredCents: toCents(String(row.deposit_required_amount ?? 0)),
    totals: paymentTotalsFromRow(row),
  });
}

interface DesiredNotification {
  type: string; dedupKey: string; title: string; body: string;
  salesOrderId?: string | null; customerId?: string | null;
  dueAt?: string | null;
}

/**
 * Recalcula as condições de atenção da empresa e reconcilia as
 * notificações: cria/reabre as vigentes, resolve as que sumiram.
 * Devolve quantas condições estão vigentes.
 */
export async function syncNotificationsTx(
  tx: Tx, ctx: Ctx, now: Date,
): Promise<number> {
  const settings = await settingsTx(tx, ctx);
  const tz = settings.timezone;
  const todayKey = dateKeyInTimezone(now, tz);
  const desired: DesiredNotification[] = [];

  const orders = (await tx.query(
    `${ORDER_SELECT}
     where o.company_id=$1 and o.deleted_at is null and (
       o.status = 'orcamento'
       or o.status in ('aguardando_sinal','confirmado','em_producao',
         'pronto','entregue','cancelado'))`,
    [ctx.companyId])).rows as any[];

  for (const row of orders) {
    const label = orderLabelOf(row);
    const name = row.customer_snapshot?.name ?? row.live_customer_name;
    const summary = summaryOf(row);
    if (row.status === "orcamento" && row.valid_until) {
      const validKey = dateKeyInTimezone(new Date(row.valid_until), tz);
      const inDays = diffDateKeys(todayKey, validKey);
      if (inDays >= 0
        && inDays <= settings.quoteExpiringNoticeDays) {
        desired.push({
          type: "orcamento_vencendo",
          dedupKey: `orcamento_vencendo:${row.id}:${validKey}`,
          title: `Orçamento vencendo · ${label}`,
          body: `${name}: validade até ${validKey.split("-").reverse().join("/")}`
            + (inDays === 0 ? " (hoje)." : ` (em ${inDays} dia(s)).`),
          salesOrderId: row.id, customerId: row.customer_id,
          dueAt: iso(row.valid_until),
        });
      }
    }
    if (row.status === "aguardando_sinal"
      && summary.depositPendingCents > 0) {
      desired.push({
        type: "sinal_pendente",
        dedupKey: `sinal_pendente:${row.id}`,
        title: `Sinal pendente · ${label}`,
        body: `${name}: faltam `
          + `${formatBrl(summary.depositPendingCents)} do sinal.`,
        salesOrderId: row.id, customerId: row.customer_id,
        dueAt: iso(row.scheduled_start_at),
      });
    }
    if (["aguardando_sinal", "confirmado", "em_producao", "pronto"]
      .includes(row.status) && row.scheduled_start_at) {
      const start = new Date(row.scheduled_start_at);
      const limit = new Date(row.scheduled_end_at
        ?? row.scheduled_start_at);
      const dayKey = dateKeyInTimezone(start, tz);
      const what = row.fulfillment === "entrega"
        ? "Entrega" : "Retirada";
      if (limit.getTime() < now.getTime()) {
        desired.push({
          type: "entrega_atrasada",
          dedupKey: `entrega_atrasada:${row.id}:${dayKey}`,
          title: `${what} atrasada · ${label}`,
          body: `${name}: ${what.toLowerCase()} era em `
            + `${dayKey.split("-").reverse().join("/")} e ainda não `
            + `foi entregue.`,
          salesOrderId: row.id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      } else if (dayKey === todayKey) {
        desired.push({
          type: "entrega_hoje",
          dedupKey: `entrega_hoje:${row.id}:${dayKey}`,
          title: `${what} hoje · ${label}`,
          body: `${name}: ${what.toLowerCase()} agendada para hoje.`,
          salesOrderId: row.id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      }
    }
    if (["pronto", "entregue"].includes(row.status)
      && summary.balanceCents > 0) {
      desired.push({
        type: "saldo_pendente",
        dedupKey: `saldo_pendente:${row.id}`,
        title: `Saldo pendente · ${label}`,
        body: `${name}: saldo de ${formatBrl(summary.balanceCents)} `
          + (row.status === "entregue"
            ? "após a entrega." : "para a entrega."),
        salesOrderId: row.id, customerId: row.customer_id,
        dueAt: iso(row.scheduled_start_at),
      });
    }
    if (["aguardando_sinal", "confirmado", "em_producao", "pronto"]
        .includes(row.status)
      && ["pendente", "parcial"].includes(row.stock_status)) {
      const pending = (await tx.query(
        `select item_name_snapshot, base_unit_code, qty_pending
         from public.sales_order_stock_requirements
         where company_id=$1 and sales_order_id=$2 and is_current
           and qty_pending > 0
         order by item_name_snapshot`,
        [ctx.companyId, row.id])).rows as any[];
      if (pending.length > 0) {
        desired.push({
          type: "estoque_insuficiente",
          dedupKey: `estoque_insuficiente:${row.id}`,
          title: `Estoque insuficiente · ${label}`,
          body: stockShortageBody(label, name, pending.map((r) => ({
            itemName: r.item_name_snapshot ?? "Item de estoque",
            pending: String(r.qty_pending),
            baseUnitCode: r.base_unit_code ?? "un",
          }))),
          salesOrderId: row.id, customerId: row.customer_id,
          dueAt: iso(row.scheduled_start_at),
        });
      }
    }
    if (row.status === "cancelado"
      && summary.refundPendingCents > 0) {
      desired.push({
        type: "reembolso_pendente",
        dedupKey: `reembolso_pendente:${row.id}`,
        title: `Reembolso pendente · ${label}`,
        body: `${name}: ${formatBrl(summary.refundPendingCents)} `
          + `pagos em encomenda cancelada aguardando reembolso, `
          + `retenção ou crédito.`,
        salesOrderId: row.id, customerId: row.customer_id,
      });
    }
  }

  const customers = (await tx.query(
    `select id, name, birthday_month, birthday_day,
       marketing_consent_at
     from public.customers_operational
     where company_id=$1 and deleted_at is null
       and anonymized_at is null and status='ativo'
       and birthday_month is not null and birthday_day is not null
     limit 2000`,
    [ctx.companyId])).rows as any[];
  for (const customer of customers) {
    const next = nextBirthday(customer.birthday_month,
      customer.birthday_day, now, tz);
    if (!next || next.inDays > settings.birthdayNoticeDays) continue;
    desired.push({
      type: "aniversario_cliente",
      dedupKey: `aniversario_cliente:${customer.id}:${next.dateKey}`,
      title: `Aniversário · ${customer.name}`,
      body: next.inDays === 0
        ? `${customer.name} faz aniversário hoje.`
        : `${customer.name} faz aniversário em ${next.inDays} dia(s) `
          + `(${next.dateKey.split("-").reverse().join("/")}).`,
      customerId: customer.id,
      dueAt: startOfDayInTimezone(next.dateKey, tz).toISOString(),
    });
  }

  for (const n of desired) await upsertNotificationTx(tx, ctx, n);
  // Produção (Fase 6, etapa 4): condições próprias deduplicadas,
  // reconciliadas na mesma sincronização interna.
  await syncProductionNotificationsTx(tx, ctx, now);
  // Financeiro (Fase 7, etapa 3): vencimento/atraso de títulos,
  // deduplicado e resolvido na mesma sincronização interna.
  await syncFinanceNotificationsTx(tx, ctx, now);
  const desiredKeys = desired.map((n) => n.dedupKey);
  await tx.query(
    `update public.internal_notifications
     set resolved_at = now()
     where company_id=$1 and resolved_at is null
       and type = any($2)
       and not (dedup_key = any($3))`,
    [ctx.companyId, MANAGED_TYPES, desiredKeys]);
  return desired.length;
}

function shapeNotification(r: any) {
  return {
    id: r.id, type: r.type, salesOrderId: r.sales_order_id ?? null,
    customerId: r.customer_id ?? null,
    productionOrderId: r.production_order_id ?? null,
    productionDemandId: r.production_demand_id ?? null,
    financialEntryId: r.financial_entry_id ?? null,
    title: r.title,
    body: r.body ?? null, dueAt: iso(r.due_at),
    readAt: iso(r.read_at), readBy: r.read_by ?? null,
    resolvedAt: iso(r.resolved_at), createdAt: iso(r.created_at),
  };
}

export async function listNotifications(
  db: Database, ctx: Ctx,
  o: { unreadOnly?: boolean; page: number; pageSize: number },
  opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      if (role !== "viewer") {
        await expireQuotesTx(tx, ctx, now);
        await syncNotificationsTx(tx, ctx, now);
      }
      // Matriz: notificação financeira só com liberação;
      // aniversário (nome) só para quem vê nomes de cliente.
      const caps = capsOf(tx);
      const typeFilter = (!caps?.financial
          ? " and type not like 'financeiro_%'" : "")
        + (!caps?.customerNames
          ? " and type <> 'aniversario_cliente'" : "");
      const where = `company_id=$1 and resolved_at is null`
        + typeFilter
        + (o.unreadOnly ? " and read_at is null" : "");
      const total = Number((await tx.query(
        `select count(*) total from public.internal_notifications
         where ${where}`, [ctx.companyId])).rows[0]?.total ?? 0);
      const unreadCount = Number((await tx.query(
        `select count(*) total from public.internal_notifications
         where company_id=$1 and resolved_at is null
           and read_at is null${typeFilter}`,
        [ctx.companyId])).rows[0]?.total ?? 0);
      const rows = (await tx.query(
        `select * from public.internal_notifications
         where ${where}
         order by (read_at is not null), due_at nulls last, created_at desc
         limit $2 offset $3`,
        [ctx.companyId, o.pageSize, (o.page - 1) * o.pageSize],
      )).rows as any[];
      return {
        // Corpo traz nome/valor: sem nomes de cliente, só título.
        items: rows.map((r) => {
          const shaped = shapeNotification(r);
          if (!caps?.customerNames) delete (shaped as any).body;
          return shaped;
        }),
        total, unreadCount,
        page: o.page, pageSize: o.pageSize,
        pages: Math.max(1, Math.ceil(total / o.pageSize)), role,
      };
    });
  } catch (e) { mapSalesDbError(e); }
}

export async function markNotificationRead(
  db: Database, ctx: Ctx, id: string, read = true,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const row = (await tx.query(
        `update public.internal_notifications
         set read_at = case when $3 then now() else null end,
             read_by = case when $3 then $4::uuid else null::uuid end
         where company_id=$1 and id=$2 returning *`,
        [ctx.companyId, id, read, ctx.userId])).rows[0] as any;
      if (!row) {
        throw new ApiError(404, "notificacao_nao_encontrada",
          "Notificação não encontrada nesta empresa.");
      }
      return { notification: shapeNotification(row), role };
    });
  } catch (e) { mapSalesDbError(e); }
}

export async function markAllNotificationsRead(
  db: Database, ctx: Ctx,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const rows = (await tx.query(
        `update public.internal_notifications
         set read_at=now(), read_by=$2::uuid
         where company_id=$1 and resolved_at is null
           and read_at is null
         returning id`,
        [ctx.companyId, ctx.userId])).rows as any[];
      await audit(tx, ctx, "read_all", "internal_notifications", null,
        { count: rows.length });
      return { ok: true, marked: rows.length, role };
    });
  } catch (e) { mapSalesDbError(e); }
}

// ----------------------------------------------------------------- agenda
export async function getSalesAgenda(
  db: Database, ctx: Ctx,
  o: { from?: string; to?: string } = {},
  opts?: SalesOpts,
) {
  const now = nowOf(opts);
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      // Somente leitura (IA): não expira orçamento nem
      // sincroniza notificação ao consultar as filas.
      if (role !== "viewer" && !opts?.readOnly) {
        await expireQuotesTx(tx, ctx, now);
      }
      const settings = await settingsTx(tx, ctx);
      const tz = settings.timezone;
      const todayKey = dateKeyInTimezone(now, tz);
      const fromKey = o.from ?? todayKey;
      const toKey = o.to ?? addDaysToDateKey(todayKey, 6);
      const keyRe = /^\d{4}-\d{2}-\d{2}$/;
      if (!keyRe.test(fromKey) || !keyRe.test(toKey)
        || diffDateKeys(fromKey, toKey) < 0
        || diffDateKeys(fromKey, toKey) > 61) {
        throw new ApiError(400, "periodo_invalido",
          "Período da agenda deve ser de até 62 dias (AAAA-MM-DD).");
      }
      if (role !== "viewer" && !opts?.readOnly) {
        await syncNotificationsTx(tx, ctx, now);
      }

      const rangeRows = (await tx.query(
        `${ORDER_SELECT}
         where o.company_id=$1 and o.deleted_at is null
           and o.document_kind='encomenda'
           and o.status in ('aguardando_sinal','confirmado',
             'em_producao','pronto','entregue')
           and o.scheduled_start_at >= $2
           and o.scheduled_start_at < $3
         order by o.scheduled_start_at, o.created_at`,
        [ctx.companyId,
          startOfDayInTimezone(fromKey, tz).toISOString(),
          startOfDayInTimezone(addDaysToDateKey(toKey, 1), tz)
            .toISOString()])).rows as any[];

      const days = [];
      for (let key = fromKey;
        diffDateKeys(key, toKey) >= 0;
        key = addDaysToDateKey(key, 1)) {
        const items = rangeRows
          .filter((r) => dateKeyInTimezone(
            new Date(r.scheduled_start_at), tz) === key)
          .map((r) => shapeOrder(r, now));
        days.push({
          date: key, isToday: key === todayKey, items,
          deliveries: items.filter(
            (i) => i.fulfillment === "entrega").length,
          pickups: items.filter(
            (i) => i.fulfillment === "retirada").length,
        });
      }

      // Filas de atenção (plano §3.8), independentes do período.
      const activeRows = (await tx.query(
        `${ORDER_SELECT}
         where o.company_id=$1 and o.deleted_at is null and (
           o.status = 'orcamento'
           or o.status in ('aguardando_sinal','confirmado',
             'em_producao','pronto','entregue','cancelado'))
         order by coalesce(o.scheduled_start_at, o.created_at)`,
        [ctx.companyId])).rows as any[];
      const shaped = activeRows.map((r) => ({
        row: r, order: shapeOrder(r, now), summary: summaryOf(r),
      }));
      const tomorrowKey = addDaysToDateKey(todayKey, 1);
      const queue = (items: typeof shaped) =>
        items.map((i) => i.order);
      const scheduledKey = (r: any) => r.scheduled_start_at
        ? dateKeyInTimezone(new Date(r.scheduled_start_at), tz) : null;
      const queues = {
        hoje: queue(shaped.filter((i) =>
          ["aguardando_sinal", "confirmado", "em_producao", "pronto"]
            .includes(i.row.status)
          && scheduledKey(i.row) === todayKey)),
        amanha: queue(shaped.filter((i) =>
          ["aguardando_sinal", "confirmado", "em_producao", "pronto"]
            .includes(i.row.status)
          && scheduledKey(i.row) === tomorrowKey)),
        atrasadas: queue(shaped.filter((i) => i.order.isOverdue)),
        aguardandoSinal: queue(shaped.filter((i) =>
          i.row.status === "aguardando_sinal"
          && i.summary.depositPendingCents > 0)),
        saldosPendentes: queue(shaped.filter((i) =>
          ["pronto", "entregue"].includes(i.row.status)
          && i.summary.balanceCents > 0)),
        reembolsosPendentes: queue(shaped.filter((i) =>
          i.row.status === "cancelado"
          && i.summary.refundPendingCents > 0)),
        orcamentosVencendo: queue(shaped.filter((i) => {
          if (i.row.status !== "orcamento" || !i.row.valid_until) {
            return false;
          }
          const inDays = diffDateKeys(todayKey, dateKeyInTimezone(
            new Date(i.row.valid_until), tz));
          return inDays >= 0
            && inDays <= settings.quoteExpiringNoticeDays;
        })),
        estoquePendente: queue(shaped.filter((i) =>
          ["aguardando_sinal", "confirmado", "em_producao", "pronto"]
            .includes(i.row.status)
          && ["pendente", "parcial"].includes(i.row.stock_status))),
        semData: queue(shaped.filter((i) =>
          ["aguardando_sinal", "confirmado", "em_producao", "pronto"]
            .includes(i.row.status) && !i.row.scheduled_start_at)),
        aniversarios: [] as any[],
      };
      const customers = (await tx.query(
        `select id, name, birthday_month, birthday_day, status,
           marketing_consent_at
         from public.customers_operational
         where company_id=$1 and deleted_at is null
           and anonymized_at is null and status='ativo'
           and birthday_month is not null and birthday_day is not null
         limit 2000`,
        [ctx.companyId])).rows as any[];
      queues.aniversarios = !capsOf(tx)?.customerNames ? []
        : customers
        .map((c) => {
          const next = nextBirthday(c.birthday_month, c.birthday_day,
            now, tz);
          return next && next.inDays <= settings.birthdayNoticeDays
            ? {
              customerId: c.id, name: c.name, date: next.dateKey,
              inDays: next.inDays,
              hasMarketingConsent: !!c.marketing_consent_at,
            } : null;
        })
        .filter(Boolean)
        .sort((a: any, b: any) => a.inDays - b.inDays);

      const unreadCount = Number((await tx.query(
        `select count(*) total from public.internal_notifications
         where company_id=$1 and resolved_at is null
           and read_at is null`, [ctx.companyId])).rows[0]?.total ?? 0);
      return {
        timezone: tz, from: fromKey, to: toKey, today: todayKey,
        days, queues, notificationsUnread: unreadCount, role,
      };
    });
  } catch (e) { mapSalesDbError(e); }
}
