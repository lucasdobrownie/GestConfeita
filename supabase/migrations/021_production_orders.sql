-- GestConfeita Fase 6 · etapa 2 — ordens, agrupamento, agenda e
-- checklist executável (plano fase6 §2.1, §2.2, §2.4, §3.2–§3.6,
-- §4 etapa 2, §4.1).
--
-- Escopo desta etapa: ordem de produção (fornada executável),
-- alocações ordem↔demanda/encomenda e etapas/checklist copiadas
-- como snapshot do modelo aplicável ou das seções da ficha.
-- Item personalizado/sem ficha vira tarefa manual com checklist
-- genérico — nenhum ingrediente é inventado.
--
-- NÃO nascem aqui materiais por ordem, consumo/baixa parcial da
-- reserva, lista de compras, entrada de produto acabado (etapa 3)
-- nem perdas/retrabalho completos, notificações ou fechamento
-- (etapa 4). Quantidade perdida e destino do excedente são só o
-- contrato mínimo registrado na ordem/alocação: excedente destinado
-- ao estoque fica explícito e pendente da etapa 3, sem movimentar
-- estoque. A reserva continua pertencendo à encomenda (Fase 5),
-- sem segunda reserva e sem baixa nova nesta etapa; o `pronto` da
-- encomenda continua baixando os insumos reservados como antes,
-- agora atrás do gate de demandas concluídas.
--
-- Convenções das fases anteriores: uuid, company_id em tudo, FKs
-- compostas (company_id, id), RLS por papel, auditoria em
-- audit_logs, versão otimista e histórico imutável.

-- ------------------------------------------------------- numeração
create table if not exists public.production_order_counters (
  company_id uuid not null
    references public.companies(id) on delete cascade,
  year int not null check (year between 2000 and 2100),
  next_number int not null default 1 check (next_number >= 1),
  primary key (company_id, year)
);

