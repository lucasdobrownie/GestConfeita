-- GestConfeita · Etapa 2, subetapa 2.7 · 046 — loja mínima,
-- Frente C: escopo de ESCRITA do papel storefront_server.
--
-- Até a 045 as restritivas da loja eram só de SELECT (038): a
-- escrita permissiva exigia apenas company_id da empresa das
-- claims, ou seja, SQL direto como loja alcançava pedido,
-- financeiro e produção manuais da própria empresa. Esta
-- migration espelha o escopo de leitura na escrita:
--
-- 1. Restritivas INSERT/UPDATE (e DELETE antiabuso) por tabela,
--    sempre vinculadas a encomenda origin='loja' da empresa —
--    direto (sales_orders/filhos/financeiro/demandas), via
--    storefront_order consistente (eventos de pagamento, cupom,
--    avaliações), via cadeia alocação→demanda→pedido (ordens,
--    etapas e eventos de produção) ou via settlement/pagamento
--    (alocações financeiras). Os predicados de cadeia usam
--    helpers security definer escopados às claims da loja:
--    subquery inline sob RLS enxergaria só linhas já visíveis
--    (ex.: settlement de adiantamento tem sales_order_id nulo e
--    só aponta o pagamento; alocação antiga pode ter
--    sales_order_id nulo) e barraria caminho legítimo do
--    syncProductionDemandsTx/integrateOrder*Tx no checkout e
--    no cancelamento pelo cliente.
--    Resíduo conhecido da produção agrupada: ordem que mistura
--    demanda da loja com demanda manual é recalculada/bloqueada
--    pelo sync quando a demanda da loja cancela/reagenda, e o
--    evento da ordem é gravado por alocação (inclusive a
--    manual). O predicado aceita esse caminho porque ele é o
--    comportamento legítimo atual; separar a ordem agrupada é
--    decisão de produto, não desta trava.
-- 2. Escrita que a loja não usa é revogada (grep em
--    lib/repositories/storefront-*.ts + núcleos chamados na
--    transação da loja: finance-integrations, production,
--    sales-stock, stock-contract, sales.insertEventTx,
--    notifications-core): insert direto em
--    internal_notifications (loja usa app.storefront_notify),
--    update de avaliações/contatos/endereços/itens/eventos/
--    eventos de pagamento/anexos (moderação e edição são
--    internas, asUser) e insert/update de sales_order_payments
--    (pagamento é registrado pela equipe; a loja só declara e
--    anexa comprovante). As restritivas dessas tabelas ficam
--    criadas mesmo com o grant revogado, como defesa em
--    profundidade se um grant voltar um dia.
-- 3. Leitura excedente revogada: recipe_versions base (loja lê
--    a view operacional/mascarada), sales_document_counters
--    (número sai da função definer), saldos financeiros
--    (financial_entry_balances/financial_settlement_balances),
--    templates de checklist e production_capacity_days
--    (capacidade pela função agregada). Colunas sensíveis saem
--    da leitura da loja por grant de coluna (documento, margem
--    alvo, storage_path, notas internas, taxa/referência
--    externa do pagamento etc.), gerado do catálogo.
--    Dependência da frente paralela de repositórios: os núcleos
--    chamados na transação da loja ainda leem hoje
--    recipe_versions base (syncProductionDemandsTx),
--    production_capacity_days (capacityDaysMapTx) e as views de
--    saldo (entryBalanceTx/adiantamentos), e há `select *`/
--    `returning *` sobre customers/sales_orders/
--    storefront_settings — a migração em lib/ para as views
--    mascaradas/colunas explícitas precisa acompanhar esta
--    migration, senão o checkout quebra na integração.
-- 4. Cupom: a leitura direta de storefront_coupons pela loja
--    FICA por ora — evaluateCouponTx lê a linha do cupom e
--    conta resgates direto (a função de resumo não cobre a
--    avaliação). Resíduo documentado: a loja enxerga os cupons
--    da própria empresa; mascarar exige função de avaliação.
--    Hash de idempotência já é do servidor e as travas de
--    cupom/capacidade já existem — nada duplicado aqui.
-- 5. Consentimento do cliente: update em customers fica só nas
--    colunas de consentimento (grant de coluna), sem exigir
--    source='loja' — o checkout atualiza o consentimento do
--    cliente manual encontrado pelo contato exato antes de o
--    pedido existir. Cliente anonimizado/excluído fica fora.
--    Cotação: update só status/consumed_storefront_order_id.
-- 6. storefront_rate_events: DELETE só de janela vencida
--    (window_start_at < now() - 1 dia), o mesmo critério da
--    limpeza em storefront-abuse.ts (cutoff de 24h).
--
-- Revokes e drops são condicionais ao estado do catálogo: a
-- 045 (frente paralela) pode já ter revogado parte disso e
-- revoke sem grant emite WARNING, que o migrador trata como
-- erro. A asserção final aborta se qualquer grant revogado
-- continuar de pé ou restritiva de escrita estiver ausente.
set role app_owner;

