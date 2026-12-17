-- GestConfeita Etapa 1 (frente SQL) · 037 — invariantes de
-- concorrência no SQL (não só no repositório): travas ordenadas
-- em postagem/reserva de estoque, disponibilidade conferida com
-- trava na reserva, encomenda travada no trigger de pagamento e
-- advisory lock na sobreposição de horários/zonas da loja.
--
-- Ordem de travas (consistente em todas as funções daqui e nas
-- chaves advisory que os repositórios já usam):
--   1. chave de idempotência da operação/reserva;
--   2. advisory `stock-item:{empresa}:{item}` por item, ordenado;
--   3. linhas de saldo de item (stock_item_id, location_id) e de
--      lote (lot_id), sempre ordenadas, FOR UPDATE.
-- PGlite é uma conexão só: isto prova a lógica e as guardas, não
-- a concorrência real entre conexões (Etapa 6, PostgreSQL real).
-- btree_gist não existe no PGlite (verificado) e a regra de
-- horários permite sobreposição retirada×entrega, que uma
-- exclusion constraint simples proibiria; por isso advisory lock
-- transacional por empresa+dia + a validação existente.

-- Postagem de estoque com travas ordenadas (corpo da 012,
-- regras de negócio preservadas).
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
  v_lock record;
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

  -- Travas ordenadas antes de conferir/gravar saldos absolutos:
  -- postagens concorrentes do mesmo item serializam aqui (mesma
  -- chave advisory do repositório), sem lost update nem saldo
  -- conferido sobre leitura velha.
  perform pg_advisory_xact_lock(hashtextextended(
    'stock-operation:' || v_company::text || ':' || v_key, 0));
  for v_lock in
    select distinct item_id from (
      select (l->>'stockItemId')::uuid as item_id
        from jsonb_array_elements(
               coalesce(p_payload->'lines', '[]'::jsonb)) l
      union
      select (b->>'stockItemId')::uuid
        from jsonb_array_elements(
               coalesce(p_payload->'itemBalances', '[]'::jsonb)) b
    ) items where item_id is not null order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || v_company::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
  perform 1 from public.stock_item_balances b
   where b.company_id = v_company
     and (b.stock_item_id, b.location_id) in (
       select (x->>'stockItemId')::uuid, (x->>'locationId')::uuid
         from jsonb_array_elements(
                coalesce(p_payload->'itemBalances', '[]'::jsonb)) x)
   order by b.stock_item_id, b.location_id
   for update;
  perform 1 from public.stock_lot_balances b
   where b.company_id = v_company
     and b.lot_id in (
       select (x->>'lotId')::uuid
         from jsonb_array_elements(
                coalesce(p_payload->'lines', '[]'::jsonb)) x
        where x->>'lotId' is not null)
   order by b.lot_id
   for update;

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

-- Reserva com escopo da loja, travas e disponibilidade
-- (corpo da 030, regras preservadas).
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
  v_lock record;
  v_needed numeric;
  v_available numeric;
begin
  if v_system and not app.is_storefront_for(v_company) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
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
  -- Travas ordenadas (idempotência, depois itens) antes de
  -- conferir disponibilidade: reserva concorrente do mesmo item
  -- espera e enxerga o reservado já gravado.
  perform pg_advisory_xact_lock(hashtextextended(
    'stock-reservation:' || v_company::text || ':' || v_key, 0));
  for v_lock in
    select distinct (l->>'stockItemId')::uuid as item_id
      from jsonb_array_elements(
             coalesce(p_payload->'lines', '[]'::jsonb)) l
     where l->>'stockItemId' is not null
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || v_company::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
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
  -- Disponibilidade por lote conferida com trava: nunca reservar
  -- além do disponível (on_hand - reservado), nem por chamada
  -- direta fora do repositório.
  for v_lock in
    select (l->>'lotId')::uuid as lot_id,
           sum((l->>'qtyReserved')::numeric) as needed
      from jsonb_array_elements(p_payload->'lines') l
     group by (l->>'lotId')::uuid
     order by lot_id
  loop
    if v_lock.lot_id is null or v_lock.needed is null
       or v_lock.needed <= 0 then
      raise exception 'reserva_invalida' using errcode = '23514';
    end if;
    select coalesce(b.qty_on_hand, 0) - coalesce(b.qty_reserved, 0)
      into v_available
      from public.stock_lot_balances b
     where b.company_id = v_company and b.lot_id = v_lock.lot_id
     for update;
    if not found then v_available := 0; end if;
    if v_lock.needed > v_available + 0.000001 then
      raise exception 'estoque_insuficiente'
        using errcode = '23514';
    end if;
  end loop;
  perform 1 from public.stock_item_balances b
   where b.company_id = v_company
     and (b.stock_item_id, b.location_id) in (
       select (x->>'stockItemId')::uuid, (x->>'locationId')::uuid
         from jsonb_array_elements(p_payload->'lines') x)
   order by b.stock_item_id, b.location_id
   for update;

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

