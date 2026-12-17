-- GestConfeita Fase 6 · etapa 4 — perdas, retrabalho, disposição de
-- WIP, notificações internas e fechamento (plano fase6 §2.2, §2.3,
-- §2.4, §3.8, §3.9, §3.10, §4 etapa 4).
--
-- Escopo: ocorrência operacional imutável (perda de material/
-- produto, retrabalho, falta, equipamento, atraso, outro e
-- disposição de WIP), ordem filha de retrabalho / fornada
-- complementar ligada à ocorrência, disposição explícita do que
-- já foi produzido/consumido quando a encomenda muda ou cancela
-- depois do início, notificações internas de produção deduplicadas
-- (atraso, bloqueio, falta de material, sem responsável e
-- capacidade excedida) e histórico completo.
--
-- Limites: nenhuma mensagem externa é fingida; perda/retrabalho
-- não viram lançamento financeiro (Fase 7) nem indicador gerencial
-- (Fase 8). Material já consumido não volta por cancelamento: a
-- disposição é perda, produto acabado aproveitável, retrabalho ou
-- outra demanda, registrada por owner/admin com motivo.
--
-- Convenções: uuid, company_id em tudo, FKs compostas
-- (company_id, id), RLS por papel, auditoria, versão otimista onde
-- há estado mutável e histórico imutável.

-- ------------------------------------------- disposição na ordem
-- pendente = há WIP/produto de alocação cancelada ou divergência
-- após o início aguardando decisão; parcial = parte disposta;
-- registrada = disposição completa. Nenhuma = nada a dispor.
alter table public.production_orders
  add column if not exists disposition_status text
    not null default 'nenhuma'
    check (disposition_status in
      ('nenhuma','pendente','parcial','registrada'));
alter table public.production_orders
  add column if not exists disposition_at timestamptz;
alter table public.production_orders
  add column if not exists disposition_by uuid
    references public.profiles(id);
create index if not exists production_orders_disposition_idx
  on public.production_orders(company_id, disposition_status)
  where disposition_status in ('pendente','parcial');

-- Guarda da ordem: concluída/cancelada continuam imutáveis, exceto
-- o estado do excedente (etapa 3) e os campos de disposição +
-- alertas (etapa 4: cancelar depois de pronta ainda exige dispor
-- do produto; a disposição não reescreve quantidades da ordem).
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
  if old.status in ('concluida','cancelada') then
    v_new := new;
    v_new.surplus_status := old.surplus_status;
    v_new.disposition_status := old.disposition_status;
    v_new.disposition_at := old.disposition_at;
    v_new.disposition_by := old.disposition_by;
    v_new.warnings := old.warnings;
    v_new.version := old.version;
    v_new.updated_by := old.updated_by;
    v_new.updated_at := old.updated_at;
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
        'pausada','cancelada','concluida')
      else false end;
    if not allowed then
      raise exception 'transicao_invalida:%->%', old.status, new.status
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

-- ----------------------------------------------- saídas de disposição
-- Produto aproveitável disposto para outra demanda e WIP em
-- retrabalho também são saídas registradas, sem sobrescrever a
-- saída original para a encomenda.
alter table public.production_outputs
  drop constraint if exists production_outputs_destination_check;
alter table public.production_outputs
  add constraint production_outputs_destination_check
  check (destination in ('encomenda','estoque','perda',
    'perda_planejada','retrabalho','outra_demanda'));

