/**
 * Migração de clientes/encomendas/pagamentos antigos (Fase 5,
 * etapa 4; plano §2.8, §3.5, §4 etapa 4).
 *
 * O sistema anterior (SQLite: clients/orders/order_items/payments)
 * entra primeiro em staging com o payload preservado; a migração
 * então cria, uma única vez por legacy_id:
 * - cliente (source 'migracao'), contatos normalizados e aniversário;
 *   duplicidade por telefone/e-mail vincula ao cadastro existente;
 * - encomenda como documento único já convertido (número próprio,
 *   origin 'migracao'), itens com preço congelado do antigo
 *   (price_source 'migracao'), receita antiga mapeada para
 *   produto/variação quando o staging de receitas já vinculou;
 * - pagamentos imutáveis idempotentes, comprovante/referência em
 *   base64 validados por conteúdo virando anexo privado;
 * - stockDeducted antigo vira stock_status 'legado_baixado' — nunca
 *   baixa de novo; encomenda ativa não baixada fica 'nao_reservado'
 *   para completar a reserva pela ação normal.
 *
 * Exemplo rotulado nunca migra como dado real. Total antigo é
 * conferido contra itens/desconto/taxa recalculados em centavos:
 * divergência é relatada (o total gravado é o recalculado, nunca o
 * do navegador antigo). Status desconhecido, cliente ausente, item
 * inválido e pagamento inválido viram pendência relatada no
 * staging — nunca dado inventado. Reexecutar não duplica.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  normalizeEmail, normalizePhoneBR, validateBirthday,
} from "@/lib/domain/customers";
import { Dec } from "@/lib/domain/decimal";
import {
  summarizePayments,
} from "@/lib/domain/sales-payments";
import {
  centsToNumeric, computeDepositRequiredCents, computeSalesTotals,
  fromCents, toCents,
} from "@/lib/domain/sales-totals";
import {
  yearInTimezone, zonedTimeToUtc,
} from "@/lib/domain/sales";
import { ApiError } from "@/lib/validation";
import {
  audit, requireAdmin, roleOf, type Ctx,
} from "@/lib/repositories";
import {
  insertEventTx, settingsTx,
} from "@/lib/repositories/sales";
import { syncProductionDemands }
  from "@/lib/repositories/production";
import { rereadRowTx }
  from "@/lib/repositories/permissions";
import {
  removeAttachmentFile, sanitizeOriginalName, saveAttachmentFile,
  sha256Hex, sniffAttachment, MAX_ATTACHMENT_BYTES,
} from "@/lib/storage/attachments";

export interface LegacySalesData {
  clients: any[];
  orders: any[];
  orderItems: any[];
  payments: any[];
}

export interface StagingSalesReport {
  customers: { migrated: number; alreadyMigrated: number;
    skippedExamples: number;
    pending: { legacyId: string; reason: string }[] };
  orders: { migrated: number; alreadyMigrated: number;
    skippedExamples: number;
    pending: { legacyId: string; reason: string }[] };
  payments: { migrated: number; alreadyMigrated: number;
    skippedExamples: number;
    pending: { legacyId: string; reason: string }[] };
  totalsDivergences: { legacyId: string; legacyTotal: number;
    computedTotal: number }[];
  attachments: { migrated: number;
    pending: { legacyId: string; reason: string }[] };
  // Fase 6, etapa 1: demandas geradas das encomendas migradas
  // (backfill idempotente, sem movimentar estoque).
  productionDemands: { created: number; updated: number;
    cancelled: number; warnings: number };
  notes: string[];
}

const emptySection = () => ({
  migrated: 0, alreadyMigrated: 0, skippedExamples: 0,
  pending: [] as { legacyId: string; reason: string }[],
});

const isExampleText = (v: unknown) =>
  /\(exemplo\)|cliente de exemplo|exemplo\s*[—-]/i
    .test(String(v ?? ""));
const isExampleCustomer = (p: any) =>
  p?.isExample === true || p?.example === true
  || isExampleText(p?.name) || isExampleText(p?.notes);
const clean = (v: unknown) => {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
};
const hashPayload = (v: unknown) => createHash("sha256")
  .update(JSON.stringify(v)).digest("hex");

/** Data antiga: ISO com fuso, ou parede no fuso da empresa. */
function parseLegacyDate(
  raw: unknown, timezone: string,
): Date | null {
  const s = clean(raw);
  if (!s) return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m = s.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    return zonedTimeToUtc({
      year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
      hour: Number(m[4]), minute: Number(m[5]),
      second: Number(m[6] ?? 0),
    }, timezone);
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseBirthday(raw: unknown) {
  const s = clean(raw);
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    return { year: Number(m[1]), month: Number(m[2]),
      day: Number(m[3]) };
  }
  m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) {
    return { year: Number(m[3]), month: Number(m[2]),
      day: Number(m[1]) };
  }
  m = s.match(/^(\d{2})\/(\d{2})$/);
  if (m) return { year: null, month: Number(m[2]), day: Number(m[1]) };
  return null;
}

/**
 * Carrega o SQLite antigo para o staging (idempotente por legacy_id;
 * payload atualizado, status de migração preservado).
 */
