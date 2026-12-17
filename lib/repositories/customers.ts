/**
 * Repositório de clientes e configurações de venda (Fase 5, etapa 1;
 * plano §2.1, §2.2, §2.9, §3.7, §4 etapa 1).
 *
 * - Empresa sempre do contexto do servidor; RLS vale em toda consulta
 *   (db.asUser) e os papéis são conferidos aqui também (defesa em dobro).
 * - Duplicidade por documento/telefone/e-mail normalizados: documento
 *   repetido nunca entra; contato repetido só com confirmDuplicate
 *   explícito, gravado como compartilhado (is_shared).
 * - Exportação e anonimização são owner/admin e auditadas. Anonimizar
 *   apaga identificadores e contatos/endereços, preservando a linha para
 *   os documentos históricos das próximas etapas.
 * - Auditoria nunca grava documento, telefone, e-mail ou observações.
 * - Histórico é derivado de orçamentos/encomendas reais (etapa 2):
 *   consultas sobre sales_orders/itens, nunca cópia editável. Saldo em
 *   aberto ainda não desconta pagamentos (etapa 3).
 */
import type { Database, Tx } from "@/lib/db/client";
import {
  ANONYMIZED_CUSTOMER_NAME, DEFAULT_SALES_SETTINGS,
  contactDuplicateGroup, formatDocument, formatPhoneBR, maskDocument,
  normalizeContactValue, normalizeTags, normalizeUf, normalizeZipCode,
  validateBirthday, validateDocument, validateSalesSettings,
  type SalesSettings,
} from "@/lib/domain/customers";
import {
  ApiError, type CustomerInput, type SalesSettingsInput,
} from "@/lib/validation";
import {
  audit, mapDbError, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import { capsOf } from "@/lib/repositories/permissions";

// ------------------------------------------------- configurações de venda
function shapeSettings(r: any): SalesSettings & {
  updatedAt: string | null; updatedBy: string | null;
} {
  return {
    timezone: r.timezone,
    quoteValidityDays: Number(r.quote_validity_days),
    depositRequiredPct: Number(r.deposit_required_pct),
    depositMinAmount: Number(r.deposit_min_amount),
    defaultDeliveryFee: Number(r.default_delivery_fee),
    discountLimitPct: Number(r.discount_limit_pct),
    allowConfirmWithShortage: r.allow_confirm_with_shortage,
    allowDeliveryWithBalance: r.allow_delivery_with_balance,
    quoteTerms: r.quote_terms ?? null,
    cancellationTerms: r.cancellation_terms ?? null,
    messageTemplates: r.message_templates ?? {},
    quoteExpiringNoticeDays: Number(r.quote_expiring_notice_days ?? 2),
    birthdayNoticeDays: Number(r.birthday_notice_days ?? 7),
    updatedAt: r.updated_at ?? null,
    updatedBy: r.updated_by ?? null,
  };
}

export async function getSalesSettings(db: Database, ctx: Ctx) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const row = (await tx.query(
      `select * from public.company_sales_settings_operational where company_id=$1`,
      [ctx.companyId])).rows[0] as any;
    if (!row) {
      // Leitura não escreve: sem linha, valem os padrões editáveis.
      return {
        settings: { ...DEFAULT_SALES_SETTINGS, updatedAt: null,
          updatedBy: null },
        isDefault: true, role,
      };
    }
    return { settings: shapeSettings(row), isDefault: false, role };
  });
}

