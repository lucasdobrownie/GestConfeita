-- GestConfeita Fase 9 · etapa 2 — carrinho, cotação, checkout e
-- conversão em encomenda (plano fase9 §2.3, §2.4, §2.6, §3.2–§3.6).
--
-- Escopo: cupons/resgates, cotações com token (hash), pedido da
-- loja 1:1 com a encomenda (token de acompanhamento como hash),
-- origem/canal `loja`, adicional no item, espera de estoque
-- reutilizando stock_reservations (origem `loja` + expires_at,
-- adotada pela reserva da encomenda na confirmação, sem duplicar).
-- Pix/comprovante/expiração são da etapa 3: aqui nascem método e
-- estado inicial do pagamento manual e o prazo do sinal congelado,
-- sem fingir pagamento aprovado.
--
-- Escrita do visitante NÃO é insert do navegador: passa pela rota
-- do servidor, que resolve a empresa pelo slug e grava na
-- transação do papel `storefront_server` (nologin, assumido só
-- pela conexão do servidor — equivalente local à chave de servidor
-- da camada comercial, sem segredo nesta fase) com ator explícito
-- `loja` (app.actor_kind). Nenhum usuário falso da equipe é
-- criado: ator de sistema é nulo + actor_kind='loja' na auditoria.
-- O papel `anon` continua só lendo as views públicas da etapa 1:
-- cupom, cotação, pedido, cliente e Pix não são enumeráveis.

-- ------------------------------------------------- papel do servidor
do $$ begin
  if not exists (select 1 from pg_roles
                 where rolname = 'storefront_server') then
    create role storefront_server nologin;
  end if;
end $$;
grant usage on schema public, app to storefront_server;

-- Ator de sistema explícito: só vale dentro da transação do
-- servidor (papel assumido + marca de ator). Um usuário
-- autenticado comum não assume esse papel nem ganha o ator.
create or replace function app.is_storefront_server()
returns boolean language sql stable as $$
  select coalesce(current_setting('role', true), '')
           = 'storefront_server'
     and coalesce(current_setting('app.actor_kind', true), '')
           = 'loja'
$$;
revoke all on function app.is_storefront_server() from public, anon;
grant execute on function app.is_storefront_server()
  to authenticated, storefront_server;

