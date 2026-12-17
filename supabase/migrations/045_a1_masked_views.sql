-- GestConfeita · Etapa 2, subetapa 2.7 · 045 — Frente A (A1):
-- views mascaradas full-shape das tabelas mistas.
--
-- Achado A1 (planejamento §5/§6-A1): member/viewer liam por SQL
-- direto coluna sensível de tabela mista (documento, total da
-- encomenda, custo de saldo/lote...). Grant por coluna é por
-- papel do banco e owner/admin/member/viewer compartilham
-- authenticated; policy é por linha, não por coluna. Solução:
--   * view <tabela>_operational security_barrier, dono
--     app_owner (NOLOGIN), MESMO shape da base (todas as
--     colunas, mesma ordem): coluna sensível sai como
--     CASE WHEN capacidade(company_id) THEN coluna END
--     (documento: integral só p/ pessoal, senão mascarado;
--     "never" sai NULL para authenticated sempre);
--   * SELECT da base revogado de authenticated e re-concedido
--     só nas colunas NÃO sensíveis (lista gerada do catálogo
--     abaixo, excluindo o mapa fechado): SQL direto na base
--     não alcança coluna sensível nem como oráculo de WHERE/
--     RETURNING; INSERT/UPDATE/DELETE existentes preservados;
--   * WHERE da view é o escopo do ator (dono da view não vaza):
--     membro da empresa, viewer só com a liberação
--     viewer_operational (e mesmo assim sensível sai NULL,
--     porque nenhuma capacidade é do viewer); cupons/resgates/
--     quotes/pedidos da loja/eventos de pagamento/avaliações
--     são writer-ou-loja (viewer: 0 linhas);
--   * loja (storefront_server) ganha SELECT só em 8 views
--     (sales_orders/items/payments/events, product_variants,
--     recipe_versions, stock_item_balances, stock_lots) e nas
--     sales_* só enxerga origin='loja' (filhos via pai). Os
--     grants base da loja NÃO mudam aqui (Frente C/046);
--   * computação/busca que precisa de coluna sensível sem
--     expô-la vira função SECURITY DEFINER com ator positivo
--     e erro 42501 sem acesso (custo direto da ficha, preços
--     do pedido de compra, custo total do movimento, busca
--     por documento mascarada, storage_path de imagem/anexo).
--
-- Capacidades (matriz TS lib/domain/permissions.ts = banco):
--   personal  = can_read_personal  (owner/admin)
--   contacts  = can_read_contacts  (owner/admin/member ou loja)
--   order     = can_read_order_values (idem: valor da
--               encomenda individual é operacional do member;
--               viewer nunca, loja só no próprio pedido)
--   costs     = can_read_costs     (owner/admin ou member
--               com liberação financeira)
--   financial = can_read_financial (idem)
--   admin     = is_company_admin   (owner/admin)
--   never     = NULL p/ authenticated (hash/idempotência/
--               legacy: nenhum ator interno lê pela view)
-- can_read_commercial é corrigido aqui: a liberação financeira
-- NÃO libera comercial agregado (alinhamento à matriz TS, §5).
--
-- DDL como app_owner (template 042/043): objeto novo já nasce
-- do dono NOLOGIN. Migration limpa: revokes só de papéis que
-- existem (service_role/authenticator condicionais) e DROP das
-- views parciais só se existirem — sem NOTICE/WARNING.
-- stock_lot_balances_operational (041) fica como está: a base
-- stock_lot_balances não tem coluna sensível.
set role app_owner;

-- ------------------------------------------------------ helpers
-- Comercial agregado: owner/admin ou member com liberação
-- COMERCIAL. A liberação financeira não implica comercial
-- (matriz TS); a 038 liberava as duas — corrigido aqui.
create or replace function app.can_read_commercial(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id) in ('owner', 'admin')
    or (app.actor_role(p_company_id) = 'member'
        and app.member_release(p_company_id, 'commercial')),
    false)
$$;

-- Valores da encomenda individual (total, sinal, desconto,
-- preço do item): quem opera a encomenda lê; viewer não; a
-- loja lê os do próprio pedido (escopo origin='loja' na view).
create or replace function app.can_read_order_values(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id)
                    in ('owner', 'admin', 'member')
                  or app.is_storefront_for(p_company_id), false)
$$;

-- Contatos/endereços/nomes operacionais: writer ou loja no
-- próprio fluxo; viewer nunca (matriz TS: contacts=false).
create or replace function app.can_read_contacts(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id)
                    in ('owner', 'admin', 'member')
                  or app.is_storefront_for(p_company_id), false)
$$;

-- Viewer operacional: liberação viewer_operational da empresa
-- (analytics_settings; ausência = liberado, igual ao padrão da
-- matriz TS DEFAULT_RELEASE_SETTINGS; desligar é explícito).
create or replace function app.viewer_operational_allowed(
  p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce((
    select s.viewer_operational from public.analytics_settings s
    where s.company_id = p_company_id), true)
$$;

-- Máscara de documento idêntica à do TS
-- (lib/domain/permissions.ts maskDocumentValue): CPF
-- ***.***.NNN-**, CNPJ **.***.***/NNNN-**, genérico '***';
-- vazio/nulo = NULL; já mascarado é idempotente.
create or replace function app.mask_document(p_document text)
returns text language sql immutable
set search_path = public, pg_temp as $$
  select case
    when p_document is null or p_document = '' then null
    when position('*' in p_document) > 0 then p_document
    else case length(regexp_replace(p_document, '\D', '', 'g'))
      when 11 then '***.***.'
        || substr(regexp_replace(p_document, '\D', '', 'g'), 7, 3)
        || '-**'
      when 14 then '**.***.***/'
        || substr(regexp_replace(p_document, '\D', '', 'g'), 9, 4)
        || '-**'
      else '***' end
    end
$$;

-- Helpers usados dentro das views: função em view é chamada
-- como o usuário da view, então authenticated e a loja
-- precisam de EXECUTE (mesmo padrão dos helpers da 038/042).
revoke all on function
  app.can_read_commercial(uuid),
  app.can_read_order_values(uuid),
  app.can_read_contacts(uuid),
  app.viewer_operational_allowed(uuid),
  app.mask_document(text)
  from public, anon, app_server, app_job;
grant execute on function
  app.can_read_commercial(uuid),
  app.can_read_order_values(uuid),
  app.can_read_contacts(uuid),
  app.viewer_operational_allowed(uuid),
  app.mask_document(text)
  to authenticated, storefront_server;

-- ------------------------------------------- views full-shape
-- As 5 views parciais da 038 (stock_item_balances, stock_lots,
-- recipe_versions, customers, suppliers) evoluem para o shape
-- completo: CREATE OR REPLACE não muda nome/ordem de coluna,
-- então DROP (só se existir, sem NOTICE) + CREATE. Nenhum
-- objeto do banco depende delas (só consultas da aplicação).
do $$
declare v text;
begin
  foreach v in array array[
    'customers_operational', 'suppliers_operational',
    'stock_item_balances_operational', 'stock_lots_operational',
    'recipe_versions_operational']
  loop
    if exists (select 1 from pg_class c
               join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and c.relname = v
                 and c.relkind = 'v') then
      execute format('drop view public.%I', v);
    end if;
  end loop;
end $$;

create view public.customers_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.person_type,
         case when app.can_read_contacts(t.company_id) then t.name end as name,
         case when app.can_read_contacts(t.company_id) then t.legal_name end as legal_name,
         case when app.can_read_personal(t.company_id) then t.document else app.mask_document(t.document) end as document,
         t.status, t.source,
         case when app.can_read_contacts(t.company_id) then t.birthday_month end as birthday_month,
         case when app.can_read_contacts(t.company_id) then t.birthday_day end as birthday_day,
         case when app.can_read_personal(t.company_id) then t.birthday_year end as birthday_year,
         case when app.can_read_contacts(t.company_id) then t.preferences end as preferences,
         case when app.can_read_contacts(t.company_id) then t.dietary_restrictions end as dietary_restrictions,
         case when app.can_read_contacts(t.company_id) then t.notes end as notes,
         case when app.can_read_contacts(t.company_id) then t.tags end as tags,
         case when app.can_read_contacts(t.company_id) then t.marketing_consent_at end as marketing_consent_at,
         case when app.can_read_contacts(t.company_id) then t.marketing_consent_source end as marketing_consent_source,
         t.privacy_notice_ack_at, t.anonymized_at, t.created_by,
         t.created_at, t.updated_at, t.deleted_at, case when app.is_company_admin(t.company_id) then t.legacy_id end as legacy_id
  from public.customers t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.customer_contacts_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.customer_id, t.kind,
         case when app.can_read_contacts(t.company_id) then t.value end as value,
         case when app.can_read_contacts(t.company_id) then t.normalized_value end as normalized_value,
         t.is_primary, t.can_message, t.is_shared,
         case when app.can_read_contacts(t.company_id) then t.notes end as notes,
         t.created_at, t.updated_at, t.deleted_at
  from public.customer_contacts t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.customer_addresses_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.customer_id,
         case when app.can_read_contacts(t.company_id) then t.label end as label,
         case when app.can_read_contacts(t.company_id) then t.zip_code end as zip_code,
         case when app.can_read_contacts(t.company_id) then t.street end as street,
         case when app.can_read_contacts(t.company_id) then t.number end as number,
         case when app.can_read_contacts(t.company_id) then t.complement end as complement,
         case when app.can_read_contacts(t.company_id) then t.district end as district,
         case when app.can_read_contacts(t.company_id) then t.city end as city,
         case when app.can_read_contacts(t.company_id) then t.state end as state,
         case when app.can_read_contacts(t.company_id) then t.reference end as reference,
         t.is_default, t.created_at, t.updated_at, t.deleted_at
  from public.customer_addresses t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.suppliers_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.name,
         case when app.can_read_contacts(t.company_id) then t.phone end as phone,
         case when app.can_read_contacts(t.company_id) then t.email end as email,
         case when app.can_read_contacts(t.company_id) then t.notes end as notes,
         t.is_active, t.created_at, t.updated_at, t.deleted_at,
         case when app.can_read_contacts(t.company_id) then t.legal_name end as legal_name,
         t.trade_name, t.person_type,
         case when app.can_read_personal(t.company_id) then t.document else app.mask_document(t.document) end as document,
         case when app.can_read_personal(t.company_id) then t.state_registration end as state_registration,
         case when app.can_read_contacts(t.company_id) then t.address_street end as address_street,
         case when app.can_read_contacts(t.company_id) then t.address_number end as address_number,
         case when app.can_read_contacts(t.company_id) then t.address_complement end as address_complement,
         case when app.can_read_contacts(t.company_id) then t.address_district end as address_district,
         case when app.can_read_contacts(t.company_id) then t.address_city end as address_city,
         case when app.can_read_contacts(t.company_id) then t.address_state end as address_state,
         case when app.can_read_contacts(t.company_id) then t.address_zip end as address_zip,
         case when app.can_read_order_values(t.company_id) then t.payment_terms end as payment_terms,
         t.lead_time_days,
         case when app.can_read_order_values(t.company_id) then t.min_order_value end as min_order_value,
         case when app.can_read_order_values(t.company_id) then t.delivery_fee end as delivery_fee
  from public.suppliers t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.supplier_contacts_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.supplier_id,
         case when app.can_read_contacts(t.company_id) then t.name end as name,
         t.role_label,
         case when app.can_read_contacts(t.company_id) then t.phone end as phone,
         case when app.can_read_contacts(t.company_id) then t.whatsapp end as whatsapp,
         case when app.can_read_contacts(t.company_id) then t.email end as email,
         t.is_primary, t.created_at, t.updated_at, t.deleted_at
  from public.supplier_contacts t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.sales_orders_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.customer_id, t.document_kind, t.status,
         t.origin, t.quote_number, t.quote_year, t.order_number,
         t.order_year, t.quote_revision, t.issued_at, t.valid_until,
         t.validity_days_snapshot, t.timezone_snapshot, t.approved_at,
         t.approved_by, t.approval_channel, t.converted_at, t.rejected_at,
         t.rejection_reason_code,
         case when app.can_read_contacts(t.company_id) then t.rejection_notes end as rejection_notes,
         t.expired_at, t.fulfillment, t.scheduled_start_at,
         t.scheduled_end_at, t.customer_address_id,
         case when app.can_read_contacts(t.company_id) then t.customer_snapshot end as customer_snapshot,
         case when app.can_read_contacts(t.company_id) then t.delivery_address_snapshot end as delivery_address_snapshot,
         case when app.can_read_order_values(t.company_id) then t.settings_snapshot end as settings_snapshot,
         case when app.can_read_order_values(t.company_id) then t.terms_snapshot end as terms_snapshot,
         case when app.can_read_order_values(t.company_id) then t.subtotal_amount end as subtotal_amount,
         case when app.can_read_order_values(t.company_id) then t.item_discount_amount end as item_discount_amount,
         t.order_discount_type,
         case when app.can_read_order_values(t.company_id) then t.order_discount_value end as order_discount_value,
         case when app.can_read_order_values(t.company_id) then t.order_discount_amount end as order_discount_amount,
         case when app.can_read_order_values(t.company_id) then t.order_discount_reason end as order_discount_reason,
         case when app.can_read_order_values(t.company_id) then t.delivery_fee_amount end as delivery_fee_amount,
         case when app.can_read_order_values(t.company_id) then t.total_amount end as total_amount,
         t.has_unpriced_items,
         case when app.can_read_order_values(t.company_id) then t.deposit_required_amount end as deposit_required_amount,
         case when app.can_read_order_values(t.company_id) then t.deposit_required_pct_snapshot end as deposit_required_pct_snapshot,
         t.deposit_waived_at, t.deposit_waived_by,
         case when app.can_read_order_values(t.company_id) then t.deposit_waiver_reason end as deposit_waiver_reason,
         t.payment_status, t.stock_status,
         case when app.can_read_contacts(t.company_id) then t.notes end as notes,
         case when app.can_read_contacts(t.company_id) then t.internal_notes end as internal_notes,
         t.cancelled_at, t.cancelled_by, t.cancellation_reason_code,
         case when app.can_read_contacts(t.company_id) then t.cancellation_notes end as cancellation_notes,
         t.delivered_at, t.delivered_by, t.delivery_override_reason,
         t.duplicated_from_id, t.version, case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key,
         case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash, case when app.is_company_admin(t.company_id) then t.legacy_id end as legacy_id, t.created_by,
         t.updated_by, t.created_at, t.updated_at, t.deleted_at
  from public.sales_orders t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id))
       and (app.actor_role(t.company_id) <> 'loja'
            or t.origin = 'loja');

