-- GestConfeita Fase 4 · etapa 1 — base de estoque (plano §2.1–2.5, §2.10).
-- Livro-razão: operações + linhas imutáveis são a fonte da verdade;
-- saldos materializados por item/lote são reconstruíveis das linhas.
-- Postagem só pela função security definer app.post_stock_operation():
-- insert/update/delete direto em operação/linha/saldo é revogado para
-- `authenticated` (leitura por RLS de membro). Quantidades numeric(18,6)
-- na unidade base; custo unitário numeric(18,10) (precisão acima do
-- mínimo do plano para o custo médio não arredondar o total).

-- ------------------------------------------------------------- locais
create table if not exists public.stock_locations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) > 0),
  is_default boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id)
);
create unique index if not exists stock_locations_default_uq
  on public.stock_locations(company_id)
  where is_default and deleted_at is null;
create unique index if not exists stock_locations_name_uq
  on public.stock_locations(company_id, lower(name)) where deleted_at is null;

-- ------------------------------------------------- itens e política
create table if not exists public.stock_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  ingredient_id uuid,
  product_variant_id uuid,
  item_kind text not null
    check (item_kind in ('ingrediente','embalagem','insumo',
                         'produto_acabado','revenda')),
  base_unit_code text not null references public.units(code),
  track_stock boolean not null default true,
  lot_tracking text not null default 'opcional'
    check (lot_tracking in ('nenhum','opcional','obrigatorio')),
  allow_negative boolean not null default false,
  min_qty numeric(18,6) check (min_qty is null or min_qty >= 0),
  target_qty numeric(18,6) check (target_qty is null or target_qty >= 0),
  max_qty numeric(18,6) check (max_qty is null or max_qty >= 0),
  reorder_lead_days int
    check (reorder_lead_days is null or reorder_lead_days >= 0),
  expiry_alert_days int not null default 30
    check (expiry_alert_days >= 0 and expiry_alert_days <= 365),
  is_active boolean not null default true,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  -- Vínculo XOR: ingrediente OU variação, nunca os dois nem nenhum.
  check ((ingredient_id is null) <> (product_variant_id is null)),
  check (min_qty is null or target_qty is null or target_qty >= min_qty),
  check (target_qty is null or max_qty is null or max_qty >= target_qty),
  check (min_qty is null or max_qty is null or max_qty >= min_qty),
  foreign key (company_id, ingredient_id)
    references public.ingredients(company_id, id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id)
);
create unique index if not exists stock_items_ingredient_uq
  on public.stock_items(company_id, ingredient_id)
  where ingredient_id is not null;
create unique index if not exists stock_items_variant_uq
  on public.stock_items(company_id, product_variant_id)
  where product_variant_id is not null;
create index if not exists stock_items_company_kind_idx
  on public.stock_items(company_id, item_kind) where deleted_at is null;

-- --------------------------------------------------------------- lotes
create table if not exists public.stock_lots (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  stock_item_id uuid not null,
  location_id uuid not null,
  lot_code text,
  is_implicit_default boolean not null default false,
  supplier_id uuid,
  -- Origem da compra (etapa 2 cria goods_receipt_items e a FK).
  goods_receipt_item_id uuid,
  received_at timestamptz not null default now(),
  manufactured_at date,
  expires_at date,
  initial_qty numeric(18,6) not null default 0 check (initial_qty >= 0),
  acquisition_unit_cost numeric(18,10) not null default 0
    check (acquisition_unit_cost >= 0),
  -- vencido/esgotado são derivados na leitura (validade/saldo); o status
  -- gravado é o controle manual: ativo/quarentena/bloqueado.
  status text not null default 'ativo'
    check (status in ('ativo','quarentena','bloqueado','vencido','esgotado')),
  status_reason text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id)
);
create unique index if not exists stock_lots_code_uq
  on public.stock_lots(company_id, stock_item_id, lot_code)
  where lot_code is not null;
create unique index if not exists stock_lots_implicit_uq
  on public.stock_lots(company_id, stock_item_id, location_id)
  where is_implicit_default;
create index if not exists stock_lots_item_idx
  on public.stock_lots(company_id, stock_item_id, location_id, status);
create index if not exists stock_lots_expiry_idx
  on public.stock_lots(company_id, expires_at) where expires_at is not null;

-- ------------------------------------------- livro-razão: operações
create table if not exists public.stock_operations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  operation_kind text not null check (operation_kind in (
    'abertura','recebimento_compra','entrada_manual','saida_manual',
    'ajuste_inventario','perda','vencimento','consumo_producao',
    'saida_producao','venda_revenda','devolucao_cliente',
    'devolucao_fornecedor','estorno','transferencia')),
  status text not null default 'postada'
    check (status in ('postada','estornada')),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null check (char_length(payload_hash) > 0),
  source_type text,
  source_id uuid,
  source_kind text,
  reversal_of_id uuid,
  reason_code text,
  reason_notes text,
  negative_authorized boolean not null default false,
  occurred_at timestamptz not null default now(),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, reversal_of_id)
    references public.stock_operations(company_id, id),
  check ((source_type is null) = (source_id is null)),
  check (source_type is null or source_kind is not null),
  check (operation_kind <> 'estorno' or reversal_of_id is not null),
  check (operation_kind not in ('ajuste_inventario','perda','vencimento','estorno')
         or (reason_code is not null and char_length(trim(reason_code)) > 0)),
  check (not negative_authorized
         or (reason_code is not null
             and reason_notes is not null
             and char_length(trim(reason_notes)) > 0))
);
-- Origem externa única: a mesma encomenda/produção não baixa duas vezes.
create unique index if not exists stock_operations_source_uq
  on public.stock_operations(company_id, source_type, source_id, source_kind)
  where source_type is not null;
