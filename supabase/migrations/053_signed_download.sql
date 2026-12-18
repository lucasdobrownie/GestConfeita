-- GestConfeita · Etapa 3, subetapa 3.5 (plano S14–S16) —
-- download por URL assinada curta: auditoria de emissão e
-- política anon estreita da vitrine.
--
-- 1. app.log_audit ganha os pares de emissão de download
--    (product_images, recipe_images, sales_attachments);
--    viewer só audita download de foto operacional — a
--    leitura que a matriz já permite. Todo o resto da
--    função é idêntico à 047 (allowlist, entity_id,
--    denylist de summary, ator derivado, teto de volume).
--    Summary de emissão nunca leva URL nem caminho (a
--    denylist já remove storagepath/token).
--
-- 2. Vitrine pública não tem sessão para assinar no bucket
--    privado. Sem política anon, assinar como anon é
--    negado e a foto publicada não sai do provedor (mesma
--    parede do comprovante da loja na 3.4, aqui só leitura
--    de conteúdo já público). Política estreita: SELECT
--    anon só do objeto que é foto de produto com variação
--    publicada/válida de loja ligada — mesmo predicado de
--    app.public_storefront_image. Despublicar/desligar
--    corta a política na hora. Não alcança receita, anexo,
--    quarentena nem foto não publicada; listagem devolve
--    só o que já está na vitrine. Helper booleano definer
--    é a única função nova executável por anon, além de
--    owner_public_scope (049). Gate de catálogo como na
--    051: schema storage divergente aborta; ausente
--    (dev/test) é no-op declarado. Migrations anteriores
--    intactas; head 53.

set role app_owner;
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
  v_key text;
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
      ('download','product_images'),
      ('download','recipe_images'),
      ('download','sales_attachments'),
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

  -- 2.8/A4: entity_id obrigatório, salvo exceções legítimas
  -- atuais do código (sem entidade única: ler todas as
  -- notificações, sync de demandas, configurações do assistente
  -- ainda sem linha). Existência NÃO é validada genericamente:
  -- auditoria de exclusão/legado aponta entidade que pode não
  -- existir mais.
  if p_entity_id is null and (p_action, p_entity) not in (
       ('read_all', 'internal_notifications'),
       ('sync', 'production_demands'),
       -- Configurações singleton por empresa (sem id próprio
       -- no código) e cargas de staging em lote:
       ('create', 'ai_settings'),
       ('update', 'ai_settings'),
       ('create', 'storefront_settings'),
       ('update', 'storefront_settings'),
       ('create', 'company_sales_settings'),
       ('update', 'company_sales_settings'),
       ('create', 'analytics_settings'),
       ('update', 'analytics_settings'),
       ('load_legacy_sales_staging',
        'legacy_staging_sales_orders'),
       ('legacy_finance_staging_load',
        'legacy_staging_financial_entries'),
       ('legacy_finance_migrate',
        'legacy_staging_financial_entries')) then
    raise exception 'auditoria_invalida' using errcode = '23514';
  end if;
  -- Denylist de chaves sensíveis no topo do summary (removidas,
  -- não rejeitadas: fluxo legítimo não quebra e o segredo não
  -- entra no log). Comparação normalizada (sem _ e minúscula).
  for v_key in select jsonb_object_keys(v_summary) loop
    if regexp_replace(lower(v_key), '_', '', 'g') in (
         'password', 'senha', 'secret', 'segredo', 'token',
         'trackingtoken', 'accesstoken', 'refreshtoken',
         'apikey', 'pixkey', 'document', 'documento', 'cpf',
         'cnpj', 'email', 'phone', 'telefone', 'whatsapp',
         'contacthash', 'payloadhash', 'idempotencykey',
         'storagepath', 'address', 'endereco', 'couponcode')
    then
      v_summary := v_summary - v_key;
    end if;
  end loop;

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
    if v_actor is null or v_role is null
       or (v_role = 'viewer' and (p_action, p_entity) not in (
         ('download', 'product_images'),
         ('download', 'recipe_images'))) then
      -- 3.5: viewer só audita emissão de download de foto
      -- operacional (leitura que a matriz já permite); anexo
      -- e qualquer outra ação seguem negados ao viewer.
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    -- actorKind forjado por membro não vira loja/sistema no log;
    -- equipe/cliente são os valores legítimos do código
    -- (storefront-orders) e são preservados.
    if coalesce(v_summary->>'actorKind', '')
         not in ('equipe', 'cliente') then
      v_summary := v_summary - 'actorKind';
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
  -- Advisory transacional empresa+ator antes da contagem:
  -- transações concorrentes do mesmo ator serializam a
  -- conferência (sem ela, rajada paralela passava do teto).
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:audit-volume:' || p_company_id::text || ':'
    || coalesce(v_actor::text, 'loja'), 0));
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