-- ---------------------------------------------------------- ordens
-- Lote executável: atende uma demanda, várias demandas iguais
-- agrupadas (mesma grouping_key estrita da etapa 1) ou uma fornada
-- da divisão de uma demanda grande. Lote da receita é exato por
-- padrão; arredondar para o incremento configurado gera excedente
-- explícito com destino registrado (nunca silencioso).
create table if not exists public.production_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  order_number int not null check (order_number > 0),
  order_year int not null check (order_year between 2000 and 2100),
  -- manual_estoque/retrabalho são contratos das etapas 3–4; a
  -- etapa 2 só cria encomenda/agrupada.
  kind text not null default 'encomenda'
    check (kind in ('encomenda','agrupada','manual_estoque',
      'retrabalho')),
  mode text not null
    check (mode in ('insumos','manual_sem_ficha','sem_controle')),
  status text not null default 'planejada'
    check (status in ('planejada','aguardando_material',
      'pronta_para_iniciar','em_andamento','pausada','bloqueada',
      'concluida','cancelada')),
  -- Snapshots predominantes (catálogo pode mudar depois).
  name_snapshot text not null
    check (char_length(trim(name_snapshot)) > 0),
  variant_name_snapshot text,
  flavor_name_snapshot text,
  size_label_snapshot text,
  description_snapshot text,
  customization_snapshot text,
  notes_snapshot text,
  product_id uuid,
  product_variant_id uuid,
  flavor_id uuid,
  recipe_id uuid,
  recipe_version_id uuid,
  grouping_key text,
  commercial_unit text not null default 'un'
    check (char_length(trim(commercial_unit)) between 1 and 20),
  -- Quantidades comerciais: planejado = alocado às demandas +
  -- excedente explícito do arredondamento de fornada.
  qty_allocated_total numeric(18,6) not null
    check (qty_allocated_total > 0),
  qty_planned numeric(18,6) not null check (qty_planned > 0),
  surplus_qty numeric(18,6) not null default 0
    check (surplus_qty >= 0),
  surplus_destination text not null default 'nao_gerar'
    check (surplus_destination in
      ('nao_gerar','estoque','perda_planejada')),
  -- Contrato mínimo da etapa 3: excedente p/ estoque é registrado,
  -- mas a entrada em produto acabado ainda não acontece.
  surplus_status text not null default 'nenhum'
    check (surplus_status in ('nenhum','pendente_etapa3',
      'perda_planejada_registrada')),
  qty_completed_good numeric(18,6) not null default 0
    check (qty_completed_good >= 0),
  surplus_qty_good numeric(18,6) not null default 0
    check (surplus_qty_good >= 0),
  -- Contrato mínimo de perda (etapa 4 completa): só a quantidade
  -- informada na conclusão, sem ocorrência nem consumo extra.
  qty_lost numeric(18,6) not null default 0 check (qty_lost >= 0),
  -- Lotes da receita: exato × planejado (incremento configurado).
  exact_recipe_batches numeric(18,6)
    check (exact_recipe_batches is null
      or exact_recipe_batches > 0),
  planned_recipe_batches numeric(18,6)
    check (planned_recipe_batches is null
      or planned_recipe_batches > 0),
  batch_increment text not null default 'exato'
    check (batch_increment in ('exato','0.25','0.5','1')),
  -- Divisão em fornadas: índice/total dentro da criação dividida.
  batch_index int not null default 1 check (batch_index >= 1),
  batch_total int not null default 1 check (batch_total >= 1),
  planned_date date,
  planned_start_time time,
  planned_end_time time,
  due_at timestamptz,
  priority_score int not null default 10,
  manual_priority_adjustment int not null default 0
    check (manual_priority_adjustment between -100 and 100),
  priority_effective int generated always as
    (priority_score + manual_priority_adjustment) stored,
  assignee_user_id uuid,
  checklist_template_id uuid,
  checklist_source text not null default 'nenhum'
    check (checklist_source in ('modelo','secoes_ficha',
      'manual_generico','nenhum')),
  require_checklist boolean not null default true,
  estimated_active_minutes int
    check (estimated_active_minutes is null
      or estimated_active_minutes >= 0),
  estimated_passive_minutes int
    check (estimated_passive_minutes is null
      or estimated_passive_minutes >= 0),
  warnings text[] not null default '{}',
  block_reason text,
  cancel_reason text,
  started_at timestamptz,
  -- Demanda de backfill já em produção: a ordem nasce em andamento
  -- com início desconhecido, sem horário inventado.
  started_unknown boolean not null default false,
  paused_at timestamptz,
  paused_seconds int not null default 0 check (paused_seconds >= 0),
  completed_at timestamptz,
  completed_by uuid references public.profiles(id),
  cancelled_at timestamptz,
  duration_seconds int
    check (duration_seconds is null or duration_seconds >= 0),
  parent_order_id uuid,
  -- Idempotência da criação: creation_key agrupa as fornadas de
  -- uma criação dividida; idempotency_key é única por ordem.
  creation_key text not null
    check (char_length(creation_key) between 8 and 200),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null,
  version int not null default 1 check (version >= 1),
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, order_year, order_number),
  unique (company_id, idempotency_key),
  foreign key (company_id, product_id)
    references public.products(company_id, id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id),
  foreign key (company_id, flavor_id)
    references public.flavors(company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id),
  foreign key (company_id, assignee_user_id)
    references public.company_members(company_id, user_id),
  foreign key (company_id, checklist_template_id)
    references public.production_checklist_templates(company_id, id),
  foreign key (company_id, parent_order_id)
    references public.production_orders(company_id, id),
  check (batch_index <= batch_total),
  check (qty_planned = qty_allocated_total + surplus_qty),
  check (surplus_qty = 0 or surplus_destination <> 'nao_gerar'),
  check (qty_completed_good + qty_lost <= qty_planned),
  check (surplus_qty_good <= surplus_qty),
  check (planned_recipe_batches is null
    or exact_recipe_batches is null
    or planned_recipe_batches + 0.000001 >= exact_recipe_batches),
  check (mode <> 'insumos'
    or (recipe_id is not null and recipe_version_id is not null
      and exact_recipe_batches is not null
      and planned_recipe_batches is not null)),
  check (planned_start_time is null or planned_end_time is null
    or planned_end_time > planned_start_time),
  check (status <> 'concluida' or completed_at is not null),
  check (status <> 'cancelada' or cancelled_at is not null),
  check (status <> 'pausada' or paused_at is not null)
);
create index if not exists production_orders_agenda_idx
  on public.production_orders(
    company_id, planned_date, status, priority_effective desc);
