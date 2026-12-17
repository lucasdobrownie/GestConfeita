-- GestConfeita · Etapa 2, subetapa 2.8 · 047 — funções
-- definer, reserva/auditoria (A3/A4) e cupom sem leitura
-- direta da loja. Contadores internalizados são a 048.
--
-- Desenho (análises da 2.8, sem reabrir o inventário):
-- 1. Definer abertos fechados por ator positivo:
--    * member_release sem ator (respondia liberação de
--      qualquer empresa): EXECUTE revogado de authenticated e
--      da loja — só uso aninhado dentro de definer do dono
--      (can_read_financial/commercial).
--    * viewer_operational_allowed exigia só a configuração:
--      agora exige membro da empresa ou loja escopada
--      (is_company_member cobre os dois); outsider = falso.
--    * Loja perde EXECUTE dos helpers excedentes
--      (can_read_personal, can_read_commercial,
--      can_write_financial, financial_period_locked,
--      financial_category_compatible, company_timezone):
--      uso legítimo é aninhado (views/policies/triggers
--      definer do dono conferem EXECUTE como dono — provado
--      em PGlite) ou do authenticated (relatórios). Direto
--      como loja, permission denied.
--    * production_load/capacity da loja: writer ou loja
--      (viewer fora); sales_attachment_purpose: só writer.
--    * ai_quota_usage: viewer/member só o período corrente
--      (mês civil no fuso da empresa); owner/admin qualquer
--      período; não-membro continua vazio.
--    * expire_stock_reservations: writer, loja escopada ou
--      bootstrap — viewer não expira mais (o TS pula a
--      expiração p/ viewer e deriva o vencido na leitura).
--    * Exceções deliberadas registradas, sem mudança:
--      ai_notify (viewer que disparou o assistente alerta),
--      resumos de cupom/avaliação p/ viewer (só agregado) e
--      custos writer da 2.7 (can_read_costs/financial da
--      loja seguem como estavam — exceção registrada).
-- 2. A3 reserva: sourceId não nulo, sourceKind 1–80,
--    existência da origem concreta (encomenda/loja em
--    sales_orders, loja só origin='loja'; producao em
--    production_orders; *_futura sintéticos mantidos),
--    payload_hash sha256 hex e dedup conferindo
--    origem/kind/prazo/linhas agregadas.
--    set_stock_lot_status: advisory stock-item, reason
--    ≤500, no-op (mesmo status e motivo) sem auditoria.
--    rebuild: locks de item em ordem, expira vencidas,
--    recalcula qty_reserved das reservas ativas, upsert
--    item+lote (inclusive só-reserva) e remove órfãos sem
--    livro nem reserva ativa.
-- 3. A4 log_audit: entity_id não nulo salvo exceções
--    legítimas atuais, actorKind saneado no ramo member
--    (equipe/cliente preservados), denylist de chaves
--    sensíveis no topo do summary (removidas) e advisory
--    empresa+ator antes da contagem de volume. Existência
--    da entidade não é validada genericamente.
-- 4. Cupom: app.storefront_evaluate_coupon(company, code,
--    contact_hash) só loja escopada, código exato, retorno
--    mínimo + contagens de uso; SELECT da loja em
--    storefront_coupons e a policy de leitura revogados;
--    resgates só colunas id/company/storefront_order/
--    sales_order/status p/ loja. Resíduo declarado: quem
--    conhece o código exato recebe os campos de avaliação
--    daquele cupom (é o desenho da função; enumeração sem
--    conhecer o código não existe mais).
--
-- Revokes condicionais ao catálogo onde o grant pode não
-- existir (WARNING em revoke sem grant reprova no migrador).
-- Asserção final aborta se regressão ficar de pé.
set role app_owner;

-- ------------------------------------------- member_release
-- Só aninhado: revoga dos papéis de ator que têm o grant.
do $$
declare v_role text;
begin
  foreach v_role in array array['authenticated',
                                'storefront_server'] loop
    if has_function_privilege(
         v_role, 'app.member_release(uuid,text)', 'EXECUTE') then
      execute format(
        'revoke execute on function app.member_release(uuid,text) '
        'from %I', v_role);
    end if;
  end loop;
end $$;

