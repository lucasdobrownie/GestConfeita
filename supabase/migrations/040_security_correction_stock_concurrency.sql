-- GestConfeita · correção obrigatória da Etapa 1 · 040 —
-- estoque derivado do estado real, reservas validadas e ordem
-- uniforme de travas. Decisão arquitetural/GUC: cabeçalho da 038.
--
-- ORDEM UNIFORME DE TRAVAS (todas as funções daqui):
--   1. advisory de idempotência da operação/reserva/checkout;
--   2. advisory `stock-item:{empresa}:{item}` por item, ordenado;
--   3. linha da reserva (FOR UPDATE), quando houver;
--   4. saldos de lote (lot_id ordenado, FOR UPDATE);
--   5. saldos de item (stock_item_id, location_id, FOR UPDATE).
-- PGlite prova lógica/guardas, não concorrência entre conexões.

-- ------------------------------------------ postagem derivada (C)
-- Saldos, custo médio, total e reservado vêm do estado travado;
-- itemBalances/lotBalances/balanceQtyAfter/average*/totalCost do
-- payload são IGNORADOS. Custo de saída é o médio vigente; custo
-- de entrada é dado de negócio validado (>= 0) e, no estorno,
-- conferido contra a linha original.
create or replace function app.post_stock_operation(p_payload jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_kind text := p_payload->>'operationKind';
  v_key text := p_payload->>'idempotencyKey';
  v_hash text := p_payload->>'payloadHash';
  v_negative boolean :=
    coalesce((p_payload->>'negativeAuthorized')::boolean, false);
  v_existing public.stock_operations%rowtype;
  v_operation_id uuid;
  v_lot_ids jsonb := '{}'::jsonb;
  v_lot jsonb;
  v_line jsonb;
  v_lock record;
  v_new_lot_id uuid;
  v_item_state jsonb := '{}'::jsonb;
  v_lot_state jsonb := '{}'::jsonb;
  v_key_item text;
  v_state jsonb;
  v_qty numeric;
  v_unit numeric;
  v_total numeric;
  v_qty_after numeric;
  v_total_after numeric;
  v_avg_before numeric;
  v_avg_after numeric;
  v_lot_id uuid;
  v_lot_qty_after numeric;
  v_line_number int := 0;
  v_orig record;
begin
  if v_company is null or v_actor is null
     or not app.is_writer(v_company) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_kind not in ('abertura', 'recebimento_compra',
      'entrada_manual', 'saida_manual', 'ajuste_inventario',
      'perda', 'vencimento', 'consumo_producao', 'saida_producao',
      'venda_revenda', 'devolucao_cliente', 'devolucao_fornecedor',
      'estorno', 'transferencia')
     or v_key is null or char_length(v_key) not between 8 and 200
     or v_hash is null or char_length(v_hash) = 0
     or jsonb_typeof(coalesce(p_payload->'lines', '[]'::jsonb))
          <> 'array'
     or jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb))
          not between 1 and 500 then
    raise exception 'operacao_invalida' using errcode = '23514';
  end if;
  if v_kind in ('ajuste_inventario', 'perda', 'vencimento',
                'estorno', 'abertura')
     or v_negative then
    if not app.is_company_admin(v_company) then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
  end if;
  if v_negative and (coalesce(trim(p_payload->>'reasonCode'), '') = ''
     or coalesce(trim(p_payload->>'reasonNotes'), '') = '') then
    raise exception 'negativo_sem_motivo' using errcode = '23514';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'stock-operation:' || v_company::text || ':' || v_key, 0));
  for v_lock in
    select distinct item_id from (
      select (l->>'stockItemId')::uuid as item_id
        from jsonb_array_elements(p_payload->'lines') l
      union
      select (l->>'stockItemId')::uuid
        from jsonb_array_elements(
               coalesce(p_payload->'lots', '[]'::jsonb)) l
    ) items where item_id is not null order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || v_company::text || ':'
      || v_lock.item_id::text, 0));
  end loop;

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
    if (p_payload->>'sourceId') is null
       or (p_payload->>'sourceKind') is null then
      raise exception 'operacao_invalida' using errcode = '23514';
    end if;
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

  -- Lotes novos: item/local/fornecedor da empresa, status ativo.
  for v_lot in
    select * from jsonb_array_elements(
      coalesce(p_payload->'lots', '[]'::jsonb))
  loop
    if coalesce(v_lot->>'tempKey', '') = ''
       or v_lot_ids ? (v_lot->>'tempKey')
       or coalesce((v_lot->>'initialQty')::numeric, -1) < 0
       or coalesce((v_lot->>'acquisitionUnitCost')::numeric, -1) < 0
       or not exists (select 1 from public.stock_items i
                      where i.company_id = v_company
                        and i.id = (v_lot->>'stockItemId')::uuid
                        and i.deleted_at is null)
       or not exists (select 1 from public.stock_locations l
                      where l.company_id = v_company
                        and l.id = (v_lot->>'locationId')::uuid
                        and l.deleted_at is null)
       or ((v_lot->>'supplierId') is not null and not exists (
             select 1 from public.suppliers s
             where s.company_id = v_company
               and s.id = (v_lot->>'supplierId')::uuid)) then
      raise exception 'lote_invalido' using errcode = '23514';
    end if;
    insert into public.stock_lots(
      company_id, stock_item_id, location_id, lot_code,
      is_implicit_default, supplier_id, received_at,
      manufactured_at, expires_at, initial_qty,
      acquisition_unit_cost, status, created_by)
    values (
      v_company, (v_lot->>'stockItemId')::uuid,
      (v_lot->>'locationId')::uuid, v_lot->>'lotCode',
      coalesce((v_lot->>'isImplicitDefault')::boolean, false),
      (v_lot->>'supplierId')::uuid,
      coalesce((v_lot->>'receivedAt')::timestamptz, now()),
      (v_lot->>'manufacturedAt')::date,
      (v_lot->>'expiresAt')::date,
      (v_lot->>'initialQty')::numeric,
      (v_lot->>'acquisitionUnitCost')::numeric,
      'ativo', v_actor)
    returning id into v_new_lot_id;
    v_lot_ids := v_lot_ids
      || jsonb_build_object(v_lot->>'tempKey', v_new_lot_id);
  end loop;

  -- Estado travado: saldos de lote e depois de item.
  perform 1 from public.stock_lot_balances b
   where b.company_id = v_company
     and b.lot_id in (
       select (x->>'lotId')::uuid
         from jsonb_array_elements(p_payload->'lines') x
        where x->>'lotId' is not null)
   order by b.lot_id for update;
  perform 1 from public.stock_item_balances b
   where b.company_id = v_company
     and (b.stock_item_id, b.location_id) in (
       select (x->>'stockItemId')::uuid, (x->>'locationId')::uuid
         from jsonb_array_elements(p_payload->'lines') x)
   order by b.stock_item_id, b.location_id for update;

  insert into public.stock_operations(
    company_id, operation_kind, idempotency_key, payload_hash,
    source_type, source_id, source_kind, reversal_of_id,
    reason_code, reason_notes, negative_authorized, occurred_at,
    created_by)
  values (
    v_company, v_kind, v_key, v_hash,
    p_payload->>'sourceType', (p_payload->>'sourceId')::uuid,
    p_payload->>'sourceKind', (p_payload->>'reversalOfId')::uuid,
    p_payload->>'reasonCode', p_payload->>'reasonNotes',
    v_negative,
    coalesce((p_payload->>'occurredAt')::timestamptz, now()),
    v_actor)
  returning id into v_operation_id;

  for v_line in
    select * from jsonb_array_elements(p_payload->'lines')
    order by coalesce((value->>'lineNumber')::int, 0)
  loop
    v_line_number := v_line_number + 1;
    v_qty := (v_line->>'qtyDelta')::numeric;
    v_lot_id := coalesce((v_line->>'lotId')::uuid,
      (v_lot_ids->>(v_line->>'lotTempKey'))::uuid);
    if v_qty is null or v_qty = 0 or v_lot_id is null
       or (v_line->>'stockItemId') is null
       or (v_line->>'locationId') is null then
      raise exception 'linha_invalida' using errcode = '23514';
    end if;
    -- Coerência item/lote/local e status do lote.
    select l.status, l.expires_at into v_orig
    from public.stock_lots l
    where l.company_id = v_company and l.id = v_lot_id
      and l.stock_item_id = (v_line->>'stockItemId')::uuid
      and l.location_id = (v_line->>'locationId')::uuid;
    if not found then
      raise exception 'lote_incompativel' using errcode = '23514';
    end if;
    if v_qty < 0 and v_kind in ('venda_revenda', 'consumo_producao',
        'saida_producao', 'saida_manual', 'devolucao_fornecedor',
        'transferencia')
       and (v_orig.status <> 'ativo'
            or (v_orig.expires_at is not null
                and v_orig.expires_at < current_date)) then
      raise exception 'lote_bloqueado' using errcode = '23514';
    end if;

    v_key_item := (v_line->>'stockItemId')
                  || '|' || (v_line->>'locationId');
    if not (v_item_state ? v_key_item) then
      select jsonb_build_object(
               'qty', coalesce(b.qty_on_hand, 0),
               'total', coalesce(b.total_value, 0),
               'avg', coalesce(b.average_unit_cost, 0),
               'reserved', coalesce(b.qty_reserved, 0))
        into v_state
      from (select 1) one
      left join public.stock_item_balances b
        on b.company_id = v_company
       and b.stock_item_id = (v_line->>'stockItemId')::uuid
       and b.location_id = (v_line->>'locationId')::uuid;
      v_item_state := v_item_state
        || jsonb_build_object(v_key_item, v_state);
    end if;
    if not (v_lot_state ? v_lot_id::text) then
      select jsonb_build_object(
               'qty', coalesce(b.qty_on_hand, 0),
               'reserved', coalesce(b.qty_reserved, 0),
               'item', (v_line->>'stockItemId'),
               'location', (v_line->>'locationId'))
        into v_state
      from (select 1) one
      left join public.stock_lot_balances b
        on b.company_id = v_company and b.lot_id = v_lot_id;
      v_lot_state := v_lot_state
        || jsonb_build_object(v_lot_id::text, v_state);
    end if;

    v_state := v_item_state->v_key_item;
    v_avg_before := (v_state->>'avg')::numeric;
    if v_kind = 'estorno' then
      select ml.unit_cost into v_unit
      from public.stock_movement_lines ml
      where ml.company_id = v_company
        and ml.operation_id = (p_payload->>'reversalOfId')::uuid
        and ml.stock_item_id = (v_line->>'stockItemId')::uuid
        and ml.lot_id = v_lot_id
        and ml.location_id = (v_line->>'locationId')::uuid
        and ml.qty_delta = -v_qty
      order by ml.line_number limit 1;
      if v_unit is null then
        raise exception 'estorno_invalido' using errcode = '23514';
      end if;
    elsif v_qty < 0
       or (v_kind = 'ajuste_inventario' and v_qty > 0
           and (v_state->>'qty')::numeric > 0) then
      v_unit := v_avg_before;
    else
      v_unit := (v_line->>'unitCost')::numeric;
      if v_unit is null or v_unit < 0 then
        raise exception 'custo_invalido' using errcode = '23514';
      end if;
    end if;
    v_total := v_qty * v_unit;
    v_qty_after := (v_state->>'qty')::numeric + v_qty;
    v_total_after := (v_state->>'total')::numeric + v_total;
    v_avg_after := case when v_qty_after > 0
                        then v_total_after / v_qty_after
                        else v_avg_before end;
    v_lot_qty_after :=
      (v_lot_state->v_lot_id::text->>'qty')::numeric + v_qty;
    if not v_negative and (v_qty_after < 0 or v_lot_qty_after < 0
       or v_qty_after < (v_state->>'reserved')::numeric
       or v_lot_qty_after
            < (v_lot_state->v_lot_id::text->>'reserved')::numeric)
    then
      raise exception 'saldo_insuficiente' using errcode = '23514';
    end if;

    insert into public.stock_movement_lines(
      company_id, operation_id, stock_item_id, lot_id, location_id,
      line_number, qty_delta, unit_cost, total_cost,
      balance_qty_after, lot_balance_qty_after,
      average_cost_before, average_cost_after)
    values (
      v_company, v_operation_id,
      (v_line->>'stockItemId')::uuid, v_lot_id,
      (v_line->>'locationId')::uuid,
      coalesce((v_line->>'lineNumber')::int, v_line_number),
      v_qty, v_unit, v_total, v_qty_after, v_lot_qty_after,
      v_avg_before, v_avg_after);

    v_item_state := jsonb_set(v_item_state, array[v_key_item],
      jsonb_build_object(
        'qty', v_qty_after, 'total', v_total_after,
        'avg', v_avg_after,
        'reserved', (v_state->>'reserved')::numeric));
    v_lot_state := jsonb_set(v_lot_state, array[v_lot_id::text],
      jsonb_build_object(
        'qty', v_lot_qty_after,
        'reserved',
          (v_lot_state->v_lot_id::text->>'reserved')::numeric,
        'item', (v_line->>'stockItemId'),
        'location', (v_line->>'locationId')));
  end loop;

  for v_lock in select key, value from jsonb_each(v_lot_state) loop
    insert into public.stock_lot_balances(
      company_id, lot_id, stock_item_id, location_id,
      qty_on_hand, qty_reserved, updated_at)
    values (v_company, v_lock.key::uuid,
      (v_lock.value->>'item')::uuid,
      (v_lock.value->>'location')::uuid,
      (v_lock.value->>'qty')::numeric,
      (v_lock.value->>'reserved')::numeric, now())
    on conflict (company_id, lot_id) do update
      set qty_on_hand = excluded.qty_on_hand,
          qty_reserved = excluded.qty_reserved,
          updated_at = now();
  end loop;
  for v_lock in select key, value from jsonb_each(v_item_state) loop
    insert into public.stock_item_balances(
      company_id, stock_item_id, location_id, qty_on_hand,
      qty_reserved, average_unit_cost, total_value,
      last_movement_at, updated_at)
    values (v_company,
      split_part(v_lock.key, '|', 1)::uuid,
      split_part(v_lock.key, '|', 2)::uuid,
      (v_lock.value->>'qty')::numeric,
      (v_lock.value->>'reserved')::numeric,
      (v_lock.value->>'avg')::numeric,
      (v_lock.value->>'total')::numeric,
      coalesce((p_payload->>'occurredAt')::timestamptz, now()),
      now())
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
  values (v_company, v_actor, 'post_stock_operation',
          'stock_operations', v_operation_id,
          jsonb_build_object('operationKind', v_kind,
            'reasonCode', p_payload->>'reasonCode',
            'negativeAuthorized', v_negative,
            'lines', v_line_number));
  return jsonb_build_object('operationId', v_operation_id,
                            'deduplicated', false,
                            'lotIds', v_lot_ids);