create index if not exists production_orders_assignee_idx
  on public.production_orders(company_id, assignee_user_id, planned_date)
  where assignee_user_id is not null;
create index if not exists production_orders_creation_idx
  on public.production_orders(company_id, creation_key);
create index if not exists production_orders_grouping_idx
  on public.production_orders(company_id, grouping_key)
  where grouping_key is not null;

-- ------------------------------------------------------- alocações
-- Quanto da ordem pertence a cada demanda/encomenda. Agrupar não
-- mistura reservas: cada alocação continua ligada à sua encomenda
-- (a reserva segue dela, sem segunda reserva nesta etapa).
create table if not exists public.production_order_allocations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  production_order_id uuid not null,
  demand_id uuid not null,
  sales_order_id uuid,
  sales_order_item_id uuid,
  qty_allocated numeric(18,6) not null check (qty_allocated > 0),
  recipe_batches_allocated numeric(18,6)
    check (recipe_batches_allocated is null
      or recipe_batches_allocated > 0),
  qty_completed_good numeric(18,6) not null default 0
    check (qty_completed_good >= 0),
  qty_lost numeric(18,6) not null default 0 check (qty_lost >= 0),
  status text not null default 'planejada'
    check (status in ('planejada','em_producao','concluida',
      'cancelada','substituida')),
  cancel_reason text,
  version int not null default 1 check (version >= 1),
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  foreign key (company_id, demand_id)
    references public.production_demands(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_item_id)
    references public.sales_order_items(company_id, id),
  check (qty_completed_good + qty_lost <= qty_allocated),
  -- Concluída = totalmente contabilizada (boa + perdida); perda
  -- libera a parcela da demanda para nova fornada complementar.
  check (status <> 'concluida'
    or qty_completed_good + qty_lost >= qty_allocated)
);
-- Uma alocação vigente por demanda dentro da mesma ordem.
create unique index if not exists production_allocations_order_demand_uq
  on public.production_order_allocations(
    company_id, production_order_id, demand_id)
  where status in ('planejada','em_producao','concluida');
create index if not exists production_allocations_demand_idx
  on public.production_order_allocations(company_id, demand_id, status);
create index if not exists production_allocations_order_idx
  on public.production_order_allocations(
    company_id, production_order_id, status);
create index if not exists production_allocations_sales_idx
  on public.production_order_allocations(company_id, sales_order_id)
  where sales_order_id is not null;

-- ---------------------------------------------------------- etapas
-- Checklist executável da ordem: snapshot do modelo ou das seções
-- da ficha congelada (alterar o modelo depois não muda a ordem).
create table if not exists public.production_steps (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  production_order_id uuid not null,
  template_step_id uuid,
  recipe_section_id uuid,
  title text not null check (char_length(trim(title)) > 0),
  instruction text,
  step_kind text not null default 'outro'
    check (step_kind in ('separacao','preparo','forno','descanso',
      'montagem','finalizacao','embalagem','conferencia','outro')),
  is_required boolean not null default true,
  sort_order int not null default 0,
  assignee_user_id uuid,
  status text not null default 'pendente'
    check (status in ('pendente','em_andamento','pausada',
      'concluida','ignorada','bloqueada')),
  estimated_active_minutes int
    check (estimated_active_minutes is null
      or estimated_active_minutes >= 0),
  estimated_passive_minutes int
    check (estimated_passive_minutes is null
      or estimated_passive_minutes >= 0),
  started_at timestamptz,
  paused_at timestamptz,
  paused_seconds int not null default 0 check (paused_seconds >= 0),
  completed_at timestamptz,
  completed_by uuid references public.profiles(id),
  ignored_by uuid references public.profiles(id),
  ignore_reason text,
  block_reason text,
  notes text,
  duration_seconds int
    check (duration_seconds is null or duration_seconds >= 0),
  version int not null default 1 check (version >= 1),
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, production_order_id, sort_order),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  -- Editar o modelo depois não apaga a etapa copiada na ordem:
  -- o vínculo com o passo do modelo vira null, o snapshot fica.
  foreign key (company_id, template_step_id)
    references public.production_checklist_template_steps(
      company_id, id) on delete set null (template_step_id),
  foreign key (company_id, assignee_user_id)
    references public.company_members(company_id, user_id),
  check (status <> 'concluida' or completed_at is not null),
  check (status <> 'ignorada' or ignore_reason is not null),
  check (status <> 'pausada' or paused_at is not null)
);
create index if not exists production_steps_order_idx
  on public.production_steps(
    company_id, production_order_id, sort_order);