-- Uma operação só pode ser estornada uma vez.
create unique index if not exists stock_operations_reversal_uq
  on public.stock_operations(company_id, reversal_of_id)
  where reversal_of_id is not null;
create index if not exists stock_operations_company_idx
  on public.stock_operations(company_id, occurred_at desc, created_at desc);

create table if not exists public.stock_movement_lines (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  operation_id uuid not null,
  stock_item_id uuid not null,
  lot_id uuid not null,
  location_id uuid not null,
  line_number int not null default 0 check (line_number >= 0),
  qty_delta numeric(18,6) not null check (qty_delta <> 0),
  unit_cost numeric(18,10) not null check (unit_cost >= 0),
  total_cost numeric(18,6) not null,
  balance_qty_after numeric(18,6) not null,
  lot_balance_qty_after numeric(18,6) not null,
  average_cost_before numeric(18,10) not null check (average_cost_before >= 0),
  average_cost_after numeric(18,10) not null check (average_cost_after >= 0),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  check ((qty_delta > 0 and total_cost >= 0)
         or (qty_delta < 0 and total_cost <= 0)),
  foreign key (company_id, operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, lot_id)
    references public.stock_lots(company_id, id),
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id)
);
create index if not exists stock_lines_item_idx
  on public.stock_movement_lines(company_id, stock_item_id, created_at desc);
create index if not exists stock_lines_operation_idx
  on public.stock_movement_lines(company_id, operation_id);
create index if not exists stock_lines_lot_idx
  on public.stock_movement_lines(company_id, lot_id, created_at desc);

-- --------------------------------------- saldos materializados
create table if not exists public.stock_lot_balances (
  company_id uuid not null references public.companies(id) on delete cascade,
  lot_id uuid not null,
  stock_item_id uuid not null,
  location_id uuid not null,
  qty_on_hand numeric(18,6) not null default 0,
  qty_reserved numeric(18,6) not null default 0 check (qty_reserved >= 0),
  updated_at timestamptz not null default now(),
  primary key (company_id, lot_id),
  foreign key (company_id, lot_id)
    references public.stock_lots(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id)
);
create table if not exists public.stock_item_balances (
  company_id uuid not null references public.companies(id) on delete cascade,
  stock_item_id uuid not null,
  location_id uuid not null,
  qty_on_hand numeric(18,6) not null default 0,
  qty_reserved numeric(18,6) not null default 0 check (qty_reserved >= 0),
  average_unit_cost numeric(18,10) not null default 0
    check (average_unit_cost >= 0),
  total_value numeric(18,6) not null default 0,
  last_movement_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (company_id, stock_item_id, location_id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id)
);

-- --------------------------------- reservas (estrutura; contrato etapa 3)
create table if not exists public.stock_reservations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  status text not null default 'ativa'
    check (status in ('ativa','liberada','consumida','expirada')),
  source_type text,
  source_id uuid,
  source_kind text,
  idempotency_key text check (idempotency_key is null
    or char_length(idempotency_key) between 8 and 200),
  payload_hash text,
  expires_at timestamptz,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  check ((source_type is null) = (source_id is null))
);
create unique index if not exists stock_reservations_idempotency_uq
  on public.stock_reservations(company_id, idempotency_key)
  where idempotency_key is not null;
create unique index if not exists stock_reservations_source_uq
  on public.stock_reservations(company_id, source_type, source_id, source_kind)
  where source_type is not null and status = 'ativa';
create table if not exists public.stock_reservation_lines (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  reservation_id uuid not null,
  stock_item_id uuid not null,
  lot_id uuid not null,
  location_id uuid not null,
  qty_reserved numeric(18,6) not null check (qty_reserved > 0),
  qty_consumed numeric(18,6) not null default 0
    check (qty_consumed >= 0 and qty_consumed <= qty_reserved),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, reservation_id)
    references public.stock_reservations(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, lot_id)
    references public.stock_lots(company_id, id),
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id)
);
create index if not exists stock_reservation_lines_lot_idx
  on public.stock_reservation_lines(company_id, lot_id);
create index if not exists stock_reservation_lines_item_idx
  on public.stock_reservation_lines(company_id, stock_item_id);