-- Núcleos transacionais existentes (estoque/produção/financeiro)
-- conferem associação/papel por estas duas funções. O ator de
-- sistema da loja passa por elas SEM virar membro falso: a
-- liberação exige o papel do servidor assumido + actor_kind, que
-- um usuário autenticado comum não alcança — o caminho interno
-- continua conferido exatamente como antes.
create or replace function app.is_company_member(p_company_id uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select app.is_storefront_server() or exists (
    select 1 from public.company_members m
    where m.company_id = p_company_id
      and m.user_id = app.current_user_id()
  )
$$;
create or replace function app.has_company_role(
  p_company_id uuid, p_roles text[])
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select app.is_storefront_server() or exists (
    select 1 from public.company_members m
    where m.company_id = p_company_id
      and m.user_id = app.current_user_id()
      and m.role = any(p_roles)
  )
$$;
grant execute on function app.is_company_member(uuid),
  app.has_company_role(uuid, text[])
  to authenticated, storefront_server;

-- ------------------------------------------------------------ cupons
-- Código único por empresa, normalizado (maiúsculas, sem espaço);
-- o código de exibição é o próprio normalizado. Um cupom por
-- pedido, sem empilhar. Escopo: tudo/categoria/produto/variação.
create table if not exists public.storefront_coupons (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  code text not null
    check (code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'),
  coupon_type text not null
    check (coupon_type in ('percentual','valor_fixo','frete_gratis')),
  -- percentual: % (0–100); valor_fixo: R$; frete_gratis: 0.
  value numeric(14,2) not null default 0 check (value >= 0),
  max_discount_amount numeric(14,2)
    check (max_discount_amount is null or max_discount_amount >= 0),
  min_subtotal_amount numeric(14,2) not null default 0
    check (min_subtotal_amount >= 0),
  scope_type text not null default 'tudo'
    check (scope_type in ('tudo','categoria','produto','variacao')),
  scope_category_id uuid,
  scope_product_id uuid,
  scope_variant_id uuid,
  starts_at timestamptz,
  ends_at timestamptz,
  max_uses_total int
    check (max_uses_total is null or max_uses_total between 1 and 1000000),
  max_uses_per_customer int
    check (max_uses_per_customer is null
      or max_uses_per_customer between 1 and 1000000),
  first_purchase_only boolean not null default false,
  -- Devolver o uso em cancelamento com reembolso (etapa 3);
  -- padrão é NÃO devolver uso de pedido que chegou a confirmar.
  restore_use_on_cancel boolean not null default false,
  is_active boolean not null default true,
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, scope_category_id)
    references public.categories(company_id, id),
  foreign key (company_id, scope_product_id)
    references public.products(company_id, id),
  foreign key (company_id, scope_variant_id)
    references public.product_variants(company_id, id),
  check ((coupon_type = 'percentual' and value > 0 and value <= 100)
      or (coupon_type = 'valor_fixo' and value > 0)
      or (coupon_type = 'frete_gratis' and value = 0)),
  check (coupon_type = 'percentual' or max_discount_amount is null),
  check ((scope_type = 'tudo' and scope_category_id is null
          and scope_product_id is null and scope_variant_id is null)
      or (scope_type = 'categoria' and scope_category_id is not null
          and scope_product_id is null and scope_variant_id is null)
      or (scope_type = 'produto' and scope_product_id is not null
          and scope_category_id is null and scope_variant_id is null)
      or (scope_type = 'variacao' and scope_variant_id is not null
          and scope_category_id is null and scope_product_id is null)),
  check (starts_at is null or ends_at is null or ends_at > starts_at)
);
create unique index if not exists storefront_coupons_code_uq
  on public.storefront_coupons(company_id, code)
  where deleted_at is null;
create index if not exists storefront_coupons_company_idx
  on public.storefront_coupons(company_id, is_active)
  where deleted_at is null;

-- ------------------------------------------------- pedido da loja 1:1
-- Nasce antes do resgate (o resgate aponta para ele). Token de
-- acompanhamento guardado como hash, com expiração e revogação;
-- o token em claro só existe na resposta do checkout/link.
create table if not exists public.storefront_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  sales_order_id uuid not null,
  tracking_token_hash text not null
    check (tracking_token_hash ~ '^[0-9a-f]{64}$'),
  tracking_expires_at timestamptz not null,
  tracking_revoked_at timestamptz,
  payment_method text not null
    check (payment_method in ('pix_manual','na_retirada','na_entrega')),
  payment_state text not null default 'aguardando_pagamento'
    check (payment_state in ('aguardando_pagamento',
      'comprovante_enviado','em_verificacao','confirmado_manual',
      'sem_sinal_exigido','expirado','cancelado')),
  -- Sinal e prazo congelados na criação (etapa 3 verifica/expira).
  deposit_amount numeric(14,2) not null default 0
    check (deposit_amount >= 0),
  deposit_deadline_at timestamptz,
  declared_paid_at timestamptz,
  proof_attachment_id uuid,
  privacy_ack_at timestamptz not null,
  marketing_consent boolean not null default false,
  marketing_consent_at timestamptz,
  marketing_consent_source text
    check (marketing_consent_source is null
      or char_length(marketing_consent_source) <= 60),
  -- Snapshot das configurações da loja aplicadas ao pedido
  -- (políticas, zona, janela, capacidade conferida ou não).
  settings_snapshot jsonb not null default '{}'::jsonb
    check (jsonb_typeof(settings_snapshot) = 'object'),
  estimated_production_minutes int
    check (estimated_production_minutes is null
      or estimated_production_minutes >= 0),
  production_planned_date date,
  idempotency_key text not null
    check (char_length(idempotency_key) between 16 and 200),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  share_origin text
    check (share_origin is null
      or char_length(trim(share_origin)) between 1 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, sales_order_id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, proof_attachment_id)
    references public.sales_attachments(company_id, id),
  check (marketing_consent = (marketing_consent_at is not null)),
  check (deposit_amount = 0 or deposit_deadline_at is not null
    or payment_state in ('confirmado_manual','sem_sinal_exigido',
                         'expirado','cancelado'))
);
create unique index if not exists storefront_orders_tracking_uq
  on public.storefront_orders(tracking_token_hash);
