-- GestConfeita · Etapa 2, subetapa 2.4 — papéis e defaults no
-- banco real (migration 042). Fecha os fechamentos F1/F2/F8/F9
-- do inventário da 2.1 e o caminho de head achado na 2.3.
--
-- Desenho (planejamento §2.4, Frente D):
--   * `app_owner`  NOLOGIN, dono de tabelas/views/funções; ninguém
--     conecta como ele e nenhum papel da aplicação/provedor o
--     assume. Única exceção: o migrador (credencial só de CI,
--     fora do ambiente da aplicação) tem membership ADMIN+SET
--     sem INHERIT — ALTER ... OWNER TO exige poder de SET ROLE
--     no novo dono, provado em PostgreSQL real descartável.
--   * `app_server` LOGIN mínimo do servidor web: sem super/
--     BYPASSRLS/CREATEDB/CREATEROLE/REPLICATION, NOINHERIT, dono de
--     nada, NENHUM grant de tabela. Assume anon/authenticated/
--     storefront_server só por SET LOCAL ROLE transacional
--     (membership INHERIT FALSE, SET TRUE): fora da transação
--     assumida não herda privilégio algum e `reset role` cai num
--     papel sem leitura de tabela.
--   * `app_job`    LOGIN mínimo de jobs/cron, credencial separada
--     e revogável; assume authenticated/storefront_server.
--   * Senha de app_server/app_job NÃO vai em migration: é definida
--     fora do repositório (runbook), nunca versionada. Sem senha
--     definida, o login por senha simplesmente não autentica.
--   * Data API continua FECHADA (supabase/config.toml versionado
--     nesta subetapa): `public` e `app` nunca expostos; schema
--     `app` sem USAGE para anon (F9) — resolução de slug/imagem/
--     logo passa ao app_server, anon mantém só SELECT nas 14
--     views públicas como defesa em profundidade.
--   * service_role/authenticator (provedor): nenhum grant direto
--     na aplicação; authenticator nunca é membro de
--     storefront_server/app_server/app_job/app_owner (nenhum JWT
--     assume a loja nem o servidor).
--
-- Fechamento de grants herdados (F1/F8): revoga TUDO de PUBLIC e
-- dos papéis da aplicação/provedor em relações, colunas e funções
-- e re-concede exatamente a matriz pretendida das migrations
-- 001–041 (capturada do estado limpo sem auto-expose e conferida
-- contra o catálogo). Resíduo do auto-expose do provedor
-- (authenticated DELETE/MAINTAIN a mais, grant direto a
-- authenticator, column ACLs) não sobrevive: o que não está na
-- lista fechada abaixo não é concedido. Grant manual feito fora
-- de migration é removido por desenho — concessão nova é
-- migration nova com lista justificada.
--
-- Default privileges (F2): fechados para todos os papéis
-- criadores conhecidos, global e por schema (public/app), em
-- tabelas/sequências/funções/tipos. Se o migrador não tem poder
-- sobre os defaults de outro papel (ex.: supabase_admin), a
-- migration só continua se o catálogo provar que eles já estão
-- fechados; aberto sem poder de fechar = ABORTA (nada de NOTICE
-- engolido). Template de objeto novo (F10): tabela nasce com RLS
-- + policies + grants explícitos e dono app_owner na mesma
-- migration; função nasce sem EXECUTE (concessão é lista
-- fechada); trigger nunca ganha EXECUTE; revogar sempre de
-- PUBLIC/anon/authenticated/storefront_server/service_role/
-- authenticator/app_server/app_job.
--
-- FORCE RLS continua seletivo e faseado (subetapa 2.9): aqui só
-- se separa dono de login. Identidade por claims é a 2.5; os
-- GUCs app.* seguem contexto interno do servidor até lá.
-- Preview/production continuam recusando até os gates 2.5/2.6.

-- ---------------------------------------------------------- papéis
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_owner') then
    create role app_owner nologin nosuperuser nobypassrls
      nocreatedb nocreaterole noreplication noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'app_server') then
    create role app_server login nosuperuser nobypassrls
      nocreatedb nocreaterole noreplication noinherit
      connection limit 100;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'app_job') then
    create role app_job login nosuperuser nobypassrls
      nocreatedb nocreaterole noreplication noinherit
      connection limit 10;
  end if;
end $$;