end $$;
revoke all on function app.post_stock_operation(jsonb)
  from public, anon, storefront_server;
grant execute on function app.post_stock_operation(jsonb)
  to authenticated;

-- ------------------------------------------- reserva validada (C)
create or replace function app.create_stock_reservation(
  p_payload jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_system boolean := app.is_storefront_server();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_key text := p_payload->>'idempotencyKey';
  v_hash text := p_payload->>'payloadHash';
  v_existing public.stock_reservations%rowtype;
  v_reservation_id uuid;
  v_line jsonb;
  v_lock record;
  v_available numeric;
begin
  if v_system then
    if not app.is_storefront_for(v_company)
       or p_payload->>'sourceType' <> 'loja'
       or p_payload->>'sourceKind' <> 'espera'
       or (p_payload->>'expiresAt') is null
       or (p_payload->>'expiresAt')::timestamptz <= now()
       or (p_payload->>'expiresAt')::timestamptz
            > now() + interval '7 days' then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
  elsif not app.is_writer(v_company)
     or p_payload->>'sourceType' not in ('encomenda', 'encomenda_futura', 'producao', 'producao_futura', 'venda_futura') then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_key is null or char_length(v_key) not between 8 and 200
     or v_hash is null
     or jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb))
          not between 1 and 500 then
    raise exception 'reserva_invalida' using errcode = '23514';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'stock-reservation:' || v_company::text || ':' || v_key, 0));
  for v_lock in
    select distinct (l->>'stockItemId')::uuid as item_id
      from jsonb_array_elements(p_payload->'lines') l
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

  -- Lote: mesmo item/local, ativo, não vencido; disponibilidade
  -- do lote E do item, com saldos travados na ordem uniforme.
  for v_lock in
    select (l->>'lotId')::uuid as lot_id,
           (l->>'stockItemId')::uuid as item_id,
           (l->>'locationId')::uuid as location_id,
           sum((l->>'qtyReserved')::numeric) as needed
      from jsonb_array_elements(p_payload->'lines') l
     group by 1, 2, 3
     order by lot_id
  loop
    if v_lock.lot_id is null or v_lock.item_id is null
       or v_lock.location_id is null
       or v_lock.needed is null or v_lock.needed <= 0 then
      raise exception 'reserva_invalida' using errcode = '23514';
    end if;
    if not exists (
      select 1 from public.stock_lots lot
      where lot.company_id = v_company and lot.id = v_lock.lot_id
        and lot.stock_item_id = v_lock.item_id
        and lot.location_id = v_lock.location_id
        and lot.status = 'ativo'
        and (lot.expires_at is null
             or lot.expires_at >= current_date)) then
      raise exception 'lote_incompativel' using errcode = '23514';
    end if;
    select coalesce(b.qty_on_hand, 0) - coalesce(b.qty_reserved, 0)
      into v_available
      from public.stock_lot_balances b
     where b.company_id = v_company and b.lot_id = v_lock.lot_id
       and b.stock_item_id = v_lock.item_id
       and b.location_id = v_lock.location_id
     for update;
    if not found then v_available := 0; end if;
    if v_lock.needed > v_available + 0.000001 then
      raise exception 'estoque_insuficiente' using errcode = '23514';
    end if;
  end loop;
  for v_lock in
    select (l->>'stockItemId')::uuid as item_id,
           (l->>'locationId')::uuid as location_id,
           sum((l->>'qtyReserved')::numeric) as needed
      from jsonb_array_elements(p_payload->'lines') l
     group by 1, 2
     order by item_id, location_id
  loop
    select coalesce(b.qty_on_hand, 0) - coalesce(b.qty_reserved, 0)
      into v_available
      from public.stock_item_balances b
     where b.company_id = v_company
       and b.stock_item_id = v_lock.item_id
       and b.location_id = v_lock.location_id
     for update;
    if not found then v_available := 0; end if;
    if v_lock.needed > v_available + 0.000001 then
      raise exception 'estoque_insuficiente' using errcode = '23514';
    end if;
  end loop;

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
      company_id, reservation_id, stock_item_id, lot_id,
      location_id, qty_reserved)
    values (v_company, v_reservation_id,
      (v_line->>'stockItemId')::uuid, (v_line->>'lotId')::uuid,
      (v_line->>'locationId')::uuid,
      (v_line->>'qtyReserved')::numeric);
    update public.stock_lot_balances
       set qty_reserved = qty_reserved
             + (v_line->>'qtyReserved')::numeric,
           updated_at = now()
     where company_id = v_company
       and lot_id = (v_line->>'lotId')::uuid;
    update public.stock_item_balances
       set qty_reserved = qty_reserved
             + (v_line->>'qtyReserved')::numeric,
           updated_at = now()
     where company_id = v_company
       and stock_item_id = (v_line->>'stockItemId')::uuid
       and location_id = (v_line->>'locationId')::uuid;
  end loop;

  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, case when v_system then null else v_actor end,
          'create_stock_reservation', 'stock_reservations',
          v_reservation_id,
          jsonb_build_object(
            'sourceType', p_payload->>'sourceType',
            'sourceKind', p_payload->>'sourceKind')
          || case when v_system
               then jsonb_build_object('actorKind', 'loja')
               else '{}'::jsonb end);
  return jsonb_build_object('reservationId', v_reservation_id,
                            'deduplicated', false);