export async function saveSalesSettings(
  db: Database, ctx: Ctx, data: SalesSettingsInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const settings: SalesSettings = {
        timezone: data.timezone,
        quoteValidityDays: data.quoteValidityDays,
        depositRequiredPct: data.depositRequiredPct,
        depositMinAmount: data.depositMinAmount,
        defaultDeliveryFee: data.defaultDeliveryFee,
        discountLimitPct: data.discountLimitPct,
        allowConfirmWithShortage: data.allowConfirmWithShortage,
        allowDeliveryWithBalance: data.allowDeliveryWithBalance,
        quoteTerms: data.quoteTerms?.trim() || null,
        cancellationTerms: data.cancellationTerms?.trim() || null,
        messageTemplates: data.messageTemplates ?? {},
        quoteExpiringNoticeDays: data.quoteExpiringNoticeDays
          ?? DEFAULT_SALES_SETTINGS.quoteExpiringNoticeDays,
        birthdayNoticeDays: data.birthdayNoticeDays
          ?? DEFAULT_SALES_SETTINGS.birthdayNoticeDays,
      };
      const error = validateSalesSettings(settings);
      if (error) throw new ApiError(400, "configuracao_invalida", error);
      const before = (await tx.query(
        `select * from public.company_sales_settings_operational where company_id=$1`,
        [ctx.companyId])).rows[0] as any;
      await tx.query(
        `insert into public.company_sales_settings(
           company_id, timezone, quote_validity_days, deposit_required_pct,
           deposit_min_amount, default_delivery_fee, discount_limit_pct,
           allow_confirm_with_shortage, allow_delivery_with_balance,
           quote_terms, cancellation_terms, message_templates,
           quote_expiring_notice_days, birthday_notice_days, updated_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
         on conflict (company_id) do update set
           timezone=$2,
           quote_validity_days=$3,
           deposit_required_pct=$4,
           deposit_min_amount=$5,
           default_delivery_fee=$6,
           discount_limit_pct=$7,
           allow_confirm_with_shortage=$8,
           allow_delivery_with_balance=$9,
           quote_terms=$10,
           cancellation_terms=$11,
           message_templates=$12,
           quote_expiring_notice_days=$13,
           birthday_notice_days=$14,
           updated_by=$15
         returning company_id`,
        [ctx.companyId, settings.timezone, settings.quoteValidityDays,
          settings.depositRequiredPct, settings.depositMinAmount,
          settings.defaultDeliveryFee, settings.discountLimitPct,
          settings.allowConfirmWithShortage,
          settings.allowDeliveryWithBalance, settings.quoteTerms,
          settings.cancellationTerms,
          JSON.stringify(settings.messageTemplates),
          settings.quoteExpiringNoticeDays, settings.birthdayNoticeDays,
          ctx.userId]);
      // 2.7: relê pela view operacional (sem SELECT sensível
      // na base para returning *).
      const row = (await tx.query(
        `select * from public.company_sales_settings_operational
         where company_id=$1`, [ctx.companyId])).rows[0] as any;
      // Auditoria só com as chaves alteradas (texto de condições/modelos
      // não vai para o log).
      const beforeShaped = before
        ? shapeSettings(before)
        : { ...DEFAULT_SALES_SETTINGS };
      const changed = (Object.keys(settings) as (keyof SalesSettings)[])
        .filter((k) => JSON.stringify(settings[k])
          !== JSON.stringify(beforeShaped[k]));
      await audit(tx, ctx, before ? "update" : "create",
        "company_sales_settings", null, { changed });
      return { settings: shapeSettings(row), isDefault: false };
    });
  } catch (e) { mapCustomerDbError(e); }
}

