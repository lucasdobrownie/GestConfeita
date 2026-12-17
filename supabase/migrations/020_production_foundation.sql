-- GestConfeita Fase 6 · etapa 1 — base, configurações e geração de demandas
-- (plano fase6 §2.2, §2.4, §3.1, §3.2, §4 etapa 1, §4.3).
--
-- Escopo desta etapa: configurações/calendário/capacidade, modelos de
-- checklist (apenas cadastro; a cópia para a ordem é da etapa 2),
-- demandas de produção derivadas de itens de encomenda confirmada e
-- histórico imutável da demanda. NÃO nascem aqui ordens, alocações,
-- etapas executáveis, materiais, compras, perdas ou notificações
-- (etapas 2–4) e nenhum efeito novo em estoque: a reserva continua
-- pertencendo à encomenda (Fase 5), sem segunda reserva.
--
-- Convenções das fases anteriores: uuid, company_id em tudo, FKs
-- compostas (company_id, id), RLS por papel, auditoria em audit_logs.
-- Fuso de referência é o de company_sales_settings (sem segunda fonte
-- de verdade). Capacidade diária nasce NÃO configurada (null): o
-- sistema não inventa capacidade real da empresa.

-- ------------------------------------------------ configurações
create table if not exists public.company_production_settings (
  company_id uuid primary key
    references public.companies(id) on delete cascade,
  -- Dias ISO da semana (1=segunda … 7=domingo).
  working_days int[] not null default array[1,2,3,4,5]
    check (cardinality(working_days) between 1 and 7
      and working_days <@ array[1,2,3,4,5,6,7]),
  -- Minutos ativos por dia; null = capacidade ainda não configurada.
  daily_capacity_minutes int
    check (daily_capacity_minutes is null
      or daily_capacity_minutes between 1 and 10080),
  default_start_time time,
  default_end_time time,
  -- Antecedência padrão de produção em relação à entrega/retirada.
  lead_time_hours int not null default 24
    check (lead_time_hours between 0 and 720),
  generation_horizon_days int not null default 30
    check (generation_horizon_days between 1 and 365),
  grouping_window_days int not null default 1
    check (grouping_window_days between 0 and 30),
  -- Agrupamento automático é sugestão por padrão (plano §3.3); a
  -- execução do agrupamento é da etapa 2.
  grouping_mode text not null default 'sugestao'
    check (grouping_mode in ('sugestao','automatico','manual')),
  batch_increment text not null default 'exato'
    check (batch_increment in ('exato','0.25','0.5','1')),
  surplus_destination text not null default 'nao_gerar'
    check (surplus_destination in
      ('nao_gerar','estoque','perda_planejada')),
  delivery_buffer_minutes int not null default 60
    check (delivery_buffer_minutes between 0 and 10080),
  require_checklist boolean not null default true,
  -- Concluir com falta de material: só owner/admin com motivo
  -- (política registrada aqui; execução é das etapas 2–3).
  shortage_completion_admin_only boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  check (default_start_time is null or default_end_time is null
    or default_end_time > default_start_time)
);

-- --------------------------------------- exceções de calendário
create table if not exists public.production_capacity_days (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  capacity_date date not null,
  is_open boolean not null default true,
  capacity_minutes int
    check (capacity_minutes is null
      or capacity_minutes between 0 and 10080),
  start_time time,
  end_time time,
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  unique (company_id, id),
  unique (company_id, capacity_date),
  check (start_time is null or end_time is null or end_time > start_time),
  check (is_open or coalesce(capacity_minutes, 0) = 0)
);
create index if not exists production_capacity_days_idx
  on public.production_capacity_days(company_id, capacity_date);

-- ------------------------------------- capacidade por membro (opcional)
-- Responsável é membro da empresa; não é cadastro trabalhista.
create table if not exists public.production_member_capacity (
  company_id uuid not null,
  user_id uuid not null,
  daily_capacity_minutes int
    check (daily_capacity_minutes is null
      or daily_capacity_minutes between 1 and 1440),
  working_days int[]
    check (working_days is null
      or (cardinality(working_days) between 1 and 7
        and working_days <@ array[1,2,3,4,5,6,7])),
  is_active boolean not null default true,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  primary key (company_id, user_id),
  foreign key (company_id, user_id)
    references public.company_members(company_id, user_id)
    on delete cascade
);

