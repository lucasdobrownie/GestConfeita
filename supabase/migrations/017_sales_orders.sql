-- GestConfeita Fase 5 · etapa 2 — orçamentos, encomendas e itens
-- (plano fase5 §2.3–§2.5, §2.8, §2.9, §3.1–§3.3, §3.6, §4 etapa 2).
--
-- Documento único: sales_orders nasce orçamento (rascunho/emitido) e, ao
-- ser aprovado, o MESMO registro vira encomenda com número próprio,
-- mantendo o número do orçamento. Pedido rápido nasce encomenda.
-- Preço/total são snapshot calculado no servidor e conferido por
-- constraint; o navegador nunca é fonte da verdade.
--
-- Pagamentos/anexos/agenda/mensagens são da etapa 3 e a reserva/baixa de
-- estoque da etapa 4: aqui nascem apenas os vínculos previstos
-- (payment_status/stock_status, sales_order_stock_requirements e os
-- snapshots de ficha/estoque no item), sem antecipar essas entregas.

-- ------------------------------------------------------------- contadores
-- Numeração sequencial por empresa/tipo/ano, sem reutilização.
create table if not exists public.sales_document_counters (
  company_id uuid not null references public.companies(id) on delete cascade,
  document_kind text not null check (document_kind in ('orcamento','encomenda')),
  year int not null check (year between 2000 and 2100),
  next_number int not null default 1 check (next_number > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (company_id, document_kind, year)
);

-- ------------------------------------------------- documento comercial
create table if not exists public.sales_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  customer_id uuid not null,
  document_kind text not null default 'orcamento'
    check (document_kind in ('orcamento','encomenda')),
  status text not null default 'orcamento_rascunho'
    check (status in ('orcamento_rascunho','orcamento',
      'orcamento_recusado','orcamento_expirado','aguardando_sinal',
      'confirmado','em_producao','pronto','entregue','cancelado')),
  origin text not null default 'orcamento'
    check (origin in ('orcamento','pedido_rapido','duplicado','migracao')),
  quote_number int check (quote_number is null or quote_number > 0),
  quote_year int check (quote_year is null or quote_year between 2000 and 2100),
  order_number int check (order_number is null or order_number > 0),
  order_year int check (order_year is null or order_year between 2000 and 2100),
  quote_revision int not null default 0 check (quote_revision >= 0),
  issued_at timestamptz,
  valid_until timestamptz,
  validity_days_snapshot int
    check (validity_days_snapshot is null
      or validity_days_snapshot between 1 and 365),
  timezone_snapshot text,
  approved_at timestamptz,
  approved_by uuid references public.profiles(id),
  approval_channel text
    check (approval_channel is null or approval_channel in
      ('whatsapp','telefone','presencial','email','outro')),
  converted_at timestamptz,
  rejected_at timestamptz,
  rejection_reason_code text
    check (rejection_reason_code is null or rejection_reason_code in
      ('preco','prazo','sem_resposta','escolheu_outro','outro')),
  rejection_notes text,
  expired_at timestamptz,
  -- Entrega/retirada e snapshots congelados na emissão/aprovação.
  fulfillment text not null default 'retirada'
    check (fulfillment in ('retirada','entrega')),
  scheduled_start_at timestamptz,
  scheduled_end_at timestamptz,
  customer_address_id uuid,
  customer_snapshot jsonb
    check (customer_snapshot is null
      or jsonb_typeof(customer_snapshot) = 'object'),
  delivery_address_snapshot jsonb
    check (delivery_address_snapshot is null
      or jsonb_typeof(delivery_address_snapshot) = 'object'),
  settings_snapshot jsonb
    check (settings_snapshot is null
      or jsonb_typeof(settings_snapshot) = 'object'),
  terms_snapshot text,
  -- Totais do servidor, fechando em centavos (constraint abaixo).
  subtotal_amount numeric(14,2) not null default 0 check (subtotal_amount >= 0),
  item_discount_amount numeric(14,2) not null default 0
    check (item_discount_amount >= 0),
  order_discount_type text not null default 'valor'
    check (order_discount_type in ('valor','percentual')),
  order_discount_value numeric(14,2) not null default 0
    check (order_discount_value >= 0),
  order_discount_amount numeric(14,2) not null default 0
    check (order_discount_amount >= 0),
  order_discount_reason text,
  delivery_fee_amount numeric(14,2) not null default 0
    check (delivery_fee_amount >= 0),
  total_amount numeric(14,2) not null default 0 check (total_amount >= 0),
  has_unpriced_items boolean not null default false,
  deposit_required_amount numeric(14,2) not null default 0
    check (deposit_required_amount >= 0),
  deposit_required_pct_snapshot numeric(5,2)
    check (deposit_required_pct_snapshot is null
      or (deposit_required_pct_snapshot >= 0
        and deposit_required_pct_snapshot <= 100)),
  deposit_waived_at timestamptz,
  deposit_waived_by uuid references public.profiles(id),
  deposit_waiver_reason text,
  -- Derivados/materializados; pagamentos são da etapa 3, estoque da 4.
  payment_status text not null default 'sem_pagamento'
    check (payment_status in ('sem_pagamento','parcial','pago',
      'reembolso_pendente','reembolsado','credito_cliente')),
  stock_status text not null default 'nao_aplicavel'
    check (stock_status in ('nao_aplicavel','nao_reservado','reservado',
      'parcial','pendente','consumido','liberado','legado_baixado')),
  notes text,
  internal_notes text,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id),
  cancellation_reason_code text
    check (cancellation_reason_code is null or cancellation_reason_code in
      ('cliente_desistiu','sem_resposta','erro_cadastro','sem_estoque',
       'data_inviavel','outro')),
  cancellation_notes text,
  delivered_at timestamptz,
  delivered_by uuid references public.profiles(id),
  delivery_override_reason text,
  duplicated_from_id uuid,
  version int not null default 1 check (version >= 1),
  idempotency_key text
    check (idempotency_key is null
      or char_length(idempotency_key) between 8 and 200),
  payload_hash text,
  legacy_id text,
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, customer_address_id)
    references public.customer_addresses(company_id, id),
  foreign key (company_id, duplicated_from_id)
    references public.sales_orders(company_id, id),
  -- Tipo × status × números coerentes: encomenda sempre tem número
  -- próprio; orçamento nunca tem número de encomenda.
  check ((document_kind = 'orcamento'
      and status in ('orcamento_rascunho','orcamento',
        'orcamento_recusado','orcamento_expirado','cancelado')
      and order_number is null and order_year is null)
    or (document_kind = 'encomenda'
      and status in ('aguardando_sinal','confirmado','em_producao',
        'pronto','entregue','cancelado')
      and order_number is not null and order_year is not null)),
  check ((quote_number is null) = (quote_year is null)),
  check (status not in ('orcamento','orcamento_recusado',
        'orcamento_expirado')
      or (quote_number is not null and issued_at is not null
        and valid_until is not null)),
  check (document_kind <> 'encomenda' or quote_number is null
    or (approved_at is not null and converted_at is not null)),
  check (valid_until is null or issued_at is null
    or valid_until >= issued_at),
  check (scheduled_end_at is null or scheduled_start_at is null
    or scheduled_end_at >= scheduled_start_at),
  -- Totais fecham em centavos; desconto não deixa total negativo.
  check (total_amount = subtotal_amount - item_discount_amount
    - order_discount_amount + delivery_fee_amount),
  check (item_discount_amount <= subtotal_amount),
  check (order_discount_amount <= subtotal_amount - item_discount_amount),
  check (order_discount_type <> 'percentual'
    or order_discount_value <= 100),
  check (fulfillment <> 'retirada' or delivery_fee_amount = 0),
  check (deposit_required_amount <= total_amount),
  check (status <> 'cancelado'
    or (cancelled_at is not null
      and cancellation_reason_code is not null)),
  check (status <> 'entregue' or delivered_at is not null),
  check (status <> 'orcamento_recusado' or rejected_at is not null),
  check (status <> 'orcamento_expirado' or expired_at is not null),
  -- Soft delete só de rascunho nunca emitido.
  check (deleted_at is null or status = 'orcamento_rascunho')
);
create unique index if not exists sales_orders_quote_number_uq
  on public.sales_orders(company_id, quote_year, quote_number)
  where quote_number is not null;