-- ---------------------------------------------------- ocorrências
-- Registro próprio de perda/retrabalho/ocorrência/disposição,
-- ligado à ordem, alocação, demanda e encomenda. A quantidade
-- comercial perdida continua contabilizada na alocação/demanda/
-- saída (conclusão ou transferência registrada na ocorrência);
-- a ocorrência é a evidência com motivo, autor e ordem gerada.
create table if not exists public.production_incidents (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  production_order_id uuid not null,
  allocation_id uuid,
  demand_id uuid,
  sales_order_id uuid,
  kind text not null
    check (kind in ('perda_material','perda_produto','retrabalho',
      'falta_material','equipamento','atraso','outro',
      'disposicao_wip')),
  status text not null default 'registrada'
    check (status in ('aberta','registrada','resolvida')),
  -- Quantidade comercial (perda de produto/retrabalho/disposição)
  -- ou quantidade do material, conforme o tipo; unidade explícita.
  qty numeric(18,6) check (qty is null or qty > 0),
  unit_code text
    check (unit_code is null
      or char_length(trim(unit_code)) between 1 and 20),
  reason text not null check (char_length(trim(reason)) > 0),
  notes text,
  -- Disposição escolhida (disposicao_wip) ou destino da perda.
  disposition text
    check (disposition is null or disposition in
      ('perda','estoque','retrabalho','outra_demanda','mista',
       'nenhuma')),
  qty_to_stock numeric(18,6) not null default 0
    check (qty_to_stock >= 0),
  qty_lost numeric(18,6) not null default 0 check (qty_lost >= 0),
  qty_rework numeric(18,6) not null default 0
    check (qty_rework >= 0),
  qty_other_demand numeric(18,6) not null default 0
    check (qty_other_demand >= 0),
  -- Material consumido líquido no momento da disposição (evidência;
  -- o livro-razão continua sendo a verdade do estoque).
  material_consumed_qty numeric(18,6)
    check (material_consumed_qty is null
      or material_consumed_qty >= 0),
  generated_order_id uuid,
  generated_demand_id uuid,
  target_demand_id uuid,
  stock_operation_id uuid,
  summary jsonb not null default '{}'::jsonb
    check (jsonb_typeof(summary) = 'object'),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null,
  version int not null default 1 check (version >= 1),
  created_by uuid not null references public.profiles(id),
  resolved_at timestamptz,
  resolved_by uuid references public.profiles(id),
  resolution_reason text,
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
  foreign key (company_id, generated_order_id)
    references public.production_orders(company_id, id),
  foreign key (company_id, generated_demand_id)
    references public.production_demands(company_id, id),
  foreign key (company_id, target_demand_id)
    references public.production_demands(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  check (status <> 'resolvida'
    or (resolved_at is not null and resolved_by is not null)),
  check (kind <> 'disposicao_wip' or disposition is not null)
);
create index if not exists production_incidents_order_idx
  on public.production_incidents(
    company_id, production_order_id, created_at);
create index if not exists production_incidents_kind_idx
  on public.production_incidents(company_id, kind, created_at desc);
create index if not exists production_incidents_open_idx
  on public.production_incidents(company_id, status, created_at)
  where status = 'aberta';
create index if not exists production_incidents_demand_idx
  on public.production_incidents(company_id, demand_id)
  where demand_id is not null;

-- Ocorrência é imutável no conteúdo; a única escrita posterior é
-- resolver ocorrência aberta (falta/equipamento/atraso/outro),
-- com versão otimista. Correção de perda/disposição é ocorrência
-- nova, nunca edição da original.
create or replace function app.check_production_incident_update()
returns trigger language plpgsql as $$
begin
  if new.version <> old.version + 1 then
    raise exception 'versao_desatualizada' using errcode = '23514';
  end if;
  if old.status <> 'aberta' or new.status <> 'resolvida' then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if new.company_id is distinct from old.company_id
    or new.production_order_id is distinct from old.production_order_id
    or new.allocation_id is distinct from old.allocation_id
    or new.demand_id is distinct from old.demand_id
    or new.sales_order_id is distinct from old.sales_order_id
    or new.kind is distinct from old.kind
    or new.qty is distinct from old.qty
    or new.unit_code is distinct from old.unit_code
    or new.reason is distinct from old.reason
    or new.disposition is distinct from old.disposition
    or new.generated_order_id is distinct from old.generated_order_id
    or new.idempotency_key is distinct from old.idempotency_key
    or new.payload_hash is distinct from old.payload_hash
    or new.created_by is distinct from old.created_by then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists production_incidents_guard
  on public.production_incidents;
create trigger production_incidents_guard
  before update on public.production_incidents
  for each row execute function app.check_production_incident_update();
drop trigger if exists production_incidents_no_delete
  on public.production_incidents;
create trigger production_incidents_no_delete
  before delete on public.production_incidents
  for each row
  execute function app.check_production_consumption_immutable();

-- ------------------------------------- eventos de produção (etapa 4)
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
    'perda_registrada','retrabalho_criado','complementar_criada',
    'ocorrencia_registrada','ocorrencia_resolvida',
    'disposicao_pendente','disposicao_registrada',
    'conclusao_parcial','concluida','cancelada','substituida',
    'prioridade_alterada','sincronizada'));