-- `anon` e `authenticated` são papéis gerenciados pelo Supabase:
-- seus atributos não são alterados por migrations da aplicação.
-- Atributos impostos mesmo se o papel já existia (provedor ou
-- criação manual anterior). Só altera o que diverge: ALTER ROLE
-- ... NOSUPERUSER/NOBYPASSRLS exige superusuário mesmo sem
-- mudança, e o migrador do provedor não é superusuário. Papel
-- privilegiado de verdade (super/BYPASSRLS) que o migrador não
-- pode corrigir aborta com instrução de runbook — nunca passa
-- fingindo fechamento. Papéis de ator nunca conectam.
do $$
declare
  v record;
  v_changes text;
begin
  for v in
    select * from (values
      ('app_owner', false, -1),
      ('app_server', true, 100),
      ('app_job', true, 10),
      ('storefront_server', false, -1)
    ) as t(rolname, canlogin, connlimit)
  loop
    if exists (select 1 from pg_roles
               where rolname = v.rolname
                 and (rolsuper or rolbypassrls)) then
      begin
        execute format(
          'alter role %I nosuperuser nobypassrls', v.rolname);
      exception when insufficient_privilege then
        raise exception
          'papel % está privilegiado (superusuário/BYPASSRLS) e '
          'este migrador não pode corrigir: corrigir com poder de '
          'admin antes de migrar (042)', v.rolname;
      end;
    end if;
    select concat_ws(' ',
        case when r.rolcanlogin <> v.canlogin
             then case when v.canlogin then 'login' else 'nologin' end end,
        case when r.rolinherit then 'noinherit' end,
        case when r.rolcreatedb then 'nocreatedb' end,
        case when r.rolcreaterole then 'nocreaterole' end,
        case when r.rolreplication then 'noreplication' end,
        case when v.connlimit > 0 and r.rolconnlimit <> v.connlimit
             then 'connection limit ' || v.connlimit end
      ) into v_changes
    from pg_roles r where r.rolname = v.rolname;
    if v_changes <> '' then
      execute format('alter role %I %s', v.rolname, v_changes);
    end if;
  end loop;
end $$;

-- Parâmetros pinados no papel (A18): o adaptador também fixa por
-- transação; isto é a rede se algo conectar fora dele.
alter role app_server set search_path = public, pg_temp;
alter role app_server set timezone = 'UTC';
alter role app_server set statement_timeout = '30s';
alter role app_server set lock_timeout = '5s';
alter role app_server set idle_in_transaction_session_timeout = '30s';
alter role app_job set search_path = public, pg_temp;
alter role app_job set timezone = 'UTC';
alter role app_job set statement_timeout = '120s';
alter role app_job set lock_timeout = '10s';
alter role app_job set idle_in_transaction_session_timeout = '60s';

-- ----------------------------------------------------- memberships
-- Só SET ROLE, sem herança: fora da transação assumida o login
-- mínimo não tem privilégio dos papéis de ator.
grant anon, authenticated, storefront_server to app_server
  with inherit false, set true, admin false;
grant authenticated, storefront_server to app_job
  with inherit false, set true, admin false;

-- Membership perigosa pré-existente é removida; se o migrador
-- não tem poder de remover, aborta (fail-closed). O revoke usa
-- GRANTED BY de cada concessão: sem isso, membership concedida
-- por outro papel (ex.: admin do provedor concedeu a loja ao
-- authenticator) gera WARNING e continua de pé (provado em PG
-- real). Só revoga o que existe (sem NOTICE de caminho legítimo
-- para o migrador tratar como erro).
do $$
declare
  r record;
begin
  for r in
    select g.rolname as granted, m.rolname as member,
           gr.rolname as grantor
    from pg_auth_members am
    join pg_roles g on g.oid = am.roleid
    join pg_roles m on m.oid = am.member
    join pg_roles gr on gr.oid = am.grantor
    where (m.rolname in ('app_server', 'app_job')
           and g.rolname in ('app_owner', 'service_role', 'postgres',
                             'supabase_admin', 'authenticator'))
       or (m.rolname = 'authenticator'
           and g.rolname in ('storefront_server', 'app_server',
                             'app_job', 'app_owner'))
       or (g.rolname = 'app_owner'
           and m.rolname in ('anon', 'authenticated',
                             'storefront_server', 'service_role'))
  loop
    begin
      execute format('revoke %I from %I granted by %I',
        r.granted, r.member, r.grantor);
    exception when insufficient_privilege then
      raise exception
        'membership perigosa % -> % concedida por % não pode ser '
        'removida por este migrador: remover com poder de admin '
        'antes de migrar (042)', r.granted, r.member, r.grantor;
    end;
  end loop;
end $$;