create unique index if not exists storefront_orders_idempotency_uq
  on public.storefront_orders(company_id, idempotency_key);
create index if not exists storefront_orders_company_idx
  on public.storefront_orders(company_id, created_at desc);
create index if not exists storefront_orders_deadline_idx
  on public.storefront_orders(company_id, deposit_deadline_at)
  where payment_state = 'aguardando_pagamento'
    and deposit_deadline_at is not null;

-- ------------------------------------------------------- resgates
-- Uso reservado no checkout, consumido na confirmação, liberado
-- em cancelamento/expiração (etapa 3). Limites contam
-- reservado+consumido dentro da transação do checkout. Contato
-- guardado como hash (o telefone bruto não mora aqui).
create table if not exists public.storefront_coupon_redemptions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  coupon_id uuid not null,
  storefront_order_id uuid not null,
  sales_order_id uuid not null,
  customer_id uuid not null,
  contact_hash text not null check (contact_hash ~ '^[0-9a-f]{64}$'),
  discount_amount numeric(14,2) not null default 0
    check (discount_amount >= 0),
  shipping_discount_amount numeric(14,2) not null default 0
    check (shipping_discount_amount >= 0),
  status text not null default 'reservado'
    check (status in ('reservado','consumido','liberado')),
  idempotency_key text not null
    check (char_length(idempotency_key) between 16 and 200),
  reserved_at timestamptz not null default now(),
  consumed_at timestamptz,
  released_at timestamptz,
  release_reason text
    check (release_reason is null
      or char_length(release_reason) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, coupon_id)
    references public.storefront_coupons(company_id, id),
  foreign key (company_id, storefront_order_id)
    references public.storefront_orders(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  check (discount_amount + shipping_discount_amount > 0),
  check ((status = 'reservado' and consumed_at is null
          and released_at is null)
      or (status = 'consumido' and consumed_at is not null
          and released_at is null)
      or (status = 'liberado' and released_at is not null))
);
-- Um pedido nunca reserva o mesmo cupom (nem outro) duas vezes.
create unique index if not exists storefront_redemptions_order_uq
  on public.storefront_coupon_redemptions(company_id, sales_order_id)
  where status in ('reservado','consumido');
create unique index if not exists storefront_redemptions_idem_uq
  on public.storefront_coupon_redemptions(company_id, idempotency_key);
create index if not exists storefront_redemptions_coupon_idx
  on public.storefront_coupon_redemptions(
    company_id, coupon_id, status);
create index if not exists storefront_redemptions_contact_idx
  on public.storefront_coupon_redemptions(
    company_id, coupon_id, contact_hash, status);

