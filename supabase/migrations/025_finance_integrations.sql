-- GestConfeita Fase 7 · etapa 2 — integrações sem duplicidade e
-- backfill (plano fase7 §3.1–§3.2, §4 etapa 2).
--
-- O schema da etapa 1 (024) já tinha eventos de integração, títulos,
-- baixas e alocações. Esta migração acrescenta só o que a integração
-- precisa para não fingir número:
--
-- 1. Postings de COMPETÊNCIA (financial_accrual_postings): receita na
--    entrega, CMV, perdas, taxa real de cartão, retenção e o
--    adiantamento de cliente (passivo) são fatos de competência sem
--    movimento de caixa — não são título nem baixa. Valor com sinal
--    na direção da categoria (receita/custo/despesa positivos no
--    reconhecimento, negativos no estorno; adiantamento positivo =
--    deve ao cliente, negativo = conversão/devolução). Imutável:
--    correção é posting inverso ligado ao original. É a fonte do
--    resultado/lucro da etapa 4; sinal sem entrega nunca vira receita
--    porque só nasce posting de adiantamento até a entrega.
-- 2. Conta padrão das baixas espelhadas: regra honesta e testável —
--    conta marcada is_default (owner/admin escolhe); sem marca, a
--    primeira conta ativa não-sistema (criação, depois id); sem
--    nenhuma conta ativa, nasce a conta de sistema
--    "A definir (integrações)" com saldo inicial zero — o dinheiro
--    espelhado fica visível nela até a pessoa transferir para a
--    conta real, nunca fingindo caixa/banco que não existe.
-- 3. Taxa real de cartão no pagamento da encomenda
--    (sales_order_payments.fee_amount): informada por quem registra,
--    nunca percentual presumido. Nula = taxa não informada.
-- 4. Guardas de espelho: título/baixa de integração não é editável
--    como lançamento manual; os únicos ajustes permitidos são os da
--    própria integração, conferidos contra a fonte (total da
--    encomenda, encomenda cancelada/entregue, recebimento estornado).

-- ------------------------------------------------------- conta padrão
alter table public.financial_accounts
  add column if not exists is_default boolean not null default false,
  add column if not exists is_system boolean not null default false;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'financial_accounts_default_active_check') then
    alter table public.financial_accounts
      add constraint financial_accounts_default_active_check
      check (not is_default or is_active);
  end if;
end $$;
create unique index if not exists financial_accounts_default_uq
  on public.financial_accounts(company_id) where is_default;
create unique index if not exists financial_accounts_system_uq
  on public.financial_accounts(company_id) where is_system;

-- Conta das baixas espelhadas (regra no cabeçalho). SECURITY DEFINER
-- porque member que registra sinal não cadastra conta (matriz §2.4),
-- mas a integração precisa de uma conta real ou da conta "a definir"
-- de sistema — nunca de saldo inventado.
create or replace function app.ensure_financial_integration_account(
  p_company_id uuid)
returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  acc_id uuid;
begin
  if not app.is_company_member(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(
    hashtextextended('finance-account:' || p_company_id::text, 0));
  select id into acc_id from public.financial_accounts
   where company_id = p_company_id and is_active
   order by is_default desc, is_system asc, created_at, id
   limit 1;
  if acc_id is not null then
    return acc_id;
  end if;
  insert into public.financial_accounts(
    company_id, name, kind, opening_balance, opening_date,
    is_active, is_system, notes)
  values (p_company_id, 'A definir (integrações)', 'outro', 0,
    current_date, true, true,
    'Conta de sistema das integrações: baixas espelhadas de '
    || 'encomendas/compras caem aqui enquanto nenhuma conta real '
    || 'está ativa/padrão. Transfira para a conta real; saldo '
    || 'inicial zero, nenhum valor presumido.')
  on conflict (company_id, lower(trim(name))) do update
    set is_system = true, is_active = true
  returning id into acc_id;
  return acc_id;
end $$;
grant execute on function
  app.ensure_financial_integration_account(uuid) to authenticated;

-- Conta de sistema não renomeia/desativa/muda abertura; is_system é
-- imutável. is_default muda só por owner/admin (RLS da tabela).
create or replace function app.check_financial_account_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if new.company_id <> old.company_id
    or new.created_by is distinct from old.created_by
    or new.is_system <> old.is_system then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if old.is_system and (
    new.name <> old.name or new.kind <> old.kind
    or not new.is_active
    or new.opening_balance <> old.opening_balance
    or new.opening_date <> old.opening_date) then
    raise exception 'conta_sistema_protegida' using errcode = '23514';
  end if;
  if (new.opening_balance <> old.opening_balance
      or new.opening_date <> old.opening_date)
    and exists (select 1 from public.financial_settlements s
      where s.company_id = old.company_id and s.account_id = old.id)
  then
    raise exception 'saldo_inicial_imutavel' using errcode = '23514';
  end if;
  return new;
end $$;

-- ------------------------------------------- papel do lançamento espelhado
alter table public.financial_entries
  add column if not exists integration_role text
  check (integration_role is null or integration_role in (
    'encomenda_titulo','encomenda_reembolso','compra_titulo',
    'compra_credito','taxa_pagamento'));
alter table public.financial_settlements
  add column if not exists integration_role text
  check (integration_role is null or integration_role in (
    'pagamento_encomenda','reembolso_encomenda','taxa_pagamento',
    'estorno_pagamento','estorno_taxa'));
-- Um título principal por encomenda, um reembolso a pagar ativo por
-- encomenda, um título por recebimento e um crédito por estorno de
-- recebimento: a trava estrutural contra duplicidade, além do evento.
create unique index if not exists financial_entries_order_title_uq
  on public.financial_entries(company_id, sales_order_id)
  where integration_role = 'encomenda_titulo';
create unique index if not exists financial_entries_order_refund_uq
  on public.financial_entries(company_id, sales_order_id)
  where integration_role = 'encomenda_reembolso'
    and cancelled_at is null;
create unique index if not exists financial_entries_receipt_title_uq
  on public.financial_entries(company_id, goods_receipt_id)
  where integration_role = 'compra_titulo';
create unique index if not exists financial_entries_receipt_credit_uq
  on public.financial_entries(company_id, goods_receipt_id)
  where integration_role = 'compra_credito';

-- Título cancelado não tem saldo aberto (o pago virou reembolso a
-- pagar / crédito próprio); alocado histórico continua visível.
create or replace view public.financial_entry_balances
with (security_invoker = true) as
select e.company_id, e.id as entry_id, e.amount,
  coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) as allocated_amount,
  case when e.cancelled_at is not null then 0
    else e.amount - coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) end as open_amount,
  case
    when e.cancelled_at is not null then 'cancelado'
    when coalesce(sum(case when s.settlement_kind = 'estorno'
        then -al.amount else al.amount end), 0) >= e.amount
      then 'baixado'
    when coalesce(sum(case when s.settlement_kind = 'estorno'
        then -al.amount else al.amount end), 0) > 0 then 'parcial'
    else 'aberto'
  end as derived_status
from public.financial_entries e
left join public.financial_settlement_allocations al
  on al.company_id = e.company_id and al.entry_id = e.id
left join public.financial_settlements s
  on s.company_id = al.company_id and s.id = al.settlement_id
group by e.company_id, e.id, e.amount, e.cancelled_at;

-- --------------------------------------------- taxa real do cartão
alter table public.sales_order_payments
  add column if not exists fee_amount numeric(14,2)
  check (fee_amount is null or (fee_amount >= 0
    and fee_amount < amount
    and method in ('cartao_credito','cartao_debito')
    and kind in ('sinal','saldo','parcial')));

-- ------------------------------------------ postings de competência
create table if not exists public.financial_accrual_postings (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  category_id uuid not null,
  accrual_date date not null,
  -- Sinal na direção da categoria (cabeçalho); nunca zero.
  amount numeric(14,2) not null check (amount <> 0),
  description text not null
    check (char_length(trim(description)) between 1 and 200),
  origin text not null default 'integracao'
    check (origin in ('manual','encomenda','compra','estoque',
      'producao','integracao','legado')),
  integration_role text
    check (integration_role is null or integration_role in (
      'adiantamento','conversao_adiantamento','receita_produtos',
      'receita_entrega','retencao','cmv','perdas','taxa_pagamento',
      'credito_fornecedor','ganho_inventario','estorno')),
  -- Agrupamento da reconciliação de perdas de produção
  -- (ordem de produção + alocação), para o alvo acumulado fechar.
  integration_bucket text
    check (integration_bucket is null
      or char_length(integration_bucket) between 3 and 240),
  customer_id uuid,
  supplier_id uuid,
  sales_order_id uuid,
  sales_order_payment_id uuid,
  purchase_order_id uuid,
  goods_receipt_id uuid,
  stock_operation_id uuid,
  production_order_id uuid,
  financial_entry_id uuid,
  financial_settlement_id uuid,
  integration_event_id uuid,
  reversal_of_id uuid,
  notes text check (notes is null or char_length(notes) <= 1000),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 240),
  payload_hash text not null check (char_length(payload_hash) > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, category_id)
    references public.financial_categories(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_payment_id)
    references public.sales_order_payments(company_id, id),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id),
  foreign key (company_id, goods_receipt_id)
    references public.goods_receipts(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  foreign key (company_id, financial_entry_id)
    references public.financial_entries(company_id, id),
  foreign key (company_id, financial_settlement_id)
    references public.financial_settlements(company_id, id),
  foreign key (company_id, integration_event_id)
    references public.financial_integration_events(company_id, id),
  foreign key (company_id, reversal_of_id)
    references public.financial_accrual_postings(company_id, id),
  check (customer_id is null or supplier_id is null)
);
create index if not exists financial_accrual_date_idx
  on public.financial_accrual_postings(company_id, accrual_date);