-- ------------------------------------------ modelos de checklist
-- Cadastro reutilizável; na etapa 2 as etapas serão copiadas como
-- snapshot para a ordem (alterar o modelo não muda ordem planejada).
create table if not exists public.production_checklist_templates (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) > 0),
  product_category_id uuid,
  recipe_id uuid,
  is_active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, product_category_id)
    references public.categories(company_id, id),
  foreign key (company_id, recipe_id)
    references public.recipes(company_id, id)
);
create unique index if not exists production_checklist_templates_name_uq
  on public.production_checklist_templates(company_id, lower(name))
  where deleted_at is null;
create index if not exists production_checklist_templates_idx
  on public.production_checklist_templates(company_id, sort_order, name)
  where deleted_at is null;

create table if not exists public.production_checklist_template_steps (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  template_id uuid not null,
  title text not null check (char_length(trim(title)) > 0),
  instruction text,
  step_kind text not null default 'outro'
    check (step_kind in ('separacao','preparo','forno','descanso',
      'montagem','finalizacao','embalagem','conferencia','outro')),
  is_required boolean not null default true,
  estimated_active_minutes int not null default 0
    check (estimated_active_minutes between 0 and 100000),
  estimated_passive_minutes int not null default 0
    check (estimated_passive_minutes between 0 and 100000),
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, template_id, sort_order),
  foreign key (company_id, template_id)
    references public.production_checklist_templates(company_id, id)
    on delete cascade
);
create index if not exists production_checklist_steps_idx
  on public.production_checklist_template_steps(
    company_id, template_id, sort_order);

-- ------------------------------------------------------ demandas
-- Obrigação de produzir a quantidade comercial de um item. Nasce da
-- confirmação da encomenda (mesma transação), uma única vez por
-- item/revisão; retry de confirmação/pagamento/edição/sincronização
-- reconcilia sem duplicar. Item personalizado/sem ficha gera demanda
-- manual — nunca ingredientes inventados. Revenda e produto acabado
-- em estoque não geram demanda (fluxo da Fase 5).
create table if not exists public.production_demands (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  origin text not null default 'encomenda'
    check (origin in ('encomenda','manual_estoque','retrabalho')),
  sales_order_id uuid,
  sales_order_item_id uuid,
  parent_sales_order_item_id uuid,
  demand_revision int not null default 1 check (demand_revision >= 1),
  -- Chave de geração idempotente (encomenda: item + revisão).
  generation_key text not null
    check (char_length(generation_key) between 8 and 200),
  -- Impressão do conteúdo do item: mudou o conteúdo (não só a data),
  -- a demanda vigente é substituída por revisão nova, com histórico.
  source_fingerprint text,
  is_current boolean not null default true,
  superseded_by_id uuid,
  item_kind text
    check (item_kind is null
      or item_kind in ('catalogo','personalizado','adicional')),
  mode text not null
    check (mode in ('insumos','manual_sem_ficha','sem_controle',
      'produto_acabado','revenda')),
  status text not null default 'pendente'
    check (status in ('pendente','planejada','em_producao',
      'parcialmente_concluida','concluida','bloqueada','cancelada',
      'substituida')),
  -- Snapshots do item (catálogo pode mudar depois).
  product_id uuid,
  product_variant_id uuid,
  flavor_id uuid,
  recipe_id uuid,
  recipe_version_id uuid,
  name_snapshot text not null
    check (char_length(trim(name_snapshot)) > 0),
  variant_name_snapshot text,
  flavor_name_snapshot text,
  size_label_snapshot text,
  description_snapshot text,
  customization_snapshot text,
  notes_snapshot text,
  commercial_unit text not null default 'un'
    check (char_length(trim(commercial_unit)) between 1 and 20),
  qty_required numeric(18,6) not null check (qty_required > 0),
  qty_allocated numeric(18,6) not null default 0
    check (qty_allocated >= 0),
  qty_completed_good numeric(18,6) not null default 0
    check (qty_completed_good >= 0),
  qty_lost numeric(18,6) not null default 0 check (qty_lost >= 0),
  qty_cancelled numeric(18,6) not null default 0
    check (qty_cancelled >= 0),
  recipe_scale_factor numeric(14,4)
    check (recipe_scale_factor is null or recipe_scale_factor > 0),
  recipe_yield_qty numeric(14,4)
    check (recipe_yield_qty is null or recipe_yield_qty > 0),
  variant_yield_qty numeric(14,4)
    check (variant_yield_qty is null or variant_yield_qty > 0),
  -- Lotes exatos da ficha (escala aplicada uma única vez); null em
  -- demanda manual/sem ficha — nunca arredondado em silêncio.
  recipe_batches numeric(18,6)
    check (recipe_batches is null or recipe_batches > 0),
  -- Estimativas rotuladas (null = desconhecido, não zero fingido).
  estimated_active_minutes int
    check (estimated_active_minutes is null
      or estimated_active_minutes >= 0),
  estimated_passive_minutes int
    check (estimated_passive_minutes is null
      or estimated_passive_minutes >= 0),
  -- Contrato para o agrupamento da etapa 2: só demanda de ficha sem
  -- personalização tem chave; personalizado nunca agrupa sozinho.
  grouping_key text,
  due_at timestamptz,
  planned_date date,
  priority_score int not null default 10,
  manual_priority_adjustment int not null default 0
    check (manual_priority_adjustment between -100 and 100),
  priority_effective int generated always as
    (priority_score + manual_priority_adjustment) stored,
  warnings text[] not null default '{}',
  block_reason text,
  cancel_reason text,
  started_at timestamptz,
  -- Backfill de encomenda já em produção: início desconhecido é
  -- registrado como migração, sem inventar horário.
  started_unknown boolean not null default false,
  completed_at timestamptz,
  cancelled_at timestamptz,
  version int not null default 1 check (version >= 1),
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, generation_key),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_item_id)
    references public.sales_order_items(company_id, id),
  foreign key (company_id, parent_sales_order_item_id)
    references public.sales_order_items(company_id, id),
  foreign key (company_id, superseded_by_id)
    references public.production_demands(company_id, id),
  foreign key (company_id, product_id)
    references public.products(company_id, id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id),
  foreign key (company_id, flavor_id)
    references public.flavors(company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id),
  check (origin <> 'encomenda'
    or (sales_order_id is not null
      and sales_order_item_id is not null)),
  check (origin <> 'manual_estoque' or sales_order_item_id is null),
  check (qty_allocated <= qty_required),
  check (qty_completed_good <= qty_required),
  check (mode <> 'insumos'
    or (recipe_id is not null and recipe_version_id is not null
      and recipe_batches is not null)),
  check (status <> 'cancelada' or cancelled_at is not null),
  check (status <> 'concluida' or completed_at is not null),
  check (not is_current
    or status not in ('cancelada','substituida'))
);
create unique index if not exists production_demands_item_revision_uq
  on public.production_demands(
    company_id, sales_order_item_id, demand_revision)
  where sales_order_item_id is not null;