-- -------------------------------------------------------- cotações
-- Token como hash, conteúdo normalizado (só IDs/qtd/opções),
-- totais do servidor e expiração de 15 minutos. Cotação NÃO
-- reserva estoque nem cupom: congela o que foi mostrado para o
-- fechamento detectar mudança e pedir reconfirmação.
create table if not exists public.storefront_checkout_quotes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  cart jsonb not null check (jsonb_typeof(cart) = 'object'),
  cart_hash text not null check (cart_hash ~ '^[0-9a-f]{64}$'),
  fulfillment text not null
    check (fulfillment in ('retirada','entrega')),
  zone_id uuid,
  coupon_id uuid,
  coupon_code text
    check (coupon_code is null
      or coupon_code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'),
  window_start_at timestamptz not null,
  window_end_at timestamptz not null,
  subtotal_amount numeric(14,2) not null check (subtotal_amount >= 0),
  addons_amount numeric(14,2) not null default 0
    check (addons_amount >= 0),
  discount_amount numeric(14,2) not null default 0
    check (discount_amount >= 0),
  shipping_discount_amount numeric(14,2) not null default 0
    check (shipping_discount_amount >= 0),
  delivery_fee_amount numeric(14,2) not null default 0
    check (delivery_fee_amount >= 0),
  total_amount numeric(14,2) not null check (total_amount >= 0),
  deposit_amount numeric(14,2) not null default 0
    check (deposit_amount >= 0),
  -- Linhas precificadas e avisos mostrados ao cliente.
  snapshot jsonb not null default '{}'::jsonb
    check (jsonb_typeof(snapshot) = 'object'),
  status text not null default 'ativa'
    check (status in ('ativa','consumida','expirada','substituida')),
  expires_at timestamptz not null,
  consumed_storefront_order_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, zone_id)
    references public.storefront_delivery_zones(company_id, id),
  foreign key (company_id, coupon_id)
    references public.storefront_coupons(company_id, id),
  foreign key (company_id, consumed_storefront_order_id)
    references public.storefront_orders(company_id, id),
  check (window_end_at > window_start_at),
  check (total_amount = subtotal_amount - discount_amount
    + delivery_fee_amount),
  check (addons_amount <= subtotal_amount),
  check (deposit_amount <= total_amount),
  check (fulfillment <> 'retirada' or delivery_fee_amount = 0),
  check ((status = 'consumida')
    = (consumed_storefront_order_id is not null))
);
create unique index if not exists storefront_quotes_token_uq
  on public.storefront_checkout_quotes(token_hash);
create index if not exists storefront_quotes_company_idx
  on public.storefront_checkout_quotes(company_id, expires_at)
  where status = 'ativa';

-- ------------------------------------------- ajustes em tabelas existentes
alter table public.sales_orders
  drop constraint if exists sales_orders_origin_check;
alter table public.sales_orders
  add constraint sales_orders_origin_check
  check (origin in ('orcamento','pedido_rapido','duplicado',
                    'migracao','loja'));
alter table public.sales_orders
  drop constraint if exists sales_orders_approval_channel_check;
alter table public.sales_orders
  add constraint sales_orders_approval_channel_check
  check (approval_channel is null or approval_channel in
    ('whatsapp','telefone','presencial','email','outro','loja'));
-- Pedido da loja é encomenda com canal loja, nunca orçamento.
alter table public.sales_orders
  drop constraint if exists sales_orders_loja_check;
alter table public.sales_orders
  add constraint sales_orders_loja_check
  check (origin <> 'loja'
    or (document_kind = 'encomenda' and approval_channel = 'loja'));

alter table public.sales_order_items
  add column if not exists addon_option_id uuid;
alter table public.sales_order_items
  add column if not exists addon_snapshot jsonb
  check (addon_snapshot is null
    or jsonb_typeof(addon_snapshot) = 'object');
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'sales_order_items_addon_option_fk') then
    alter table public.sales_order_items
      add constraint sales_order_items_addon_option_fk
      foreign key (company_id, addon_option_id)
      references public.storefront_addon_options(company_id, id);
  end if;
end $$;
alter table public.sales_order_items
  drop constraint if exists sales_order_items_addon_check;
alter table public.sales_order_items
  add constraint sales_order_items_addon_check
  check (addon_option_id is null
    or (item_kind = 'adicional' and addon_snapshot is not null));
create index if not exists sales_order_items_addon_idx
  on public.sales_order_items(company_id, addon_option_id)
  where addon_option_id is not null;

-- Anexo do cliente (comprovante, etapa 3): uploaded_by nulo
-- somente com origem `loja` explícita — ator de sistema, sem
-- inventar usuário da equipe.
alter table public.sales_attachments
  add column if not exists origin text not null default 'interno';
alter table public.sales_attachments
  drop constraint if exists sales_attachments_origin_check;
alter table public.sales_attachments
  add constraint sales_attachments_origin_check
  check (origin in ('interno','loja'));
alter table public.sales_attachments
  alter column uploaded_by drop not null;
alter table public.sales_attachments
  drop constraint if exists sales_attachments_uploader_check;
alter table public.sales_attachments
  add constraint sales_attachments_uploader_check
  check (uploaded_by is not null or origin = 'loja');

-- Eventos da loja no histórico da encomenda, sem apagar o resto.
alter table public.sales_order_events
  drop constraint if exists sales_order_events_event_type_check;
