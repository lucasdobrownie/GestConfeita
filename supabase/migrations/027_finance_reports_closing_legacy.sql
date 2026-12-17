-- GestConfeita Fase 7 · etapa 4 — relatórios, fechamento executável e
-- migração antiga via staging (plano fase7 §3.3, §3.6–§3.8,
-- §4 etapa 4).
--
-- Decisão de fuso (registrada): a trava de período fechado usava
-- America/Recife fixo nas etapas 1–3. A empresa já tem fuso próprio
-- em company_sales_settings.timezone (Fase 5); a partir desta
-- migração a trava, os relatórios de caixa e o fechamento usam o
-- fuso da empresa quando configurado e válido, com America/Recife
-- como reserva (comportamento anterior) quando não há configuração.
-- As datas de competência das integrações (etapa 2) continuam
-- derivadas em America/Recife — limite registrado: só difere perto
-- da meia-noite em fuso diferente de Recife.
--
-- Fechamento: snapshots congelados (saldos por conta + relatório do
-- mês) já moravam em financial_period_closings (024); aqui entram
-- idempotência, motivo do fechamento e o fuso usado, imutáveis.
-- Reabrir continua só owner, com motivo (RLS + trigger da 024).
--
-- Staging legado: método/conta/categoria resolvidos, vínculo com o
-- pagamento da Fase 5 casado sem duplicar e payload original
-- preservado para conferência.

-- ------------------------------------------------------- fuso empresa
create or replace function app.company_timezone(p_company_id uuid)
returns text
language sql stable security definer set search_path = public, pg_temp
as $$
  select coalesce(
    (select s.timezone
       from public.company_sales_settings s
      where s.company_id = p_company_id
        and exists (select 1 from pg_timezone_names z
                     where z.name = s.timezone)),
    'America/Recife')
$$;
grant execute on function app.company_timezone(uuid) to authenticated;

-- ------------------------------------------- trava no fuso da empresa
-- Mesma guarda da 024; só a data da baixa passa a ser lida no fuso
-- da empresa (decisão no cabeçalho).
create or replace function app.check_financial_settlement_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  acc record;
  target record;