create unique index if not exists sales_orders_order_number_uq
  on public.sales_orders(company_id, order_year, order_number)
  where order_number is not null;
create unique index if not exists sales_orders_idempotency_uq
  on public.sales_orders(company_id, idempotency_key)
  where idempotency_key is not null;
create unique index if not exists sales_orders_legacy_uq
  on public.sales_orders(company_id, legacy_id)
  where legacy_id is not null;
create index if not exists sales_orders_company_status_idx
  on public.sales_orders(company_id, status, scheduled_start_at)
  where deleted_at is null;
create index if not exists sales_orders_customer_idx
  on public.sales_orders(company_id, customer_id, created_at desc)
  where deleted_at is null;
create index if not exists sales_orders_valid_until_idx
  on public.sales_orders(company_id, valid_until)
  where status = 'orcamento' and deleted_at is null;
create index if not exists sales_orders_scheduled_idx
  on public.sales_orders(company_id, scheduled_start_at)
  where deleted_at is null and scheduled_start_at is not null;

-- ---------------------------------------------------------------- itens
create table if not exists public.sales_order_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  sales_order_id uuid not null,
  parent_item_id uuid,
  item_kind text not null
    check (item_kind in ('catalogo','personalizado','adicional')),
  product_id uuid,
  product_variant_id uuid,
  flavor_id uuid,
  recipe_id uuid,
  recipe_version_id uuid,
  stock_item_id uuid,
  -- Snapshots comerciais congelados (catálogo pode mudar depois).
  name_snapshot text not null check (char_length(trim(name_snapshot)) > 0),
  variant_name_snapshot text,
  flavor_name_snapshot text,
  size_label_snapshot text,
  sku_snapshot text,
  description_snapshot text,
  customization text,
  notes text,
  commercial_unit text not null default 'un'
    check (char_length(trim(commercial_unit)) between 1 and 20),
  quantity numeric(14,4) not null check (quantity > 0),
  -- Preço nulo só em rascunho (catálogo sem preço vigente); emitir exige.
  unit_price numeric(14,2) check (unit_price is null or unit_price >= 0),
  gross_amount numeric(14,2) check (gross_amount is null or gross_amount >= 0),
  discount_amount numeric(14,2) not null default 0
    check (discount_amount >= 0),
  net_amount numeric(14,2) check (net_amount is null or net_amount >= 0),
  price_source text not null default 'catalogo'
    check (price_source in ('catalogo','manual','orcamento','migracao')),
  manual_price_reason text,
  recipe_scale_factor numeric(14,4)
    check (recipe_scale_factor is null or recipe_scale_factor > 0),
  recipe_yield_qty numeric(14,4)
    check (recipe_yield_qty is null or recipe_yield_qty > 0),
  stock_consumption_mode text not null default 'sem_controle'
    check (stock_consumption_mode in
      ('insumos','produto_acabado','revenda','sem_controle')),
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, parent_item_id)
    references public.sales_order_items(company_id, id),
  foreign key (company_id, product_id)
    references public.products(company_id, id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id),
  foreign key (company_id, flavor_id)
    references public.flavors(company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  check (parent_item_id is null or parent_item_id <> id),
  check (item_kind <> 'catalogo' or product_variant_id is not null),
  check (item_kind <> 'personalizado'
    or (description_snapshot is not null
      and char_length(trim(description_snapshot)) > 0
      and unit_price is not null)),
  check (item_kind = 'adicional' or parent_item_id is null),
  -- Linha fecha em centavos; sem preço, sem valores derivados.
  check ((unit_price is null and gross_amount is null
      and net_amount is null and discount_amount = 0)
    or (unit_price is not null
      and gross_amount = round(quantity * unit_price, 2)
      and discount_amount <= gross_amount
      and net_amount = gross_amount - discount_amount)),
  -- Preço manual sobre item de catálogo exige justificativa (owner/admin
  -- é conferido no repositório).
  check (price_source <> 'manual' or product_variant_id is null
    or (manual_price_reason is not null
      and char_length(trim(manual_price_reason)) > 0))
);
create index if not exists sales_order_items_order_idx
  on public.sales_order_items(company_id, sales_order_id, sort_order)
  where deleted_at is null;
