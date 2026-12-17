-- GestConfeita Fase 6 · etapa 3 — materiais, compras, baixa e saída
-- (plano fase6 §2.2, §2.3, §2.4, §3.4, §3.7, §4 etapa 3).
--
-- Escopo: necessidade consolidada de material por ordem (a partir
-- da ficha congelada explodida em folhas), consumo/baixa parcial
-- da reserva EXISTENTE da encomenda (sem segunda reserva; o
-- restante baixa no `pronto` sem repetir o já consumido), lista de
-- compras da falta real sem contar reserva duas vezes, entrada de
-- produto acabado do excedente destinado ao estoque e da produção
-- manual para estoque (com reserva própria), estorno auditável de
-- consumo/saída.
--
-- NÃO nascem aqui perdas/retrabalho completos, disposição de WIP,
-- notificações de produção nem fechamento da fase (etapa 4):
-- quantidade perdida continua o contrato mínimo de saída e o
-- material extra da fornada complementar é identificado como
-- `extra_perda`, sem ocorrência completa.
--
-- Convenções: uuid, company_id em tudo, FKs compostas
-- (company_id, id), RLS por papel, auditoria, versão otimista e
-- histórico imutável. Escrita nas tabelas do livro-razão/reserva
-- continua só pelas funções security definer do servidor.

-- ------------------------------------------- ordem: saída e reserva própria
-- Excedente destinado ao estoque deixa de ser "pendente da etapa
-- 3": na conclusão ele entra como produto acabado (em_estoque),
-- fica pendente só se o item da variação ainda não controla
-- saldo (pendente_estoque, explícito, postável depois) ou entra
-- em parte (parcialmente_em_estoque). `pendente_etapa3` permanece
-- válido para linhas criadas na etapa 2.
alter table public.production_orders
  drop constraint if exists production_orders_surplus_status_check;
alter table public.production_orders
  add constraint production_orders_surplus_status_check
  check (surplus_status in ('nenhum','pendente_etapa3',
    'pendente_estoque','parcialmente_em_estoque','em_estoque',
    'perda_planejada_registrada'));
-- Reserva própria da produção manual para estoque (plano §3.7);
-- ordem de encomenda/agrupada não cria segunda reserva.
alter table public.production_orders
  add column if not exists own_reservation_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'production_orders_own_reservation_fk') then
    alter table public.production_orders
      add constraint production_orders_own_reservation_fk
      foreign key (company_id, own_reservation_id)
      references public.stock_reservations(company_id, id);
  end if;
end $$;

-- Eventos de material/saída/compras no histórico da ordem.
alter table public.production_events
  drop constraint if exists production_events_event_type_check;
alter table public.production_events
  add constraint production_events_event_type_check
  check (event_type in ('gerada','planejada','reagendada','agrupada',
    'desagrupada','responsavel_alterado','iniciada','pausada',
    'retomada','etapa_iniciada','etapa_pausada','etapa_concluida',
    'etapa_ignorada','etapa_bloqueada','etapa_desbloqueada',
    'bloqueada','desbloqueada','material_consumido',
    'material_estornado','reserva_completada',
    'produto_acabado_entrada','produto_acabado_estornado',
    'perda_registrada','retrabalho_criado','conclusao_parcial',
    'concluida','cancelada','substituida','prioridade_alterada',
    'sincronizada'));

-- Guarda da ordem: concluída continua imutável, exceto o estado
-- do excedente (postar/estornar a entrada do excedente depois da
-- conclusão atualiza só surplus_status/alertas, com versão).
create or replace function app.check_production_order_update()
returns trigger language plpgsql as $$
declare
  allowed boolean;
  v_new public.production_orders%rowtype;