-- --------------------------------------------- eventos ganham ordem
-- Histórico da etapa 1 era só da demanda; agora o evento também
-- aponta para a ordem (e a etapa), e evento de ordem sem demanda
-- específica é permitido.
alter table public.production_events
  alter column demand_id drop not null;
alter table public.production_events
  add column if not exists production_order_id uuid;
alter table public.production_events
  add column if not exists production_step_id uuid;
do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'production_events_order_fk') then
    alter table public.production_events
      add constraint production_events_order_fk
      foreign key (company_id, production_order_id)
      references public.production_orders(company_id, id);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'production_events_step_fk') then
    alter table public.production_events
      add constraint production_events_step_fk
      foreign key (company_id, production_step_id)
      references public.production_steps(company_id, id);
  end if;
end $$;
alter table public.production_events
  drop constraint if exists production_events_event_type_check;
alter table public.production_events
  add constraint production_events_event_type_check
  check (event_type in ('gerada','planejada','reagendada','agrupada',
    'desagrupada','responsavel_alterado','iniciada','pausada',
    'retomada','etapa_iniciada','etapa_pausada','etapa_concluida',
    'etapa_ignorada','etapa_bloqueada','etapa_desbloqueada',
    'bloqueada','desbloqueada','material_consumido',
    'perda_registrada','retrabalho_criado','conclusao_parcial',
    'concluida','cancelada','substituida','prioridade_alterada',
    'sincronizada'));
create unique index if not exists production_events_order_idempotency_uq
  on public.production_events(
    company_id, production_order_id, idempotency_key)
  where idempotency_key is not null
    and production_order_id is not null;
create index if not exists production_events_order_idx
  on public.production_events(
    company_id, production_order_id, created_at)
  where production_order_id is not null;

-- ------------------------------------------------------------- guardas
create or replace function app.check_production_order_update()
returns trigger language plpgsql as $$
declare
  allowed boolean;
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
  if old.status in ('concluida','cancelada') then
    raise exception 'ordem_encerrada' using errcode = '23514';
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
drop trigger if exists production_orders_guard
  on public.production_orders;
create trigger production_orders_guard
  before update on public.production_orders
  for each row execute function app.check_production_order_update();

create or replace function app.check_production_allocation()
returns trigger language plpgsql as $$
declare
  demand_row record;
  allocated_total numeric;
  allowed boolean;