create view public.sales_order_items_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.sales_order_id, t.parent_item_id,
         t.item_kind, t.product_id, t.product_variant_id, t.flavor_id,
         t.recipe_id, t.recipe_version_id, t.stock_item_id,
         t.name_snapshot, t.variant_name_snapshot, t.flavor_name_snapshot,
         t.size_label_snapshot, t.sku_snapshot, t.description_snapshot,
         case when app.can_read_contacts(t.company_id) then t.customization end as customization,
         case when app.can_read_contacts(t.company_id) then t.notes end as notes,
         t.commercial_unit, t.quantity,
         case when app.can_read_order_values(t.company_id) then t.unit_price end as unit_price,
         case when app.can_read_order_values(t.company_id) then t.gross_amount end as gross_amount,
         case when app.can_read_order_values(t.company_id) then t.discount_amount end as discount_amount,
         case when app.can_read_order_values(t.company_id) then t.net_amount end as net_amount,
         case when app.can_read_order_values(t.company_id) then t.price_source end as price_source,
         case when app.can_read_order_values(t.company_id) then t.manual_price_reason end as manual_price_reason,
         t.recipe_scale_factor, t.recipe_yield_qty,
         t.stock_consumption_mode, t.sort_order, t.created_at,
         t.updated_at, t.deleted_at, t.variant_yield_qty,
         t.category_id_snapshot, t.category_name_snapshot,
         t.category_snapshot_source, t.addon_option_id,
         case when app.can_read_order_values(t.company_id) then t.addon_snapshot end as addon_snapshot
  from public.sales_order_items t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id))
       and (app.actor_role(t.company_id) <> 'loja'
            or exists (select 1 from public.sales_orders o
                        where o.company_id = t.company_id
                          and o.id = t.sales_order_id
                          and o.origin = 'loja'));

create view public.sales_order_payments_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.sales_order_id, t.kind,
         case when app.can_read_order_values(t.company_id) then t.amount end as amount,
         t.method, t.paid_at, t.received_by,
         case when app.can_read_financial(t.company_id) then t.external_reference end as external_reference,
         case when app.can_read_order_values(t.company_id) then t.notes end as notes,
         case when app.can_read_financial(t.company_id) then t.proof_attachment_id end as proof_attachment_id,
         t.reversal_of_id, t.reversal_reason, t.is_customer_credit,
         t.credit_reason, case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key,
         case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash, case when app.is_company_admin(t.company_id) then t.legacy_id end as legacy_id, t.created_by,
         t.created_at,
         case when app.can_read_financial(t.company_id) then t.fee_amount end as fee_amount
  from public.sales_order_payments t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id))
       and (app.actor_role(t.company_id) <> 'loja'
            or exists (select 1 from public.sales_orders o
                        where o.company_id = t.company_id
                          and o.id = t.sales_order_id
                          and o.origin = 'loja'));

create view public.sales_order_events_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.sales_order_id, t.event_type, t.from_status,
         t.to_status, t.actor_user_id,
         case when app.can_read_order_values(t.company_id) then t.reason end as reason,
         case when app.can_read_order_values(t.company_id) then t.summary end as summary,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, t.created_at
  from public.sales_order_events t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id))
       and (app.actor_role(t.company_id) <> 'loja'
            or exists (select 1 from public.sales_orders o
                        where o.company_id = t.company_id
                          and o.id = t.sales_order_id
                          and o.origin = 'loja'));

create view public.stock_item_balances_operational
with (security_barrier = true) as
  select t.company_id, t.stock_item_id, t.location_id, t.qty_on_hand,
         t.qty_reserved,
         case when app.can_read_costs(t.company_id) then t.average_unit_cost end as average_unit_cost,
         case when app.can_read_costs(t.company_id) then t.total_value end as total_value,
         t.last_movement_at, t.updated_at
  from public.stock_item_balances t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.stock_lots_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.stock_item_id, t.location_id, t.lot_code,
         t.is_implicit_default, t.supplier_id, t.goods_receipt_item_id,
         t.received_at, t.manufactured_at, t.expires_at, t.initial_qty,
         case when app.can_read_costs(t.company_id) then t.acquisition_unit_cost end as acquisition_unit_cost,
         t.status, t.status_reason, t.created_by, t.created_at,
         t.updated_at
  from public.stock_lots t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.stock_movement_lines_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.operation_id, t.stock_item_id, t.lot_id,
         t.location_id, t.line_number, t.qty_delta,
         case when app.can_read_costs(t.company_id) then t.unit_cost end as unit_cost,
         case when app.can_read_costs(t.company_id) then t.total_cost end as total_cost,
         t.balance_qty_after, t.lot_balance_qty_after,
         case when app.can_read_costs(t.company_id) then t.average_cost_before end as average_cost_before,
         case when app.can_read_costs(t.company_id) then t.average_cost_after end as average_cost_after,
         t.created_at
  from public.stock_movement_lines t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.stock_operations_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.operation_kind, t.status,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash,
         t.source_type, t.source_id, t.source_kind, t.reversal_of_id,
         t.reason_code,
         case when app.can_read_order_values(t.company_id) then t.reason_notes end as reason_notes,
         t.negative_authorized, t.occurred_at, t.created_by, t.created_at,
         t.updated_at
  from public.stock_operations t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.recipe_versions_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.recipe_id, t.version_number, t.status,
         t.yield_qty, t.yield_unit_code, t.yield_label, t.net_weight_g,
         t.density_g_per_ml, t.prep_minutes, t.oven_minutes,
         t.rest_minutes, t.instructions, t.notes,
         case when app.can_read_costs(t.company_id) then t.packaging_cost end as packaging_cost,
         case when app.can_read_costs(t.company_id) then t.gas_cost end as gas_cost,
         case when app.can_read_costs(t.company_id) then t.energy_cost end as energy_cost,
         t.labor_minutes,
         case when app.can_read_costs(t.company_id) then t.labor_rate end as labor_rate,
         case when app.can_read_costs(t.company_id) then t.markup_pct end as markup_pct,
         t.published_at, t.created_by, t.created_at, t.updated_at,
         case when app.can_read_costs(t.company_id) then t.water_cost end as water_cost,
         t.water_liters, t.energy_kwh, t.gas_kg, t.loss_pct
  from public.recipe_versions t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.product_variants_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.product_id, t.sku, t.name, t.flavor_id,
         t.size_label, t.net_weight_g, t.yield_qty,
         case when app.can_read_order_values(t.company_id) then t.price_override end as price_override,
         t.is_active, t.sort_order, t.created_at, t.updated_at,
         t.deleted_at,
         case when app.can_read_costs(t.company_id) then t.target_markup_pct end as target_markup_pct,
         case when app.can_read_costs(t.company_id) then t.pricing_payment_method_id end as pricing_payment_method_id
  from public.product_variants t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.product_variant_price_history_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.product_variant_id,
         case when app.can_read_order_values(t.company_id) then t.old_price end as old_price,
         case when app.can_read_order_values(t.company_id) then t.new_price end as new_price,
         t.source,
         case when app.can_read_costs(t.company_id) then t.pricing_snapshot_id end as pricing_snapshot_id,
         case when app.can_read_costs(t.company_id) then t.reason end as reason,
         t.created_by, t.created_at
  from public.product_variant_price_history t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.purchase_orders_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.supplier_id, t.order_number, t.status,
         t.order_date, t.expected_delivery_date,
         case when app.can_read_costs(t.company_id) then t.payment_terms end as payment_terms,
         case when app.can_read_costs(t.company_id) then t.freight_amount end as freight_amount,
         case when app.can_read_costs(t.company_id) then t.discount_amount end as discount_amount,
         case when app.can_read_costs(t.company_id) then t.other_costs_amount end as other_costs_amount,
         case when app.can_read_costs(t.company_id) then t.subtotal_amount end as subtotal_amount,
         case when app.can_read_costs(t.company_id) then t.total_amount end as total_amount,
         case when app.can_read_order_values(t.company_id) then t.notes end as notes,
         t.sent_at, t.confirmed_at, t.cancelled_at, t.cancelled_by,
         case when app.can_read_order_values(t.company_id) then t.cancel_reason end as cancel_reason,
         t.created_by, t.updated_by, t.created_at, t.updated_at,
         t.origin_type, t.origin_id, case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key,
         case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash
  from public.purchase_orders t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.purchase_order_items_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.purchase_order_id, t.stock_item_id,
         t.supplier_item_id, t.package_qty, t.package_unit_code,
         case when app.can_read_costs(t.company_id) then t.package_price end as package_price,
         t.line_number, t.ordered_qty, t.purchase_unit_code,
         case when app.can_read_costs(t.company_id) then t.unit_price end as unit_price,
         case when app.can_read_costs(t.company_id) then t.line_total end as line_total,
         t.received_qty, t.cancelled_qty, t.notes, t.created_at,
         t.updated_at
  from public.purchase_order_items t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.goods_receipts_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.purchase_order_id, t.supplier_id, t.status,
         t.received_at,
         case when app.can_read_order_values(t.company_id) then t.document_number end as document_number,
         case when app.can_read_order_values(t.company_id) then t.reason end as reason,
         case when app.can_read_order_values(t.company_id) then t.notes end as notes,
         case when app.can_read_costs(t.company_id) then t.freight_amount end as freight_amount,
         case when app.can_read_costs(t.company_id) then t.discount_amount end as discount_amount,
         case when app.can_read_costs(t.company_id) then t.other_costs_amount end as other_costs_amount,
         case when app.can_read_costs(t.company_id) then t.subtotal_amount end as subtotal_amount,
         case when app.can_read_costs(t.company_id) then t.total_amount end as total_amount,
         t.stock_operation_id, t.reversal_operation_id, t.reversed_at,
         t.reversed_by, t.reversal_reason, case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key,
         case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash, t.created_by, t.created_at,
         t.updated_at
  from public.goods_receipts t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.goods_receipt_items_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.goods_receipt_id, t.purchase_order_item_id,
         t.stock_item_id, t.supplier_item_id, t.line_number,
         t.accepted_qty, t.rejected_qty, t.rejection_reason,
         t.purchase_unit_code,
         case when app.can_read_costs(t.company_id) then t.unit_price end as unit_price,
         case when app.can_read_costs(t.company_id) then t.goods_amount end as goods_amount,
         case when app.can_read_costs(t.company_id) then t.allocated_freight end as allocated_freight,
         case when app.can_read_costs(t.company_id) then t.allocated_discount end as allocated_discount,
         case when app.can_read_costs(t.company_id) then t.allocated_other_costs end as allocated_other_costs,
         case when app.can_read_costs(t.company_id) then t.acquisition_total_amount end as acquisition_total_amount,
         t.accepted_qty_base, t.base_unit_code,
         case when app.can_read_costs(t.company_id) then t.acquisition_unit_cost_base end as acquisition_unit_cost_base,
         t.lot_code, t.expires_at, t.manufactured_at, t.price_history_id,
         t.notes, t.created_at
  from public.goods_receipt_items t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.production_outputs_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.production_order_id, t.allocation_id,
         t.demand_id, t.sales_order_id, t.destination, t.is_surplus,
         t.qty_good, t.qty_lost, t.commercial_unit, t.stock_item_id,
         t.stock_operation_id, t.lot_code, t.expires_at, t.manufactured_at,
         case when app.can_read_costs(t.company_id) then t.unit_cost end as unit_cost,
         t.status, t.pending_reason, t.reversed_by_operation_id,
         t.reversed_at, t.reversed_by, t.reverse_reason, t.version,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash,
         t.reason, t.created_by, t.updated_by, t.created_at, t.updated_at
  from public.production_outputs t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.production_shopping_lists_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.status, t.period_from, t.period_to,
         case when app.can_read_order_values(t.company_id) then t.scope end as scope,
         case when app.can_read_order_values(t.company_id) then t.notes end as notes,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash,
         t.converted_at, t.version, t.created_by, t.updated_by,
         t.created_at, t.updated_at
  from public.production_shopping_lists t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.production_shopping_list_items_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.shopping_list_id, t.stock_item_id,
         t.item_name_snapshot, t.base_unit_code, t.needed_date,
         t.qty_pending_unreserved, t.qty_available_free,
         t.qty_on_order_usable, t.qty_on_order_uncertain, t.qty_shortage,
         t.supplier_id,
         case when app.can_read_contacts(t.company_id) then t.supplier_name_snapshot end as supplier_name_snapshot,
         t.supplier_item_id, t.package_qty, t.package_unit_code,
         case when app.can_read_costs(t.company_id) then t.package_price end as package_price,
         t.packages, t.purchase_qty, t.purchase_unit_code,
         case when app.can_read_costs(t.company_id) then t.unit_price end as unit_price,
         case when app.can_read_costs(t.company_id) then t.estimated_amount end as estimated_amount,
         t.purchase_order_id,
         case when app.can_read_contacts(t.company_id) then t.origins end as origins,
         t.created_at, t.updated_at
  from public.production_shopping_list_items t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.product_images_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.product_id,
         case when app.is_company_admin(t.company_id) then t.storage_path end as storage_path,
         t.alt_text, t.mime_type, t.size_bytes, t.sort_order, t.is_primary,
         t.created_at, t.updated_at, t.deleted_at
  from public.product_images t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.recipe_images_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.recipe_id,
         case when app.is_company_admin(t.company_id) then t.storage_path end as storage_path,
         t.alt_text, t.mime_type, t.size_bytes, t.sort_order, t.is_primary,
         t.created_at, t.updated_at, t.deleted_at
  from public.recipe_images t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.storefront_settings_operational
