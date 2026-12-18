-- GestConfeita · Etapa 3, subetapa 3.3 (plano S4) —
-- metadados de arquivo: coluna storage_bucket nas quatro
-- tabelas de arquivo, com default por família e check de
-- valores. O valor gravado é o nome LÓGICO canônico do
-- bucket (S1); o nome real por ambiente (prefixo preview-)
-- é resolvido pela configuração/migrador (051), nunca por
-- linha. Sem ela, mover família de bucket no futuro
-- exigiria adivinhar onde o arquivo está.
--
-- A tabela de quarentena pendente prevista como ilustrativa
-- no plano §6 fica para a 3.4 (upload via quarentena), que
-- é quem define o ciclo de vida dela; criar agora seria
-- tabela sem fluxo. Prefixo comprovante × referência (S7)
-- idem: escritas novas são da 3.4; a política da 051 já
-- distingue pelo prefixo e trata legado sem prefixo como
-- comprovante (fail-closed).
--
-- Migrations anteriores intactas; head 50.
set role app_owner;

alter table public.product_images
  add column if not exists storage_bucket text
    not null default 'company-media-private'
    check (storage_bucket = 'company-media-private');

alter table public.recipe_images
  add column if not exists storage_bucket text
    not null default 'company-media-private'
    check (storage_bucket = 'company-media-private');

alter table public.sales_attachments
  add column if not exists storage_bucket text
    not null default 'company-attachments-private'
    check (storage_bucket = 'company-attachments-private');

alter table public.storefront_settings
  add column if not exists storage_bucket text
    not null default 'storefront-public'
    check (storage_bucket = 'storefront-public');

comment on column public.product_images.storage_bucket is
  'Bucket lógico canônico da foto (Etapa 3, S1/S4); nome real por ambiente vem da configuração.';
comment on column public.recipe_images.storage_bucket is
  'Bucket lógico canônico da foto (Etapa 3, S1/S4); nome real por ambiente vem da configuração.';
comment on column public.sales_attachments.storage_bucket is
  'Bucket lógico canônico do anexo (Etapa 3, S1/S4); nome real por ambiente vem da configuração.';
comment on column public.storefront_settings.storage_bucket is
  'Bucket lógico canônico do logo (Etapa 3, S1/S4); nome real por ambiente vem da configuração.';

-- Shape idêntico base × view operacional (invariante da
-- 045): as quatro views ganham storage_bucket ao final,
-- mesma posição da coluna nova na base. CREATE OR REPLACE
-- preserva dono e grants; mascaramento inalterado.
create or replace view public.product_images_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.product_id,
         case when app.is_company_admin(t.company_id) then t.storage_path end as storage_path,
         t.alt_text, t.mime_type, t.size_bytes, t.sort_order, t.is_primary,
         t.created_at, t.updated_at, t.deleted_at, t.storage_bucket
  from public.product_images t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create or replace view public.recipe_images_operational
with (security_barrier = true) as
  select t.id, t.company_id, t.recipe_id,
         case when app.is_company_admin(t.company_id) then t.storage_path end as storage_path,
         t.alt_text, t.mime_type, t.size_bytes, t.sort_order, t.is_primary,
         t.created_at, t.updated_at, t.deleted_at, t.storage_bucket
  from public.recipe_images t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create or replace view public.storefront_settings_operational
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
         t.updated_by, t.storage_bucket
  from public.storefront_settings t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

create or replace view public.sales_attachments_operational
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
         t.origin, t.storage_bucket
  from public.sales_attachments t
 where app.is_company_member(t.company_id)
       and (app.actor_role(t.company_id) <> 'viewer'
            or app.viewer_operational_allowed(t.company_id));

reset role;