begin
  if new.version <> old.version + 1 then
    raise exception 'versao_desatualizada' using errcode = '23514';
  end if;
  if new.company_id is distinct from old.company_id
    or new.order_number is distinct from old.order_number
    or new.order_year is distinct from old.order_year
    or new.mode is distinct from old.mode
    or new.recipe_id is distinct from old.recipe_id
    or new.recipe_version_id is distinct from old.recipe_version_id
    or new.grouping_key is distinct from old.grouping_key
    or new.idempotency_key is distinct from old.idempotency_key
    or new.creation_key is distinct from old.creation_key
    or new.payload_hash is distinct from old.payload_hash then
    raise exception 'ordem_identidade_imutavel' using errcode = '23514';
  end if;
  if old.status = 'cancelada' then
    raise exception 'ordem_encerrada' using errcode = '23514';
  end if;
  if old.status = 'concluida' then
    v_new := new;
    v_new.surplus_status := old.surplus_status;
    v_new.warnings := old.warnings;
    v_new.version := old.version;
    v_new.updated_by := old.updated_by;
    v_new.updated_at := old.updated_at;
    -- Coluna gerada ainda não calculada no NEW do trigger.
    v_new.priority_effective := old.priority_effective;
    if v_new is distinct from old then
      raise exception 'ordem_encerrada' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.status is distinct from old.status then
    allowed := case old.status
      when 'planejada' then new.status in ('pronta_para_iniciar',
        'aguardando_material','em_andamento','bloqueada','cancelada')
      when 'pronta_para_iniciar' then new.status in ('planejada',
        'aguardando_material','em_andamento','bloqueada','cancelada')
      when 'aguardando_material' then new.status in ('planejada',
        'pronta_para_iniciar','em_andamento','bloqueada','cancelada')
      when 'em_andamento' then new.status in ('pausada','bloqueada',
        'concluida','cancelada')
      when 'pausada' then new.status in ('em_andamento','bloqueada',
        'concluida','cancelada')
      when 'bloqueada' then new.status in ('planejada',
        'pronta_para_iniciar','aguardando_material','em_andamento',
        'pausada','cancelada')
      else false end;
    if not allowed then
      raise exception 'transicao_invalida:%->%', old.status, new.status
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

-- ------------------------------------- necessidade de material da ordem
-- Visão operacional consolidada da ordem (snapshot atualizado nas
-- escritas: criação, desagrupar, concluir, completar reserva).
-- Não substitui sales_order_stock_requirements: o consumo continua
-- reconciliado contra o requisito/reserva da encomenda.
create table if not exists public.production_material_requirements (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  production_order_id uuid not null,
  stock_item_id uuid not null,
  requirement_kind text not null default 'insumo'
    check (requirement_kind in
      ('insumo','embalagem','produto_acabado','revenda')),
  item_name_snapshot text not null
    check (char_length(trim(item_name_snapshot)) > 0),
  base_unit_code text not null,
  qty_required numeric(18,6) not null default 0
    check (qty_required >= 0),
  -- Parcela coberta pela reserva das encomendas atendidas.
  qty_reserved_orders numeric(18,6) not null default 0
    check (qty_reserved_orders >= 0),
  -- Parcela coberta pela reserva própria (produção manual).
  qty_reserved_own numeric(18,6) not null default 0
    check (qty_reserved_own >= 0),
  qty_pending numeric(18,6) not null default 0
    check (qty_pending >= 0),
  qty_consumed numeric(18,6) not null default 0
    check (qty_consumed >= 0),
  qty_extra_consumed numeric(18,6) not null default 0
    check (qty_extra_consumed >= 0),
  origins jsonb not null default '[]'::jsonb
    check (jsonb_typeof(origins) = 'array'),
  version int not null default 1 check (version >= 1),
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, production_order_id, stock_item_id),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id)
);
create index if not exists production_material_req_order_idx
  on public.production_material_requirements(
    company_id, production_order_id);
create index if not exists production_material_req_item_idx
  on public.production_material_requirements(
    company_id, stock_item_id)
  where qty_pending > 0;