begin
  select is_active into acc from public.financial_accounts
    where company_id = new.company_id and id = new.account_id;
  if acc is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if not acc.is_active and new.settlement_kind <> 'estorno' then
    raise exception 'conta_inativa' using errcode = '23514';
  end if;
  perform app.financial_category_compatible(new.company_id,
    new.category_id,
    case when new.direction = 'entrada'
      then array['receita','adiantamento','ativo']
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
  if app.financial_period_locked(new.company_id,
      (new.settled_at
        at time zone app.company_timezone(new.company_id))::date) then
    raise exception 'periodo_fechado' using errcode = '23514';
  end if;
  if new.settlement_kind = 'estorno' then
    -- Estornar baixa é owner/admin (matriz §2.4), nem por SQL direto.
    if not app.has_company_role(new.company_id,
        array['owner','admin']) then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
    select * into target from public.financial_settlements
      where company_id = new.company_id and id = new.reversal_of_id
      for update;
    if target is null
      or target.settlement_kind = 'estorno'
      or target.account_id <> new.account_id
      or target.direction = new.direction then
      raise exception 'estorno_vinculo_invalido' using errcode = '23514';
    end if;
    if new.amount + coalesce((
        select sum(amount) from public.financial_settlements r
        where r.company_id = new.company_id
          and r.reversal_of_id = new.reversal_of_id), 0)
        > target.amount then
      raise exception 'estorno_maior_que_original'
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

create or replace function app.check_financial_transfer_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  out_s record;
  in_s record;
begin
  select * into out_s from public.financial_settlements
    where company_id = new.company_id and id = new.out_settlement_id;
  select * into in_s from public.financial_settlements
    where company_id = new.company_id and id = new.in_settlement_id;
  if out_s is null or in_s is null
    or out_s.settlement_kind <> 'transferencia'
    or in_s.settlement_kind <> 'transferencia'
    or out_s.direction <> 'saida' or in_s.direction <> 'entrada'
    or out_s.account_id <> new.from_account_id
    or in_s.account_id <> new.to_account_id
    or out_s.amount <> new.amount or in_s.amount <> new.amount then
    raise exception 'transferencia_invalida' using errcode = '23514';
  end if;
  if app.financial_period_locked(new.company_id,
      (new.transferred_at
        at time zone app.company_timezone(new.company_id))::date) then
    raise exception 'periodo_fechado' using errcode = '23514';
  end if;
  return new;
end $$;

-- Cancelar título com competência em período fechado também trava
-- (a guarda de edição da 024–026 já travava mudar valor/data; o
-- cancelamento mudaria o relatório ao vivo do mês fechado).
-- Cancelamento espelhado da fonte (encomenda cancelada, recebimento
-- estornado) continua permitido: o relatório do período fechado é a
-- versão congelada, e a correção aparece no período aberto.
create or replace function app.check_financial_entry_cancel_lock()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if old.cancelled_at is null and new.cancelled_at is not null
    and app.financial_period_locked(old.company_id, old.accrual_date)
    and not coalesce(
      (old.integration_role in ('encomenda_titulo','encomenda_reembolso')
        and exists (select 1 from public.sales_orders o
          where o.company_id = old.company_id
            and o.id = old.sales_order_id
            and o.status = 'cancelado'))
      or (old.integration_role = 'compra_titulo'
        and exists (select 1 from public.goods_receipts g
          where g.company_id = old.company_id
            and g.id = old.goods_receipt_id
            and g.status = 'estornado'))
      or (old.installment_group_id is not null
        and ((old.sales_order_id is not null and exists (
            select 1 from public.sales_orders o
            where o.company_id = old.company_id
              and o.id = old.sales_order_id
              and o.status = 'cancelado'))
          or (old.goods_receipt_id is not null and exists (
            select 1 from public.goods_receipts g
            where g.company_id = old.company_id
              and g.id = old.goods_receipt_id
              and g.status = 'estornado')))),
      false) then
    raise exception 'periodo_fechado' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_entries_cancel_lock_guard
  on public.financial_entries;
create trigger financial_entries_cancel_lock_guard
  before update on public.financial_entries
  for each row execute function app.check_financial_entry_cancel_lock();

-- ---------------------------------------------------------- fechamento
alter table public.financial_period_closings
  add column if not exists idempotency_key text
    check (idempotency_key is null
      or char_length(idempotency_key) between 8 and 200),
  add column if not exists payload_hash text,
  add column if not exists close_reason text
    check (close_reason is null
      or char_length(trim(close_reason)) between 1 and 1000),
  add column if not exists timezone text not null
    default 'America/Recife';
create unique index if not exists financial_period_closings_idem_uq
  on public.financial_period_closings(company_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists financial_period_closings_period_idx
  on public.financial_period_closings(
    company_id, period_start desc);

-- Mesma guarda da 024 + campos novos imutáveis; reabrir só owner.
create or replace function app.check_period_closing()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if extract(day from new.period_start) <> 1
      or new.period_end <> (new.period_start
        + interval '1 month' - interval '1 day')::date then
      raise exception 'periodo_nao_e_mes' using errcode = '23514';
    end if;
    if exists (select 1 from public.financial_period_closings c
        where c.company_id = new.company_id and c.status = 'fechado'
          and new.period_start <= c.period_end
          and new.period_end >= c.period_start) then
      raise exception 'periodo_sobreposto' using errcode = '23514';
    end if;
    return new;
  end if;
  if (new.company_id, new.period_start, new.period_end,
      new.balances_snapshot, new.totals_snapshot, new.closed_by,
      new.closed_at, new.idempotency_key, new.payload_hash,
      new.close_reason, new.timezone)
    is distinct from
    (old.company_id, old.period_start, old.period_end,
      old.balances_snapshot, old.totals_snapshot, old.closed_by,
      old.closed_at, old.idempotency_key, old.payload_hash,
      old.close_reason, old.timezone) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if old.status <> 'fechado' or new.status <> 'reaberto' then
    raise exception 'transicao_invalida' using errcode = '23514';
  end if;
  if not app.has_company_role(old.company_id, array['owner']) then
    raise exception 'requer_proprietario' using errcode = '42501';
  end if;
  return new;
end $$;

-- ----------------------------------------------------- staging legado
alter table public.legacy_staging_financial_entries
  add column if not exists method text
    check (method is null or method in ('pix','dinheiro',
      'cartao_credito','cartao_debito','transferencia','boleto',
      'outro')),
  add column if not exists account_id uuid,
  add column if not exists category_id uuid,
  add column if not exists matched_sales_order_payment_id uuid,
  add column if not exists source_payload jsonb not null
    default '{}'::jsonb
    check (jsonb_typeof(source_payload) = 'object'),
  add column if not exists processed_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'legacy_staging_financial_account_fk') then
    alter table public.legacy_staging_financial_entries
      add constraint legacy_staging_financial_account_fk
      foreign key (company_id, account_id)
      references public.financial_accounts(company_id, id);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'legacy_staging_financial_category_fk') then
    alter table public.legacy_staging_financial_entries
      add constraint legacy_staging_financial_category_fk
      foreign key (company_id, category_id)
      references public.financial_categories(company_id, id);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'legacy_staging_financial_matched_payment_fk') then
    alter table public.legacy_staging_financial_entries
      add constraint legacy_staging_financial_matched_payment_fk
      foreign key (company_id, matched_sales_order_payment_id)
      references public.sales_order_payments(company_id, id);
  end if;
end $$;
create index if not exists legacy_staging_financial_batch_idx
  on public.legacy_staging_financial_entries(company_id, batch_key);
create index if not exists legacy_staging_financial_order_ref_idx
  on public.legacy_staging_financial_entries(
    company_id, legacy_sales_order_ref)
  where legacy_sales_order_ref is not null;

-- Relatórios leem postings por encomenda/categoria/data (índices da
-- 025) e títulos/baixas por competência/vencimento (024); o índice
-- abaixo cobre a baixa direta sem título do relatório.
create index if not exists financial_settlements_category_idx
  on public.financial_settlements(company_id, category_id, settled_at)
  where category_id is not null;