-- ------------------------------ itens fornecidos (generaliza o vínculo)
create table if not exists public.supplier_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  supplier_id uuid not null,
  stock_item_id uuid not null,
  supplier_sku text,
  purchase_qty numeric(18,6) not null check (purchase_qty > 0),
  purchase_unit_code text not null references public.units(code),
  purchase_price numeric(14,2) not null check (purchase_price >= 0),
  min_purchase_qty numeric(18,6)
    check (min_purchase_qty is null or min_purchase_qty > 0),
  lead_time_days int check (lead_time_days is null or lead_time_days >= 0),
  is_preferred boolean not null default false,
  last_purchase_at timestamptz,
  last_purchase_price numeric(14,2)
    check (last_purchase_price is null or last_purchase_price >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id)
);
create unique index if not exists supplier_items_link_uq
  on public.supplier_items(company_id, supplier_id, stock_item_id)
  where deleted_at is null;
-- Um fornecedor preferido por item de estoque.
create unique index if not exists supplier_items_preferred_uq
  on public.supplier_items(company_id, stock_item_id)
  where is_preferred and deleted_at is null;
create index if not exists supplier_items_supplier_idx
  on public.supplier_items(company_id, supplier_id) where deleted_at is null;
create index if not exists supplier_items_item_idx
  on public.supplier_items(company_id, stock_item_id) where deleted_at is null;

-- ------------------------------------------------------------ backfill
-- Local padrão "Principal" por empresa existente.
insert into public.stock_locations(company_id, name, is_default)
select c.id, 'Principal', true from public.companies c
where not exists (
  select 1 from public.stock_locations l
  where l.company_id = c.id and l.is_default and l.deleted_at is null);

-- Item de estoque para todo ingrediente/embalagem/insumo (controla saldo)
-- e toda variação (revenda controla; produto acabado nasce desligado até
-- a empresa ativar — plano §2.1).
insert into public.stock_items(
  company_id, ingredient_id, item_kind, base_unit_code, track_stock,
  is_active, deleted_at)
select i.company_id, i.id, i.kind, i.base_unit_code, true,
       i.is_active and i.deleted_at is null, i.deleted_at
from public.ingredients i
where not exists (
  select 1 from public.stock_items s
  where s.company_id = i.company_id and s.ingredient_id = i.id);

insert into public.stock_items(
  company_id, product_variant_id, item_kind, base_unit_code, track_stock,
  is_active, deleted_at)
select v.company_id, v.id,
       case when p.product_type = 'revenda' then 'revenda'
            else 'produto_acabado' end,
       'un', p.product_type = 'revenda',
       v.is_active and v.deleted_at is null, v.deleted_at
from public.product_variants v
join public.products p
  on p.company_id = v.company_id and p.id = v.product_id
where not exists (
  select 1 from public.stock_items s
  where s.company_id = v.company_id and s.product_variant_id = v.id);

-- Migra ingredient_suppliers -> supplier_items sem perder vínculos e
-- aposenta a tabela antiga (o código passa a usar supplier_items).
do $$ begin
  if exists (select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'ingredient_suppliers') then
    insert into public.supplier_items(
      company_id, supplier_id, stock_item_id, purchase_qty,
      purchase_unit_code, purchase_price, is_preferred, deleted_at,
      created_at, updated_at)
    select x.company_id, x.supplier_id, s.id, x.purchase_qty,
           x.purchase_unit_code, x.purchase_price, x.is_preferred,
           x.deleted_at, x.created_at, x.updated_at
    from public.ingredient_suppliers x
    join public.stock_items s
      on s.company_id = x.company_id and s.ingredient_id = x.ingredient_id
    where not exists (
      select 1 from public.supplier_items y
      where y.company_id = x.company_id and y.supplier_id = x.supplier_id
        and y.stock_item_id = s.id and y.deleted_at is null);
    drop table public.ingredient_suppliers;
  end if;
end $$;