-- --------------------------------- viewer_operational_allowed
create or replace function app.viewer_operational_allowed(
  p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_company_member(p_company_id)
     and coalesce((
       select s.viewer_operational from public.analytics_settings s
       where s.company_id = p_company_id), true)
$$;

-- ------------------------------ helpers excedentes da loja
do $$
declare v_sig text;
begin
  foreach v_sig in array array[
    'app.can_read_personal(uuid)',
    'app.can_read_commercial(uuid)',
    'app.can_write_financial(uuid)',
    'app.financial_period_locked(uuid,date)',
    'app.financial_category_compatible(uuid,uuid,text[])',
    'app.company_timezone(uuid)'] loop
    if has_function_privilege(
         'storefront_server', v_sig, 'EXECUTE') then
      execute format(
        'revoke execute on function %s from storefront_server',
        v_sig);
    end if;
  end loop;
end $$;

-- --------------------------- production load/capacity W/L
create or replace function app.storefront_production_capacity(
  p_company_id uuid)
returns table (daily_capacity_minutes int, working_days int[],
               is_active boolean)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select c.daily_capacity_minutes, c.working_days, c.is_active
    from public.production_member_capacity c
    where c.company_id = p_company_id;
end $$;

create or replace function app.storefront_production_load(
  p_company_id uuid, p_planned_date date, p_now timestamptz)
returns numeric
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_load numeric;
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  select
    coalesce((select sum(estimated_active_minutes)
      from public.production_orders
      where company_id = p_company_id
        and planned_date = p_planned_date
        and status in ('planejada','aguardando_material',
          'pronta_para_iniciar','em_andamento','pausada',
          'bloqueada')), 0)
    + coalesce((select sum(ceil(estimated_active_minutes
          * (qty_required - qty_allocated) / qty_required))
        from public.production_demands
        where company_id = p_company_id and is_current
          and planned_date = p_planned_date
          and status in ('pendente','planejada','em_producao',
            'parcialmente_concluida','bloqueada')
          and qty_allocated < qty_required), 0)
    + coalesce((select sum(so.estimated_production_minutes)
        from public.storefront_orders so
        join public.sales_orders o
          on o.company_id = so.company_id
         and o.id = so.sales_order_id
        where so.company_id = p_company_id
          and so.production_planned_date = p_planned_date
          and o.status = 'aguardando_sinal'
          and so.deposit_deadline_at > p_now), 0)
  into v_load;
  return coalesce(v_load, 0);
end $$;

-- -------------------------------- sales_attachment_purpose W
create or replace function app.sales_attachment_purpose(
  p_company_id uuid, p_attachment_id uuid)
returns text
language sql stable security definer
set search_path = public, pg_temp as $$
  select case
    when app.is_writer(p_company_id)
    then (select a.purpose from public.sales_attachments a
          where a.company_id = p_company_id
            and a.id = p_attachment_id
            and a.deleted_at is null)
    end
$$;

-- ------------------------------------------ ai_quota_usage
-- Viewer/member: só o período corrente (mês civil no fuso da
-- empresa, mesma conta do TS aiPeriodStart). Owner/admin:
-- qualquer período (relatório). Não-membro: vazio, como antes.
create or replace function app.ai_quota_usage(
  p_company_id uuid, p_period_start date)
returns table (calls_used int, tokens_used bigint)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare
  v_role text := app.actor_role(p_company_id);
  v_tz text;
  v_current date;
begin
  if v_role is null or v_role = 'loja' then
    return;
  end if;
  if v_role in ('viewer', 'member') then
    select coalesce(
      (select s.timezone from public.company_sales_settings s
       where s.company_id = p_company_id
         and exists (select 1 from pg_timezone_names z
                     where z.name = s.timezone)),
      'America/Recife') into v_tz;
    v_current := date_trunc('month', now() at time zone v_tz)::date;
    if p_period_start is distinct from v_current then
      return;
    end if;
  end if;
  return query
    select
      coalesce(sum(case
        when r.status = 'consumido' then r.consumed_calls
        when r.status = 'reservado' and r.expires_at > now()
          then r.reserved_calls
        else 0 end), 0)::int,
      coalesce(sum(case
        when r.status = 'consumido' then r.consumed_tokens
        when r.status = 'reservado' and r.expires_at > now()
          then r.reserved_tokens
        else 0 end), 0)::bigint
    from public.ai_quota_reservations r
    where r.company_id = p_company_id
      and r.period_start = p_period_start;
end $$;

-- ------------------------------- expire_stock_reservations
-- Writer, loja escopada ou bootstrap. Viewer não expira:
-- leitura dele deriva o vencido sem escrever (stock-contract).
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
  elsif app.is_writer(p_company_id) then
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

-- ------------------------------------------------- A3 reserva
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
  v_source_type text := p_payload->>'sourceType';
  v_source_kind text := p_payload->>'sourceKind';
  v_source_id uuid;
  v_expires timestamptz;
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
     or v_hash !~ '^[0-9a-f]{64}$'
     or jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb))
          not between 1 and 500 then
    raise exception 'reserva_invalida' using errcode = '23514';
  end if;
  -- 2.8/A3: origem concreta sempre identificada e rotulada;
  -- hash só no formato sha256 hex do servidor.
  if (p_payload->>'sourceId') is null
     or (p_payload->>'sourceId') !~
        ('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
        || '[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
     or v_source_kind is null
     or char_length(v_source_kind) not between 1 and 80 then
    raise exception 'reserva_invalida' using errcode = '23514';
  end if;
  v_source_id := (p_payload->>'sourceId')::uuid;
  v_expires := (p_payload->>'expiresAt')::timestamptz;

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
    -- Replay só é o mesmo pedido se origem, kind, prazo e
    -- linhas agregadas conferem — hash igual com conteúdo
    -- divergente é conflito, não dedup silencioso.
    if v_existing.payload_hash is distinct from v_hash
       or v_existing.source_type is distinct from v_source_type
       or v_existing.source_id is distinct from v_source_id
       or v_existing.source_kind is distinct from v_source_kind
       or v_existing.expires_at is distinct from v_expires
       or exists (
         select 1 from (
           select (l->>'lotId')::uuid as lot_id,
                  (l->>'stockItemId')::uuid as item_id,
                  (l->>'locationId')::uuid as location_id,
                  sum((l->>'qtyReserved')::numeric) as qty
             from jsonb_array_elements(p_payload->'lines') l
            group by 1, 2, 3) want
         full join (
           select lot_id, stock_item_id as item_id,
                  location_id, sum(qty_reserved) as qty
             from public.stock_reservation_lines
            where company_id = v_company
              and reservation_id = v_existing.id
            group by 1, 2, 3) have
           on have.lot_id = want.lot_id
          and have.item_id = want.item_id
          and have.location_id = want.location_id
         where want.qty is distinct from have.qty) then
      raise exception 'idempotencia_conflito' using errcode = '23505';
    end if;
    return jsonb_build_object('reservationId', v_existing.id,
                              'deduplicated', true);
  end if;

  -- Existência da origem concreta na própria empresa; tipos
  -- *_futura são sintéticos (sem entidade ainda) e ficam como
  -- estão. Loja só reserva para pedido origin='loja'.
  if v_source_type in ('encomenda', 'loja') then
    if not exists (select 1 from public.sales_orders o
                   where o.company_id = v_company
                     and o.id = v_source_id
                     and (v_source_type = 'encomenda'
                          or o.origin = 'loja')) then
      raise exception 'origem_reserva_invalida'
        using errcode = '23503';
    end if;
  elsif v_source_type = 'producao' then
    if not exists (select 1 from public.production_orders o
                   where o.company_id = v_company
                     and o.id = v_source_id) then
      raise exception 'origem_reserva_invalida'
        using errcode = '23503';
    end if;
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


-- ------------------------------ set_stock_lot_status (A3)
-- Advisory stock-item (mesma chave da reserva/postagem),
-- reason ≤500 e no-op sem auditoria.
create or replace function app.set_stock_lot_status_internal(
  p_company_id uuid, p_lot_id uuid, p_status text, p_reason text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_role text;
  v_old text;
  v_old_reason text;
  v_item uuid;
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
  if p_reason is not null and char_length(p_reason) > 500 then
    raise exception 'motivo_muito_longo' using errcode = '23514';
  end if;
  if p_status <> 'ativo'
     and (p_reason is null or char_length(trim(p_reason)) < 3) then
    raise exception 'motivo_obrigatorio' using errcode = '23514';
  end if;
  select stock_item_id into v_item from public.stock_lots
   where company_id = p_company_id and id = p_lot_id;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'stock-item:' || p_company_id::text || ':' || v_item::text, 0));
  select status, status_reason into v_old, v_old_reason
    from public.stock_lots
   where company_id = p_company_id and id = p_lot_id
   for update;
  if p_status = v_old
     and p_reason is not distinct from v_old_reason then
    return jsonb_build_object('lotId', p_lot_id,
                              'status', p_status,
                              'noop', true);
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