with (security_barrier = true) as
  select t.company_id, t.slug, t.is_enabled, t.display_name, t.description,
         case when app.is_company_admin(t.company_id) then t.logo_storage_path when t.logo_storage_path is not null then 'presente' end as logo_storage_path,
         t.primary_color, t.background_color,
         case when app.can_read_contacts(t.company_id) then t.whatsapp end as whatsapp,
         case when app.can_read_contacts(t.company_id) then t.instagram end as instagram,
         case when app.can_read_contacts(t.company_id) then t.pickup_address end as pickup_address,
         t.min_lead_time_hours, t.booking_horizon_days,
         t.slot_interval_minutes, t.max_orders_per_slot,
         t.deposit_payment_deadline_minutes, t.accepts_pickup,
         t.accepts_delivery, t.accepts_pay_on_pickup,
         t.accepts_pay_on_delivery,
         t.accept_made_to_order_without_capacity, t.show_low_stock,
         t.low_stock_threshold, t.reviews_enabled,
         t.review_moderation_required, t.terms_text,
         t.cancellation_policy_text, t.created_at, t.updated_at,
         t.updated_by
  from public.storefront_settings t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.storefront_coupons_operational
with (security_barrier = true) as
  select t.id, t.company_id,
         case when app.can_read_order_values(t.company_id) then t.code end as code,
         t.coupon_type,
         case when app.can_read_order_values(t.company_id) then t.value end as value,
         case when app.can_read_order_values(t.company_id) then t.max_discount_amount end as max_discount_amount,
         case when app.can_read_order_values(t.company_id) then t.min_subtotal_amount end as min_subtotal_amount,
         t.scope_type, t.scope_category_id, t.scope_product_id,
         t.scope_variant_id, t.starts_at, t.ends_at, t.max_uses_total,
         t.max_uses_per_customer, t.first_purchase_only,
         t.restore_use_on_cancel, t.is_active, t.created_by, t.updated_by,
         t.created_at, t.updated_at, t.deleted_at
  from public.storefront_coupons t
 where app.is_writer(t.company_id)
       or app.is_storefront_for(t.company_id);

create view public.storefront_coupon_redemptions_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.coupon_id, t.storefront_order_id,
         t.sales_order_id, t.customer_id, null::text as contact_hash,
         case when app.can_read_order_values(t.company_id) then t.discount_amount end as discount_amount,
         case when app.can_read_order_values(t.company_id) then t.shipping_discount_amount end as shipping_discount_amount,
         t.status, case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, t.reserved_at,
         t.consumed_at, t.released_at, t.release_reason, t.created_at,
         t.updated_at
  from public.storefront_coupon_redemptions t
 where app.is_writer(t.company_id)
       or app.is_storefront_for(t.company_id);

create view public.storefront_checkout_quotes_operational
with (security_barrier = true) as
  select t.id, t.company_id, null::text as token_hash,
         case when app.can_read_order_values(t.company_id) then t.cart end as cart,
         null::text as cart_hash, t.fulfillment, t.zone_id, t.coupon_id,
         case when app.can_read_order_values(t.company_id) then t.coupon_code end as coupon_code,
         t.window_start_at, t.window_end_at,
         case when app.can_read_order_values(t.company_id) then t.subtotal_amount end as subtotal_amount,
         case when app.can_read_order_values(t.company_id) then t.addons_amount end as addons_amount,
         case when app.can_read_order_values(t.company_id) then t.discount_amount end as discount_amount,
         case when app.can_read_order_values(t.company_id) then t.shipping_discount_amount end as shipping_discount_amount,
         case when app.can_read_order_values(t.company_id) then t.delivery_fee_amount end as delivery_fee_amount,
         case when app.can_read_order_values(t.company_id) then t.total_amount end as total_amount,
         case when app.can_read_order_values(t.company_id) then t.deposit_amount end as deposit_amount,
         case when app.can_read_order_values(t.company_id) then t.snapshot end as snapshot,
         t.status, t.expires_at, t.consumed_storefront_order_id,
         t.created_at, t.updated_at
  from public.storefront_checkout_quotes t
 where app.is_writer(t.company_id)
       or app.is_storefront_for(t.company_id);

create view public.storefront_orders_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.sales_order_id,
         null::text as tracking_token_hash, t.tracking_expires_at,
         t.tracking_revoked_at, t.payment_method, t.payment_state,
         case when app.can_read_order_values(t.company_id) then t.deposit_amount end as deposit_amount,
         t.deposit_deadline_at, t.declared_paid_at,
         case when app.can_read_financial(t.company_id) then t.proof_attachment_id end as proof_attachment_id,
         t.privacy_ack_at, t.marketing_consent, t.marketing_consent_at,
         t.marketing_consent_source,
         case when app.can_read_order_values(t.company_id) then t.settings_snapshot end as settings_snapshot,
         t.estimated_production_minutes, t.production_planned_date,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash,
         t.share_origin, t.created_at, t.updated_at, t.proof_submitted_at,
         t.verified_at, t.verified_by, t.verification_payment_id,
         case when app.can_read_financial(t.company_id) then t.verification_external_reference end as verification_external_reference,
         t.proof_rejected_at, t.proof_rejected_by,
         case when app.can_read_order_values(t.company_id) then t.proof_rejection_reason end as proof_rejection_reason,
         t.cancelled_at, t.cancelled_by, t.cancellation_actor_kind,
         t.cancellation_reason, t.expired_at, t.token_rotated_at,
         t.declaration_count, t.proof_upload_count
  from public.storefront_orders t
 where app.is_writer(t.company_id)
       or app.is_storefront_for(t.company_id);

create view public.storefront_payment_events_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.storefront_order_id, t.sales_order_id,
         t.event_type, t.actor_kind, t.actor_user_id, t.from_state,
         t.to_state,
         case when app.can_read_order_values(t.company_id) then t.reason end as reason,
         t.deadline_before_at, t.deadline_after_at,
         case when app.can_read_financial(t.company_id) then t.attachment_id end as attachment_id,
         case when app.can_read_financial(t.company_id) then t.payment_id end as payment_id,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash,
         case when app.can_read_financial(t.company_id) then t.metadata end as metadata,
         t.created_at
  from public.storefront_payment_events t
 where app.is_writer(t.company_id)
       or app.is_storefront_for(t.company_id);

create view public.storefront_reviews_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.sales_order_id, t.storefront_order_id,
         t.product_id, t.product_title_snapshot, t.rating, t.review_text,
         t.display_name, t.status, t.store_reply, t.store_reply_at,
         t.store_reply_by, t.moderated_by, t.moderated_at,
         case when app.can_read_order_values(t.company_id) then t.moderation_reason end as moderation_reason,
         case when app.can_read_order_values(t.company_id) then t.idempotency_key end as idempotency_key, case when app.can_read_order_values(t.company_id) then t.payload_hash end as payload_hash,
         t.created_at, t.updated_at
  from public.storefront_reviews t
 where app.is_writer(t.company_id)
       or app.is_storefront_for(t.company_id);

create view public.financial_accounts_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.name, t.kind,
         case when app.can_read_financial(t.company_id) then t.opening_balance end as opening_balance,
         t.opening_date, t.is_active,
         case when app.can_read_order_values(t.company_id) then t.notes end as notes,
         t.created_by, t.created_at, t.updated_at, t.is_default,
         t.is_system
  from public.financial_accounts t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.inventory_count_lines_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.inventory_count_id, t.stock_item_id,
         t.lot_id, t.location_id, t.line_number,
         case when app.is_company_admin(t.company_id)
                   or (app.is_writer(t.company_id) and exists (
                     select 1 from public.inventory_counts ic
                      where ic.company_id = t.company_id
                        and ic.id = t.inventory_count_id
                        and (not ic.blind_count
                             or ic.status = 'postada')))
              then t.expected_qty end as expected_qty,
         t.counted_qty, t.recount_qty, t.divergence_reason, t.needs_review,
         t.review_reason, t.baseline_movement_count, t.counted_by,
         t.counted_at, t.created_at, t.updated_at
  from public.inventory_count_lines t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.sales_attachments_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.customer_id, t.sales_order_id,
         t.sales_order_item_id, t.payment_id, t.purpose,
         case when app.is_company_admin(t.company_id) then t.storage_path end as storage_path,
         case when app.can_read_financial(t.company_id) then t.original_name end as original_name,
         t.mime_type, t.size_bytes,
         case when app.can_read_financial(t.company_id) then t.sha256 end as sha256,
         case when app.is_company_admin(t.company_id) then t.legacy_id end as legacy_id, t.uploaded_by, t.created_at,
         t.updated_at, t.deleted_at, t.deleted_by,
         case when app.can_read_order_values(t.company_id) then t.delete_reason end as delete_reason,
         t.origin
  from public.sales_attachments t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.company_sales_settings_operational
with (security_barrier = true) as
  select t.company_id, t.timezone, t.quote_validity_days,
         case when app.can_read_order_values(t.company_id) then t.deposit_required_pct end as deposit_required_pct,
         case when app.can_read_order_values(t.company_id) then t.deposit_min_amount end as deposit_min_amount,
         case when app.can_read_order_values(t.company_id) then t.default_delivery_fee end as default_delivery_fee,
         case when app.can_read_order_values(t.company_id) then t.discount_limit_pct end as discount_limit_pct,
         t.allow_confirm_with_shortage, t.allow_delivery_with_balance,
         t.quote_terms, t.cancellation_terms,
         case when app.can_read_order_values(t.company_id) then t.message_templates end as message_templates,
         t.created_at, t.updated_at, t.updated_by,
         t.quote_expiring_notice_days, t.birthday_notice_days
  from public.company_sales_settings t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create view public.storefront_calendar_exceptions_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.exception_date, t.kind, t.opens_at,
         t.closes_at, t.allows_pickup, t.allows_delivery, t.max_orders,
         t.public_message,
         case when app.can_read_order_values(t.company_id) then t.internal_reason end as internal_reason,
         t.is_active, t.created_at, t.updated_at, t.deleted_at
  from public.storefront_calendar_exceptions t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

