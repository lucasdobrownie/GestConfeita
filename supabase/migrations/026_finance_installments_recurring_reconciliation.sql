-- GestConfeita Fase 7 · etapa 3 — parcelamento, recorrência e
-- conciliação (plano fase7 §3.4–§3.5, §4 etapa 3).
--
-- O schema da etapa 1 (024) já tinha grupos de parcelas, regras
-- recorrentes, extrato e matches. Esta migração acrescenta o que a
-- operação executável precisa, sem retrabalhar tabelas:
--
-- 1. Parcelamento do SALDO ABERTO: o grupo aponta para o título de
--    origem (source_entry_id), guarda quanto já estava baixado
--    (allocated_before_amount) e tem status ativo/renegociado/
--    cancelado. Título sem baixa é cancelado com motivo ao parcelar;
--    título com baixa parcial é reduzido exatamente ao já baixado
--    (fica baixado, alocações intactas) e só o saldo aberto vira
--    parcelas — soma original = baixado antes + grupo, em centavos.
--    Renegociar marca o grupo antigo como renegociado, cancela as
--    parcelas abertas (parcial reduz ao baixado) e gera grupo novo
--    ligado ao antigo: histórico nunca some.
-- 2. Título espelhado (encomenda/compra) PODE parcelar: as parcelas
--    herdam o vínculo da fonte (sales_order_id/goods_receipt_id) e a
--    integração aloca/cancela/converte o conjunto (repositório);
--    reembolso, taxa e crédito do fornecedor não parcelam (regra do
--    repositório, com motivo claro).
-- 3. Recorrência com status ativa/pausada/encerrada (is_active
--    sincronizado), valor variável exigindo estimativa (a ocorrência
--    nasce previsão editável, is_estimate, nunca baixa automática) e
--    estrutura imutável depois da primeira ocorrência gerada.
-- 4. Conciliação conferida no banco: match exige mesma conta, valor
--    com sinal igual ao da baixa e linha não ignorada; desfazer é
--    registro novo (024). Linha pode gerar título+baixa (vínculos
--    generated_* gravados uma única vez). Importação nunca altera
--    saldo: saldo nasce da baixa.
-- 5. Notificações internas de vencimento/atraso do financeiro nos
--    mesmos moldes deduplicados das demais (sem envio externo).

-- ------------------------------------------------------- parcelamento
alter table public.financial_installment_groups
  add column if not exists source_entry_id uuid,
  add column if not exists status text not null default 'ativo'
    check (status in ('ativo','renegociado','cancelado')),
  add column if not exists renegotiated_from_group_id uuid,
  add column if not exists allocated_before_amount numeric(14,2)
    not null default 0 check (allocated_before_amount >= 0),
  add column if not exists status_reason text
    check (status_reason is null
      or char_length(trim(status_reason)) between 1 and 1000),
  add column if not exists status_changed_at timestamptz,
  add column if not exists status_changed_by uuid
    references public.profiles(id);
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'financial_installment_groups_source_fk') then
    alter table public.financial_installment_groups
      add constraint financial_installment_groups_source_fk
      foreign key (company_id, source_entry_id)
      references public.financial_entries(company_id, id);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'financial_installment_groups_renegotiated_fk')
  then
    alter table public.financial_installment_groups
      add constraint financial_installment_groups_renegotiated_fk
      foreign key (company_id, renegotiated_from_group_id)
      references public.financial_installment_groups(company_id, id);
  end if;
end $$;
create index if not exists financial_installment_groups_source_idx
  on public.financial_installment_groups(company_id, source_entry_id)
  where source_entry_id is not null;

-- Título de previsão (recorrência variável): editável antes do
-- vencimento, confirmação é is_estimate true -> false, nunca volta.
alter table public.financial_entries
  add column if not exists is_estimate boolean not null default false;
create index if not exists financial_entries_order_open_idx
  on public.financial_entries(company_id, sales_order_id, due_date)
  where sales_order_id is not null and cancelled_at is null;
create index if not exists financial_entries_receipt_open_idx
  on public.financial_entries(company_id, goods_receipt_id, due_date)
  where goods_receipt_id is not null and cancelled_at is null;

-- -------------------------------------------------------- recorrência
alter table public.financial_recurring_rules
  add column if not exists status text not null default 'ativa'
    check (status in ('ativa','pausada','encerrada'));