-- ------------------------------------------- função de head (2.3)
-- Prova de head sem grant de leitura no histórico: função
-- definer do dono, EXECUTE só para os logins mínimos. Sem
-- histórico (boot de desenvolvimento) devolve 0.
create or replace function app.migration_head() returns integer
language plpgsql stable security definer
set search_path = gestconfeita, pg_temp as $$
declare
  v_head integer;
begin
  if to_regclass('gestconfeita.schema_migrations') is null then
    return 0;
  end if;
  select coalesce(max(version), 0) into v_head
    from gestconfeita.schema_migrations;
  return v_head;
end $$;

-- O migrador administra o app_owner com ADMIN+SET, sem INHERIT:
-- ALTER ... OWNER TO exige poder de SET ROLE no novo dono
-- (provado em PostgreSQL real: só ADMIN falha com "must be able
-- to SET ROLE"). É credencial só de CI/migração, nunca da
-- aplicação; nenhum papel de ator/provedor/servidor assume o
-- dono, e a trava de inventário confere isso.
do $$
declare
  v_member text;
begin
  foreach v_member in array array[current_user, 'postgres'] loop
    if not exists (select 1 from pg_roles where rolname = v_member) then
      continue;
    end if;
    -- Criador do papel já nasce com ADMIN implícito: conceder de
    -- volta ao próprio grantor é erro. Só concede se a
    -- membership não está exatamente no estado pretendido.
    if exists (select 1 from pg_auth_members am
               join pg_roles g on g.oid = am.roleid
               join pg_roles m on m.oid = am.member
               where g.rolname = 'app_owner'
                 and m.rolname = v_member
                 and am.admin_option
                 and not am.inherit_option
                 and am.set_option) then
      continue;
    end if;
    if exists (select 1 from pg_auth_members am
               join pg_roles g on g.oid = am.roleid
               join pg_roles m on m.oid = am.member
               where g.rolname = 'app_owner'
                 and m.rolname = v_member) then
      -- Membership existe (criador nasce ADMIN+SET FALSE):
      -- ajustar só INHERIT/SET, sem re-conceder ADMIN ao
      -- próprio grantor (erro no PostgreSQL real).
      execute format(
        'grant app_owner to %I with inherit false, set true',
        v_member);
    else
      execute format(
        'grant app_owner to %I with inherit false, set true, '
        'admin true', v_member);
    end if;
  end loop;
end $$;

-- Novo dono precisa de CREATE nos schemas para receber a posse
-- das relações (provado em PostgreSQL real).
grant usage, create on schema public to app_owner;
grant usage, create on schema app to app_owner;

-- ------------------------------------------------- dono dos objetos
-- Separação dono × login: tudo que é da aplicação passa ao
-- app_owner (NOLOGIN). Objeto novo em migration futura nasce do
-- migrador e o template exige transferir na mesma migration;
-- a trava de inventário confere o dono no catálogo.
do $$
declare
  r record;
begin
  for r in
    select c.relname, c.relkind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'S')
  loop
    execute format('alter %s public.%I owner to app_owner',
      case r.relkind when 'v' then 'view'
                     when 'm' then 'materialized view'
                     when 'S' then 'sequence'
                     else 'table' end,
      r.relname);
  end loop;
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app'
  loop
    execute format('alter function %s owner to app_owner', r.sig);
  end loop;
end $$;
alter schema app owner to app_owner;

-- --------------------------------------- fechamento total de grants
-- Revoga tudo e re-concede só a matriz abaixo. A lista de
-- grantees é dinâmica: papel do provedor que não existe não
-- gera erro nem NOTICE. Revoke/grant em relação e função roda
-- como app_owner (dono): migrador que não é dono nem tem grant
-- option recebe "permission denied" (provado em PG real).
set role app_owner;
do $$
declare
  v_grantees text;
  r record;
begin
  select string_agg(quote_ident(rolname), ', ') into v_grantees
  from pg_roles
  where rolname in ('anon', 'authenticated', 'storefront_server',
                    'service_role', 'authenticator',
                    'app_server', 'app_job');
  v_grantees := 'public, ' || v_grantees;

  execute 'revoke all on all tables in schema public from '
          || v_grantees;
  execute 'revoke all on all sequences in schema public from '
          || v_grantees;
  -- Column ACLs (F8): revoke de tabela não as alcança.
  for r in
    select n.nspname as schema_name, c.relname, a.attname
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'app') and a.attacl is not null
      and a.attnum > 0 and not a.attisdropped
  loop
    execute format('revoke all (%I) on %I.%I from %s',
      r.attname, r.schema_name, r.relname, v_grantees);
  end loop;
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app'
  loop
    execute format('revoke all on function %s from %s',
      r.sig, v_grantees);
  end loop;