-- Transição de reserva escopada e com travas ordenadas.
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
  v_lock record;
begin
  if v_system and not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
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
  for v_lock in
    select distinct stock_item_id as item_id
      from public.stock_reservation_lines
     where company_id = p_company_id
       and reservation_id = p_reservation_id
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || p_company_id::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
  perform 1 from public.stock_lot_balances b
   where b.company_id = p_company_id
     and b.lot_id in (
       select lot_id from public.stock_reservation_lines
        where company_id = p_company_id
          and reservation_id = p_reservation_id)
   order by b.lot_id for update;
  perform 1 from public.stock_item_balances b
   where b.company_id = p_company_id
     and (b.stock_item_id, b.location_id) in (
       select stock_item_id, location_id
         from public.stock_reservation_lines
        where company_id = p_company_id
          and reservation_id = p_reservation_id)
   order by b.stock_item_id, b.location_id for update;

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

-- adopt_storefront_stock_hold: loja só na empresa do contexto.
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
  if v_system and not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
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

-- extend_storefront_stock_hold: loja só na empresa do contexto.
create or replace function app.extend_storefront_stock_hold(
  p_company_id uuid, p_sales_order_id uuid,
  p_new_expires_at timestamptz)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_system boolean := app.is_storefront_server();
  v_role text;
  v_count int;
begin
  if v_system and not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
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
  update public.stock_reservations
     set expires_at = p_new_expires_at, updated_at = now()
   where company_id = p_company_id and source_type = 'loja'
     and source_id = p_sales_order_id and source_kind = 'espera'
     and status = 'ativa';
  get diagnostics v_count = row_count;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id,
          case when v_system then null else v_actor end,
          'extend_storefront_stock_hold', 'stock_reservations',
          p_sales_order_id,
          jsonb_build_object('holds', v_count,
            'newExpiresAt', p_new_expires_at)
            || case when v_system
                 then jsonb_build_object('actorKind', 'loja')
                 else '{}'::jsonb end);
  return jsonb_build_object('extended', v_count);
end $$;

-- Expiração de reservas com conferência de ator e travas.
create or replace function app.expire_stock_reservations(
  p_company_id uuid)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_count int := 0;
  v_lock record;
