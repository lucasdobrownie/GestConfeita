-- GestConfeita Fase 4 · etapa 3 — inventário, reservas (contrato) e
-- reposição (plano §2.4, §2.7, §2.8, §3.6–3.8).
-- Inventário: sessão com escopo local/categoria/itens, contagem cega
-- opcional, esperado congelado por item/lote, divergência com motivo,
-- recontagem, aprovação owner/admin e postagem como UMA operação
-- `ajuste_inventario` idempotente pela função única de postagem.
-- Movimento durante a contagem devolve a linha à revisão (nunca posta
-- por cima). Sessão postada/cancelada é imutável.
-- Reservas: escrita só por funções security definer que mantêm os
-- saldos reservados materializados (item/lote) coerentes; reserva
-- reduz o disponível sem baixar o físico. Reposição é leitura/cálculo
-- + rascunhos de compra (sem tabela nova).

-- ------------------------------------------------------------- inventário
create table if not exists public.inventory_counts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  status text not null default 'rascunho'
    check (status in ('rascunho','contando','em_revisao','postada','cancelada')),
  scope_kind text not null default 'local'
    check (scope_kind in ('local','categoria','itens')),
  location_id uuid,
  category_id uuid,
  blind_count boolean not null default false,
  -- Tolerância de divergência (% do esperado) que pede recontagem.
  recount_tolerance_pct numeric(9,4) not null default 0
    check (recount_tolerance_pct >= 0 and recount_tolerance_pct <= 1000),
  notes text,
  opened_at timestamptz,
  submitted_at timestamptz,
  approved_by uuid references public.profiles(id),
  approved_at timestamptz,
  posted_operation_id uuid,
  posted_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  check (scope_kind <> 'categoria' or category_id is not null),
  -- Postada sem divergência não gera operação (nada para ajustar).
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id),
  foreign key (company_id, category_id)
    references public.categories(company_id, id),
  foreign key (company_id, posted_operation_id)
    references public.stock_operations(company_id, id)
);
create index if not exists inventory_counts_company_idx
  on public.inventory_counts(company_id, created_at desc);

create table if not exists public.inventory_count_lines (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  inventory_count_id uuid not null,
  stock_item_id uuid not null,
  -- Lote contado; null = item sem lote/saldo (achado entra no lote padrão).
  lot_id uuid,
  location_id uuid not null,
  line_number int not null default 0 check (line_number >= 0),
  -- Esperado congelado ao abrir a contagem (unidade base).
  expected_qty numeric(18,6) not null,
  counted_qty numeric(18,6) check (counted_qty is null or counted_qty >= 0),
  recount_qty numeric(18,6) check (recount_qty is null or recount_qty >= 0),
  divergence_reason text,
  -- Linha devolvida à revisão por movimento durante a contagem.
  needs_review boolean not null default false,
  review_reason text,
  -- Nº de linhas de movimentação do item/lote ao abrir: se crescer,
  -- houve movimento durante a contagem.
  baseline_movement_count bigint not null default 0,
  counted_by uuid references public.profiles(id),
  counted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, inventory_count_id)
    references public.inventory_counts(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, lot_id)
    references public.stock_lots(company_id, id),
  foreign key (company_id, location_id)
    references public.stock_locations(company_id, id)
);
create unique index if not exists inventory_lines_lot_uq
  on public.inventory_count_lines(company_id, inventory_count_id, lot_id)
  where lot_id is not null;
create unique index if not exists inventory_lines_item_uq
  on public.inventory_count_lines(company_id, inventory_count_id, stock_item_id)
  where lot_id is null;
create index if not exists inventory_lines_count_idx
  on public.inventory_count_lines(company_id, inventory_count_id, line_number);