alter table public.sales_order_events
  add constraint sales_order_events_event_type_check
  check (event_type in ('criado','editado','emitido','revisado',
    'aprovado_convertido','recusado','expirado','confirmado',
    'sinal_dispensado','em_producao','pronto','entregue','cancelado',
    'duplicado','excluido','pagamento_registrado','pagamento_estornado',
    'reembolso_registrado','retencao_registrada','credito_registrado',
    'anexo_adicionado','anexo_excluido','mensagem_preparada',
    'estoque_reservado','estoque_parcial','estoque_pendente',
    'estoque_liberado','estoque_baixado','estoque_recalculado',
    'migrado','producao_planejada','producao_iniciada',
    'producao_concluida','producao_bloqueada','producao_cancelada',
    'producao_perda','producao_retrabalho','producao_disposicao',
    'loja_pedido_criado','loja_pagamento_declarado',
    'loja_comprovante_enviado','loja_sinal_expirado',
    'loja_pedido_confirmado'));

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
    'financeiro_vencendo','financeiro_atrasado','loja_pedido_novo',
    'loja_comprovante_pendente','loja_sinal_expirado'));

-- Espera de estoque da loja: mesma tabela/contrato da Fase 4,
-- origem própria e prazo obrigatório (o prazo do sinal). Na
-- confirmação a linha é ADOTADA (vira encomenda/produtos), nunca
-- reservada de novo.
alter table public.stock_reservations
  drop constraint if exists stock_reservations_loja_check;
alter table public.stock_reservations
  add constraint stock_reservations_loja_check
  check (source_type is distinct from 'loja'
    or (source_id is not null and expires_at is not null));
-- Local de atendimento congelado na necessidade (pronta entrega
-- da loja): completar a reserva não pode migrar o saldo de local.
alter table public.sales_order_stock_requirements
  add column if not exists stock_location_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'sales_stock_requirements_location_fk') then
    alter table public.sales_order_stock_requirements
      add constraint sales_stock_requirements_location_fk
      foreign key (company_id, stock_location_id)
      references public.stock_locations(company_id, id);
  end if;
end $$;

create index if not exists stock_reservations_source_idx
  on public.stock_reservations(company_id, source_type, source_id)
  where status = 'ativa';

-- --------------------------------- contrato de estoque com ator loja
-- Mesmas funções da migração 014, com o ator de sistema explícito
-- ao lado do ator membro: sem enfraquecer a conferência do
-- caminho interno (viewer continua recusado; não-membro também).
create or replace function app.create_stock_reservation(p_payload jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_system boolean := app.is_storefront_server();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_key text := p_payload->>'idempotencyKey';
  v_hash text := p_payload->>'payloadHash';
  v_role text;
  v_existing public.stock_reservations%rowtype;
  v_reservation_id uuid;
  v_line jsonb;
begin
  if not v_system then
    select role into v_role from public.company_members
     where company_id = v_company and user_id = v_actor;
    if v_role is null then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    if v_role = 'viewer' then
      raise exception 'somente_leitura' using errcode = '42501';
    end if;
  end if;
  select * into v_existing from public.stock_reservations
   where company_id = v_company and idempotency_key = v_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotencia_conflito' using errcode = '23505';
    end if;
    return jsonb_build_object('reservationId', v_existing.id,
                              'deduplicated', true);
  end if;
  if jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb)) = 0 then
    raise exception 'reserva_sem_linhas' using errcode = '23514';
  end if;

  insert into public.stock_reservations(
    company_id, status, source_type, source_id, source_kind,
    idempotency_key, payload_hash, expires_at, created_by)
  values (
    v_company, 'ativa', p_payload->>'sourceType',
    (p_payload->>'sourceId')::uuid, p_payload->>'sourceKind',
    v_key, v_hash, (p_payload->>'expiresAt')::timestamptz,
    case when v_system then null else v_actor end)
  returning id into v_reservation_id;

  for v_line in select * from jsonb_array_elements(p_payload->'lines')
  loop
    insert into public.stock_reservation_lines(
      company_id, reservation_id, stock_item_id, lot_id, location_id,
      qty_reserved)
    values (v_company, v_reservation_id,
      (v_line->>'stockItemId')::uuid, (v_line->>'lotId')::uuid,
      (v_line->>'locationId')::uuid, (v_line->>'qtyReserved')::numeric);
    insert into public.stock_lot_balances(
      company_id, lot_id, stock_item_id, location_id,
      qty_on_hand, qty_reserved, updated_at)
    values (v_company, (v_line->>'lotId')::uuid,
      (v_line->>'stockItemId')::uuid, (v_line->>'locationId')::uuid,
      0, (v_line->>'qtyReserved')::numeric, now())
    on conflict (company_id, lot_id) do update
      set qty_reserved = public.stock_lot_balances.qty_reserved
            + excluded.qty_reserved,
          updated_at = now();
    insert into public.stock_item_balances(
      company_id, stock_item_id, location_id, qty_on_hand, qty_reserved,
      average_unit_cost, total_value, updated_at)
    values (v_company, (v_line->>'stockItemId')::uuid,
      (v_line->>'locationId')::uuid,
      0, (v_line->>'qtyReserved')::numeric, 0, 0, now())
    on conflict (company_id, stock_item_id, location_id) do update
      set qty_reserved = public.stock_item_balances.qty_reserved
            + excluded.qty_reserved,
          updated_at = now();
  end loop;

  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, case when v_system then null else v_actor end,
          'create_stock_reservation',
          'stock_reservations', v_reservation_id,
          coalesce(p_payload->'auditSummary', '{}'::jsonb)
            || case when v_system
                 then jsonb_build_object('actorKind', 'loja')
                 else '{}'::jsonb end);
  return jsonb_build_object('reservationId', v_reservation_id,
                            'deduplicated', false);
