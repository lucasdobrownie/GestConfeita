/**
 * Fase 8, etapa 3 — indicadores comerciais e de clientes
 * (plano fase8 §2, §3.1–§3.3).
 *
 * Regras que este repositório garante:
 * - Faturamento, ticket entregue, receita e margem de produto vêm
 *   da Fase 7 (`getFinanceReport`): faturamento é competência
 *   (venda de produtos + taxa de entrega na entrega, líquido de
 *   desconto). Sinal sem entrega é adiantamento e nunca entra;
 *   orçamento não é venda. Nada é recalculado por total de
 *   encomenda quando a Fase 7 já tem a verdade.
 * - Margem por produto é o rateio rotulado da Fase 7
 *   (`products[]`); custo incompleto vira margem nula com
 *   cobertura declarada, nunca zero inventado.
 * - Permissões chegam resolvidas do chamador. Com
 *   `commercial=false` nenhum campo monetário é incluído (omitido,
 *   não zerado): sem cartão `money`, sem coluna de valor/receita/
 *   preço/margem, sem percentual derivado de dinheiro. Margem e
 *   custo exigem também `financial=true`. Nomes de cliente só com
 *   `customerNames=true`; contato nunca entra. Cliente
 *   anonimizado conta nos totais, fora de rankings/listas nomeadas.
 * - Quantidade é por produto/variação + unidade comercial;
 *   unidades diferentes nunca são somadas num total só.
 * - Categoria do item: snapshot (`category_id_snapshot`, migração
 *   028) quando existir, senão categoria atual do produto, com a
 *   cobertura do snapshot declarada na tabela. A existência das
 *   colunas é detectada no schema para funcionar antes/depois da
 *   migração, sem fingir snapshot histórico.
 * - Série temporal é de encomendas entregues por dia/semana/mês.
 *   Não há série diária de faturamento: postings diários de venda
 *   podem não fechar com o faturamento de competência da Fase 7
 *   (títulos manuais/baixas diretas categorizados como venda
 *   também compõem o cartão), e número que não fecha não é
 *   exibido como se fechasse.
 * - `format:'money'` é centavos inteiros; `format:'percent'` é
 *   pontos percentuais (42.5 = 42,5%). Comparativo com base zero
 *   ou negativa não inventa percentual (§2.2 do plano).
 * - Filtros: categoria/produto filtram itens e rankings; cliente
 *   filtra vendas e clientes; status filtra a tabela de status
 *   agora. Filtro não aplicável a um bloco gera warning explícito,
 *   nunca é ignorado em silêncio. ID de outra empresa gera warning
 *   e resultado vazio nos blocos aplicáveis, nunca dado cruzado.
 * - Toda agregação é SQL com `company_id` sob `db.asUser` (RLS);
 *   nenhuma coleção inteira é carregada. A única lista de IDs é a
 *   das encomendas entregues do período, só quando é preciso
 *   atribuir a receita da Fase 7 (`orders[]`) ao cliente
 *   (ranking por valor ou filtro de cliente).
 */
import type { Database, Tx } from "@/lib/db/client";
import { roleOf, type Ctx } from "@/lib/repositories";
import { getFinanceReport }
  from "@/lib/repositories/finance-reports";
import { toCents } from "@/lib/domain/finance";
import { dateInTimezone } from "@/lib/domain/finance-reports";
import { ApiError } from "@/lib/validation";

export interface AnalyticsRange { from: string; to: string }