-- Marcos relevantes também no histórico da encomenda (plano §2.3),
-- sem duplicar o detalhe operacional da produção.
alter table public.sales_order_events
  drop constraint if exists sales_order_events_event_type_check;
alter table public.sales_order_events
  add constraint sales_order_events_event_type_check
  check (event_type in ('criado','editado','emitido','revisado',
    'aprovado_convertido','recusado','expirado','confirmado',
    'sinal_dispensado','em_producao','pronto','entregue','cancelado',
    'duplicado','excluido','pagamento_registrado','pagamento_estornado',
    'reembolso_registrado','retencao_registrada','credito_registrado',
    'anexo_adicionado','anexo_excluido','mensagem_preparada',
    'estoque_reservado','estoque_parcial','estoque_pendente',
    'estoque_liberado','estoque_baixado','estoque_recalculado',
    'migrado','producao_planejada','producao_iniciada','producao_concluida',
    'producao_bloqueada','producao_cancelada','producao_perda',
    'producao_retrabalho','producao_disposicao'));

-- -------------------------------------- notificações de produção
-- Uma notificação viva por condição (dedup_key), resolvida quando
-- a condição some e reaberta se voltar. production_order_id liga
-- a condição à ordem; capacidade excedida é por data (sem ordem).
alter table public.internal_notifications
  add column if not exists production_order_id uuid;
alter table public.internal_notifications
  add column if not exists production_demand_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'internal_notifications_production_order_fk') then
    alter table public.internal_notifications
      add constraint internal_notifications_production_order_fk
      foreign key (company_id, production_order_id)
      references public.production_orders(company_id, id)
      on delete set null (production_order_id);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'internal_notifications_production_demand_fk') then
    alter table public.internal_notifications
      add constraint internal_notifications_production_demand_fk
      foreign key (company_id, production_demand_id)
      references public.production_demands(company_id, id)
      on delete set null (production_demand_id);
  end if;
end $$;
alter table public.internal_notifications
  drop constraint if exists internal_notifications_type_check;
alter table public.internal_notifications
  add constraint internal_notifications_type_check
  check (type in ('orcamento_vencendo','sinal_pendente',
    'entrega_hoje','entrega_atrasada','estoque_insuficiente',
    'aniversario_cliente','saldo_pendente','reembolso_pendente',
    'producao_atrasada','producao_bloqueada',
    'producao_sem_responsavel','producao_falta_material',
    'producao_capacidade_excedida','producao_hoje',
    'producao_disposicao_pendente'));
create index if not exists internal_notifications_production_idx
  on public.internal_notifications(company_id, production_order_id)
  where production_order_id is not null;

-- ---------------------------------------------------------------- RLS
-- Matriz do plano §2.4 no recorte da etapa 4: ler = qualquer
-- membro; registrar perda comum/ocorrência e gerar complementar =
-- owner/admin/member; autorizar retrabalho com material extra e
-- disposição de WIP = owner/admin (regra no servidor, registrada
-- em evento); viewer não escreve nem dispara sincronização;
-- ocorrência/histórico não se excluem.
alter table public.production_incidents enable row level security;
drop policy if exists production_incidents_select
  on public.production_incidents;
create policy production_incidents_select
  on public.production_incidents for select to authenticated
  using (app.is_company_member(company_id));
grant select, insert, update on public.production_incidents
  to authenticated;
drop policy if exists production_incidents_insert
  on public.production_incidents;
create policy production_incidents_insert
  on public.production_incidents for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
drop policy if exists production_incidents_update
  on public.production_incidents;
create policy production_incidents_update
  on public.production_incidents for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop trigger if exists production_incidents_touch
  on public.production_incidents;
create trigger production_incidents_touch
  before update on public.production_incidents
  for each row execute function app.touch_updated_at();
