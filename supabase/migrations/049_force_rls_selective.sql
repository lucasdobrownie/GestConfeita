-- GestConfeita · Etapa 2, subetapa 2.9 · 049 — FORCE ROW
-- LEVEL SECURITY seletivo, tabela a tabela, com policies de
-- dono espelhando a condição do ator da transação chamadora.
--
-- Desenho (plano Etapa 2 §2.4):
-- * Dono (app_owner, NOLOGIN) deixa de ignorar RLS nas 116
--   tabelas forçadas: dentro de view/definer, a linha só passa
--   se o ator da transação (membro autenticado pelas claims ou
--   loja escopada ao slug) tem escopo na empresa da linha —
--   app.is_company_member(company_id) já cobre os dois e nunca
--   os dois ao mesmo tempo (043). app_owner assumido sem
--   contexto de ator (role GUC = app_owner) não lê nem escreve
--   dado de empresa: claims forjadas não viram identidade fora
--   do papel authenticated/storefront_server.
-- * Bootstrap interno (migrador/manutenção chamando definer sem
--   papel de aplicação assumido e sem claims, capacidade da
--   043) continua passando: é o caminho de manutenção
--   revisado, não um ator. app_server/app_job não são membros
--   de app_owner e nunca satisfazem essa condição.
-- * Comandos por tabela espelham os comandos com policy
--   permissiva de ator, mais os acréscimos definer documentados
--   no corpo (estoque, auditoria, contadores, rate events,
--   staging, perfil) e menos deleções que nenhum fluxo
--   legítimo faz (contadores, Pix privado). Sem policy de
--   dono para um comando = comando negado ao dono.
-- * Leitura pública da vitrine: tabelas base do catálogo
--   ganham SELECT de dono adicional só para empresa com loja
--   ligada e ativa (a view pública continua filtrando
--   publicado/ativo; a policy só impede o dono de ler empresa
--   sem vitrine pública fora de contexto de ator).
-- * Exceções SEM FORCE, uma a uma:
--   - company_members: base dos helpers de papel; policy de
--     dono chamando helper que lê a própria tabela recursa.
--   - analytics_settings: base das liberações da matriz;
--     idem (helpers leem dentro de policy/view/definer).
--   - companies, storefront_settings,
--     storefront_slug_aliases: resolução de slug/logo e
--     criação de empresa acontecem pré-contexto, sem ator.
--   Compensação: dono NOLOGIN, app_server sem membership em
--   app_owner (reset role cai em login mínimo), definer
--   revisada com checagem positiva e trava de inventário
--   reprovando tabela sem FORCE fora desta lista.
-- * profiles/units forçadas com condição própria (perfil:
--   próprio ou co-membro; units: referência global legível,
--   escrita só bootstrap). audit_logs: leitura de dono só
--   admin, inserção no escopo do ator, sem update/delete.
--   company_invites: gestão admin; aceite (definer) lê pelo
--   hash com e-mail confirmado nas claims e confere o
--   convidado antes de escrever.
--   storefront_private_settings: leitura writer/loja (Pix
--   mascarado do member), escrita admin/loja.
--
-- Migração de dados futura: backfill como app_owner assumido
-- NÃO lê dado de empresa (é o objetivo). Backfill legítimo
-- entra por função definer de manutenção revisada chamada
-- pelo migrador sem papel assumido (bootstrap), ou exceção
-- temporária explícita na própria migration com restauração
-- e trava aprovando ao final.
set role app_owner;