-- --------------------------------- rebuild_stock_balances (A3)
-- Locks de item em ordem uniforme, expira vencidas antes de
-- recalcular, qty_reserved derivado das reservas ativas,
-- upsert item+lote e remoção de órfãos (sem livro e sem
-- reserva ativa). Custo médio preservado quando qty ≤ 0,
-- como antes.
create or replace function app.rebuild_stock_balances_internal(
  p_company_id uuid)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_role text;
  v_items int;
  v_lots int;
  v_lock record;
  v_id uuid;
  v_expired int := 0;
begin
  select role into v_role from public.company_members
   where company_id = p_company_id and user_id = v_actor;
  if v_role is null or v_role not in ('owner','admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;

  for v_lock in
    select distinct item_id from (
      select stock_item_id as item_id
        from public.stock_item_balances
       where company_id = p_company_id
      union
      select stock_item_id from public.stock_movement_lines
       where company_id = p_company_id
      union
      select stock_item_id from public.stock_reservation_lines
       where company_id = p_company_id) ids
     order by item_id
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      'stock-item:' || p_company_id::text || ':'
      || v_lock.item_id::text, 0));
  end loop;

  -- Vencida não conta como reservado: expira de verdade
  -- (transição interna tolerante, auditoria do ator).
  for v_id in
    select id from public.stock_reservations
     where company_id = p_company_id and status = 'ativa'
       and expires_at is not null and expires_at <= now()
     order by expires_at, id
  loop
    begin
      perform app.transition_stock_reservation_internal(
        p_company_id, v_id, 'expirada', v_actor, false);
      v_expired := v_expired + 1;
    exception when others then
      if sqlstate not in ('23514', 'P0002') then raise; end if;
    end;
  end loop;

  with ledger as (
    select l.stock_item_id, l.location_id,
           sum(l.qty_delta) as qty, sum(l.total_cost) as total,
           max(o.occurred_at) as last_at
    from public.stock_movement_lines l
    join public.stock_operations o
      on o.company_id = l.company_id and o.id = l.operation_id
    where l.company_id = p_company_id
    group by l.stock_item_id, l.location_id),
  reserved as (
    select rl.stock_item_id, rl.location_id,
           sum(rl.qty_reserved - rl.qty_consumed) as qty
    from public.stock_reservation_lines rl
    join public.stock_reservations r
      on r.company_id = rl.company_id and r.id = rl.reservation_id
    where rl.company_id = p_company_id and r.status = 'ativa'
    group by rl.stock_item_id, rl.location_id),
  agg as (
    select coalesce(l.stock_item_id, r.stock_item_id)
             as stock_item_id,
           coalesce(l.location_id, r.location_id) as location_id,
           coalesce(l.qty, 0) as qty,
           coalesce(l.total, 0) as total,
           l.last_at,
           coalesce(r.qty, 0) as reserved
    from ledger l
    full join reserved r
      on r.stock_item_id = l.stock_item_id
     and r.location_id = l.location_id)
  insert into public.stock_item_balances(
    company_id, stock_item_id, location_id, qty_on_hand, qty_reserved,
    average_unit_cost, total_value, last_movement_at, updated_at)
  select p_company_id, a.stock_item_id, a.location_id, a.qty,
         a.reserved,
         case when a.qty > 0 then a.total / a.qty else 0 end,
         a.total, a.last_at, now()
  from agg a
  on conflict (company_id, stock_item_id, location_id) do update
    set qty_on_hand = excluded.qty_on_hand,
        qty_reserved = excluded.qty_reserved,
        total_value = excluded.total_value,
        average_unit_cost = case
          when excluded.qty_on_hand > 0 then excluded.average_unit_cost
          else public.stock_item_balances.average_unit_cost end,
        last_movement_at = excluded.last_movement_at,
        updated_at = now();
  get diagnostics v_items = row_count;

  with ledger as (
    select l.lot_id, l.stock_item_id, l.location_id,
           sum(l.qty_delta) as qty
    from public.stock_movement_lines l
    where l.company_id = p_company_id
    group by l.lot_id, l.stock_item_id, l.location_id),
  reserved as (
    select rl.lot_id, rl.stock_item_id, rl.location_id,
           sum(rl.qty_reserved - rl.qty_consumed) as qty
    from public.stock_reservation_lines rl
    join public.stock_reservations r
      on r.company_id = rl.company_id and r.id = rl.reservation_id
    where rl.company_id = p_company_id and r.status = 'ativa'
    group by rl.lot_id, rl.stock_item_id, rl.location_id),
  agg as (
    select coalesce(l.lot_id, r.lot_id) as lot_id,
           coalesce(l.stock_item_id, r.stock_item_id)
             as stock_item_id,
           coalesce(l.location_id, r.location_id) as location_id,
           coalesce(l.qty, 0) as qty,
           coalesce(r.qty, 0) as reserved
    from ledger l
    full join reserved r on r.lot_id = l.lot_id)
  insert into public.stock_lot_balances(
    company_id, lot_id, stock_item_id, location_id,
    qty_on_hand, qty_reserved, updated_at)
  select p_company_id, a.lot_id, a.stock_item_id, a.location_id,
         a.qty, a.reserved, now()
  from agg a
  on conflict (company_id, lot_id) do update
    set stock_item_id = excluded.stock_item_id,
        location_id = excluded.location_id,
        qty_on_hand = excluded.qty_on_hand,
        qty_reserved = excluded.qty_reserved,
        updated_at = now();
  get diagnostics v_lots = row_count;

  -- Órfãos: saldo sem livro e sem reserva ativa não é saldo,
  -- é resíduo — remove (o upsert acima já zerou quem tem
  -- livro/reserva; quem não tem nenhum dos dois sai).
  delete from public.stock_item_balances b
   where b.company_id = p_company_id
     and not exists (select 1 from public.stock_movement_lines l
                     where l.company_id = b.company_id
                       and l.stock_item_id = b.stock_item_id
                       and l.location_id = b.location_id)
     and not exists (select 1 from public.stock_reservation_lines rl
                     join public.stock_reservations r
                       on r.company_id = rl.company_id
                      and r.id = rl.reservation_id
                     where rl.company_id = b.company_id
                       and rl.stock_item_id = b.stock_item_id
                       and rl.location_id = b.location_id
                       and r.status = 'ativa');
  delete from public.stock_lot_balances b
   where b.company_id = p_company_id
     and not exists (select 1 from public.stock_movement_lines l
                     where l.company_id = b.company_id
                       and l.lot_id = b.lot_id)
     and not exists (select 1 from public.stock_reservation_lines rl
                     join public.stock_reservations r
                       on r.company_id = rl.company_id
                      and r.id = rl.reservation_id
                     where rl.company_id = b.company_id
                       and rl.lot_id = b.lot_id
                       and r.status = 'ativa');

  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id, v_actor, 'rebuild_stock_balances',
          'stock_item_balances', null,
          jsonb_build_object('items', v_items, 'lots', v_lots,
                             'expired', v_expired));
  return jsonb_build_object('items', v_items, 'lots', v_lots,
                            'expired', v_expired);