end $$;

create or replace function app.transition_stock_reservation(
  p_company_id uuid, p_reservation_id uuid, p_next_status text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_system boolean := app.is_storefront_server();
  v_role text;
  v_status text;
  v_line record;
begin
  if not v_system then
    select role into v_role from public.company_members
     where company_id = p_company_id and user_id = v_actor;
    if v_role is null then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    if v_role = 'viewer' then
      raise exception 'somente_leitura' using errcode = '42501';
    end if;
  end if;
  if p_next_status not in ('liberada','expirada','consumida') then
    raise exception 'status_reserva_invalido' using errcode = '23514';
  end if;
  select status into v_status from public.stock_reservations
   where company_id = p_company_id and id = p_reservation_id
   for update;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  if v_status <> 'ativa' then
    raise exception 'reserva_nao_ativa' using errcode = '23514';
  end if;

  for v_line in
    select * from public.stock_reservation_lines
     where company_id = p_company_id
       and reservation_id = p_reservation_id
  loop
    update public.stock_lot_balances
       set qty_reserved = greatest(
             qty_reserved - (v_line.qty_reserved - v_line.qty_consumed), 0),
           updated_at = now()
     where company_id = p_company_id and lot_id = v_line.lot_id;
    update public.stock_item_balances
       set qty_reserved = greatest(
             qty_reserved - (v_line.qty_reserved - v_line.qty_consumed), 0),
           updated_at = now()
     where company_id = p_company_id
       and stock_item_id = v_line.stock_item_id
       and location_id = v_line.location_id;
    if p_next_status = 'consumida' then
      update public.stock_reservation_lines
         set qty_consumed = qty_reserved, updated_at = now()
       where company_id = p_company_id and id = v_line.id;
    end if;
  end loop;

  update public.stock_reservations
     set status = p_next_status, updated_at = now()
   where company_id = p_company_id and id = p_reservation_id;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id,
          case when v_system then null else v_actor end,
          'transition_stock_reservation',
          'stock_reservations', p_reservation_id,
          jsonb_build_object('from', v_status, 'to', p_next_status)
            || case when v_system
                 then jsonb_build_object('actorKind', 'loja')
                 else '{}'::jsonb end);
  return jsonb_build_object('reservationId', p_reservation_id,
                            'status', p_next_status);
end $$;