-- ------------------------------------------ consumo de material (vínculo)
-- Vínculo imutável produção ↔ requisito/reserva ↔ livro-razão:
-- é ele que impede a mesma parcela de baixar na produção e de
-- novo no `pronto`. Estorno é linha nova `estorno` apontando para
-- a original (nunca edição/exclusão da movimentação).
create table if not exists public.production_material_consumptions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  production_order_id uuid not null,
  allocation_id uuid,
  demand_id uuid,
  sales_order_id uuid,
  sales_requirement_id uuid,
  stock_item_id uuid not null,
  reservation_id uuid,
  reservation_line_id uuid,
  stock_operation_id uuid not null,
  consumption_kind text not null default 'planejado'
    check (consumption_kind in ('planejado','extra_perda',
      'retrabalho','ajuste_autorizado','estorno')),
  -- De onde o material saiu: reserva da encomenda (sem segunda
  -- reserva), reserva própria da produção manual ou estoque livre
  -- (excedente/complementar de perda, identificado).
  source text not null
    check (source in ('reserva_encomenda','reserva_producao',
      'estoque_livre')),
  qty numeric(18,6) not null check (qty > 0),
  base_unit_code text not null,
  reverses_consumption_id uuid,
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null,
  reason text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  foreign key (company_id, allocation_id)
    references public.production_order_allocations(company_id, id),
  foreign key (company_id, demand_id)
    references public.production_demands(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_requirement_id)
    references public.sales_order_stock_requirements(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, reservation_id)
    references public.stock_reservations(company_id, id),
  foreign key (company_id, reservation_line_id)
    references public.stock_reservation_lines(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, reverses_consumption_id)
    references public.production_material_consumptions(company_id, id),
  check ((consumption_kind = 'estorno')
    = (reverses_consumption_id is not null))
);
-- Um consumo se estorna uma única vez.
create unique index if not exists production_consumptions_reversal_uq
  on public.production_material_consumptions(
    company_id, reverses_consumption_id)
  where reverses_consumption_id is not null;
create index if not exists production_consumptions_order_idx
  on public.production_material_consumptions(
    company_id, production_order_id, created_at);
create index if not exists production_consumptions_allocation_idx
  on public.production_material_consumptions(
    company_id, allocation_id)
  where allocation_id is not null;
create index if not exists production_consumptions_operation_idx
  on public.production_material_consumptions(
    company_id, stock_operation_id);

create or replace function app.check_production_consumption_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
drop trigger if exists production_consumptions_immutable
  on public.production_material_consumptions;
create trigger production_consumptions_immutable
  before update or delete
  on public.production_material_consumptions
  for each row
  execute function app.check_production_consumption_immutable();

-- ------------------------------------------------- saída da ordem
-- Uma linha por conclusão (parcial ou final) e destino: boa para
-- a encomenda, boa para o estoque (excedente/manual, com entrada
-- de produto acabado), perda e perda planejada. Histórico não é
-- sobrescrito; estorno da entrada é marcado com operação inversa.
create table if not exists public.production_outputs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  production_order_id uuid not null,
  allocation_id uuid,
  demand_id uuid,
  sales_order_id uuid,
  destination text not null
    check (destination in ('encomenda','estoque','perda',
      'perda_planejada')),
  is_surplus boolean not null default false,
  qty_good numeric(18,6) not null default 0 check (qty_good >= 0),
  qty_lost numeric(18,6) not null default 0 check (qty_lost >= 0),
  commercial_unit text not null default 'un',
  stock_item_id uuid,
  stock_operation_id uuid,
  lot_code text,
  expires_at date,
  manufactured_at date,
  unit_cost numeric(18,6)
    check (unit_cost is null or unit_cost >= 0),
  status text not null default 'registrada'
    check (status in ('registrada','pendente_estoque','em_estoque',
      'estornada')),
  pending_reason text,
  reversed_by_operation_id uuid,
  reversed_at timestamptz,
  reversed_by uuid references public.profiles(id),
  reverse_reason text,
  version int not null default 1 check (version >= 1),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null,
  reason text,
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  foreign key (company_id, allocation_id)
    references public.production_order_allocations(company_id, id),
  foreign key (company_id, demand_id)
    references public.production_demands(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, reversed_by_operation_id)
    references public.stock_operations(company_id, id),
  check (qty_good + qty_lost > 0),
  check (destination <> 'estoque' or qty_good > 0),
  check (status <> 'em_estoque' or stock_operation_id is not null),
  check (status <> 'estornada'
    or (reversed_at is not null and reverse_reason is not null))
);
create index if not exists production_outputs_order_idx
  on public.production_outputs(
    company_id, production_order_id, created_at);
create index if not exists production_outputs_pending_idx
  on public.production_outputs(company_id, status)
  where status = 'pendente_estoque';

create or replace function app.check_production_output_update()
returns trigger language plpgsql as $$
begin
  if new.company_id is distinct from old.company_id
    or new.production_order_id is distinct from old.production_order_id
    or new.allocation_id is distinct from old.allocation_id
    or new.destination is distinct from old.destination
    or new.is_surplus is distinct from old.is_surplus
    or new.qty_good is distinct from old.qty_good
    or new.qty_lost is distinct from old.qty_lost
    or new.idempotency_key is distinct from old.idempotency_key
    or new.payload_hash is distinct from old.payload_hash then
    raise exception 'saida_identidade_imutavel' using errcode = '23514';
  end if;
  if old.status = 'estornada' then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if new.status is distinct from old.status
    and not (
      (old.status = 'pendente_estoque'
        and new.status in ('em_estoque','estornada'))
      or (old.status = 'em_estoque' and new.status = 'estornada')
      or (old.status = 'registrada' and new.status = 'estornada')
    ) then
    raise exception 'transicao_invalida:%->%', old.status, new.status
      using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists production_outputs_guard
  on public.production_outputs;