create index if not exists financial_accrual_category_idx
  on public.financial_accrual_postings(company_id, category_id);
create index if not exists financial_accrual_order_idx
  on public.financial_accrual_postings(company_id, sales_order_id)
  where sales_order_id is not null;
create index if not exists financial_accrual_bucket_idx
  on public.financial_accrual_postings(company_id, integration_bucket)
  where integration_bucket is not null;

create or replace function app.check_financial_accrual_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare cat record;
begin
  select kind, is_active into cat from public.financial_categories
   where company_id = new.company_id and id = new.category_id;
  if cat is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if not cat.is_active then
    raise exception 'categoria_inativa' using errcode = '23514';
  end if;
  if app.financial_period_locked(new.company_id, new.accrual_date) then
    raise exception 'periodo_fechado' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_accrual_postings_guard
  on public.financial_accrual_postings;
create trigger financial_accrual_postings_guard
  before insert on public.financial_accrual_postings
  for each row execute function app.check_financial_accrual_insert();
drop trigger if exists financial_accrual_postings_immutable
  on public.financial_accrual_postings;
create trigger financial_accrual_postings_immutable
  before update or delete on public.financial_accrual_postings
  for each row execute function app.check_financial_immutable();

alter table public.financial_accrual_postings
  enable row level security;
drop policy if exists financial_accrual_postings_select
  on public.financial_accrual_postings;
create policy financial_accrual_postings_select
  on public.financial_accrual_postings
  for select to authenticated
  using (app.is_company_member(company_id));
drop policy if exists financial_accrual_postings_insert
  on public.financial_accrual_postings;
create policy financial_accrual_postings_insert
  on public.financial_accrual_postings
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
grant select, insert, update, delete
  on public.financial_accrual_postings to authenticated;

-- ------------------------------- guardas do título espelhado (024+)
-- Mesma função da 024, com as exceções conferidas contra a fonte:
-- cancelar título de encomenda cancelada/recebimento estornado (mesmo
-- com baixa alocada: o pago vira reembolso/crédito próprio), ajustar
-- valor/vencimento do título da encomenda para o total/data atuais
-- do documento e converter categoria/competência na entrega.
create or replace function app.check_financial_entry()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  grp record;
  rule record;
  net_allocated numeric;
  src_order_status text;
  src_order_total numeric;
  src_order_scheduled timestamptz;
  src_order_delivered timestamptz;
  src_receipt_status text;
  integration_cancel boolean := false;
  integration_adjust boolean := false;