-- ------------------------------------------- criação/sincronização
-- Item novo nasce pelo servidor (trigger), nunca por insert solto na UI.
create or replace function app.ensure_stock_item_for_ingredient(
  p_company_id uuid, p_ingredient_id uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select id into v_id from public.stock_items
   where company_id = p_company_id and ingredient_id = p_ingredient_id;
  if v_id is not null then return v_id; end if;
  insert into public.stock_items(
    company_id, ingredient_id, item_kind, base_unit_code, track_stock,
    is_active, deleted_at)
  select i.company_id, i.id, i.kind, i.base_unit_code, true,
         i.is_active and i.deleted_at is null, i.deleted_at
  from public.ingredients i
  where i.company_id = p_company_id and i.id = p_ingredient_id
  returning id into v_id;
  return v_id;
end $$;

create or replace function app.ensure_stock_item_for_variant(
  p_company_id uuid, p_variant_id uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select id into v_id from public.stock_items
   where company_id = p_company_id and product_variant_id = p_variant_id;
  if v_id is not null then return v_id; end if;
  insert into public.stock_items(
    company_id, product_variant_id, item_kind, base_unit_code, track_stock,
    is_active, deleted_at)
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

create or replace function app.on_company_created() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.stock_locations(company_id, name, is_default)
  values (new.id, 'Principal', true)
  on conflict do nothing;
  return new;
end $$;
drop trigger if exists companies_stock_location on public.companies;
create trigger companies_stock_location after insert on public.companies
  for each row execute function app.on_company_created();

create or replace function app.on_ingredient_inserted() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.ensure_stock_item_for_ingredient(new.company_id, new.id);
  return new;
end $$;
drop trigger if exists ingredients_stock_item on public.ingredients;
create trigger ingredients_stock_item after insert on public.ingredients
  for each row execute function app.on_ingredient_inserted();

create or replace function app.on_variant_inserted() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.ensure_stock_item_for_variant(new.company_id, new.id);
  return new;
end $$;
drop trigger if exists variants_stock_item on public.product_variants;
create trigger variants_stock_item after insert on public.product_variants
  for each row execute function app.on_variant_inserted();

-- Mudança de unidade base/tipo com movimentação postada é proibida:
-- o livro-razão está na unidade/tipo antigos.
create or replace function app.guard_ingredient_stock_identity()
returns trigger language plpgsql as $$
begin
  if (new.base_unit_code is distinct from old.base_unit_code
      or new.kind is distinct from old.kind)
     and exists (
       select 1 from public.stock_items s
       join public.stock_movement_lines l
         on l.company_id = s.company_id and l.stock_item_id = s.id
       where s.company_id = old.company_id and s.ingredient_id = old.id)
  then
    raise exception 'unidade_base_em_uso' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists ingredients_stock_guard on public.ingredients;
create trigger ingredients_stock_guard before update on public.ingredients
  for each row execute function app.guard_ingredient_stock_identity();

create or replace function app.guard_product_type_stock() returns trigger
language plpgsql as $$
begin
  if new.product_type is distinct from old.product_type
     and exists (
       select 1 from public.product_variants v
       join public.stock_items s
         on s.company_id = v.company_id and s.product_variant_id = v.id
       join public.stock_movement_lines l
         on l.company_id = s.company_id and l.stock_item_id = s.id
       where v.company_id = old.company_id and v.product_id = old.id)
  then
    raise exception 'produto_tipo_em_uso' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists products_stock_guard on public.products;
create trigger products_stock_guard before update on public.products
  for each row execute function app.guard_product_type_stock();

-- Sincroniza tipo/unidade/ativo do item com o cadastro de origem.
create or replace function app.sync_stock_item_from_ingredient()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  perform app.ensure_stock_item_for_ingredient(new.company_id, new.id);
  update public.stock_items
     set item_kind = new.kind,
         base_unit_code = new.base_unit_code,
         is_active = new.is_active and new.deleted_at is null,
         deleted_at = new.deleted_at
   where company_id = new.company_id and ingredient_id = new.id;
  return new;
end $$;
drop trigger if exists ingredients_stock_sync on public.ingredients;
create trigger ingredients_stock_sync after update on public.ingredients
  for each row execute function app.sync_stock_item_from_ingredient();

create or replace function app.sync_stock_item_from_variant()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  perform app.ensure_stock_item_for_variant(new.company_id, new.id);
  update public.stock_items
     set is_active = new.is_active and new.deleted_at is null,
         deleted_at = new.deleted_at
   where company_id = new.company_id and product_variant_id = new.id;
  return new;
end $$;
drop trigger if exists variants_stock_sync on public.product_variants;
create trigger variants_stock_sync after update on public.product_variants
  for each row execute function app.sync_stock_item_from_variant();

create or replace function app.sync_stock_items_from_product()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if new.product_type is distinct from old.product_type then
    update public.stock_items s
       set item_kind = case when new.product_type = 'revenda'
                            then 'revenda' else 'produto_acabado' end
      from public.product_variants v
     where v.company_id = new.company_id and v.product_id = new.id
       and s.company_id = v.company_id and s.product_variant_id = v.id;
  end if;
  return new;
end $$;
drop trigger if exists products_stock_sync on public.products;
create trigger products_stock_sync after update on public.products
  for each row execute function app.sync_stock_items_from_product();

-- item_kind/base derivam do cadastro de origem e são conferidos aqui.
create or replace function app.check_stock_item_identity() returns trigger
language plpgsql as $$
declare v_kind text; v_base text;
begin
  if new.ingredient_id is not null then
    select i.kind, i.base_unit_code into v_kind, v_base
    from public.ingredients i
    where i.company_id = new.company_id and i.id = new.ingredient_id;
    if v_kind is null or new.item_kind <> v_kind
       or new.base_unit_code <> v_base then
      raise exception 'item_estoque_incompativel' using errcode = '23514';
    end if;
  else
    select case when p.product_type = 'revenda' then 'revenda'
                else 'produto_acabado' end
      into v_kind
    from public.product_variants v
    join public.products p
      on p.company_id = v.company_id and p.id = v.product_id
    where v.company_id = new.company_id and v.id = new.product_variant_id;
    if v_kind is null or new.item_kind <> v_kind
       or new.base_unit_code <> 'un' then
      raise exception 'item_estoque_incompativel' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists stock_items_identity on public.stock_items;
create trigger stock_items_identity before insert or update
  on public.stock_items
  for each row execute function app.check_stock_item_identity();

-- ----------------------------------------------------- imutabilidade
-- Linha postada não se edita nem apaga — inclusive via SQL direto.
-- Correção é estorno + nova operação (plano §3.9).
create or replace function app.check_stock_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
drop trigger if exists stock_lines_immutable on public.stock_movement_lines;
create trigger stock_lines_immutable before update or delete
  on public.stock_movement_lines
  for each row execute function app.check_stock_immutable();
drop trigger if exists stock_operations_no_delete on public.stock_operations;
create trigger stock_operations_no_delete before delete
  on public.stock_operations
  for each row execute function app.check_stock_immutable();

-- Operação: único update permitido é postada -> estornada.
create or replace function app.check_stock_operation_update()
returns trigger language plpgsql as $$
begin
  if old.status <> 'postada' or new.status <> 'estornada'
     or new.id is distinct from old.id
     or new.company_id is distinct from old.company_id
     or new.operation_kind is distinct from old.operation_kind
     or new.idempotency_key is distinct from old.idempotency_key
     or new.payload_hash is distinct from old.payload_hash
     or new.source_type is distinct from old.source_type
     or new.source_id is distinct from old.source_id
     or new.source_kind is distinct from old.source_kind
     or new.reversal_of_id is distinct from old.reversal_of_id
     or new.reason_code is distinct from old.reason_code
     or new.reason_notes is distinct from old.reason_notes
     or new.negative_authorized is distinct from old.negative_authorized
     or new.occurred_at is distinct from old.occurred_at
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists stock_operations_update_guard
  on public.stock_operations;
create trigger stock_operations_update_guard before update
  on public.stock_operations
  for each row execute function app.check_stock_operation_update();

-- Lote postado: só status manual (quarentena/bloqueio) e motivo mudam.
create or replace function app.check_stock_lot_update() returns trigger
language plpgsql as $$
begin
  if new.id is distinct from old.id
     or new.company_id is distinct from old.company_id
     or new.stock_item_id is distinct from old.stock_item_id
     or new.location_id is distinct from old.location_id
     or new.lot_code is distinct from old.lot_code
     or new.is_implicit_default is distinct from old.is_implicit_default
     or new.supplier_id is distinct from old.supplier_id
     or new.received_at is distinct from old.received_at
     or new.manufactured_at is distinct from old.manufactured_at
     or new.expires_at is distinct from old.expires_at
     or new.initial_qty is distinct from old.initial_qty
     or new.acquisition_unit_cost is distinct from old.acquisition_unit_cost
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists stock_lots_update_guard on public.stock_lots;
create trigger stock_lots_update_guard before update on public.stock_lots
  for each row execute function app.check_stock_lot_update();
drop trigger if exists stock_lots_no_delete on public.stock_lots;
create trigger stock_lots_no_delete before delete on public.stock_lots
  for each row execute function app.check_stock_immutable();

do $$ declare t text; begin
  foreach t in array array[
    'stock_locations','stock_items','stock_lots','stock_operations',
    'stock_reservations','stock_reservation_lines','supplier_items'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- ------------------------------------------- função única de postagem
-- O servidor (lib/repositories/stock.ts) valida e calcula em decimal
-- exato (FEFO, custo médio, disponível) dentro da transação, com trava
-- advisory por item em ordem determinística, e entrega o fato pronto.
-- Esta função é a única porta de escrita do livro-razão: confere papel
-- pela matriz do plano §2.10, idempotência, origem única, estorno único,
-- consistência saldo anterior + linhas = saldo novo, custo de saída =
-- custo médio vigente e negativo só autorizado. Insert direto em
-- operação/linha/saldo é revogado para `authenticated` (abaixo).
create or replace function app.post_stock_operation(p_payload jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_kind text := p_payload->>'operationKind';
  v_key text := p_payload->>'idempotencyKey';
  v_hash text := p_payload->>'payloadHash';
  v_role text;
  v_existing public.stock_operations%rowtype;
  v_operation_id uuid;
  v_lot_ids jsonb := '{}'::jsonb;
  v_lot jsonb;
  v_line jsonb;
  v_balance jsonb;
  v_new_lot_id uuid;
  v_old_qty numeric;
  v_old_avg numeric;
  v_old_reserved numeric;
  v_delta_sum numeric;
begin
  if v_actor is null or v_company is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select role into v_role from public.company_members
   where company_id = v_company and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  -- Matriz §2.10: ajuste/perda/vencimento/estorno/abertura e negativo
  -- autorizado são owner/admin; entrada/saída comum é member+.
  if v_kind in ('ajuste_inventario','perda','vencimento','estorno','abertura')
     or coalesce((p_payload->>'negativeAuthorized')::boolean, false) then
    if v_role not in ('owner','admin') then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
  elsif v_role = 'viewer' then
    raise exception 'somente_leitura' using errcode = '42501';
  end if;

  -- Idempotência: mesma chave + mesmo conteúdo devolve a original.
  select * into v_existing from public.stock_operations
   where company_id = v_company and idempotency_key = v_key;
  if found then
    if v_existing.payload_hash <> v_hash then
      raise exception 'idempotencia_conflito' using errcode = '23505';
    end if;
    return jsonb_build_object('operationId', v_existing.id,
                              'deduplicated', true);
  end if;
  if p_payload->>'sourceType' is not null then
    select * into v_existing from public.stock_operations
     where company_id = v_company
       and source_type = p_payload->>'sourceType'
       and source_id = (p_payload->>'sourceId')::uuid
       and source_kind = p_payload->>'sourceKind';
    if found then
      if v_existing.payload_hash <> v_hash then
        raise exception 'origem_ja_postada' using errcode = '23505';
      end if;
      return jsonb_build_object('operationId', v_existing.id,
                                'deduplicated', true);
    end if;
  end if;

  if v_kind = 'estorno' then
    select * into v_existing from public.stock_operations
     where company_id = v_company
       and id = (p_payload->>'reversalOfId')::uuid;
    if not found or v_existing.status <> 'postada'
       or v_existing.operation_kind = 'estorno' then
      raise exception 'estorno_invalido' using errcode = '23514';
    end if;
  end if;

  if jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb)) = 0 then
    raise exception 'operacao_sem_linhas' using errcode = '23514';
  end if;

  -- Consistência dos saldos de item: anterior + soma das linhas = novo;
  -- reservado não muda na postagem; negativo só autorizado; saída e
  -- ajuste saem pelo custo médio vigente (estorno, pelo custo original).
  for v_balance in
    select * from jsonb_array_elements(p_payload->'itemBalances')
  loop
    select coalesce(qty_on_hand, 0), coalesce(average_unit_cost, 0),
           coalesce(qty_reserved, 0)
      into v_old_qty, v_old_avg, v_old_reserved
    from public.stock_item_balances
    where company_id = v_company
      and stock_item_id = (v_balance->>'stockItemId')::uuid
      and location_id = (v_balance->>'locationId')::uuid;
    if not found then
      v_old_qty := 0; v_old_avg := 0; v_old_reserved := 0;
    end if;
    select coalesce(sum((l->>'qtyDelta')::numeric), 0) into v_delta_sum
    from jsonb_array_elements(p_payload->'lines') l
    where (l->>'stockItemId')::uuid = (v_balance->>'stockItemId')::uuid
      and (l->>'locationId')::uuid = (v_balance->>'locationId')::uuid;
    if abs(v_old_qty + v_delta_sum
           - (v_balance->>'qtyOnHand')::numeric) > 0.000001 then
      raise exception 'saldo_inconsistente' using errcode = '23514';
    end if;
    if abs(v_old_reserved
           - (v_balance->>'qtyReserved')::numeric) > 0.000001 then
      raise exception 'saldo_inconsistente' using errcode = '23514';
    end if;
    if (v_balance->>'qtyOnHand')::numeric < 0
       and not coalesce((p_payload->>'negativeAuthorized')::boolean, false)
    then
      raise exception 'saldo_negativo_nao_autorizado' using errcode = '23514';
    end if;
    if v_kind <> 'estorno' then
      for v_line in
        select * from jsonb_array_elements(p_payload->'lines') l
        where (l->>'stockItemId')::uuid = (v_balance->>'stockItemId')::uuid
          and (l->>'locationId')::uuid = (v_balance->>'locationId')::uuid
          and ((l->>'qtyDelta')::numeric < 0
               or (v_kind = 'ajuste_inventario'
                   and (l->>'qtyDelta')::numeric > 0 and v_old_qty > 0))
      loop
        if abs((v_line->>'unitCost')::numeric - v_old_avg) > 0.000001 then
          raise exception 'custo_saida_invalido' using errcode = '23514';
        end if;
      end loop;
    end if;
  end loop;

  -- Lotes novos (entrada com lote / lote padrão implícito).
  for v_lot in
    select * from jsonb_array_elements(
      coalesce(p_payload->'lots', '[]'::jsonb))
  loop
    insert into public.stock_lots(
      company_id, stock_item_id, location_id, lot_code,
      is_implicit_default, supplier_id, received_at, manufactured_at,
      expires_at, initial_qty, acquisition_unit_cost, status, created_by)
    values (
      v_company, (v_lot->>'stockItemId')::uuid,
      (v_lot->>'locationId')::uuid, v_lot->>'lotCode',
      coalesce((v_lot->>'isImplicitDefault')::boolean, false),
      (v_lot->>'supplierId')::uuid,
      coalesce((v_lot->>'receivedAt')::timestamptz, now()),
      (v_lot->>'manufacturedAt')::date, (v_lot->>'expiresAt')::date,
      (v_lot->>'initialQty')::numeric,
      (v_lot->>'acquisitionUnitCost')::numeric,
      coalesce(v_lot->>'status', 'ativo'), v_actor)
    returning id into v_new_lot_id;
    v_lot_ids := v_lot_ids
      || jsonb_build_object(v_lot->>'tempKey', v_new_lot_id);
  end loop;

  insert into public.stock_operations(
    company_id, operation_kind, idempotency_key, payload_hash,
    source_type, source_id, source_kind, reversal_of_id,
    reason_code, reason_notes, negative_authorized, occurred_at, created_by)
  values (
    v_company, v_kind, v_key, v_hash,
    p_payload->>'sourceType', (p_payload->>'sourceId')::uuid,
    p_payload->>'sourceKind', (p_payload->>'reversalOfId')::uuid,
    p_payload->>'reasonCode', p_payload->>'reasonNotes',
    coalesce((p_payload->>'negativeAuthorized')::boolean, false),
    coalesce((p_payload->>'occurredAt')::timestamptz, now()), v_actor)
  returning id into v_operation_id;

  for v_line in select * from jsonb_array_elements(p_payload->'lines')
  loop
    insert into public.stock_movement_lines(
      company_id, operation_id, stock_item_id, lot_id, location_id,
      line_number, qty_delta, unit_cost, total_cost, balance_qty_after,
      lot_balance_qty_after, average_cost_before, average_cost_after)
    values (
      v_company, v_operation_id, (v_line->>'stockItemId')::uuid,
      coalesce((v_line->>'lotId')::uuid,
               (v_lot_ids->>(v_line->>'lotTempKey'))::uuid),
      (v_line->>'locationId')::uuid,
      coalesce((v_line->>'lineNumber')::int, 0),
      (v_line->>'qtyDelta')::numeric,
      (v_line->>'unitCost')::numeric, (v_line->>'totalCost')::numeric,
      (v_line->>'balanceQtyAfter')::numeric,
      (v_line->>'lotBalanceQtyAfter')::numeric,
      (v_line->>'averageCostBefore')::numeric,
      (v_line->>'averageCostAfter')::numeric);
  end loop;

  for v_balance in
    select * from jsonb_array_elements(p_payload->'lotBalances')
  loop
    insert into public.stock_lot_balances(
      company_id, lot_id, stock_item_id, location_id,
      qty_on_hand, qty_reserved, updated_at)
    values (
      v_company,
      coalesce((v_balance->>'lotId')::uuid,
               (v_lot_ids->>(v_balance->>'lotTempKey'))::uuid),
      (v_balance->>'stockItemId')::uuid,
      (v_balance->>'locationId')::uuid,
      (v_balance->>'qtyOnHand')::numeric,
      (v_balance->>'qtyReserved')::numeric, now())
    on conflict (company_id, lot_id) do update
      set qty_on_hand = excluded.qty_on_hand,
          qty_reserved = excluded.qty_reserved,
          updated_at = now();
  end loop;

  for v_balance in
    select * from jsonb_array_elements(p_payload->'itemBalances')
  loop
    insert into public.stock_item_balances(
      company_id, stock_item_id, location_id, qty_on_hand, qty_reserved,
      average_unit_cost, total_value, last_movement_at, updated_at)
    values (
      v_company, (v_balance->>'stockItemId')::uuid,
      (v_balance->>'locationId')::uuid,
      (v_balance->>'qtyOnHand')::numeric,
      (v_balance->>'qtyReserved')::numeric,
      (v_balance->>'averageUnitCost')::numeric,
      (v_balance->>'totalValue')::numeric,
      coalesce((p_payload->>'occurredAt')::timestamptz, now()), now())
    on conflict (company_id, stock_item_id, location_id) do update
      set qty_on_hand = excluded.qty_on_hand,
          qty_reserved = excluded.qty_reserved,
          average_unit_cost = excluded.average_unit_cost,
          total_value = excluded.total_value,
          last_movement_at = excluded.last_movement_at,
          updated_at = now();
  end loop;

  if v_kind = 'estorno' then
    update public.stock_operations set status = 'estornada'
     where company_id = v_company
       and id = (p_payload->>'reversalOfId')::uuid;
  end if;

  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, v_actor, 'post_stock_operation', 'stock_operations',
          v_operation_id,
          coalesce(p_payload->'auditSummary', '{}'::jsonb));

  return jsonb_build_object('operationId', v_operation_id,
                            'deduplicated', false, 'lotIds', v_lot_ids);
end $$;

-- Quarentena/bloqueio de lote com motivo e auditoria (member+).
create or replace function app.set_stock_lot_status(
  p_company_id uuid, p_lot_id uuid, p_status text, p_reason text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_role text;
  v_old text;
begin
  select role into v_role from public.company_members
   where company_id = p_company_id and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_role = 'viewer' then
    raise exception 'somente_leitura' using errcode = '42501';
  end if;
  if p_status not in ('ativo','quarentena','bloqueado') then
    raise exception 'status_lote_invalido' using errcode = '23514';
  end if;
  if p_status <> 'ativo'
     and (p_reason is null or char_length(trim(p_reason)) < 3) then
    raise exception 'motivo_obrigatorio' using errcode = '23514';
  end if;
  select status into v_old from public.stock_lots
   where company_id = p_company_id and id = p_lot_id;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  update public.stock_lots
     set status = p_status, status_reason = p_reason
   where company_id = p_company_id and id = p_lot_id;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id, v_actor, 'set_stock_lot_status', 'stock_lots',
          p_lot_id, jsonb_build_object('from', v_old, 'to', p_status,
                                       'reason', p_reason));
  return jsonb_build_object('lotId', p_lot_id, 'status', p_status);
end $$;

-- Reconstrução dos saldos materializados a partir do livro-razão
-- (owner/admin). Reservado é preservado (não vem das linhas).
create or replace function app.rebuild_stock_balances(p_company_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_role text;
  v_items int;
  v_lots int;
begin
  select role into v_role from public.company_members
   where company_id = p_company_id and user_id = v_actor;
  if v_role is null or v_role not in ('owner','admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;

  with agg as (
    select l.stock_item_id, l.location_id,
           sum(l.qty_delta) as qty, sum(l.total_cost) as total,
           max(o.occurred_at) as last_at
    from public.stock_movement_lines l
    join public.stock_operations o
      on o.company_id = l.company_id and o.id = l.operation_id
    where l.company_id = p_company_id
    group by l.stock_item_id, l.location_id)
  insert into public.stock_item_balances(
    company_id, stock_item_id, location_id, qty_on_hand, qty_reserved,
    average_unit_cost, total_value, last_movement_at, updated_at)
  select p_company_id, a.stock_item_id, a.location_id, a.qty, 0,
         case when a.qty > 0 then a.total / a.qty else 0 end,
         a.total, a.last_at, now()
  from agg a
  on conflict (company_id, stock_item_id, location_id) do update
    set qty_on_hand = excluded.qty_on_hand,
        total_value = excluded.total_value,
        average_unit_cost = case
          when excluded.qty_on_hand > 0 then excluded.average_unit_cost
          else public.stock_item_balances.average_unit_cost end,
        last_movement_at = excluded.last_movement_at,
        updated_at = now();
  get diagnostics v_items = row_count;

  with agg as (
    select l.lot_id, l.stock_item_id, l.location_id,
           sum(l.qty_delta) as qty
    from public.stock_movement_lines l
    where l.company_id = p_company_id
    group by l.lot_id, l.stock_item_id, l.location_id)
  insert into public.stock_lot_balances(
    company_id, lot_id, stock_item_id, location_id,
    qty_on_hand, qty_reserved, updated_at)
  select p_company_id, a.lot_id, a.stock_item_id, a.location_id,
         a.qty, 0, now()
  from agg a
  on conflict (company_id, lot_id) do update
    set qty_on_hand = excluded.qty_on_hand, updated_at = now();
  get diagnostics v_lots = row_count;

  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id, v_actor, 'rebuild_stock_balances',
          'stock_item_balances', null,
          jsonb_build_object('items', v_items, 'lots', v_lots));
  return jsonb_build_object('items', v_items, 'lots', v_lots);
end $$;

-- ------------------------------------------------------- RLS e grants
-- Matriz do plano §2.10: leitura de membro; política do item e locais
-- só owner/admin; itens fornecidos member+ (excluir só owner/admin);
-- livro-razão/saldos/reservas/lotes sem escrita direta (só funções
-- security definer acima).
alter table public.stock_locations enable row level security;
drop policy if exists stock_locations_select on public.stock_locations;
create policy stock_locations_select on public.stock_locations
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists stock_locations_insert on public.stock_locations;
create policy stock_locations_insert on public.stock_locations
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin']));
drop policy if exists stock_locations_update on public.stock_locations;
create policy stock_locations_update on public.stock_locations
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id, array['owner','admin']));
revoke delete on public.stock_locations from authenticated;
grant select, insert, update on public.stock_locations to authenticated;