create trigger production_outputs_guard
  before update on public.production_outputs
  for each row execute function app.check_production_output_update();
drop trigger if exists production_outputs_no_delete
  on public.production_outputs;
create trigger production_outputs_no_delete
  before delete on public.production_outputs
  for each row
  execute function app.check_production_consumption_immutable();

-- ------------------------------------------- lista de compras da produção
-- Falta real sem dupla contagem (plano §3.4):
--   falta = max(0, pendência não reservada − disponível livre
--                  − compras em aberto utilizáveis)
-- Compra em aberto só abate se o recebimento previsto cabe na
-- data necessária; sem data, é "chegada incerta" e não esconde
-- o alerta. Converter gera rascunhos da Fase 4, nunca envia.
create table if not exists public.production_shopping_lists (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  status text not null default 'rascunho'
    check (status in ('rascunho','revisada','convertida',
      'descartada')),
  period_from date,
  period_to date,
  scope jsonb not null default '{}'::jsonb
    check (jsonb_typeof(scope) = 'object'),
  notes text,
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null,
  converted_at timestamptz,
  version int not null default 1 check (version >= 1),
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  check (period_from is null or period_to is null
    or period_to >= period_from)
);
create index if not exists production_shopping_lists_idx
  on public.production_shopping_lists(
    company_id, status, created_at desc);

create table if not exists public.production_shopping_list_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  shopping_list_id uuid not null,
  stock_item_id uuid not null,
  item_name_snapshot text not null,
  base_unit_code text not null,
  needed_date date,
  qty_pending_unreserved numeric(18,6) not null default 0
    check (qty_pending_unreserved >= 0),
  qty_available_free numeric(18,6) not null default 0
    check (qty_available_free >= 0),
  qty_on_order_usable numeric(18,6) not null default 0
    check (qty_on_order_usable >= 0),
  qty_on_order_uncertain numeric(18,6) not null default 0
    check (qty_on_order_uncertain >= 0),
  qty_shortage numeric(18,6) not null default 0
    check (qty_shortage >= 0),
  supplier_id uuid,
  supplier_name_snapshot text,
  supplier_item_id uuid,
  package_qty numeric(18,6)
    check (package_qty is null or package_qty > 0),
  package_unit_code text,
  package_price numeric(14,2)
    check (package_price is null or package_price >= 0),
  packages numeric(18,6)
    check (packages is null or packages >= 0),
  purchase_qty numeric(18,6)
    check (purchase_qty is null or purchase_qty >= 0),
  purchase_unit_code text,
  unit_price numeric(18,6)
    check (unit_price is null or unit_price >= 0),
  estimated_amount numeric(18,6)
    check (estimated_amount is null or estimated_amount >= 0),
  purchase_order_id uuid,
  origins jsonb not null default '[]'::jsonb
    check (jsonb_typeof(origins) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, shopping_list_id, stock_item_id),
  foreign key (company_id, shopping_list_id)
    references public.production_shopping_lists(company_id, id),
  foreign key (company_id, stock_item_id)
    references public.stock_items(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  foreign key (company_id, supplier_item_id)
    references public.supplier_items(company_id, id),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id)
);
create index if not exists production_shopping_items_list_idx
  on public.production_shopping_list_items(
    company_id, shopping_list_id);

create or replace function app.check_production_shopping_list_update()
returns trigger language plpgsql as $$
begin
  if new.version <> old.version + 1 then
    raise exception 'versao_desatualizada' using errcode = '23514';
  end if;
  if new.company_id is distinct from old.company_id
    or new.idempotency_key is distinct from old.idempotency_key
    or new.payload_hash is distinct from old.payload_hash then
    raise exception 'lista_identidade_imutavel' using errcode = '23514';
  end if;
  if old.status in ('convertida','descartada') then
    raise exception 'lista_encerrada' using errcode = '23514';
  end if;
  if new.status is distinct from old.status
    and not (
      (old.status = 'rascunho'
        and new.status in ('revisada','convertida','descartada'))
      or (old.status = 'revisada'
        and new.status in ('convertida','descartada'))
    ) then
    raise exception 'transicao_invalida:%->%', old.status, new.status
      using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists production_shopping_lists_guard
  on public.production_shopping_lists;
