-- GestConfeita Fase 4 · etapa 2 — compras e recebimentos (plano §2.6,
-- §3.4, §3.9, §3.10). Pedido de compra com número sequencial por
-- empresa, recebimento parcial/total/avulso com conferência
-- (aceita/recusada), rateio de frete/desconto/outros gravado linha a
-- linha e vínculo lote -> item do recebimento. Pagamento NÃO gera
-- conta a pagar nesta fase: condições ficam como snapshot informativo
-- para a Fase 7. Recebimento postado é imutável; correção é estorno.

-- ------------------------------------------- pedidos de compra
create table if not exists public.purchase_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  supplier_id uuid not null,
  -- Sequencial por empresa, atribuído por trigger (contador abaixo).
  order_number int not null check (order_number > 0),
  status text not null default 'rascunho'
    check (status in ('rascunho','enviado','confirmado',
                      'parcialmente_recebido','recebido','cancelado')),
  order_date date not null default current_date,
  expected_delivery_date date,
  -- Snapshot das condições no ato do pedido (informação p/ Fase 7).
  payment_terms text,
  freight_amount numeric(14,2) not null default 0
    check (freight_amount >= 0),
  discount_amount numeric(14,2) not null default 0
    check (discount_amount >= 0),
  other_costs_amount numeric(14,2) not null default 0
    check (other_costs_amount >= 0),
  -- Totais sempre recalculados no servidor a partir dos itens.
  subtotal_amount numeric(18,6) not null default 0
    check (subtotal_amount >= 0),
  total_amount numeric(18,6) not null default 0 check (total_amount >= 0),
  notes text,
  sent_at timestamptz,
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id),
  cancel_reason text,
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, order_number),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  check (status <> 'cancelado'
         or (cancel_reason is not null
             and char_length(trim(cancel_reason)) > 0))
);
create index if not exists purchase_orders_company_status_idx
  on public.purchase_orders(company_id, status, created_at desc);
create index if not exists purchase_orders_supplier_idx
  on public.purchase_orders(company_id, supplier_id, created_at desc);

-- Contador do número sequencial por empresa (só o trigger escreve).
create table if not exists public.purchase_order_counters (
  company_id uuid primary key references public.companies(id)
    on delete cascade,
  last_number int not null default 0 check (last_number >= 0)
);

create or replace function app.assign_purchase_order_number()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  insert into public.purchase_order_counters(company_id, last_number)
  values (new.company_id, 1)
  on conflict (company_id) do update
    set last_number = public.purchase_order_counters.last_number + 1
  returning last_number into new.order_number;
  return new;
end $$;
drop trigger if exists purchase_orders_number on public.purchase_orders;
create trigger purchase_orders_number before insert
  on public.purchase_orders
  for each row execute function app.assign_purchase_order_number();

create table if not exists public.purchase_order_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  purchase_order_id uuid not null,
  stock_item_id uuid not null,
  -- Embalagem de referência do fornecedor (snapshot na linha).
  supplier_item_id uuid,
  package_qty numeric(18,6) check (package_qty is null or package_qty > 0),
  package_unit_code text references public.units(code),
  package_price numeric(14,2)
    check (package_price is null or package_price >= 0),
  line_number int not null default 0 check (line_number >= 0),
  -- Quantidade pedida na unidade de compra; preço por unidade de compra.
  ordered_qty numeric(18,6) not null check (ordered_qty > 0),
  purchase_unit_code text not null references public.units(code),
  unit_price numeric(18,6) not null check (unit_price >= 0),
  line_total numeric(18,6) not null check (line_total >= 0),
  -- Conferidos nos recebimentos/cancelamento (servidor mantém).
  received_qty numeric(18,6) not null default 0 check (received_qty >= 0),
  cancelled_qty numeric(18,6) not null default 0 check (cancelled_qty >= 0),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  check (received_qty + cancelled_qty <= ordered_qty),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, supplier_item_id)
    references public.supplier_items(company_id, id)
);
create index if not exists purchase_order_items_order_idx
  on public.purchase_order_items(company_id, purchase_order_id, line_number);
create index if not exists purchase_order_items_item_idx
  on public.purchase_order_items(company_id, stock_item_id);