end $$;

-- Transição interna (sem EXECUTE): usada pela expiração
-- tolerante e pela adoção; a pública valida o ator antes.
create or replace function app.transition_stock_reservation_internal(
  p_company_id uuid, p_reservation_id uuid, p_next_status text,
  p_actor uuid, p_system boolean)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_status text;
  v_line record;
  v_lock record;
begin
  if p_next_status not in ('liberada', 'expirada', 'consumida') then
    raise exception 'status_reserva_invalido' using errcode = '23514';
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
  select status into v_status from public.stock_reservations
   where company_id = p_company_id and id = p_reservation_id
   for update;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  if v_status <> 'ativa' then
    raise exception 'reserva_nao_ativa' using errcode = '23514';
  end if;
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
     order by lot_id, id
  loop
    update public.stock_lot_balances
       set qty_reserved = greatest(
             qty_reserved
               - (v_line.qty_reserved - v_line.qty_consumed), 0),
           updated_at = now()
     where company_id = p_company_id and lot_id = v_line.lot_id;
    update public.stock_item_balances
       set qty_reserved = greatest(
             qty_reserved
               - (v_line.qty_reserved - v_line.qty_consumed), 0),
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
  values (p_company_id, p_actor, 'transition_stock_reservation',
          'stock_reservations', p_reservation_id,
          jsonb_build_object('from', v_status, 'to', p_next_status)
          || case when p_system
               then jsonb_build_object('actorKind', 'loja')
               else '{}'::jsonb end);
  return jsonb_build_object('reservationId', p_reservation_id,
                            'status', p_next_status);