-- Transições da sessão: rascunho -> contando -> em_revisao -> postada;
-- em_revisao pode voltar a contando (recontagem); cancelar de qualquer
-- estado aberto. Postada/cancelada: imutável (inclusive SQL direto).
create or replace function app.check_inventory_count_update()
returns trigger language plpgsql as $$
begin
  if old.status in ('postada','cancelada') then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if new.id is distinct from old.id
     or new.company_id is distinct from old.company_id
     or new.scope_kind is distinct from old.scope_kind
     or new.location_id is distinct from old.location_id
     or new.category_id is distinct from old.category_id
     or new.blind_count is distinct from old.blind_count
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  if new.status is distinct from old.status and not (
       (old.status = 'rascunho' and new.status in ('contando','cancelada'))
    or (old.status = 'contando' and new.status in ('em_revisao','cancelada'))
    or (old.status = 'em_revisao'
        and new.status in ('contando','postada','cancelada'))
  ) then
    raise exception 'transicao_invalida' using errcode = '23514';
  end if;
  if new.status = 'postada' and new.approved_by is null then
    raise exception 'aprovacao_necessaria' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists inventory_counts_update_guard
  on public.inventory_counts;
create trigger inventory_counts_update_guard before update
  on public.inventory_counts
  for each row execute function app.check_inventory_count_update();
drop trigger if exists inventory_counts_no_delete
  on public.inventory_counts;
create trigger inventory_counts_no_delete before delete
  on public.inventory_counts
  for each row execute function app.check_stock_immutable();

-- Linha: esperado/item/lote congelados; contagem só com sessão aberta
-- (contando/em_revisao); sessão postada/cancelada congela as linhas.
create or replace function app.check_inventory_line_write()
returns trigger language plpgsql as $$
declare v_status text;
begin
  select status into v_status from public.inventory_counts
   where company_id = coalesce(new.company_id, old.company_id)
     and id = coalesce(new.inventory_count_id, old.inventory_count_id);
  if tg_op = 'DELETE' then
    if v_status is distinct from 'rascunho' then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    return old;
  end if;
  if v_status in ('postada','cancelada') then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' then
    if new.id is distinct from old.id
       or new.company_id is distinct from old.company_id
       or new.inventory_count_id is distinct from old.inventory_count_id
       or new.stock_item_id is distinct from old.stock_item_id
       or new.lot_id is distinct from old.lot_id
       or new.location_id is distinct from old.location_id
       or new.expected_qty is distinct from old.expected_qty
       or new.baseline_movement_count
            is distinct from old.baseline_movement_count
       or new.created_at is distinct from old.created_at
    then raise exception 'registro_imutavel' using errcode = '23514'; end if;
    if (new.counted_qty is distinct from old.counted_qty
        or new.recount_qty is distinct from old.recount_qty)
       and v_status not in ('contando','em_revisao') then
      raise exception 'contagem_nao_aberta' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists inventory_lines_guard
  on public.inventory_count_lines;
create trigger inventory_lines_guard before insert or update or delete
  on public.inventory_count_lines
  for each row execute function app.check_inventory_line_write();