create or replace function app.is_public_storefront_object(
  p_name text)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.storefront_valid_variants vv
      join public.product_images i
        on i.company_id = vv.company_id
       and i.product_id = vv.product_id
       and i.deleted_at is null
     where i.storage_path = p_name)
$$;
revoke all on function app.is_public_storefront_object(text)
  from public, storefront_server, app_server, app_job;
grant execute on function app.is_public_storefront_object(text)
  to anon, authenticated;



-- Criar política que referencia helper app.* exige USAGE +
-- EXECUTE para quem cria (migrador): concessão mínima sob
-- app_owner (dono do schema), revogada ao final — mesmo
-- desenho da 051. Prova final 3.8 em PG real: conceder após
-- reset role abortava a migration inteira (migrador sem
-- ownership em app) e o head ficava 52; PGlite mascarava.
-- O predicado de bucket é inline (nomes públicos dos dois
-- conjuntos) para anon não precisar executar
-- storage_bucket_kind — única função anon segue o helper
-- booleano da vitrine, além de owner_public_scope (049).
do $$
begin
  if session_user <> 'app_owner' then
    execute format('grant usage on schema app to %I',
                   session_user);
    execute format(
      'grant execute on function '
      'app.is_public_storefront_object(text) to %I',
      session_user);
  end if;
end $$;

reset role;

do $$
declare
  v_missing text;
begin
  if not exists (select 1 from pg_namespace
                 where nspname = 'storage') then
    raise notice
      'GestConfeita 053: schema storage ausente — politica '
      'da vitrine nao aplicada (dev/test sem provedor)';
    return;
  end if;
  select string_agg(item, ', ') into v_missing
  from (
    select 'tabela storage.objects' as item
    where to_regclass('storage.objects') is null
    union all
    select 'RLS em storage.objects'
    where to_regclass('storage.objects') is not null
      and not exists (
        select 1 from pg_class
        where oid = 'storage.objects'::regclass
          and relrowsecurity)
    union all
    select 'politicas da 051'
    where not exists (
      select 1 from pg_policies
      where schemaname = 'storage' and tablename = 'objects'
        and policyname = 'gestconfeita_media_select')
  ) faltando;
  if v_missing is not null then
    raise exception
      'storage_catalogo_divergente: falta % — conferir '
      'inventario real do provedor (3.2) antes da 053',
      v_missing using errcode = '42P01';
  end if;

  execute 'drop policy if exists gestconfeita_vitrine_select '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_vitrine_select
      on storage.objects for select to anon
      using (
        bucket_id in ('company-media-private',
                      'preview-company-media-private')
        and split_part(name, '/', 2) = 'produtos'
        and app.is_public_storefront_object(name))
  $pol$;
end $$;

-- Revoga a concessão temporária do migrador (acima).
set role app_owner;
do $$
begin
  if session_user <> 'app_owner' then
    execute format(
      'revoke execute on function '
      'app.is_public_storefront_object(text) from %I',
      session_user);
    execute format('revoke usage on schema app from %I',
                   session_user);
  end if;
end $$;
reset role;