update public.financial_recurring_rules
   set status = case when is_active then 'ativa' else 'pausada' end
 where status = 'ativa' and not is_active;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'financial_recurring_rules_active_status_check')
  then
    alter table public.financial_recurring_rules
      add constraint financial_recurring_rules_active_status_check
      check (is_active = (status = 'ativa'));
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'financial_recurring_rules_variable_estimate_check')
  then
    -- NOT VALID: regra antiga sem estimativa (se existir em algum
    -- banco) não trava a migração, mas nenhuma nova nasce assim.
    alter table public.financial_recurring_rules
      add constraint financial_recurring_rules_variable_estimate_check
      check (not amount_is_variable or estimated_amount is not null)
      not valid;
  end if;
end $$;

-- --------------------------------------------------------- conciliação
alter table public.bank_statement_imports
  add column if not exists inserted_count int not null default 0
    check (inserted_count >= 0),
  add column if not exists duplicates_count int not null default 0
    check (duplicates_count >= 0);
alter table public.bank_statement_lines
  add column if not exists generated_entry_id uuid,
  add column if not exists generated_settlement_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'bank_statement_lines_generated_entry_fk') then
    alter table public.bank_statement_lines
      add constraint bank_statement_lines_generated_entry_fk
      foreign key (company_id, generated_entry_id)
      references public.financial_entries(company_id, id);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'bank_statement_lines_generated_settlement_fk')
  then
    alter table public.bank_statement_lines
      add constraint bank_statement_lines_generated_settlement_fk
      foreign key (company_id, generated_settlement_id)
      references public.financial_settlements(company_id, id);
  end if;
end $$;

-- Matches vigentes (conciliação sem desfazer correspondente).
create or replace view public.financial_reconciliation_active
with (security_invoker = true) as
select m.*
from public.financial_reconciliation_matches m
where m.match_kind = 'conciliacao'
  and not exists (
    select 1 from public.financial_reconciliation_matches u
    where u.company_id = m.company_id and u.reversal_of_id = m.id);
grant select on public.financial_reconciliation_active to authenticated;

-- ------------------------------------------- notificações do financeiro
alter table public.internal_notifications
  add column if not exists financial_entry_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'internal_notifications_financial_entry_fk') then
    alter table public.internal_notifications
      add constraint internal_notifications_financial_entry_fk
      foreign key (company_id, financial_entry_id)
      references public.financial_entries(company_id, id)
      on delete set null (financial_entry_id);
  end if;
end $$;
alter table public.internal_notifications
  drop constraint if exists internal_notifications_type_check;
alter table public.internal_notifications
  add constraint internal_notifications_type_check
  check (type in ('orcamento_vencendo','sinal_pendente',
    'entrega_hoje','entrega_atrasada','estoque_insuficiente',
    'aniversario_cliente','saldo_pendente','reembolso_pendente',
    'producao_atrasada','producao_bloqueada',
    'producao_sem_responsavel','producao_falta_material',
    'producao_capacidade_excedida','producao_hoje',
    'producao_disposicao_pendente',
    'financeiro_vencendo','financeiro_atrasado'));
create index if not exists internal_notifications_financial_idx
  on public.internal_notifications(company_id, financial_entry_id)
  where financial_entry_id is not null;

-- ------------------------------- guardas do título (024 + 025 + 026)
-- Mesma função, com as exceções da etapa 3 conferidas no banco:
-- cancelar/reduzir o título de origem ao parcelar o saldo aberto,
-- cancelar/reduzir parcelas na renegociação, parcelas espelhadas
-- acompanhando cancelamento/entrega/total da encomenda e estorno do
-- recebimento. Parcela de grupo ativo não cancela nem muda valor por
-- fora da renegociação.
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
  parcel_group_status text;
  integration_cancel boolean := false;
  integration_adjust boolean := false;