create index if not exists sales_order_items_variant_idx
  on public.sales_order_items(company_id, product_variant_id)
  where deleted_at is null;

-- --------------------------------------------------------------- eventos
-- Histórico imutável de transições/alterações (plano §2.7).
create table if not exists public.sales_order_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  sales_order_id uuid not null,
  event_type text not null
    check (event_type in ('criado','editado','emitido','revisado',
      'aprovado_convertido','recusado','expirado','confirmado',
      'sinal_dispensado','em_producao','pronto','entregue','cancelado',
      'duplicado','excluido')),
  from_status text,
  to_status text,
  actor_user_id uuid references public.profiles(id),
  reason text,
  summary jsonb not null default '{}'::jsonb
    check (jsonb_typeof(summary) = 'object'),
  idempotency_key text
    check (idempotency_key is null
      or char_length(idempotency_key) between 8 and 200),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id)
);
create unique index if not exists sales_order_events_idempotency_uq
  on public.sales_order_events(company_id, sales_order_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists sales_order_events_order_idx
  on public.sales_order_events(company_id, sales_order_id, created_at);

-- ------------------------------------------- necessidade de estoque
-- Fundação da etapa 4 (reserva/baixa): a necessidade congelada na
-- confirmação mora aqui; nesta etapa nenhuma linha é gerada ainda.
create table if not exists public.sales_order_stock_requirements (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  sales_order_id uuid not null,
  sales_order_item_id uuid,
  stock_item_id uuid not null,
  requirement_kind text not null
    check (requirement_kind in
      ('insumo','produto_acabado','revenda','embalagem')),
  qty_required numeric(18,6) not null check (qty_required > 0),
  qty_reserved numeric(18,6) not null default 0 check (qty_reserved >= 0),
  qty_consumed numeric(18,6) not null default 0 check (qty_consumed >= 0),
  qty_pending numeric(18,6) not null default 0 check (qty_pending >= 0),
  recipe_id uuid,
  recipe_version_id uuid,
  explosion_snapshot jsonb
    check (explosion_snapshot is null
      or jsonb_typeof(explosion_snapshot) = 'object'),
  reservation_id uuid,
  consumption_operation_id uuid,
  release_status text not null default 'nao_reservado'
    check (release_status in ('nao_reservado','reservado','parcial',
      'pendente','consumido','liberado')),
  revision int not null default 1 check (revision >= 1),
  is_current boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_item_id)
    references public.sales_order_items(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id),
  foreign key (company_id, reservation_id)
    references public.stock_reservations(company_id, id),
  foreign key (company_id, consumption_operation_id)
    references public.stock_operations(company_id, id),
  check (qty_reserved <= qty_required + qty_consumed),
  check (qty_consumed <= qty_required)
);
create unique index if not exists sales_stock_requirements_current_uq
  on public.sales_order_stock_requirements(
    company_id, sales_order_id, requirement_kind, stock_item_id)
  where is_current;
