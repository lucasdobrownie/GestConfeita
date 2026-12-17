-- GestConfeita · correção obrigatória da Etapa 1 · 041 —
-- ajustes incrementais da Frente 2 (código): caminhos controlados
-- que faltavam para o código não ler tabela sensível direto nem
-- perder funcionalidade operacional legítima. Não reescreve
-- 038–040; não enfraquece a matriz:
--   * log_audit: member da fila da loja audita verificar/recusar
--     comprovante, prorrogar prazo e cancelar pedido da loja
--     (ações operacionais que o código já permitia a member+,
--     idem moderar/responder avaliação da loja);
--     revisão de precificação só com liberação de custo.
--     Configuração/governança/token/moderação seguem owner/admin.
--   * cliente da loja por contato devolve também status,
--     anonimização e existência de encomenda anterior (mínimo
--     para recusar bloqueado, não reaproveitar anonimizado e
--     aplicar cupom de primeira compra sem varrer clientes).
--   * saldo por lote operacional (quantidades, sem custo) e
--     carga de produção agregada para a loja calcular
--     disponibilidade/capacidade sem ler lote/reserva/demanda
--     internos direto.
--   * finalidade do anexo para distinguir restrito de
--     inexistente sem expor metadados do comprovante.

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
      ('bloquear','production_orders'),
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
      ('desbloquear','production_orders'),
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
      ('sync', 'production_demands'),
      ('sales_stock_release', 'sales_orders'),
      ('sales_stock_reserve', 'sales_orders'),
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
           'pricing_settings',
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
           'financial_period_closings', 'financial_accounts',
           'financial_categories')
         or p_entity like 'legacy\_%'
         or (p_action, p_entity) in (
           ('anonymize', 'customers'), ('export', 'customers'),
           ('storefront_token_rotated', 'storefront_orders'),
           ('storefront_token_revoked', 'storefront_orders'),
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
      -- Financeiro puro (título/baixa/transferência/recorrência/
      -- extrato/conciliação): member só com liberação
      -- financeira, mesma regra da escrita no código (038).
      if p_entity in (
           'bank_statement_imports', 'bank_statement_lines',
           'financial_reconciliation_matches',
           'financial_recurring_rules', 'financial_transfers',
           'financial_installment_groups')
         and not app.can_write_financial(p_company_id) then
        raise exception 'auditoria_nao_permitida'
          using errcode = '42501';
      end if;
      -- Revisão de precificação: member só com liberação de
      -- custo/financeira (mesma regra da leitura no banco).
      if p_entity = 'pricing_reviews'
         and not app.can_read_costs(p_company_id) then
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

-- Cliente do checkout: campos mínimos adicionais (ver cabeçalho).
drop function if exists
  app.storefront_find_customer_by_contact(uuid, text);
create or replace function app.storefront_find_customer_by_contact(
  p_company_id uuid, p_normalized_contact text)
returns table (id uuid, name text, status text,
               anonymized_at timestamptz,
               privacy_notice_ack_at timestamptz,
               marketing_consent_at timestamptz,
               marketing_consent_source text,
               has_prior_order boolean)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_normalized_contact is null
     or char_length(p_normalized_contact) not between 8 and 20 then
    return;
  end if;
  return query
    select c.id, c.name, c.status, c.anonymized_at,
           c.privacy_notice_ack_at,
           c.marketing_consent_at, c.marketing_consent_source,
           exists (select 1 from public.sales_orders o
                   where o.company_id = c.company_id
                     and o.customer_id = c.id
                     and o.document_kind = 'encomenda'
                     and o.status <> 'cancelado'
                     and o.deleted_at is null)
    from public.customer_contacts cc
    join public.customers c
      on c.company_id = cc.company_id and c.id = cc.customer_id
     and c.deleted_at is null
    where cc.company_id = p_company_id and cc.deleted_at is null
      and cc.kind in ('whatsapp', 'telefone')
      and cc.normalized_value = p_normalized_contact
    order by cc.is_primary desc, cc.created_at
    limit 1;
end $$;
revoke all on function
  app.storefront_find_customer_by_contact(uuid, text)
  from public, anon, authenticated;
grant execute on function
  app.storefront_find_customer_by_contact(uuid, text)
  to storefront_server;

-- Saldo por lote sem custo (quantidade física/reservada).
create or replace view public.stock_lot_balances_operational
with (security_barrier = true) as
  select company_id, lot_id, stock_item_id, location_id,
         qty_on_hand, qty_reserved, updated_at
  from public.stock_lot_balances
  where app.is_company_member(company_id);
revoke all on public.stock_lot_balances_operational
  from public, anon;
grant select on public.stock_lot_balances_operational
  to authenticated, storefront_server;
-- A loja não lê mais a tabela base de saldo por lote.
revoke select on public.stock_lot_balances from storefront_server;
drop policy if exists stock_lot_balances_storefront_server
  on public.stock_lot_balances;

-- Carga de produção do dia planejado, agregada (sem expor
-- ordens/demandas internas à loja): mesma conta do checkout —
-- ordens abertas + parcela não alocada das demandas + pedidos
-- da loja aguardando sinal dentro do prazo.
create or replace function app.storefront_production_load(
  p_company_id uuid, p_planned_date date, p_now timestamptz)
returns numeric
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_load numeric;
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_company_member(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select
    coalesce((select sum(estimated_active_minutes)
      from public.production_orders
      where company_id = p_company_id
        and planned_date = p_planned_date
        and status in ('planejada','aguardando_material',
          'pronta_para_iniciar','em_andamento','pausada',
          'bloqueada')), 0)
    + coalesce((select sum(ceil(estimated_active_minutes
          * (qty_required - qty_allocated) / qty_required))
        from public.production_demands
        where company_id = p_company_id and is_current
          and planned_date = p_planned_date
          and status in ('pendente','planejada','em_producao',
            'parcialmente_concluida','bloqueada')
          and qty_allocated < qty_required), 0)
    + coalesce((select sum(so.estimated_production_minutes)
        from public.storefront_orders so
        join public.sales_orders o
          on o.company_id = so.company_id
         and o.id = so.sales_order_id
        where so.company_id = p_company_id
          and so.production_planned_date = p_planned_date
          and o.status = 'aguardando_sinal'
          and so.deposit_deadline_at > p_now), 0)
  into v_load;
  return coalesce(v_load, 0);
end $$;
revoke all on function
  app.storefront_production_load(uuid, date, timestamptz)
  from public, anon;
grant execute on function
  app.storefront_production_load(uuid, date, timestamptz)
  to authenticated, storefront_server;

-- Finalidade do anexo (só isso) para membro da empresa
-- distinguir anexo restrito de inexistente sem ler metadados.
create or replace function app.sales_attachment_purpose(
  p_company_id uuid, p_attachment_id uuid)
returns text
language sql stable security definer
set search_path = public, pg_temp as $$
  select case
    when coalesce(current_setting('role', true), '')
           = 'authenticated'
     and app.actor_role(p_company_id) is not null
    then (select a.purpose from public.sales_attachments a
          where a.company_id = p_company_id
            and a.id = p_attachment_id
            and a.deleted_at is null)
    end
$$;
revoke all on function
  app.sales_attachment_purpose(uuid, uuid)
  from public, anon, storefront_server;
grant execute on function
  app.sales_attachment_purpose(uuid, uuid) to authenticated;

-- Evento de integração do pagamento: a origem exclusiva é o
-- pagamento (check da 024), que a matriz da 038 não listou como
-- vínculo operacional — member que registra pagamento da
-- encomenda precisa gravar/ler esse evento vinculado.
drop policy if exists financial_integration_events_matrix_select
  on public.financial_integration_events;
create policy financial_integration_events_matrix_select
  on public.financial_integration_events
  as restrictive for select to authenticated
  using (app.can_read_financial(company_id)
    or (app.is_writer(company_id) and (
      sales_order_id is not null
      or sales_order_payment_id is not null
      or purchase_order_id is not null
      or goods_receipt_id is not null
      or stock_operation_id is not null
      or production_order_id is not null)));
drop policy if exists financial_integration_events_matrix_write
  on public.financial_integration_events;
create policy financial_integration_events_matrix_write
  on public.financial_integration_events
  as restrictive for all to authenticated
  using (app.can_write_financial(company_id)
    or (app.is_writer(company_id) and (
      sales_order_id is not null
      or sales_order_payment_id is not null
      or purchase_order_id is not null
      or goods_receipt_id is not null
      or stock_operation_id is not null
      or production_order_id is not null)))
  with check (app.can_write_financial(company_id)
    or (app.is_writer(company_id) and (
      sales_order_id is not null
      or sales_order_payment_id is not null
      or purchase_order_id is not null
      or goods_receipt_id is not null
      or stock_operation_id is not null
      or production_order_id is not null)));

-- Notificação interna gerada pela loja: insert-only da 038 não
-- sustenta o upsert deduplicado (exige leitura/update). Função
-- controlada escopada: só pedido originado na loja da própria
-- empresa e tipos da fila da loja.
create or replace function app.storefront_notify(
  p_company uuid, p_type text, p_sales_order uuid,
  p_customer uuid, p_title text, p_body text,
  p_due_at timestamptz, p_dedup_key text)
returns void language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if app.current_storefront_company() is distinct from p_company
     or p_type not in ('loja_pedido_novo','sinal_pendente',
       'loja_comprovante_pendente','loja_sinal_expirado',
       'loja_pedido_cancelado','reembolso_pendente',
       'loja_avaliacao_pendente') then
    raise exception 'notificacao_loja_invalida'
      using errcode = '42501';
  end if;
  if p_sales_order is not null and not exists (
    select 1 from public.sales_orders o
    where o.company_id = p_company and o.id = p_sales_order
      and o.origin = 'loja') then
    raise exception 'notificacao_loja_invalida'
      using errcode = '42501';
  end if;
  insert into public.internal_notifications(
    company_id, type, sales_order_id, customer_id, title, body,
    due_at, dedup_key)
  values (p_company, p_type, p_sales_order, p_customer, p_title,
    p_body, p_due_at, p_dedup_key)
  on conflict (company_id, dedup_key) do update set
    type = excluded.type,
    sales_order_id = excluded.sales_order_id,
    customer_id = excluded.customer_id,
    title = excluded.title,
    body = excluded.body,
    due_at = excluded.due_at,
    resolved_at = null,
    read_at = case when
        public.internal_notifications.resolved_at is not null
        or public.internal_notifications.body is distinct from
          excluded.body
      then null::timestamptz
      else public.internal_notifications.read_at end,
    read_by = case when
        public.internal_notifications.resolved_at is not null
        or public.internal_notifications.body is distinct from
          excluded.body
      then null::uuid
      else public.internal_notifications.read_by end;
end $$;
revoke all on function app.storefront_notify(
  uuid, text, uuid, uuid, text, text, timestamptz, text)
  from public, anon, authenticated;
grant execute on function app.storefront_notify(
  uuid, text, uuid, uuid, text, text, timestamptz, text)
  to storefront_server;

create or replace function app.storefront_resolve_notifications(
  p_company uuid, p_sales_order uuid, p_types text[])
returns void language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if app.current_storefront_company() is distinct from p_company
     or not exists (
       select 1 from public.sales_orders o
       where o.company_id = p_company and o.id = p_sales_order
         and o.origin = 'loja') then
    raise exception 'notificacao_loja_invalida'
      using errcode = '42501';
  end if;
  update public.internal_notifications
     set resolved_at = now()
   where company_id = p_company
     and sales_order_id = p_sales_order
     and type = any(p_types)
     and type in ('loja_pedido_novo','sinal_pendente',
       'loja_comprovante_pendente','loja_sinal_expirado',
       'loja_pedido_cancelado','reembolso_pendente',
       'loja_avaliacao_pendente')
     and resolved_at is null;
end $$;
revoke all on function app.storefront_resolve_notifications(
  uuid, uuid, text[]) from public, anon, authenticated;
grant execute on function app.storefront_resolve_notifications(
  uuid, uuid, text[]) to storefront_server;

-- Snapshot de precificação carrega custo/margem: a 038 fechou a
-- leitura, mas o insert direto de member sem liberação seguia
-- aberto. Escrita só de quem lê custo (owner/admin ou member
-- liberado); revisão só é resolvida por quem lê custo.
drop policy if exists pricing_snapshots_matrix_insert
  on public.pricing_snapshots;
create policy pricing_snapshots_matrix_insert
  on public.pricing_snapshots
  as restrictive for insert to authenticated
  with check (app.can_read_costs(company_id));
drop policy if exists pricing_reviews_matrix_update
  on public.pricing_reviews;
create policy pricing_reviews_matrix_update
  on public.pricing_reviews
  as restrictive for update to authenticated
  using (app.can_read_costs(company_id))
  with check (app.can_read_costs(company_id));