end $$;
revoke all on function
  app.transition_stock_reservation_internal(
    uuid, uuid, text, uuid, boolean)
  from public, anon, authenticated, storefront_server;

create or replace function app.transition_stock_reservation(
  p_company_id uuid, p_reservation_id uuid, p_next_status text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_source text; v_kind text;
begin
  if app.is_storefront_server() then
    if not app.is_storefront_for(p_company_id)
       or p_next_status not in ('liberada', 'expirada') then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    select source_type, source_kind into v_source, v_kind
    from public.stock_reservations
    where company_id = p_company_id and id = p_reservation_id;
    if v_source is distinct from 'loja'
       or v_kind is distinct from 'espera' then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    return app.transition_stock_reservation_internal(
      p_company_id, p_reservation_id, p_next_status, null, true);
  end if;
  if not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return app.transition_stock_reservation_internal(
    p_company_id, p_reservation_id, p_next_status,
    app.current_user_id(), false);
end $$;

create or replace function app.adopt_storefront_stock_hold(
  p_company_id uuid, p_sales_order_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_system boolean := app.is_storefront_server();
  v_hold public.stock_reservations%rowtype;
  v_existing uuid;
  v_held jsonb;
  v_lock record;
begin
  if v_system then
    if not app.is_storefront_for(p_company_id) then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
  elsif not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select * into v_hold from public.stock_reservations
   where company_id = p_company_id and source_type = 'loja'
     and source_id = p_sales_order_id and source_kind = 'espera'
     and status = 'ativa'
     and (expires_at is null or expires_at > now())
   order by created_at desc limit 1;
  if not found then
    return jsonb_build_object('adopted', false);
  end if;
  for v_lock in
    select distinct stock_item_id as item_id
      from public.stock_reservation_lines
     where company_id = p_company_id and reservation_id = v_hold.id
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || p_company_id::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
  select * into v_hold from public.stock_reservations
   where company_id = p_company_id and id = v_hold.id
     and status = 'ativa'
     and (expires_at is null or expires_at > now())
   for update;
  if not found then
    return jsonb_build_object('adopted', false);
  end if;
  select id into v_existing from public.stock_reservations
   where company_id = p_company_id and source_type = 'encomenda'
     and source_id = p_sales_order_id and source_kind = 'produtos'
     and status = 'ativa'
   order by created_at desc limit 1;
  if v_existing is not null then
    perform app.transition_stock_reservation_internal(
      p_company_id, v_hold.id, 'liberada',
      case when v_system then null else app.current_user_id() end,
      v_system);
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
          case when v_system then null
               else app.current_user_id() end,
          'adopt_storefront_stock_hold', 'stock_reservations',
          v_hold.id,
          jsonb_build_object('salesOrderId', p_sales_order_id)
          || case when v_system
               then jsonb_build_object('actorKind', 'loja')
               else '{}'::jsonb end);
  return jsonb_build_object('adopted', true,
                            'reservationId', v_hold.id,
                            'held', v_held);
end $$;

create or replace function app.extend_storefront_stock_hold(
  p_company_id uuid, p_sales_order_id uuid,
  p_new_expires_at timestamptz)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_system boolean := app.is_storefront_server();
  v_count int;
begin
  if v_system then
    if not app.is_storefront_for(p_company_id) then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
  elsif not app.is_writer(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_new_expires_at is null or p_new_expires_at <= now()
     or p_new_expires_at > now() + interval '30 days' then
    raise exception 'prazo_invalido' using errcode = '23514';
  end if;
  update public.stock_reservations
     set expires_at = p_new_expires_at, updated_at = now()
   where company_id = p_company_id and source_type = 'loja'
     and source_id = p_sales_order_id and source_kind = 'espera'
     and status = 'ativa'
     and expires_at is not null and expires_at > now()
     and p_new_expires_at > expires_at;
  get diagnostics v_count = row_count;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id,
          case when v_system then null
               else app.current_user_id() end,
          'extend_storefront_stock_hold', 'stock_reservations',
          p_sales_order_id,
          jsonb_build_object('holds', v_count,
            'newExpiresAt', p_new_expires_at)
          || case when v_system
               then jsonb_build_object('actorKind', 'loja')
               else '{}'::jsonb end);
  return jsonb_build_object('extended', v_count);
end $$;

-- Expiração tolerante por reserva: uma já processada por outra
-- transação não aborta o lote (savepoint por item). Ator positivo:
-- membro da empresa (inclusive viewer, na sincronização de
-- leitura — só expira o que já venceu), loja escopada ou
-- bootstrap interno.
create or replace function app.expire_stock_reservations(
  p_company_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_count int := 0;
  v_skipped int := 0;
  v_system boolean := app.is_storefront_server();
  v_actor uuid;
begin
  if v_system then
    if not app.is_storefront_for(p_company_id) then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    v_actor := null;
  elsif app.is_internal_bootstrap() then
    v_actor := null;
  elsif app.actor_role(p_company_id) is not null then
    v_actor := app.current_user_id();
  else
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  for v_id in
    select id from public.stock_reservations
     where company_id = p_company_id and status = 'ativa'
       and expires_at is not null and expires_at <= now()
     order by expires_at, id
  loop
    begin
      perform app.transition_stock_reservation_internal(
        p_company_id, v_id, 'expirada', v_actor, v_system);
      v_count := v_count + 1;
    exception when others then
      if sqlstate in ('23514', 'P0002') then
        v_skipped := v_skipped + 1;
      else
        raise;
      end if;
    end;
  end loop;
  return jsonb_build_object('expired', v_count,
                            'skipped', v_skipped);
end $$;
revoke all on function app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid)
  from public, anon;
grant execute on function app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid)
  to authenticated, storefront_server;