-- SELECT na view: só authenticated (+ loja nas 8 listadas).
revoke all on
  public.customers_operational,
  public.customer_contacts_operational,
  public.customer_addresses_operational,
  public.suppliers_operational,
  public.supplier_contacts_operational,
  public.sales_orders_operational,
  public.sales_order_items_operational,
  public.sales_order_payments_operational,
  public.sales_order_events_operational,
  public.stock_item_balances_operational,
  public.stock_lots_operational,
  public.stock_movement_lines_operational,
  public.stock_operations_operational,
  public.recipe_versions_operational,
  public.product_variants_operational,
  public.product_variant_price_history_operational,
  public.purchase_orders_operational,
  public.purchase_order_items_operational,
  public.goods_receipts_operational,
  public.goods_receipt_items_operational,
  public.production_outputs_operational,
  public.production_shopping_lists_operational,
  public.production_shopping_list_items_operational,
  public.product_images_operational,
  public.recipe_images_operational,
  public.storefront_settings_operational,
  public.storefront_coupons_operational,
  public.storefront_coupon_redemptions_operational,
  public.storefront_checkout_quotes_operational,
  public.storefront_orders_operational,
  public.storefront_payment_events_operational,
  public.storefront_reviews_operational,
  public.financial_accounts_operational,
  public.inventory_count_lines_operational,
  public.sales_attachments_operational,
  public.company_sales_settings_operational,
  public.storefront_calendar_exceptions_operational
  from public, anon, authenticated, storefront_server,
       app_server, app_job;
grant select on
  public.customers_operational,
  public.customer_contacts_operational,
  public.customer_addresses_operational,
  public.suppliers_operational,
  public.supplier_contacts_operational,
  public.sales_orders_operational,
  public.sales_order_items_operational,
  public.sales_order_payments_operational,
  public.sales_order_events_operational,
  public.stock_item_balances_operational,
  public.stock_lots_operational,
  public.stock_movement_lines_operational,
  public.stock_operations_operational,
  public.recipe_versions_operational,
  public.product_variants_operational,
  public.product_variant_price_history_operational,
  public.purchase_orders_operational,
  public.purchase_order_items_operational,
  public.goods_receipts_operational,
  public.goods_receipt_items_operational,
  public.production_outputs_operational,
  public.production_shopping_lists_operational,
  public.production_shopping_list_items_operational,
  public.product_images_operational,
  public.recipe_images_operational,
  public.storefront_settings_operational,
  public.storefront_coupons_operational,
  public.storefront_coupon_redemptions_operational,
  public.storefront_checkout_quotes_operational,
  public.storefront_orders_operational,
  public.storefront_payment_events_operational,
  public.storefront_reviews_operational,
  public.financial_accounts_operational,
  public.inventory_count_lines_operational,
  public.sales_attachments_operational,
  public.company_sales_settings_operational,
  public.storefront_calendar_exceptions_operational
  to authenticated;
grant select on
  public.sales_orders_operational,
  public.sales_order_items_operational,
  public.sales_order_payments_operational,
  public.sales_order_events_operational,
  public.product_variants_operational,
  public.recipe_versions_operational,
  public.stock_item_balances_operational,
  public.stock_lots_operational
  to storefront_server;

-- ------------------------------------------------- base fechada
-- authenticated perde o SELECT de tabela nas 37 bases e ganha
-- de volta só as colunas não sensíveis (DO abaixo). Escrita
-- (INSERT/UPDATE/DELETE) e grants base da loja intactos.
revoke select on
  public.customers,
  public.customer_contacts,
  public.customer_addresses,
  public.suppliers,
  public.supplier_contacts,
  public.sales_orders,
  public.sales_order_items,
  public.sales_order_payments,
  public.sales_order_events,
  public.stock_item_balances,
  public.stock_lots,
  public.stock_movement_lines,
  public.stock_operations,
  public.recipe_versions,
  public.product_variants,
  public.product_variant_price_history,
  public.purchase_orders,
  public.purchase_order_items,
  public.goods_receipts,
  public.goods_receipt_items,
  public.production_outputs,
  public.production_shopping_lists,
  public.production_shopping_list_items,
  public.product_images,
  public.recipe_images,
  public.storefront_settings,
  public.storefront_coupons,
  public.storefront_coupon_redemptions,
  public.storefront_checkout_quotes,
  public.storefront_orders,
  public.storefront_payment_events,
  public.storefront_reviews,
  public.financial_accounts,
  public.inventory_count_lines,
  public.sales_attachments,
  public.company_sales_settings,
  public.storefront_calendar_exceptions
  from authenticated;
revoke all on
  public.customers,
  public.customer_contacts,
  public.customer_addresses,
  public.suppliers,
  public.supplier_contacts,
  public.sales_orders,
  public.sales_order_items,
  public.sales_order_payments,
  public.sales_order_events,
  public.stock_item_balances,
  public.stock_lots,
  public.stock_movement_lines,
  public.stock_operations,
  public.recipe_versions,
  public.product_variants,
  public.product_variant_price_history,
  public.purchase_orders,
  public.purchase_order_items,
  public.goods_receipts,
  public.goods_receipt_items,
  public.production_outputs,
  public.production_shopping_lists,
  public.production_shopping_list_items,
  public.product_images,
  public.recipe_images,
  public.storefront_settings,
  public.storefront_coupons,
  public.storefront_coupon_redemptions,
  public.storefront_checkout_quotes,
  public.storefront_orders,
  public.storefront_payment_events,
  public.storefront_reviews,
  public.financial_accounts,
  public.inventory_count_lines,
  public.sales_attachments,
  public.company_sales_settings,
  public.storefront_calendar_exceptions
  from public, anon, app_server, app_job;

-- Papéis do provedor, onde existirem, fecham sem NOTICE.
do $$
declare r text; v text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      foreach v in array array['customers', 'customer_contacts', 'customer_addresses', 'suppliers', 'supplier_contacts', 'sales_orders', 'sales_order_items', 'sales_order_payments', 'sales_order_events', 'stock_item_balances', 'stock_lots', 'stock_movement_lines', 'stock_operations', 'recipe_versions', 'product_variants', 'product_variant_price_history', 'purchase_orders', 'purchase_order_items', 'goods_receipts', 'goods_receipt_items', 'production_outputs', 'production_shopping_lists', 'production_shopping_list_items', 'product_images', 'recipe_images', 'storefront_settings', 'storefront_coupons', 'storefront_coupon_redemptions', 'storefront_checkout_quotes', 'storefront_orders', 'storefront_payment_events', 'storefront_reviews', 'financial_accounts', 'inventory_count_lines', 'sales_attachments', 'company_sales_settings', 'storefront_calendar_exceptions', 'customers_operational', 'customer_contacts_operational', 'customer_addresses_operational', 'suppliers_operational', 'supplier_contacts_operational', 'sales_orders_operational', 'sales_order_items_operational', 'sales_order_payments_operational', 'sales_order_events_operational', 'stock_item_balances_operational', 'stock_lots_operational', 'stock_movement_lines_operational', 'stock_operations_operational', 'recipe_versions_operational', 'product_variants_operational', 'product_variant_price_history_operational', 'purchase_orders_operational', 'purchase_order_items_operational', 'goods_receipts_operational', 'goods_receipt_items_operational', 'production_outputs_operational', 'production_shopping_lists_operational', 'production_shopping_list_items_operational', 'product_images_operational', 'recipe_images_operational', 'storefront_settings_operational', 'storefront_coupons_operational', 'storefront_coupon_redemptions_operational', 'storefront_checkout_quotes_operational', 'storefront_orders_operational', 'storefront_payment_events_operational', 'storefront_reviews_operational', 'financial_accounts_operational', 'inventory_count_lines_operational', 'sales_attachments_operational', 'company_sales_settings_operational', 'storefront_calendar_exceptions_operational'] loop
        execute format('revoke all on public.%I from %I', v, r);
      end loop;
    end if;
  end loop;
end $$;

-- Column ACLs residuais (auto-expose) nas bases do conjunto:
-- revoga só o que o catálogo mostra concedido (sem WARNING).
do $$
declare r record;
begin
  for r in
    select c.relname, a.attname,
           coalesce(gr.rolname, 'public') as grantee,
           x.privilege_type
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(a.attacl) x
    left join pg_roles gr on gr.oid = x.grantee
    where n.nspname = 'public'
      and c.relname = any (array['customers', 'customer_contacts', 'customer_addresses', 'suppliers', 'supplier_contacts', 'sales_orders', 'sales_order_items', 'sales_order_payments', 'sales_order_events', 'stock_item_balances', 'stock_lots', 'stock_movement_lines', 'stock_operations', 'recipe_versions', 'product_variants', 'product_variant_price_history', 'purchase_orders', 'purchase_order_items', 'goods_receipts', 'goods_receipt_items', 'production_outputs', 'production_shopping_lists', 'production_shopping_list_items', 'product_images', 'recipe_images', 'storefront_settings', 'storefront_coupons', 'storefront_coupon_redemptions', 'storefront_checkout_quotes', 'storefront_orders', 'storefront_payment_events', 'storefront_reviews', 'financial_accounts', 'inventory_count_lines', 'sales_attachments', 'company_sales_settings', 'storefront_calendar_exceptions'])
      and a.attnum > 0 and not a.attisdropped
      and (x.grantee = 0
           or gr.rolname in ('anon', 'app_server', 'app_job',
                             'service_role', 'authenticator')
           or (gr.rolname = 'authenticated'
               and x.privilege_type = 'SELECT'))
  loop
    execute format('revoke %s (%I) on public.%I from %s',
      lower(r.privilege_type), r.attname, r.relname,
      case when r.grantee = 'public' then 'public'
           else quote_ident(r.grantee) end);
  end loop;
end $$;