export interface CommercialAnalyticsOpts {
  range: AnalyticsRange;
  comparison: AnalyticsRange | null;
  timezone: string;
  now: Date;
  permissions: {
    commercial: boolean;
    financial: boolean;
    customerNames: boolean;
  };
  filters: {
    categoryId?: string;
    productId?: string;
    customerId?: string;
    status?: string;
  };
  settings: {
    recurrenceDays: number;
    inactiveDays: number;
    birthdayDays: number;
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = [
  "orcamento_rascunho", "orcamento", "orcamento_recusado",
  "orcamento_expirado", "aguardando_sinal", "confirmado",
  "em_producao", "pronto", "entregue", "cancelado",
];
const STATUS_LABEL: Record<string, string> = {
  orcamento_rascunho: "Orçamento em rascunho",
  orcamento: "Orçamento emitido",
  orcamento_recusado: "Orçamento recusado",
  orcamento_expirado: "Orçamento expirado",
  aguardando_sinal: "Aguardando sinal",
  confirmado: "Confirmado",
  em_producao: "Em produção",
  pronto: "Pronto",
  entregue: "Entregue",
  cancelado: "Cancelado",
};
const SOURCE_LABEL: Record<string, string> = {
  manual: "Manual", indicacao: "Indicação", instagram: "Instagram",
  whatsapp: "WhatsApp", loja: "Loja", migracao: "Migração",
  outro: "Outro",
};
const REVIEW_LABEL: Record<string, string> = {
  preco_ingrediente: "Preço de ingrediente",
  configuracao: "Configuração",
  nova_versao_receita: "Nova versão de receita",
  vinculo_escala: "Vínculo/escala",
};

const cents = (v: any) => toCents(String(v ?? 0));
const num = (v: any) => Number(v ?? 0);
const round1 = (v: number) => Math.round(v * 10) / 10;
const round2 = (v: number) => Math.round(v * 100) / 100;
const dateStr = (v: any) => (v === null || v === undefined
  ? null : v instanceof Date ? v.toISOString().slice(0, 10)
    : String(v).slice(0, 10));

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00.000Z`)
    - Date.parse(`${from}T12:00:00.000Z`)) / 86400000);
}

/** Comparativo honesto (§2.2): percentual só com base positiva. */
function comparisonOf(current: number | null,
  previous: number | null | undefined) {
  if (current === null || previous === null
    || previous === undefined) return null;
  const delta = round2(current - previous);
  if (previous > 0) {
    return { delta, percent: round1((delta / previous) * 100) };
  }
  if (previous === 0) {
    return {
      delta, percent: null,
      note: current === 0
        ? "sem movimento nos dois períodos"
        : "sem base no período anterior",
    };
  }
  return { delta, percent: null, note: "base anterior negativa" };
}

interface FilterState {
  categoryId: string | null;
  categoryValid: boolean;
  productId: string | null;
  productValid: boolean;
  customerId: string | null;
  customerValid: boolean;
  status: string | null;
  statusValid: boolean;
}

/** Construtor de parâmetros posicionais por consulta. */
function params(base: unknown[]) {
  const list = [...base];
  return {
    list,
    add(value: unknown) {
      list.push(value);
      return `$${list.length}`;
    },
  };
}

export async function commercialAnalytics(
  db: Database, ctx: Ctx, opts: CommercialAnalyticsOpts,
): Promise<{
  cards: any[]; tables: any[]; series: any[];
  warnings: string[]; attention: any[];
}> {
  const { range, comparison, timezone, now, permissions, settings } =
    opts;
  const commercial = permissions.commercial;
  const financial = permissions.financial;
  const customerNames = permissions.customerNames;
  for (const r of [range, comparison]) {
    if (!r) continue;
    if (!DATE_RE.test(r.from) || !DATE_RE.test(r.to)
      || r.to < r.from) {
      throw new ApiError(400, "dados_invalidos",
        "Período de relatório inválido.");
    }
  }
  const today = dateInTimezone(now, timezone);
  const warnings: string[] = [];

  // ---------------------------------------------------------- SQL
  const sql = await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);

    // Snapshot de categoria (migração 028) pode ainda não existir.
    const cols = (await tx.query(
      `select column_name from information_schema.columns
       where table_schema='public'
         and table_name='sales_order_items'
         and column_name in
           ('category_id_snapshot','category_name_snapshot',
            'category_snapshot_source')`,
    )).rows as any[];
    const colNames = new Set(cols.map((c) => c.column_name));
    const hasSnapshot = colNames.has("category_id_snapshot")
      && colNames.has("category_name_snapshot");
    const hasSnapshotSource =
      colNames.has("category_snapshot_source");
    const catIdExpr = hasSnapshot
      ? "coalesce(i.category_id_snapshot, p.category_id)"
      : "p.category_id";
    const catNameExpr = hasSnapshot
      ? "coalesce(i.category_name_snapshot, c.name)"
      : "c.name";
    // Snapshot de venda ≠ backfill com a categoria atual: a
    // cobertura distingue os dois (plano §4.1).
    const snapshotLinesExpr = hasSnapshot
      ? (hasSnapshotSource
        ? "count(*) filter (where "
          + "i.category_snapshot_source = 'venda')"
        : "count(*) filter (where "
          + "i.category_id_snapshot is not null)")
      : "0";
    const backfillLinesExpr = hasSnapshot && hasSnapshotSource
      ? "count(*) filter (where "
        + "i.category_snapshot_source = 'atual_backfill')"
      : "0";

    // Validação de filtros: precisam pertencer à empresa.
    const f = opts.filters ?? {};
    const check = async (id: string | undefined, table: string,
      extra = "") => {
      if (!id) return { id: null, valid: true };
      if (!UUID_RE.test(id)) return { id, valid: false };
      const row = (await tx.query(
        `select 1 as ok from public.${table}
         where company_id=$1 and id=$2 ${extra}`,
        [ctx.companyId, id])).rows[0] as any;
      return { id, valid: !!row };
    };
    const category = await check(f.categoryId, "categories",
      "and scope='produto' and deleted_at is null");
    const product = await check(f.productId, "products",
      "and deleted_at is null");
    const customer = await check(f.customerId,
      "customers_operational",
      "and deleted_at is null");
    const filters: FilterState = {
      categoryId: category.id, categoryValid: category.valid,
      productId: product.id, productValid: product.valid,
      customerId: customer.id, customerValid: customer.valid,
      status: f.status ?? null,
      statusValid: !f.status || STATUSES.includes(f.status),
    };

    // Condições reutilizáveis. Filtro inválido = `false` nos blocos
    // aplicáveis (resultado vazio, nunca dado de outra empresa).
    const customerCond = (p: ReturnType<typeof params>,
      alias = "o") => {
      if (!filters.customerId) return "";
      if (!filters.customerValid) return " and false";
      return ` and ${alias}.customer_id = ${p.add(filters.customerId)}`;
    };
    const itemCond = (p: ReturnType<typeof params>) => {
      let cond = "";
      if (filters.productId) {
        cond += filters.productValid
          ? ` and i.product_id = ${p.add(filters.productId)}`
          : " and false";
      }
      if (filters.categoryId) {
        cond += filters.categoryValid
          ? ` and ${catIdExpr} = ${p.add(filters.categoryId)}`
          : " and false";
      }
      return cond;
    };

    // Métricas de período (cartões + comparativo), agregadas.
    const periodMetrics = async (r: AnalyticsRange) => {
      const base = [ctx.companyId, r.from, r.to, timezone];
      const inRange = (expr: string) =>
        `(${expr} at time zone $4)::date between $2::date and $3::date`;

      let p = params(base);
      const delivered = (await tx.query(
        `select count(*) as delivered_count,
           coalesce(sum(o.item_discount_amount
             + o.order_discount_amount),0) as discount_total,
           coalesce(sum(o.subtotal_amount),0) as subtotal_total,
           count(*) filter (where o.scheduled_end_at is not null)
             as with_window,
           count(*) filter (where o.scheduled_end_at is not null
             and o.delivered_at <= o.scheduled_end_at) as on_time,
           count(*) filter (where o.scheduled_end_at is not null
             and o.delivered_at > o.scheduled_end_at) as late,
           percentile_cont(0.5) within group (order by
             extract(epoch from
               (o.delivered_at - o.scheduled_end_at)) / 60)
             filter (where o.scheduled_end_at is not null
               and o.delivered_at > o.scheduled_end_at)
             as median_delay_minutes
         from public.sales_orders_operational o
         where o.company_id=$1 and o.document_kind='encomenda'
           and o.status='entregue' and o.deleted_at is null
           and ${inRange("o.delivered_at")}${customerCond(p)}`,
        p.list)).rows[0] as any;

      // Confirmação: primeira entrada em confirmado. O sinal pago
      // confirma por evento de pagamento (to_status) e a dispensa
      // grava 'sinal_dispensado' — mesma leitura das integrações
      // financeiras, sem contar retry/edição como nova venda.
      p = params(base);
      const confirmed = (await tx.query(
        `with first_conf as (
           select sales_order_id, min(created_at) as at
           from public.sales_order_events_operational
           where company_id=$1
             and (event_type in ('confirmado','sinal_dispensado')
               or (to_status='confirmado'
                 and from_status is distinct from 'confirmado'))
           group by sales_order_id)
         select count(*) as confirmed_count,
           coalesce(sum(o.total_amount),0) as confirmed_total
         from first_conf fc
         join public.sales_orders_operational o
           on o.company_id=$1 and o.id=fc.sales_order_id
         where o.document_kind='encomenda' and o.deleted_at is null
           and ${inRange("fc.at")}${customerCond(p)}`,
        p.list)).rows[0] as any;

      // Coorte de orçamentos pela primeira emissão; estado atual
      // da coorte (convertido/recusado/expirado/aberto/cancelado).
      p = params(base);
      const quotes = (await tx.query(
        `with first_emit as (
           select sales_order_id, min(created_at) as at
           from public.sales_order_events_operational
           where company_id=$1 and event_type='emitido'
           group by sales_order_id),
         cohort as (
           select o.*,
             case
               when o.converted_at is not null then 'convertido'
               when o.status='orcamento_recusado' then 'recusado'
               when o.status='orcamento_expirado' then 'expirado'
               when o.status='cancelado' then 'cancelado'
               else 'aberto' end as outcome
           from first_emit fe
           join public.sales_orders_operational o
             on o.company_id=$1 and o.id=fe.sales_order_id
           where o.deleted_at is null
             and o.quote_number is not null
             and ${inRange("fe.at")}${customerCond(p)})
         select outcome, count(*) as qty,
           coalesce(sum(total_amount),0) as total
         from cohort group by outcome`,
        p.list)).rows as any[];

      p = params(base);
      const cancelled = (await tx.query(
        `with first_cancel as (
           select sales_order_id, min(created_at) as at
           from public.sales_order_events_operational
           where company_id=$1 and event_type='cancelado'
           group by sales_order_id)
         select count(*) as cancelled_count,
           coalesce(sum(o.total_amount),0) as cancelled_total
         from first_cancel fc
         join public.sales_orders_operational o
           on o.company_id=$1 and o.id=fc.sales_order_id
         where o.document_kind='encomenda' and o.deleted_at is null
           and ${inRange("fc.at")}${customerCond(p)}`,
        p.list)).rows[0] as any;

      p = params(base);
      const customers = (await tx.query(
        `select
           (select count(*) from public.customers_operational cu
             where cu.company_id=$1 and cu.deleted_at is null
               and cu.anonymized_at is null
               and ${inRange("cu.created_at")}
               ${filters.customerId
                 ? (filters.customerValid
                   ? ` and cu.id = ${p.add(filters.customerId)}`
                   : " and false")
                 : ""}) as new_customers,
           (select count(*) from (
              select o.customer_id,
                min((o.delivered_at at time zone $4)::date)
                  as first_day
              from public.sales_orders_operational o
              where o.company_id=$1
                and o.document_kind='encomenda'
                and o.status='entregue' and o.deleted_at is null
              group by o.customer_id) firsts
             where firsts.first_day between $2::date and $3::date
             ${filters.customerId
               ? (filters.customerValid
                 ? ` and firsts.customer_id = ${p.add(filters.customerId)}`
                 : " and false")
               : ""}) as first_purchase,
           (select count(distinct o.customer_id)
             from public.sales_orders_operational o
             where o.company_id=$1
               and o.document_kind='encomenda'
               and o.status='entregue' and o.deleted_at is null
               and ${inRange("o.delivered_at")}
               ${customerCond(p)}) as active_customers`,
        p.list)).rows[0] as any;

      // Origem da encomenda (Fase 9, etapa 4): entregues e
      // confirmadas por origem, mesmas definições dos cartões
      // gerais — a loja é um recorte, não um número novo.
      p = params(base);
      const byOrigin = (await tx.query(
        `with first_conf as (
           select sales_order_id, min(created_at) as at
           from public.sales_order_events_operational
           where company_id=$1
             and (event_type in ('confirmado','sinal_dispensado')
               or (to_status='confirmado'
                 and from_status is distinct from 'confirmado'))
           group by sales_order_id)
         select o.origin,
           count(*) filter (where o.status='entregue'
             and ${inRange("o.delivered_at")}) as delivered_count,
           count(*) filter (where fc.at is not null
             and ${inRange("fc.at")}) as confirmed_count
         from public.sales_orders_operational o
         left join first_conf fc on fc.sales_order_id = o.id
         where o.company_id=$1 and o.document_kind='encomenda'
           and o.deleted_at is null${customerCond(p)}
         group by o.origin`,
        p.list)).rows as any[];

      return { delivered, confirmed, quotes, cancelled, customers,
        byOrigin };
    };

    const current = await periodMetrics(range);
    const previous = comparison
      ? await periodMetrics(comparison) : null;

    // Status agora (fotografia; filtro de status e de cliente).
    let p = params([ctx.companyId]);
    let statusCond = "";
    if (filters.status) {
      statusCond = filters.statusValid
        ? ` and o.status = ${p.add(filters.status)}`
        : " and false";
    }
    const statusRows = (await tx.query(
      `select o.document_kind, o.status, count(*) as qty,
         coalesce(sum(o.total_amount),0) as total
       from public.sales_orders_operational o
       where o.company_id=$1 and o.deleted_at is null
         ${customerCond(p)}${statusCond}
       group by o.document_kind, o.status
       order by o.document_kind, o.status`,
      p.list)).rows as any[];

    // Agenda agora: hoje/amanhã/atrasadas no fuso da empresa.
    p = params([ctx.companyId, today, addDays(today, 1),
      timezone, now.toISOString()]);
    const agenda = (await tx.query(
      `select
         count(*) filter (where
           (o.scheduled_start_at at time zone $4)::date = $2::date
           and coalesce(o.scheduled_end_at, o.scheduled_start_at)
             >= $5::timestamptz) as due_today,
         count(*) filter (where
           (o.scheduled_start_at at time zone $4)::date = $3::date)
           as due_tomorrow,
         count(*) filter (where
           coalesce(o.scheduled_end_at, o.scheduled_start_at)
             < $5::timestamptz) as overdue
       from public.sales_orders_operational o
       where o.company_id=$1 and o.document_kind='encomenda'
         and o.deleted_at is null
         and o.status in ('aguardando_sinal','confirmado',
           'em_producao','pronto')
         and o.scheduled_start_at is not null${customerCond(p)}`,
      p.list)).rows[0] as any;

    // Cancelamentos do período por motivo.
    p = params([ctx.companyId, range.from, range.to, timezone]);
    const cancelReasons = (await tx.query(
      `with first_cancel as (
         select sales_order_id, min(created_at) as at
         from public.sales_order_events_operational
         where company_id=$1 and event_type='cancelado'
         group by sales_order_id)
       select coalesce(o.cancellation_reason_code,'sem_motivo')
           as reason,
         count(*) as qty,
         coalesce(sum(o.total_amount),0) as total
       from first_cancel fc
       join public.sales_orders_operational o
         on o.company_id=$1 and o.id=fc.sales_order_id
       where o.document_kind='encomenda' and o.deleted_at is null
         and (fc.at at time zone $4)::date
           between $2::date and $3::date${customerCond(p)}
       group by 1 order by qty desc, reason`,
      p.list)).rows as any[];

    // Ranking de produtos por quantidade (unidade explícita).
    p = params([ctx.companyId, range.from, range.to, timezone]);
    const productRows = (await tx.query(
      `select i.product_id, i.product_variant_id, i.item_kind,
         i.name_snapshot, i.variant_name_snapshot,
         i.size_label_snapshot, i.commercial_unit,
         sum(i.quantity) as quantity,
         count(distinct o.id) as orders_count,
         count(*) as lines,
         coalesce(sum(i.net_amount),0) as net_total,
         count(*) over () as total_rows
       from public.sales_order_items_operational i
       join public.sales_orders_operational o
         on o.company_id=i.company_id and o.id=i.sales_order_id
       left join public.products p
         on p.company_id=i.company_id and p.id=i.product_id
       left join public.categories c
         on c.company_id=i.company_id and c.id = ${catIdExpr}
       where i.company_id=$1 and i.deleted_at is null
         and o.document_kind='encomenda' and o.status='entregue'
         and o.deleted_at is null
         and (o.delivered_at at time zone $4)::date
           between $2::date and $3::date
         ${itemCond(p)}
       group by i.product_id, i.product_variant_id, i.item_kind,
         i.name_snapshot, i.variant_name_snapshot,
         i.size_label_snapshot, i.commercial_unit
       order by quantity desc, i.name_snapshot
       limit 20`,
      p.list)).rows as any[];

    // Categorias do período + pesos produto→categoria do período
    // inteiro, sem filtro de item (para atribuir receita/margem
    // da Fase 7 ao recorte sem inflar o rateio).
    p = params([ctx.companyId, range.from, range.to, timezone]);
    const categoryRows = (await tx.query(
      `select ${catIdExpr} as category_id,
         ${catNameExpr} as category_name,
         count(distinct o.id) as orders_count,
         count(*) as lines,
         ${snapshotLinesExpr} as snapshot_lines,
         ${backfillLinesExpr} as backfill_lines,
         coalesce(sum(i.net_amount),0) as net_total
       from public.sales_order_items_operational i
       join public.sales_orders_operational o
         on o.company_id=i.company_id and o.id=i.sales_order_id
       left join public.products p
         on p.company_id=i.company_id and p.id=i.product_id
       left join public.categories c
         on c.company_id=i.company_id and c.id = ${catIdExpr}
       where i.company_id=$1 and i.deleted_at is null
         and o.document_kind='encomenda' and o.status='entregue'
         and o.deleted_at is null
         and (o.delivered_at at time zone $4)::date
           between $2::date and $3::date${itemCond(p)}
       group by 1, 2
       order by net_total desc, category_name nulls last`,
      p.list)).rows as any[];

    p = params([ctx.companyId, range.from, range.to, timezone]);
    const productCategoryWeights = commercial
      ? (await tx.query(
        `select i.product_id, i.product_variant_id,
           i.name_snapshot, i.variant_name_snapshot,
           ${catIdExpr} as category_id,
           coalesce(sum(i.net_amount),0) as net_total
         from public.sales_order_items_operational i
         join public.sales_orders_operational o
           on o.company_id=i.company_id and o.id=i.sales_order_id
         left join public.products p
           on p.company_id=i.company_id and p.id=i.product_id
         left join public.categories c
           on c.company_id=i.company_id and c.id = ${catIdExpr}
         where i.company_id=$1 and i.deleted_at is null
           and o.document_kind='encomenda' and o.status='entregue'
           and o.deleted_at is null
           and (o.delivered_at at time zone $4)::date
             between $2::date and $3::date
         group by 1, 2, 3, 4, 5`,
        p.list)).rows as any[]
      : [];

    // Produtos ativos sem venda entregue no período.
    p = params([ctx.companyId, range.from, range.to, timezone]);
    let productFilterCond = "";
    if (filters.productId) {
      productFilterCond += filters.productValid
        ? ` and pr.id = ${p.add(filters.productId)}` : " and false";
    }
    if (filters.categoryId) {
      productFilterCond += filters.categoryValid
        ? ` and pr.category_id = ${p.add(filters.categoryId)}`
        : " and false";
    }
    const unsoldRows = (await tx.query(
      `select pr.id, pr.name, c.name as category_name,
         (select max((o.delivered_at at time zone $4)::date)
           from public.sales_order_items_operational i
           join public.sales_orders_operational o
             on o.company_id=i.company_id
            and o.id=i.sales_order_id
           where i.company_id=$1 and i.product_id=pr.id
             and i.deleted_at is null
             and o.document_kind='encomenda'
             and o.status='entregue' and o.deleted_at is null)
           as last_sale_day,
         count(*) over () as total_rows
       from public.products pr
       left join public.categories c
         on c.company_id=pr.company_id and c.id=pr.category_id
       where pr.company_id=$1 and pr.deleted_at is null
         and pr.status='ativo'${productFilterCond}
         and not exists (
           select 1 from public.sales_order_items_operational i
           join public.sales_orders_operational o
             on o.company_id=i.company_id
            and o.id=i.sales_order_id
           where i.company_id=$1 and i.product_id=pr.id
             and i.deleted_at is null
             and o.document_kind='encomenda'
             and o.status='entregue' and o.deleted_at is null
             and (o.delivered_at at time zone $4)::date
               between $2::date and $3::date)
       order by last_sale_day asc nulls first, pr.name
       limit 20`,
      p.list)).rows as any[];

    // Revisões de preço pendentes (fonte simples: pricing_reviews).
    // Abaixo do custo/meta é leitura das revisões pendentes, não o
    // relatório completo de precificação da Fase 3.
    const pricingRows = commercial
      ? (await tx.query(
        `select trigger_kind, count(*) as pending,
           count(*) filter (where current_price is not null
             and full_cost_after is not null
             and current_price < full_cost_after) as below_cost,
           count(*) filter (where current_price is not null
             and suggested_after is not null
             and current_price < suggested_after
             and not (full_cost_after is not null
               and current_price < full_cost_after))
             as below_target,
           count(*) filter (where current_price is null
             or (full_cost_after is null
               and suggested_after is null)) as no_reference,
           min((created_at at time zone $2)::date) as oldest_day
         from public.pricing_reviews
         where company_id=$1 and status='pendente'
         group by trigger_kind order by trigger_kind`,
        [ctx.companyId, timezone])).rows as any[]
      : [];

    // Origem: cadastrados no período × compradores do período.
    p = params([ctx.companyId, range.from, range.to, timezone]);
    const originRows = (await tx.query(
      `select src.source,
         coalesce(reg.qty,0) as registered,
         coalesce(buy.qty,0) as buyers
       from (select unnest(array['manual','indicacao','instagram',
           'whatsapp','loja','migracao','outro']) as source) src
       left join (
         select cu.source, count(*) as qty
         from public.customers_operational cu
         where cu.company_id=$1 and cu.deleted_at is null
           and (cu.created_at at time zone $4)::date
             between $2::date and $3::date
           ${filters.customerId
             ? (filters.customerValid
               ? ` and cu.id = ${p.add(filters.customerId)}`
               : " and false")
             : ""}
         group by cu.source) reg on reg.source = src.source
       left join (
         select cu.source, count(distinct o.customer_id) as qty
         from public.sales_orders_operational o
         join public.customers_operational cu
           on cu.company_id=o.company_id and cu.id=o.customer_id
         where o.company_id=$1 and o.document_kind='encomenda'
           and o.status='entregue' and o.deleted_at is null
           and (o.delivered_at at time zone $4)::date
             between $2::date and $3::date${customerCond(p)}
         group by cu.source) buy on buy.source = src.source
       order by buyers desc, registered desc, src.source`,
      p.list)).rows as any[];

    // Recorrentes (janela móvel) e inativos (agora).
    const recurrenceFrom = addDays(today,
      -(Math.max(1, settings.recurrenceDays) - 1));
    p = params([ctx.companyId, timezone, recurrenceFrom, today,
      settings.inactiveDays, now.toISOString()]);
    const customerState = (await tx.query(
      `with per_customer as (
         select cu.id, cu.anonymized_at,
           count(o.id) filter (where
             (o.delivered_at at time zone $2)::date
               between $3::date and $4::date) as window_orders,
           max((o.delivered_at at time zone $2)::date)
             as last_day,
           count(o.id) as total_orders,
           exists (select 1 from public.sales_orders_operational f
             where f.company_id=$1 and f.customer_id=cu.id
               and f.document_kind='encomenda'
               and f.deleted_at is null
               and f.status in ('confirmado','em_producao','pronto')
               and f.scheduled_start_at >= $6::timestamptz)
             as has_future
         from public.customers_operational cu
         left join public.sales_orders_operational o
           on o.company_id=cu.company_id and o.customer_id=cu.id
           and o.document_kind='encomenda'
           and o.status='entregue' and o.deleted_at is null
         where cu.company_id=$1 and cu.deleted_at is null
           ${filters.customerId
             ? (filters.customerValid
               ? ` and cu.id = ${p.add(filters.customerId)}`
               : " and false")
             : ""}
         group by cu.id, cu.anonymized_at)
       select
         count(*) filter (where window_orders >= 2) as recurring,
         count(*) filter (where anonymized_at is null
           and last_day is not null
           and ($4::date - last_day) > $5
           and not has_future) as inactive
       from per_customer`,
      p.list)).rows[0] as any;

    // Lista de inativos nomeada (sem contato), só com permissão.
    let inactiveRows: any[] = [];
    if (customerNames) {
      p = params([ctx.companyId, timezone, today,
        settings.inactiveDays, now.toISOString()]);
      inactiveRows = (await tx.query(
        `select cu.name,
           max((o.delivered_at at time zone $2)::date) as last_day,
           count(o.id) as total_orders,
           coalesce(sum(o.total_amount),0) as historical_total
         from public.customers_operational cu
         join public.sales_orders_operational o
           on o.company_id=cu.company_id and o.customer_id=cu.id
           and o.document_kind='encomenda'
           and o.status='entregue' and o.deleted_at is null
         where cu.company_id=$1 and cu.deleted_at is null
           and cu.anonymized_at is null
           ${filters.customerId
             ? (filters.customerValid
               ? ` and cu.id = ${p.add(filters.customerId)}`
               : " and false")
             : ""}
           and not exists (select 1 from public.sales_orders_operational f
             where f.company_id=$1 and f.customer_id=cu.id
               and f.document_kind='encomenda'
               and f.deleted_at is null
               and f.status in ('confirmado','em_producao','pronto')
               and f.scheduled_start_at >= $5::timestamptz)
         group by cu.id, cu.name
         having ($3::date
           - max((o.delivered_at at time zone $2)::date)) > $4
         order by last_day asc, cu.name
         limit 20`,
        p.list)).rows as any[];
    }

    // Aniversários próximos (sem contato). 29/02 cai em 28/02 nos
    // anos não bissextos, declarado na nota da tabela.
    let birthdayRows: any[] = [];
    if (customerNames) {
      p = params([ctx.companyId, today, settings.birthdayDays]);
      birthdayRows = (await tx.query(
        `with base as (
           select cu.id, cu.name, cu.birthday_month,
             cu.birthday_day,
             cu.marketing_consent_at,
             extract(year from $2::date)::int as y
           from public.customers_operational cu
           where cu.company_id=$1 and cu.deleted_at is null
             and cu.anonymized_at is null
             and cu.birthday_month is not null
             and cu.birthday_day is not null
             ${filters.customerId
               ? (filters.customerValid
                 ? ` and cu.id = ${p.add(filters.customerId)}`
                 : " and false")
               : ""}),
         cand as (
           select b.*,
             make_date(b.y + offs, b.birthday_month,
               least(b.birthday_day,
                 extract(day from (make_date(b.y + offs,
                   b.birthday_month, 1)
                   + interval '1 month - 1 day'))::int))
               as occurrence
           from base b cross join (values (0),(1)) v(offs))
         select name, birthday_month, birthday_day,
           marketing_consent_at,
           min(occurrence) as next_day,
           (min(occurrence) - $2::date) as in_days,
           count(*) over () as total_rows
         from cand
         where occurrence >= $2::date
         group by id, name, birthday_month, birthday_day,
           marketing_consent_at
         having (min(occurrence) - $2::date) <= $3
         order by in_days, name
         limit 50`,
        p.list)).rows as any[];
    }

    // Série de entregues: dia/semana/mês conforme o tamanho do
    // período (máx. ~92 pontos, plano §4.3).
    const spanDays = daysBetween(range.from, range.to) + 1;
    const bucket = spanDays <= 92 ? "day"
      : spanDays <= 644 ? "week" : "month";
    p = params([ctx.companyId, range.from, range.to, timezone,
      bucket]);
    const seriesRows = (await tx.query(
      `select date_trunc($5,
           (o.delivered_at at time zone $4))::date as bucket_day,
         count(*) as qty
       from public.sales_orders_operational o
       where o.company_id=$1 and o.document_kind='encomenda'
         and o.status='entregue' and o.deleted_at is null
         and (o.delivered_at at time zone $4)::date
           between $2::date and $3::date${customerCond(p)}
       group by 1 order by 1`,
      p.list)).rows as any[];

    // Mapa encomenda entregue → cliente, só para atribuir a
    // receita da Fase 7 (ranking por valor / filtro de cliente).
    const needOrderMap = commercial
      && (customerNames || !!filters.customerId);
    const orderMapFor = async (r: AnalyticsRange) => {
      if (!needOrderMap) return [];
      const pp = params([ctx.companyId, r.from, r.to, timezone]);
      return (await tx.query(
        `select o.id, o.customer_id, cu.name as customer_name,
           cu.anonymized_at,
           (o.delivered_at at time zone $4)::date as delivered_day
         from public.sales_orders_operational o
         join public.customers_operational cu
           on cu.company_id=o.company_id and cu.id=o.customer_id
         where o.company_id=$1 and o.document_kind='encomenda'
           and o.status='entregue' and o.deleted_at is null
           and (o.delivered_at at time zone $4)::date
             between $2::date and $3::date${customerCond(pp)}`,
        pp.list)).rows as any[];
    };
    const orderMap = await orderMapFor(range);
    const orderMapPrev = comparison
      ? await orderMapFor(comparison) : [];

    return {
      hasSnapshot, filters, current, previous, statusRows, agenda,
      cancelReasons, productRows, categoryRows,
      productCategoryWeights, unsoldRows, pricingRows, originRows,
      customerState, inactiveRows, birthdayRows, seriesRows,
      bucket, orderMap, orderMapPrev,
    };
  });

  const { filters } = sql;
  if (filters.categoryId && !filters.categoryValid) {
    warnings.push("Filtro de categoria não pertence a esta "
      + "empresa (ou não é categoria de produto): rankings de "
      + "itens vazios, sem dado de outra empresa.");
  }
  if (filters.productId && !filters.productValid) {
    warnings.push("Filtro de produto não pertence a esta "
      + "empresa: rankings de itens vazios, sem dado de outra "
      + "empresa.");
  }
  if (filters.customerId && !filters.customerValid) {
    warnings.push("Filtro de cliente não pertence a esta "
      + "empresa: vendas e clientes vazios, sem dado de outra "
      + "empresa.");
  }
  if (filters.status && !filters.statusValid) {
    warnings.push(`Status de filtro desconhecido `
      + `("${filters.status}"): tabela de status vazia.`);
  }
  if (filters.categoryId || filters.productId) {
    warnings.push("Filtro de categoria/produto aplicado a itens, "
      + "rankings e produtos sem venda; não aplicado aos cartões "
      + "de vendas e clientes, ao status agora nem à série de "
      + "entregas.");
  }
  if (filters.customerId) {
    warnings.push("Filtro de cliente aplicado a vendas e "
      + "clientes; não aplicado aos rankings de produtos/"
      + "categorias, produtos sem venda nem revisões de preço.");
  }
  if (filters.status) {
    warnings.push("Filtro de status aplicado apenas à tabela de "
      + "status agora.");
  }
  if (!sql.hasSnapshot) {
    warnings.push("Snapshot de categoria do item ainda não "
      + "disponível (migração 028): categoria histórica usa a "
      + "categoria atual do produto, sem fingir snapshot.");
  }

  // ------------------------------------------- Fase 7 (verdade)
  const finance = commercial
    ? await getFinanceReport(db, ctx,
      { from: range.from, to: range.to }, { now })
    : null;
  const financePrev = commercial && comparison
    ? await getFinanceReport(db, ctx,
      { from: comparison.from, to: comparison.to }, { now })
    : null;
  if (commercial) {
    warnings.push("Série diária de faturamento não exibida: "
      + "postings diários podem não fechar com o faturamento de "
      + "competência da Fase 7; a série mostra encomendas "
      + "entregues por período.");
  }

  // Receita atribuível ao cliente filtrado, das encomendas da
  // Fase 7 (revenueCents por encomenda entregue).
  const customerRevenue = (report: any, map: any[]) => {
    if (!report) return null;
    const ids = new Set(map.map((r) => r.id));
    return (report.orders ?? [])
      .filter((o: any) => ids.has(o.orderId))
      .reduce((a: number, o: any) => a + num(o.revenueCents), 0);
  };
  const faturamento = !commercial ? null
    : filters.customerId
      ? (filters.customerValid
        ? customerRevenue(finance, sql.orderMap) : 0)
      : num(finance.competence.faturamentoCents);
  const faturamentoPrev = !commercial || !comparison ? null
    : filters.customerId
      ? (filters.customerValid
        ? customerRevenue(financePrev, sql.orderMapPrev) : 0)
      : num(financePrev.competence.faturamentoCents);

  // ------------------------------------------------------- cartões
  const cards: any[] = [];
  const card = (c: any) => cards.push({
    comparison: null, ...c,
  });
  const cur = sql.current;
  const prev = sql.previous;
  const deliveredCount = num(cur.delivered.delivered_count);
  const deliveredPrev = prev
    ? num(prev.delivered.delivered_count) : null;
  const confirmedCount = num(cur.confirmed.confirmed_count);
  const confirmedPrev = prev
    ? num(prev.confirmed.confirmed_count) : null;
  const quoteOutcome = (m: any, outcome: string) =>
    (m?.quotes ?? []).find((q: any) => q.outcome === outcome);
  const quotesIssued = (m: any) => (m?.quotes ?? [])
    .reduce((a: number, q: any) => a + num(q.qty), 0);
  const quotesConverted = (m: any) =>
    num(quoteOutcome(m, "convertido")?.qty);
  const conversion = (m: any) => {
    const issued = quotesIssued(m);
    return issued > 0
      ? round1((quotesConverted(m) / issued) * 100) : null;
  };

  if (commercial) {
    card({
      key: "faturamento_entregue",
      label: "Faturamento entregue",
      value: faturamento, format: "money",
      detail: filters.customerId
        ? "Receita das encomendas entregues do cliente no "
          + "período (Fase 7, por encomenda)."
        : "Competência da entrega, líquido de desconto; sinal "
          + "sem entrega fora.",
      formula: filters.customerId
        ? "Soma de revenueCents das encomendas entregues do "
          + "cliente (getFinanceReport.orders)"
        : "competence.faturamentoCents do getFinanceReport "
          + "(venda de produtos + taxa de entrega)",
      source: "Fase 7 · financial_accrual_postings/competência",
      comparison: comparisonOf(faturamento, faturamentoPrev),
    });
  }
  card({
    key: "encomendas_entregues", label: "Encomendas entregues",
    value: deliveredCount, format: "number",
    detail: "Entrega reconhecida no período, no fuso da empresa.",
    formula: "Contagem de encomendas com delivered_at no período",
    source: "sales_orders (status entregue)",
    comparison: comparisonOf(deliveredCount, deliveredPrev),
  });
  if (commercial) {
    const ticket = deliveredCount > 0 && faturamento !== null
      ? Math.round(faturamento / deliveredCount) : null;
    const ticketPrev = deliveredPrev && faturamentoPrev !== null
      ? Math.round(faturamentoPrev / deliveredPrev) : null;
    card({
      key: "ticket_medio_entregue",
      label: "Ticket médio entregue",
      value: ticket, format: "money",
      detail: ticket === null
        ? "Sem entrega no período: não calculado."
        : undefined,
      formula: "Faturamento entregue (Fase 7) ÷ encomendas "
        + "entregues",
      source: "Fase 7 + sales_orders.delivered_at",
      comparison: comparisonOf(ticket, ticketPrev),
    });
  }
  card({
    key: "encomendas_confirmadas",
    label: "Encomendas confirmadas",
    value: confirmedCount, format: "number",
    detail: "Primeira confirmação no período (inclui confirmação "
      + "por sinal pago e dispensa de sinal).",
    formula: "Contagem distinta pela primeira entrada em "
      + "confirmado em sales_order_events",
    source: "sales_order_events (confirmado/sinal_dispensado/"
      + "transição para confirmado)",
    comparison: comparisonOf(confirmedCount, confirmedPrev),
  });
  if (commercial) {
    const confirmedValue = cents(cur.confirmed.confirmed_total);
    const confirmedValuePrev = prev
      ? cents(prev.confirmed.confirmed_total) : null;
    card({
      key: "valor_confirmado", label: "Valor confirmado",
      value: confirmedValue, format: "money",
      detail: "Carteira vendida no período; não é faturamento. "
        + "Total congelado atual da encomenda (edição posterior "
        + "à confirmação reflete aqui).",
      formula: "Soma do total das encomendas confirmadas no "
        + "período",
      source: "sales_order_events + sales_orders.total_amount",
      comparison: comparisonOf(confirmedValue, confirmedValuePrev),
    });
    const ticketConf = confirmedCount > 0
      ? Math.round(confirmedValue / confirmedCount) : null;
    const ticketConfPrev = confirmedPrev
      && confirmedValuePrev !== null
      ? Math.round(confirmedValuePrev / confirmedPrev) : null;
    card({
      key: "ticket_medio_confirmado",
      label: "Ticket médio confirmado",
      value: ticketConf, format: "money",
      detail: ticketConf === null
        ? "Sem confirmação no período: não calculado." : undefined,
      formula: "Valor confirmado ÷ encomendas confirmadas",
      source: "sales_order_events + total congelado",
      comparison: comparisonOf(ticketConf, ticketConfPrev),
    });
  }
  const issued = quotesIssued(cur);
  const issuedPrev = prev ? quotesIssued(prev) : null;
  card({
    key: "orcamentos_emitidos", label: "Orçamentos emitidos",
    value: issued, format: "number",
    detail: "Coorte pela primeira emissão; rascunho fora. "
      + "Orçamento não é venda.",
    formula: "Contagem distinta pela primeira emissão no período",
    source: "sales_order_events (emitido)",
    comparison: comparisonOf(issued, issuedPrev),
  });
  const openQuotes = num(quoteOutcome(cur, "aberto")?.qty);
  card({
    key: "conversao_orcamentos", label: "Conversão de orçamentos",
    value: conversion(cur), format: "percent",
    detail: issued === 0
      ? "Sem orçamento emitido no período: não calculada."
      : `${quotesConverted(cur)} de ${issued} da coorte `
        + `viraram encomenda`
        + (openQuotes > 0
          ? `; ${openQuotes} ainda aberto(s), coorte parcial.`
          : "."),
    formula: "Convertidos da coorte ÷ emitidos da coorte × 100",
    source: "sales_order_events (emitido) + converted_at",
    comparison: comparisonOf(conversion(cur),
      prev ? conversion(prev) : null),
  });
  const cancelledCount = num(cur.cancelled.cancelled_count);
  card({
    key: "cancelamentos_periodo", label: "Cancelamentos",
    value: cancelledCount, format: "number",
    detail: "Encomendas canceladas no período (orçamento "
      + "cancelado fica na coorte de orçamentos).",
    formula: "Contagem distinta pelo primeiro evento cancelado "
      + "no período",
    source: "sales_order_events (cancelado)",
    comparison: comparisonOf(cancelledCount,
      prev ? num(prev.cancelled.cancelled_count) : null),
  });
  const withWindow = num(cur.delivered.with_window);
  const onTime = num(cur.delivered.on_time);
  card({
    key: "pontualidade_entrega", label: "Pontualidade de entrega",
    value: withWindow > 0
      ? round1((onTime / withWindow) * 100) : null,
    format: "percent",
    detail: withWindow === 0
      ? "Sem entrega com janela agendada conhecida no período."
      : `${onTime} de ${withWindow} entregas com janela dentro `
        + "do prazo.",
    formula: "Entregues até o fim da janela ÷ entregues com "
      + "janela conhecida × 100",
    source: "sales_orders.delivered_at × scheduled_end_at",
    coverage: deliveredCount > 0
      ? `${withWindow} de ${deliveredCount} entregas com janela `
        + "conhecida"
      : "sem entregas no período",
  });
  const medianDelay = cur.delivered.median_delay_minutes;
  card({
    key: "atraso_mediano_entrega",
    label: "Atraso mediano das entregas atrasadas (min)",
    value: medianDelay === null || medianDelay === undefined
      ? null : Math.round(num(medianDelay)),
    format: "number",
    detail: num(cur.delivered.late) === 0
      ? "Nenhuma entrega atrasada com janela conhecida."
      : `${num(cur.delivered.late)} entrega(s) atrasada(s) no `
        + "período.",
    formula: "Mediana de (delivered_at − scheduled_end_at) só "
      + "das atrasadas, em minutos",
    source: "sales_orders.delivered_at × scheduled_end_at",
  });
  if (commercial) {
    const discount = cents(cur.delivered.discount_total);
    const subtotal = cents(cur.delivered.subtotal_total);
    card({
      key: "desconto_concedido",
      label: "Desconto concedido (entregues)",
      value: discount, format: "money",
      detail: subtotal > 0
        ? `${round1((discount / subtotal) * 100)}% do valor `
          + "bruto dos itens das encomendas entregues."
        : "Sem item bruto no recorte.",
      formula: "Desconto de item + desconto de documento das "
        + "encomendas entregues no período",
      source: "sales_orders (item_discount_amount + "
        + "order_discount_amount)",
      comparison: comparisonOf(discount,
        prev ? cents(prev.delivered.discount_total) : null),
    });
  }
  // Origem loja (Fase 9, etapa 4): recorte das mesmas definições
  // — entregues por delivered_at, confirmadas pela primeira
  // confirmação, faturamento pela receita Fase 7 das encomendas
  // entregues com origin='loja'. Sem métrica nova divergente:
  // loja + demais origens = total entregue do período.
  const lojaOf = (m: any) => (m?.byOrigin ?? [])
    .find((r: any) => r.origin === "loja");
  const lojaDelivered = num(lojaOf(cur)?.delivered_count);
  const lojaDeliveredPrev = prev
    ? num(lojaOf(prev)?.delivered_count) : null;
  const lojaConfirmed = num(lojaOf(cur)?.confirmed_count);
  const lojaConfirmedPrev = prev
    ? num(lojaOf(prev)?.confirmed_count) : null;
  card({
    key: "pedidos_loja_entregues",
    label: "Pedidos da loja entregues",
    value: lojaDelivered, format: "number",
    detail: deliveredCount > 0
      ? `${round1((lojaDelivered / deliveredCount) * 100)}% das `
        + "encomendas entregues do período vieram da loja."
      : "Sem entrega no período.",
    formula: "Encomendas entregues no período com origin='loja'",
    source: "sales_orders (origin + delivered_at)",
    comparison: comparisonOf(lojaDelivered, lojaDeliveredPrev),
  });
  card({
    key: "pedidos_loja_confirmados",
    label: "Pedidos da loja confirmados",
    value: lojaConfirmed, format: "number",
    detail: "Primeira confirmação no período (sinal verificado "
      + "ou sem sinal exigido), origem loja.",
    formula: "Primeira entrada em confirmado no período, "
      + "origin='loja'",
    source: "sales_order_events + sales_orders.origin",
    comparison: comparisonOf(lojaConfirmed, lojaConfirmedPrev),
  });
  if (commercial) {
    const lojaRevenue = (report: any) => (report?.orders ?? [])
      .filter((o: any) => o.origin === "loja"
        && (!filters.customerId
          || (filters.customerValid
            && o.customerId === filters.customerId)))
      .reduce((a: number, o: any) => a + num(o.revenueCents), 0);
    const faturamentoLoja = lojaRevenue(finance);
    const faturamentoLojaPrev = comparison
      ? lojaRevenue(financePrev) : null;
    card({
      key: "faturamento_loja",
      label: "Faturamento da loja (entregue)",
      value: faturamentoLoja, format: "money",
      detail: "Competência da entrega das encomendas da loja, "
        + "líquido de desconto; sinal sem entrega fora. Parte do "
        + "faturamento entregue total, sem somar duas vezes.",
      formula: "Soma de revenueCents (Fase 7) das encomendas "
        + "entregues com origin='loja'",
      source: "Fase 7 · getFinanceReport.orders por origem",
      comparison: comparisonOf(faturamentoLoja,
        faturamentoLojaPrev),
    });
  }
  const unsoldTotal = sql.unsoldRows.length
    ? num(sql.unsoldRows[0].total_rows) : 0;
  card({
    key: "produtos_sem_venda", label: "Produtos sem venda",
    value: unsoldTotal, format: "number",
    detail: "Produtos ativos sem item entregue no período.",
    formula: "Produtos ativos sem item em encomenda entregue "
      + "no período",
    source: "products × sales_order_items entregues",
  });
  if (commercial) {
    const pendingReviews = sql.pricingRows
      .reduce((a, r) => a + num(r.pending), 0);
    card({
      key: "revisoes_preco_pendentes",
      label: "Revisões de preço pendentes",
      value: pendingReviews, format: "number",
      detail: "Fotografia de agora; preço não muda sozinho.",
      formula: "Contagem de pricing_reviews com status pendente",
      source: "pricing_reviews",
    });
  }
  card({
    key: "clientes_novos", label: "Clientes novos cadastrados",
    value: num(cur.customers.new_customers), format: "number",
    detail: "Cadastro no período (não é compra); anonimizado "
      + "fora desta contagem.",
    formula: "Contagem de customers.created_at no período",
    source: "customers",
    comparison: comparisonOf(num(cur.customers.new_customers),
      prev ? num(prev.customers.new_customers) : null),
  });
  card({
    key: "clientes_primeira_compra",
    label: "Clientes com primeira compra",
    value: num(cur.customers.first_purchase), format: "number",
    detail: "Primeira entrega reconhecida caiu no período.",
    formula: "Clientes cuja primeira delivered_at está no período",
    source: "sales_orders entregues por cliente",
    comparison: comparisonOf(num(cur.customers.first_purchase),
      prev ? num(prev.customers.first_purchase) : null),
  });
  card({
    key: "clientes_ativos", label: "Clientes ativos compradores",
    value: num(cur.customers.active_customers), format: "number",
    detail: "Clientes distintos com entrega no período "
      + "(anonimizado conta no total).",
    formula: "COUNT(DISTINCT customer_id) das entregues",
    source: "sales_orders entregues",
    comparison: comparisonOf(num(cur.customers.active_customers),
      prev ? num(prev.customers.active_customers) : null),
  });
  card({
    key: "clientes_recorrentes", label: "Clientes recorrentes",
    value: num(sql.customerState.recurring), format: "number",
    detail: `Pelo menos 2 entregas nos últimos `
      + `${settings.recurrenceDays} dias (janela móvel até hoje).`,
    formula: "Clientes com ≥2 entregas na janela de recorrência",
    source: "sales_orders entregues por cliente",
  });
  card({
    key: "clientes_inativos", label: "Clientes inativos",
    value: num(sql.customerState.inactive), format: "number",
    detail: `Já compraram, sem entrega há mais de `
      + `${settings.inactiveDays} dias e sem encomenda futura `
      + "confirmada. Lista de reativação, não \"perdido\".",
    formula: "Última entrega há mais de X dias e sem futura "
      + "confirmada (anonimizado fora)",
    source: "sales_orders entregues + agenda futura",
  });
  if (customerNames) {
    const birthdayTotal = sql.birthdayRows.length
      ? num(sql.birthdayRows[0].total_rows) : 0;
    card({
      key: "aniversarios_proximos",
      label: "Aniversários próximos",
      value: birthdayTotal, format: "number",
      detail: `Nos próximos ${settings.birthdayDays} dias, sem `
        + "contato no painel.",
      formula: "Aniversários (mês/dia) com próxima ocorrência na "
        + "janela",
      source: "customers.birthday_month/day",
    });
  }

  // ------------------------------------------------------- tabelas
  const tables: any[] = [];
  const moneyCol = (key: string, label: string) =>
    ({ key, label, format: "money" });

  // Receita/margem por produto da Fase 7, rateadas às linhas do
  // ranking (unidade/tamanho) pelo valor líquido congelado.
  const financeKey = (productId: any, variantId: any,
    name: any, variantName: any) =>
    variantId ?? productId ?? `nome:${name}|${variantName ?? ""}`;
  const financeByKey = new Map<string, any>();
  if (commercial) {
    for (const fp of finance.products ?? []) {
      financeByKey.set(fp.productKey, fp);
    }
  }
  const keyNetTotal = new Map<string, number>();
  const keyWeightRows = new Map<string, number>();
  for (const w of sql.productCategoryWeights) {
    const key = financeKey(w.product_id, w.product_variant_id,
      w.name_snapshot, w.variant_name_snapshot);
    keyNetTotal.set(key,
      (keyNetTotal.get(key) ?? 0) + cents(w.net_total));
    keyWeightRows.set(key, (keyWeightRows.get(key) ?? 0) + 1);
  }
  const shareOf = (key: string, netCents: number) => {
    const total = keyNetTotal.get(key) ?? 0;
    if (total > 0) return netCents / total;
    const rows = keyWeightRows.get(key) ?? 0;
    return rows > 0 ? 1 / rows : 0;
  };
  // Receita do recorte (denominador da participação).
  let recorteRevenue = 0;
  if (commercial) {
    if (filters.categoryId && filters.categoryValid) {
      for (const w of sql.productCategoryWeights) {
        if (w.category_id !== filters.categoryId) continue;
        const key = financeKey(w.product_id,
          w.product_variant_id, w.name_snapshot,
          w.variant_name_snapshot);
        const fp = financeByKey.get(key);
        if (fp) {
          recorteRevenue += num(fp.revenueCents)
            * shareOf(key, cents(w.net_total));
        }
      }
    } else if (filters.productId && filters.productValid) {
      for (const fp of finance.products ?? []) {
        if (fp.productId === filters.productId) {
          recorteRevenue += num(fp.revenueCents);
        }
      }
    } else if (!filters.categoryId && !filters.productId) {
      recorteRevenue = (finance.products ?? [])
        .reduce((a: number, fp: any) =>
          a + num(fp.revenueCents), 0);
    }
  }
  let incompleteProducts = 0;

  const productColumns: any[] = [
    { key: "produto", label: "Produto", format: "text" },
    { key: "variacao", label: "Variação/tamanho", format: "text" },
    { key: "tipo", label: "Tipo", format: "text" },
    { key: "unidade", label: "Unidade", format: "text" },
    { key: "quantidade", label: "Quantidade entregue",
      format: "number" },
    { key: "encomendas", label: "Encomendas", format: "number" },
  ];
  if (commercial) {
    productColumns.push(
      moneyCol("receita", "Receita de itens"),
      { key: "participacao_pct", label: "Participação %",
        format: "percent" },
      moneyCol("preco_medio", "Preço médio realizado"),
    );
    if (financial) {
      productColumns.push(
        moneyCol("margem", "Margem de contribuição (rateio)"),
        { key: "margem_pct", label: "Margem %", format: "percent" },
        { key: "cobertura_margem", label: "Cobertura da margem",
          format: "text" },
      );
    }
  }
  const productTableRows = sql.productRows.map((r: any) => {
    const row: any = {
      produto: r.name_snapshot,
      variacao: [r.variant_name_snapshot, r.size_label_snapshot]
        .filter(Boolean).join(" · ") || null,
      tipo: r.item_kind === "personalizado" ? "Personalizado"
        : r.item_kind === "adicional" ? "Adicional" : "Catálogo",
      unidade: r.commercial_unit,
      quantidade: round2(num(r.quantity)),
      encomendas: num(r.orders_count),
    };
    if (commercial) {
      const key = financeKey(r.product_id, r.product_variant_id,
        r.name_snapshot, r.variant_name_snapshot);
      const fp = financeByKey.get(key);
      const share = shareOf(key, cents(r.net_total));
      const revenue = fp
        ? Math.round(num(fp.revenueCents) * share) : 0;
      row.receita = revenue;
      row.participacao_pct = recorteRevenue > 0
        ? round1((revenue / recorteRevenue) * 100) : null;
      row.preco_medio = num(r.quantity) > 0
        ? Math.round(revenue / num(r.quantity)) : null;
      if (financial) {
        if (!fp || fp.costIncomplete || fp.marginCents === null) {
          row.margem = null;
          row.margem_pct = null;
          row.cobertura_margem =
            "Custo incompleto — margem não calculada";
          incompleteProducts += 1;
        } else {
          const margin = Math.round(num(fp.marginCents) * share);
          row.margem = margin;
          row.margem_pct = revenue > 0
            ? round1((margin / revenue) * 100) : null;
          row.cobertura_margem =
            "Completa (rateio pela receita do item)";
        }
      }
    }
    return row;
  });
  const productTotalRows = sql.productRows.length
    ? num(sql.productRows[0].total_rows) : 0;
  tables.push({
    key: "produtos_quantidade",
    title: "Produtos mais vendidos por quantidade",
    columns: productColumns,
    rows: productTableRows,
    note: "Quantidade por produto/variação e unidade comercial; "
      + "unidades diferentes não são somadas nem comparáveis "
      + "entre si. Personalizado aparece rotulado."
      + (commercial
        ? " Receita de itens da Fase 7 (sem taxa de entrega), "
          + "rateada pelo valor líquido do item; participação "
          + "sobre a receita do recorte."
        : "")
      + (productTotalRows > productTableRows.length
        ? ` Mostrando ${productTableRows.length} de `
          + `${productTotalRows} linhas.`
        : ""),
  });

  // Categorias: receita/margem alocadas dos produtos da Fase 7
  // pelos pesos produto→categoria do período.
  const categoryAlloc = new Map<string, {
    revenue: number; margin: number; completeRevenue: number;
  }>();
  if (commercial) {
    for (const w of sql.productCategoryWeights) {
      const key = financeKey(w.product_id, w.product_variant_id,
        w.name_snapshot, w.variant_name_snapshot);
      const fp = financeByKey.get(key);
      if (!fp) continue;
      const share = shareOf(key, cents(w.net_total));
      const catKey = w.category_id ?? "__sem_categoria__";
      const alloc = categoryAlloc.get(catKey) ?? {
        revenue: 0, margin: 0, completeRevenue: 0,
      };
      const revenue = num(fp.revenueCents) * share;
      alloc.revenue += revenue;
      if (!fp.costIncomplete && fp.marginCents !== null) {
        alloc.margin += num(fp.marginCents) * share;
        alloc.completeRevenue += revenue;
      }
      categoryAlloc.set(catKey, alloc);
    }
  }
  const categoryRevenueTotal = [...categoryAlloc.values()]
    .reduce((a, x) => a + x.revenue, 0);
  const categoryColumns: any[] = [
    { key: "categoria", label: "Categoria", format: "text" },
    { key: "encomendas", label: "Encomendas", format: "number" },
    { key: "linhas", label: "Linhas de item", format: "number" },
    { key: "cobertura_snapshot", label: "Cobertura do snapshot",
      format: "text" },
  ];
  if (commercial) {
    categoryColumns.push(
      moneyCol("receita", "Receita de itens"),
      { key: "participacao_pct", label: "Participação %",
        format: "percent" },
    );
    if (financial) {
      categoryColumns.push(
        moneyCol("margem", "Margem de contribuição (rateio)"),
        { key: "margem_pct", label: "Margem % (parte completa)",
          format: "percent" },
        { key: "cobertura_margem", label: "Cobertura da margem",
          format: "text" },
      );
    }
  }
  let snapshotLines = 0;
  let backfillLines = 0;
  let categoryLines = 0;
  const categoryTableRows = sql.categoryRows.map((r: any) => {
    snapshotLines += num(r.snapshot_lines);
    backfillLines += num(r.backfill_lines);
    categoryLines += num(r.lines);
    const row: any = {
      categoria: r.category_name ?? "Sem categoria",
      encomendas: num(r.orders_count),
      linhas: num(r.lines),
      cobertura_snapshot: sql.hasSnapshot
        ? `${num(r.snapshot_lines)} de ${num(r.lines)} linhas `
          + "com snapshot da venda"
          + (num(r.backfill_lines) > 0
            ? `; ${num(r.backfill_lines)} com categoria atual `
              + "(backfill rotulado)"
            : "")
          + "; restante pela categoria atual"
        : "Sem snapshot: categoria atual do produto",
    };
    if (commercial) {
      const alloc = categoryAlloc.get(
        r.category_id ?? "__sem_categoria__")
        ?? { revenue: 0, margin: 0, completeRevenue: 0 };
      row.receita = Math.round(alloc.revenue);
      row.participacao_pct = categoryRevenueTotal > 0
        ? round1((alloc.revenue / categoryRevenueTotal) * 100)
        : null;
      if (financial) {
        const hasComplete = alloc.completeRevenue > 0;
        row.margem = hasComplete
          ? Math.round(alloc.margin) : null;
        row.margem_pct = hasComplete
          ? round1((alloc.margin / alloc.completeRevenue) * 100)
          : null;
        row.cobertura_margem = alloc.revenue > 0
          ? `${round1((alloc.completeRevenue / alloc.revenue)
              * 100)}% da receita com custo completo`
          : "Sem receita no recorte";
      }
    }
    return row;
  });
  tables.push({
    key: "categorias",
    title: "Vendas por categoria",
    columns: categoryColumns,
    rows: categoryTableRows,
    note: (sql.hasSnapshot
      ? `Snapshot de categoria da venda em ${snapshotLines} de `
        + `${categoryLines} linhas`
        + (backfillLines > 0
          ? `; ${backfillLines} com categoria atual `
            + "(backfill rotulado, não é snapshot histórico)"
          : "")
        + "; o restante usa a categoria atual do produto."
      : "Categoria atual do produto aplicada ao histórico "
        + "(snapshot da migração 028 ainda indisponível).")
      + (commercial
        ? " Receita/margem rateadas dos produtos da Fase 7; "
          + "margem é da parte com custo completo, com cobertura."
        : ""),
  });

  tables.push({
    key: "produtos_sem_venda",
    title: "Produtos ativos sem venda no período",
    columns: [
      { key: "produto", label: "Produto", format: "text" },
      { key: "categoria", label: "Categoria", format: "text" },
      { key: "ultima_venda", label: "Última venda entregue",
        format: "text" },
      { key: "dias_sem_venda", label: "Dias sem venda",
        format: "number" },
    ],
    rows: sql.unsoldRows.map((r: any) => {
      const last = dateStr(r.last_sale_day);
      return {
        produto: r.name,
        categoria: r.category_name ?? "Sem categoria",
        ultima_venda: last ?? "Nunca vendeu",
        dias_sem_venda: last ? daysBetween(last, today) : null,
      };
    }),
    note: `${unsoldTotal} produto(s) ativo(s) sem venda no `
      + "período"
      + (unsoldTotal > sql.unsoldRows.length
        ? `; mostrando ${sql.unsoldRows.length} há mais tempo `
          + "sem vender."
        : "."),
  });

  // Status agora.
  const statusColumns: any[] = [
    { key: "documento", label: "Documento", format: "text" },
    { key: "status", label: "Status", format: "text" },
    { key: "quantidade", label: "Quantidade", format: "number" },
  ];
  if (commercial) {
    statusColumns.push(moneyCol("valor", "Valor das encomendas"));
  }
  tables.push({
    key: "status_agora",
    title: "Documentos por status agora",
    columns: statusColumns,
    rows: sql.statusRows.map((r: any) => {
      const row: any = {
        documento: r.document_kind === "encomenda"
          ? "Encomenda" : "Orçamento",
        status: STATUS_LABEL[r.status] ?? r.status,
        quantidade: num(r.qty),
      };
      if (commercial) {
        // Valor só onde é carteira/orçado aberto; entregue e
        // cancelado não viram "valor" para não confundir com
        // faturamento.
        row.valor = ["entregue", "cancelado",
          "orcamento_rascunho", "orcamento_recusado",
          "orcamento_expirado"].includes(r.status)
          ? null : cents(r.total);
      }
      return row;
    }),
    note: "Fotografia de agora, sem comparativo. Valor é o total "
      + "congelado dos documentos abertos, não faturamento.",
  });

  // Vendas por origem da encomenda (Fase 9, etapa 4).
  const ORIGIN_LABEL: Record<string, string> = {
    loja: "Loja virtual", orcamento: "Orçamento convertido",
    pedido_rapido: "Pedido rápido", duplicado: "Duplicado",
    migracao: "Migração",
  };
  const originColumns: any[] = [
    { key: "origem", label: "Origem", format: "text" },
    { key: "entregues", label: "Entregues no período",
      format: "number" },
    { key: "confirmadas", label: "Confirmadas no período",
      format: "number" },
  ];
  if (commercial)
    originColumns.push(moneyCol("faturamento",
      "Faturamento entregue (Fase 7)"));
  const revenueByOrigin = new Map<string, number>();
  if (commercial) {
    for (const o of finance?.orders ?? []) {
      if (filters.customerId
          && (!filters.customerValid
            || o.customerId !== filters.customerId)) continue;
      revenueByOrigin.set(o.origin,
        (revenueByOrigin.get(o.origin) ?? 0)
          + num(o.revenueCents));
    }
  }
  tables.push({
    key: "vendas_origem",
    title: "Vendas por origem da encomenda",
    columns: originColumns,
    rows: ["loja", "orcamento", "pedido_rapido", "duplicado",
      "migracao"].map((origin) => {
      const r = (cur.byOrigin ?? [])
        .find((x: any) => x.origin === origin);
      const row: any = {
        origem: ORIGIN_LABEL[origin] ?? origin,
        entregues: num(r?.delivered_count),
        confirmadas: num(r?.confirmed_count),
      };
      if (commercial)
        row.faturamento = revenueByOrigin.get(origin) ?? 0;
      return row;
    }),
    note: "Mesmas definições dos cartões: entregue por "
      + "delivered_at, confirmada pela primeira confirmação e "
      + "faturamento pela competência da Fase 7. A soma das "
      + "origens fecha com o total do período"
      + (filters.customerId
        ? " no recorte do cliente filtrado." : "."),
  });

  // Coorte de orçamentos.
  const outcomeLabel: Record<string, string> = {
    convertido: "Convertido em encomenda",
    recusado: "Recusado", expirado: "Expirado",
    aberto: "Ainda aberto", cancelado: "Cancelado",
  };
  const quoteColumns: any[] = [
    { key: "resultado", label: "Resultado da coorte",
      format: "text" },
    { key: "quantidade", label: "Quantidade", format: "number" },
    { key: "participacao_pct", label: "Participação %",
      format: "percent" },
  ];
  if (commercial) {
    quoteColumns.push(moneyCol("valor", "Valor orçado"));
  }
  tables.push({
    key: "orcamentos_coorte",
    title: "Orçamentos emitidos no período (coorte)",
    columns: quoteColumns,
    rows: ["convertido", "recusado", "expirado", "aberto",
      "cancelado"].map((outcome) => {
      const found = quoteOutcome(cur, outcome);
      const row: any = {
        resultado: outcomeLabel[outcome],
        quantidade: num(found?.qty),
        participacao_pct: issued > 0
          ? round1((num(found?.qty) / issued) * 100) : null,
      };
      if (commercial) row.valor = cents(found?.total);
      return row;
    }),
    note: "Coorte pela primeira emissão, estado atual. Coorte "
      + "recente pode estar parcial (ainda aberto).",
  });

  // Cancelamentos por motivo.
  const cancelColumns: any[] = [
    { key: "motivo", label: "Motivo", format: "text" },
    { key: "quantidade", label: "Quantidade", format: "number" },
  ];
  if (commercial) {
    cancelColumns.push(moneyCol("valor", "Valor cancelado"));
  }
  tables.push({
    key: "cancelamentos_motivo",
    title: "Cancelamentos no período por motivo",
    columns: cancelColumns,
    rows: sql.cancelReasons.map((r: any) => {
      const row: any = {
        motivo: r.reason === "sem_motivo"
          ? "Sem motivo registrado" : r.reason,
        quantidade: num(r.qty),
      };
      if (commercial) row.valor = cents(r.total);
      return row;
    }),
    note: "Encomendas canceladas no período; motivo como "
      + "registrado no cancelamento.",
  });

  if (commercial) {
    const pricingColumns: any[] = [
      { key: "motivo", label: "Motivo da revisão",
        format: "text" },
      { key: "pendentes", label: "Pendentes", format: "number" },
    ];
    if (financial) {
      pricingColumns.push(
        { key: "abaixo_custo", label: "Abaixo do custo",
          format: "number" },
        { key: "abaixo_meta", label: "Abaixo da meta",
          format: "number" },
        { key: "sem_referencia", label: "Sem referência",
          format: "number" },
      );
    }
    pricingColumns.push(
      { key: "mais_antiga_dias", label: "Mais antiga (dias)",
        format: "number" });
    tables.push({
      key: "revisoes_preco",
      title: "Revisões de preço pendentes agora",
      columns: pricingColumns,
      rows: sql.pricingRows.map((r: any) => {
        const row: any = {
          motivo: REVIEW_LABEL[r.trigger_kind] ?? r.trigger_kind,
          pendentes: num(r.pending),
          mais_antiga_dias: r.oldest_day
            ? daysBetween(dateStr(r.oldest_day)!, today) : null,
        };
        if (financial) {
          row.abaixo_custo = num(r.below_cost);
          row.abaixo_meta = num(r.below_target);
          row.sem_referencia = num(r.no_reference);
        }
        return row;
      }),
      note: "Entre as revisões pendentes: abaixo do custo = preço "
        + "atual menor que o custo completo recalculado; abaixo "
        + "da meta = menor que o sugerido. Fotografia das "
        + "revisões, não o relatório completo de precificação.",
    });
  }

  // Origem dos clientes.
  tables.push({
    key: "clientes_origem",
    title: "Origem dos clientes",
    columns: [
      { key: "origem", label: "Origem", format: "text" },
      { key: "cadastrados", label: "Cadastrados no período",
        format: "number" },
      { key: "compradores", label: "Compradores no período",
        format: "number" },
    ],
    rows: sql.originRows
      .filter((r: any) => num(r.registered) > 0
        || num(r.buyers) > 0)
      .map((r: any) => ({
        origem: SOURCE_LABEL[r.source] ?? r.source,
        cadastrados: num(r.registered),
        compradores: num(r.buyers),
      })),
    note: "Origem como cadastrada; manual/desconhecida não vira "
      + "canal inventado. Comprador = entrega no período.",
  });

  // Ranking de clientes por valor (comercial + nomes).
  if (commercial && customerNames) {
    const revenueByOrder = new Map<string, number>(
      (finance.orders ?? []).map((o: any) =>
        [o.orderId, num(o.revenueCents)]));
    const byCustomer = new Map<string, any>();
    let anonymizedOrders = 0;
    for (const m of sql.orderMap) {
      if (m.anonymized_at) { anonymizedOrders += 1; continue; }
      const entry = byCustomer.get(m.customer_id) ?? {
        cliente: m.customer_name, encomendas: 0, valor: 0,
        ultima: null as string | null,
      };
      entry.encomendas += 1;
      entry.valor += revenueByOrder.get(m.id) ?? 0;
      const day = dateStr(m.delivered_day);
      if (day && (!entry.ultima || day > entry.ultima)) {
        entry.ultima = day;
      }
      byCustomer.set(m.customer_id, entry);
    }
    const ranking = [...byCustomer.values()]
      .sort((a, b) => b.valor - a.valor).slice(0, 20);
    tables.push({
      key: "clientes_valor",
      title: "Clientes por valor entregue no período",
      columns: [
        { key: "cliente", label: "Cliente", format: "text" },
        { key: "encomendas", label: "Encomendas entregues",
          format: "number" },
        moneyCol("valor", "Valor entregue"),
        moneyCol("ticket_medio", "Ticket médio"),
        { key: "ultima_entrega", label: "Última entrega",
          format: "text" },
      ],
      rows: ranking.map((r) => ({
        cliente: r.cliente,
        encomendas: r.encomendas,
        valor: r.valor,
        ticket_medio: r.encomendas > 0
          ? Math.round(r.valor / r.encomendas) : null,
        ultima_entrega: r.ultima,
      })),
      note: "Valor é a receita das encomendas entregues (Fase 7, "
        + "por encomenda), sem contato/documento."
        + (anonymizedOrders > 0
          ? ` ${anonymizedOrders} encomenda(s) de cliente `
            + "anonimizado fora do ranking, dentro dos totais."
          : ""),
    });
  }

  if (customerNames) {
    const inactiveColumns: any[] = [
      { key: "cliente", label: "Cliente", format: "text" },
      { key: "ultima_entrega", label: "Última entrega",
        format: "text" },
      { key: "dias_sem_comprar", label: "Dias sem comprar",
        format: "number" },
      { key: "encomendas_total", label: "Encomendas entregues",
        format: "number" },
    ];
    if (commercial) {
      inactiveColumns.push(
        moneyCol("valor_historico", "Valor histórico entregue"));
    }
    tables.push({
      key: "clientes_inativos_lista",
      title: "Clientes inativos (reativação)",
      columns: inactiveColumns,
      rows: sql.inactiveRows.map((r: any) => {
        const last = dateStr(r.last_day);
        const row: any = {
          cliente: r.name,
          ultima_entrega: last,
          dias_sem_comprar: last
            ? daysBetween(last, today) : null,
          encomendas_total: num(r.total_orders),
        };
        if (commercial) {
          row.valor_historico = cents(r.historical_total);
        }
        return row;
      }),
      note: `Sem entrega há mais de ${settings.inactiveDays} `
        + "dias e sem encomenda futura confirmada; sem contato "
        + "no painel. Valor histórico é o total congelado das "
        + "encomendas entregues.",
    });

    tables.push({
      key: "aniversarios_proximos_lista",
      title: "Aniversários próximos",
      columns: [
        { key: "cliente", label: "Cliente", format: "text" },
        { key: "aniversario", label: "Aniversário",
          format: "text" },
        { key: "em_dias", label: "Em (dias)", format: "number" },
        { key: "consentimento_marketing",
          label: "Consentimento de marketing", format: "text" },
      ],
      rows: sql.birthdayRows.map((r: any) => ({
        cliente: r.name,
        aniversario: `${String(r.birthday_day).padStart(2, "0")}/`
          + `${String(r.birthday_month).padStart(2, "0")}`,
        em_dias: num(r.in_days),
        consentimento_marketing: r.marketing_consent_at
          ? "Sim" : "Não registrado",
      })),
      note: `Próximos ${settings.birthdayDays} dias, sem contato `
        + "no painel; 29/02 cai em 28/02 em ano não bissexto. "
        + "Nenhuma mensagem é disparada automaticamente.",
    });
  }

  if (commercial && financial && incompleteProducts > 0) {
    warnings.push(`Margem de ${incompleteProducts} linha(s) do `
      + "ranking de produtos não calculada por custo incompleto "
      + "(rateio da Fase 7); receita continua exibida.");
  }

  // --------------------------------------------------------- série
  const bucketLabel = sql.bucket === "day" ? "por dia"
    : sql.bucket === "week" ? "por semana" : "por mês";
  const pointsByDay = new Map<string, number>(
    sql.seriesRows.map((r: any) =>
      [dateStr(r.bucket_day)!, num(r.qty)]));
  const points: { label: string; value: number }[] = [];
  if (sql.bucket === "day") {
    for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
      points.push({ label: d, value: pointsByDay.get(d) ?? 0 });
    }
  } else {
    // Semana/mês: só buckets com movimento, rotulados pelo
    // início do bucket (sem inventar zeros fora do recorte).
    for (const [day, value] of [...pointsByDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))) {
      points.push({ label: day, value });
    }
  }
  const series = [{
    key: "entregas_periodo",
    label: `Encomendas entregues ${bucketLabel}`,
    points,
  }];

  // ------------------------------------------------------ atenção
  const attention: any[] = [];
  const overdue = num(sql.agenda.overdue);
  const dueToday = num(sql.agenda.due_today);
  const dueTomorrow = num(sql.agenda.due_tomorrow);
  if (overdue > 0) {
    attention.push({
      key: "entregas_atrasadas", label: "Entregas atrasadas",
      count: overdue, href: "/agenda", severity: "alta",
      detail: "Agendamento vencido e ainda não entregue/"
        + "cancelado.",
    });
  }
  if (dueToday > 0) {
    attention.push({
      key: "entregas_hoje", label: "Entregas de hoje",
      count: dueToday, href: "/agenda", severity: "media",
      detail: "Agendadas para hoje no fuso da empresa, ainda "
        + "não entregues.",
    });
  }
  if (dueTomorrow > 0) {
    attention.push({
      key: "entregas_amanha", label: "Entregas de amanhã",
      count: dueTomorrow, href: "/agenda", severity: "baixa",
      detail: "Agendadas para amanhã no fuso da empresa.",
    });
  }
  if (commercial) {
    const pendingReviews = sql.pricingRows
      .reduce((a, r) => a + num(r.pending), 0);
    if (pendingReviews > 0) {
      attention.push({
        key: "revisoes_preco_pendentes",
        label: "Revisões de preço pendentes",
        count: pendingReviews, href: "/precificacao",
        severity: "media",
        detail: "Custo/configuração mudou; preço não muda "
          + "sozinho.",
      });
    }
  }
  const inactiveCount = num(sql.customerState.inactive);
  if (inactiveCount > 0) {
    attention.push({
      key: "clientes_inativos", label: "Clientes inativos",
      count: inactiveCount, href: "/clientes",
      severity: "baixa",
      detail: `Sem entrega há mais de ${settings.inactiveDays} `
        + "dias e sem encomenda futura confirmada.",
    });
  }
  if (customerNames && sql.birthdayRows.length > 0) {
    attention.push({
      key: "aniversarios_proximos",
      label: "Aniversários próximos",
      count: num(sql.birthdayRows[0].total_rows),
      href: "/clientes", severity: "baixa",
      detail: `Nos próximos ${settings.birthdayDays} dias.`,
    });
  }

  return { cards, tables, series, warnings, attention };
}