-- Consumo/restauração parciais com a ordem uniforme de travas e
-- linhas duplicadas do payload agregadas antes de conferir.
create or replace function app.consume_stock_reservation_partial(
  p_payload jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_reservation uuid := (p_payload->>'reservationId')::uuid;
  v_status text;
  v_agg record;
  v_res_line record;
  v_remaining numeric;
  v_lock record;
begin
  if not app.is_writer(v_company) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb))
       not between 1 and 500 then
    raise exception 'consumo_sem_linhas' using errcode = '23514';
  end if;
  for v_lock in
    select distinct stock_item_id as item_id
      from public.stock_reservation_lines
     where company_id = v_company
       and reservation_id = v_reservation
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || v_company::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
  select status into v_status from public.stock_reservations
   where company_id = v_company and id = v_reservation
   for update;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  if v_status <> 'ativa' then
    raise exception 'reserva_nao_ativa' using errcode = '23514';
  end if;
  perform 1 from public.stock_lot_balances b
   where b.company_id = v_company
     and b.lot_id in (
       select lot_id from public.stock_reservation_lines
        where company_id = v_company
          and reservation_id = v_reservation)
   order by b.lot_id for update;
  perform 1 from public.stock_item_balances b
   where b.company_id = v_company
     and (b.stock_item_id, b.location_id) in (
       select stock_item_id, location_id
         from public.stock_reservation_lines
        where company_id = v_company
          and reservation_id = v_reservation)
   order by b.stock_item_id, b.location_id for update;

  for v_agg in
    select (l->>'reservationLineId')::uuid as line_id,
           sum((l->>'qty')::numeric) as qty
      from jsonb_array_elements(p_payload->'lines') l
     group by 1 order by line_id
  loop
    if v_agg.line_id is null or v_agg.qty is null
       or v_agg.qty <= 0 then
      raise exception 'quantidade_invalida' using errcode = '23514';
    end if;
    select * into v_res_line from public.stock_reservation_lines
     where company_id = v_company
       and reservation_id = v_reservation and id = v_agg.line_id
     for update;
    if not found then
      raise exception 'linha_reserva_nao_encontrada'
        using errcode = 'P0002';
    end if;
    if v_res_line.qty_consumed + v_agg.qty
        > v_res_line.qty_reserved + 0.000001 then
      raise exception 'consumo_excede_reserva' using errcode = '23514';
    end if;
    update public.stock_reservation_lines
       set qty_consumed = qty_consumed + v_agg.qty,
           updated_at = now()
     where company_id = v_company and id = v_res_line.id;
    update public.stock_lot_balances
       set qty_reserved = greatest(qty_reserved - v_agg.qty, 0),
           updated_at = now()
     where company_id = v_company and lot_id = v_res_line.lot_id;
    update public.stock_item_balances
       set qty_reserved = greatest(qty_reserved - v_agg.qty, 0),
           updated_at = now()
     where company_id = v_company
       and stock_item_id = v_res_line.stock_item_id
       and location_id = v_res_line.location_id;
  end loop;
  select coalesce(sum(qty_reserved - qty_consumed), 0)
    into v_remaining
    from public.stock_reservation_lines
   where company_id = v_company and reservation_id = v_reservation;
  if v_remaining <= 0.000001 then
    update public.stock_reservations
       set status = 'consumida', updated_at = now()
     where company_id = v_company and id = v_reservation;
    v_status := 'consumida';
  end if;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, v_actor, 'consume_stock_reservation_partial',
          'stock_reservations', v_reservation,
          jsonb_build_object('remaining', v_remaining));
  return jsonb_build_object('reservationId', v_reservation,
                            'status', v_status,
                            'remaining', v_remaining);
