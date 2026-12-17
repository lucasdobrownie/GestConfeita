-- GestConfeita Etapa 1 (frente SQL) · 036 — escopo da loja no
-- banco e fechamento de grants/EXECUTE/default privileges.
--
-- O papel storefront_server deixa de ter CRUD genérico em 75
-- tabelas: cada policy exige company_id = empresa do contexto da
-- transação (app.current_storefront_company(), da 035) e os
-- privilégios são só os que o checkout/acompanhamento realmente
-- usam (inspeção dos repositórios da loja e dos núcleos que eles
-- chamam na mesma transação: vendas, estoque por função,
-- produção, integração financeira espelhada, notificações).
-- Sem contexto (ou contexto de outra empresa), nada é visível.

-- ------------------------------------- loja: sem acesso direto
-- Membros/perfis/auditoria: a loja não lê nem altera. Auditoria
-- da loja entra só por app.log_audit (035); capacidade de
-- produção usa production_member_capacity, não membros/perfis.
do $$ declare t text; begin
  foreach t in array array[
    'audit_logs', 'company_members', 'profiles']
  loop
    execute format(
      'revoke all on public.%I from storefront_server', t);
    execute format(
      'drop policy if exists %I_storefront_server on public.%I',
      t, t);
  end loop;
end $$;

-- ------------------------------- loja: leitura escopada (catálogo,
-- configurações, Pix privado da própria empresa só para leitura,
-- saldos/estoque, contas/categorias financeiras de referência)
do $$ declare t text; begin
  foreach t in array array[
    'categories', 'flavors', 'product_flavors', 'products',
    'product_variants', 'product_images',
    'product_variant_recipes', 'recipes', 'recipe_versions',
    'recipe_items', 'recipe_sections', 'ingredients',
    'stock_locations', 'stock_items', 'stock_lots',
    'stock_lot_balances', 'stock_item_balances',
    'stock_reservations', 'stock_reservation_lines',
    'stock_operations', 'stock_movement_lines',
    'company_sales_settings', 'company_production_settings',
    'production_capacity_days', 'production_member_capacity',
    'production_checklist_templates',
    'production_checklist_template_steps',
    'financial_accounts', 'financial_categories',
    'financial_period_closings',
    'sales_document_counters',
    'storefront_settings', 'storefront_private_settings',
    'storefront_slug_aliases', 'storefront_hours',
    'storefront_calendar_exceptions',
    'storefront_delivery_zones', 'storefront_products',
    'storefront_variants', 'storefront_addon_groups',
    'storefront_addon_options', 'storefront_product_addon_groups',
    'storefront_coupons']
  loop
    execute format(
      'revoke all on public.%I from storefront_server', t);
    execute format(
      'grant select on public.%I to storefront_server', t);
    execute format(
      'drop policy if exists %I_storefront_server on public.%I',
      t, t);
    execute format(
      'create policy %I_storefront_server on public.%I '
      'for select to storefront_server '
      'using (app.is_storefront_for(company_id))', t, t);
  end loop;
end $$;

-- A própria empresa (id = contexto), só leitura.
revoke all on public.companies from storefront_server;
grant select on public.companies to storefront_server;
drop policy if exists companies_storefront_server
  on public.companies;
create policy companies_storefront_server on public.companies
  for select to storefront_server
  using (app.is_storefront_for(id));

-- Unidades são referência global (sem empresa), só leitura.
revoke all on public.units from storefront_server;
grant select on public.units to storefront_server;
drop policy if exists units_storefront_server on public.units;
create policy units_storefront_server on public.units
  for select to storefront_server
  using (app.is_storefront_server());

-- -------------------------- loja: escrita operacional escopada
-- Select/insert/update na empresa do contexto, SEM delete. O
-- financeiro aqui é o espelhamento da integração (título da
-- encomenda, cancelamento com a fonte, alocação do sinal): as
-- guardas de trigger continuam valendo e, com a loja equivalendo
-- a member (035), cancelar título manual/estornar/reabrir período
-- seguem negados no banco.
do $$ declare t text; begin
  foreach t in array array[
    'customers', 'customer_contacts', 'customer_addresses',
    'sales_orders', 'sales_order_items', 'sales_order_events',
    'sales_order_payments', 'sales_attachments',
    'sales_order_stock_requirements', 'internal_notifications',
    'production_demands', 'production_events',
    'production_orders', 'production_order_allocations',
    'production_steps',
    'financial_entries', 'financial_settlements',
    'financial_settlement_allocations',
    'financial_accrual_postings', 'financial_integration_events',
    'financial_installment_groups',
    'storefront_coupon_redemptions',
    'storefront_checkout_quotes', 'storefront_orders',
    'storefront_payment_events', 'storefront_reviews']
  loop
    execute format(
      'revoke all on public.%I from storefront_server', t);
    execute format(
      'grant select, insert, update on public.%I '
      'to storefront_server', t);
    execute format(
      'drop policy if exists %I_storefront_server on public.%I',
      t, t);
    execute format(
      'create policy %I_storefront_server on public.%I '
      'for all to storefront_server '
      'using (app.is_storefront_for(company_id)) '
      'with check (app.is_storefront_for(company_id))', t, t);
  end loop;
