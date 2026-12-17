-- GestConfeita · correção obrigatória da Etapa 1 · 039 —
-- auditoria fechada e validações positivas de ator/papel nas
-- funções chamáveis (sem denylist fail-open). Decisão
-- arquitetural e limites de GUC: ver cabeçalho da 038.

-- Ator interno de bootstrap/migração: sem papel da aplicação
-- assumido E sessão do dono/superusuário. Papel futuro
-- desconhecido não passa (fail-closed), ao contrário da
-- denylist anterior ('authenticated','storefront_server').
create or replace function app.is_internal_bootstrap()
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(current_setting('role', true), 'none')
           not in ('authenticated', 'storefront_server', 'anon')
     and exists (select 1 from pg_roles r
                 where r.rolname = session_user
                   and (r.rolsuper
                        or r.rolname in ('postgres',
                                         'supabase_admin')))
$$;
revoke all on function app.is_internal_bootstrap()
  from public, anon, authenticated, storefront_server;

-- ------------------------------------------------ auditoria (D)
-- log_audit: allowlist de pares (ação, entidade) levantada do
-- código (lib/repositories/**, chamadas audit() e expansões das
-- ações dinâmicas de venda/pagamento/produção/inventário/compra);
-- viewer nunca; loja só pares do checkout; member só pares
-- operacionais (configuração/governança é owner/admin, financeiro
-- manual é quem escreve financeiro); summary objeto ≤16KiB;
-- volume por empresa/ator limitado. INSERT direto continua
-- revogado (035). Resumo dentro do par ainda é conteúdo do
-- servidor: a allowlist fecha forma/ator, não prova o fato.
create or replace function app.log_audit(
  p_company_id uuid, p_action text, p_entity text,
  p_entity_id uuid, p_summary jsonb)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_summary jsonb := coalesce(p_summary, '{}'::jsonb);
  v_id uuid;
  v_recent int;
begin
  if p_company_id is null
     or p_action is null or p_entity is null
     or jsonb_typeof(v_summary) <> 'object'
     or pg_column_size(v_summary) > 16384
     or not exists (
       select 1 from (values
      ('activate','pricing_settings'),
      ('allocate_advance','financial_settlements'),
      ('anonymize','customers'),
      ('apply','ai_drafts'),
      ('apply_price','product_variants'),
      ('approve','ai_drafts'),
      ('aprovar','sales_orders'),
      ('aprovar_inventory_count','inventory_counts'),
      ('cancel','financial_entries'),
      ('cancel_purchase_order','purchase_orders'),
      ('cancelar','production_orders'),
      ('cancelar','sales_orders'),
      ('cancelar_inventory_count','inventory_counts'),
      ('clone','pricing_settings'),
      ('concluir','production_orders'),
      ('concluir_parcial','production_orders'),
      ('confirmar','sales_orders'),
      ('confirmar_purchase_order','purchase_orders'),
      ('count_inventory_lines','inventory_counts'),
      ('create','ai_drafts'),
      ('create','ai_settings'),
      ('create','analytics_goals'),
      ('create','analytics_settings'),
      ('create','categories'),
      ('create','company_sales_settings'),
      ('create','customers'),
      ('create','financial_accounts'),
      ('create','financial_categories'),
      ('create','financial_entries'),
      ('create','financial_recurring_rules'),
      ('create','financial_settlements'),
      ('create','financial_transfers'),
      ('create','ingredients'),
      ('create','pricing_settings'),
      ('create','pricing_snapshots'),
      ('create','product_images'),
      ('create','production_checklist_templates'),
      ('create','production_incidents'),
      ('create','production_orders'),
      ('create','products'),
      ('create','recipe_cost_snapshots'),
      ('create','recipe_images'),
      ('create','recipes'),
      ('create','sales_attachments'),
      ('create','sales_orders'),
      ('create','storefront_addon_groups'),
      ('create','storefront_addon_options'),
      ('create','storefront_calendar_exceptions'),
      ('create','storefront_coupons'),
      ('create','storefront_delivery_zones'),
      ('create','storefront_hours'),
      ('create','storefront_settings'),
      ('create','supplier_items'),
      ('create','suppliers'),
      ('create_goods_receipt','goods_receipts'),
      ('create_inventory_count','inventory_counts'),
      ('create_purchase_order','purchase_orders'),
      ('deactivate','analytics_goals'),
      ('delete','ai_conversations'),
      ('delete','categories'),
      ('delete','customers'),
      ('delete','ingredients'),
      ('delete','product_variant_recipes'),
      ('delete','production_capacity_days'),
      ('delete','production_checklist_templates'),
      ('delete','production_member_capacity'),
      ('delete','products'),
      ('delete','recipes'),
      ('delete','sales_attachments'),
      ('delete','sales_orders'),
      ('delete','storefront_calendar_exceptions'),
      ('delete','storefront_coupons'),
      ('delete','storefront_delivery_zones'),
      ('delete','storefront_hours'),
      ('delete','supplier_items'),
      ('delete','suppliers'),
      ('desagrupar','production_orders'),
      ('discard','ai_drafts'),
      ('discard_review','pricing_reviews'),
      ('disposition','production_orders'),
      ('duplicate','sales_orders'),
      ('emitir','sales_orders'),
      ('entregar','sales_orders'),
      ('enviar_purchase_order','purchase_orders'),
      ('enviar_revisao_inventory_count','inventory_counts'),
      ('etapa_atribuir','production_steps'),
      ('etapa_bloquear','production_steps'),
      ('etapa_cancelar','production_steps'),
      ('etapa_concluir','production_steps'),
      ('etapa_desbloquear','production_steps'),
      ('etapa_ignorar','production_steps'),
      ('etapa_iniciar','production_steps'),
      ('etapa_pausar','production_steps'),
      ('etapa_retomar','production_steps'),
      ('expirar','sales_orders'),
      ('export','customers'),
      ('finance_backfill','financial_integration_events'),
      ('finance_goods_receipt','financial_integration_events'),
      ('finance_goods_receipt_reversed','financial_integration_events'),
      ('finance_order_cancelled','financial_integration_events'),
      ('finance_order_confirmed','financial_integration_events'),
      ('finance_order_delivered','financial_integration_events'),
      ('finance_payment_credito','financial_integration_events'),
      ('finance_payment_estorno','financial_integration_events'),
      ('finance_payment_parcial','financial_integration_events'),
      ('finance_payment_reembolso','financial_integration_events'),
      ('finance_payment_retencao','financial_integration_events'),
      ('finance_payment_saldo','financial_integration_events'),
      ('finance_payment_sinal','financial_integration_events'),
      ('finance_period_close','financial_period_closings'),
      ('finance_period_correction','financial_settlements'),
      ('finance_period_reopen','financial_period_closings'),
      ('finance_production_loss','financial_integration_events'),
      ('finance_stock_loss','financial_integration_events'),
      ('iniciar','production_orders'),
      ('iniciar_inventory_count','inventory_counts'),
      ('iniciar_producao','sales_orders'),
      ('installments_create','financial_installment_groups'),
      ('installments_renegotiate','financial_installment_groups'),
      ('inventory_count_movement_block','inventory_counts'),
      ('legacy_finance_migrate','legacy_staging_financial_entries'),
      ('legacy_finance_staging_load','legacy_staging_financial_entries'),
      ('load_legacy_sales_staging','legacy_staging_sales_orders'),
      ('manual_price','product_variants'),
      ('migrate_legacy_customer','legacy_staging_customers'),
      ('migrate_legacy_order','legacy_staging_sales_orders'),
      ('migrate_legacy_payment','legacy_staging_sales_payments'),
      ('migrate_legacy_stock','legacy_staging_ingredients'),
      ('pausar','production_orders'),
      ('payment_credito','sales_order_payments'),
      ('payment_estorno','sales_order_payments'),
      ('payment_parcial','sales_order_payments'),
      ('payment_reembolso','sales_order_payments'),
      ('payment_retencao','sales_order_payments'),
      ('payment_saldo','sales_order_payments'),
      ('payment_sinal','sales_order_payments'),
      ('post_inventory_count','inventory_counts'),
      ('prepare','customer_message_log'),
      ('production.material_reversed','production_order'),
      ('production.output_reversed','production_order'),
      ('production.reservation_completed','production_order'),
      ('production.shopping_list_converted','production_shopping_list'),
      ('production.shopping_list_created','production_shopping_list'),
      ('production.shopping_list_discarded','production_shopping_list'),
      ('pronto','sales_orders'),
      ('publish','recipes'),
      ('publish','storefront_products'),
      ('publish','storefront_variants'),
      ('read_all','internal_notifications'),
      ('reconcile_match','financial_reconciliation_matches'),
      ('reconcile_undo','financial_reconciliation_matches'),
      ('recusar','sales_orders'),
      ('resolve','production_incidents'),
      ('resolve_review','pricing_reviews'),
      ('retomar','production_orders'),
      ('reverse','financial_settlements'),
      ('reverse','financial_transfers'),
      ('reverse_goods_receipt','goods_receipts'),
      ('revisar','sales_orders'),
      ('sales_stock_deduct','sales_orders'),
      ('sales_stock_release','sales_orders'),
      ('sales_stock_reserve','sales_orders'),
      ('statement_import','bank_statement_imports'),
      ('statement_line_generate_entry','bank_statement_lines'),
      ('statement_line_ignore','bank_statement_lines'),
      ('statement_line_unignore','bank_statement_lines'),
      ('storefront_checkout','sales_orders'),
      ('storefront_deadline_extended','storefront_orders'),
      ('storefront_logo_removed','storefront_settings'),
      ('storefront_logo_uploaded','storefront_settings'),
      ('storefront_order_cancelled','storefront_orders'),
      ('storefront_order_cancelled_internal','storefront_orders'),
      ('storefront_order_expired','storefront_orders'),
      ('storefront_payment_declared','storefront_orders'),
      ('storefront_payment_verified','storefront_orders'),
      ('storefront_proof_rejected','storefront_orders'),
      ('storefront_proof_uploaded','storefront_orders'),
      ('storefront_review_moderated','storefront_reviews'),
      ('storefront_review_received','storefront_reviews'),
      ('storefront_review_replied','storefront_reviews'),
      ('storefront_token_revoked','storefront_orders'),
      ('storefront_token_rotated','storefront_orders'),
      ('sync','production_demands'),
      ('update','ai_drafts'),
      ('update','ai_settings'),
      ('update','analytics_goals'),
      ('update','analytics_settings'),
      ('update','categories'),
      ('update','company_production_settings'),
      ('update','company_sales_settings'),
      ('update','customer_message_log'),
      ('update','customers'),
      ('update','financial_accounts'),
      ('update','financial_categories'),
      ('update','financial_entries'),
      ('update','financial_recurring_rules'),
      ('update','ingredients'),
      ('update','pricing_settings'),
      ('update','product_variants'),
      ('update','production_checklist_templates'),
      ('update','production_demands'),
      ('update','production_orders'),
      ('update','products'),
      ('update','recipes'),
      ('update','sales_orders'),
      ('update','storefront_addon_groups'),
      ('update','storefront_addon_options'),
      ('update','storefront_calendar_exceptions'),
      ('update','storefront_coupons'),
      ('update','storefront_delivery_zones'),
      ('update','storefront_hours'),
      ('update','storefront_product_addon_groups'),
      ('update','storefront_products'),
      ('update','storefront_settings'),
      ('update','storefront_variants'),
      ('update','supplier_items'),
      ('update','suppliers'),
      ('update_purchase_order','purchase_orders'),
      ('update_stock_policy','stock_items'),
      ('upsert','product_variant_recipes'),
      ('upsert','production_capacity_days'),
      ('upsert','production_member_capacity'),
      ('voltar_contagem_inventory_count','inventory_counts')
       ) as a(action, entity)
       where a.action = p_action and a.entity = p_entity) then
    raise exception 'auditoria_invalida' using errcode = '23514';
  end if;

  if app.is_storefront_server() then
    if not app.is_storefront_for(p_company_id) then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    if (p_action, p_entity) not in (
      ('storefront_checkout', 'sales_orders'),
      ('storefront_payment_declared', 'storefront_orders'),
      ('storefront_proof_uploaded', 'storefront_orders'),
      ('storefront_order_expired', 'storefront_orders'),
      ('storefront_order_cancelled', 'storefront_orders'),
      ('storefront_review_received', 'storefront_reviews'),
      ('finance_order_confirmed', 'financial_integration_events'),
      ('finance_order_cancelled', 'financial_integration_events'),
      ('finance_order_delivered', 'financial_integration_events'),
      ('finance_payment_sinal', 'financial_integration_events'),
      ('finance_payment_saldo', 'financial_integration_events'),
      ('finance_payment_parcial', 'financial_integration_events'),
      ('payment_sinal', 'sales_order_payments'),
      ('payment_saldo', 'sales_order_payments'),
      ('payment_parcial', 'sales_order_payments'),
      ('create', 'sales_orders'),
      ('confirmar', 'sales_orders'),
      ('cancelar', 'sales_orders')) then
      raise exception 'auditoria_nao_permitida'
        using errcode = '42501';
    end if;
    v_actor := null;
    v_summary := v_summary
      || jsonb_build_object('actorKind', 'loja');
  elsif coalesce(current_setting('role', true), '')
          = 'authenticated' then
    v_actor := app.current_user_id();
    v_role := app.actor_role(p_company_id);
    if v_actor is null or v_role is null or v_role = 'viewer' then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    if v_role = 'member' then
      if p_entity in (
           'pricing_settings', 'pricing_reviews',
           'analytics_settings', 'analytics_goals', 'ai_settings',
           'storefront_settings', 'storefront_hours',
           'storefront_calendar_exceptions',
           'storefront_delivery_zones', 'storefront_products',
           'storefront_variants', 'storefront_addon_groups',
           'storefront_addon_options',
           'storefront_product_addon_groups', 'storefront_coupons',
           'company_production_settings',
           'production_capacity_days', 'production_member_capacity',
           'production_checklist_templates',
           'bank_statement_imports', 'bank_statement_lines',
           'financial_reconciliation_matches',
           'financial_period_closings', 'financial_accounts',
           'financial_categories', 'financial_recurring_rules',
           'financial_transfers', 'financial_installment_groups')
         or p_entity like 'legacy\_%'
         or (p_action, p_entity) in (
           ('anonymize', 'customers'), ('export', 'customers'),
           ('storefront_payment_verified', 'storefront_orders'),
           ('storefront_proof_rejected', 'storefront_orders'),
           ('storefront_deadline_extended', 'storefront_orders'),
           ('storefront_order_cancelled_internal',
            'storefront_orders'),
           ('storefront_token_rotated', 'storefront_orders'),
           ('storefront_token_revoked', 'storefront_orders'),
           ('storefront_review_moderated', 'storefront_reviews'),
           ('storefront_review_replied', 'storefront_reviews'),
           ('finance_backfill', 'financial_integration_events')) then
        raise exception 'auditoria_nao_permitida'
          using errcode = '42501';
      end if;
      if (p_action, p_entity) in (
           ('create', 'financial_entries'),
           ('update', 'financial_entries'),
           ('cancel', 'financial_entries'),
           ('create', 'financial_settlements'),
           ('reverse', 'financial_settlements'),
           ('allocate_advance', 'financial_settlements'),
           ('finance_period_correction',
            'financial_settlements'))
         and not app.can_write_financial(p_company_id) then
        raise exception 'auditoria_nao_permitida'
          using errcode = '42501';
      end if;
    end if;
  else
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;

  -- Volume: teto por minuto da empresa e do ator (loja conta
  -- como ator nulo da empresa). Checkout legítimo grava poucos
  -- registros por transação; rajada forjada bate no teto.
  select count(*) into v_recent
  from public.audit_logs l
  where l.company_id = p_company_id
    and l.created_at > now() - interval '1 minute'
    and l.actor_user_id is not distinct from v_actor;
  if v_recent >= 300 then
    raise exception 'auditoria_volume_excedido'
      using errcode = '54000';
  end if;
  select count(*) into v_recent
  from public.audit_logs l
  where l.company_id = p_company_id
    and l.created_at > now() - interval '1 minute';
  if v_recent >= 1200 then
    raise exception 'auditoria_volume_excedido'
      using errcode = '54000';
  end if;

  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id, v_actor, p_action, p_entity,
          p_entity_id, v_summary)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function
  app.log_audit(uuid, text, text, uuid, jsonb) from public, anon;
grant execute on function
  app.log_audit(uuid, text, text, uuid, jsonb)
  to authenticated, storefront_server;
revoke insert, update, delete on public.audit_logs
  from authenticated, anon, storefront_server, public;

-- -------------------------------- ensure_financial_* (E)
-- Viewer não semeia financeiro: só quem escreve (member+ da
-- empresa) ou a loja escopada (integração do checkout).
alter function app.ensure_financial_system_categories(uuid)
  rename to ensure_financial_system_categories_internal;
alter function app.ensure_financial_integration_account(uuid)
  rename to ensure_financial_integration_account_internal;
revoke all on function
  app.ensure_financial_system_categories_internal(uuid),
  app.ensure_financial_integration_account_internal(uuid)
  from public, anon, authenticated, storefront_server;

create or replace function app.ensure_financial_system_categories(
  p_company_id uuid)
returns void
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  perform app.ensure_financial_system_categories_internal(
    p_company_id);
end $$;

create or replace function app.ensure_financial_integration_account(
  p_company_id uuid)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return app.ensure_financial_integration_account_internal(
    p_company_id);
end $$;
revoke all on function
  app.ensure_financial_system_categories(uuid),
  app.ensure_financial_integration_account(uuid)
  from public, anon;
grant execute on function
  app.ensure_financial_system_categories(uuid),
  app.ensure_financial_integration_account(uuid)
  to authenticated, storefront_server;

-- ------------------------------------------------ oráculos (E)
-- Antes respondiam sobre qualquer empresa. Agora: ator positivo
-- da própria empresa (ou bootstrap interno, caminho dos triggers
-- de semeadura). Triggers financeiros chamam com o ator da
-- escrita (member/loja da empresa) e continuam passando.
create or replace function app.company_timezone(p_company_id uuid)
returns text
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_internal_bootstrap()
          or app.is_storefront_for(p_company_id)
          or app.actor_role(p_company_id) is not null) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return coalesce(
    (select s.timezone
       from public.company_sales_settings s
      where s.company_id = p_company_id
        and exists (select 1 from pg_timezone_names z
                     where z.name = s.timezone)),
    'America/Recife');
end $$;

create or replace function app.financial_period_locked(
  p_company_id uuid, p_date date)
returns boolean
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_internal_bootstrap()
          or app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return exists (
    select 1 from public.financial_period_closings c
    where c.company_id = p_company_id and c.status = 'fechado'
      and p_date between c.period_start and c.period_end);
end $$;

create or replace function app.financial_category_compatible(
  p_company_id uuid, p_category_id uuid, p_kinds text[])
returns void
language plpgsql security definer
set search_path = public, pg_temp as $$
declare cat record;
begin
  if not (app.is_internal_bootstrap()
          or app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_category_id is null then return; end if;
  select kind, is_active into cat from public.financial_categories
    where company_id = p_company_id and id = p_category_id;
  if cat is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if not cat.is_active then
    raise exception 'categoria_inativa' using errcode = '23514';
  end if;
  if not (cat.kind = any(p_kinds)) then
    raise exception 'categoria_incompativel' using errcode = '23514';
  end if;
end $$;
revoke all on function app.company_timezone(uuid),
  app.financial_period_locked(uuid, date),
  app.financial_category_compatible(uuid, uuid, text[])
  from public, anon;
grant execute on function app.company_timezone(uuid),
  app.financial_period_locked(uuid, date),
  app.financial_category_compatible(uuid, uuid, text[])
  to authenticated, storefront_server;

-- ---------------------------------------------------- ai_notify
-- Alerta de sistema com conteúdo fixo e dedup fechado: ator
-- positivo é membro da empresa (inclusive viewer que disparou a
-- chamada do assistente); loja e não-membro, nunca.
alter function app.ai_notify(uuid, text, text)
  rename to ai_notify_internal;
revoke all on function app.ai_notify_internal(uuid, text, text)
  from public, anon, authenticated, storefront_server;
create or replace function app.ai_notify(
  p_company_id uuid, p_type text, p_dedup_key text)
returns void
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if app.actor_role(p_company_id) is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  perform app.ai_notify_internal(p_company_id, p_type, p_dedup_key);
end $$;
revoke all on function app.ai_notify(uuid, text, text)
  from public, anon, storefront_server;
grant execute on function app.ai_notify(uuid, text, text)
  to authenticated;

-- Funções de estoque chamáveis só por membro interno (loja não
-- tem EXECUTE; GUC forjado não cria ator): wrapper positivo.
alter function app.set_stock_lot_status(uuid, uuid, text, text)
  rename to set_stock_lot_status_internal;
alter function app.rebuild_stock_balances(uuid)
  rename to rebuild_stock_balances_internal;
alter function app.link_stock_lot_receipt_item(uuid, uuid, uuid)
  rename to link_stock_lot_receipt_item_internal;
revoke all on function
  app.set_stock_lot_status_internal(uuid, uuid, text, text),
  app.rebuild_stock_balances_internal(uuid),
  app.link_stock_lot_receipt_item_internal(uuid, uuid, uuid)
  from public, anon, authenticated, storefront_server;

create or replace function app.set_stock_lot_status(
  p_company_id uuid, p_lot_id uuid, p_status text, p_reason text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return app.set_stock_lot_status_internal(
    p_company_id, p_lot_id, p_status, p_reason);
end $$;
create or replace function app.rebuild_stock_balances(
  p_company_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_company_admin(p_company_id) then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  return app.rebuild_stock_balances_internal(p_company_id);
end $$;
create or replace function app.link_stock_lot_receipt_item(
  p_company_id uuid, p_lot_id uuid, p_receipt_item_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return app.link_stock_lot_receipt_item_internal(
    p_company_id, p_lot_id, p_receipt_item_id);
end $$;
revoke all on function
  app.set_stock_lot_status(uuid, uuid, text, text),
  app.rebuild_stock_balances(uuid),
  app.link_stock_lot_receipt_item(uuid, uuid, uuid)
  from public, anon, storefront_server;
grant execute on function
  app.set_stock_lot_status(uuid, uuid, text, text),
  app.rebuild_stock_balances(uuid),
  app.link_stock_lot_receipt_item(uuid, uuid, uuid)
  to authenticated;

-- ------------------------------------------- guardas da 035 (E)
-- Bootstrap só interno (dono/superusuário sem papel da aplicação);
-- papel desconhecido/loja/anon não passa pela guarda.
create or replace function app.guard_company_member_write()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_actor_role text;
  v_company uuid := coalesce(new.company_id, old.company_id);
  v_owners int;
begin
  if app.is_internal_bootstrap() then
    return coalesce(new, old);
  end if;
  if coalesce(current_setting('role', true), 'none')
       <> 'authenticated' then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:membros:' || v_company::text, 0));
  select m.role into v_actor_role
    from public.company_members m
   where m.company_id = v_company and m.user_id = v_actor;
  if v_actor_role is null
     or v_actor_role not in ('owner', 'admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.role in ('owner', 'admin')
       and v_actor_role <> 'owner' then
      raise exception 'somente_proprietario_concede_papel'
        using errcode = '42501';
    end if;
    insert into public.audit_logs(
      company_id, actor_user_id, action, entity, entity_id, summary)
    values (v_company, v_actor, 'member_created',
            'company_members', new.user_id,
            jsonb_build_object('targetUserId', new.user_id,
                               'role', new.role));
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id
       or new.user_id is distinct from old.user_id then
      raise exception 'membro_imutavel' using errcode = '23514';
    end if;
    if v_actor_role = 'admin'
       and (old.role not in ('member', 'viewer')
            or new.role not in ('member', 'viewer')) then
      raise exception 'somente_proprietario_concede_papel'
        using errcode = '42501';
    end if;
    if old.role = 'owner' and new.role <> 'owner' then
      select count(*) into v_owners
        from public.company_members m
       where m.company_id = v_company and m.role = 'owner';
      if v_owners <= 1 then
        raise exception 'ultimo_proprietario' using errcode = '23514';
      end if;
    end if;
    if new.role is distinct from old.role then
      insert into public.audit_logs(
        company_id, actor_user_id, action, entity, entity_id,
        summary)
      values (v_company, v_actor, 'member_role_changed',
              'company_members', new.user_id,
              jsonb_build_object('targetUserId', new.user_id,
                                 'from', old.role, 'to', new.role));
    end if;
    return new;
  end if;
  if v_actor_role = 'admin'
     and old.role not in ('member', 'viewer') then
    raise exception 'somente_proprietario_remove_papel'
      using errcode = '42501';
  end if;
  if old.role = 'owner' then
    select count(*) into v_owners
      from public.company_members m
     where m.company_id = v_company and m.role = 'owner';
    if v_owners <= 1 then
      raise exception 'ultimo_proprietario' using errcode = '23514';
    end if;
  end if;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, v_actor, 'member_removed',
          'company_members', old.user_id,
          jsonb_build_object('targetUserId', old.user_id,
                             'role', old.role));
  return old;
end $$;

create or replace function app.guard_company_update()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_actor_role text;
  v_changed text[] := array[]::text[];
begin
  if app.is_internal_bootstrap() then
    return new;
  end if;
  if coalesce(current_setting('role', true), 'none')
       <> 'authenticated' then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  select m.role into v_actor_role
    from public.company_members m
   where m.company_id = old.id and m.user_id = v_actor;
  if v_actor_role is null
     or v_actor_role not in ('owner', 'admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  if new.id is distinct from old.id
     or new.created_at is distinct from old.created_at then
    raise exception 'empresa_imutavel' using errcode = '23514';
  end if;
  if v_actor_role <> 'owner' and (
       new.status is distinct from old.status
       or new.slug is distinct from old.slug
       or new.deleted_at is distinct from old.deleted_at) then
    raise exception 'somente_proprietario_altera_empresa'
      using errcode = '42501';
  end if;
  if new.name is distinct from old.name then
    v_changed := array_append(v_changed, 'name');
  end if;
  if new.slug is distinct from old.slug then
    v_changed := array_append(v_changed, 'slug');
  end if;
  if new.status is distinct from old.status then
    v_changed := array_append(v_changed, 'status');
  end if;
  if new.deleted_at is distinct from old.deleted_at then
    v_changed := array_append(v_changed, 'deleted_at');
  end if;
  if cardinality(v_changed) > 0 then
    insert into public.audit_logs(
      company_id, actor_user_id, action, entity, entity_id, summary)
    values (old.id, v_actor, 'company_updated', 'companies',
            old.id,
            jsonb_build_object(
              'changed', to_jsonb(v_changed),
              'name', new.name, 'slug', new.slug,
              'status', new.status));
  end if;
  return new;
end $$;

create or replace function app.guard_document_counter()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if app.is_internal_bootstrap() then
    return coalesce(new, old);
  end if;
  if coalesce(current_setting('role', true), 'none')
       not in ('authenticated', 'storefront_server') then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    if new.next_number <> 2 then
      raise exception 'contador_invalido' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.next_number <> old.next_number + 1 then
    raise exception 'contador_invalido' using errcode = '23514';
  end if;
  return new;
end $$;

create or replace function app.guard_storefront_order_counters()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if app.is_internal_bootstrap() then
    return new;
  end if;
  if coalesce(current_setting('role', true), 'none')
       not in ('authenticated', 'storefront_server') then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  if new.declaration_count is distinct from old.declaration_count
     and not (app.is_storefront_for(old.company_id)
              and new.declaration_count
                    = old.declaration_count + 1) then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  if new.proof_upload_count is distinct from old.proof_upload_count
     and not (app.is_storefront_for(old.company_id)
              and new.proof_upload_count
                    = old.proof_upload_count + 1) then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function app.guard_company_member_write(),
  app.guard_company_update(), app.guard_document_counter(),
  app.guard_storefront_order_counters()
  from public, anon, authenticated, storefront_server;