create index if not exists sales_stock_requirements_order_idx
  on public.sales_order_stock_requirements(company_id, sales_order_id);
create index if not exists sales_stock_requirements_item_idx
  on public.sales_order_stock_requirements(company_id, stock_item_id)
  where is_current;

-- ------------------------------------------------------------- guardas
-- Transição inválida, número trocado, cliente trocado por não-admin ou
-- versão não incrementada não entram nem por SQL direto sob RLS.
create or replace function app.check_sales_order_update()
returns trigger language plpgsql as $$
declare
  allowed boolean;
begin
  if new.version <> old.version + 1 then
    raise exception 'versao_desatualizada' using errcode = '23514';
  end if;
  if (old.quote_number is not null
      and (new.quote_number is distinct from old.quote_number
        or new.quote_year is distinct from old.quote_year))
    or (old.order_number is not null
      and (new.order_number is distinct from old.order_number
        or new.order_year is distinct from old.order_year)) then
    raise exception 'numero_documento_imutavel' using errcode = '23514';
  end if;
  if new.customer_id is distinct from old.customer_id
    and not app.has_company_role(new.company_id, array['owner','admin']) then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    allowed := case old.status
      when 'orcamento_rascunho' then new.status in ('orcamento','cancelado')
      when 'orcamento' then new.status in ('aguardando_sinal',
        'orcamento_recusado','orcamento_expirado','cancelado')
      when 'aguardando_sinal' then new.status in ('confirmado','cancelado')
      when 'confirmado' then new.status in ('em_producao','pronto',
        'aguardando_sinal','cancelado')
      when 'em_producao' then new.status in ('pronto','cancelado')
      when 'pronto' then new.status in ('entregue','cancelado')
      else false end;
    if not allowed then
      raise exception 'transicao_invalida:%->%', old.status, new.status
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists sales_orders_guard on public.sales_orders;
create trigger sales_orders_guard
  before update on public.sales_orders
  for each row execute function app.check_sales_order_update();