export async function loadLegacySalesStaging(
  db: Database, ctx: Ctx, data: LegacySalesData,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const itemsByOrder = new Map<string, any[]>();
    for (const item of data.orderItems ?? []) {
      const key = String(item.orderId);
      itemsByOrder.set(key, [...(itemsByOrder.get(key) ?? []), item]);
    }
    let customers = 0;
    let orders = 0;
    let payments = 0;
    for (const client of data.clients ?? []) {
      await tx.query(
        `insert into public.legacy_staging_customers(
           company_id, legacy_id, payload)
         values ($1,$2,$3::jsonb)
         on conflict (company_id, legacy_id)
         do update set payload=excluded.payload`,
        [ctx.companyId, String(client.id), JSON.stringify(client)]);
      customers++;
    }
    for (const order of data.orders ?? []) {
      const payload = { ...order,
        items: itemsByOrder.get(String(order.id)) ?? [] };
      await tx.query(
        `insert into public.legacy_staging_sales_orders(
           company_id, legacy_id, payload)
         values ($1,$2,$3::jsonb)
         on conflict (company_id, legacy_id)
         do update set payload=excluded.payload`,
        [ctx.companyId, String(order.id), JSON.stringify(payload)]);
      orders++;
    }
    for (const payment of data.payments ?? []) {
      await tx.query(
        `insert into public.legacy_staging_sales_payments(
           company_id, legacy_id, legacy_order_id, payload)
         values ($1,$2,$3,$4::jsonb)
         on conflict (company_id, legacy_id)
         do update set payload=excluded.payload,
           legacy_order_id=excluded.legacy_order_id`,
        [ctx.companyId, String(payment.id),
          payment.orderId === null || payment.orderId === undefined
            ? null : String(payment.orderId),
          JSON.stringify(payment)]);
      payments++;
    }
    await audit(tx, ctx, "load_legacy_sales_staging",
      "legacy_staging_sales_orders", null,
      { customers, orders, payments });
    return { customers, orders, payments };
  });
}

async function markStagingTx(
  tx: Tx, ctx: Ctx, table: string, stagingId: string,
  status: string, migratedId: string | null, notes: string | null,
  migratedColumn: string,
) {
  await tx.query(
    `update public.${table}
     set migration_status=$3, ${migratedColumn}=$4,
         migration_notes=$5,
         migrated_at = case when $3='migrado' then now()
           else migrated_at end
     where company_id=$1 and id=$2`,
    [ctx.companyId, stagingId, status, migratedId, notes]);
}

async function migrateCustomerRow(
  db: Database, ctx: Ctx, staging: any, report: StagingSalesReport,
) {
  const payload = staging.payload ?? {};
  const section = report.customers;
  if (staging.migration_status === "migrado") {
    section.alreadyMigrated++;
    return;
  }
  if (isExampleCustomer(payload)) {
    section.skippedExamples++;
    const reason = "exemplo_rotulado: exemplo nunca migra como "
      + "cliente real";
    await db.asUser(ctx.identity ?? ctx.userId, (tx) => markStagingTx(tx, ctx,
      "legacy_staging_customers", staging.id, "ignorado_exemplo",
      null, reason, "migrated_customer_id"));
    section.pending.push({ legacyId: staging.legacy_id, reason });
    return;
  }
  try {
    const outcome = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`legacy-customer:${ctx.companyId}:${staging.id}`]);
      const fresh = (await tx.query(
        `select migration_status, migrated_customer_id
         from public.legacy_staging_customers
         where company_id=$1 and id=$2`,
        [ctx.companyId, staging.id])).rows[0] as any;
      if (fresh?.migration_status === "migrado") {
        return { status: "ja_migrado" as const };
      }
      const name = clean(payload.name);
      if (!name) {
        throw new ApiError(409, "pendencia_migracao",
          "cliente_sem_nome: cadastro antigo sem nome");
      }
      const notes: string[] = [];
      const phone = normalizePhoneBR(clean(payload.phone));
      const email = normalizeEmail(clean(payload.email));
      if (clean(payload.phone) && !phone.valid) {
        notes.push(`telefone antigo inválido não migrado: `
          + `${payload.phone}`);
      }
      if (clean(payload.email) && !email.valid) {
        notes.push(`e-mail antigo inválido não migrado: `
          + `${payload.email}`);
      }
      // Já migrado antes (legacy_id) ou duplicidade por contato:
      // vincula ao cadastro existente, nunca duplica a pessoa.
      let customer = (await tx.query(
        `select id from public.customers_operational
         where company_id=$1 and legacy_id=$2 and deleted_at is null`,
        [ctx.companyId, staging.legacy_id])).rows[0] as any;
      let linkedDuplicate = false;
      if (!customer && (phone.normalized || email.normalized)) {
        customer = (await tx.query(
          `select c.id from public.customers_operational c
           join public.customer_contacts_operational cc
             on cc.company_id=c.company_id and cc.customer_id=c.id
             and cc.deleted_at is null
           where c.company_id=$1 and c.deleted_at is null
             and c.anonymized_at is null
             and (($2::text is not null
                   and cc.kind in ('whatsapp','telefone')
                   and cc.normalized_value=$2)
               or ($3::text is not null and cc.kind='email'
                   and cc.normalized_value=$3))
           order by c.created_at limit 1`,
          [ctx.companyId, phone.normalized, email.normalized],
        )).rows[0] as any;
        linkedDuplicate = !!customer;
      }
      if (!customer) {
        const birthday = parseBirthday(payload.birthday);
        const birthdayValid = birthday
          && !validateBirthday(birthday);
        if (clean(payload.birthday) && !birthdayValid) {
          notes.push(`aniversário antigo inválido não migrado: `
            + `${payload.birthday}`);
        }
        customer = (await tx.query(
          `insert into public.customers(
             company_id, name, status, source, birthday_month,
             birthday_day, birthday_year, preferences, notes,
             legacy_id, created_by)
           values ($1,$2,'ativo','migracao',$3,$4,$5,$6,$7,$8,$9)
           returning id`,
          [ctx.companyId, name,
            birthdayValid ? birthday!.month : null,
            birthdayValid ? birthday!.day : null,
            birthdayValid ? birthday!.year : null,
            clean(payload.preferences), clean(payload.notes),
            staging.legacy_id, ctx.userId])).rows[0] as any;
        if (phone.valid && phone.normalized) {
          await tx.query(
            `insert into public.customer_contacts(
               company_id, customer_id, kind, value,
               normalized_value, is_primary, can_message)
             values ($1,$2,'whatsapp',$3,$4,true,true)`,
            [ctx.companyId, customer.id, clean(payload.phone),
              phone.normalized]);
        }
        if (email.valid && email.normalized) {
          await tx.query(
            `insert into public.customer_contacts(
               company_id, customer_id, kind, value,
               normalized_value, is_primary, can_message)
             values ($1,$2,'email',$3,$4,$5,true)`,
            [ctx.companyId, customer.id, clean(payload.email),
              email.normalized, !phone.valid]);
        }
      }
      const note = [
        linkedDuplicate
          ? "Duplicidade por telefone/e-mail: vinculado ao "
            + "cadastro existente."
          : "Cliente migrado do sistema anterior.",
        ...notes,
      ].join(" ");
      await markStagingTx(tx, ctx, "legacy_staging_customers",
        staging.id, "migrado", customer.id, note,
        "migrated_customer_id");
      await audit(tx, ctx, "migrate_legacy_customer",
        "legacy_staging_customers", staging.id,
        { legacyId: staging.legacy_id, customerId: customer.id,
          linkedDuplicate });
      if (notes.length > 0) report.notes.push(
        `Cliente legado ${staging.legacy_id}: ${notes.join("; ")}`);
      return { status: "migrado" as const };
    });
    if (outcome.status === "ja_migrado") section.alreadyMigrated++;
    else section.migrated++;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    await db.asUser(ctx.identity ?? ctx.userId, (tx) => markStagingTx(tx, ctx,
      "legacy_staging_customers", staging.id, "pendencia", null,
      reason, "migrated_customer_id")).catch(() => {});
    section.pending.push({ legacyId: staging.legacy_id, reason });
  }
}