begin
  if tg_op = 'INSERT' then
    if new.cancelled_at is not null then
      raise exception 'titulo_nasce_cancelado' using errcode = '23514';
    end if;
    if new.is_estimate and new.recurring_rule_id is null then
      raise exception 'previsao_sem_recorrencia' using errcode = '23514';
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
        or grp.status <> 'ativo'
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
      select kind, status into rule
        from public.financial_recurring_rules
        where company_id = new.company_id
          and id = new.recurring_rule_id;
      if rule is null or rule.kind <> new.kind then
        raise exception 'recorrencia_invalida' using errcode = '23514';
      end if;
      if rule.status <> 'ativa' then
        raise exception 'recorrencia_pausada' using errcode = '23514';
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
  if not old.is_estimate and new.is_estimate then
    raise exception 'previsao_nao_retorna' using errcode = '23514';
  end if;
  select coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) into net_allocated
    from public.financial_settlement_allocations al
    join public.financial_settlements s
      on s.company_id = al.company_id and s.id = al.settlement_id
    where al.company_id = old.company_id and al.entry_id = old.id;
  if old.sales_order_id is not null then
    select status, total_amount, scheduled_start_at, delivered_at
      into src_order_status, src_order_total, src_order_scheduled,
        src_order_delivered
      from public.sales_orders
     where company_id = old.company_id and id = old.sales_order_id;
  end if;
  if old.goods_receipt_id is not null then
    select status into src_receipt_status from public.goods_receipts
     where company_id = old.company_id and id = old.goods_receipt_id;
  end if;
  if old.installment_group_id is not null then
    select status into parcel_group_status
      from public.financial_installment_groups
     where company_id = old.company_id
       and id = old.installment_group_id;
  end if;
  integration_cancel := coalesce(
    (old.kind = 'receber' and old.sales_order_id is not null
      and (old.integration_role = 'encomenda_titulo'
        or old.installment_group_id is not null)
      and src_order_status = 'cancelado')
    or (old.integration_role = 'encomenda_reembolso'
      and src_order_status = 'cancelado')
    or (old.kind = 'pagar' and old.goods_receipt_id is not null
      and (old.integration_role = 'compra_titulo'
        or old.installment_group_id is not null)
      and src_receipt_status = 'estornado'), false);
  if new.cancelled_at is not null then
    -- Cancelar título manual é owner/admin (matriz §2.4). Título
    -- espelhado (e suas parcelas) cancela com a fonte, na transação
    -- de quem cancelou a encomenda/estornou o recebimento.
    if not app.has_company_role(old.company_id,
        array['owner','admin'])
      and not integration_cancel then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
    if net_allocated <> 0 and not integration_cancel then
      raise exception 'titulo_com_baixa' using errcode = '23514';
    end if;
    -- Parcela de grupo ativo só cancela na renegociação (grupo já
    -- marcado renegociado) ou com a fonte; fora disso, renegocie.
    if old.installment_group_id is not null
      and parcel_group_status = 'ativo'
      and not integration_cancel then
      raise exception 'parcela_grupo_ativo' using errcode = '23514';
    end if;
  elsif (new.amount, new.due_date, new.accrual_date, new.category_id,
      new.customer_id, new.supplier_id)
    is distinct from
    (old.amount, old.due_date, old.accrual_date, old.category_id,
      old.customer_id, old.supplier_id) then
    integration_adjust := coalesce(
      -- Valor/vencimento do título = total/data atuais da encomenda
      -- (sem parcelamento: com parcelas, quem manda é o grupo e o
      -- ajuste de total cai na última parcela aberta, abaixo).
      (old.integration_role = 'encomenda_titulo'
        and old.installment_group_id is null
        and not exists (select 1
          from public.financial_installment_groups g
          where g.company_id = old.company_id
            and g.source_entry_id = old.id and g.status = 'ativo')
        and not exists (select 1 from public.financial_entries e
          where e.company_id = old.company_id
            and e.sales_order_id = old.sales_order_id
            and e.installment_group_id is not null
            and e.cancelled_at is null)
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
      -- Total da encomenda mudou com parcelamento: a diferença cai
      -- numa parcela e o conjunto (origem reduzida + parcelas
      -- vigentes) volta a fechar com o total do documento.
      or (old.installment_group_id is not null
        and old.sales_order_id is not null and old.kind = 'receber'
        and src_order_status in ('aguardando_sinal','confirmado',
          'em_producao','pronto')
        and new.amount >= net_allocated and new.amount > 0
        and new.due_date = old.due_date
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id
        and new.amount + coalesce((
          select sum(e.amount) from public.financial_entries e
          where e.company_id = old.company_id
            and e.sales_order_id = old.sales_order_id
            and e.kind = 'receber' and e.cancelled_at is null
            and e.id <> old.id
            and (e.integration_role = 'encomenda_titulo'
              or e.installment_group_id is not null)), 0)
          = src_order_total)
      -- Entrega converte categoria/competência do título e das
      -- parcelas da encomenda.
      or (old.kind = 'receber' and old.sales_order_id is not null
        and (old.integration_role = 'encomenda_titulo'
          or old.installment_group_id is not null)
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
      -- Título de compra: só vencimento se ajusta (parcelar é a
      -- etapa 3; parcela de compra também só muda vencimento).
      or ((old.integration_role = 'compra_titulo'
          or (old.installment_group_id is not null
            and old.goods_receipt_id is not null))
        and new.amount = old.amount
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id)
      -- Parcelar o saldo aberto: origem com baixa parcial reduz
      -- exatamente ao já baixado; o grupo cobre a diferença.
      or (net_allocated > 0 and new.amount = net_allocated
        and new.due_date = old.due_date
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id
        and exists (select 1
          from public.financial_installment_groups g
          where g.company_id = old.company_id
            and g.source_entry_id = old.id and g.status = 'ativo'
            and g.total_amount = old.amount - new.amount
            and g.allocated_before_amount = net_allocated))
      -- Renegociação: parcela parcial reduz ao já baixado quando o
      -- grupo antigo já foi marcado renegociado.
      or (old.installment_group_id is not null
        and parcel_group_status = 'renegociado'
        and net_allocated > 0 and new.amount = net_allocated
        and new.due_date = old.due_date
        and new.accrual_date = old.accrual_date
        and new.category_id is not distinct from old.category_id
        and new.customer_id is not distinct from old.customer_id
        and new.supplier_id is not distinct from old.supplier_id),
      false);
    -- Parcela não muda valor por fora da renegociação/integração.
    if old.installment_group_id is not null
      and new.amount <> old.amount and not integration_adjust then
      raise exception 'parcela_valor_imutavel' using errcode = '23514';
    end if;
    -- Parcela espelhada de encomenda não edita no financeiro.
    if old.installment_group_id is not null
      and old.sales_order_id is not null and old.kind = 'receber'
      and not integration_adjust then
      raise exception 'lancamento_espelhado' using errcode = '23514';
    end if;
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

-- -------------------------- grupo de parcelas / regra recorrente
create or replace function app.check_financial_group_rule_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'financial_installment_groups' then
    if (new.company_id, new.kind,
        new.installment_count, new.category_id, new.customer_id,
        new.supplier_id, new.origin, new.idempotency_key,
        new.payload_hash, new.created_by, new.source_entry_id,
        new.renegotiated_from_group_id, new.allocated_before_amount)
      is distinct from
      (old.company_id, old.kind,
        old.installment_count, old.category_id, old.customer_id,
        old.supplier_id, old.origin, old.idempotency_key,
        old.payload_hash, old.created_by, old.source_entry_id,
        old.renegotiated_from_group_id, old.allocated_before_amount)
    then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    -- Total do grupo só acompanha a soma das parcelas vigentes
    -- (ajuste de total da encomenda parcelada, etapa 3).
    if new.total_amount <> old.total_amount
      and new.total_amount <> coalesce((
        select sum(e.amount) from public.financial_entries e
        where e.company_id = old.company_id
          and e.installment_group_id = old.id
          and e.cancelled_at is null), 0) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    if new.status <> old.status
      and not (old.status = 'ativo'
        and new.status in ('renegociado','cancelado')) then
      raise exception 'transicao_invalida' using errcode = '23514';
    end if;
    return new;
  end if;
  -- financial_recurring_rules
  if tg_op = 'INSERT' then
    if new.frequency in ('mensal','anual')
      and new.day_of_month is null then
      new.day_of_month := extract(day from new.starts_on)::int;
    end if;
    if new.frequency = 'semanal' and new.weekday is null then
      new.weekday := extract(dow from new.starts_on)::int;
    end if;
  else
    if new.company_id <> old.company_id
      or new.created_by <> old.created_by then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    if old.status = 'encerrada' and new.status <> 'encerrada' then
      raise exception 'transicao_invalida' using errcode = '23514';
    end if;
    if new.is_active <> (new.status = 'ativa') then
      raise exception 'recorrencia_status_inconsistente'
        using errcode = '23514';
    end if;
    -- Estrutura não muda depois da primeira ocorrência: ocorrência
    -- já gerada é fato; valor/descrição/categoria/fim valem para as
    -- próximas.
    if (new.kind, new.frequency, new.interval_count,
        new.day_of_month, new.weekday, new.starts_on)
      is distinct from
      (old.kind, old.frequency, old.interval_count,
        old.day_of_month, old.weekday, old.starts_on)
      and exists (select 1 from public.financial_entries e
        where e.company_id = old.company_id
          and e.recurring_rule_id = old.id) then
      raise exception 'recorrencia_em_uso' using errcode = '23514';
    end if;
  end if;
  if new.amount_is_variable and new.estimated_amount is null then
    raise exception 'recorrencia_variavel_sem_estimativa'
      using errcode = '23514';
  end if;
  perform app.financial_category_compatible(new.company_id,
    new.category_id,
    case when new.kind = 'receber'
      then array['receita','adiantamento']
      else array['custo','despesa','adiantamento','ativo'] end);
  return new;
end $$;

-- ------------------------------------------------- extrato/conciliação
create or replace function app.check_bank_statement_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'bank_statement_imports' then
    if (new.company_id, new.account_id, new.source_format,
        new.file_name, new.file_sha256, new.period_start,
        new.period_end, new.imported_by)
      is distinct from
      (old.company_id, old.account_id, old.source_format,
        old.file_name, old.file_sha256, old.period_start,
        old.period_end, old.imported_by) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
  else
    if (new.company_id, new.import_id, new.account_id,
        new.posted_date, new.amount, new.description,
        new.normalized_description, new.external_id, new.line_hash,
        new.balance_after)
      is distinct from
      (old.company_id, old.import_id, old.account_id,
        old.posted_date, old.amount, old.description,
        old.normalized_description, old.external_id, old.line_hash,
        old.balance_after) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    -- Vínculo do lançamento gerado a partir da linha é gravado uma
    -- única vez; ignorar/desfazer ignorar é o outro estado mutável.
    if (old.generated_entry_id is not null
        and new.generated_entry_id is distinct from
          old.generated_entry_id)
      or (old.generated_settlement_id is not null
        and new.generated_settlement_id is distinct from
          old.generated_settlement_id) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

create or replace function app.check_reconciliation_match_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  target record;
  line record;
  st record;
begin
  if new.match_kind = 'desfazer' then
    select * into target
      from public.financial_reconciliation_matches
      where company_id = new.company_id and id = new.reversal_of_id
      for update;
    if target is null or target.match_kind <> 'conciliacao'
      or target.statement_line_id <> new.statement_line_id
      or target.settlement_id <> new.settlement_id
      or exists (select 1
          from public.financial_reconciliation_matches m
          where m.company_id = new.company_id
            and m.reversal_of_id = new.reversal_of_id) then
      raise exception 'conciliacao_invalida' using errcode = '23514';
    end if;
    return new;
  end if;
  select * into line from public.bank_statement_lines
   where company_id = new.company_id
     and id = new.statement_line_id for update;
  select * into st from public.financial_settlements
   where company_id = new.company_id and id = new.settlement_id
   for update;
  if line is null or st is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if line.ignored_at is not null then
    raise exception 'linha_ignorada' using errcode = '23514';
  end if;
  if line.account_id <> st.account_id then
    raise exception 'conciliacao_conta_divergente'
      using errcode = '23514';
  end if;
  if line.amount <> (case when st.direction = 'entrada'
      then st.amount else -st.amount end) then
    raise exception 'conciliacao_valor_divergente'
      using errcode = '23514';
  end if;
  if exists (
    select 1 from public.financial_reconciliation_matches m
    where m.company_id = new.company_id
      and m.match_kind = 'conciliacao'
      and (m.statement_line_id = new.statement_line_id
        or m.settlement_id = new.settlement_id)
      and not exists (
        select 1 from public.financial_reconciliation_matches u
        where u.company_id = m.company_id
          and u.reversal_of_id = m.id)) then
    raise exception 'ja_conciliado' using errcode = '23514';
  end if;
  return new;
end $$;