begin
  -- Antes qualquer autenticado expirava reserva de qualquer
  -- empresa. Agora: membro da empresa (inclusive viewer, na
  -- sincronização preguiçosa de leitura) ou loja escopada.
  if coalesce(current_setting('role', true), 'none')
       in ('authenticated', 'storefront_server')
     and not (app.is_storefront_for(p_company_id)
              or app.is_company_member(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  for v_lock in
    select distinct l.stock_item_id as item_id
      from public.stock_reservation_lines l
      join public.stock_reservations r
        on r.company_id = l.company_id
       and r.id = l.reservation_id
     where r.company_id = p_company_id and r.status = 'ativa'
       and r.expires_at is not null and r.expires_at <= now()
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || p_company_id::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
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

-- Pagamento: encomenda travada antes da soma/validação.
create or replace function app.check_sales_payment_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  doc record;
  agg record;
  target record;
  net_paid numeric;
  settlements numeric;
  refund_pending numeric;
  is_admin boolean;
begin
  -- Trava a encomenda antes de somar/validar: pagamentos
  -- concorrentes serializam na linha do documento. SECURITY
  -- DEFINER para a trava e as conferências não dependerem dos
  -- grants do papel que insere (a loja não lê company_members).
  select document_kind, status, total_amount into doc
    from public.sales_orders
    where company_id = new.company_id and id = new.sales_order_id
      and deleted_at is null
    for update;
  if doc is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if doc.document_kind <> 'encomenda' then
    raise exception 'pagamento_documento_invalido' using errcode = '23514';
  end if;
  is_admin := app.has_company_role(new.company_id,
    array['owner','admin']);
  if new.kind in ('reembolso','estorno','retencao','credito')
    and not is_admin then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  if new.is_customer_credit and not is_admin then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  if new.received_by is not null and not exists (
    select 1 from public.company_members m
    where m.company_id = new.company_id and m.user_id = new.received_by
  ) then
    raise exception 'recebedor_invalido' using errcode = '23514';
  end if;
  if new.proof_attachment_id is not null and not exists (
    select 1 from public.sales_attachments a
    where a.company_id = new.company_id
      and a.id = new.proof_attachment_id
      and a.purpose = 'comprovante' and a.deleted_at is null
      and a.sales_order_id = new.sales_order_id
  ) then
    raise exception 'comprovante_invalido' using errcode = '23514';
  end if;

  select
    coalesce(sum(amount) filter (
      where kind in ('sinal','saldo','parcial')), 0) as gross,
    coalesce(sum(amount) filter (where kind = 'reembolso'), 0)
      as refunded,
    coalesce(sum(amount) filter (
      where kind in ('retencao','credito')), 0) as settled,
    coalesce(sum(amount) filter (where kind = 'estorno'
      and reversal_of_id in (select id from public.sales_order_payments
        where company_id = new.company_id
          and sales_order_id = new.sales_order_id
          and kind in ('sinal','saldo','parcial'))), 0) as reversed_pos,
    coalesce(sum(amount) filter (where kind = 'estorno'
      and reversal_of_id in (select id from public.sales_order_payments
        where company_id = new.company_id
          and sales_order_id = new.sales_order_id
          and kind = 'reembolso')), 0) as reversed_refund,
    coalesce(sum(amount) filter (where kind = 'estorno'
      and reversal_of_id in (select id from public.sales_order_payments
        where company_id = new.company_id
          and sales_order_id = new.sales_order_id
          and kind in ('retencao','credito'))), 0) as reversed_settled
    into agg
    from public.sales_order_payments
    where company_id = new.company_id
      and sales_order_id = new.sales_order_id;
  net_paid := agg.gross - agg.reversed_pos - agg.refunded
    + agg.reversed_refund;
  settlements := agg.settled - agg.reversed_settled;
  refund_pending := net_paid - settlements;

  if new.kind in ('sinal','saldo','parcial') then
    if doc.status = 'cancelado' then
      raise exception 'pagamento_encomenda_cancelada'
        using errcode = '23514';
    end if;
    if net_paid + new.amount > doc.total_amount
      and not new.is_customer_credit then
      raise exception 'pagamento_maior_que_saldo' using errcode = '23514';
    end if;
  elsif new.kind = 'reembolso' then
    if new.reversal_of_id is not null and not exists (
      select 1 from public.sales_order_payments p
      where p.company_id = new.company_id and p.id = new.reversal_of_id
        and p.sales_order_id = new.sales_order_id
        and p.kind in ('sinal','saldo','parcial')
    ) then
      raise exception 'reembolso_vinculo_invalido' using errcode = '23514';
    end if;
    if new.amount > (case when doc.status = 'cancelado'
        then refund_pending else net_paid end) then
      raise exception 'reembolso_maior_que_pago' using errcode = '23514';
    end if;
  elsif new.kind in ('retencao','credito') then
    if doc.status <> 'cancelado' then
      raise exception 'retencao_credito_exige_cancelamento'
        using errcode = '23514';
    end if;
    if new.amount > refund_pending then
      raise exception 'retencao_maior_que_pendente'
        using errcode = '23514';
    end if;
  elsif new.kind = 'estorno' then
    select kind, amount, sales_order_id into target
      from public.sales_order_payments
      where company_id = new.company_id and id = new.reversal_of_id;
    if target is null
      or target.sales_order_id <> new.sales_order_id
      or target.kind = 'estorno' then
      raise exception 'estorno_vinculo_invalido' using errcode = '23514';
    end if;
    if new.amount + coalesce((
      select sum(amount) from public.sales_order_payments
      where company_id = new.company_id and kind = 'estorno'
        and reversal_of_id = new.reversal_of_id), 0) > target.amount then
      raise exception 'estorno_maior_que_original' using errcode = '23514';
    end if;
    if target.kind in ('sinal','saldo','parcial')
      and (new.amount > net_paid
        or (doc.status = 'cancelado' and new.amount > refund_pending)) then
      raise exception 'estorno_maior_que_pago' using errcode = '23514';
    end if;
    if target.kind = 'reembolso' and doc.status <> 'cancelado'
      and net_paid + new.amount > doc.total_amount then
      raise exception 'pagamento_maior_que_saldo' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

-- Horários da loja: advisory lock por empresa+dia antes
-- da conferência de sobreposição.
create or replace function app.check_storefront_hours_overlap()
returns trigger language plpgsql as $$
begin
  if new.deleted_at is not null or not new.is_active then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:horarios:' || new.company_id::text || ':'
    || new.weekday::text, 0));
  if exists (
    select 1 from public.storefront_hours h
     where h.company_id = new.company_id
       and h.id <> new.id
       and h.weekday = new.weekday
       and h.deleted_at is null and h.is_active
       and h.opens_at < new.closes_at
       and new.opens_at < h.closes_at
       and ((h.allows_pickup and new.allows_pickup)
         or (h.allows_delivery and new.allows_delivery))) then
    raise exception 'horario_sobreposto' using errcode = '23514';
  end if;
  return new;