create trigger production_shopping_lists_guard
  before update on public.production_shopping_lists
  for each row
  execute function app.check_production_shopping_list_update();

-- --------------------------- pedido de compra: origem estruturada
-- A lista de compras da produção (e a reposição) não dependem só
-- de marcador em observações para não gerar rascunho duplicado.
alter table public.purchase_orders
  add column if not exists origin_type text
    check (origin_type is null or origin_type in
      ('manual','reposicao','producao_lista_compras'));
alter table public.purchase_orders
  add column if not exists origin_id uuid;
alter table public.purchase_orders
  add column if not exists idempotency_key text
    check (idempotency_key is null
      or char_length(idempotency_key) between 8 and 220);
alter table public.purchase_orders
  add column if not exists payload_hash text;
create unique index if not exists purchase_orders_idempotency_uq
  on public.purchase_orders(company_id, idempotency_key)
  where idempotency_key is not null;
create unique index if not exists purchase_orders_production_origin_uq
  on public.purchase_orders(company_id, origin_type, origin_id,
    supplier_id)
  where origin_type = 'producao_lista_compras'
    and origin_id is not null;

-- ---------------- consumo parcial de reserva (contrato de estoque)
-- Consome parcelas das linhas da reserva (FEFO calculado no
-- servidor), reduz o reservado materializado e mantém a reserva
-- ativa enquanto sobrar parcela; consumida por completo vira
-- `consumida`. A baixa física é postada na mesma transação pelo
-- chamador — falha na baixa desfaz o consumo da reserva.
create or replace function app.consume_stock_reservation_partial(
  p_payload jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_reservation uuid := (p_payload->>'reservationId')::uuid;
  v_role text;
  v_status text;
  v_line jsonb;
  v_res_line record;
  v_qty numeric;
  v_remaining numeric;
begin
  select role into v_role from public.company_members
   where company_id = v_company and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_role = 'viewer' then
    raise exception 'somente_leitura' using errcode = '42501';
  end if;
  select status into v_status from public.stock_reservations
   where company_id = v_company and id = v_reservation
   for update;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  if v_status <> 'ativa' then
    raise exception 'reserva_nao_ativa' using errcode = '23514';
  end if;
  if jsonb_array_length(coalesce(p_payload->'lines', '[]'::jsonb)) = 0 then
    raise exception 'consumo_sem_linhas' using errcode = '23514';
  end if;
  for v_line in select * from jsonb_array_elements(p_payload->'lines')
  loop
    v_qty := (v_line->>'qty')::numeric;
    if v_qty is null or v_qty <= 0 then
      raise exception 'quantidade_invalida' using errcode = '23514';
    end if;
    select * into v_res_line from public.stock_reservation_lines
     where company_id = v_company
       and reservation_id = v_reservation
       and id = (v_line->>'reservationLineId')::uuid
     for update;
    if not found then
      raise exception 'linha_reserva_nao_encontrada'
        using errcode = 'P0002';
    end if;
    if v_res_line.qty_consumed + v_qty
        > v_res_line.qty_reserved + 0.000001 then
      raise exception 'consumo_excede_reserva' using errcode = '23514';
    end if;
    update public.stock_reservation_lines
       set qty_consumed = qty_consumed + v_qty, updated_at = now()
     where company_id = v_company and id = v_res_line.id;
    update public.stock_lot_balances
       set qty_reserved = greatest(qty_reserved - v_qty, 0),
           updated_at = now()
     where company_id = v_company and lot_id = v_res_line.lot_id;
    update public.stock_item_balances
       set qty_reserved = greatest(qty_reserved - v_qty, 0),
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
          coalesce(p_payload->'auditSummary', '{}'::jsonb));
  return jsonb_build_object('reservationId', v_reservation,
                            'status', v_status,
                            'remaining', v_remaining);
end $$;