-- Adoção da espera da loja na confirmação: a mesma linha vira a
-- reserva da encomenda (sem prazo), sem reservar de novo. Escrita
-- em stock_reservations continua só por função (contrato Fase 4).
create or replace function app.adopt_storefront_stock_hold(
  p_company_id uuid, p_sales_order_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_system boolean := app.is_storefront_server();
  v_role text;
  v_hold public.stock_reservations%rowtype;
  v_existing uuid;
  v_held jsonb;
begin
  if not v_system then
    select role into v_role from public.company_members
     where company_id = p_company_id and user_id = v_actor;
    if v_role is null then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    if v_role = 'viewer' then
      raise exception 'somente_leitura' using errcode = '42501';
    end if;
  end if;
  select * into v_hold from public.stock_reservations
   where company_id = p_company_id and source_type = 'loja'
     and source_id = p_sales_order_id and source_kind = 'espera'
     and status = 'ativa'
     and (expires_at is null or expires_at > now())
   order by created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('adopted', false);
  end if;
  select id into v_existing from public.stock_reservations
   where company_id = p_company_id and source_type = 'encomenda'
     and source_id = p_sales_order_id and source_kind = 'produtos'
     and status = 'ativa'
   order by created_at desc limit 1;
  if v_existing is not null then
    perform app.transition_stock_reservation(
      p_company_id, v_hold.id, 'liberada');
    return jsonb_build_object('adopted', false,
      'releasedRedundant', true);
  end if;
  update public.stock_reservations
     set source_type = 'encomenda', source_kind = 'produtos',
         expires_at = null, updated_at = now()
   where company_id = p_company_id and id = v_hold.id;
  select coalesce(jsonb_agg(jsonb_build_object(
      'stockItemId', stock_item_id, 'locationId', location_id,
      'held', held)), '[]'::jsonb) into v_held
    from (select stock_item_id, location_id,
            sum(qty_reserved - qty_consumed) as held
          from public.stock_reservation_lines
          where company_id = p_company_id
            and reservation_id = v_hold.id
          group by stock_item_id, location_id) lines;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id,
          case when v_system then null else v_actor end,
          'adopt_storefront_stock_hold', 'stock_reservations',
          v_hold.id,
          jsonb_build_object('salesOrderId', p_sales_order_id)
            || case when v_system
                 then jsonb_build_object('actorKind', 'loja')
                 else '{}'::jsonb end);
  return jsonb_build_object('adopted', true,
    'reservationId', v_hold.id, 'held', v_held);
end $$;
revoke all on function
  app.adopt_storefront_stock_hold(uuid, uuid) from public, anon;
grant execute on function
  app.adopt_storefront_stock_hold(uuid, uuid)
  to authenticated, storefront_server;

revoke all on function app.create_stock_reservation(jsonb)
  from public, anon;
revoke all on function
  app.transition_stock_reservation(uuid, uuid, text) from public, anon;
revoke all on function app.expire_stock_reservations(uuid)
  from public, anon;
grant execute on function app.create_stock_reservation(jsonb)
  to authenticated, storefront_server;
grant execute on function
  app.transition_stock_reservation(uuid, uuid, text)
  to authenticated, storefront_server;
grant execute on function app.expire_stock_reservations(uuid)
  to authenticated, storefront_server;

-- Resumo de cupons para viewer: contagens sem código nem valor
-- (a tabela em si não é legível por viewer nem por SQL direto).
create or replace function app.storefront_coupon_summary(
  p_company_id uuid)
returns table (total int, active int, redemptions_active int)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_company_member(p_company_id) then
    return query select 0, 0, 0;
    return;
  end if;
  return query
    select
      (select count(*)::int from public.storefront_coupons c
        where c.company_id = p_company_id and c.deleted_at is null),
      (select count(*)::int from public.storefront_coupons c
        where c.company_id = p_company_id and c.deleted_at is null
          and c.is_active),
      (select count(*)::int
         from public.storefront_coupon_redemptions r
        where r.company_id = p_company_id
          and r.status in ('reservado','consumido'));
end $$;
revoke all on function app.storefront_coupon_summary(uuid)
  from public, anon;
grant execute on function app.storefront_coupon_summary(uuid)
  to authenticated;