end $$;

-- Zonas de entrega: advisory lock por empresa antes da
-- conferência de sobreposição.
create or replace function app.check_storefront_zone()
returns trigger language plpgsql as $$
declare r jsonb; other record; o jsonb; n text;
begin
  -- Forma das faixas de CEP.
  for r in select * from jsonb_array_elements(new.cep_ranges) loop
    if jsonb_typeof(r) <> 'object'
       or coalesce(r->>'start', '') !~ '^[0-9]{8}$'
       or coalesce(r->>'end', '') !~ '^[0-9]{8}$'
       or (r->>'start')::bigint > (r->>'end')::bigint then
      raise exception 'zona_cep_invalida' using errcode = '23514';
    end if;
  end loop;
  if new.deleted_at is not null or not new.is_active then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:zonas:' || new.company_id::text, 0));
  for other in
    select * from public.storefront_delivery_zones z
     where z.company_id = new.company_id and z.id <> new.id
       and z.deleted_at is null and z.is_active
  loop
    foreach n in array new.neighborhoods loop
      if exists (select 1 from unnest(other.neighborhoods) x
                  where app.storefront_normalize_text(x)
                      = app.storefront_normalize_text(n)
                    and app.storefront_normalize_text(n) <> '') then
        raise exception 'zona_sobreposta' using errcode = '23514';
      end if;
    end loop;
    for r in select * from jsonb_array_elements(new.cep_ranges) loop
      for o in select * from jsonb_array_elements(other.cep_ranges) loop
        if (r->>'start')::bigint <= (o->>'end')::bigint
           and (o->>'start')::bigint <= (r->>'end')::bigint then
          raise exception 'zona_sobreposta' using errcode = '23514';
        end if;
      end loop;
    end loop;
  end loop;
  return new;
end $$;

-- EXECUTE das funções redefinidas (a 036 já fechou PUBLIC/anon;
-- CREATE OR REPLACE preserva grants, mas reafirmar é barato).
revoke all on function app.post_stock_operation(jsonb),
  app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid),
  app.check_sales_payment_insert(),
  app.check_storefront_hours_overlap(),
  app.check_storefront_zone()
  from public, anon;
grant execute on function app.post_stock_operation(jsonb)
  to authenticated;
grant execute on function
  app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid)
  to authenticated, storefront_server;