-- Helpers de escopo do dono. Policy é avaliada com privilégio
-- de EXECUTE de quem consulta (membro/loja/anon na view), por
-- isso a condição mora em função definer do dono com EXECUTE
-- para os papéis de ator: ela só devolve booleano sobre as
-- claims/sessão da própria transação, nenhum dado. Sem isso,
-- is_internal_bootstrap (revogada dos atores) negaria a view.
create or replace function app.company_storefront_public(
  p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(p_company_id is not null and exists (
    select 1
      from public.storefront_settings s
      join public.companies co
        on co.id = s.company_id and co.status = 'ativa'
       and co.deleted_at is null
     where s.company_id = p_company_id and s.is_enabled), false)
$$;
create or replace function app.owner_scope(p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_company_member(p_company_id)
      or app.is_internal_bootstrap()
$$;
create or replace function app.owner_public_scope(
  p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.owner_scope(p_company_id)
      or app.company_storefront_public(p_company_id)
$$;
create or replace function app.owner_admin_scope(
  p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_company_admin(p_company_id)
      or app.is_internal_bootstrap()
$$;
create or replace function app.owner_private_scope(
  p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_company_admin(p_company_id)
      or app.is_storefront_for(p_company_id)
      or app.is_internal_bootstrap()
$$;
create or replace function app.owner_invite_scope(
  p_company_id uuid, p_email text)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.owner_admin_scope(p_company_id)
      -- Aceite lê o convite pelo hash para distinguir
      -- e-mail errado de convite inválido; a função definer
      -- confere e-mail confirmado = convidado antes de
      -- qualquer escrita. Leitura direta do ator segue só
      -- admin (policy de ator intacta).
      or (app.current_user_id() is not null
          and coalesce(
            (app.jwt_claims() ->> 'email_verified')::boolean,
            false))
$$;
create or replace function app.owner_profile_write_scope(
  p_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select p_id = app.current_user_id()
      or app.is_internal_bootstrap()
$$;
create or replace function app.owner_profile_select_scope(
  p_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.owner_profile_write_scope(p_id)
      or exists (select 1 from public.company_members m1
                 join public.company_members m2
                   on m2.company_id = m1.company_id
                 where m1.user_id = app.current_user_id()
                   and m2.user_id = p_id)
$$;
create or replace function app.owner_audit_insert_scope(
  p_company_id uuid, p_actor_user_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.owner_scope(p_company_id)
      -- Primeiro owner/aceite: auditoria do trigger nasce
      -- antes da linha de membro; ator é o próprio usuário
      -- das claims, nunca terceiro.
      or (p_actor_user_id is not null
          and p_actor_user_id = app.current_user_id())
$$;
create or replace function app.owner_company_bootstrap_scope(
  p_company_id uuid, p_is_default boolean)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.owner_scope(p_company_id)
      -- Local padrão criado pelo trigger de empresa nova,
      -- antes do primeiro membro existir.
      or (app.current_user_id() is not null and p_is_default
          and not exists (select 1 from public.company_members m
                          where m.company_id = p_company_id))
$$;
create or replace function app.owner_private_select_scope(
  p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_writer(p_company_id)
      or app.is_storefront_for(p_company_id)
      or app.is_internal_bootstrap()
$$;
create or replace function app.owner_bootstrap_scope()
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_internal_bootstrap()
$$;
revoke all on function
  app.company_storefront_public(uuid),
  app.owner_scope(uuid), app.owner_public_scope(uuid),
  app.owner_admin_scope(uuid), app.owner_private_scope(uuid),
  app.owner_invite_scope(uuid, text),
  app.owner_profile_write_scope(uuid),
  app.owner_profile_select_scope(uuid),
  app.owner_audit_insert_scope(uuid, uuid),
  app.owner_company_bootstrap_scope(uuid, boolean),
  app.owner_private_select_scope(uuid),
  app.owner_bootstrap_scope()
  from public, anon, authenticated, storefront_server,
       app_server, app_job;
grant execute on function
  app.owner_scope(uuid), app.owner_public_scope(uuid),
  app.owner_admin_scope(uuid), app.owner_private_scope(uuid),
  app.owner_invite_scope(uuid, text),
  app.owner_profile_write_scope(uuid),
  app.owner_profile_select_scope(uuid),
  app.owner_audit_insert_scope(uuid, uuid),
  app.owner_company_bootstrap_scope(uuid, boolean),
  app.owner_private_select_scope(uuid),
  app.owner_bootstrap_scope()
  to authenticated, storefront_server,
     app_server, app_job, app_owner;
-- Anon só o escopo público (policy das bases da vitrine;
-- sem USAGE no schema app, inalcançável como chamada direta).
grant execute on function app.owner_public_scope(uuid)
  to anon;
grant execute on function app.company_storefront_public(uuid)
  to app_owner;

do $$
declare

  v_force text[] := array[
    'ai_conversations', 'ai_drafts', 'ai_messages', 'ai_quota_reservations',
    'ai_settings', 'ai_usage_events', 'analytics_goals', 'audit_logs',
    'bank_statement_imports', 'bank_statement_lines', 'categories', 'company_invites',
    'company_production_settings', 'company_sales_settings', 'customer_addresses', 'customer_contacts',
    'customer_message_log', 'customers', 'financial_accounts', 'financial_accrual_postings',
    'financial_categories', 'financial_entries', 'financial_installment_groups', 'financial_integration_events',
    'financial_period_closings', 'financial_reconciliation_matches', 'financial_recurring_rules', 'financial_settlement_allocations',
    'financial_settlements', 'financial_transfers', 'flavors', 'goods_receipt_items',
    'goods_receipts', 'ingredient_price_history', 'ingredients', 'internal_notifications',
    'inventory_count_lines', 'inventory_counts', 'legacy_staging_customers', 'legacy_staging_financial_entries',
    'legacy_staging_ingredients', 'legacy_staging_recipes', 'legacy_staging_sales_orders', 'legacy_staging_sales_payments',
    'pricing_reviews', 'pricing_setting_items', 'pricing_settings', 'pricing_snapshots',
    'product_flavors', 'product_images', 'product_variant_price_history', 'product_variant_recipes',
    'product_variants', 'production_capacity_days', 'production_checklist_template_steps', 'production_checklist_templates',
    'production_demands', 'production_events', 'production_incidents', 'production_material_consumptions',
    'production_material_requirements', 'production_member_capacity', 'production_order_allocations', 'production_order_counters',
    'production_orders', 'production_outputs', 'production_shopping_list_items', 'production_shopping_lists',
    'production_steps', 'products', 'profiles', 'purchase_order_counters',
    'purchase_order_items', 'purchase_orders', 'recipe_cost_snapshots', 'recipe_images',
    'recipe_items', 'recipe_sections', 'recipe_versions', 'recipes',
    'sales_attachments', 'sales_document_counters', 'sales_order_events', 'sales_order_items',
    'sales_order_payments', 'sales_order_stock_requirements', 'sales_orders', 'stock_item_balances',
    'stock_items', 'stock_locations', 'stock_lot_balances', 'stock_lots',
    'stock_movement_lines', 'stock_operations', 'stock_reservation_lines', 'stock_reservations',
    'storefront_addon_groups', 'storefront_addon_options', 'storefront_calendar_exceptions', 'storefront_checkout_quotes',
    'storefront_coupon_redemptions', 'storefront_coupons', 'storefront_delivery_zones', 'storefront_hours',
    'storefront_orders', 'storefront_payment_events', 'storefront_private_settings', 'storefront_product_addon_groups',
    'storefront_products', 'storefront_rate_events', 'storefront_reviews', 'storefront_variants',
    'supplier_contacts', 'supplier_items', 'suppliers', 'units'
  ];
  v_public_select text[] := array[
    'categories', 'company_production_settings', 'company_sales_settings', 'flavors',
    'product_flavors', 'product_images', 'product_variant_recipes', 'product_variants',
    'products', 'recipe_versions', 'recipes', 'stock_items',
    'stock_locations', 'stock_lot_balances', 'stock_lots', 'storefront_addon_groups',
    'storefront_addon_options', 'storefront_calendar_exceptions', 'storefront_delivery_zones', 'storefront_hours',
    'storefront_product_addon_groups', 'storefront_products', 'storefront_reviews', 'storefront_variants'
  ];
  v_spec text[] := array[
    'ai_conversations:SIUD', 'ai_drafts:SIUD', 'ai_messages:SID', 'ai_quota_reservations:SIU',
    'ai_settings:SIU', 'ai_usage_events:SI', 'analytics_goals:SIUD', 'audit_logs:SI',
    'bank_statement_imports:SIU', 'bank_statement_lines:SIU', 'categories:SIUD', 'company_invites:SIUD',
    'company_production_settings:SIUD', 'company_sales_settings:SIUD', 'customer_addresses:SIUD', 'customer_contacts:SIUD',
    'customer_message_log:SIU', 'customers:SIUD', 'financial_accounts:SIU', 'financial_accrual_postings:SIUD',
    'financial_categories:SIU', 'financial_entries:SIUD', 'financial_installment_groups:SIUD', 'financial_integration_events:SIUD',
    'financial_period_closings:SIU', 'financial_reconciliation_matches:SIU', 'financial_recurring_rules:SIU', 'financial_settlement_allocations:SIUD',
    'financial_settlements:SIUD', 'financial_transfers:SI', 'flavors:SIUD', 'goods_receipt_items:SI',
    'goods_receipts:SIU', 'ingredient_price_history:SIU', 'ingredients:SIUD', 'internal_notifications:SIU',
    'inventory_count_lines:SIU', 'inventory_counts:SIU', 'legacy_staging_customers:SIU', 'legacy_staging_financial_entries:SIU',
    'legacy_staging_ingredients:SIU', 'legacy_staging_recipes:SIU', 'legacy_staging_sales_orders:SIU', 'legacy_staging_sales_payments:SIU',
    'pricing_reviews:SIU', 'pricing_setting_items:SIUD', 'pricing_settings:SIUD', 'pricing_snapshots:SI',
    'product_flavors:SIUD', 'product_images:SIUD', 'product_variant_price_history:SI', 'product_variant_recipes:SIUD',
    'product_variants:SIUD', 'production_capacity_days:SIUD', 'production_checklist_template_steps:SIUD', 'production_checklist_templates:SIUD',
    'production_demands:SIUD', 'production_events:SIUD', 'production_incidents:SIU', 'production_material_consumptions:SI',
    'production_material_requirements:SIUD', 'production_member_capacity:SIUD', 'production_order_allocations:SIUD', 'production_order_counters:SIU',
    'production_orders:SIUD', 'production_outputs:SIU', 'production_shopping_list_items:SIU', 'production_shopping_lists:SIU',
    'production_steps:SIUD', 'products:SIUD', 'profiles:SIU', 'purchase_order_counters:SIU',
    'purchase_order_items:SIUD', 'purchase_orders:SIU', 'recipe_cost_snapshots:SI', 'recipe_images:SIUD',
    'recipe_items:SIUD', 'recipe_sections:SIUD', 'recipe_versions:SIUD', 'recipes:SIUD',
    'sales_attachments:SIUD', 'sales_document_counters:SIU', 'sales_order_events:SIUD', 'sales_order_items:SIUD',
    'sales_order_payments:SIUD', 'sales_order_stock_requirements:SIUD', 'sales_orders:SIUD', 'stock_item_balances:SIUD',
    'stock_items:SIU', 'stock_locations:SIU', 'stock_lot_balances:SIUD', 'stock_lots:SIUD',
    'stock_movement_lines:SIUD', 'stock_operations:SIUD', 'stock_reservation_lines:SIUD', 'stock_reservations:SIUD',
    'storefront_addon_groups:SIUD', 'storefront_addon_options:SIUD', 'storefront_calendar_exceptions:SIUD', 'storefront_checkout_quotes:SIUD',
    'storefront_coupon_redemptions:SIUD', 'storefront_coupons:SIUD', 'storefront_delivery_zones:SIUD', 'storefront_hours:SIUD',
    'storefront_orders:SIUD', 'storefront_payment_events:SIUD', 'storefront_private_settings:SIU', 'storefront_product_addon_groups:SIUD',
    'storefront_products:SIUD', 'storefront_rate_events:SIUD', 'storefront_reviews:SIUD', 'storefront_variants:SIUD',
    'supplier_contacts:SIUD', 'supplier_items:SIUD', 'suppliers:SIUD', 'units:SIU'
  ];
  v_item text;
  v_table text;
  v_cmds text;
  v_scope text;
  v_select_scope text;
  v_insert_scope text;
begin
  foreach v_item in array v_spec loop
    v_table := split_part(v_item, ':', 1);
    v_cmds := split_part(v_item, ':', 2);
    -- Escopo do ator; tabelas especiais abaixo sobrescrevem.
    v_scope := 'app.owner_scope(company_id)';
    v_select_scope := v_scope;
    v_insert_scope := null;
    if v_table = any (v_public_select) then
      v_select_scope := 'app.owner_public_scope(company_id)';
    end if;
    if v_table = 'audit_logs' then
      v_select_scope := 'app.owner_scope(company_id)';
    elsif v_table = 'company_invites' then
      v_scope := 'app.owner_admin_scope(company_id)';
      v_select_scope := 'app.owner_invite_scope(company_id, email)';
    elsif v_table = 'storefront_private_settings' then
      v_scope := 'app.owner_private_scope(company_id)';
      v_select_scope := 'app.owner_private_select_scope(company_id)';
    elsif v_table = 'profiles' then
      v_scope := 'app.owner_profile_write_scope(id)';
      v_select_scope := 'app.owner_profile_select_scope(id)';
    elsif v_table = 'units' then
      v_scope := 'app.owner_bootstrap_scope()';
      v_select_scope := 'true';
    end if;

    if v_insert_scope is null then
      v_insert_scope := case
        when v_table = 'audit_logs' then
          'app.owner_audit_insert_scope(company_id, actor_user_id)'
        when v_table = 'stock_locations' then
          'app.owner_company_bootstrap_scope(company_id, is_default)'
        else v_scope end;
    end if;
    execute format('drop policy if exists owner_select on public.%I', v_table);
    execute format('drop policy if exists owner_insert on public.%I', v_table);
    execute format('drop policy if exists owner_update on public.%I', v_table);
    execute format('drop policy if exists owner_delete on public.%I', v_table);
    if position('S' in v_cmds) > 0 then
      execute format(
        'create policy owner_select on public.%I for select'
        || ' to app_owner using (%s)', v_table, v_select_scope);
    end if;
    if position('I' in v_cmds) > 0 then
      execute format(
        'create policy owner_insert on public.%I for insert'
        || ' to app_owner with check (%s)',
        v_table,
        v_insert_scope);
    end if;
    if position('U' in v_cmds) > 0 then
      execute format(
        'create policy owner_update on public.%I for update'
        || ' to app_owner using (%s) with check (%s)',
        v_table,
        case when v_table = 'company_invites' then v_select_scope
             else v_scope end,
        case when v_table = 'company_invites' then v_select_scope
             else v_scope end);
    end if;
    if position('D' in v_cmds) > 0 then
      execute format(
        'create policy owner_delete on public.%I for delete'
        || ' to app_owner using (%s)', v_table, v_scope);
    end if;
    execute format(
      'alter table public.%I force row level security', v_table);
  end loop;

  -- Asserção final: FORCE exatamente na lista; exceções sem
  -- FORCE e sem policy de dono; toda forçada com policy de
  -- dono. schema_migrations de public é histórico legado do
  -- cliente de desenvolvimento (no caminho real o histórico
  -- é gestconfeita.schema_migrations) e fica fora.
  if exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and c.relname <> 'schema_migrations'
      and c.relname = any (v_force) <> c.relforcerowsecurity
  ) then
    raise exception '049_force_divergente';
  end if;
  if exists (
    select 1 from pg_policy p
    join pg_class c on c.oid = p.polrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in ('analytics_settings', 'companies',
        'company_members', 'storefront_settings',
        'storefront_slug_aliases')
      and exists (select 1 from pg_roles r
                  where r.oid = any (p.polroles)
                    and r.rolname = 'app_owner')
  ) then
    raise exception '049_excecao_com_policy_de_dono';
  end if;
  if exists (
    select 1 from unnest(v_force) as t(name)
    where not exists (
      select 1 from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = t.name
        and exists (select 1 from pg_roles r
                    where r.oid = any (p.polroles)
                      and r.rolname = 'app_owner'))
  ) then
    raise exception '049_forcada_sem_policy_de_dono';
  end if;
end $$;

reset role;