-- ------------------------------------------- recebimentos
create table if not exists public.goods_receipts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  -- Ligado ao pedido ou avulso (fornecedor + motivo, sem pedido fingido).
  purchase_order_id uuid,
  supplier_id uuid not null,
  status text not null default 'postado'
    check (status in ('postado','estornado')),
  received_at timestamptz not null default now(),
  document_number text,
  reason text,
  notes text,
  -- Custos reais desta entrega (rateados nos itens aceitos).
  freight_amount numeric(14,2) not null default 0
    check (freight_amount >= 0),
  discount_amount numeric(14,2) not null default 0
    check (discount_amount >= 0),
  other_costs_amount numeric(14,2) not null default 0
    check (other_costs_amount >= 0),
  subtotal_amount numeric(18,6) not null default 0
    check (subtotal_amount >= 0),
  total_amount numeric(18,6) not null default 0 check (total_amount >= 0),
  -- Operação de entrada no livro-razão (nula se tudo foi recusado).
  stock_operation_id uuid,
  reversal_operation_id uuid,
  reversed_at timestamptz,
  reversed_by uuid references public.profiles(id),
  reversal_reason text,
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null check (char_length(payload_hash) > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  check (purchase_order_id is not null
         or (reason is not null and char_length(trim(reason)) > 0)),
  check (status <> 'estornado'
         or (reversal_reason is not null
             and char_length(trim(reversal_reason)) > 0)),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, reversal_operation_id)
    references public.stock_operations(company_id, id)
);
create unique index if not exists goods_receipts_operation_uq
  on public.goods_receipts(company_id, stock_operation_id)
  where stock_operation_id is not null;
create index if not exists goods_receipts_order_idx
  on public.goods_receipts(company_id, purchase_order_id, created_at desc);
create index if not exists goods_receipts_supplier_idx
  on public.goods_receipts(company_id, supplier_id, created_at desc);

create table if not exists public.goods_receipt_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  goods_receipt_id uuid not null,
  purchase_order_item_id uuid,
  stock_item_id uuid not null,
  supplier_item_id uuid,
  line_number int not null default 0 check (line_number >= 0),
  -- Conferência na unidade de compra; recusada fora de estoque/custo.
  accepted_qty numeric(18,6) not null default 0 check (accepted_qty >= 0),
  rejected_qty numeric(18,6) not null default 0 check (rejected_qty >= 0),
  rejection_reason text,
  purchase_unit_code text not null references public.units(code),
  -- Preço real por unidade de compra nesta entrega.
  unit_price numeric(18,6) not null check (unit_price >= 0),
  goods_amount numeric(18,6) not null default 0 check (goods_amount >= 0),
  -- Rateio gravado (proporcional ao valor; soma = custo da entrega).
  allocated_freight numeric(18,6) not null default 0
    check (allocated_freight >= 0),
  allocated_discount numeric(18,6) not null default 0
    check (allocated_discount >= 0),
  allocated_other_costs numeric(18,6) not null default 0
    check (allocated_other_costs >= 0),
  acquisition_total_amount numeric(18,6) not null default 0
    check (acquisition_total_amount >= 0),
  -- Conversão da embalagem para a unidade base (original registrada).
  accepted_qty_base numeric(18,6) not null default 0
    check (accepted_qty_base >= 0),
  base_unit_code text not null references public.units(code),
  acquisition_unit_cost_base numeric(18,10) not null default 0
    check (acquisition_unit_cost_base >= 0),
  lot_code text,
  expires_at date,
  manufactured_at date,
  -- Histórico de preço fonte `compra` gerado por este item (se houve).
  price_history_id uuid,
  notes text,
  created_at timestamptz not null default now(),
  unique (company_id, id),
  check (accepted_qty + rejected_qty > 0),
  check (rejected_qty = 0
         or (rejection_reason is not null
             and char_length(trim(rejection_reason)) > 0)),
  check ((accepted_qty > 0 and accepted_qty_base > 0)
         or (accepted_qty = 0 and accepted_qty_base = 0)),
  foreign key (company_id, goods_receipt_id)
    references public.goods_receipts(company_id, id),
  foreign key (company_id, purchase_order_item_id)
    references public.purchase_order_items(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, supplier_item_id)
    references public.supplier_items(company_id, id),
  -- Circular com o histórico (que referencia este item): diferível
  -- para os dois nascerem na mesma transação do recebimento.
  foreign key (company_id, price_history_id)
    references public.ingredient_price_history(company_id, id)
    deferrable initially deferred
);
create index if not exists goods_receipt_items_receipt_idx
  on public.goods_receipt_items(company_id, goods_receipt_id, line_number);