-- Uma única demanda vigente por item de encomenda.
create unique index if not exists production_demands_current_item_uq
  on public.production_demands(company_id, sales_order_item_id)
  where is_current and sales_order_item_id is not null;
create index if not exists production_demands_queue_idx
  on public.production_demands(
    company_id, status, planned_date, priority_effective desc)
  where is_current;
create index if not exists production_demands_order_idx
  on public.production_demands(company_id, sales_order_id)
  where sales_order_id is not null;
create index if not exists production_demands_due_idx
  on public.production_demands(company_id, due_at)
  where is_current and due_at is not null;

-- ------------------------------------------- histórico da demanda
-- Imutável: correção é evento novo. Na etapa 2 ganha o vínculo com a
-- ordem de produção (production_order_id) por migração própria.
create table if not exists public.production_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  demand_id uuid not null,
  event_type text not null
    check (event_type in ('gerada','planejada','reagendada','agrupada',
      'desagrupada','responsavel_alterado','iniciada','pausada',
      'retomada','etapa_concluida','bloqueada','desbloqueada',
      'material_consumido','perda_registrada','retrabalho_criado',
      'concluida','cancelada','substituida','prioridade_alterada',
      'sincronizada')),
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
  foreign key (company_id, demand_id)
    references public.production_demands(company_id, id)
);
create unique index if not exists production_events_idempotency_uq
  on public.production_events(company_id, demand_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists production_events_demand_idx
  on public.production_events(company_id, demand_id, created_at);

-- ------------------------------------------------------------- guardas
-- Identidade da demanda é imutável, versão otimista é obrigatória,
-- transição inválida e reescrita de demanda terminal/não vigente não
-- entram nem por SQL direto sob RLS.
create or replace function app.check_production_demand_update()
returns trigger language plpgsql as $$
declare
  allowed boolean;
begin
  if new.version <> old.version + 1 then
    raise exception 'versao_desatualizada' using errcode = '23514';
  end if;
  if new.company_id is distinct from old.company_id
    or new.origin is distinct from old.origin
    or new.sales_order_id is distinct from old.sales_order_id
    or new.sales_order_item_id is distinct from old.sales_order_item_id
    or new.demand_revision is distinct from old.demand_revision
    or new.generation_key is distinct from old.generation_key then
    raise exception 'demanda_identidade_imutavel' using errcode = '23514';
  end if;
  if old.status in ('concluida','cancelada','substituida') then
    raise exception 'demanda_encerrada' using errcode = '23514';
  end if;
  -- Demanda não vigente é histórico; a única escrita permitida é
  -- ativar a revisão recém-criada na substituição (nasce não
  -- vigente para não violar a unicidade da vigente por item).
  if not old.is_current
    and not (new.is_current
      and old.status in ('pendente','planejada','em_producao',
        'parcialmente_concluida','bloqueada')) then
    raise exception 'demanda_encerrada' using errcode = '23514';
  end if;
  if new.status is distinct from old.status then
    allowed := case old.status
      when 'pendente' then new.status in ('planejada','em_producao',
        'bloqueada','cancelada','substituida','concluida')
      when 'planejada' then new.status in ('pendente','em_producao',
        'bloqueada','cancelada','substituida','concluida')
      when 'bloqueada' then new.status in ('pendente','planejada',
        'em_producao','cancelada','substituida','concluida')
      when 'em_producao' then new.status in ('parcialmente_concluida',
        'concluida','bloqueada','cancelada')
      when 'parcialmente_concluida' then new.status in ('em_producao',
        'concluida','bloqueada','cancelada')
      else false end;
    if not allowed then
      raise exception 'transicao_invalida:%->%', old.status, new.status
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists production_demands_guard
  on public.production_demands;
create trigger production_demands_guard
  before update on public.production_demands
  for each row execute function app.check_production_demand_update();

create or replace function app.check_production_event_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
drop trigger if exists production_events_immutable
  on public.production_events;
create trigger production_events_immutable
  before update or delete on public.production_events
  for each row execute function app.check_production_event_immutable();

-- ---------------------------------------------------------------- RLS
-- Matriz do plano §2.4 no recorte da etapa 1: ler = qualquer membro;
-- configurar capacidade/calendário/modelos = owner/admin;
-- gerar/sincronizar demandas e ajustar prioridade = owner/admin/
-- member; viewer não escreve nem dispara sincronização; histórico
-- não se exclui (sem policy/grant de delete em demandas/eventos).
do $$ declare t text; begin
  foreach t in array array[
    'company_production_settings','production_capacity_days',
    'production_member_capacity','production_checklist_templates',
    'production_checklist_template_steps','production_demands',
    'production_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
  end loop;
  foreach t in array array[
    'company_production_settings','production_capacity_days',
    'production_member_capacity','production_checklist_templates',
    'production_checklist_template_steps','production_demands'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

do $$ declare t text; begin
  foreach t in array array[
    'company_production_settings','production_capacity_days',
    'production_member_capacity','production_checklist_templates',
    'production_checklist_template_steps'] loop
    execute format('grant select, insert, update, delete on public.%I '
      'to authenticated', t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format(
      'create policy %I_insert on public.%I for insert to authenticated '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format(
      'create policy %I_update on public.%I for update to authenticated '
      'using (app.has_company_role(company_id, '
      'array[''owner'',''admin''])) '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format(
      'create policy %I_delete on public.%I for delete to authenticated '
      'using (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
  end loop;
end $$;

grant select, insert, update on public.production_demands
  to authenticated;
drop policy if exists production_demands_insert
  on public.production_demands;
create policy production_demands_insert on public.production_demands
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists production_demands_update
  on public.production_demands;
create policy production_demands_update on public.production_demands
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

grant select, insert on public.production_events to authenticated;
drop policy if exists production_events_insert
  on public.production_events;
create policy production_events_insert on public.production_events
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and actor_user_id = app.current_user_id());