end $$;

-- ------------------------------------------ matriz re-concedida
-- Exatamente os grants pretendidos das migrations 001–041
-- (estado limpo sem auto-expose), com duas mudanças desta
-- subetapa: anon perde EXECUTE em app (F9, passa ao app_server)
-- e app.migration_head() nasce fechada para os logins mínimos.

-- authenticated: 128 relações
grant delete, insert, select on
  public.ai_messages,
  public.product_flavors
  to authenticated;
grant delete, insert, select, update on
  public.ai_conversations,
  public.ai_drafts,
  public.analytics_goals,
  public.analytics_settings,
  public.bank_statement_imports,
  public.bank_statement_lines,
  public.categories,
  public.company_members,
  public.company_production_settings,
  public.company_sales_settings,
  public.customer_addresses,
  public.customer_contacts,
  public.customer_message_log,
  public.customers,
  public.financial_accounts,
  public.financial_accrual_postings,
  public.financial_categories,
  public.financial_entries,
  public.financial_installment_groups,
  public.financial_integration_events,
  public.financial_period_closings,
  public.financial_reconciliation_matches,
  public.financial_recurring_rules,
  public.financial_settlement_allocations,
  public.financial_settlements,
  public.financial_transfers,
  public.flavors,
  public.ingredients,
  public.internal_notifications,
  public.legacy_staging_financial_entries,
  public.pricing_setting_items,
  public.pricing_settings,
  public.product_images,
  public.product_variant_recipes,
  public.product_variants,
  public.production_capacity_days,
  public.production_checklist_template_steps,
  public.production_checklist_templates,
  public.production_material_requirements,
  public.production_member_capacity,
  public.products,
  public.purchase_order_items,
  public.recipe_images,
  public.recipe_items,
  public.recipe_sections,
  public.recipe_versions,
  public.recipes,
  public.sales_attachments,
  public.sales_order_events,
  public.sales_order_items,
  public.sales_order_payments,
  public.sales_order_stock_requirements,
  public.sales_orders,
  public.storefront_addon_groups,
  public.storefront_addon_options,
  public.storefront_calendar_exceptions,
  public.storefront_coupons,
  public.storefront_delivery_zones,
  public.storefront_hours,
  public.storefront_private_settings,
  public.storefront_product_addon_groups,
  public.storefront_products,
  public.storefront_settings,
  public.storefront_slug_aliases,
  public.storefront_variants,
  public.supplier_contacts,
  public.supplier_items,
  public.suppliers
  to authenticated;
grant insert, select on
  public.ai_usage_events,
  public.goods_receipt_items,
  public.pricing_snapshots,
  public.product_variant_price_history,
  public.production_events,
  public.production_material_consumptions,
  public.recipe_cost_snapshots,
  public.storefront_payment_events
  to authenticated;
grant insert, select, update on
  public.ai_quota_reservations,
  public.ai_settings,
  public.goods_receipts,
  public.ingredient_price_history,
  public.inventory_count_lines,
  public.inventory_counts,
  public.legacy_staging_customers,
  public.legacy_staging_sales_orders,
  public.legacy_staging_sales_payments,
  public.pricing_reviews,
  public.production_demands,
  public.production_incidents,
  public.production_order_allocations,
  public.production_order_counters,
  public.production_orders,
  public.production_outputs,
  public.production_shopping_list_items,
  public.production_shopping_lists,
  public.production_steps,
  public.purchase_orders,
  public.sales_document_counters,
  public.stock_items,
  public.stock_locations
  to authenticated;
grant select on
  public.audit_logs,
  public.customers_operational,
  public.financial_account_balances,
  public.financial_entry_balances,
  public.financial_reconciliation_active,
  public.financial_settlement_balances,
  public.recipe_versions_operational,
  public.stock_item_balances,
  public.stock_item_balances_operational,
  public.stock_lot_balances,
  public.stock_lot_balances_operational,
  public.stock_lots,
  public.stock_lots_operational,
  public.stock_movement_lines,
  public.stock_operations,
  public.stock_reservation_lines,
  public.stock_reservations,
  public.storefront_checkout_quotes,
  public.suppliers_operational,
  public.units
  to authenticated;
grant select, update on
  public.companies,
  public.legacy_staging_ingredients,
  public.legacy_staging_recipes,
  public.storefront_coupon_redemptions,
  public.storefront_orders,
  public.storefront_reviews
  to authenticated;
grant update on
  public.profiles
  to authenticated;