end $$;

create or replace function app.restore_stock_reservation_consumption(
  p_payload jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_reservation uuid := (p_payload->>'reservationId')::uuid;
  v_status text;
  v_agg record;
  v_res_line record;
  v_lock record;
begin
  if not app.is_company_admin(v_company) then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  for v_lock in
    select distinct stock_item_id as item_id
      from public.stock_reservation_lines
     where company_id = v_company
       and reservation_id = v_reservation
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || v_company::text || ':'
      || v_lock.item_id::text, 0));
  end loop;
  select status into v_status from public.stock_reservations
   where company_id = v_company and id = v_reservation
   for update;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  if v_status not in ('ativa', 'consumida') then
    raise exception 'reserva_nao_restauravel' using errcode = '23514';
  end if;
  perform 1 from public.stock_lot_balances b
   where b.company_id = v_company
     and b.lot_id in (
       select lot_id from public.stock_reservation_lines
        where company_id = v_company
          and reservation_id = v_reservation)
   order by b.lot_id for update;
  perform 1 from public.stock_item_balances b
   where b.company_id = v_company
     and (b.stock_item_id, b.location_id) in (
       select stock_item_id, location_id
         from public.stock_reservation_lines
        where company_id = v_company
          and reservation_id = v_reservation)
   order by b.stock_item_id, b.location_id for update;

  for v_agg in
    select (l->>'reservationLineId')::uuid as line_id,
           sum((l->>'qty')::numeric) as qty
      from jsonb_array_elements(p_payload->'lines') l
     group by 1 order by line_id
  loop
    if v_agg.line_id is null or v_agg.qty is null
       or v_agg.qty <= 0 then
      raise exception 'quantidade_invalida' using errcode = '23514';
    end if;
    select * into v_res_line from public.stock_reservation_lines
     where company_id = v_company
       and reservation_id = v_reservation and id = v_agg.line_id
     for update;
    if not found then
      raise exception 'linha_reserva_nao_encontrada'
        using errcode = 'P0002';
    end if;
    if v_agg.qty > v_res_line.qty_consumed + 0.000001 then
      raise exception 'estorno_excede_consumido'
        using errcode = '23514';
    end if;
    update public.stock_reservation_lines
       set qty_consumed = qty_consumed - v_agg.qty,
           updated_at = now()
     where company_id = v_company and id = v_res_line.id;
    insert into public.stock_lot_balances(
      company_id, lot_id, stock_item_id, location_id,
      qty_on_hand, qty_reserved, updated_at)
    values (v_company, v_res_line.lot_id, v_res_line.stock_item_id,
            v_res_line.location_id, 0, v_agg.qty, now())
    on conflict (company_id, lot_id) do update
      set qty_reserved = public.stock_lot_balances.qty_reserved
            + excluded.qty_reserved,
          updated_at = now();
    insert into public.stock_item_balances(
      company_id, stock_item_id, location_id, qty_on_hand,
      qty_reserved, average_unit_cost, total_value, updated_at)
    values (v_company, v_res_line.stock_item_id,
            v_res_line.location_id, 0, v_agg.qty, 0, 0, now())
    on conflict (company_id, stock_item_id, location_id) do update
      set qty_reserved = public.stock_item_balances.qty_reserved
            + excluded.qty_reserved,
          updated_at = now();
  end loop;
  if v_status = 'consumida' then
    update public.stock_reservations
       set status = 'ativa', updated_at = now()
     where company_id = v_company and id = v_reservation;
    v_status := 'ativa';
  end if;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, v_actor,
          'restore_stock_reservation_consumption',
          'stock_reservations', v_reservation, '{}'::jsonb);
  return jsonb_build_object('reservationId', v_reservation,
                            'status', v_status);