end $$;

-- Único DELETE da loja: limpeza das janelas anti-abuso vencidas
-- da própria empresa (cotações vencidas só mudam de status).
revoke all on public.storefront_rate_events
  from storefront_server;
grant select, insert, update, delete
  on public.storefront_rate_events to storefront_server;
drop policy if exists storefront_rate_events_storefront_server
  on public.storefront_rate_events;
create policy storefront_rate_events_storefront_server
  on public.storefront_rate_events
  for all to storefront_server
  using (app.is_storefront_for(company_id))
  with check (app.is_storefront_for(company_id));

-- Views de saldo são security_invoker (RLS das tabelas vale);
-- a de variações válidas é catálogo público sem custo/Pix.
grant select on public.financial_account_balances,
  public.financial_entry_balances,
  public.financial_settlement_balances,
  public.storefront_valid_variants to storefront_server;

-- ------------------------------------------- ensure_stock_item_*
-- Eram SECURITY DEFINER sem conferir ator: qualquer autenticado
-- criava item de estoque em empresa alheia por chamada direta.
-- Agora exigem membro com escrita (ou loja escopada); seed como
-- superusuário continua livre (trigger de cadastro).
create or replace function app.ensure_stock_item_for_ingredient(
  p_company_id uuid, p_ingredient_id uuid) returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if coalesce(current_setting('role', true), 'none')
       in ('authenticated', 'storefront_server')
     and not (app.is_storefront_for(p_company_id)
              or app.has_company_role(p_company_id,
                   array['owner', 'admin', 'member'])) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select id into v_id from public.stock_items
   where company_id = p_company_id
     and ingredient_id = p_ingredient_id;
  if v_id is not null then return v_id; end if;
  insert into public.stock_items(
    company_id, ingredient_id, item_kind, base_unit_code,
    track_stock, is_active, deleted_at)
  select i.company_id, i.id, i.kind, i.base_unit_code, true,
         i.is_active and i.deleted_at is null, i.deleted_at
  from public.ingredients i
  where i.company_id = p_company_id and i.id = p_ingredient_id
  returning id into v_id;
  return v_id;
end $$;

create or replace function app.ensure_stock_item_for_variant(
  p_company_id uuid, p_variant_id uuid) returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if coalesce(current_setting('role', true), 'none')
       in ('authenticated', 'storefront_server')
     and not (app.is_storefront_for(p_company_id)
              or app.has_company_role(p_company_id,
                   array['owner', 'admin', 'member'])) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select id into v_id from public.stock_items
   where company_id = p_company_id
     and product_variant_id = p_variant_id;
  if v_id is not null then return v_id; end if;
  insert into public.stock_items(
    company_id, product_variant_id, item_kind, base_unit_code,
    track_stock, is_active, deleted_at)
  select v.company_id, v.id,
         case when p.product_type = 'revenda' then 'revenda'
              else 'produto_acabado' end,
         'un', p.product_type = 'revenda',
         v.is_active and v.deleted_at is null, v.deleted_at
  from public.product_variants v
  join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  where v.company_id = p_company_id and v.id = p_variant_id
  returning id into v_id;
  return v_id;
end $$;

-- ------------------------------------------------ EXECUTE fechado
-- PUBLIC/anon não executam função interna nenhuma. Anon mantém só
-- foto/logo públicos e a resolução slug->empresa (035). As
-- policies chamam os helpers como o papel da consulta, por isso
-- authenticated/storefront_server recebem EXECUTE explícito do
-- que usam; funções de trigger não precisam de EXECUTE do papel
-- que dispara o DML, mas conceder a authenticated é inofensivo
-- (trigger não é chamável direto) e evita quebra de constraint/
-- índice que referencie função.
do $$ declare f record; begin
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app'
  loop
    execute format(
      'revoke all on function %s from public, anon', f.sig);
  end loop;