-- ------------------------------------------------------------------- RLS
-- Cupons: owner/admin escrevem; member lê (operacional); viewer
-- só o resumo por função. Resgates/cotações/pedido da loja: leitura
-- interna member+; escrita só do servidor da loja (checkout) —
-- a etapa 3 acrescenta as ações internas de verificação.
do $$ declare t text; begin
  foreach t in array array[
    'storefront_coupons','storefront_coupon_redemptions',
    'storefront_checkout_quotes','storefront_orders']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, public', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select '
      'to authenticated using (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member'']))', t, t);
    execute format(
      'grant select on public.%I to authenticated', t);
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

drop policy if exists storefront_coupons_insert
  on public.storefront_coupons;
create policy storefront_coupons_insert on public.storefront_coupons
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin']));
drop policy if exists storefront_coupons_update
  on public.storefront_coupons;
create policy storefront_coupons_update on public.storefront_coupons
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id,
    array['owner','admin']));
drop policy if exists storefront_coupons_delete
  on public.storefront_coupons;
create policy storefront_coupons_delete on public.storefront_coupons
  for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));
grant insert, update, delete on public.storefront_coupons
  to authenticated;

-- Papel do servidor: acesso às tabelas operacionais que o
-- checkout/confirmação tocam (vendas/estoque/produção/financeiro/
-- clientes/loja). O escopo por empresa é resolvido pelo slug no
-- servidor e barrado por FKs compostas; anon não ganha nada.
do $$ declare t text; begin
  foreach t in array array[
    'companies','profiles','company_members','audit_logs',
    'categories','flavors','product_flavors','products',
    'product_variants','product_images','product_variant_recipes',
    'recipes','recipe_versions','recipe_items','recipe_sections',
    'ingredients','units','stock_locations','stock_items',
    'stock_lots','stock_lot_balances','stock_item_balances',
    'stock_reservations','stock_reservation_lines',
    'stock_operations','stock_movement_lines',
    'company_sales_settings','company_production_settings',
    'production_capacity_days','production_member_capacity',
    'production_demands','production_events','production_orders',
    'production_order_allocations','production_steps',
    'production_checklist_templates',
    'production_checklist_template_steps',
    'customers','customer_contacts','customer_addresses',
    'sales_document_counters','sales_orders','sales_order_items',
    'sales_order_events','sales_order_stock_requirements',
    'sales_order_payments','sales_attachments',
    'internal_notifications','financial_accounts',
    'financial_categories','financial_entries',
    'financial_settlements','financial_settlement_allocations',
    'financial_accrual_postings','financial_integration_events',
    'financial_installment_groups','financial_period_closings',
    'storefront_settings','storefront_private_settings',
    'storefront_slug_aliases','storefront_hours',
    'storefront_calendar_exceptions','storefront_delivery_zones',
    'storefront_products','storefront_variants',
    'storefront_addon_groups','storefront_addon_options',
    'storefront_product_addon_groups','storefront_coupons',
    'storefront_coupon_redemptions','storefront_checkout_quotes',
    'storefront_orders']
  loop
    if exists (select 1 from pg_class c
               join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and c.relname = t
                 and c.relkind = 'r') then
      execute format(
        'grant select, insert, update, delete on public.%I '
        'to storefront_server', t);
      execute format(
        'alter table public.%I enable row level security', t);
      execute format(
        'drop policy if exists %I_storefront_server on public.%I',
        t, t);
      execute format(
        'create policy %I_storefront_server on public.%I '
        'for all to storefront_server '
        'using (app.is_storefront_server()) '
        'with check (app.is_storefront_server())', t, t);
    end if;
  end loop;
end $$;

grant select on public.financial_account_balances,
  public.financial_entry_balances,
  public.financial_settlement_balances,
  public.storefront_valid_variants to storefront_server;
grant execute on function app.current_user_id(),
  app.is_company_member(uuid), app.has_company_role(uuid, text[]),
  app.is_storefront_server(), app.touch_updated_at(),
  app.storefront_normalize_text(text),
  app.ensure_financial_integration_account(uuid),
  app.ensure_financial_system_categories(uuid)
  to storefront_server;