create index if not exists goods_receipt_items_item_idx
  on public.goods_receipt_items(company_id, stock_item_id);

-- Lote -> item do recebimento que o originou (FK composta).
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'stock_lots_goods_receipt_item_fk'
      and conrelid = 'public.stock_lots'::regclass) then
    alter table public.stock_lots
      add constraint stock_lots_goods_receipt_item_fk
      foreign key (company_id, goods_receipt_item_id)
      references public.goods_receipt_items(company_id, id)
      deferrable initially deferred;
  end if;
end $$;
create index if not exists stock_lots_receipt_item_idx
  on public.stock_lots(company_id, goods_receipt_item_id)
  where goods_receipt_item_id is not null;

-- Histórico de preço: referência ao item recebido, uma única vez.
alter table public.ingredient_price_history
  add column if not exists goods_receipt_item_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'ingredient_price_history_receipt_item_fk'
      and conrelid = 'public.ingredient_price_history'::regclass) then
    alter table public.ingredient_price_history
      add constraint ingredient_price_history_receipt_item_fk
      foreign key (company_id, goods_receipt_item_id)
      references public.goods_receipt_items(company_id, id)
      deferrable initially deferred;
  end if;
end $$;
create unique index if not exists ingredient_price_history_receipt_uq
  on public.ingredient_price_history(company_id, goods_receipt_item_id)
  where goods_receipt_item_id is not null;

-- A guarda de imutabilidade do histórico passa a cobrir a referência.
create or replace function app.check_ingredient_price_history_immutable()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if old.valid_to is not null
    or new.valid_to is null
    or new.id is distinct from old.id
    or new.company_id is distinct from old.company_id
    or new.ingredient_id is distinct from old.ingredient_id
    or new.supplier_id is distinct from old.supplier_id
    or new.purchase_qty is distinct from old.purchase_qty
    or new.purchase_unit_code is distinct from old.purchase_unit_code
    or new.purchase_price is distinct from old.purchase_price
    or new.unit_cost_base is distinct from old.unit_cost_base
    or new.source is distinct from old.source
    or new.valid_from is distinct from old.valid_from
    or new.notes is distinct from old.notes
    or new.created_by is distinct from old.created_by
    or new.supersedes_id is distinct from old.supersedes_id
    or new.goods_receipt_item_id is distinct from old.goods_receipt_item_id
    or new.created_at is distinct from old.created_at
    or new.deleted_at is distinct from old.deleted_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  return new;
end $$;

-- Lote: goods_receipt_item_id só entra uma vez (nulo -> item), na
-- postagem do recebimento; depois é imutável como o resto do lote.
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
     or (old.goods_receipt_item_id is not null
         and new.goods_receipt_item_id
             is distinct from old.goods_receipt_item_id)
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