end $$;

grant execute on function
  app.public_storefront_image(text, uuid),
  app.public_storefront_logo(text),
  app.storefront_company_id_for_slug(text)
  to anon;

do $$ declare f record; begin
  for f in
    select p.oid::regprocedure as sig, p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app'
       and p.proname not in (
         'public_storefront_image', 'public_storefront_logo')
  loop
    execute format(
      'grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

-- Loja: só helpers de policy/contexto, auditoria, numeração,
-- reservas de estoque e semeaduras financeiras da integração.
-- Nada de IA, Pix mascarado, cupom-resumo, postagem de estoque,
-- reconstrução de saldos ou consumo/restauração de reserva.
do $$ declare f record; begin
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app'
  loop
    execute format(
      'revoke all on function %s from storefront_server', f.sig);
  end loop;
end $$;
grant execute on function
  app.current_user_id(),
  app.current_storefront_company(),
  app.is_storefront_server(),
  app.is_storefront_for(uuid),
  app.is_company_member(uuid),
  app.has_company_role(uuid, text[]),
  app.storefront_company_id_for_slug(text),
  app.log_audit(uuid, text, text, uuid, jsonb),
  app.next_sales_document_number(uuid, text, int),
  app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid),
  app.ensure_financial_integration_account(uuid),
  app.ensure_financial_system_categories(uuid),
  app.ensure_stock_item_for_ingredient(uuid, uuid),
  app.ensure_stock_item_for_variant(uuid, uuid),
  app.company_timezone(uuid),
  app.financial_period_locked(uuid, date),
  app.financial_category_compatible(uuid, uuid, text[]),
  app.storefront_normalize_text(text),
  app.is_reserved_storefront_slug(text),
  app.touch_updated_at()
  to storefront_server;

-- ------------------------------------------- anon/PUBLIC em tabelas
-- Anon só lê as views públicas da loja; PUBLIC não tem nada.
do $$ declare r record; begin
  for r in
    select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
  loop
    execute format(
      'revoke all on public.%I from public, anon', r.relname);
  end loop;
  for r in
    select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'S'
  loop
    execute format(
      'revoke all on sequence public.%I '
      'from public, anon, authenticated, storefront_server',
      r.relname);
  end loop;
end $$;
grant select on
  public.public_storefronts,
  public.public_storefront_aliases,
  public.public_storefront_hours,
  public.public_storefront_calendar_exceptions,
  public.public_storefront_delivery_zones,
  public.public_storefront_catalog,
  public.public_storefront_product_flavors,
  public.public_storefront_product_images,
  public.public_storefront_addon_groups,
  public.public_storefront_addon_options,
  public.public_storefront_reviews,
  public.public_storefront_review_summary,
  public.public_storefront_product_reviews,
  public.public_storefront_extras
  to anon;

-- Registro de migrations do cliente local: fora do alcance dos
-- papéis da aplicação quando a tabela existe.
do $$ begin
  if exists (select 1 from pg_class c
             join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public'
               and c.relname = 'schema_migrations') then
    execute 'revoke all on public.schema_migrations '
      'from public, anon, authenticated, storefront_server';
    execute 'alter table public.schema_migrations '
      'enable row level security';
  end if;
end $$;

-- Schemas: PUBLIC sem uso; app continua fora da Data API por
-- configuração do provedor (Etapa 2/6) e, aqui, anon só alcança
-- as três funções públicas acima.
revoke usage on schema public, app from public;
grant usage on schema public to anon, authenticated,
  storefront_server;
grant usage on schema app to anon, authenticated,
  storefront_server;

-- --------------------------------------------- default privileges
-- Objeto novo nasce fechado para os papéis da aplicação; quem
-- cria concede explicitamente o necessário na mesma migration.
-- Vale para o papel que executa as migrations (o mesmo que cria
-- as tabelas); no Supabase, rodar como o papel migrador dono do
-- schema — ver relatório da etapa.
alter default privileges in schema public
  revoke all on tables
  from public, anon, authenticated, storefront_server;
alter default privileges in schema public
  revoke all on sequences
  from public, anon, authenticated, storefront_server;
alter default privileges in schema public
  revoke execute on functions
  from public, anon, authenticated, storefront_server;
alter default privileges in schema app
  revoke execute on functions
  from public, anon, authenticated, storefront_server;