-- Colunas de profiles legíveis pelo membro (matriz da Etapa 1);
-- email/telefone/documento fora da leitura direta.
grant select (id, display_name, created_at, updated_at)
  on public.profiles to authenticated;

-- storefront_server: 71 relações (loja mínima, 038/041)
grant delete, insert, select, update on
  public.storefront_rate_events
  to storefront_server;
grant insert on
  public.internal_notifications
  to storefront_server;
grant insert, select, update on
  public.customer_addresses,
  public.customer_contacts,
  public.customers,
  public.financial_accrual_postings,
  public.financial_entries,
  public.financial_installment_groups,
  public.financial_integration_events,
  public.financial_settlement_allocations,
  public.financial_settlements,
  public.production_demands,
  public.production_events,
  public.production_order_allocations,
  public.production_orders,
  public.production_steps,
  public.sales_attachments,
  public.sales_order_events,
  public.sales_order_items,
  public.sales_order_payments,
  public.sales_order_stock_requirements,
  public.sales_orders,
  public.storefront_checkout_quotes,
  public.storefront_coupon_redemptions,
  public.storefront_orders,
  public.storefront_payment_events,
  public.storefront_reviews
  to storefront_server;
grant select on
  public.categories,
  public.companies,
  public.company_production_settings,
  public.company_sales_settings,
  public.financial_accounts,
  public.financial_categories,
  public.financial_entry_balances,
  public.financial_settlement_balances,
  public.flavors,
  public.ingredients,
  public.product_flavors,
  public.product_images,
  public.product_variant_recipes,
  public.product_variants,
  public.production_capacity_days,
  public.production_checklist_template_steps,
  public.production_checklist_templates,
  public.products,
  public.recipe_items,
  public.recipe_sections,
  public.recipe_versions,
  public.recipe_versions_operational,
  public.recipes,
  public.sales_document_counters,
  public.stock_item_balances_operational,
  public.stock_items,
  public.stock_locations,
  public.stock_lot_balances_operational,
  public.stock_lots_operational,
  public.stock_reservation_lines,
  public.stock_reservations,
  public.storefront_addon_groups,
  public.storefront_addon_options,
  public.storefront_calendar_exceptions,
  public.storefront_coupons,
  public.storefront_delivery_zones,
  public.storefront_hours,
  public.storefront_product_addon_groups,
  public.storefront_products,
  public.storefront_settings,
  public.storefront_slug_aliases,
  public.storefront_valid_variants,
  public.storefront_variants,
  public.units
  to storefront_server;

-- anon: só as 14 views públicas seguras
grant select on
  public.public_storefront_addon_groups,
  public.public_storefront_addon_options,
  public.public_storefront_aliases,
  public.public_storefront_calendar_exceptions,
  public.public_storefront_catalog,
  public.public_storefront_delivery_zones,
  public.public_storefront_extras,
  public.public_storefront_hours,
  public.public_storefront_product_flavors,
  public.public_storefront_product_images,
  public.public_storefront_product_reviews,
  public.public_storefront_review_summary,
  public.public_storefront_reviews,
  public.public_storefronts
  to anon;

-- EXECUTE authenticated: 51 funções (lista fechada, sem trigger)
grant execute on function
  app.actor_role(uuid),
  app.adopt_storefront_stock_hold(uuid,uuid),
  app.ai_notify(uuid,text,text),
  app.ai_quota_usage(uuid,date),
  app.can_read_commercial(uuid),
  app.can_read_costs(uuid),
  app.can_read_financial(uuid),
  app.can_read_personal(uuid),
  app.can_write_financial(uuid),
  app.company_timezone(uuid),
  app.consume_stock_reservation_partial(jsonb),
  app.create_stock_reservation(jsonb),
  app.current_storefront_company(),
  app.current_user_id(),
  app.ensure_financial_integration_account(uuid),
  app.ensure_financial_system_categories(uuid),
  app.ensure_stock_item_for_ingredient(uuid,uuid),
  app.ensure_stock_item_for_variant(uuid,uuid),
  app.expire_stock_reservations(uuid),
  app.extend_storefront_stock_hold(uuid,uuid,timestamp with time zone),
  app.financial_category_compatible(uuid,uuid,text[]),
  app.financial_period_locked(uuid,date),
  app.has_company_role(uuid,text[]),
  app.is_company_admin(uuid),
  app.is_company_member(uuid),
  app.is_reserved_storefront_slug(text),
  app.is_storefront_for(uuid),
  app.is_storefront_server(),
  app.is_writer(uuid),
  app.link_stock_lot_receipt_item(uuid,uuid,uuid),
  app.log_audit(uuid,text,text,uuid,jsonb),
  app.member_release(uuid,text),
  app.next_production_order_number(uuid,integer),
  app.next_sales_document_number(uuid,text,integer),
  app.post_stock_operation(jsonb),
  app.rebuild_stock_balances(uuid),
  app.restore_stock_reservation_consumption(jsonb),
  app.sales_attachment_for_payment(uuid,uuid,uuid),
  app.sales_attachment_purpose(uuid,uuid),
  app.set_stock_lot_status(uuid,uuid,text,text),
  app.storefront_checkout_lock(uuid,timestamp with time zone,date,text),
  app.storefront_company_id_for_slug(text),
  app.storefront_contrast_ratio(text,text),
  app.storefront_coupon_summary(uuid),
  app.storefront_normalize_text(text),
  app.storefront_pix_for_checkout(uuid),
  app.storefront_pix_masked(uuid),
  app.storefront_production_capacity(uuid),
  app.storefront_production_load(uuid,date,timestamp with time zone),
  app.storefront_review_summary(uuid),
  app.transition_stock_reservation(uuid,uuid,text)
  to authenticated;