-- Vínculo lote novo -> item do recebimento (member+; lote compartilhado
-- implícito ou já existente não é religado a outra entrega).
create or replace function app.link_stock_lot_receipt_item(
  p_company_id uuid, p_lot_id uuid, p_receipt_item_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_role text;
  v_lot_item uuid;
  v_receipt_item uuid;
begin
  select role into v_role from public.company_members
   where company_id = p_company_id and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_role = 'viewer' then
    raise exception 'somente_leitura' using errcode = '42501';
  end if;
  select stock_item_id into v_lot_item from public.stock_lots
   where company_id = p_company_id and id = p_lot_id
     and goods_receipt_item_id is null and not is_implicit_default;
  select stock_item_id into v_receipt_item
    from public.goods_receipt_items
   where company_id = p_company_id and id = p_receipt_item_id;
  if v_lot_item is null or v_receipt_item is null
     or v_lot_item <> v_receipt_item then
    raise exception 'vinculo_lote_invalido' using errcode = '23514';
  end if;
  update public.stock_lots set goods_receipt_item_id = p_receipt_item_id
   where company_id = p_company_id and id = p_lot_id;
  return jsonb_build_object('lotId', p_lot_id,
                            'goodsReceiptItemId', p_receipt_item_id);
end $$;

-- ------------------------------------------------------- guardas
-- Pedido: identidade imutável; cancelado não muda mais (o estorno de
-- recebimento parcial só mexe nas quantidades dos itens).
create or replace function app.check_purchase_order_update()
returns trigger language plpgsql as $$
begin
  if new.id is distinct from old.id
     or new.company_id is distinct from old.company_id
     or new.supplier_id is distinct from old.supplier_id
     or new.order_number is distinct from old.order_number
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  if old.status = 'cancelado' and new.status <> 'cancelado' then
    raise exception 'pedido_cancelado' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists purchase_orders_update_guard
  on public.purchase_orders;
create trigger purchase_orders_update_guard before update
  on public.purchase_orders
  for each row execute function app.check_purchase_order_update();
drop trigger if exists purchase_orders_no_delete on public.purchase_orders;
create trigger purchase_orders_no_delete before delete
  on public.purchase_orders
  for each row execute function app.check_stock_immutable();

-- Itens do pedido: fora do rascunho, só recebido/cancelado conferidos
-- mudam; item novo/excluído só em rascunho.
create or replace function app.check_purchase_order_item_write()
returns trigger language plpgsql as $$
declare v_status text;
begin
  if tg_op = 'DELETE' then
    select status into v_status from public.purchase_orders
     where company_id = old.company_id and id = old.purchase_order_id;
    if v_status <> 'rascunho' then
      raise exception 'pedido_nao_editavel' using errcode = '23514';
    end if;
    return old;
  end if;
  select status into v_status from public.purchase_orders
   where company_id = new.company_id and id = new.purchase_order_id;
  if tg_op = 'INSERT' then
    if v_status <> 'rascunho' then
      raise exception 'pedido_nao_editavel' using errcode = '23514';
    end if;
    return new;
  end if;
  if v_status <> 'rascunho' and (
       new.id is distinct from old.id
       or new.company_id is distinct from old.company_id
       or new.purchase_order_id is distinct from old.purchase_order_id
       or new.stock_item_id is distinct from old.stock_item_id
       or new.supplier_item_id is distinct from old.supplier_item_id
       or new.package_qty is distinct from old.package_qty
       or new.package_unit_code is distinct from old.package_unit_code
       or new.package_price is distinct from old.package_price
       or new.ordered_qty is distinct from old.ordered_qty
       or new.purchase_unit_code is distinct from old.purchase_unit_code
       or new.unit_price is distinct from old.unit_price
       or new.line_total is distinct from old.line_total)
  then raise exception 'pedido_nao_editavel' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists purchase_order_items_guard
  on public.purchase_order_items;
create trigger purchase_order_items_guard
  before insert or update or delete on public.purchase_order_items
  for each row execute function app.check_purchase_order_item_write();

-- Recebimento: únicos updates são vincular a operação de entrada
-- (nulo -> operação, na mesma transação) e postado -> estornado.
create or replace function app.check_goods_receipt_update()
returns trigger language plpgsql as $$
begin
  if new.id is distinct from old.id
     or new.company_id is distinct from old.company_id
     or new.purchase_order_id is distinct from old.purchase_order_id
     or new.supplier_id is distinct from old.supplier_id
     or new.received_at is distinct from old.received_at
     or new.document_number is distinct from old.document_number
     or new.reason is distinct from old.reason
     or new.notes is distinct from old.notes
     or new.freight_amount is distinct from old.freight_amount
     or new.discount_amount is distinct from old.discount_amount
     or new.other_costs_amount is distinct from old.other_costs_amount
     or new.subtotal_amount is distinct from old.subtotal_amount
     or new.total_amount is distinct from old.total_amount
     or (old.stock_operation_id is not null
         and new.stock_operation_id is distinct from old.stock_operation_id)
     or (old.status = 'estornado' and new.status <> 'estornado')
     or (old.reversal_operation_id is not null
         and new.reversal_operation_id
             is distinct from old.reversal_operation_id)
     or new.idempotency_key is distinct from old.idempotency_key
     or new.payload_hash is distinct from old.payload_hash
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists goods_receipts_update_guard
  on public.goods_receipts;
create trigger goods_receipts_update_guard before update
  on public.goods_receipts
  for each row execute function app.check_goods_receipt_update();
drop trigger if exists goods_receipts_no_delete on public.goods_receipts;
create trigger goods_receipts_no_delete before delete
  on public.goods_receipts
  for each row execute function app.check_stock_immutable();

-- Item do recebimento postado não se edita nem apaga.
drop trigger if exists goods_receipt_items_immutable
  on public.goods_receipt_items;
create trigger goods_receipt_items_immutable before update or delete
  on public.goods_receipt_items
  for each row execute function app.check_stock_immutable();

do $$ declare t text; begin
  foreach t in array array['purchase_orders','purchase_order_items',
                           'goods_receipts'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- ------------------------------------------------------- RLS e grants
-- Matriz §2.10: leitura de membro; member cria/envia/confirma pedido,
-- recebe e cancela sem recebimento; cancelar com recebimento (restante)
-- e estornar recebimento são owner/admin.
alter table public.purchase_orders enable row level security;
drop policy if exists purchase_orders_select on public.purchase_orders;
create policy purchase_orders_select on public.purchase_orders
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists purchase_orders_insert on public.purchase_orders;
create policy purchase_orders_insert on public.purchase_orders
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists purchase_orders_update on public.purchase_orders;
create policy purchase_orders_update on public.purchase_orders
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and (status <> 'cancelado'
      or app.has_company_role(company_id, array['owner','admin'])
      or not exists (
        select 1 from public.goods_receipts gr
        where gr.company_id = purchase_orders.company_id
          and gr.purchase_order_id = purchase_orders.id
          and gr.status = 'postado')));
revoke delete on public.purchase_orders from authenticated;
grant select, insert, update on public.purchase_orders to authenticated;

alter table public.purchase_order_items enable row level security;
drop policy if exists purchase_order_items_select
  on public.purchase_order_items;
create policy purchase_order_items_select on public.purchase_order_items
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists purchase_order_items_insert
  on public.purchase_order_items;
create policy purchase_order_items_insert on public.purchase_order_items
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists purchase_order_items_update
  on public.purchase_order_items;
create policy purchase_order_items_update on public.purchase_order_items
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists purchase_order_items_delete
  on public.purchase_order_items;
create policy purchase_order_items_delete on public.purchase_order_items
  for delete to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']));
grant select, insert, update, delete on public.purchase_order_items
  to authenticated;

alter table public.goods_receipts enable row level security;
drop policy if exists goods_receipts_select on public.goods_receipts;
create policy goods_receipts_select on public.goods_receipts
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists goods_receipts_insert on public.goods_receipts;
create policy goods_receipts_insert on public.goods_receipts
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists goods_receipts_update on public.goods_receipts;
create policy goods_receipts_update on public.goods_receipts
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and (status <> 'estornado'
      or app.has_company_role(company_id, array['owner','admin'])));
revoke delete on public.goods_receipts from authenticated;
grant select, insert, update on public.goods_receipts to authenticated;

alter table public.goods_receipt_items enable row level security;
drop policy if exists goods_receipt_items_select
  on public.goods_receipt_items;
create policy goods_receipt_items_select on public.goods_receipt_items
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists goods_receipt_items_insert
  on public.goods_receipt_items;
create policy goods_receipt_items_insert on public.goods_receipt_items
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
revoke update, delete on public.goods_receipt_items from authenticated;
grant select, insert on public.goods_receipt_items to authenticated;

-- Contador: ninguém lê/escreve direto (só o trigger security definer).
alter table public.purchase_order_counters enable row level security;
revoke all on public.purchase_order_counters from authenticated;

revoke all on function app.link_stock_lot_receipt_item(uuid, uuid, uuid)
  from public;
revoke all on function app.assign_purchase_order_number() from public;
grant execute on function app.link_stock_lot_receipt_item(uuid, uuid, uuid)
  to authenticated;