// ---------------------------------------------------------------- clientes
function shapeCustomer(r: any, opts: { masked?: boolean } = {}) {
  return {
    id: r.id,
    companyId: r.company_id,
    personType: r.person_type,
    name: r.name,
    legalName: r.legal_name ?? null,
    document: opts.masked ? null : (r.document ?? null),
    documentFormatted: opts.masked
      ? maskDocument(r.document) : formatDocument(r.document),
    documentMasked: maskDocument(r.document),
    status: r.status,
    source: r.source,
    birthdayMonth: r.birthday_month ?? null,
    birthdayDay: r.birthday_day ?? null,
    birthdayYear: r.birthday_year ?? null,
    preferences: r.preferences ?? null,
    dietaryRestrictions: r.dietary_restrictions ?? null,
    notes: r.notes ?? null,
    tags: r.tags ?? [],
    marketingConsentAt: r.marketing_consent_at ?? null,
    marketingConsentSource: r.marketing_consent_source ?? null,
    privacyNoticeAckAt: r.privacy_notice_ack_at ?? null,
    anonymizedAt: r.anonymized_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
function shapeContact(r: any) {
  return {
    id: r.id, customerId: r.customer_id, kind: r.kind, value: r.value,
    normalizedValue: r.normalized_value,
    displayValue: r.kind === "email"
      ? r.normalized_value : formatPhoneBR(r.normalized_value),
    isPrimary: r.is_primary, canMessage: r.can_message,
    isShared: r.is_shared, notes: r.notes ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function shapeAddress(r: any) {
  return {
    id: r.id, customerId: r.customer_id, label: r.label,
    zipCode: r.zip_code ?? null, street: r.street ?? null,
    number: r.number ?? null, complement: r.complement ?? null,
    district: r.district ?? null, city: r.city ?? null,
    state: r.state ?? null, reference: r.reference ?? null,
    isDefault: r.is_default,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/**
 * Histórico derivado (plano §2.2): total comprado, última compra etc.
 * são consultas sobre orçamentos/encomendas — nunca cópia editável nem
 * dado inventado. Pagamentos são da etapa 3, então o saldo em aberto é
 * o total das encomendas não encerradas.
 */
async function customerHistoryTx(tx: Tx, ctx: Ctx, customerId: string) {
  const agg = (await tx.query(
    `select
       count(*) filter (where quote_number is not null) as quotes_count,
       count(*) filter (where order_number is not null) as orders_count,
       count(*) filter (where status = 'entregue') as delivered_count,
       count(*) filter (where status = 'cancelado'
         and order_number is not null) as cancelled_count,
       coalesce(sum(total_amount) filter (where status = 'entregue'), 0)
         as total_spent,
       coalesce(sum(greatest(total_amount - net_paid, 0))
         filter (where document_kind = 'encomenda'
         and status in ('aguardando_sinal','confirmado','em_producao',
           'pronto','entregue')), 0) as open_balance,
       coalesce(sum(net_paid) filter (where order_number is not null), 0)
         as total_paid,
       coalesce(sum(greatest(net_paid - settlements, 0))
         filter (where status = 'cancelado'
           and order_number is not null), 0) as refund_pending,
       max(coalesce(converted_at, created_at)) filter
         (where order_number is not null) as last_order_at
     from (
       select o.*,
         coalesce((select sum(case
             when p.kind in ('sinal','saldo','parcial') then p.amount
             when p.kind = 'reembolso' then -p.amount
             when p.kind = 'estorno' and t.kind = 'reembolso'
               then p.amount
             when p.kind = 'estorno'
               and t.kind in ('sinal','saldo','parcial') then -p.amount
             else 0 end)
           from public.sales_order_payments_operational p
           left join public.sales_order_payments_operational t
             on t.company_id = p.company_id and t.id = p.reversal_of_id
           where p.company_id = o.company_id
             and p.sales_order_id = o.id), 0) as net_paid,
         coalesce((select sum(case
             when p.kind in ('retencao','credito') then p.amount
             when p.kind = 'estorno'
               and t.kind in ('retencao','credito') then -p.amount
             else 0 end)
           from public.sales_order_payments_operational p
           left join public.sales_order_payments_operational t
             on t.company_id = p.company_id and t.id = p.reversal_of_id
           where p.company_id = o.company_id
             and p.sales_order_id = o.id), 0) as settlements
       from public.sales_orders_operational o
       where o.company_id=$1 and o.customer_id=$2
         and o.deleted_at is null) s`,
    [ctx.companyId, customerId])).rows[0] as any;
  const frequent = (await tx.query(
    `select i.name_snapshot as name, count(*) as count,
       sum(i.quantity) as quantity
     from public.sales_order_items_operational i
     join public.sales_orders_operational o
       on o.company_id=i.company_id and o.id=i.sales_order_id
     where i.company_id=$1 and o.customer_id=$2
       and i.deleted_at is null and o.deleted_at is null
       and o.order_number is not null and o.status <> 'cancelado'
     group by i.name_snapshot
     order by count(*) desc, sum(i.quantity) desc, i.name_snapshot
     limit 5`,
    [ctx.companyId, customerId])).rows as any[];
  const recent = (await tx.query(
    `select id, document_kind, status, quote_number, quote_year,
       order_number, order_year, total_amount, scheduled_start_at,
       created_at
     from public.sales_orders_operational
     where company_id=$1 and customer_id=$2 and deleted_at is null
     order by created_at desc limit 10`,
    [ctx.companyId, customerId])).rows as any[];
  const label = (prefix: string, year: any, number: any) =>
    year === null || number === null
      ? null
      : `${prefix}-${year}-${String(number).padStart(4, "0")}`;
  return {
    quotesCount: Number(agg.quotes_count),
    ordersCount: Number(agg.orders_count),
    deliveredCount: Number(agg.delivered_count),
    cancelledCount: Number(agg.cancelled_count),
    totalSpent: Number(agg.total_spent),
    openBalance: Number(agg.open_balance),
    totalPaid: Number(agg.total_paid),
    refundPending: Number(agg.refund_pending),
    lastOrderAt: agg.last_order_at
      ? new Date(agg.last_order_at).toISOString() : null,
    frequentProducts: frequent.map((r) => ({
      name: r.name, count: Number(r.count),
      quantity: Number(r.quantity),
    })),
    recentDocuments: recent.map((r) => ({
      id: r.id, documentKind: r.document_kind, status: r.status,
      quoteLabel: label("ORC", r.quote_year, r.quote_number),
      orderLabel: label("ENC", r.order_year, r.order_number),
      totalAmount: Number(r.total_amount),
      scheduledStartAt: r.scheduled_start_at
        ? new Date(r.scheduled_start_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function listCustomers(
  db: Database, ctx: Ctx,
  o: { q: string; page: number; pageSize: number;
    status?: string; source?: string },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const caps = capsOf(tx);
    const digits = o.q.replace(/\D/g, "");
    const params: unknown[] = [ctx.companyId, `%${o.q}%`, digits];
    // Matriz: busca não vira oráculo de documento/contato/nome
    // para quem não pode ver esses dados.
    const nameSearch = caps?.customerNames
      ? `c.name ilike $2 or coalesce(c.legal_name,'') ilike $2 or `
      : "";
    const docSearch = caps?.personalData
      ? `or ($3 <> '' and coalesce(c.document,'') like '%' || $3 || '%') `
      : "or ($3 <> '' and false) ";
    const contactSearch = caps?.contacts
      ? `or exists (select 1 from public.customer_contacts_operational ct
        where ct.company_id=c.company_id and ct.customer_id=c.id
          and ct.deleted_at is null
          and (ct.normalized_value ilike $2
            or ($3 <> '' and ct.normalized_value like '%' || $3 || '%')))`
      : "";
    let where = `c.company_id=$1 and c.deleted_at is null and (
      ${nameSearch}exists (select 1 from unnest(c.tags) t where t ilike $2)
      ${docSearch}${contactSearch})`;
    if (o.status) { params.push(o.status); where += ` and c.status=$${params.length}`; }
    if (o.source) { params.push(o.source); where += ` and c.source=$${params.length}`; }
    const total = Number((await tx.query<{ total: string }>(
      `select count(*) total from public.customers_operational c where ${where}`,
      params)).rows[0]?.total ?? 0);
    const rows = (await tx.query(
      `select c.*,
         pc.kind as primary_contact_kind,
         pc.normalized_value as primary_contact_normalized,
         pc.can_message as primary_contact_can_message,
         da.city as default_city, da.state as default_state
       from public.customers_operational c
       left join lateral (
         select * from public.customer_contacts_operational ct
         where ct.company_id=c.company_id and ct.customer_id=c.id
           and ct.deleted_at is null
         order by ct.is_primary desc, ct.created_at limit 1) pc on true
       left join lateral (
         select * from public.customer_addresses_operational ad
         where ad.company_id=c.company_id and ad.customer_id=c.id
           and ad.deleted_at is null
         order by ad.is_default desc, ad.created_at limit 1) da on true
       where ${where}
       order by c.name, c.created_at
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, o.pageSize, (o.page - 1) * o.pageSize])).rows as any[];
    return {
      items: rows.map((r) => ({
        ...shapeCustomer(r, { masked: true }),
        // Lista não expõe preferências/restrições/observações (sensível).
        preferences: undefined, dietaryRestrictions: undefined,
        notes: undefined,
        primaryContact: r.primary_contact_kind ? {
          kind: r.primary_contact_kind,
          displayValue: r.primary_contact_kind === "email"
            ? r.primary_contact_normalized
            : formatPhoneBR(r.primary_contact_normalized),
          canMessage: r.primary_contact_can_message,
        } : null,
        city: r.default_city ?? null, state: r.default_state ?? null,
      })),
      total, page: o.page, pageSize: o.pageSize,
      pages: Math.max(1, Math.ceil(total / o.pageSize)), role,
    };
  });
}

async function customerDetailTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `select * from public.customers_operational
     where company_id=$1 and id=$2 and deleted_at is null`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) return null;
  const contacts = (await tx.query(
    `select * from public.customer_contacts_operational
     where company_id=$1 and customer_id=$2 and deleted_at is null
     order by is_primary desc, created_at`,
    [ctx.companyId, id])).rows as any[];
  const addresses = (await tx.query(
    `select * from public.customer_addresses_operational
     where company_id=$1 and customer_id=$2 and deleted_at is null
     order by is_default desc, created_at`,
    [ctx.companyId, id])).rows as any[];
  return {
    ...shapeCustomer(row),
    contacts: contacts.map(shapeContact),
    addresses: addresses.map(shapeAddress),
    history: await customerHistoryTx(tx, ctx, id),
  };
}

export async function getCustomer(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const detail = await customerDetailTx(tx, ctx, id);
    if (!detail) throw new ApiError(404, "nao_encontrado",
      "Cliente não encontrado nesta empresa.");
    return { ...detail, role };
  });
}

export interface DuplicateMatch {
  customerId: string;
  name: string;
  status: string;
  documentMasked: string | null;
  matchedBy: string[]; // 'documento' | 'whatsapp' | 'telefone' | 'email'
}

/**
 * Procura cadastros vivos da empresa com o mesmo documento ou contato
 * normalizado (outro cliente). É a consulta que mostra o cadastro
 * existente antes de criar outro (plano §3.7).
 */
async function findDuplicatesTx(
  tx: Tx, ctx: Ctx,
  candidate: {
    document: string | null;
    contacts: { kind: string; normalized: string }[];
    excludeCustomerId?: string | null;
  },
): Promise<DuplicateMatch[]> {
  const byCustomer = new Map<string, DuplicateMatch>();
  const add = (r: any, matchedBy: string) => {
    const cur: DuplicateMatch = byCustomer.get(r.id) ?? {
      customerId: r.id, name: r.name, status: r.status,
      documentMasked: maskDocument(r.document), matchedBy: [],
    };
    if (!cur.matchedBy.includes(matchedBy)) cur.matchedBy.push(matchedBy);
    byCustomer.set(r.id, cur);
  };
  if (candidate.document) {
    // GestConfeita 2.7: documento real não é legível na base
    // nem na view (mascarado); a busca exata de duplicidade
    // é a função definer da 045, que devolve só o cadastro
    // correspondente (documento sai mascarado no shape).
    const rows = (await tx.query(
      `select * from app.find_customers_by_document($1, $2)`,
      [ctx.companyId, candidate.document])).rows as any[];
    rows
      .filter((r) => !candidate.excludeCustomerId
        || r.id !== candidate.excludeCustomerId)
      .forEach((r) => add(
        { ...r, document: r.document ?? candidate.document },
        "documento"));
  }
  for (const contact of candidate.contacts) {
    const group = contactDuplicateGroup(contact.kind as never);
    const rows = (await tx.query(
      `select c.id, c.name, c.status, c.document, ct.kind
       from public.customer_contacts_operational ct
       join public.customers_operational c
         on c.company_id=ct.company_id and c.id=ct.customer_id
       where ct.company_id=$1 and ct.normalized_value=$2
         and ct.deleted_at is null and c.deleted_at is null
         and c.anonymized_at is null
         and (case when ct.kind in ('whatsapp','telefone')
                then 'fone' else ct.kind end) = $3
         and ($4::uuid is null or c.id <> $4)`,
      [ctx.companyId, contact.normalized, group,
        candidate.excludeCustomerId ?? null])).rows as any[];
    rows.forEach((r) => add(r, contact.kind));
  }
  return [...byCustomer.values()];
}

/** Pré-checagem de duplicidade para a tela (não grava nada). */
export async function checkCustomerDuplicates(
  db: Database, ctx: Ctx,
  data: { document?: string | null;
    contacts?: { kind: string; value: string }[];
    excludeCustomerId?: string | null },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireWrite(await roleOf(tx, ctx));
    const doc = validateDocument(data.document ?? null, null);
    const contacts = (data.contacts ?? []).flatMap((c) => {
      const n = normalizeContactValue(c.kind as never, c.value);
      return n.valid && n.normalized
        ? [{ kind: c.kind, normalized: n.normalized }] : [];
    });
    const matches = await findDuplicatesTx(tx, ctx, {
      document: doc.valid ? doc.normalized : null,
      contacts, excludeCustomerId: data.excludeCustomerId ?? null,
    });
    return { matches };
  });
}

function mapCustomerDbError(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (/cliente_anonimizado/.test(msg)) {
    throw new ApiError(409, "cliente_anonimizado",
      "Cliente anonimizado não pode receber dados pessoais de novo.");
  }
  if (/customers_document_uq/.test(msg)) {
    throw new ApiError(409, "cliente_duplicado",
      "Já existe cliente com este CPF/CNPJ nesta empresa.");
  }
  if (/customer_contacts_normalized_uq/.test(msg)) {
    throw new ApiError(409, "cliente_duplicado",
      "Telefone/e-mail já usado por outro cliente. Confirme o "
      + "compartilhamento para cadastrar mesmo assim.");
  }
  mapDbError(e);
}

export async function saveCustomer(
  db: Database, ctx: Ctx, data: CustomerInput, id?: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);

      // Matriz: quem não vê documento (member) edita com a
      // máscara na tela; máscara/vazio preserva o documento
      // gravado em vez de apagar ou recusar a edição.
      // GestConfeita 2.7: o valor real não é mais legível
      // (base sem SELECT sensível, view mascarada), então
      // preservar é NÃO tocar na coluna no UPDATE — nunca
      // regravar a máscara por cima do documento real.
      const preserveDocument = Boolean(id
        && !capsOf(tx)?.personalData
        && (!data.document || data.document.includes("*")));
      const doc = preserveDocument
        ? { valid: true, normalized: null,
            personType: data.personType ?? null, error: undefined }
        : validateDocument(data.document ?? null, data.personType);
      if (!doc.valid) {
        throw new ApiError(400, "documento_invalido", doc.error);
      }
      const birthdayError = validateBirthday({
        month: data.birthdayMonth ?? null,
        day: data.birthdayDay ?? null,
        year: data.birthdayYear ?? null,
      });
      if (birthdayError) {
        throw new ApiError(400, "aniversario_invalido", birthdayError);
      }

      // Contatos normalizados + duplicidade dentro do próprio payload.
      const contacts = (data.contacts ?? []).map((c) => {
        const n = normalizeContactValue(c.kind, c.value);
        if (!n.valid || !n.normalized) {
          throw new ApiError(400, "contato_invalido",
            `${c.kind}: ${n.error ?? "valor inválido"}`);
        }
        return { ...c, normalized: n.normalized };
      });
      const seen = new Set<string>();
      for (const c of contacts) {
        const key = `${contactDuplicateGroup(c.kind)}:${c.normalized}`;
        if (seen.has(key)) {
          throw new ApiError(400, "contato_repetido",
            "O mesmo telefone/e-mail aparece duas vezes neste cadastro.");
        }
        seen.add(key);
      }
      const addresses = (data.addresses ?? []).map((a) => {
        const zip = normalizeZipCode(a.zipCode ?? null);
        if (!zip.valid) throw new ApiError(400, "cep_invalido", zip.error);
        const uf = normalizeUf(a.state ?? null);
        if (!uf.valid) throw new ApiError(400, "uf_invalida", uf.error);
        return { ...a, zipCode: zip.zip, state: uf.uf };
      });

      let existing: any = null;
      if (id) {
        existing = (await tx.query(
          `select * from public.customers_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          [ctx.companyId, id])).rows[0];
        if (!existing) throw new ApiError(404, "nao_encontrado",
          "Cliente não encontrado nesta empresa.");
        if (existing.anonymized_at) {
          throw new ApiError(409, "cliente_anonimizado",
            "Cliente anonimizado não pode ser editado com dados pessoais.");
        }
      }

      // Duplicidade com outros clientes da empresa.
      const matches = await findDuplicatesTx(tx, ctx, {
        document: doc.normalized,
        contacts: data.contacts === undefined && id
          ? [] : contacts,
        excludeCustomerId: id ?? null,
      });
      const documentMatch = matches.filter(
        (m) => m.matchedBy.includes("documento"));
      if (documentMatch.length) {
        throw new ApiError(409, "cliente_duplicado",
          "Já existe cliente com este CPF/CNPJ nesta empresa. "
          + "Documento não é compartilhável: use o cadastro existente.",
          { matches });
      }
      const contactMatches = matches.filter(
        (m) => m.matchedBy.some((k) => k !== "documento"));
      if (contactMatches.length && !data.confirmDuplicate) {
        throw new ApiError(409, "cliente_duplicado",
          "Telefone/e-mail já usado por outro cliente. Confira o "
          + "cadastro existente ou confirme o compartilhamento.",
          { matches });
      }
      const sharedKeys = new Set<string>();
      if (contactMatches.length) {
        // Marca como compartilhado só o contato que de fato colide.
        for (const c of contacts) {
          const hit = await findDuplicatesTx(tx, ctx, {
            document: null, contacts: [c], excludeCustomerId: id ?? null,
          });
          if (hit.length) {
            sharedKeys.add(
              `${contactDuplicateGroup(c.kind)}:${c.normalized}`);
          }
        }
      }

      // Consentimento: timestamp é do servidor; revogar limpa.
      const consentAt = data.marketingConsent === undefined
        ? (existing?.marketing_consent_at ?? null)
        : data.marketingConsent
          ? (existing?.marketing_consent_at ?? new Date().toISOString())
          : null;
      const consentSource = data.marketingConsent === false
        ? null
        : (data.marketingConsentSource
          ?? existing?.marketing_consent_source ?? null);
      const privacyAckAt = data.privacyNoticeAck === undefined
        ? (existing?.privacy_notice_ack_at ?? null)
        : data.privacyNoticeAck
          ? (existing?.privacy_notice_ack_at ?? new Date().toISOString())
          : null;

      const vals = [
        doc.personType ?? existing?.person_type ?? data.personType,
        data.name,
        data.legalName?.trim() || null, doc.normalized, data.status,
        data.source, data.birthdayMonth ?? null, data.birthdayDay ?? null,
        // Ano de nascimento é dado pessoal: member preserva o
        // gravado quando a tela não o mostra.
        data.birthdayYear
          ?? (capsOf(tx)?.personalData
            ? null : (existing?.birthday_year ?? null)), data.preferences?.trim() || null,
        data.dietaryRestrictions?.trim() || null,
        data.notes?.trim() || null, normalizeTags(data.tags),
        consentAt, consentAt ? consentSource : null, privacyAckAt,
      ];
      const cols = `person_type,name,legal_name,document,status,source,
        birthday_month,birthday_day,birthday_year,preferences,
        dietary_restrictions,notes,tags,marketing_consent_at,
        marketing_consent_source,privacy_notice_ack_at`;
      let row: any;
      if (id) {
        // Colunas preservadas fora do UPDATE (2.7): documento
        // mascarado e ano de nascimento que member não vê —
        // o valor gravado fica intacto, sem releitura.
        const preserveCols = new Set<string>();
        if (preserveDocument) preserveCols.add("document");
        if (!capsOf(tx)?.personalData && !data.birthdayYear)
          preserveCols.add("birthday_year");
        const colList = cols.split(",").map((c) => c.trim());
        const entries = colList
          .map((c, i) => ({ c, v: vals[i] }))
          .filter((e) => !preserveCols.has(e.c));
        const sets = entries
          .map((e, i) => `${e.c}=$${i + 3}`).join(",");
        row = (await tx.query(
          `update public.customers set ${sets}
           where company_id=$1 and id=$2 and deleted_at is null
           returning id`,
          [ctx.companyId, id,
            ...entries.map((e) => e.v)])).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        row = (await tx.query(
          `insert into public.customers(company_id, created_by, ${cols})
           values ($1,$2,${vals.map((_, i) => `$${i + 3}`).join(",")})
           returning id`,
          [ctx.companyId, ctx.userId, ...vals])).rows[0];
      }

      // Conjunto de contatos/endereços: substitui quando enviado.
      if (data.contacts !== undefined || !id) {
        await tx.query(
          `update public.customer_contacts set deleted_at=now()
           where company_id=$1 and customer_id=$2 and deleted_at is null`,
          [ctx.companyId, row.id]);
        for (const c of contacts) {
          await tx.query(
            `insert into public.customer_contacts(
               company_id, customer_id, kind, value, normalized_value,
               is_primary, can_message, is_shared, notes)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [ctx.companyId, row.id, c.kind, c.value.trim(), c.normalized,
              c.isPrimary ?? false, c.canMessage ?? true,
              sharedKeys.has(
                `${contactDuplicateGroup(c.kind)}:${c.normalized}`),
              c.notes?.trim() || null]);
        }
      }
      if (data.addresses !== undefined || !id) {
        await tx.query(
          `update public.customer_addresses set deleted_at=now()
           where company_id=$1 and customer_id=$2 and deleted_at is null`,
          [ctx.companyId, row.id]);
        for (const a of addresses) {
          await tx.query(
            `insert into public.customer_addresses(
               company_id, customer_id, label, zip_code, street, number,
               complement, district, city, state, reference, is_default)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [ctx.companyId, row.id, a.label, a.zipCode,
              a.street?.trim() || null, a.number?.trim() || null,
              a.complement?.trim() || null, a.district?.trim() || null,
              a.city?.trim() || null, a.state,
              a.reference?.trim() || null, a.isDefault ?? false]);
        }
      }

      await audit(tx, ctx, id ? "update" : "create", "customers", row.id, {
        status: data.status, source: data.source,
        contacts: data.contacts?.length ?? null,
        addresses: data.addresses?.length ?? null,
        sharedContact: sharedKeys.size > 0,
      });
      const detail = await customerDetailTx(tx, ctx, row.id);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return { ...detail, role };
    });
  } catch (e) { mapCustomerDbError(e); }
}

export async function deleteCustomer(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const r = await tx.query(
        `update public.customers set deleted_at=now(), status='inativo'
         where company_id=$1 and id=$2 and deleted_at is null returning id`,
        [ctx.companyId, id]);
      if (!r.rows.length) throw new ApiError(404, "nao_encontrado",
        "Cliente não encontrado nesta empresa.");
      await audit(tx, ctx, "delete", "customers", id, {});
      return { ok: true };
    });
  } catch (e) { mapCustomerDbError(e); }
}

/** Exportação dos dados do cliente (LGPD): owner/admin, auditada. */
export async function exportCustomer(
  db: Database, ctx: Ctx, id: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const detail = await customerDetailTx(tx, ctx, id);
    if (!detail) throw new ApiError(404, "nao_encontrado",
      "Cliente não encontrado nesta empresa.");
    await audit(tx, ctx, "export", "customers", id, {});
    return {
      exportedAt: new Date().toISOString(),
      companyId: ctx.companyId,
      customer: detail,
    };
  });
}

/**
 * Anonimização (LGPD, plano §3.7): owner/admin, com motivo, auditada.
 * Remove identificadores diretos e contatos/endereços; a linha permanece
 * para os documentos históricos. Irreversível pelo sistema.
 */
export async function anonymizeCustomer(
  db: Database, ctx: Ctx, id: string, reason: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      const existing = (await tx.query(
        `select id, anonymized_at from public.customers_operational
         where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, id])).rows[0] as any;
      if (!existing) throw new ApiError(404, "nao_encontrado",
        "Cliente não encontrado nesta empresa.");
      if (existing.anonymized_at) {
        throw new ApiError(409, "cliente_anonimizado",
          "Este cliente já foi anonimizado.");
      }
      await tx.query(
        `update public.customer_contacts set deleted_at=now()
         where company_id=$1 and customer_id=$2 and deleted_at is null`,
        [ctx.companyId, id]);
      await tx.query(
        `update public.customer_addresses set deleted_at=now()
         where company_id=$1 and customer_id=$2 and deleted_at is null`,
        [ctx.companyId, id]);
      // Documentos históricos permanecem, sem identificadores diretos
      // nos snapshots (etapa 2).
      await tx.query(
        `update public.sales_orders set
           customer_snapshot = jsonb_build_object(
             'customerId', customer_id, 'name', $3::text),
           delivery_address_snapshot = null,
           version = version + 1
         where company_id=$1 and customer_id=$2 and deleted_at is null`,
        [ctx.companyId, id, ANONYMIZED_CUSTOMER_NAME]);
      await tx.query(
        `update public.customers set
           name=$3, legal_name=null, document=null,
           birthday_month=null, birthday_day=null, birthday_year=null,
           preferences=null, dietary_restrictions=null, notes=null,
           tags='{}', marketing_consent_at=null,
           marketing_consent_source=null, privacy_notice_ack_at=null,
           status='inativo', anonymized_at=now()
         where company_id=$1 and id=$2`,
        [ctx.companyId, id, ANONYMIZED_CUSTOMER_NAME]);
      await audit(tx, ctx, "anonymize", "customers", id, { reason });
      const detail = await customerDetailTx(tx, ctx, id);
      if (!detail) throw new ApiError(404, "nao_encontrado");
      return { ...detail, role: await roleOf(tx, ctx) };
    });
  } catch (e) { mapCustomerDbError(e); }
}