-- EXECUTE storefront_server: 41 funções (lista fechada)
grant execute on function
  app.actor_role(uuid),
  app.adopt_storefront_stock_hold(uuid,uuid),
  app.can_read_commercial(uuid),
  app.can_read_costs(uuid),
  app.can_read_financial(uuid),
  app.can_read_personal(uuid),
  app.can_write_financial(uuid),
  app.company_timezone(uuid),
  app.create_stock_reservation(jsonb),
  app.current_storefront_company(),
  app.current_user_id(),
  app.ensure_financial_integration_account(uuid),
  app.ensure_financial_system_categories(uuid),
  app.ensure_stock_item_for_ingredient(uuid,uuid),
  app.ensure_stock_item_for_variant(uuid,uuid),
  app.expire_stock_reservations(uuid),
  app.extend_storefront_stock_hold(uuid,uuid,timestamp with time zone),
  app.financial_category_compatible(uuid,uuid,text[]),
  app.financial_period_locked(uuid,date),
  app.has_company_role(uuid,text[]),
  app.is_company_admin(uuid),
  app.is_company_member(uuid),
  app.is_reserved_storefront_slug(text),
  app.is_storefront_for(uuid),
  app.is_storefront_server(),
  app.is_writer(uuid),
  app.log_audit(uuid,text,text,uuid,jsonb),
  app.member_release(uuid,text),
  app.next_sales_document_number(uuid,text,integer),
  app.storefront_checkout_existing(uuid,text),
  app.storefront_checkout_lock(uuid,timestamp with time zone,date,text),
  app.storefront_company_id_for_slug(text),
  app.storefront_customer_addresses(uuid,uuid),
  app.storefront_find_customer_by_contact(uuid,text),
  app.storefront_normalize_text(text),
  app.storefront_notify(uuid,text,uuid,uuid,text,text,timestamp with time zone,text),
  app.storefront_pix_for_checkout(uuid),
  app.storefront_production_capacity(uuid),
  app.storefront_production_load(uuid,date,timestamp with time zone),
  app.storefront_resolve_notifications(uuid,uuid,text[]),
  app.transition_stock_reservation(uuid,uuid,text)
  to storefront_server;

-- app_server: slug/imagem/logo (antes anon, F9) + head.
-- Nenhum grant de tabela.
grant execute on function
  app.storefront_company_id_for_slug(text),
  app.public_storefront_image(text, uuid),
  app.public_storefront_logo(text),
  app.migration_head()
  to app_server;
grant execute on function app.migration_head() to app_job;

-- Schemas/banco/histórico voltam ao migrador (dono do banco e
-- do histórico; app é do app_owner, que concede o USAGE dele).
reset role;
do $$
declare
  v_grantees text;
begin
  select string_agg(quote_ident(rolname), ', ') into v_grantees
  from pg_roles
  where rolname in ('anon', 'authenticated', 'storefront_server',
                    'service_role', 'authenticator',
                    'app_server', 'app_job');
  v_grantees := 'public, ' || v_grantees;
  execute 'revoke all on schema public from ' || v_grantees;
  execute format('revoke all on database %I from %s',
    current_database(), v_grantees);
end $$;
-- Schemas: USAGE mínimo, CREATE para nenhum papel da aplicação.
-- anon fora de `app` (F9); service_role/authenticator sem USAGE.
-- public é concedido pelo migrador (dono do banco); app, pelo
-- app_owner (dono do schema).
grant usage on schema public
  to anon, authenticated, storefront_server, app_server, app_job;