alter table public.stock_items enable row level security;
drop policy if exists stock_items_select on public.stock_items;
create policy stock_items_select on public.stock_items
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists stock_items_insert on public.stock_items;
create policy stock_items_insert on public.stock_items
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin']));
drop policy if exists stock_items_update on public.stock_items;
create policy stock_items_update on public.stock_items
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id, array['owner','admin']));
revoke delete on public.stock_items from authenticated;
grant select, insert, update on public.stock_items to authenticated;

do $$ declare t text; begin
  foreach t in array array[
    'stock_lots','stock_operations','stock_movement_lines',
    'stock_lot_balances','stock_item_balances',
    'stock_reservations','stock_reservation_lines'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    -- Sem policy de escrita de propósito: postagem só pela função única.
    execute format(
      'revoke insert, update, delete on public.%I from authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

alter table public.supplier_items enable row level security;
drop policy if exists supplier_items_select on public.supplier_items;
create policy supplier_items_select on public.supplier_items
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists supplier_items_insert on public.supplier_items;
create policy supplier_items_insert on public.supplier_items
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists supplier_items_update on public.supplier_items;
create policy supplier_items_update on public.supplier_items
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(company_id, array['owner','admin','member'])
    and (deleted_at is null
      or app.has_company_role(company_id, array['owner','admin'])));
drop policy if exists supplier_items_delete on public.supplier_items;
create policy supplier_items_delete on public.supplier_items
  for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));
grant select, insert, update, delete on public.supplier_items to authenticated;

revoke all on function app.post_stock_operation(jsonb) from public;
revoke all on function app.set_stock_lot_status(uuid, uuid, text, text)
  from public;
revoke all on function app.rebuild_stock_balances(uuid) from public;
revoke all on function app.ensure_stock_item_for_ingredient(uuid, uuid)
  from public;
revoke all on function app.ensure_stock_item_for_variant(uuid, uuid)
  from public;
grant execute on function app.post_stock_operation(jsonb) to authenticated;
grant execute on function app.set_stock_lot_status(uuid, uuid, text, text)
  to authenticated;
grant execute on function app.rebuild_stock_balances(uuid) to authenticated;
grant execute on function app.ensure_stock_item_for_ingredient(uuid, uuid)
  to authenticated;
grant execute on function app.ensure_stock_item_for_variant(uuid, uuid)
  to authenticated;