-- Estorno do consumo parcial: devolve a parcela à reserva (volta
-- a ativa se estava consumida) e ao reservado materializado. A
-- operação inversa do livro-razão é postada na mesma transação.
create or replace function app.restore_stock_reservation_consumption(
  p_payload jsonb)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_company uuid := (p_payload->>'companyId')::uuid;
  v_reservation uuid := (p_payload->>'reservationId')::uuid;
  v_role text;
  v_status text;
  v_line jsonb;
  v_res_line record;
  v_qty numeric;
begin
  select role into v_role from public.company_members
   where company_id = v_company and user_id = v_actor;
  if v_role is null then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if v_role not in ('owner','admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  select status into v_status from public.stock_reservations
   where company_id = v_company and id = v_reservation
   for update;
  if not found then
    raise exception 'nao_encontrado' using errcode = 'P0002';
  end if;
  if v_status not in ('ativa','consumida') then
    raise exception 'reserva_nao_restauravel' using errcode = '23514';
  end if;
  for v_line in select * from jsonb_array_elements(p_payload->'lines')
  loop
    v_qty := (v_line->>'qty')::numeric;
    if v_qty is null or v_qty <= 0 then
      raise exception 'quantidade_invalida' using errcode = '23514';
    end if;
    select * into v_res_line from public.stock_reservation_lines
     where company_id = v_company
       and reservation_id = v_reservation
       and id = (v_line->>'reservationLineId')::uuid
     for update;
    if not found then
      raise exception 'linha_reserva_nao_encontrada'
        using errcode = 'P0002';
    end if;
    if v_qty > v_res_line.qty_consumed + 0.000001 then
      raise exception 'estorno_excede_consumido' using errcode = '23514';
    end if;
    update public.stock_reservation_lines
       set qty_consumed = qty_consumed - v_qty, updated_at = now()
     where company_id = v_company and id = v_res_line.id;
    update public.stock_lot_balances
       set qty_reserved = qty_reserved + v_qty, updated_at = now()
     where company_id = v_company and lot_id = v_res_line.lot_id;
    insert into public.stock_item_balances(
      company_id, stock_item_id, location_id, qty_on_hand,
      qty_reserved, average_unit_cost, total_value, updated_at)
    values (v_company, v_res_line.stock_item_id,
      v_res_line.location_id, 0, v_qty, 0, 0, now())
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
  values (v_company, v_actor, 'restore_stock_reservation_consumption',
          'stock_reservations', v_reservation,
          coalesce(p_payload->'auditSummary', '{}'::jsonb));
  return jsonb_build_object('reservationId', v_reservation,
                            'status', v_status);
end $$;

revoke all on function
  app.consume_stock_reservation_partial(jsonb) from public;
revoke all on function
  app.restore_stock_reservation_consumption(jsonb) from public;
grant execute on function
  app.consume_stock_reservation_partial(jsonb) to authenticated;
grant execute on function
  app.restore_stock_reservation_consumption(jsonb) to authenticated;

-- ---------------------------------------------------------------- RLS
-- Matriz do plano §2.4 no recorte da etapa 3: ler = qualquer
-- membro; gerar lista de compras/rascunhos, produção manual e
-- concluir com material suficiente = owner/admin/member;
-- concluir com falta e estornar consumo/saída = owner/admin
-- (regra no servidor + função de restauração); viewer não
-- escreve; consumo/saída/histórico não se excluem.
do $$ declare t text; begin
  foreach t in array array[
    'production_material_requirements',
    'production_material_consumptions','production_outputs',
    'production_shopping_lists',
    'production_shopping_list_items'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format(
      'create policy %I_insert on public.%I for insert to authenticated '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member'']))', t, t);
  end loop;
  foreach t in array array[
    'production_material_requirements','production_outputs',
    'production_shopping_lists',
    'production_shopping_list_items'] loop
    execute format('grant select, insert, update on public.%I '
      'to authenticated', t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format(
      'create policy %I_update on public.%I for update to authenticated '
      'using (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member''])) '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'',''member'']))', t, t);
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;
-- Consumo é imutável: sem update/delete para a aplicação.
grant select, insert on public.production_material_consumptions
  to authenticated;
-- Necessidade consolidada é snapshot operacional: linha que saiu
-- da ordem (desagrupar) pode ser removida na atualização.
grant delete on public.production_material_requirements
  to authenticated;
drop policy if exists production_material_requirements_delete
  on public.production_material_requirements;
create policy production_material_requirements_delete
  on public.production_material_requirements
  for delete to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']));