set role app_owner;
revoke all on schema app from public, anon, authenticated,
  storefront_server, app_server, app_job;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on schema app from service_role;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticator') then
    revoke all on schema app from authenticator;
  end if;
end $$;
grant usage on schema app
  to authenticated, storefront_server, app_server, app_job;
reset role;
-- Banco: CONNECT só para quem conecta de verdade; TEMP/CREATE
-- para nenhum papel da aplicação (tabela temporária foi vetor
-- de trigger forjada na auditoria da Etapa 1).
do $$
begin
  execute format(
    'grant connect on database %I to app_server, app_job',
    current_database());
  if exists (select 1 from pg_roles where rolname = 'authenticator') then
    execute format(
      'grant connect on database %I to authenticator',
      current_database());
  end if;
end $$;

-- Histórico de migrations: fora de public, sem grant para papel
-- da aplicação; só o dono lê (pela função de head definer).
do $$
declare
  v_grantees text;
begin
  if to_regnamespace('gestconfeita') is not null then
    select string_agg(quote_ident(rolname), ', ') into v_grantees
    from pg_roles
    where rolname in ('anon', 'authenticated', 'storefront_server',
                      'service_role', 'authenticator',
                      'app_server', 'app_job');
    execute 'revoke all on schema gestconfeita from public, '
            || v_grantees;
    grant usage on schema gestconfeita to app_owner;
    if to_regclass('gestconfeita.schema_migrations') is not null then
      execute 'revoke all on gestconfeita.schema_migrations '
              'from public, ' || v_grantees;
      grant select on gestconfeita.schema_migrations to app_owner;
    end if;
  end if;
end $$;


-- ------------------------------------------ default privileges (F2)
-- Criadores de objetos da aplicação: postgres (migrador) e
-- app_owner (dono NOLOGIN, usado apenas por migrations futuras).
-- app_server/app_job e os papéis JWT/provedor não recebem CREATE
-- nos schemas da aplicação e não são criadores deste fluxo.
--
-- Exceção documentada do provedor: supabase_admin mantém defaults
-- próprios do Supabase em graphql/graphql_public/extensions/realtime
-- e também ACLs legadas em public. Não alteramos nem revogamos esses
-- defaults administrativos. A segurança depende de duas provas:
-- (1) supabase_admin não pode ser dono de objetos em public/app;
-- (2) os defaults dos criadores reais da aplicação permanecem
-- fechados no escopo global, public e app. Se surgir objeto de
-- aplicação sob supabase_admin, a migration aborta (inventário F2).
do $$
declare
  v_creator text;
  v_schema text;
  v_stmt text;
  v_open integer;
  v_grantees text;
  v_schema_oid oid;
begin
  if exists (
    select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_roles r on r.oid = c.relowner
    where n.nspname in ('public', 'app')
      and r.rolname = 'supabase_admin'
      and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
  ) or exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    join pg_roles r on r.oid = p.proowner
    where n.nspname in ('public', 'app')
      and r.rolname = 'supabase_admin'
  ) then
    raise exception
      'supabase_admin é dono de objeto em public/app; revisar o '
      'inventário e os defaults do provedor antes de migrar (F2)';
  end if;

  select 'public, ' || string_agg(quote_ident(rolname), ', ')
    into v_grantees
  from pg_roles
  where rolname in ('anon', 'authenticated', 'storefront_server',
                    'service_role', 'authenticator',
                    'app_server', 'app_job');

  foreach v_creator in array array[
    'postgres', 'app_owner', current_user]
  loop
    if not exists (select 1 from pg_roles
                   where rolname = v_creator) then
      continue;
    end if;
    foreach v_schema in array array['', 'public', 'app'] loop
      v_schema_oid := case when v_schema = '' then 0::oid
        else (select oid from pg_namespace where nspname = v_schema)
      end;
      foreach v_stmt in array array[
        'revoke all on tables from ',
        'revoke all on sequences from ',
        'revoke all on functions from ',
        'revoke all on types from ']
      loop
        begin
          execute format(
            'alter default privileges for role %I %s %s %s',
            v_creator,
            case when v_schema = '' then ''
                 else 'in schema ' || quote_ident(v_schema) end,
            v_stmt, v_grantees);
        exception when insufficient_privilege then
          select count(*) into v_open
          from pg_default_acl d
          cross join lateral aclexplode(d.defaclacl) a
          left join pg_roles g on g.oid = a.grantee
          where d.defaclrole = v_creator::regrole::oid
            and d.defaclnamespace = v_schema_oid
            and (g.rolname is null
                 or g.rolname in ('anon', 'authenticated',
                   'storefront_server', 'service_role',
                   'authenticator', 'app_server', 'app_job'));
          if v_open > 0 then
            raise exception
              'default privileges FOR ROLE % no escopo % abertos '
              '(% concessões) e este migrador não tem poder de fechar: '
              'corrigir com poder de admin antes de migrar (F2)',
              v_creator,
              case when v_schema = '' then '<global>' else v_schema end,
              v_open;
          end if;
          -- Defaults já fechados neste escopo: não há ação necessária.
        end;
      end loop;
    end loop;
  end loop;

  -- Verificação independente: nenhum default aberto pode permanecer
  -- para criadores da aplicação nos escopos global/public/app.
  if exists (
    select 1
    from pg_default_acl d
    join pg_roles cr on cr.oid = d.defaclrole
    left join pg_namespace n on n.oid = d.defaclnamespace
    cross join lateral aclexplode(d.defaclacl) a
    left join pg_roles g on g.oid = a.grantee
    where cr.rolname in ('postgres', 'app_owner', current_user)
      and (d.defaclnamespace = 0 or n.nspname in ('public', 'app'))
      and (g.rolname is null
           or g.rolname in ('anon', 'authenticated',
             'storefront_server', 'service_role',
             'authenticator', 'app_server', 'app_job'))
  ) then
    raise exception
      'defaults abertos permanecem para criador da aplicação em '
      'escopo global/public/app (F2)';
  end if;