begin
  if tg_op = 'UPDATE' then
    if new.version <> old.version + 1 then
      raise exception 'versao_desatualizada' using errcode = '23514';
    end if;
    if new.company_id is distinct from old.company_id
      or new.production_order_id is distinct from old.production_order_id
      or new.demand_id is distinct from old.demand_id
      or new.qty_allocated is distinct from old.qty_allocated then
      raise exception 'alocacao_identidade_imutavel'
        using errcode = '23514';
    end if;
    if old.status in ('concluida','cancelada','substituida') then
      raise exception 'alocacao_encerrada' using errcode = '23514';
    end if;
    if new.status is distinct from old.status then
      allowed := case old.status
        when 'planejada' then new.status in ('em_producao',
          'concluida','cancelada','substituida')
        when 'em_producao' then new.status in ('concluida',
          'cancelada')
        else false end;
      if not allowed then
        raise exception 'transicao_invalida:%->%',
          old.status, new.status using errcode = '23514';
      end if;
    end if;
    return new;
  end if;
  -- Insert: demanda vigente/aberta da mesma empresa e soma das
  -- alocações vigentes nunca passa da quantidade da demanda
  -- (excedente de fornada mora fora da alocação da encomenda).
  select * into demand_row from public.production_demands
   where company_id = new.company_id and id = new.demand_id;
  if not found or not demand_row.is_current
    or demand_row.status in ('concluida','cancelada','substituida') then
    raise exception 'demanda_nao_alocavel' using errcode = '23514';
  end if;
  select coalesce(sum(qty_allocated - qty_lost), 0)
    into allocated_total
    from public.production_order_allocations
   where company_id = new.company_id and demand_id = new.demand_id
     and status in ('planejada','em_producao','concluida');
  if allocated_total + new.qty_allocated
      > demand_row.qty_required + 0.000001 then
    raise exception 'alocacao_excede_demanda' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists production_allocations_guard
  on public.production_order_allocations;
create trigger production_allocations_guard
  before insert or update on public.production_order_allocations
  for each row execute function app.check_production_allocation();

create or replace function app.check_production_step_update()
returns trigger language plpgsql as $$
declare
  allowed boolean;
begin
  -- Editar o modelo apaga o passo dele e o FK anula o vínculo na
  -- etapa copiada: só essa coluna muda, sem bump de versão.
  if new.version = old.version
    and old.template_step_id is not null
    and new.template_step_id is null
    and (to_jsonb(new) - 'template_step_id' - 'updated_at')
      = (to_jsonb(old) - 'template_step_id' - 'updated_at') then
    return new;
  end if;
  if new.version <> old.version + 1 then
    raise exception 'versao_desatualizada' using errcode = '23514';
  end if;
  if new.company_id is distinct from old.company_id
    or new.production_order_id is distinct from old.production_order_id
    or new.title is distinct from old.title
    or new.sort_order is distinct from old.sort_order
    or new.is_required is distinct from old.is_required then
    raise exception 'etapa_identidade_imutavel' using errcode = '23514';
  end if;
  if old.status in ('concluida','ignorada') then
    raise exception 'etapa_encerrada' using errcode = '23514';
  end if;
  if new.status is distinct from old.status then
    allowed := case old.status
      when 'pendente' then new.status in ('em_andamento','concluida',
        'ignorada','bloqueada')
      when 'em_andamento' then new.status in ('pausada','concluida',
        'ignorada','bloqueada')
      when 'pausada' then new.status in ('em_andamento','concluida',
        'ignorada','bloqueada')
      when 'bloqueada' then new.status in ('pendente','em_andamento',
        'ignorada')
      else false end;
    if not allowed then
      raise exception 'transicao_invalida:%->%', old.status, new.status
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists production_steps_guard
  on public.production_steps;
create trigger production_steps_guard
  before update on public.production_steps
  for each row execute function app.check_production_step_update();

-- ---------------------------------------------------------------- RLS
-- Matriz do plano §2.4 no recorte da etapa 2: ler = qualquer
-- membro; agrupar/reagendar/atribuir/executar checklist/concluir
-- com checklist completo = owner/admin/member; ignorar etapa
-- obrigatória, concluir com falta e cancelar ordem iniciada são
-- owner/admin (regra no servidor, registrada em evento); viewer
-- não escreve; histórico/ordem/alocação/etapa não se excluem.
do $$ declare t text; begin
  foreach t in array array[
    'production_order_counters','production_orders',
    'production_order_allocations','production_steps'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('grant select, insert, update on public.%I '
      'to authenticated', t);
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
  end loop;
  foreach t in array array[
    'production_orders','production_order_allocations',
    'production_steps'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;