-- Item adicional aponta para item pai do mesmo documento (não adicional);
-- item de documento terminal/em produção não muda nem por SQL direto.
create or replace function app.check_sales_order_item()
returns trigger language plpgsql as $$
declare
  doc_status text;
  parent_kind text;
  parent_order uuid;
begin
  if tg_op = 'DELETE' then
    select status into doc_status from public.sales_orders
      where company_id = old.company_id and id = old.sales_order_id;
    if doc_status is distinct from 'orcamento_rascunho' then
      raise exception 'documento_nao_editavel' using errcode = '23514';
    end if;
    return old;
  end if;
  select status into doc_status from public.sales_orders
    where company_id = new.company_id and id = new.sales_order_id;
  if doc_status is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if doc_status not in ('orcamento_rascunho','orcamento',
      'aguardando_sinal','confirmado') then
    raise exception 'documento_nao_editavel' using errcode = '23514';
  end if;
  if new.parent_item_id is not null then
    select item_kind, sales_order_id into parent_kind, parent_order
      from public.sales_order_items
      where company_id = new.company_id and id = new.parent_item_id
        and deleted_at is null;
    if parent_order is distinct from new.sales_order_id
      or parent_kind = 'adicional' then
      raise exception 'item_pai_invalido' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists sales_order_items_guard
  on public.sales_order_items;
create trigger sales_order_items_guard
  before insert or update or delete on public.sales_order_items
  for each row execute function app.check_sales_order_item();

-- Evento é imutável: correção é evento novo.
create or replace function app.check_sales_event_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
drop trigger if exists sales_order_events_immutable
  on public.sales_order_events;
create trigger sales_order_events_immutable
  before update or delete on public.sales_order_events
  for each row execute function app.check_sales_event_immutable();

-- ------------------------------------------------------------------- RLS
-- Matriz do plano §2.9 no recorte da etapa 2: ler = qualquer membro;
-- criar/editar/emitir/aprovar/pedido rápido = owner/admin/member;
-- excluir rascunho = owner/admin; viewer não escreve. Guardas finas
-- (preço manual, desconto acima do limite, cancelar em produção,
-- entregar com saldo, dispensar sinal) são do repositório.
do $$ declare t text; begin
  foreach t in array array[
    'sales_document_counters','sales_orders','sales_order_items',
    'sales_order_events','sales_order_stock_requirements'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('grant select, insert, update, delete on public.%I '
      'to authenticated', t);
  end loop;
  foreach t in array array[
    'sales_document_counters','sales_orders','sales_order_items',
    'sales_order_stock_requirements'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

do $$ declare t text; begin
  foreach t in array array[
    'sales_document_counters','sales_orders','sales_order_items',
    'sales_order_stock_requirements'] loop
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format(
      'create policy %I_insert on public.%I for insert to authenticated '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member'']))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format(
      'create policy %I_update on public.%I for update to authenticated '
      'using (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member''])) '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member'']))', t, t);
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format(
      'create policy %I_delete on public.%I for delete to authenticated '
      'using (app.has_company_role(company_id, array[''owner'',''admin'']))',
      t, t);
  end loop;
end $$;

-- Soft delete de documento (só rascunho, pela constraint) é owner/admin,
-- mesmo via SQL direto: a policy de update acima é substituída.
drop policy if exists sales_orders_update on public.sales_orders;
create policy sales_orders_update on public.sales_orders
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (
    app.has_company_role(company_id, array['owner','admin','member'])
    and (deleted_at is null
      or app.has_company_role(company_id, array['owner','admin'])));

-- Eventos: só inserção (pelo servidor em transação) e leitura.
drop policy if exists sales_order_events_insert
  on public.sales_order_events;
create policy sales_order_events_insert on public.sales_order_events
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member'])
    and actor_user_id = app.current_user_id());