-- SELECT por coluna nas NÃO sensíveis, gerado do catálogo
-- excluindo o mapa fechado A1 (208 pares tabela.coluna).
do $$
declare r record;
begin
  for r in
    with sensitive(tbl, col) as (values
      ('customers', 'name'),
      ('customers', 'legal_name'),
      ('customers', 'document'),
      ('customers', 'birthday_month'),
      ('customers', 'birthday_day'),
      ('customers', 'birthday_year'),
      ('customers', 'preferences'),
      ('customers', 'dietary_restrictions'),
      ('customers', 'notes'),
      ('customers', 'tags'),
      ('customers', 'marketing_consent_at'),
      ('customers', 'marketing_consent_source'),
      ('customers', 'legacy_id'),
      ('customer_contacts', 'value'),
      ('customer_contacts', 'normalized_value'),
      ('customer_contacts', 'notes'),
      ('customer_addresses', 'label'),
      ('customer_addresses', 'zip_code'),
      ('customer_addresses', 'street'),
      ('customer_addresses', 'number'),
      ('customer_addresses', 'complement'),
      ('customer_addresses', 'district'),
      ('customer_addresses', 'city'),
      ('customer_addresses', 'state'),
      ('customer_addresses', 'reference'),
      ('suppliers', 'phone'),
      ('suppliers', 'email'),
      ('suppliers', 'notes'),
      ('suppliers', 'legal_name'),
      ('suppliers', 'document'),
      ('suppliers', 'state_registration'),
      ('suppliers', 'address_street'),
      ('suppliers', 'address_number'),
      ('suppliers', 'address_complement'),
      ('suppliers', 'address_district'),
      ('suppliers', 'address_city'),
      ('suppliers', 'address_state'),
      ('suppliers', 'address_zip'),
      ('suppliers', 'payment_terms'),
      ('suppliers', 'min_order_value'),
      ('suppliers', 'delivery_fee'),
      ('supplier_contacts', 'name'),
      ('supplier_contacts', 'phone'),
      ('supplier_contacts', 'whatsapp'),
      ('supplier_contacts', 'email'),
      ('sales_orders', 'rejection_notes'),
      ('sales_orders', 'customer_snapshot'),
      ('sales_orders', 'delivery_address_snapshot'),
      ('sales_orders', 'settings_snapshot'),
      ('sales_orders', 'terms_snapshot'),
      ('sales_orders', 'subtotal_amount'),
      ('sales_orders', 'item_discount_amount'),
      ('sales_orders', 'order_discount_value'),
      ('sales_orders', 'order_discount_amount'),
      ('sales_orders', 'order_discount_reason'),
      ('sales_orders', 'delivery_fee_amount'),
      ('sales_orders', 'total_amount'),
      ('sales_orders', 'deposit_required_amount'),
      ('sales_orders', 'deposit_required_pct_snapshot'),
      ('sales_orders', 'deposit_waiver_reason'),
      ('sales_orders', 'notes'),
      ('sales_orders', 'internal_notes'),
      ('sales_orders', 'cancellation_notes'),
      ('sales_orders', 'idempotency_key'),
      ('sales_orders', 'payload_hash'),
      ('sales_orders', 'legacy_id'),
      ('sales_order_items', 'customization'),
      ('sales_order_items', 'notes'),
      ('sales_order_items', 'unit_price'),
      ('sales_order_items', 'gross_amount'),
      ('sales_order_items', 'discount_amount'),
      ('sales_order_items', 'net_amount'),
      ('sales_order_items', 'price_source'),
      ('sales_order_items', 'manual_price_reason'),
      ('sales_order_items', 'addon_snapshot'),
      ('sales_order_payments', 'amount'),
      ('sales_order_payments', 'external_reference'),
      ('sales_order_payments', 'notes'),
      ('sales_order_payments', 'proof_attachment_id'),
      ('sales_order_payments', 'idempotency_key'),
      ('sales_order_payments', 'payload_hash'),
      ('sales_order_payments', 'legacy_id'),
      ('sales_order_payments', 'fee_amount'),
      ('sales_order_events', 'reason'),
      ('sales_order_events', 'summary'),
      ('sales_order_events', 'idempotency_key'),
      ('stock_item_balances', 'average_unit_cost'),
      ('stock_item_balances', 'total_value'),
      ('stock_lots', 'acquisition_unit_cost'),
      ('stock_movement_lines', 'unit_cost'),
      ('stock_movement_lines', 'total_cost'),
      ('stock_movement_lines', 'average_cost_before'),
      ('stock_movement_lines', 'average_cost_after'),
      ('stock_operations', 'idempotency_key'),
      ('stock_operations', 'payload_hash'),
      ('stock_operations', 'reason_notes'),
      ('recipe_versions', 'packaging_cost'),
      ('recipe_versions', 'gas_cost'),
      ('recipe_versions', 'energy_cost'),
      ('recipe_versions', 'labor_rate'),
      ('recipe_versions', 'markup_pct'),
      ('recipe_versions', 'water_cost'),
      ('product_variants', 'price_override'),
      ('product_variants', 'target_markup_pct'),
      ('product_variants', 'pricing_payment_method_id'),
      ('product_variant_price_history', 'old_price'),
      ('product_variant_price_history', 'new_price'),
      ('product_variant_price_history', 'pricing_snapshot_id'),
      ('product_variant_price_history', 'reason'),
      ('purchase_orders', 'payment_terms'),
      ('purchase_orders', 'freight_amount'),
      ('purchase_orders', 'discount_amount'),
      ('purchase_orders', 'other_costs_amount'),
      ('purchase_orders', 'subtotal_amount'),
      ('purchase_orders', 'total_amount'),
      ('purchase_orders', 'notes'),
      ('purchase_orders', 'cancel_reason'),
      ('purchase_orders', 'idempotency_key'),
      ('purchase_orders', 'payload_hash'),
      ('purchase_order_items', 'package_price'),
      ('purchase_order_items', 'unit_price'),
      ('purchase_order_items', 'line_total'),
      ('goods_receipts', 'document_number'),
      ('goods_receipts', 'reason'),
      ('goods_receipts', 'notes'),
      ('goods_receipts', 'freight_amount'),
      ('goods_receipts', 'discount_amount'),
      ('goods_receipts', 'other_costs_amount'),
      ('goods_receipts', 'subtotal_amount'),
      ('goods_receipts', 'total_amount'),
      ('goods_receipts', 'idempotency_key'),
      ('goods_receipts', 'payload_hash'),
      ('goods_receipt_items', 'unit_price'),
      ('goods_receipt_items', 'goods_amount'),
      ('goods_receipt_items', 'allocated_freight'),
      ('goods_receipt_items', 'allocated_discount'),
      ('goods_receipt_items', 'allocated_other_costs'),
      ('goods_receipt_items', 'acquisition_total_amount'),
      ('goods_receipt_items', 'acquisition_unit_cost_base'),
      ('production_outputs', 'unit_cost'),
      ('production_outputs', 'idempotency_key'),
      ('production_outputs', 'payload_hash'),
      ('production_shopping_lists', 'scope'),
      ('production_shopping_lists', 'notes'),
      ('production_shopping_lists', 'idempotency_key'),
      ('production_shopping_lists', 'payload_hash'),
      ('production_shopping_list_items', 'supplier_name_snapshot'),
      ('production_shopping_list_items', 'package_price'),
      ('production_shopping_list_items', 'unit_price'),
      ('production_shopping_list_items', 'estimated_amount'),
      ('production_shopping_list_items', 'origins'),
      ('product_images', 'storage_path'),
      ('recipe_images', 'storage_path'),
      ('storefront_settings', 'logo_storage_path'),
      ('storefront_settings', 'whatsapp'),
      ('storefront_settings', 'instagram'),
      ('storefront_settings', 'pickup_address'),
      ('storefront_coupons', 'code'),
      ('storefront_coupons', 'value'),
      ('storefront_coupons', 'max_discount_amount'),
      ('storefront_coupons', 'min_subtotal_amount'),
      ('storefront_coupon_redemptions', 'contact_hash'),
      ('storefront_coupon_redemptions', 'discount_amount'),
      ('storefront_coupon_redemptions', 'shipping_discount_amount'),
      ('storefront_coupon_redemptions', 'idempotency_key'),
      ('storefront_checkout_quotes', 'token_hash'),
      ('storefront_checkout_quotes', 'cart'),
      ('storefront_checkout_quotes', 'cart_hash'),
      ('storefront_checkout_quotes', 'coupon_code'),
      ('storefront_checkout_quotes', 'subtotal_amount'),
      ('storefront_checkout_quotes', 'addons_amount'),
      ('storefront_checkout_quotes', 'discount_amount'),
      ('storefront_checkout_quotes', 'shipping_discount_amount'),
      ('storefront_checkout_quotes', 'delivery_fee_amount'),
      ('storefront_checkout_quotes', 'total_amount'),
      ('storefront_checkout_quotes', 'deposit_amount'),
      ('storefront_checkout_quotes', 'snapshot'),
      ('storefront_orders', 'tracking_token_hash'),
      ('storefront_orders', 'deposit_amount'),
      ('storefront_orders', 'proof_attachment_id'),
      ('storefront_orders', 'settings_snapshot'),
      ('storefront_orders', 'idempotency_key'),
      ('storefront_orders', 'payload_hash'),
      ('storefront_orders', 'verification_external_reference'),
      ('storefront_orders', 'proof_rejection_reason'),
      ('storefront_payment_events', 'reason'),
      ('storefront_payment_events', 'attachment_id'),
      ('storefront_payment_events', 'payment_id'),
      ('storefront_payment_events', 'idempotency_key'),
      ('storefront_payment_events', 'payload_hash'),
      ('storefront_payment_events', 'metadata'),
      ('storefront_reviews', 'moderation_reason'),
      ('storefront_reviews', 'idempotency_key'),
      ('storefront_reviews', 'payload_hash'),
      ('financial_accounts', 'opening_balance'),
      ('financial_accounts', 'notes'),
      ('inventory_count_lines', 'expected_qty'),
      ('sales_attachments', 'storage_path'),
      ('sales_attachments', 'original_name'),
      ('sales_attachments', 'sha256'),
      ('sales_attachments', 'legacy_id'),
      ('sales_attachments', 'delete_reason'),
      ('company_sales_settings', 'deposit_required_pct'),
      ('company_sales_settings', 'deposit_min_amount'),
      ('company_sales_settings', 'default_delivery_fee'),
      ('company_sales_settings', 'discount_limit_pct'),
      ('company_sales_settings', 'message_templates'),
      ('storefront_calendar_exceptions', 'internal_reason')),
    tables(tbl) as (values
      ('customers'),
      ('customer_contacts'),
      ('customer_addresses'),
      ('suppliers'),
      ('supplier_contacts'),
      ('sales_orders'),
      ('sales_order_items'),
      ('sales_order_payments'),
      ('sales_order_events'),
      ('stock_item_balances'),
      ('stock_lots'),
      ('stock_movement_lines'),
      ('stock_operations'),
      ('recipe_versions'),
      ('product_variants'),
      ('product_variant_price_history'),
      ('purchase_orders'),
      ('purchase_order_items'),
      ('goods_receipts'),
      ('goods_receipt_items'),
      ('production_outputs'),
      ('production_shopping_lists'),
      ('production_shopping_list_items'),
      ('product_images'),
      ('recipe_images'),
      ('storefront_settings'),
      ('storefront_coupons'),
      ('storefront_coupon_redemptions'),
      ('storefront_checkout_quotes'),
      ('storefront_orders'),
      ('storefront_payment_events'),
      ('storefront_reviews'),
      ('financial_accounts'),
      ('inventory_count_lines'),
      ('sales_attachments'),
      ('company_sales_settings'),
      ('storefront_calendar_exceptions'))
    select t.tbl,
           string_agg(quote_ident(a.attname), ', '
                      order by a.attnum) as cols
    from tables t
    join pg_class c on c.relname = t.tbl
    join pg_namespace n on n.oid = c.relnamespace
         and n.nspname = 'public'
    join pg_attribute a on a.attrelid = c.oid
         and a.attnum > 0 and not a.attisdropped
    where not exists (select 1 from sensitive s
                      where s.tbl = t.tbl and s.col = a.attname)
    group by t.tbl
  loop
    execute format('grant select (%s) on public.%I '
                   'to authenticated', r.cols, r.tbl);
  end loop;
end $$;

-- --------------------------------- computação/busca definer
-- Ator positivo sempre; sem acesso = 42501 (não NULL que
-- disfarça negação). search_path fixo, EXECUTE só
-- authenticated (exceção: custo do movimento também é da
-- loja, no checkout da própria empresa).

-- Custo direto por lote da ficha (mesma conta de
-- production-materials: embalagem+gás+energia+mão de obra;
-- água/indiretos fora). Writer opera produção sem ler custo
-- unitário/margem da ficha pela view.
create or replace function app.production_batch_direct_cost(
  p_company_id uuid, p_recipe_version_id uuid)
returns numeric language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_cost numeric;
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select v.packaging_cost + v.gas_cost + v.energy_cost
         + v.labor_minutes / 60.0 * coalesce(v.labor_rate, 0)
    into v_cost
    from public.recipe_versions v
   where v.company_id = p_company_id
     and v.id = p_recipe_version_id;
  return v_cost;
end $$;

-- Preços dos itens do pedido de compra p/ quem opera a compra
-- (custo continua mascarado na view p/ member sem liberação).
create or replace function app.purchase_order_item_prices(
  p_company_id uuid, p_purchase_order_id uuid)
returns table (id uuid, package_price numeric,
               unit_price numeric, line_total numeric)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select i.id, i.package_price, i.unit_price, i.line_total
      from public.purchase_order_items i
     where i.company_id = p_company_id
       and i.purchase_order_id = p_purchase_order_id
     order by i.line_number, i.id;
end $$;

-- Custo total do movimento de estoque (soma das linhas) p/
-- writer e p/ loja da própria empresa; linha a linha segue
-- mascarada (costs) na view.
create or replace function app.stock_movement_total_cost(
  p_company_id uuid, p_operation_id uuid)