end $$;

-- ------------------------------------------------- A4 auditoria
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
    if v_actor is null or v_role is null or v_role = 'viewer' then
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


-- ------------------------------------------------------- cupom
-- Avaliação por função: só a loja escopada à empresa, código
-- exato (normalizado pelo chamador, como antes), retorno
-- mínimo de avaliação + contagens de uso (reservado/consumido,
-- total e por contato). Código inexistente/de outra empresa/
-- excluído: nenhuma linha (resposta genérica no TS).
create or replace function app.storefront_evaluate_coupon(
  p_company_id uuid, p_code text, p_contact_hash text)
returns table (
  id uuid, coupon_type text, value numeric,
  max_discount_amount numeric, min_subtotal_amount numeric,
  scope_type text, scope_category_id uuid,
  scope_product_id uuid, scope_variant_id uuid,
  starts_at timestamptz, ends_at timestamptz,
  max_uses_total int, max_uses_per_customer int,
  first_purchase_only boolean, is_active boolean,
  uses_total bigint, uses_by_contact bigint)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_code is null or char_length(p_code) not between 3 and 40 then
    return;
  end if;
  return query
    select c.id, c.coupon_type, c.value, c.max_discount_amount,
           c.min_subtotal_amount, c.scope_type,
           c.scope_category_id, c.scope_product_id,
           c.scope_variant_id, c.starts_at, c.ends_at,
           c.max_uses_total, c.max_uses_per_customer,
           c.first_purchase_only, c.is_active,
           (select count(*) from public.storefront_coupon_redemptions r
             where r.company_id = c.company_id
               and r.coupon_id = c.id
               and r.status in ('reservado', 'consumido')),
           (select count(*) from public.storefront_coupon_redemptions r
             where r.company_id = c.company_id
               and r.coupon_id = c.id
               and r.status in ('reservado', 'consumido')
               and p_contact_hash is not null
               and r.contact_hash = p_contact_hash)
    from public.storefront_coupons c
    where c.company_id = p_company_id
      and c.code = p_code
      and c.deleted_at is null;