end $$;

-- --------------------------------------------- conferência final
-- A migration não confia em si mesma: resíduo detectável aborta
-- aqui, dentro da transação, em vez de "passar" com privilégio
-- de pé. A trava de inventário do migrador confere de novo fora.
do $$
declare
  v_n integer;
  v_priv text;
  v_role text;
begin
  foreach v_priv in array array[
    'TRUNCATE', 'REFERENCES', 'TRIGGER']
  loop
    foreach v_role in array array[
      'anon', 'authenticated', 'storefront_server',
      'service_role', 'authenticator', 'app_server', 'app_job']
    loop
      if exists (select 1 from pg_roles where rolname = v_role) then
        select count(*) into v_n
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relkind in ('r', 'v', 'm', 'S')
          and has_table_privilege(v_role, c.oid, v_priv);
        if v_n > 0 then
          raise exception
            '% mantém % em % relação(ões) de public após a 042',
            v_role, v_priv, v_n;
        end if;
      end if;
    end loop;
  end loop;
  if current_setting('server_version_num')::int >= 170000 then
    foreach v_role in array array[
      'anon', 'authenticated', 'storefront_server',
      'service_role', 'authenticator', 'app_server', 'app_job']
    loop
      if exists (select 1 from pg_roles where rolname = v_role) then
        select count(*) into v_n
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relkind in ('r', 'v', 'm', 'S')
          and has_table_privilege(v_role, c.oid, 'MAINTAIN');
        if v_n > 0 then
          raise exception
            '% mantém MAINTAIN em % relação(ões) de public (F1)',
            v_role, v_n;
        end if;
      end if;
    end loop;
  end if;
  -- Login mínimo sem leitura/escrita direta de tabela.
  foreach v_role in array array['app_server', 'app_job'] loop
    select count(*) into v_n
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
      and (has_table_privilege(v_role, c.oid, 'SELECT')
        or has_table_privilege(v_role, c.oid, 'INSERT')
        or has_table_privilege(v_role, c.oid, 'UPDATE')
        or has_table_privilege(v_role, c.oid, 'DELETE'));
    if v_n > 0 then
      raise exception
        '% tem grant direto em % relação(ões) de public', v_role, v_n;
    end if;
  end loop;
  if has_schema_privilege('anon', 'app', 'USAGE') then
    raise exception 'anon mantém USAGE no schema app (F9)';
  end if;
  foreach v_role in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = v_role) then
      select count(*) into v_n
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
        and (has_table_privilege(v_role, c.oid, 'SELECT')
          or has_table_privilege(v_role, c.oid, 'INSERT')
          or has_table_privilege(v_role, c.oid, 'UPDATE')
          or has_table_privilege(v_role, c.oid, 'DELETE'));
      if v_n > 0 then
        raise exception
          '% tem grant direto em % relação(ões) de public',
          v_role, v_n;
      end if;
    end if;
  end loop;
end $$;