do $$ declare t text; begin
  foreach t in array array['inventory_counts','inventory_count_lines'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- ------------------------------------------------- reservas: escrita única
-- Cria reserva ativa alocada por lote (FEFO calculado no servidor) e
-- soma o reservado nos saldos materializados. Idempotência por chave
-- (mesma chave + mesmo conteúdo devolve a reserva original).
create or replace function app.create_stock_reservation(p_payload jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_key text := p_payload->>'idempotencyKey';
  v_hash text := p_payload->>'payloadHash';
  v_role text;
  v_existing public.stock_reservations%rowtype;
  v_reservation_id uuid;
  v_line jsonb;
begin
  select role into v_role from public.company_members
   where company_id = v_company and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_role = 'viewer' then
    raise exception 'somente_leitura' using errcode = '42501';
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
    v_key, v_hash, (p_payload->>'expiresAt')::timestamptz, v_actor)
  returning id into v_reservation_id;

  for v_line in select * from jsonb_array_elements(p_payload->'lines')
  loop
    insert into public.stock_reservation_lines(
      company_id, reservation_id, stock_item_id, lot_id, location_id,
      qty_reserved)
    values (v_company, v_reservation_id,
      (v_line->>'stockItemId')::uuid, (v_line->>'lotId')::uuid,
      (v_line->>'locationId')::uuid, (v_line->>'qtyReserved')::numeric);
    -- Saldo reservado materializado (lote e item) acompanha a reserva.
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
  values (v_company, v_actor, 'create_stock_reservation',
          'stock_reservations', v_reservation_id,
          coalesce(p_payload->'auditSummary', '{}'::jsonb));
  return jsonb_build_object('reservationId', v_reservation_id,
                            'deduplicated', false);
end $$;

-- Liberar/expirar/consumir: devolve o reservado aos saldos e muda o
-- status uma única vez (reserva fora de 'ativa' não transiciona).
create or replace function app.transition_stock_reservation(
  p_company_id uuid, p_reservation_id uuid, p_next_status text)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_role text;
  v_status text;
  v_line record;
begin
  select role into v_role from public.company_members
   where company_id = p_company_id and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_role = 'viewer' then
    raise exception 'somente_leitura' using errcode = '42501';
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
  values (p_company_id, v_actor, 'transition_stock_reservation',
          'stock_reservations', p_reservation_id,
          jsonb_build_object('from', v_status, 'to', p_next_status));
  return jsonb_build_object('reservationId', p_reservation_id,
                            'status', p_next_status);
end $$;

-- Expira reservas ativas vencidas da empresa (devolve o disponível).
create or replace function app.expire_stock_reservations(
  p_company_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_count int := 0;
begin
  for v_id in
    select id from public.stock_reservations
     where company_id = p_company_id and status = 'ativa'
       and expires_at is not null and expires_at <= now()
     order by expires_at, id
  loop
    perform app.transition_stock_reservation(
      p_company_id, v_id, 'expirada');
    v_count := v_count + 1;
  end loop;
  return jsonb_build_object('expired', v_count);
end $$;

-- ------------------------------------------------------------- RLS/grants
-- Matriz §2.10: contar é member+; aprovar/postar é owner/admin (regra
-- no servidor + trigger de aprovação); viewer só lê.
alter table public.inventory_counts enable row level security;
drop policy if exists inventory_counts_select on public.inventory_counts;
create policy inventory_counts_select on public.inventory_counts
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists inventory_counts_insert on public.inventory_counts;
create policy inventory_counts_insert on public.inventory_counts
  for insert to authenticated
  with check (app.has_company_role(
    company_id, array['owner','admin','member']));
drop policy if exists inventory_counts_update on public.inventory_counts;
create policy inventory_counts_update on public.inventory_counts
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(
    company_id, array['owner','admin','member']));
revoke delete on public.inventory_counts from authenticated;
grant select, insert, update on public.inventory_counts to authenticated;

alter table public.inventory_count_lines enable row level security;
drop policy if exists inventory_lines_select
  on public.inventory_count_lines;
create policy inventory_lines_select on public.inventory_count_lines
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists inventory_lines_insert
  on public.inventory_count_lines;
create policy inventory_lines_insert on public.inventory_count_lines
  for insert to authenticated
  with check (app.has_company_role(
    company_id, array['owner','admin','member']));
drop policy if exists inventory_lines_update
  on public.inventory_count_lines;
create policy inventory_lines_update on public.inventory_count_lines
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(
    company_id, array['owner','admin','member']));
revoke delete on public.inventory_count_lines from authenticated;
grant select, insert, update on public.inventory_count_lines
  to authenticated;

revoke all on function app.create_stock_reservation(jsonb) from public;
revoke all on function
  app.transition_stock_reservation(uuid, uuid, text) from public;
revoke all on function app.expire_stock_reservations(uuid) from public;
grant execute on function app.create_stock_reservation(jsonb)
  to authenticated;
grant execute on function
  app.transition_stock_reservation(uuid, uuid, text) to authenticated;
grant execute on function app.expire_stock_reservations(uuid)
  to authenticated;