const STATUS_MAP: Record<string, string> = {
  novo: "aguardando_sinal",
  aguardando_sinal: "aguardando_sinal",
  confirmado: "confirmado",
  producao: "em_producao",
  em_producao: "em_producao",
  pronto: "pronto",
  entregue: "entregue",
  cancelado: "cancelado",
};

async function saveLegacyAttachmentTx(
  tx: Tx, ctx: Ctx, input: {
    orderId: string; purpose: string; legacyId: string;
    fileName: unknown; fileData: unknown; savedPaths: string[];
  },
): Promise<string | null> {
  const existing = (await tx.query(
    `select id from public.sales_attachments_operational
     where company_id=$1 and legacy_id=$2 and deleted_at is null`,
    [ctx.companyId, input.legacyId])).rows[0] as any;
  if (existing) return existing.id;
  const raw = clean(input.fileData);
  if (!raw) return null;
  const base64 = raw.includes(",")
    ? raw.slice(raw.indexOf(",") + 1) : raw;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64, "base64");
  } catch {
    throw new ApiError(409, "pendencia_migracao",
      "anexo_base64_invalido: arquivo antigo ilegível");
  }
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(409, "pendencia_migracao",
      "anexo_tamanho_invalido: arquivo antigo vazio ou acima de 10 MB");
  }
  const mime = sniffAttachment(bytes);
  if (!mime) {
    throw new ApiError(409, "pendencia_migracao",
      "anexo_tipo_invalido: conteúdo antigo não é JPG/PNG/WebP/PDF");
  }
  const path = saveAttachmentFile(ctx.companyId, "encomenda",
    input.orderId, bytes, mime);
  input.savedPaths.push(path);
  const row = (await tx.query(
    `insert into public.sales_attachments(
       company_id, sales_order_id, purpose, storage_path,
       original_name, mime_type, size_bytes, sha256, legacy_id,
       uploaded_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [ctx.companyId, input.orderId, input.purpose, path,
      sanitizeOriginalName(clean(input.fileName) ?? "anexo-antigo",
        mime),
      mime, bytes.length, sha256Hex(bytes), input.legacyId,
      ctx.userId])).rows[0] as any;
  return row.id;
}

async function migrateOrderRow(
  db: Database, ctx: Ctx, staging: any, report: StagingSalesReport,
  attemptedPayments: Set<string> = new Set(),
) {
  const payload = staging.payload ?? {};
  const section = report.orders;
  if (staging.migration_status === "migrado") {
    section.alreadyMigrated++;
    return;
  }
  const savedPaths: string[] = [];
  try {
    const outcome = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`legacy-order:${ctx.companyId}:${staging.id}`]);
      const fresh = (await tx.query(
        `select migration_status, migrated_sales_order_id
         from public.legacy_staging_sales_orders
         where company_id=$1 and id=$2`,
        [ctx.companyId, staging.id])).rows[0] as any;
      if (fresh?.migration_status === "migrado") {
        return { status: "ja_migrado" as const };
      }
      const already = (await tx.query(
        `select id from public.sales_orders_operational
         where company_id=$1 and legacy_id=$2`,
        [ctx.companyId, staging.legacy_id])).rows[0] as any;
      if (already) {
        await markStagingTx(tx, ctx, "legacy_staging_sales_orders",
          staging.id, "migrado", already.id,
          "Encomenda já migrada (legacy_id).",
          "migrated_sales_order_id");
        return { status: "ja_migrado" as const };
      }
      const finalStatus = STATUS_MAP[
        String(payload.status ?? "novo").trim().toLowerCase()];
      if (!finalStatus) {
        throw new ApiError(409, "pendencia_migracao",
          `status_desconhecido: status antigo "${payload.status}" `
          + "sem mapeamento");
      }
      if (payload.clientId === null
        || payload.clientId === undefined) {
        throw new ApiError(409, "pendencia_migracao",
          "cliente_ausente: encomenda antiga sem cliente vinculado");
      }
      const customerStaging = (await tx.query(
        `select migration_status, migrated_customer_id
         from public.legacy_staging_customers
         where company_id=$1 and legacy_id=$2`,
        [ctx.companyId, String(payload.clientId)])).rows[0] as any;
      if (!customerStaging?.migrated_customer_id) {
        if (customerStaging?.migration_status
          === "ignorado_exemplo") {
          return { status: "exemplo" as const };
        }
        throw new ApiError(409, "pendencia_migracao",
          "cliente_nao_migrado: migre o cliente antes da encomenda");
      }
      const customerId = customerStaging.migrated_customer_id;
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (items.length === 0) {
        throw new ApiError(409, "pendencia_migracao",
          "sem_itens: encomenda antiga sem itens não vira documento "
          + "com total inventado");
      }
      const settings = await settingsTx(tx, ctx);
      const discountCents = toCents(
        Math.max(Number(payload.discount) || 0, 0));
      const deliveryFeeCents = toCents(
        Math.max(Number(payload.deliveryFee) || 0, 0));
      const fulfillmentRaw = String(
        payload.fulfillment ?? "retirada").trim().toLowerCase();
      const fulfillment = fulfillmentRaw === "entrega"
        ? "entrega" : "retirada";
      if (fulfillment === "retirada" && deliveryFeeCents > 0) {
        throw new ApiError(409, "pendencia_migracao",
          "taxa_sem_entrega: taxa de entrega em retirada antiga; "
          + "confira manualmente");
      }
      const totals = computeSalesTotals(items.map((item: any) => ({
        quantity: String(item.qty ?? 1),
        unitPrice: centsToNumeric(toCents(
          Math.max(Number(item.unitPrice) || 0, 0))),
      })), {
        orderDiscountType: "valor",
        orderDiscountValue: centsToNumeric(discountCents),
        deliveryFee: centsToNumeric(deliveryFeeCents),
        fulfillment,
      });
      const legacyTotalCents = toCents(Number(payload.total) || 0);
      const divergence = legacyTotalCents !== totals.totalCents
        ? { legacyId: staging.legacy_id,
            legacyTotal: fromCents(legacyTotalCents),
            computedTotal: fromCents(totals.totalCents) }
        : null;

      // Pagamentos antigos conhecidos: sinal/saldo para o status de
      // pagamento e para não reverter confirmação histórica.
      const stagingPayments = (await tx.query(
        `select payload from public.legacy_staging_sales_payments
         where company_id=$1 and legacy_order_id=$2`,
        [ctx.companyId, staging.legacy_id])).rows as any[];
      const paidCents = stagingPayments.reduce((sum, r) => {
        const kind = String(r.payload?.kind ?? "sinal")
          .trim().toLowerCase();
        return ["sinal", "saldo", "parcial"].includes(kind)
          ? sum + toCents(Math.max(Number(r.payload?.amount) || 0, 0))
          : sum;
      }, 0);
      const depositCents = computeDepositRequiredCents(
        totals.totalCents, {
          pct: settings.depositRequiredPct,
          minAmount: settings.depositMinAmount,
        });
      const createdAt = parseLegacyDate(payload.createdAt,
        settings.timezone) ?? new Date();
      const scheduledAt = parseLegacyDate(payload.deliveryAt,
        settings.timezone);
      const year = yearInTimezone(createdAt, settings.timezone);
      const numberRow = (await tx.query(
        `insert into public.sales_document_counters(
           company_id, document_kind, year, next_number)
         values ($1,'encomenda',$2,2)
         on conflict (company_id, document_kind, year)
         do update set next_number =
           public.sales_document_counters.next_number + 1
         returning next_number - 1 as number`,
        [ctx.companyId, year])).rows[0] as any;
      const customer = (await tx.query(
        `select c.name, cc.kind, cc.normalized_value, cc.can_message
         from public.customers_operational c
         left join public.customer_contacts_operational cc
           on cc.company_id=c.company_id and cc.customer_id=c.id
           and cc.deleted_at is null and cc.is_primary
         where c.company_id=$1 and c.id=$2`,
        [ctx.companyId, customerId])).rows[0] as any;
      const address = clean(payload.address);
      const notes = [clean(payload.notes),
        clean(payload.referenceText)
          ? `Referência (sistema anterior): `
            + `${clean(payload.referenceText)}` : null,
      ].filter(Boolean).join("\n") || null;
      const waiveDeposit = finalStatus !== "aguardando_sinal"
        && finalStatus !== "cancelado"
        && paidCents < depositCents;
      const intermediate = finalStatus === "aguardando_sinal"
        ? "aguardando_sinal" : "confirmado";
      const paymentSummary = summarizePayments({
        documentKind: "encomenda", status: finalStatus,
        totalCents: totals.totalCents,
        depositRequiredCents: depositCents,
        totals: {
          grossPaidCents: paidCents, refundedCents: 0,
          reversedCents: 0, settlementsCents: 0,
          creditSettlementsCents: 0, netPaidCents: paidCents,
        },
      });
      const insertedOrder = (await tx.query(
        `insert into public.sales_orders(
           company_id, customer_id, document_kind, status, origin,
           order_number, order_year, fulfillment,
           scheduled_start_at, customer_snapshot,
           delivery_address_snapshot, settings_snapshot,
           subtotal_amount, item_discount_amount,
           order_discount_type, order_discount_value,
           order_discount_amount, delivery_fee_amount, total_amount,
           deposit_required_amount, deposit_required_pct_snapshot,
           deposit_waived_at, deposit_waived_by,
           deposit_waiver_reason, payment_status, stock_status,
           notes, internal_notes, legacy_id, created_by, updated_by,
           created_at, timezone_snapshot)
         values ($1,$2,'encomenda',$3,'migracao',$4,$5,$6,$7,
           $8::jsonb,$9::jsonb,$10::jsonb,$11,0,'valor',$12,$12,$13,
           $14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$25,$26,
           $27)
         returning id`,
        [ctx.companyId, customerId, intermediate,
          Number(numberRow.number), year, fulfillment,
          scheduledAt?.toISOString() ?? null,
          JSON.stringify({
            customerId, name: customer?.name ?? null,
            contactKind: customer?.kind ?? null,
            contactNormalized: customer?.normalized_value ?? null,
            canMessage: customer?.can_message ?? null,
            migrated: true,
          }),
          fulfillment === "entrega" && address
            ? JSON.stringify({ label: "Migrado", street: address })
            : null,
          JSON.stringify({
            timezone: settings.timezone,
            depositRequiredPct: settings.depositRequiredPct,
            depositMinAmount: settings.depositMinAmount,
            allowConfirmWithShortage:
              settings.allowConfirmWithShortage,
            allowDeliveryWithBalance:
              settings.allowDeliveryWithBalance,
            migrated: true,
          }),
          centsToNumeric(totals.subtotalCents),
          centsToNumeric(totals.orderDiscountCents),
          centsToNumeric(deliveryFeeCents),
          centsToNumeric(totals.totalCents),
          centsToNumeric(depositCents),
          settings.depositRequiredPct,
          waiveDeposit ? createdAt.toISOString() : null,
          waiveDeposit ? ctx.userId : null,
          waiveDeposit
            ? "Migração: encomenda antiga já estava confirmada "
              + "sem sinal suficiente registrado."
            : null,
          paymentSummary.paymentStatus,
          payload.stockDeducted ? "legado_baixado" : "nao_reservado",
          notes,
          `Migrada do sistema anterior (legado `
            + `${staging.legacy_id}, status ${payload.status}).`
            + (divergence
              ? ` Total antigo ${divergence.legacyTotal} divergia `
                + `do recalculado ${divergence.computedTotal}.`
              : ""),
          staging.legacy_id, ctx.userId, createdAt.toISOString(),
          settings.timezone])).rows[0] as any;
      // 2.7: relê pela view operacional mascarada.
      const order = await rereadRowTx(
        tx, ctx, "sales_orders", insertedOrder.id);

      // Itens: receita antiga mapeada p/ produto/variação quando o
      // staging de receitas vinculou; senão personalizado com a
      // descrição antiga. Preço é o congelado do antigo.
      let hasStockControl = false;
      for (const [index, item] of items.entries()) {
        const qty = Dec.from(String(item.qty ?? 1));
        if (!qty.isPositive()) {
          throw new ApiError(409, "pendencia_migracao",
            `item_invalido: quantidade antiga inválida no item `
            + `${item.id ?? index}`);
        }
        let variant: any = null;
        if (item.recipeId !== null && item.recipeId !== undefined) {
          variant = (await tx.query(
            `select v.id as variant_id, v.name as variant_name,
                    v.sku, v.size_label, v.yield_qty,
                    p.id as product_id, p.name as product_name,
                    p.product_type
             from public.legacy_staging_recipes st
             join public.products p
               on p.company_id=st.company_id and p.id=st.product_id
               and p.deleted_at is null
             join public.product_variants_operational v
               on v.company_id=p.company_id and v.product_id=p.id
               and v.deleted_at is null
             where st.company_id=$1 and st.legacy_id=$2
             order by v.sort_order, v.created_at limit 1`,
            [ctx.companyId, String(item.recipeId)])).rows[0] as any;
        }
        let recipeLink: any = null;
        let stockItem: any = null;
        if (variant) {
          recipeLink = (await tx.query(
            `select l.*, rv.yield_qty as recipe_yield_qty
             from public.product_variant_recipes l
             left join public.recipe_versions_operational rv
               on rv.company_id=l.company_id
               and rv.id=l.recipe_version_id
             where l.company_id=$1 and l.product_variant_id=$2
               and l.deleted_at is null
             order by l.is_primary desc, l.created_at limit 1`,
            [ctx.companyId, variant.variant_id])).rows[0] as any;
          stockItem = (await tx.query(
            `select id, item_kind, track_stock
             from public.stock_items
             where company_id=$1 and product_variant_id=$2
               and deleted_at is null`,
            [ctx.companyId, variant.variant_id])).rows[0] as any;
        }
        const mode = !variant ? "sem_controle"
          : variant.product_type === "revenda"
            ? (stockItem?.track_stock ? "revenda" : "sem_controle")
            : recipeLink?.recipe_version_id
              ? "insumos"
              : stockItem?.track_stock
                && stockItem.item_kind === "produto_acabado"
                ? "produto_acabado" : "sem_controle";
        if (mode !== "sem_controle") hasStockControl = true;
        const line = totals.lines[index];
        const description = clean(item.description);
        await tx.query(
          `insert into public.sales_order_items(
             company_id, sales_order_id, item_kind, product_id,
             product_variant_id, recipe_id, recipe_version_id,
             stock_item_id, name_snapshot, variant_name_snapshot,
             size_label_snapshot, sku_snapshot,
             description_snapshot, quantity, unit_price,
             gross_amount, discount_amount, net_amount,
             price_source, recipe_scale_factor, recipe_yield_qty,
             variant_yield_qty, stock_consumption_mode, sort_order)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
             $15,$16,0,$16,'migracao',$17,$18,$19,$20,$21)`,
          [ctx.companyId, order.id,
            variant ? "catalogo" : "personalizado",
            variant?.product_id ?? null,
            variant?.variant_id ?? null,
            recipeLink?.recipe_id ?? null,
            recipeLink?.recipe_version_id ?? null,
            stockItem?.id ?? null,
            variant?.product_name
              ?? description ?? `Item migrado ${item.id ?? index + 1}`,
            variant?.variant_name ?? null,
            variant?.size_label ?? null, variant?.sku ?? null,
            variant ? description
              : (description
                ?? `Item migrado ${item.id ?? index + 1}`),
            qty.toString(),
            centsToNumeric(toCents(
              Math.max(Number(item.unitPrice) || 0, 0))),
            centsToNumeric(line.grossCents ?? 0),
            recipeLink ? Number(recipeLink.scale_factor) : null,
            recipeLink?.recipe_yield_qty === null
              || recipeLink?.recipe_yield_qty === undefined
              ? null : Number(recipeLink.recipe_yield_qty),
            variant?.yield_qty === null
              || variant?.yield_qty === undefined
              ? null : Number(variant.yield_qty),
            mode, index]);
      }
      if (!payload.stockDeducted && !hasStockControl) {
        await tx.query(
          `update public.sales_orders
           set stock_status='nao_aplicavel', version=version+1,
               updated_by=$3
           where company_id=$1 and id=$2`,
          [ctx.companyId, order.id, ctx.userId]);
        order.version += 1;
        order.stock_status = "nao_aplicavel";
      }
      if (!payload.stockDeducted
        && ["entregue", "cancelado"].includes(finalStatus)) {
        // Entregue/cancelada sem baixa registrada no antigo: não
        // baixa retroativo; fica registrado no relatório.
        await tx.query(
          `update public.sales_orders
           set stock_status='nao_aplicavel', version=version+1,
               updated_by=$3
           where company_id=$1 and id=$2`,
          [ctx.companyId, order.id, ctx.userId]);
        order.version += 1;
        report.notes.push(`Encomenda legada ${staging.legacy_id}: `
          + `${finalStatus} sem stockDeducted no sistema anterior; `
          + "nenhuma baixa retroativa foi feita.");
      }

      // Referência antiga em base64 vira anexo privado validado.
      if (clean(payload.referenceFileData)) {
        try {
          const attachmentId = await saveLegacyAttachmentTx(tx, ctx, {
            orderId: order.id, purpose: "referencia",
            legacyId: `order:${staging.legacy_id}:reference`,
            fileName: payload.referenceFileName,
            fileData: payload.referenceFileData, savedPaths,
          });
          if (attachmentId) report.attachments.migrated++;
        } catch (e) {
          report.attachments.pending.push({
            legacyId: staging.legacy_id,
            reason: e instanceof Error ? e.message : String(e),
          });
        }
      }

      // Pagamentos históricos entram antes do status final (a
      // máquina de status barra pagamento novo em cancelada, mas o
      // histórico precisa ser preservado). Pagamento inválido vira
      // pendência dele, sem derrubar a encomenda.
      const paymentRows = (await tx.query(
        `select * from public.legacy_staging_sales_payments
         where company_id=$1 and legacy_order_id=$2
           and migration_status <> 'migrado'
         order by created_at, legacy_id`,
        [ctx.companyId, staging.legacy_id])).rows as any[];
      for (const paymentRow of paymentRows) {
        attemptedPayments.add(paymentRow.legacy_id);
        try {
          await tx.query("savepoint legacy_payment");
          const result = await insertLegacyPaymentTx(tx, ctx,
            { ...order, status: intermediate }, paymentRow, report,
            savedPaths);
          await tx.query("release savepoint legacy_payment");
          if (result === "migrado") report.payments.migrated++;
          else report.payments.alreadyMigrated++;
        } catch (e) {
          await tx.query("rollback to savepoint legacy_payment");
          await tx.query("release savepoint legacy_payment");
          const reason = e instanceof Error ? e.message : String(e);
          await markStagingTx(tx, ctx,
            "legacy_staging_sales_payments", paymentRow.id,
            "pendencia", null, reason, "migrated_payment_id");
          report.payments.pending.push({
            legacyId: paymentRow.legacy_id, reason });
        }
      }

      // Status final pelas transições válidas (trigger confere).
      const path: Record<string, string[]> = {
        aguardando_sinal: [],
        confirmado: [],
        em_producao: ["em_producao"],
        pronto: ["pronto"],
        entregue: ["pronto", "entregue"],
        cancelado: ["cancelado"],
      };
      let current = intermediate;
      for (const next of path[finalStatus] ?? []) {
        await tx.query(
          // 2.7: valores atuais por parâmetro (autorrefência a
          // coluna sensível na base é negada pelo grant).
          `update public.sales_orders
           set status=$3, version=version+1, updated_by=$4,
               delivered_at = case when $3='entregue'
                 then coalesce($6::timestamptz, $5::timestamptz)
                 else $7::timestamptz end,
               delivered_by = case when $3='entregue' then $4
                 else $8::uuid end,
               cancelled_at = case when $3='cancelado'
                 then $5::timestamptz else $9::timestamptz end,
               cancelled_by = case when $3='cancelado' then $4
                 else $10::uuid end,
               cancellation_reason_code = case when $3='cancelado'
                 then 'outro' else $11 end,
               cancellation_notes = case when $3='cancelado'
                 then 'Cancelada no sistema anterior (migração).'
                 else $12 end
           where company_id=$1 and id=$2`,
          [ctx.companyId, order.id, next, ctx.userId,
            createdAt.toISOString(),
            order.scheduled_start_at ?? null,
            order.delivered_at ?? null, order.delivered_by ?? null,
            order.cancelled_at ?? null, order.cancelled_by ?? null,
            order.cancellation_reason_code ?? null,
            order.cancellation_notes ?? null]);
        current = next;
      }
      void current;
      await insertEventTx(tx, ctx, order.id, "migrado", null,
        finalStatus, {
          summary: {
            legacyId: staging.legacy_id,
            legacyStatus: payload.status,
            stockDeducted: !!payload.stockDeducted,
            totalAmount: fromCents(totals.totalCents),
            divergence,
          },
        });
      await markStagingTx(tx, ctx, "legacy_staging_sales_orders",
        staging.id, "migrado", order.id,
        divergence
          ? `Migrada com divergência de total: antigo `
            + `${divergence.legacyTotal}, recalculado `
            + `${divergence.computedTotal}.`
          : "Encomenda migrada e total conferido.",
        "migrated_sales_order_id");
      await audit(tx, ctx, "migrate_legacy_order",
        "legacy_staging_sales_orders", staging.id,
        { legacyId: staging.legacy_id, salesOrderId: order.id,
          finalStatus, divergence });
      if (divergence) report.totalsDivergences.push(divergence);
      return { status: "migrado" as const };
    });
    if (outcome.status === "ja_migrado") section.alreadyMigrated++;
    else if (outcome.status === "exemplo") {
      section.skippedExamples++;
      const reason = "exemplo_rotulado: encomenda de cliente de "
        + "exemplo não migra";
      await db.asUser(ctx.identity ?? ctx.userId, (tx) => markStagingTx(tx, ctx,
        "legacy_staging_sales_orders", staging.id,
        "ignorado_exemplo", null, reason,
        "migrated_sales_order_id"));
      section.pending.push({ legacyId: staging.legacy_id, reason });
    } else section.migrated++;
  } catch (e) {
    for (const path of savedPaths) removeAttachmentFile(path);
    const reason = e instanceof Error ? e.message : String(e);
    await db.asUser(ctx.identity ?? ctx.userId, (tx) => markStagingTx(tx, ctx,
      "legacy_staging_sales_orders", staging.id, "pendencia", null,
      reason, "migrated_sales_order_id")).catch(() => {});
    section.pending.push({ legacyId: staging.legacy_id, reason });
  }
}

const PAYMENT_KIND_MAP: Record<string, string> = {
  sinal: "sinal", saldo: "saldo", parcial: "parcial",
  reembolso: "reembolso",
};
function paymentMethod(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (s.includes("pix")) return "pix";
  if (s.includes("dinheiro") || s.includes("especie")) {
    return "dinheiro";
  }
  if (s.includes("credito")) return "cartao_credito";
  if (s.includes("debito")) return "cartao_debito";
  if (s.includes("transfer")) return "transferencia";
  if (s.includes("cartao")) return "cartao_credito";
  return "outro";
}

/**
 * Insere um pagamento antigo (idempotente por legacy_id) e marca o
 * staging. Chamado na transação da encomenda — antes do status
 * final, para histórico de cancelada entrar sem violar a máquina
 * de status — e na fase de pagamentos para linhas novas do staging.
 */
async function insertLegacyPaymentTx(
  tx: Tx, ctx: Ctx, order: any, staging: any,
  report: StagingSalesReport, savedPaths: string[],
): Promise<"migrado" | "ja_migrado"> {
  const payload = staging.payload ?? {};
  const already = (await tx.query(
    `select id from public.sales_order_payments_operational
     where company_id=$1 and legacy_id=$2`,
    [ctx.companyId, staging.legacy_id])).rows[0] as any;
  if (already) {
    await markStagingTx(tx, ctx, "legacy_staging_sales_payments",
      staging.id, "migrado", already.id,
      "Pagamento já migrado (legacy_id).", "migrated_payment_id");
    return "ja_migrado";
  }
  const kind = PAYMENT_KIND_MAP[
    String(payload.kind ?? "sinal").trim().toLowerCase()];
  if (!kind) {
    throw new ApiError(409, "pendencia_migracao",
      `tipo_desconhecido: pagamento antigo "${payload.kind}" `
      + "sem mapeamento");
  }
  const amountCents = toCents(Number(payload.amount) || 0);
  if (amountCents <= 0) {
    throw new ApiError(409, "pendencia_migracao",
      "valor_invalido: pagamento antigo sem valor positivo");
  }
  if (order.status === "cancelado" && kind !== "reembolso") {
    throw new ApiError(409, "pendencia_migracao",
      "pagamento_em_cancelada: encomenda já migrada como cancelada; "
      + "lançamento histórico novo exige conferência manual");
  }
  const settings = await settingsTx(tx, ctx);
  const paidAt = parseLegacyDate(payload.paidAt, settings.timezone)
    ?? new Date();
  const notes = [clean(payload.proofText)
    ? `Comprovante (texto, sistema anterior): `
      + `${clean(payload.proofText)}` : null,
    "Pagamento migrado do sistema anterior.",
  ].filter(Boolean).join(" ");
  let proofAttachmentId: string | null = null;
  if (clean(payload.proofFileData)) {
    try {
      proofAttachmentId = await saveLegacyAttachmentTx(tx, ctx, {
        orderId: order.id, purpose: "comprovante",
        legacyId: `payment:${staging.legacy_id}:proof`,
        fileName: payload.proofFileName,
        fileData: payload.proofFileData, savedPaths,
      });
      if (proofAttachmentId) report.attachments.migrated++;
    } catch (e) {
      report.attachments.pending.push({
        legacyId: staging.legacy_id,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const paidBefore = Number((await tx.query(
    `select coalesce(sum(amount),0) as total
     from public.sales_order_payments_operational
     where company_id=$1 and sales_order_id=$2
       and kind in ('sinal','saldo','parcial')`,
    [ctx.companyId, order.id])).rows[0]?.total ?? 0);
  const exceeds = kind !== "reembolso"
    && toCents(String(paidBefore)) + amountCents
      > toCents(String(order.total_amount));
  const payment = (await tx.query(
    `insert into public.sales_order_payments(
       company_id, sales_order_id, kind, amount, method, paid_at,
       received_by, notes, proof_attachment_id, reversal_reason,
       is_customer_credit, credit_reason, idempotency_key,
       payload_hash, legacy_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$7)
     returning id`,
    [ctx.companyId, order.id, kind, centsToNumeric(amountCents),
      paymentMethod(payload.method), paidAt.toISOString(),
      ctx.userId, notes, proofAttachmentId,
      kind === "reembolso"
        ? "Reembolso registrado no sistema anterior (migração)."
        : null,
      exceeds,
      exceeds
        ? "Migração: pagamentos antigos acima do total "
          + "recalculado; excedente como crédito do cliente."
        : null,
      `migracao-pagamento-${staging.legacy_id}`.slice(0, 200),
      hashPayload(payload), staging.legacy_id])).rows[0] as any;
  await insertEventTx(tx, ctx, order.id,
    kind === "reembolso"
      ? "reembolso_registrado" : "pagamento_registrado",
    order.status, order.status, {
      summary: { paymentId: payment.id, kind,
        amount: fromCents(amountCents), migrated: true,
        legacyId: staging.legacy_id },
    });
  await markStagingTx(tx, ctx, "legacy_staging_sales_payments",
    staging.id, "migrado", payment.id, exceeds
      ? "Migrado como crédito do cliente (acima do total)."
      : "Pagamento migrado.", "migrated_payment_id");
  await audit(tx, ctx, "migrate_legacy_payment",
    "legacy_staging_sales_payments", staging.id,
    { legacyId: staging.legacy_id, paymentId: payment.id,
      orderId: order.id, kind, amount: fromCents(amountCents) });
  return "migrado";
}

async function migratePaymentRow(
  db: Database, ctx: Ctx, staging: any, report: StagingSalesReport,
  attemptedPayments: Set<string> = new Set(),
) {
  // Já tentado nesta execução (na transação da encomenda): o
  // resultado já está no relatório, não conta de novo.
  if (attemptedPayments.has(staging.legacy_id)) return;
  const section = report.payments;
  if (staging.migration_status === "migrado") {
    section.alreadyMigrated++;
    return;
  }
  const savedPaths: string[] = [];
  try {
    const outcome = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`legacy-payment:${ctx.companyId}:${staging.id}`]);
      const fresh = (await tx.query(
        `select migration_status from
           public.legacy_staging_sales_payments
         where company_id=$1 and id=$2`,
        [ctx.companyId, staging.id])).rows[0] as any;
      if (fresh?.migration_status === "migrado") {
        return { status: "ja_migrado" as const };
      }
      const orderStaging = (await tx.query(
        `select migration_status, migrated_sales_order_id
         from public.legacy_staging_sales_orders
         where company_id=$1 and legacy_id=$2`,
        [ctx.companyId, staging.legacy_order_id])).rows[0] as any;
      if (!orderStaging?.migrated_sales_order_id) {
        if (orderStaging?.migration_status === "ignorado_exemplo") {
          return { status: "exemplo" as const };
        }
        throw new ApiError(409, "pendencia_migracao",
          "encomenda_nao_migrada: migre a encomenda antes do "
          + "pagamento");
      }
      const order = (await tx.query(
        `select id, status, total_amount from public.sales_orders_operational
         where company_id=$1 and id=$2`,
        [ctx.companyId, orderStaging.migrated_sales_order_id],
      )).rows[0] as any;
      const result = await insertLegacyPaymentTx(tx, ctx, order,
        staging, report, savedPaths);
      return { status: result };
    });
    if (outcome.status === "ja_migrado") section.alreadyMigrated++;
    else if (outcome.status === "exemplo") {
      section.skippedExamples++;
      const reason = "exemplo_rotulado: pagamento de encomenda de "
        + "exemplo não migra";
      await db.asUser(ctx.identity ?? ctx.userId, (tx) => markStagingTx(tx, ctx,
        "legacy_staging_sales_payments", staging.id,
        "ignorado_exemplo", null, reason, "migrated_payment_id"));
      section.pending.push({ legacyId: staging.legacy_id, reason });
    } else section.migrated++;
  } catch (e) {
    for (const path of savedPaths) removeAttachmentFile(path);
    const reason = e instanceof Error ? e.message : String(e);
    await db.asUser(ctx.identity ?? ctx.userId, (tx) => markStagingTx(tx, ctx,
      "legacy_staging_sales_payments", staging.id, "pendencia", null,
      reason, "migrated_payment_id")).catch(() => {});
    section.pending.push({ legacyId: staging.legacy_id, reason });
  }
}

/**
 * Migra clientes -> encomendas -> pagamentos do staging, com
 * relatório conferido. Idempotente: reexecutar devolve
 * alreadyMigrated e não duplica cliente, documento, pagamento nem
 * anexo.
 */
export async function migrateStagingSales(
  db: Database, ctx: Ctx,
): Promise<StagingSalesReport> {
  const report: StagingSalesReport = {
    customers: emptySection(), orders: emptySection(),
    payments: emptySection(), totalsDivergences: [],
    attachments: { migrated: 0, pending: [] },
    productionDemands: { created: 0, updated: 0, cancelled: 0,
      warnings: 0 },
    notes: [],
  };
  const load = async (table: string) => db.asUser(ctx.identity ?? ctx.userId,
    async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      return (await tx.query(
        `select * from public.${table}
         where company_id=$1 order by created_at, legacy_id`,
        [ctx.companyId])).rows as any[];
    });
  for (const row of await load("legacy_staging_customers")) {
    await migrateCustomerRow(db, ctx, row, report);
  }
  const attemptedPayments = new Set<string>();
  for (const row of await load("legacy_staging_sales_orders")) {
    await migrateOrderRow(db, ctx, row, report, attemptedPayments);
  }
  for (const row of await load("legacy_staging_sales_payments")) {
    await migratePaymentRow(db, ctx, row, report, attemptedPayments);
  }
  // payment_status materializado confere com os lançamentos reais
  // (pagamento pendente na migração não deixa status otimista).
  await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const orders = (await tx.query(
      `select o.id, o.status, o.total_amount,
              o.deposit_required_amount, o.payment_status,
              coalesce(sum(case
                when p.kind in ('sinal','saldo','parcial')
                  then p.amount
                when p.kind='reembolso' then -p.amount
                else 0 end), 0) as net_paid,
              coalesce(sum(case when p.kind='reembolso'
                then p.amount else 0 end), 0) as refunded
       from public.sales_orders_operational o
       left join public.sales_order_payments_operational p
         on p.company_id=o.company_id and p.sales_order_id=o.id
       where o.company_id=$1 and o.origin='migracao'
         and o.deleted_at is null
       group by o.id, o.status, o.total_amount,
              o.deposit_required_amount, o.payment_status`,
      [ctx.companyId])).rows as any[];
    for (const order of orders) {
      const summary = summarizePayments({
        documentKind: "encomenda", status: order.status,
        totalCents: toCents(String(order.total_amount)),
        depositRequiredCents:
          toCents(String(order.deposit_required_amount)),
        totals: {
          grossPaidCents: toCents(String(order.net_paid))
            + toCents(String(order.refunded)),
          refundedCents: toCents(String(order.refunded)),
          reversedCents: 0, settlementsCents: 0,
          creditSettlementsCents: 0,
          netPaidCents: toCents(String(order.net_paid)),
        },
      });
      if (summary.paymentStatus !== order.payment_status) {
        await tx.query(
          `update public.sales_orders
           set payment_status=$3, version=version+1, updated_by=$4
           where company_id=$1 and id=$2`,
          [ctx.companyId, order.id, summary.paymentStatus,
            ctx.userId]);
      }
    }
  });
  // Demandas de produção das encomendas migradas (Fase 6, etapa 1):
  // confirmado/em produção geram demanda, pronto/entregue viram
  // histórico concluído sem nova baixa, cancelada não gera.
  // Reexecutar a migração não duplica demanda.
  const { sync } = await syncProductionDemands(db, ctx, {});
  report.productionDemands = {
    created: sync.created, updated: sync.updated,
    cancelled: sync.cancelled, warnings: sync.warnings.length,
  };
  return report;
}