-- ------------------------------------------- helpers de cadeia
-- Booleanos escopados: fora da empresa das claims, sempre
-- falso (sem oráculo de existência entre empresas).
create or replace function app.storefront_sales_order_is_loja(
  p_company_id uuid, p_sales_order_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_sales_order_id is not null
     and exists (select 1 from public.sales_orders o
                 where o.company_id = p_company_id
                   and o.id = p_sales_order_id
                   and o.origin = 'loja')
$$;

create or replace function app.storefront_payment_is_loja(
  p_company_id uuid, p_payment_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_payment_id is not null
     and exists (select 1 from public.sales_order_payments p
                 join public.sales_orders o
                   on o.company_id = p.company_id
                  and o.id = p.sales_order_id
                 where p.company_id = p_company_id
                   and p.id = p_payment_id
                   and o.origin = 'loja')
$$;

create or replace function app.storefront_order_is_loja(
  p_company_id uuid, p_storefront_order_id uuid,
  p_sales_order_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_storefront_order_id is not null
     and p_sales_order_id is not null
     and exists (select 1 from public.storefront_orders so
                 join public.sales_orders o
                   on o.company_id = so.company_id
                  and o.id = so.sales_order_id
                 where so.company_id = p_company_id
                   and so.id = p_storefront_order_id
                   and so.sales_order_id = p_sales_order_id
                   and o.origin = 'loja')
$$;

create or replace function app.storefront_proof_attachment_is_loja(
  p_company_id uuid, p_attachment_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_attachment_id is not null
     and exists (select 1 from public.storefront_orders so
                 join public.sales_orders o
                   on o.company_id = so.company_id
                  and o.id = so.sales_order_id
                 where so.company_id = p_company_id
                   and so.proof_attachment_id = p_attachment_id
                   and o.origin = 'loja')
$$;

create or replace function app.storefront_customer_in_company(
  p_company_id uuid, p_customer_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_customer_id is not null
     and exists (select 1 from public.customers c
                 where c.company_id = p_company_id
                   and c.id = p_customer_id)
$$;

create or replace function app.storefront_demand_is_loja(
  p_company_id uuid, p_demand_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_demand_id is not null
     and exists (select 1 from public.production_demands d
                 join public.sales_orders o
                   on o.company_id = d.company_id
                  and o.id = d.sales_order_id
                 where d.company_id = p_company_id
                   and d.id = p_demand_id
                   and o.origin = 'loja')
$$;

create or replace function app.storefront_production_order_is_loja(
  p_company_id uuid, p_production_order_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_production_order_id is not null
     and exists (
       select 1
       from public.production_order_allocations a
       join public.production_demands d
         on d.company_id = a.company_id and d.id = a.demand_id
       join public.sales_orders o
         on o.company_id = d.company_id
        and o.id = d.sales_order_id
       where a.company_id = p_company_id
         and a.production_order_id = p_production_order_id
         and o.origin = 'loja')
$$;

create or replace function app.storefront_production_allocation_is_loja(
  p_company_id uuid, p_demand_id uuid, p_sales_order_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_demand_id is not null
     and exists (select 1 from public.production_demands d
                 join public.sales_orders o
                   on o.company_id = d.company_id
                  and o.id = d.sales_order_id
                 where d.company_id = p_company_id
                   and d.id = p_demand_id
                   and o.origin = 'loja'
                   and (p_sales_order_id is null
                        or p_sales_order_id = d.sales_order_id))
$$;

create or replace function app.storefront_production_event_is_loja(
  p_company_id uuid, p_demand_id uuid,
  p_production_order_id uuid, p_production_step_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and (app.storefront_demand_is_loja(p_company_id, p_demand_id)
       or app.storefront_production_order_is_loja(
            p_company_id, p_production_order_id)
       or (p_production_step_id is not null and exists (
             select 1 from public.production_steps s
             where s.company_id = p_company_id
               and s.id = p_production_step_id
               and app.storefront_production_order_is_loja(
                     p_company_id, s.production_order_id))))
$$;

create or replace function app.storefront_financial_allocation_is_loja(
  p_company_id uuid, p_settlement_id uuid, p_entry_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_storefront_for(p_company_id)
     and p_settlement_id is not null
     and p_entry_id is not null
     and exists (
       select 1
       from public.financial_settlements s
       join public.financial_entries e
         on e.company_id = s.company_id and e.id = p_entry_id
       join public.sales_orders o
         on o.company_id = e.company_id
        and o.id = e.sales_order_id
       where s.company_id = p_company_id
         and s.id = p_settlement_id
         and o.origin = 'loja'
         and (s.sales_order_id = o.id
              or exists (
                select 1 from public.sales_order_payments p
                where p.company_id = s.company_id
                  and p.id = s.sales_order_payment_id
                  and p.sales_order_id = o.id)))
$$;

-- EXECUTE só da loja; revoke condicional (default privileges
-- já fecham função nova, revoke sem grant seria WARNING).
do $$
declare
  sig text;
  r text;
begin
  foreach sig in array array[
    'app.storefront_sales_order_is_loja(uuid,uuid)',
    'app.storefront_payment_is_loja(uuid,uuid)',
    'app.storefront_order_is_loja(uuid,uuid,uuid)',
    'app.storefront_proof_attachment_is_loja(uuid,uuid)',
    'app.storefront_customer_in_company(uuid,uuid)',
    'app.storefront_demand_is_loja(uuid,uuid)',
    'app.storefront_production_order_is_loja(uuid,uuid)',
    'app.storefront_production_allocation_is_loja(uuid,uuid,uuid)',
    'app.storefront_production_event_is_loja(uuid,uuid,uuid,uuid)',
    'app.storefront_financial_allocation_is_loja(uuid,uuid,uuid)']
  loop
    foreach r in array array[
      'public', 'anon', 'authenticated', 'app_server', 'app_job',
      'service_role', 'authenticator']
    loop
      if (r = 'public'
            and has_function_privilege('public', sig, 'execute'))
         or (r <> 'public'
            and exists (select 1 from pg_roles where rolname = r)
            and has_function_privilege(r, sig, 'execute')) then
        execute format('revoke all on function %s from %I', sig, r);
      end if;
    end loop;
    execute format(
      'grant execute on function %s to storefront_server', sig);
  end loop;
end $$;

-- ------------------------------ restritivas de escrita da loja
do $$
declare
  spec record;
  pol_name text;
begin
  for spec in
    select * from (values
      -- Encomenda da loja: nasce loja/loja/encomenda e nunca
      -- muda de origem pela mão da loja.
      ('sales_orders', 'insert',
       'origin = ''loja'' and approval_channel = ''loja'' '
       || 'and document_kind = ''encomenda'''),
      ('sales_orders', 'update', 'origin = ''loja'''),
      -- Filhos diretos da encomenda da loja.
      ('sales_order_items', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_items', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_events', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_events', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_payments', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_payments', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_stock_requirements', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_order_stock_requirements', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      -- Anexo: só comprovante de pedido da loja; update (grant
      -- revogado abaixo) só comprovante já vinculado à loja.
      ('sales_attachments', 'insert',
       'purpose = ''comprovante'' and '
       || 'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('sales_attachments', 'update',
       'purpose = ''comprovante'' and '
       || 'app.storefront_proof_attachment_is_loja(company_id, id)'),
      -- Produção via demanda/alocação da encomenda da loja.
      ('production_demands', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('production_demands', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('production_order_allocations', 'insert',
       'app.storefront_production_allocation_is_loja('
       || 'company_id, demand_id, sales_order_id)'),
      ('production_order_allocations', 'update',
       'app.storefront_production_allocation_is_loja('
       || 'company_id, demand_id, sales_order_id)'),
      ('production_orders', 'insert',
       'app.storefront_production_order_is_loja(company_id, id)'),
      ('production_orders', 'update',
       'app.storefront_production_order_is_loja(company_id, id)'),
      ('production_steps', 'insert',
       'app.storefront_production_order_is_loja('
       || 'company_id, production_order_id)'),
      ('production_steps', 'update',
       'app.storefront_production_order_is_loja('
       || 'company_id, production_order_id)'),
      ('production_events', 'insert',
       'app.storefront_production_event_is_loja(company_id, '
       || 'demand_id, production_order_id, production_step_id)'),
      ('production_events', 'update',
       'app.storefront_production_event_is_loja(company_id, '
       || 'demand_id, production_order_id, production_step_id)'),
      -- Financeiro vinculado à encomenda da loja.
      ('financial_entries', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('financial_entries', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('financial_settlements', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id) '
       || 'or app.storefront_payment_is_loja('
       || 'company_id, sales_order_payment_id)'),
      ('financial_settlements', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id) '
       || 'or app.storefront_payment_is_loja('
       || 'company_id, sales_order_payment_id)'),
      ('financial_accrual_postings', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('financial_accrual_postings', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('financial_integration_events', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('financial_integration_events', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('financial_settlement_allocations', 'insert',
       'app.storefront_financial_allocation_is_loja('
       || 'company_id, settlement_id, entry_id)'),
      ('financial_settlement_allocations', 'update',
       'app.storefront_financial_allocation_is_loja('
       || 'company_id, settlement_id, entry_id)'),
      ('financial_installment_groups', 'insert',
       'origin = ''encomenda'''),
      ('financial_installment_groups', 'update',
       'origin = ''encomenda'''),
      -- Pedido da loja e filhos consistentes com ele.
      ('storefront_orders', 'insert',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('storefront_orders', 'update',
       'app.storefront_sales_order_is_loja(company_id, sales_order_id)'),
      ('storefront_payment_events', 'insert',
       'app.storefront_order_is_loja(company_id, '
       || 'storefront_order_id, sales_order_id)'),
      ('storefront_payment_events', 'update',
       'app.storefront_order_is_loja(company_id, '
       || 'storefront_order_id, sales_order_id)'),
      ('storefront_coupon_redemptions', 'insert',
       'app.storefront_order_is_loja(company_id, '
       || 'storefront_order_id, sales_order_id)'),
      ('storefront_coupon_redemptions', 'update',
       'app.storefront_order_is_loja(company_id, '
       || 'storefront_order_id, sales_order_id)'),
      ('storefront_reviews', 'insert',
       'app.storefront_order_is_loja(company_id, '
       || 'storefront_order_id, sales_order_id)'),
      ('storefront_reviews', 'update',
       'app.storefront_order_is_loja(company_id, '
       || 'storefront_order_id, sales_order_id)'),
      -- Cotação da própria empresa (colunas no grant abaixo).
      ('storefront_checkout_quotes', 'insert',
       'app.is_storefront_for(company_id)'),
      ('storefront_checkout_quotes', 'update',
       'app.is_storefront_for(company_id)'),
      -- Cliente nasce da loja; consentimento só em cliente
      -- vigente da empresa (colunas no grant abaixo).
      ('customers', 'insert', 'source = ''loja'''),
      ('customers', 'update',
       'anonymized_at is null and deleted_at is null'),
      ('customer_contacts', 'insert',
       'app.storefront_customer_in_company(company_id, customer_id)'),
      ('customer_contacts', 'update',
       'app.storefront_customer_in_company(company_id, customer_id)'),
      ('customer_addresses', 'insert',
       'app.storefront_customer_in_company(company_id, customer_id)'),
      ('customer_addresses', 'update',
       'app.storefront_customer_in_company(company_id, customer_id)'),
      -- Antiabuso: conta na própria empresa, apaga só vencido.
      ('storefront_rate_events', 'insert',
       'app.is_storefront_for(company_id)'),
      ('storefront_rate_events', 'update',
       'app.is_storefront_for(company_id)'),
      ('storefront_rate_events', 'delete',
       'window_start_at < now() - interval ''1 day''')
    ) as v(tbl, cmd, pred)
  loop
    pol_name := spec.tbl || '_storefront_write_' || spec.cmd;
    if exists (select 1 from pg_policy p
               join pg_class c on c.oid = p.polrelid
               join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public'
                 and c.relname = spec.tbl
                 and p.polname = pol_name) then
      execute format('drop policy %I on public.%I',
                     pol_name, spec.tbl);
    end if;
    if spec.cmd = 'insert' then
      execute format(
        'create policy %I on public.%I as restrictive '
        'for insert to storefront_server with check (%s)',
        pol_name, spec.tbl, spec.pred);
    elsif spec.cmd = 'update' then
      execute format(
        'create policy %I on public.%I as restrictive '
        'for update to storefront_server '
        'using (%s) with check (%s)',
        pol_name, spec.tbl, spec.pred, spec.pred);
    else
      execute format(
        'create policy %I on public.%I as restrictive '
        'for delete to storefront_server using (%s)',
        pol_name, spec.tbl, spec.pred);
    end if;
  end loop;
end $$;

-- Reservas: linhas seguem a mesma regra da reserva (038 só
-- exigia source_type loja/encomenda; encomenda manual vazava).
do $$
begin
  if exists (select 1 from pg_policy p
             join pg_class c on c.oid = p.polrelid
             join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public'
               and c.relname = 'stock_reservation_lines'
               and p.polname =
                 'stock_reservation_lines_storefront_matrix_select')
  then
    drop policy stock_reservation_lines_storefront_matrix_select
      on public.stock_reservation_lines;
  end if;
end $$;
create policy stock_reservation_lines_storefront_matrix_select
  on public.stock_reservation_lines
  as restrictive for select to storefront_server
  using (exists (select 1 from public.stock_reservations r
                 where r.company_id =
                     stock_reservation_lines.company_id
                   and r.id = stock_reservation_lines.reservation_id
                   and (r.source_type = 'loja'
                        or (r.source_type = 'encomenda' and exists (
                          select 1 from public.sales_orders o
                          where o.company_id = r.company_id
                            and o.id = r.source_id
                            and o.origin = 'loja')))));

-- ----------------- escrita não usada pela loja: grant revogado
do $$
declare
  spec record;
begin
  for spec in
    select * from (values
      ('internal_notifications', 'insert'),
      ('storefront_reviews', 'update'),
      ('customer_contacts', 'update'),
      ('customer_addresses', 'update'),
      ('sales_order_items', 'update'),
      ('sales_order_events', 'update'),
      ('storefront_payment_events', 'update'),
      ('sales_attachments', 'update'),
      ('sales_order_payments', 'insert'),
      ('sales_order_payments', 'update'),
      -- Leitura excedente da loja.
      ('recipe_versions', 'select'),
      ('sales_document_counters', 'select'),
      ('financial_entry_balances', 'select'),
      ('financial_settlement_balances', 'select'),
      ('production_checklist_templates', 'select'),
      ('production_checklist_template_steps', 'select'),
      ('production_capacity_days', 'select')
    ) as v(tbl, priv)
  loop
    if exists (
      select 1
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a
      join pg_roles g on g.oid = a.grantee
      where n.nspname = 'public' and c.relname = spec.tbl
        and g.rolname = 'storefront_server'
        and a.privilege_type = upper(spec.priv)) then
      execute format('revoke %s on public.%I from storefront_server',
                     spec.priv, spec.tbl);
    end if;
  end loop;
end $$;

-- Policies permissivas que só existiam para esses grants.
do $$
declare
  spec record;
begin
  for spec in
    select * from (values
      ('internal_notifications',
       'internal_notifications_storefront_insert'),
      ('recipe_versions', 'recipe_versions_storefront_server'),
      ('sales_document_counters',
       'sales_document_counters_storefront_server'),
      ('production_checklist_templates',
       'production_checklist_templates_storefront_server'),
      ('production_checklist_template_steps',
       'production_checklist_template_steps_storefront_server'),
      ('production_capacity_days',
       'production_capacity_days_storefront_server')
    ) as v(tbl, pol)
  loop
    if exists (select 1 from pg_policy p
               join pg_class c on c.oid = p.polrelid
               join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public'
                 and c.relname = spec.tbl
                 and p.polname = spec.pol) then
      execute format('drop policy %I on public.%I',
                     spec.pol, spec.tbl);
    end if;
  end loop;
end $$;

-- ----------------------- leitura mascarada por grant de coluna
-- Revoga o SELECT de tabela e concede só as colunas restantes,
-- geradas do catálogo (coluna nova entra legível; coluna da
-- lista de exclusão sai também de grant de coluna prévio).
do $$
declare
  spec record;
  cols text;
  col text;
begin
  for spec in
    select * from (values
      ('customers',
       array['document', 'birthday_year', 'legal_name',
             'preferences', 'dietary_restrictions', 'notes']),
      ('product_variants',
       array['target_markup_pct', 'pricing_payment_method_id']),
      ('product_images', array['storage_path']),
      ('storefront_settings', array['logo_storage_path']),
      ('sales_orders', array['internal_notes', 'legacy_id']),
      ('sales_order_payments',
       array['fee_amount', 'external_reference']),
      ('sales_attachments',
       array['storage_path', 'sha256', 'original_name'])
    ) as v(tbl, excluded)
  loop
    if exists (
      select 1
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a
      join pg_roles g on g.oid = a.grantee
      where n.nspname = 'public' and c.relname = spec.tbl
        and g.rolname = 'storefront_server'
        and a.privilege_type = 'SELECT') then
      execute format(
        'revoke select on public.%I from storefront_server',
        spec.tbl);
    end if;
    foreach col in array spec.excluded loop
      if exists (
        select 1
        from pg_attribute at
        join pg_class c on c.oid = at.attrelid
        join pg_namespace n on n.oid = c.relnamespace
        cross join lateral aclexplode(at.attacl) a
        join pg_roles g on g.oid = a.grantee
        where n.nspname = 'public' and c.relname = spec.tbl
          and at.attname = col
          and g.rolname = 'storefront_server'
          and a.privilege_type = 'SELECT') then
        execute format(
          'revoke select (%I) on public.%I from storefront_server',
          col, spec.tbl);
      end if;
    end loop;
    select string_agg(quote_ident(at.attname), ', '
                      order by at.attnum)
      into cols
      from pg_attribute at
      join pg_class c on c.oid = at.attrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relname = spec.tbl
       and at.attnum > 0 and not at.attisdropped
       and at.attname <> all (spec.excluded);
    execute format(
      'grant select (%s) on public.%I to storefront_server',
      cols, spec.tbl);
  end loop;
end $$;

-- ------------------------ update mascarado por grant de coluna
do $$
declare
  spec record;
  col text;
begin
  for spec in
    select * from (values
      ('customers',
       array['privacy_notice_ack_at', 'marketing_consent_at',
             'marketing_consent_source']),
      ('storefront_checkout_quotes',
       array['status', 'consumed_storefront_order_id'])
    ) as v(tbl, allowed)
  loop
    if exists (
      select 1
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a
      join pg_roles g on g.oid = a.grantee
      where n.nspname = 'public' and c.relname = spec.tbl
        and g.rolname = 'storefront_server'
        and a.privilege_type = 'UPDATE') then
      execute format(
        'revoke update on public.%I from storefront_server',
        spec.tbl);
    end if;
    for col in
      select at.attname
      from pg_attribute at
      join pg_class c on c.oid = at.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(at.attacl) a
      join pg_roles g on g.oid = a.grantee
      where n.nspname = 'public' and c.relname = spec.tbl
        and at.attnum > 0 and not at.attisdropped
        and at.attname <> all (spec.allowed)
        and g.rolname = 'storefront_server'
        and a.privilege_type = 'UPDATE'
    loop
      execute format(
        'revoke update (%I) on public.%I from storefront_server',
        col, spec.tbl);
    end loop;
    execute format(
      'grant update (%s) on public.%I to storefront_server',
      (select string_agg(quote_ident(x), ', ')
         from unnest(spec.allowed) as x),
      spec.tbl);
  end loop;
end $$;

-- --------------------------------------------- asserção final
do $$
declare
  spec record;
  missing text;
begin
  -- Nenhum grant revogado continua de pé (tabela ou coluna).
  for spec in
    select * from (values
      ('internal_notifications', 'insert'),
      ('storefront_reviews', 'update'),
      ('customer_contacts', 'update'),
      ('customer_addresses', 'update'),
      ('sales_order_items', 'update'),
      ('sales_order_events', 'update'),
      ('storefront_payment_events', 'update'),
      ('sales_attachments', 'update'),
      ('sales_order_payments', 'insert'),
      ('sales_order_payments', 'update'),
      ('recipe_versions', 'select'),
      ('sales_document_counters', 'select'),
      ('financial_entry_balances', 'select'),
      ('financial_settlement_balances', 'select'),
      ('production_checklist_templates', 'select'),
      ('production_checklist_template_steps', 'select'),
      ('production_capacity_days', 'select')
    ) as v(tbl, priv)
  loop
    if has_table_privilege('storefront_server',
                           'public.' || spec.tbl, spec.priv) then
      raise exception '046_grant_revogado_presente: %.%',
        spec.tbl, spec.priv using errcode = '42501';
    end if;
  end loop;

  -- Colunas fora da leitura/update da loja continuam fora.
  for spec in
    select * from (values
      ('customers', 'document', 'select'),
      ('customers', 'birthday_year', 'select'),
      ('customers', 'legal_name', 'select'),
      ('customers', 'preferences', 'select'),
      ('customers', 'dietary_restrictions', 'select'),
      ('customers', 'notes', 'select'),
      ('product_variants', 'target_markup_pct', 'select'),
      ('product_variants', 'pricing_payment_method_id', 'select'),
      ('product_images', 'storage_path', 'select'),
      ('storefront_settings', 'logo_storage_path', 'select'),
      ('sales_orders', 'internal_notes', 'select'),
      ('sales_orders', 'legacy_id', 'select'),
      ('sales_order_payments', 'fee_amount', 'select'),
      ('sales_order_payments', 'external_reference', 'select'),
      ('sales_attachments', 'storage_path', 'select'),
      ('sales_attachments', 'sha256', 'select'),
      ('sales_attachments', 'original_name', 'select'),
      ('customers', 'name', 'update'),
      ('customers', 'document', 'update'),
      ('storefront_checkout_quotes', 'total_amount', 'update'),
      ('storefront_checkout_quotes', 'cart', 'update')
    ) as v(tbl, col, priv)
  loop
    if has_column_privilege('storefront_server',
                            'public.' || spec.tbl,
                            spec.col, spec.priv) then
      raise exception '046_coluna_exposta: %.% %',
        spec.tbl, spec.col, spec.priv using errcode = '42501';
    end if;
  end loop;

  -- Toda restritiva de escrita esperada existe para a loja.
  select string_agg(v.tbl || ':' || v.cmd, ', ') into missing
  from (values
    ('sales_orders', 'a'), ('sales_orders', 'w'),
    ('sales_order_items', 'a'), ('sales_order_items', 'w'),
    ('sales_order_events', 'a'), ('sales_order_events', 'w'),
    ('sales_order_payments', 'a'), ('sales_order_payments', 'w'),
    ('sales_order_stock_requirements', 'a'),
    ('sales_order_stock_requirements', 'w'),
    ('sales_attachments', 'a'), ('sales_attachments', 'w'),
    ('production_demands', 'a'), ('production_demands', 'w'),
    ('production_order_allocations', 'a'),
    ('production_order_allocations', 'w'),
    ('production_orders', 'a'), ('production_orders', 'w'),
    ('production_steps', 'a'), ('production_steps', 'w'),
    ('production_events', 'a'), ('production_events', 'w'),
    ('financial_entries', 'a'), ('financial_entries', 'w'),
    ('financial_settlements', 'a'), ('financial_settlements', 'w'),
    ('financial_accrual_postings', 'a'),
    ('financial_accrual_postings', 'w'),
    ('financial_integration_events', 'a'),
    ('financial_integration_events', 'w'),
    ('financial_settlement_allocations', 'a'),
    ('financial_settlement_allocations', 'w'),
    ('financial_installment_groups', 'a'),
    ('financial_installment_groups', 'w'),
    ('storefront_orders', 'a'), ('storefront_orders', 'w'),
    ('storefront_payment_events', 'a'),
    ('storefront_payment_events', 'w'),
    ('storefront_coupon_redemptions', 'a'),
    ('storefront_coupon_redemptions', 'w'),
    ('storefront_reviews', 'a'), ('storefront_reviews', 'w'),
    ('storefront_checkout_quotes', 'a'),
    ('storefront_checkout_quotes', 'w'),
    ('customers', 'a'), ('customers', 'w'),
    ('customer_contacts', 'a'), ('customer_contacts', 'w'),
    ('customer_addresses', 'a'), ('customer_addresses', 'w'),
    ('storefront_rate_events', 'a'),
    ('storefront_rate_events', 'w'),
    ('storefront_rate_events', 'd')
  ) as v(tbl, cmd)
  where not exists (
    select 1 from pg_policy p
    join pg_class c on c.oid = p.polrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = v.tbl
      and p.polcmd = v.cmd::"char"
      and not p.polpermissive
      and exists (select 1 from unnest(p.polroles) as r(oid)
                  join pg_roles g on g.oid = r.oid
                  where g.rolname = 'storefront_server'));
  if missing is not null then
    raise exception '046_restritiva_ausente: %', missing
      using errcode = '42501';
  end if;
end $$;


-- Capacidade por dia e checklist p/ a loja (integração 2.7):
-- leitura direta revogada acima; o checkout/sync lê por função
-- escopada à empresa das claims (ou writer interno).
create or replace function app.storefront_capacity_days(
  p_company_id uuid)
returns table (capacity_date date, is_open boolean,
               capacity_minutes int)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select d.capacity_date, d.is_open, d.capacity_minutes
    from public.production_capacity_days d
    where d.company_id = p_company_id;
end $$;

create or replace function app.resolve_checklist_template(
  p_company_id uuid, p_explicit_id uuid,
  p_recipe_id uuid, p_category_id uuid)
returns table (id uuid)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_explicit_id is not null then
    return query
      select t.id from public.production_checklist_templates t
      where t.company_id = p_company_id and t.id = p_explicit_id
        and t.deleted_at is null and t.is_active;
  else
    return query
      select t.id from public.production_checklist_templates t
      where t.company_id = p_company_id and t.deleted_at is null
        and t.is_active
        and ((t.recipe_id is not null and t.recipe_id = p_recipe_id)
          or (t.recipe_id is null
              and t.product_category_id is not null
              and t.product_category_id = p_category_id)
          or (t.recipe_id is null
              and t.product_category_id is null))
      order by case
          when t.recipe_id is not null then 0
          when t.product_category_id is not null then 1
          else 2 end,
        t.sort_order, t.name
      limit 1;
  end if;
end $$;

create or replace function app.checklist_template_steps(
  p_company_id uuid, p_template_id uuid)
returns table (id uuid, title text, instruction text,
               step_kind text, is_required boolean,
               estimated_active_minutes int,
               estimated_passive_minutes int, sort_order int)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select s.id, s.title, s.instruction, s.step_kind,
           s.is_required, s.estimated_active_minutes,
           s.estimated_passive_minutes, s.sort_order
    from public.production_checklist_template_steps s
    where s.company_id = p_company_id
      and s.template_id = p_template_id
    order by s.sort_order;
end $$;

revoke all on function
  app.storefront_capacity_days(uuid),
  app.resolve_checklist_template(uuid, uuid, uuid, uuid),
  app.checklist_template_steps(uuid, uuid)
  from public, anon, app_server, app_job;
grant execute on function
  app.storefront_capacity_days(uuid),
  app.resolve_checklist_template(uuid, uuid, uuid, uuid),
  app.checklist_template_steps(uuid, uuid)
  to authenticated, storefront_server;

reset role;