returns numeric language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_total numeric;
begin
  if not (app.is_writer(p_company_id)
          or app.is_storefront_for(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if not exists (select 1 from public.stock_operations o
                  where o.company_id = p_company_id
                    and o.id = p_operation_id) then
    return null;
  end if;
  select coalesce(sum(l.total_cost), 0) into v_total
    from public.stock_movement_lines l
   where l.company_id = p_company_id
     and l.operation_id = p_operation_id;
  return v_total;
end $$;

-- Busca por documento exato (dígitos) sem expor o documento:
-- devolve só a máscara. Writer; viewer/loja não enumeram.
create or replace function app.find_customers_by_document(
  p_company_id uuid, p_document text)
returns table (id uuid, name text, status text,
               document_masked text)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare
  v_digits text := regexp_replace(coalesce(p_document, ''),
                                  '\D', '', 'g');
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_digits = '' then
    return;
  end if;
  return query
    select c.id, c.name, c.status, app.mask_document(c.document)
      from public.customers c
     where c.company_id = p_company_id
       and c.deleted_at is null
       and c.document is not null
       and regexp_replace(c.document, '\D', '', 'g') = v_digits
     order by c.created_at, c.id;
end $$;

create or replace function app.find_suppliers_by_document(
  p_company_id uuid, p_document text)
returns table (id uuid, name text, status text,
               document_masked text)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare
  v_digits text := regexp_replace(coalesce(p_document, ''),
                                  '\D', '', 'g');
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_digits = '' then
    return;
  end if;
  return query
    select s.id, s.name,
           case when s.is_active then 'ativo' else 'inativo' end,
           app.mask_document(s.document)
      from public.suppliers s
     where s.company_id = p_company_id
       and s.deleted_at is null
       and s.document is not null
       and regexp_replace(s.document, '\D', '', 'g') = v_digits
     order by s.created_at, s.id;
end $$;

-- storage_path de imagem interna: admin lê pela view; writer
-- obtém o caminho p/ servir a imagem sem SELECT na coluna.
create or replace function app.image_storage_path(
  p_company_id uuid, p_kind text, p_image_id uuid)
returns text language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_path text;
begin
  if not (app.is_writer(p_company_id)
          or (app.actor_role(p_company_id) = 'viewer'
              and app.viewer_operational_allowed(p_company_id))) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_kind = 'product' then
    select i.storage_path into v_path
      from public.product_images i
     where i.company_id = p_company_id and i.id = p_image_id
       and i.deleted_at is null;
  elsif p_kind = 'recipe' then
    select i.storage_path into v_path
      from public.recipe_images i
     where i.company_id = p_company_id and i.id = p_image_id
       and i.deleted_at is null;
  else
    raise exception 'tipo_invalido' using errcode = '22023';
  end if;
  return v_path;
end $$;

-- storage_path de anexo da encomenda: comprovante é
-- financeiro (owner/admin ou member com liberação);
-- referência/outro é operacional do writer. Viewer nunca.
create or replace function app.sales_attachment_storage_path(
  p_company_id uuid, p_attachment_id uuid)
returns text language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare
  v_purpose text;
  v_path text;
begin
  if not (app.can_read_financial(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select a.purpose, a.storage_path into v_purpose, v_path
    from public.sales_attachments a
   where a.company_id = p_company_id and a.id = p_attachment_id
     and a.deleted_at is null;
  if v_purpose is null then
    return null;
  end if;
  if v_purpose = 'comprovante'
     and not app.can_read_financial(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return v_path;
end $$;


-- Computação interna que precisa de valor sensível sem expô-lo
-- no shape: taxa do pagamento (integração financeira posta o
-- líquido mesmo quando member sem liberação registrou) e
-- existência de divergência na contagem cega (validação de
-- motivo sem revelar o esperado a quem conta).
create or replace function app.sales_payment_fee(
  p_company_id uuid, p_payment_id uuid)
returns numeric language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_fee numeric;
begin
  if not (app.is_writer(p_company_id)
          or app.is_storefront_for(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select p.fee_amount into v_fee
    from public.sales_order_payments p
   where p.company_id = p_company_id and p.id = p_payment_id;
  return v_fee;
end $$;

create or replace function app.inventory_line_has_divergence(
  p_company_id uuid, p_line_id uuid)
returns boolean language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v boolean;
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select coalesce(l.recount_qty, l.counted_qty) is not null
         and coalesce(l.recount_qty, l.counted_qty)
             <> l.expected_qty
    into v
    from public.inventory_count_lines l
   where l.company_id = p_company_id and l.id = p_line_id;
  return coalesce(v, false);
end $$;

create or replace function app.inventory_line_divergence_qty(
  p_company_id uuid, p_line_id uuid)
returns numeric language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v numeric;
begin
  if not (app.is_writer(p_company_id)
          or (app.actor_role(p_company_id) = 'viewer'
              and app.viewer_operational_allowed(p_company_id))) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select coalesce(l.recount_qty, l.counted_qty) - l.expected_qty
    into v
    from public.inventory_count_lines l
   where l.company_id = p_company_id and l.id = p_line_id;
  return v;
end $$;

create or replace function app.goods_receipt_amounts(
  p_company_id uuid, p_receipt_id uuid)
returns table (total_amount numeric, freight_amount numeric,
  discount_amount numeric, other_costs_amount numeric)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select gr.total_amount, gr.freight_amount,
           gr.discount_amount, gr.other_costs_amount
      from public.goods_receipts gr
     where gr.company_id = p_company_id and gr.id = p_receipt_id;
end $$;

create or replace function app.storefront_proof_attachment(
  p_company_id uuid, p_storefront_order_id uuid)
returns uuid language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v uuid;
begin
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select so.proof_attachment_id into v
    from public.storefront_orders so
   where so.company_id = p_company_id
     and so.id = p_storefront_order_id;
  return v;
end $$;

revoke all on function
  app.production_batch_direct_cost(uuid, uuid),
  app.purchase_order_item_prices(uuid, uuid),
  app.find_customers_by_document(uuid, text),
  app.find_suppliers_by_document(uuid, text),
  app.image_storage_path(uuid, text, uuid),
  app.sales_attachment_storage_path(uuid, uuid),
  app.inventory_line_has_divergence(uuid, uuid),
  app.inventory_line_divergence_qty(uuid, uuid),
  app.goods_receipt_amounts(uuid, uuid),
  app.storefront_proof_attachment(uuid, uuid)
  from public, anon, storefront_server, app_server, app_job;
grant execute on function
  app.production_batch_direct_cost(uuid, uuid),
  app.purchase_order_item_prices(uuid, uuid),
  app.find_customers_by_document(uuid, text),
  app.find_suppliers_by_document(uuid, text),
  app.image_storage_path(uuid, text, uuid),
  app.sales_attachment_storage_path(uuid, uuid),
  app.inventory_line_has_divergence(uuid, uuid),
  app.inventory_line_divergence_qty(uuid, uuid),
  app.goods_receipt_amounts(uuid, uuid),
  app.storefront_proof_attachment(uuid, uuid)
  to authenticated;
revoke all on function app.stock_movement_total_cost(uuid, uuid),
  app.sales_payment_fee(uuid, uuid)
  from public, anon, app_server, app_job;
grant execute on function app.stock_movement_total_cost(uuid, uuid),
  app.sales_payment_fee(uuid, uuid)
  to authenticated, storefront_server;

-- Papéis do provedor sem EXECUTE nas funções novas/corrigidas.
do $$
declare r text; v text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      foreach v in array array[
        'app.can_read_commercial(uuid)',
        'app.can_read_order_values(uuid)',
        'app.can_read_contacts(uuid)',
        'app.viewer_operational_allowed(uuid)',
        'app.mask_document(text)',
        'app.production_batch_direct_cost(uuid, uuid)',
        'app.purchase_order_item_prices(uuid, uuid)',
        'app.stock_movement_total_cost(uuid, uuid)',
        'app.find_customers_by_document(uuid, text)',
        'app.find_suppliers_by_document(uuid, text)',
        'app.image_storage_path(uuid, text, uuid)',
        'app.sales_attachment_storage_path(uuid, uuid)',
        'app.sales_payment_fee(uuid, uuid)',
        'app.inventory_line_has_divergence(uuid, uuid)',
        'app.inventory_line_divergence_qty(uuid, uuid)',
        'app.goods_receipt_amounts(uuid, uuid)',
        'app.storefront_proof_attachment(uuid, uuid)']
      loop
        execute format('revoke all on function %s from %I', v, r);
      end loop;
    end if;
  end loop;
end $$;

-- Saldo de conta financeira: a view derivada (024) era
-- security_invoker e somava opening_balance — com a base
-- fechada, quebrava para todos. Recriada security_barrier do
-- app_owner, escopo de membro e valores só com capacidade
-- financeira (member sem liberação/viewer: NULL).
drop view public.financial_account_balances;
create view public.financial_account_balances
with (security_barrier = true) as
select a.company_id, a.id as account_id,
  case when app.can_read_financial(a.company_id) then
    a.opening_balance
      + coalesce(sum(case when s.direction = 'entrada'
          then s.amount else -s.amount end), 0) end as balance,
  case when app.can_read_financial(a.company_id) then
    coalesce(sum(case when s.direction = 'entrada'
        then s.amount else 0 end), 0) end as total_in,
  case when app.can_read_financial(a.company_id) then
    coalesce(sum(case when s.direction = 'saida'
        then s.amount else 0 end), 0) end as total_out,
  count(s.id) as settlements_count
from public.financial_accounts a
left join public.financial_settlements s
  on s.company_id = a.company_id and s.account_id = a.id
where app.is_company_member(a.company_id)
group by a.company_id, a.id, a.opening_balance;
revoke all on public.financial_account_balances
  from public, anon, storefront_server;
grant select on public.financial_account_balances
  to authenticated;

-- ------------------------------------------------- asserção final
-- A migration não confia em si mesma: resíduo detectável
-- aborta dentro da transação (trava de inventário confere
-- de novo fora, scripts/db-inventory.mjs).
do $$
declare v_bad text;
begin
  -- Mapa fechado confere com o catálogo (deriva aborta).
  select string_agg(s.tbl || '.' || s.col, ', ') into v_bad
    from (values
      ('customers', 'name'),
      ('customers', 'legal_name'),
      ('customers', 'document'),
      ('customers', 'birthday_month'),
      ('customers', 'birthday_day'),
      ('customers', 'birthday_year'),
      ('customers', 'preferences'),
      ('customers', 'dietary_restrictions'),
      ('customers', 'notes'),
      ('customers', 'tags'),
      ('customers', 'marketing_consent_at'),
      ('customers', 'marketing_consent_source'),
      ('customers', 'legacy_id'),
      ('customer_contacts', 'value'),
      ('customer_contacts', 'normalized_value'),
      ('customer_contacts', 'notes'),
      ('customer_addresses', 'label'),
      ('customer_addresses', 'zip_code'),
      ('customer_addresses', 'street'),
      ('customer_addresses', 'number'),
      ('customer_addresses', 'complement'),
      ('customer_addresses', 'district'),
      ('customer_addresses', 'city'),
      ('customer_addresses', 'state'),
      ('customer_addresses', 'reference'),
      ('suppliers', 'phone'),
      ('suppliers', 'email'),
      ('suppliers', 'notes'),
      ('suppliers', 'legal_name'),
      ('suppliers', 'document'),
      ('suppliers', 'state_registration'),
      ('suppliers', 'address_street'),
      ('suppliers', 'address_number'),
      ('suppliers', 'address_complement'),
      ('suppliers', 'address_district'),
      ('suppliers', 'address_city'),
      ('suppliers', 'address_state'),
      ('suppliers', 'address_zip'),
      ('suppliers', 'payment_terms'),
      ('suppliers', 'min_order_value'),
      ('suppliers', 'delivery_fee'),
      ('supplier_contacts', 'name'),
      ('supplier_contacts', 'phone'),
      ('supplier_contacts', 'whatsapp'),
      ('supplier_contacts', 'email'),
      ('sales_orders', 'rejection_notes'),
      ('sales_orders', 'customer_snapshot'),
      ('sales_orders', 'delivery_address_snapshot'),
      ('sales_orders', 'settings_snapshot'),
      ('sales_orders', 'terms_snapshot'),
      ('sales_orders', 'subtotal_amount'),
      ('sales_orders', 'item_discount_amount'),
      ('sales_orders', 'order_discount_value'),
      ('sales_orders', 'order_discount_amount'),
      ('sales_orders', 'order_discount_reason'),
      ('sales_orders', 'delivery_fee_amount'),
      ('sales_orders', 'total_amount'),
      ('sales_orders', 'deposit_required_amount'),
      ('sales_orders', 'deposit_required_pct_snapshot'),
      ('sales_orders', 'deposit_waiver_reason'),
      ('sales_orders', 'notes'),
      ('sales_orders', 'internal_notes'),
      ('sales_orders', 'cancellation_notes'),
      ('sales_orders', 'idempotency_key'),
      ('sales_orders', 'payload_hash'),
      ('sales_orders', 'legacy_id'),
      ('sales_order_items', 'customization'),
      ('sales_order_items', 'notes'),
      ('sales_order_items', 'unit_price'),
      ('sales_order_items', 'gross_amount'),
      ('sales_order_items', 'discount_amount'),
      ('sales_order_items', 'net_amount'),
      ('sales_order_items', 'price_source'),
      ('sales_order_items', 'manual_price_reason'),
      ('sales_order_items', 'addon_snapshot'),
      ('sales_order_payments', 'amount'),
      ('sales_order_payments', 'external_reference'),
      ('sales_order_payments', 'notes'),
      ('sales_order_payments', 'proof_attachment_id'),
      ('sales_order_payments', 'idempotency_key'),
      ('sales_order_payments', 'payload_hash'),
      ('sales_order_payments', 'legacy_id'),
      ('sales_order_payments', 'fee_amount'),
      ('sales_order_events', 'reason'),
      ('sales_order_events', 'summary'),
      ('sales_order_events', 'idempotency_key'),
      ('stock_item_balances', 'average_unit_cost'),
      ('stock_item_balances', 'total_value'),
      ('stock_lots', 'acquisition_unit_cost'),
      ('stock_movement_lines', 'unit_cost'),
      ('stock_movement_lines', 'total_cost'),
      ('stock_movement_lines', 'average_cost_before'),
      ('stock_movement_lines', 'average_cost_after'),
      ('stock_operations', 'idempotency_key'),
      ('stock_operations', 'payload_hash'),
      ('stock_operations', 'reason_notes'),
      ('recipe_versions', 'packaging_cost'),
      ('recipe_versions', 'gas_cost'),
      ('recipe_versions', 'energy_cost'),
      ('recipe_versions', 'labor_rate'),
      ('recipe_versions', 'markup_pct'),
      ('recipe_versions', 'water_cost'),
      ('product_variants', 'price_override'),
      ('product_variants', 'target_markup_pct'),
      ('product_variants', 'pricing_payment_method_id'),
      ('product_variant_price_history', 'old_price'),
      ('product_variant_price_history', 'new_price'),
      ('product_variant_price_history', 'pricing_snapshot_id'),
      ('product_variant_price_history', 'reason'),
      ('purchase_orders', 'payment_terms'),
      ('purchase_orders', 'freight_amount'),
      ('purchase_orders', 'discount_amount'),
      ('purchase_orders', 'other_costs_amount'),
      ('purchase_orders', 'subtotal_amount'),
      ('purchase_orders', 'total_amount'),
      ('purchase_orders', 'notes'),
      ('purchase_orders', 'cancel_reason'),
      ('purchase_orders', 'idempotency_key'),
      ('purchase_orders', 'payload_hash'),
      ('purchase_order_items', 'package_price'),
      ('purchase_order_items', 'unit_price'),
      ('purchase_order_items', 'line_total'),
      ('goods_receipts', 'document_number'),
      ('goods_receipts', 'reason'),
      ('goods_receipts', 'notes'),
      ('goods_receipts', 'freight_amount'),
      ('goods_receipts', 'discount_amount'),
      ('goods_receipts', 'other_costs_amount'),
      ('goods_receipts', 'subtotal_amount'),
      ('goods_receipts', 'total_amount'),
      ('goods_receipts', 'idempotency_key'),
      ('goods_receipts', 'payload_hash'),
      ('goods_receipt_items', 'unit_price'),
      ('goods_receipt_items', 'goods_amount'),
      ('goods_receipt_items', 'allocated_freight'),
      ('goods_receipt_items', 'allocated_discount'),
      ('goods_receipt_items', 'allocated_other_costs'),
      ('goods_receipt_items', 'acquisition_total_amount'),
      ('goods_receipt_items', 'acquisition_unit_cost_base'),
      ('production_outputs', 'unit_cost'),
      ('production_outputs', 'idempotency_key'),
      ('production_outputs', 'payload_hash'),
      ('production_shopping_lists', 'scope'),
      ('production_shopping_lists', 'notes'),
      ('production_shopping_lists', 'idempotency_key'),
      ('production_shopping_lists', 'payload_hash'),
      ('production_shopping_list_items', 'supplier_name_snapshot'),
      ('production_shopping_list_items', 'package_price'),
      ('production_shopping_list_items', 'unit_price'),
      ('production_shopping_list_items', 'estimated_amount'),
      ('production_shopping_list_items', 'origins'),
      ('product_images', 'storage_path'),
      ('recipe_images', 'storage_path'),
      ('storefront_settings', 'logo_storage_path'),
      ('storefront_settings', 'whatsapp'),
      ('storefront_settings', 'instagram'),
      ('storefront_settings', 'pickup_address'),
      ('storefront_coupons', 'code'),
      ('storefront_coupons', 'value'),
      ('storefront_coupons', 'max_discount_amount'),
      ('storefront_coupons', 'min_subtotal_amount'),
      ('storefront_coupon_redemptions', 'contact_hash'),
      ('storefront_coupon_redemptions', 'discount_amount'),
      ('storefront_coupon_redemptions', 'shipping_discount_amount'),
      ('storefront_coupon_redemptions', 'idempotency_key'),
      ('storefront_checkout_quotes', 'token_hash'),
      ('storefront_checkout_quotes', 'cart'),
      ('storefront_checkout_quotes', 'cart_hash'),
      ('storefront_checkout_quotes', 'coupon_code'),
      ('storefront_checkout_quotes', 'subtotal_amount'),
      ('storefront_checkout_quotes', 'addons_amount'),
      ('storefront_checkout_quotes', 'discount_amount'),
      ('storefront_checkout_quotes', 'shipping_discount_amount'),
      ('storefront_checkout_quotes', 'delivery_fee_amount'),
      ('storefront_checkout_quotes', 'total_amount'),
      ('storefront_checkout_quotes', 'deposit_amount'),
      ('storefront_checkout_quotes', 'snapshot'),
      ('storefront_orders', 'tracking_token_hash'),
      ('storefront_orders', 'deposit_amount'),
      ('storefront_orders', 'proof_attachment_id'),
      ('storefront_orders', 'settings_snapshot'),
      ('storefront_orders', 'idempotency_key'),
      ('storefront_orders', 'payload_hash'),
      ('storefront_orders', 'verification_external_reference'),
      ('storefront_orders', 'proof_rejection_reason'),
      ('storefront_payment_events', 'reason'),
      ('storefront_payment_events', 'attachment_id'),
      ('storefront_payment_events', 'payment_id'),
      ('storefront_payment_events', 'idempotency_key'),
      ('storefront_payment_events', 'payload_hash'),
      ('storefront_payment_events', 'metadata'),
      ('storefront_reviews', 'moderation_reason'),
      ('storefront_reviews', 'idempotency_key'),
      ('storefront_reviews', 'payload_hash'),
      ('financial_accounts', 'opening_balance'),
      ('financial_accounts', 'notes'),
      ('inventory_count_lines', 'expected_qty'),
      ('sales_attachments', 'storage_path'),
      ('sales_attachments', 'original_name'),
      ('sales_attachments', 'sha256'),
      ('sales_attachments', 'legacy_id'),
      ('sales_attachments', 'delete_reason'),
      ('company_sales_settings', 'deposit_required_pct'),
      ('company_sales_settings', 'deposit_min_amount'),
      ('company_sales_settings', 'default_delivery_fee'),
      ('company_sales_settings', 'discount_limit_pct'),
      ('company_sales_settings', 'message_templates'),
      ('storefront_calendar_exceptions', 'internal_reason')) s(tbl, col)
   where not exists (
     select 1 from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
          and n.nspname = 'public'
     join pg_attribute a on a.attrelid = c.oid
          and a.attname = s.col and a.attnum > 0
          and not a.attisdropped
     where c.relname = s.tbl);
  if v_bad is not null then
    raise exception 'mapa A1 diverge do catálogo: %', v_bad;
  end if;

  -- authenticated sem SELECT (tabela ou coluna) em sensível.
  select string_agg(s.tbl || '.' || s.col, ', ') into v_bad
    from (values
      ('customers', 'name'),
      ('customers', 'legal_name'),
      ('customers', 'document'),
      ('customers', 'birthday_month'),
      ('customers', 'birthday_day'),
      ('customers', 'birthday_year'),
      ('customers', 'preferences'),
      ('customers', 'dietary_restrictions'),
      ('customers', 'notes'),
      ('customers', 'tags'),
      ('customers', 'marketing_consent_at'),
      ('customers', 'marketing_consent_source'),
      ('customers', 'legacy_id'),
      ('customer_contacts', 'value'),
      ('customer_contacts', 'normalized_value'),
      ('customer_contacts', 'notes'),
      ('customer_addresses', 'label'),
      ('customer_addresses', 'zip_code'),
      ('customer_addresses', 'street'),
      ('customer_addresses', 'number'),
      ('customer_addresses', 'complement'),
      ('customer_addresses', 'district'),
      ('customer_addresses', 'city'),
      ('customer_addresses', 'state'),
      ('customer_addresses', 'reference'),
      ('suppliers', 'phone'),
      ('suppliers', 'email'),
      ('suppliers', 'notes'),
      ('suppliers', 'legal_name'),
      ('suppliers', 'document'),
      ('suppliers', 'state_registration'),
      ('suppliers', 'address_street'),
      ('suppliers', 'address_number'),
      ('suppliers', 'address_complement'),
      ('suppliers', 'address_district'),
      ('suppliers', 'address_city'),
      ('suppliers', 'address_state'),
      ('suppliers', 'address_zip'),
      ('suppliers', 'payment_terms'),
      ('suppliers', 'min_order_value'),
      ('suppliers', 'delivery_fee'),
      ('supplier_contacts', 'name'),
      ('supplier_contacts', 'phone'),
      ('supplier_contacts', 'whatsapp'),
      ('supplier_contacts', 'email'),
      ('sales_orders', 'rejection_notes'),
      ('sales_orders', 'customer_snapshot'),
      ('sales_orders', 'delivery_address_snapshot'),
      ('sales_orders', 'settings_snapshot'),
      ('sales_orders', 'terms_snapshot'),
      ('sales_orders', 'subtotal_amount'),
      ('sales_orders', 'item_discount_amount'),
      ('sales_orders', 'order_discount_value'),
      ('sales_orders', 'order_discount_amount'),
      ('sales_orders', 'order_discount_reason'),
      ('sales_orders', 'delivery_fee_amount'),
      ('sales_orders', 'total_amount'),
      ('sales_orders', 'deposit_required_amount'),
      ('sales_orders', 'deposit_required_pct_snapshot'),
      ('sales_orders', 'deposit_waiver_reason'),
      ('sales_orders', 'notes'),
      ('sales_orders', 'internal_notes'),
      ('sales_orders', 'cancellation_notes'),
      ('sales_orders', 'idempotency_key'),
      ('sales_orders', 'payload_hash'),
      ('sales_orders', 'legacy_id'),
      ('sales_order_items', 'customization'),
      ('sales_order_items', 'notes'),
      ('sales_order_items', 'unit_price'),
      ('sales_order_items', 'gross_amount'),
      ('sales_order_items', 'discount_amount'),
      ('sales_order_items', 'net_amount'),
      ('sales_order_items', 'price_source'),
      ('sales_order_items', 'manual_price_reason'),
      ('sales_order_items', 'addon_snapshot'),
      ('sales_order_payments', 'amount'),
      ('sales_order_payments', 'external_reference'),
      ('sales_order_payments', 'notes'),
      ('sales_order_payments', 'proof_attachment_id'),
      ('sales_order_payments', 'idempotency_key'),
      ('sales_order_payments', 'payload_hash'),
      ('sales_order_payments', 'legacy_id'),
      ('sales_order_payments', 'fee_amount'),
      ('sales_order_events', 'reason'),
      ('sales_order_events', 'summary'),
      ('sales_order_events', 'idempotency_key'),
      ('stock_item_balances', 'average_unit_cost'),
      ('stock_item_balances', 'total_value'),
      ('stock_lots', 'acquisition_unit_cost'),
      ('stock_movement_lines', 'unit_cost'),
      ('stock_movement_lines', 'total_cost'),
      ('stock_movement_lines', 'average_cost_before'),
      ('stock_movement_lines', 'average_cost_after'),
      ('stock_operations', 'idempotency_key'),
      ('stock_operations', 'payload_hash'),
      ('stock_operations', 'reason_notes'),
      ('recipe_versions', 'packaging_cost'),
      ('recipe_versions', 'gas_cost'),
      ('recipe_versions', 'energy_cost'),
      ('recipe_versions', 'labor_rate'),
      ('recipe_versions', 'markup_pct'),
      ('recipe_versions', 'water_cost'),
      ('product_variants', 'price_override'),
      ('product_variants', 'target_markup_pct'),
      ('product_variants', 'pricing_payment_method_id'),
      ('product_variant_price_history', 'old_price'),
      ('product_variant_price_history', 'new_price'),
      ('product_variant_price_history', 'pricing_snapshot_id'),
      ('product_variant_price_history', 'reason'),
      ('purchase_orders', 'payment_terms'),
      ('purchase_orders', 'freight_amount'),
      ('purchase_orders', 'discount_amount'),
      ('purchase_orders', 'other_costs_amount'),
      ('purchase_orders', 'subtotal_amount'),
      ('purchase_orders', 'total_amount'),
      ('purchase_orders', 'notes'),
      ('purchase_orders', 'cancel_reason'),
      ('purchase_orders', 'idempotency_key'),
      ('purchase_orders', 'payload_hash'),
      ('purchase_order_items', 'package_price'),
      ('purchase_order_items', 'unit_price'),
      ('purchase_order_items', 'line_total'),
      ('goods_receipts', 'document_number'),
      ('goods_receipts', 'reason'),
      ('goods_receipts', 'notes'),
      ('goods_receipts', 'freight_amount'),
      ('goods_receipts', 'discount_amount'),
      ('goods_receipts', 'other_costs_amount'),
      ('goods_receipts', 'subtotal_amount'),
      ('goods_receipts', 'total_amount'),
      ('goods_receipts', 'idempotency_key'),
      ('goods_receipts', 'payload_hash'),
      ('goods_receipt_items', 'unit_price'),
      ('goods_receipt_items', 'goods_amount'),
      ('goods_receipt_items', 'allocated_freight'),
      ('goods_receipt_items', 'allocated_discount'),
      ('goods_receipt_items', 'allocated_other_costs'),
      ('goods_receipt_items', 'acquisition_total_amount'),
      ('goods_receipt_items', 'acquisition_unit_cost_base'),
      ('production_outputs', 'unit_cost'),
      ('production_outputs', 'idempotency_key'),
      ('production_outputs', 'payload_hash'),
      ('production_shopping_lists', 'scope'),
      ('production_shopping_lists', 'notes'),
      ('production_shopping_lists', 'idempotency_key'),
      ('production_shopping_lists', 'payload_hash'),
      ('production_shopping_list_items', 'supplier_name_snapshot'),
      ('production_shopping_list_items', 'package_price'),
      ('production_shopping_list_items', 'unit_price'),
      ('production_shopping_list_items', 'estimated_amount'),
      ('production_shopping_list_items', 'origins'),
      ('product_images', 'storage_path'),
      ('recipe_images', 'storage_path'),
      ('storefront_settings', 'logo_storage_path'),
      ('storefront_settings', 'whatsapp'),
      ('storefront_settings', 'instagram'),
      ('storefront_settings', 'pickup_address'),
      ('storefront_coupons', 'code'),
      ('storefront_coupons', 'value'),
      ('storefront_coupons', 'max_discount_amount'),
      ('storefront_coupons', 'min_subtotal_amount'),
      ('storefront_coupon_redemptions', 'contact_hash'),
      ('storefront_coupon_redemptions', 'discount_amount'),
      ('storefront_coupon_redemptions', 'shipping_discount_amount'),
      ('storefront_coupon_redemptions', 'idempotency_key'),
      ('storefront_checkout_quotes', 'token_hash'),
      ('storefront_checkout_quotes', 'cart'),
      ('storefront_checkout_quotes', 'cart_hash'),
      ('storefront_checkout_quotes', 'coupon_code'),
      ('storefront_checkout_quotes', 'subtotal_amount'),
      ('storefront_checkout_quotes', 'addons_amount'),
      ('storefront_checkout_quotes', 'discount_amount'),
      ('storefront_checkout_quotes', 'shipping_discount_amount'),
      ('storefront_checkout_quotes', 'delivery_fee_amount'),
      ('storefront_checkout_quotes', 'total_amount'),
      ('storefront_checkout_quotes', 'deposit_amount'),
      ('storefront_checkout_quotes', 'snapshot'),
      ('storefront_orders', 'tracking_token_hash'),
      ('storefront_orders', 'deposit_amount'),
      ('storefront_orders', 'proof_attachment_id'),
      ('storefront_orders', 'settings_snapshot'),
      ('storefront_orders', 'idempotency_key'),
      ('storefront_orders', 'payload_hash'),
      ('storefront_orders', 'verification_external_reference'),
      ('storefront_orders', 'proof_rejection_reason'),
      ('storefront_payment_events', 'reason'),
      ('storefront_payment_events', 'attachment_id'),
      ('storefront_payment_events', 'payment_id'),
      ('storefront_payment_events', 'idempotency_key'),
      ('storefront_payment_events', 'payload_hash'),
      ('storefront_payment_events', 'metadata'),
      ('storefront_reviews', 'moderation_reason'),
      ('storefront_reviews', 'idempotency_key'),
      ('storefront_reviews', 'payload_hash'),
      ('financial_accounts', 'opening_balance'),
      ('financial_accounts', 'notes'),
      ('inventory_count_lines', 'expected_qty'),
      ('sales_attachments', 'storage_path'),
      ('sales_attachments', 'original_name'),
      ('sales_attachments', 'sha256'),
      ('sales_attachments', 'legacy_id'),
      ('sales_attachments', 'delete_reason'),
      ('company_sales_settings', 'deposit_required_pct'),
      ('company_sales_settings', 'deposit_min_amount'),
      ('company_sales_settings', 'default_delivery_fee'),
      ('company_sales_settings', 'discount_limit_pct'),
      ('company_sales_settings', 'message_templates'),
      ('storefront_calendar_exceptions', 'internal_reason')) s(tbl, col)
   where has_column_privilege('authenticated',
           ('public.' || s.tbl)::regclass, s.col, 'SELECT');
  if v_bad is not null then
    raise exception
      'authenticated mantém SELECT em coluna sensível A1: %',
      v_bad;
  end if;

  -- Views do conjunto: existem, security_barrier, app_owner.
  select string_agg(v, ', ') into v_bad
    from unnest(array['customers_operational', 'customer_contacts_operational', 'customer_addresses_operational', 'suppliers_operational', 'supplier_contacts_operational', 'sales_orders_operational', 'sales_order_items_operational', 'sales_order_payments_operational', 'sales_order_events_operational', 'stock_item_balances_operational', 'stock_lots_operational', 'stock_movement_lines_operational', 'stock_operations_operational', 'recipe_versions_operational', 'product_variants_operational', 'product_variant_price_history_operational', 'purchase_orders_operational', 'purchase_order_items_operational', 'goods_receipts_operational', 'goods_receipt_items_operational', 'production_outputs_operational', 'production_shopping_lists_operational', 'production_shopping_list_items_operational', 'product_images_operational', 'recipe_images_operational', 'storefront_settings_operational', 'storefront_coupons_operational', 'storefront_coupon_redemptions_operational', 'storefront_checkout_quotes_operational', 'storefront_orders_operational', 'storefront_payment_events_operational', 'storefront_reviews_operational', 'financial_accounts_operational', 'inventory_count_lines_operational', 'sales_attachments_operational', 'company_sales_settings_operational', 'storefront_calendar_exceptions_operational']) v
   where not exists (
     select 1 from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
          and n.nspname = 'public'
     where c.relname = v and c.relkind = 'v'
       and pg_get_userbyid(c.relowner) = 'app_owner'
       and coalesce(c.reloptions, '{}'::text[])
             @> array['security_barrier=true']);
  if v_bad is not null then
    raise exception
      'view A1 ausente/sem security_barrier/dono errado: %',
      v_bad;
  end if;

  -- anon/PUBLIC sem grant (tabela ou coluna) em base/view.
  select string_agg(distinct c.relname, ', ') into v_bad
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(c.relacl) x
    left join pg_roles gr on gr.oid = x.grantee
   where n.nspname = 'public'
     and c.relname = any (array['customers', 'customer_contacts', 'customer_addresses', 'suppliers', 'supplier_contacts', 'sales_orders', 'sales_order_items', 'sales_order_payments', 'sales_order_events', 'stock_item_balances', 'stock_lots', 'stock_movement_lines', 'stock_operations', 'recipe_versions', 'product_variants', 'product_variant_price_history', 'purchase_orders', 'purchase_order_items', 'goods_receipts', 'goods_receipt_items', 'production_outputs', 'production_shopping_lists', 'production_shopping_list_items', 'product_images', 'recipe_images', 'storefront_settings', 'storefront_coupons', 'storefront_coupon_redemptions', 'storefront_checkout_quotes', 'storefront_orders', 'storefront_payment_events', 'storefront_reviews', 'financial_accounts', 'inventory_count_lines', 'sales_attachments', 'company_sales_settings', 'storefront_calendar_exceptions', 'customers_operational', 'customer_contacts_operational', 'customer_addresses_operational', 'suppliers_operational', 'supplier_contacts_operational', 'sales_orders_operational', 'sales_order_items_operational', 'sales_order_payments_operational', 'sales_order_events_operational', 'stock_item_balances_operational', 'stock_lots_operational', 'stock_movement_lines_operational', 'stock_operations_operational', 'recipe_versions_operational', 'product_variants_operational', 'product_variant_price_history_operational', 'purchase_orders_operational', 'purchase_order_items_operational', 'goods_receipts_operational', 'goods_receipt_items_operational', 'production_outputs_operational', 'production_shopping_lists_operational', 'production_shopping_list_items_operational', 'product_images_operational', 'recipe_images_operational', 'storefront_settings_operational', 'storefront_coupons_operational', 'storefront_coupon_redemptions_operational', 'storefront_checkout_quotes_operational', 'storefront_orders_operational', 'storefront_payment_events_operational', 'storefront_reviews_operational', 'financial_accounts_operational', 'inventory_count_lines_operational', 'sales_attachments_operational', 'company_sales_settings_operational', 'storefront_calendar_exceptions_operational'])
     and (x.grantee = 0 or gr.rolname = 'anon');
  if v_bad is not null then
    raise exception 'anon/PUBLIC com grant em relação A1: %',
      v_bad;
  end if;
  select string_agg(distinct c.relname || '.' || a.attname, ', ')
    into v_bad
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(a.attacl) x
    left join pg_roles gr on gr.oid = x.grantee
   where n.nspname = 'public'
     and c.relname = any (array['customers', 'customer_contacts', 'customer_addresses', 'suppliers', 'supplier_contacts', 'sales_orders', 'sales_order_items', 'sales_order_payments', 'sales_order_events', 'stock_item_balances', 'stock_lots', 'stock_movement_lines', 'stock_operations', 'recipe_versions', 'product_variants', 'product_variant_price_history', 'purchase_orders', 'purchase_order_items', 'goods_receipts', 'goods_receipt_items', 'production_outputs', 'production_shopping_lists', 'production_shopping_list_items', 'product_images', 'recipe_images', 'storefront_settings', 'storefront_coupons', 'storefront_coupon_redemptions', 'storefront_checkout_quotes', 'storefront_orders', 'storefront_payment_events', 'storefront_reviews', 'financial_accounts', 'inventory_count_lines', 'sales_attachments', 'company_sales_settings', 'storefront_calendar_exceptions'])
     and (x.grantee = 0 or gr.rolname = 'anon');
  if v_bad is not null then
    raise exception 'anon/PUBLIC com grant em coluna A1: %',
      v_bad;
  end if;

  -- authenticated lê todas as views; loja só as 8 listadas.
  select string_agg(v, ', ') into v_bad
    from unnest(array['customers_operational', 'customer_contacts_operational', 'customer_addresses_operational', 'suppliers_operational', 'supplier_contacts_operational', 'sales_orders_operational', 'sales_order_items_operational', 'sales_order_payments_operational', 'sales_order_events_operational', 'stock_item_balances_operational', 'stock_lots_operational', 'stock_movement_lines_operational', 'stock_operations_operational', 'recipe_versions_operational', 'product_variants_operational', 'product_variant_price_history_operational', 'purchase_orders_operational', 'purchase_order_items_operational', 'goods_receipts_operational', 'goods_receipt_items_operational', 'production_outputs_operational', 'production_shopping_lists_operational', 'production_shopping_list_items_operational', 'product_images_operational', 'recipe_images_operational', 'storefront_settings_operational', 'storefront_coupons_operational', 'storefront_coupon_redemptions_operational', 'storefront_checkout_quotes_operational', 'storefront_orders_operational', 'storefront_payment_events_operational', 'storefront_reviews_operational', 'financial_accounts_operational', 'inventory_count_lines_operational', 'sales_attachments_operational', 'company_sales_settings_operational', 'storefront_calendar_exceptions_operational']) v
   where not has_table_privilege('authenticated',
           ('public.' || v)::regclass, 'SELECT');
  if v_bad is not null then
    raise exception 'authenticated sem SELECT em view A1: %',
      v_bad;
  end if;
  select string_agg(v, ', ') into v_bad
    from unnest(array['customers_operational', 'customer_contacts_operational', 'customer_addresses_operational', 'suppliers_operational', 'supplier_contacts_operational', 'sales_orders_operational', 'sales_order_items_operational', 'sales_order_payments_operational', 'sales_order_events_operational', 'stock_item_balances_operational', 'stock_lots_operational', 'stock_movement_lines_operational', 'stock_operations_operational', 'recipe_versions_operational', 'product_variants_operational', 'product_variant_price_history_operational', 'purchase_orders_operational', 'purchase_order_items_operational', 'goods_receipts_operational', 'goods_receipt_items_operational', 'production_outputs_operational', 'production_shopping_lists_operational', 'production_shopping_list_items_operational', 'product_images_operational', 'recipe_images_operational', 'storefront_settings_operational', 'storefront_coupons_operational', 'storefront_coupon_redemptions_operational', 'storefront_checkout_quotes_operational', 'storefront_orders_operational', 'storefront_payment_events_operational', 'storefront_reviews_operational', 'financial_accounts_operational', 'inventory_count_lines_operational', 'sales_attachments_operational', 'company_sales_settings_operational', 'storefront_calendar_exceptions_operational']) v
   where v <> all (array['sales_orders_operational', 'sales_order_items_operational', 'sales_order_payments_operational', 'sales_order_events_operational', 'product_variants_operational', 'recipe_versions_operational', 'stock_item_balances_operational', 'stock_lots_operational'])
     and has_table_privilege('storefront_server',
           ('public.' || v)::regclass, 'SELECT');
  if v_bad is not null then
    raise exception 'loja com SELECT em view A1 não listada: %',
      v_bad;
  end if;
end $$;

reset role;