begin
  if tg_op = 'INSERT' then
    if new.cancelled_at is not null then
      raise exception 'titulo_nasce_cancelado' using errcode = '23514';
    end if;
    perform app.financial_category_compatible(new.company_id,
      new.category_id,
      case when new.kind = 'receber'
        then array['receita','adiantamento']
        else array['custo','despesa','adiantamento','ativo'] end);
    if new.customer_id is not null and not exists (
      select 1 from public.customers c
      where c.company_id = new.company_id and c.id = new.customer_id
        and c.deleted_at is null) then
      raise exception 'vinculo_invalido' using errcode = '23503';
    end if;
    if new.supplier_id is not null and not exists (
      select 1 from public.suppliers s
      where s.company_id = new.company_id and s.id = new.supplier_id
        and s.deleted_at is null) then
      raise exception 'vinculo_invalido' using errcode = '23503';
    end if;
    if app.financial_period_locked(new.company_id, new.accrual_date)
    then
      raise exception 'periodo_fechado' using errcode = '23514';
    end if;
    if new.installment_group_id is not null then
      select * into grp from public.financial_installment_groups
        where company_id = new.company_id
          and id = new.installment_group_id for update;
      if grp is null or grp.kind <> new.kind
        or new.installment_number > grp.installment_count then
        raise exception 'parcela_invalida' using errcode = '23514';
      end if;
      if coalesce((select sum(amount) from public.financial_entries e
            where e.company_id = new.company_id
              and e.installment_group_id = new.installment_group_id
              and e.cancelled_at is null), 0) + new.amount
          > grp.total_amount then
        raise exception 'parcelas_maior_que_total'
          using errcode = '23514';
      end if;
    end if;
    if new.recurring_rule_id is not null then
      select kind into rule from public.financial_recurring_rules
        where company_id = new.company_id
          and id = new.recurring_rule_id;
      if rule is null or rule.kind <> new.kind then
        raise exception 'recorrencia_invalida' using errcode = '23514';
      end if;
    end if;
    return new;
  end if;
  -- UPDATE
  if old.cancelled_at is not null then
    raise exception 'titulo_cancelado_imutavel' using errcode = '23514';
  end if;
  if (new.company_id, new.kind, new.origin, new.sales_order_id,
      new.sales_order_payment_id, new.purchase_order_id,
      new.goods_receipt_id, new.stock_operation_id,
      new.production_order_id, new.installment_group_id,
      new.installment_number, new.recurring_rule_id,
      new.occurrence_key, new.legacy_id, new.idempotency_key,
      new.payload_hash, new.created_by, new.integration_role)
    is distinct from
    (old.company_id, old.kind, old.origin, old.sales_order_id,
      old.sales_order_payment_id, old.purchase_order_id,
      old.goods_receipt_id, old.stock_operation_id,
      old.production_order_id, old.installment_group_id,
      old.installment_number, old.recurring_rule_id,
      old.occurrence_key, old.legacy_id, old.idempotency_key,
      old.payload_hash, old.created_by, old.integration_role) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  select coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) into net_allocated
    from public.financial_settlement_allocations al
    join public.financial_settlements s
      on s.company_id = al.company_id and s.id = al.settlement_id
    where al.company_id = old.company_id and al.entry_id = old.id;
  if old.integration_role = 'encomenda_titulo'
      and old.sales_order_id is not null then
    select status, total_amount, scheduled_start_at, delivered_at
      into src_order_status, src_order_total, src_order_scheduled,
        src_order_delivered
      from public.sales_orders
     where company_id = old.company_id and id = old.sales_order_id;
  end if;
  if old.integration_role = 'compra_titulo'
      and old.goods_receipt_id is not null then
    select status into src_receipt_status from public.goods_receipts
     where company_id = old.company_id and id = old.goods_receipt_id;
  end if;
  integration_cancel := coalesce(
    (old.integration_role in ('encomenda_titulo','encomenda_reembolso')
      and exists (select 1 from public.sales_orders o
        where o.company_id = old.company_id
          and o.id = old.sales_order_id and o.status = 'cancelado'))
    or (old.integration_role = 'compra_titulo'
      and src_receipt_status = 'estornado'), false);
  if new.cancelled_at is not null then
    -- Cancelar título manual é owner/admin (matriz §2.4). Título
    -- espelhado cancela com a fonte, na transação de quem cancelou
    -- a encomenda/estornou o recebimento (papel já conferido lá).
    if not app.has_company_role(old.company_id,
        array['owner','admin'])
      and not integration_cancel then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
    if net_allocated <> 0 and not integration_cancel then
      raise exception 'titulo_com_baixa' using errcode = '23514';
    end if;
  elsif (new.amount, new.due_date, new.accrual_date, new.category_id,
      new.customer_id, new.supplier_id)
    is distinct from
    (old.amount, old.due_date, old.accrual_date, old.category_id,
      old.customer_id, old.supplier_id) then
    -- Ajustes da integração conferidos contra a fonte.
    integration_adjust := coalesce(
      -- Valor/vencimento do título = total/data atuais da encomenda.
      (old.integration_role = 'encomenda_titulo'
        and src_order_status in ('aguardando_sinal','confirmado',
          'em_producao','pronto')
        and new.amount = src_order_total
        and new.amount >= net_allocated
        and (new.due_date = old.due_date
          or (src_order_scheduled is not null
            and new.due_date = (src_order_scheduled
              at time zone 'America/Recife')::date))
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id)
      -- Entrega converte categoria/competência do título.
      or (old.integration_role = 'encomenda_titulo'
        and src_order_status = 'entregue'
        and new.amount = old.amount
        and new.due_date = old.due_date
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id
        and new.accrual_date = (src_order_delivered
          at time zone 'America/Recife')::date
        and exists (select 1 from public.financial_categories c
          where c.company_id = old.company_id
            and c.id = new.category_id
            and c.system_key = 'venda_produtos'))
      -- Reembolso a pagar acompanha o pendente do cancelamento.
      or (old.integration_role = 'encomenda_reembolso'
        and new.amount >= net_allocated
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id)
      -- Título de compra: só vencimento se ajusta (condições de
      -- pagamento são texto no pedido; parcelar é a etapa 3).
      or (old.integration_role = 'compra_titulo'
        and new.amount = old.amount
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id),
      false);
    if net_allocated <> 0 and not integration_adjust then
      raise exception 'titulo_com_baixa' using errcode = '23514';
    end if;
    perform app.financial_category_compatible(new.company_id,
      new.category_id,
      case when new.kind = 'receber'
        then array['receita','adiantamento']
        else array['custo','despesa','adiantamento','ativo'] end);
    if app.financial_period_locked(new.company_id, new.accrual_date)
      or app.financial_period_locked(old.company_id, old.accrual_date)
    then
      raise exception 'periodo_fechado' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