end $$;
revoke all on function
  app.storefront_evaluate_coupon(uuid, text, text)
  from public, anon, authenticated, app_server, app_job;
grant execute on function
  app.storefront_evaluate_coupon(uuid, text, text)
  to storefront_server;

-- Loja não lê mais cupom direto nem varre resgates: cupom só
-- pela função acima; resgate só colunas de vínculo/status
-- (insert/update do checkout/cancelamento preservados).
do $$
declare v_col text;
begin
  if exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(c.relacl) a
    join pg_roles g on g.oid = a.grantee
    where n.nspname = 'public'
      and c.relname = 'storefront_coupons'
      and g.rolname = 'storefront_server'
      and a.privilege_type = 'SELECT') then
    revoke select on public.storefront_coupons
      from storefront_server;
  end if;
  for v_col in
    select c.relname || '.' || at.attname
    from pg_attribute at
    join pg_class c on c.oid = at.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(at.attacl) a
    join pg_roles g on g.oid = a.grantee
    where n.nspname = 'public'
      and c.relname in ('storefront_coupons',
                        'storefront_coupon_redemptions')
      and at.attnum > 0 and not at.attisdropped
      and g.rolname = 'storefront_server'
      and a.privilege_type = 'SELECT'
      and not (c.relname = 'storefront_coupon_redemptions'
               and at.attname in ('id', 'company_id',
                 'storefront_order_id', 'sales_order_id',
                 'status'))
  loop
    execute format(
      'revoke select (%I) on public.%I from storefront_server',
      split_part(v_col, '.', 2), split_part(v_col, '.', 1));
  end loop;
  if exists (
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(c.relacl) a
    join pg_roles g on g.oid = a.grantee
    where n.nspname = 'public'
      and c.relname = 'storefront_coupon_redemptions'
      and g.rolname = 'storefront_server'
      and a.privilege_type = 'SELECT') then
    revoke select on public.storefront_coupon_redemptions
      from storefront_server;
  end if;