end $$;
revoke all on function
  app.consume_stock_reservation_partial(jsonb),
  app.restore_stock_reservation_consumption(jsonb)
  from public, anon, storefront_server;
grant execute on function
  app.consume_stock_reservation_partial(jsonb),
  app.restore_stock_reservation_consumption(jsonb)
  to authenticated;

-- ensure_stock_item_*: ator positivo + ON CONFLICT (corrida
-- benigna não aborta a transação chamadora). Bootstrap interno
-- (trigger de cadastro/seed como dono) continua livre.
create or replace function app.ensure_stock_item_for_ingredient(
  p_company_id uuid, p_ingredient_id uuid) returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if not (app.is_internal_bootstrap()
          or app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select id into v_id from public.stock_items
   where company_id = p_company_id
     and ingredient_id = p_ingredient_id;
  if v_id is not null then return v_id; end if;
  insert into public.stock_items(
    company_id, ingredient_id, item_kind, base_unit_code,
    track_stock, is_active, deleted_at)
  select i.company_id, i.id, i.kind, i.base_unit_code, true,
         i.is_active and i.deleted_at is null, i.deleted_at
  from public.ingredients i
  where i.company_id = p_company_id and i.id = p_ingredient_id
  on conflict (company_id, ingredient_id)
    where ingredient_id is not null do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.stock_items
     where company_id = p_company_id
       and ingredient_id = p_ingredient_id;
  end if;
  return v_id;
end $$;

create or replace function app.ensure_stock_item_for_variant(
  p_company_id uuid, p_variant_id uuid) returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if not (app.is_internal_bootstrap()
          or app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select id into v_id from public.stock_items
   where company_id = p_company_id
     and product_variant_id = p_variant_id;
  if v_id is not null then return v_id; end if;
  insert into public.stock_items(
    company_id, product_variant_id, item_kind, base_unit_code,
    track_stock, is_active, deleted_at)
  select v.company_id, v.id,
         case when p.product_type = 'revenda' then 'revenda'
              else 'produto_acabado' end,
         'un', p.product_type = 'revenda',
         v.is_active and v.deleted_at is null, v.deleted_at
  from public.product_variants v
  join public.products p
    on p.company_id = v.company_id and p.id = v.product_id
  where v.company_id = p_company_id and v.id = p_variant_id
  on conflict (company_id, product_variant_id)
    where product_variant_id is not null do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.stock_items
     where company_id = p_company_id
       and product_variant_id = p_variant_id;
  end if;
  return v_id;
end $$;
revoke all on function
  app.ensure_stock_item_for_ingredient(uuid, uuid),
  app.ensure_stock_item_for_variant(uuid, uuid)
  from public, anon;
grant execute on function
  app.ensure_stock_item_for_ingredient(uuid, uuid),
  app.ensure_stock_item_for_variant(uuid, uuid)
  to authenticated, storefront_server;