end $$;
grant select (id, company_id, storefront_order_id,
              sales_order_id, status)
  on public.storefront_coupon_redemptions to storefront_server;
drop policy if exists storefront_coupons_storefront_server
  on public.storefront_coupons;

-- ------------------------------------------------ asserção final
do $$
declare v_sig text;
begin
  if has_function_privilege('authenticated',
       'app.member_release(uuid,text)', 'EXECUTE')
     or has_function_privilege('storefront_server',
       'app.member_release(uuid,text)', 'EXECUTE') then
    raise exception '047_member_release_executavel';
  end if;
  foreach v_sig in array array[
    'app.can_read_personal(uuid)',
    'app.can_read_commercial(uuid)',
    'app.can_write_financial(uuid)',
    'app.financial_period_locked(uuid,date)',
    'app.financial_category_compatible(uuid,uuid,text[])',
    'app.company_timezone(uuid)'] loop
    if has_function_privilege(
         'storefront_server', v_sig, 'EXECUTE') then
      raise exception '047_helper_loja_executavel: %', v_sig;
    end if;
  end loop;
  if has_table_privilege('storefront_server',
       'public.storefront_coupons', 'SELECT') then
    raise exception '047_loja_le_cupom';
  end if;
  if exists (select 1 from pg_policy p
             join pg_class c on c.oid = p.polrelid
             join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public'
               and c.relname = 'storefront_coupons'
               and p.polname
                     = 'storefront_coupons_storefront_server') then
    raise exception '047_policy_cupom_loja_presente';
  end if;
  if exists (
    select 1 from pg_attribute at
    join pg_class c on c.oid = at.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = 'storefront_coupon_redemptions'
      and at.attnum > 0 and not at.attisdropped
      and at.attname not in ('id', 'company_id',
        'storefront_order_id', 'sales_order_id', 'status')
      and has_column_privilege('storefront_server', c.oid,
                               at.attname, 'SELECT')) then
    raise exception '047_loja_le_resgate_excedente';
  end if;
  if not has_function_privilege('storefront_server',
       'app.storefront_evaluate_coupon(uuid,text,text)',
       'EXECUTE') then
    raise exception '047_evaluate_coupon_sem_execute';
  end if;
end $$;

reset role;
