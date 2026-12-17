-- GestConfeita Fase 10 · etapa 1 — assistente de IA: base
-- (configurações, histórico privado, rascunhos, uso e cota;
-- plano fase10 §2.4, §2.5, §4 etapa 1).
--
-- O assistente nasce DESLIGADO e em modo de teste rotulado: sem
-- provedor real configurado (camada comercial), nenhuma resposta
-- é simulada como se fosse de IA de verdade. Nenhuma chave de
-- provedor mora nestas tabelas.
--
-- Histórico é privado por (empresa, usuário): nem colega de
-- empresa nem viewer leem conversa alheia, inclusive por SQL
-- direto sob RLS. Uso é append-only (sem update/delete) e só
-- owner/admin leem. NENHUM grant ao papel da loja
-- (storefront_server) nem a anon: tabelas de IA fora do alcance
-- do ator `loja`.
--
-- Vínculos que precisam sobreviver à exclusão do histórico
-- (uso, reserva de cota, rascunho) guardam conversation_id como
-- referência validada na escrita pela policy (conversa própria
-- existente), sem FK: excluir a conversa apaga as mensagens,
-- mas não apaga a contagem de cota nem o registro de uso/
-- aprovação. Mensagem, ao contrário, tem FK composta com o
-- dono e morre com a conversa.

-- ---------------------------------------------------- configurações
-- Uma linha por empresa; leitura sem linha usa os padrões do
-- domínio (desligado, modo teste, cotas/tetos conservadores).
-- Escrita só owner/admin, auditada no repositório.
create table if not exists public.ai_settings (
  company_id uuid primary key
    references public.companies(id) on delete cascade,
  is_enabled boolean not null default false,
  test_mode boolean not null default true,
  -- Cotas mensais preparadas para os planos futuros; estourar
  -- pausa o assistente com aviso, nunca gera fatura. Zero =
  -- nenhuma chamada/token liberado no mês.
  monthly_call_quota int not null default 200
    check (monthly_call_quota between 0 and 100000),
  monthly_token_quota int not null default 200000
    check (monthly_token_quota between 0 and 100000000),
  -- Tetos por pergunta, por conversa e por chamada.
  max_question_chars int not null default 2000
    check (max_question_chars between 100 and 10000),
  max_messages_per_conversation int not null default 100
    check (max_messages_per_conversation between 2 and 1000),
  max_tokens_per_call int not null default 2000
    check (max_tokens_per_call between 100 and 32000),
  history_retention_days int not null default 180
    check (history_retention_days between 1 and 3650),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id)
);

-- -------------------------------------------------------- conversas
create table if not exists public.ai_conversations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  user_id uuid not null
    references public.profiles(id) on delete cascade,
  title text not null default 'Nova conversa'
    check (char_length(trim(title)) between 1 and 160),
  archived_at timestamptz,
  last_message_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  -- Alvo da FK composta das mensagens: conversa + dono juntos.
  unique (company_id, id, user_id)
);
create index if not exists ai_conversations_owner_idx
  on public.ai_conversations(company_id, user_id, updated_at desc);
create index if not exists ai_conversations_retention_idx
  on public.ai_conversations(company_id, user_id, created_at)
  where archived_at is null;

-- --------------------------------------------------------- rascunhos
-- Sugestão da IA nunca executa sozinha (plano §3.2): nasce
-- pendente e só é aplicada pelos fluxos existentes, com
-- aprovação humana (etapa 3). Aqui fica a base com estados,
-- fonte/envelope e quem aprovou/aplicou.
create table if not exists public.ai_drafts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  -- Referência validada na escrita (ver cabeçalho), sem FK.
  conversation_id uuid,
  created_by uuid not null
    references public.profiles(id) on delete cascade,
  kind text not null check (kind in (
    'texto_cliente','descricao','preco','compras',
    'resposta_avaliacao','resumo_dia')),
  title text not null
    check (char_length(trim(title)) between 1 and 160),
  content text not null
    check (char_length(trim(content)) between 1 and 10000),
  -- Fonte/envelopes de citação gerados pelo servidor (nunca
  -- texto livre do modelo como fonte).
  source jsonb not null default '{}'::jsonb
    check (jsonb_typeof(source) = 'object'),
  envelopes jsonb not null default '[]'::jsonb
    check (jsonb_typeof(envelopes) = 'array'),
  sensitivity text not null default 'operacional'
    check (sensitivity in ('operacional','comercial','financeiro',
      'nomes_cliente','pii')),
  status text not null default 'pendente'
    check (status in ('pendente','aprovado','descartado',
      'aplicado','expirado')),
  approved_by uuid references public.profiles(id),
  approved_at timestamptz,
  applied_by uuid references public.profiles(id),
  applied_at timestamptz,
  -- Referência ao registro criado pelo fluxo que aplicou
  -- (ex.: id da revisão de preço), nunca instrução executável.
  applied_reference text
    check (applied_reference is null
      or char_length(trim(applied_reference)) between 1 and 300),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  check ((approved_by is null) = (approved_at is null)),
  check ((applied_by is null) = (applied_at is null)),
  check (status not in ('aprovado','aplicado')
    or approved_by is not null),
  check (status = 'aplicado' or applied_by is null),
  check (status <> 'aplicado' or applied_by is not null),
  check (applied_reference is null or status = 'aplicado')
);
create index if not exists ai_drafts_company_status_idx
  on public.ai_drafts(company_id, status, created_at desc);
create index if not exists ai_drafts_creator_idx
  on public.ai_drafts(company_id, created_by, created_at desc);

-- --------------------------------------------------------- mensagens
create table if not exists public.ai_messages (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  conversation_id uuid not null,
  -- Dono denormalizado e amarrado pela FK composta: mensagem
  -- nunca aponta para conversa de outro usuário.
  user_id uuid not null
    references public.profiles(id) on delete cascade,
  role text not null
    check (role in ('usuario','assistente','ferramenta')),
  content text not null
    check (char_length(trim(content)) between 1 and 20000),
  -- Envelopes de citação do servidor (fonte/definição/período/
  -- fuso/asOf/cobertura) das consultas que sustentam a resposta.
  envelopes jsonb not null default '[]'::jsonb
    check (jsonb_typeof(envelopes) = 'array'),
  -- Sensibilidade do conteúdo, para mascarar na leitura se o
  -- papel/liberação for revogado depois (plano §2.5).
  sensitivity text not null default 'operacional'
    check (sensitivity in ('operacional','comercial','financeiro',
      'nomes_cliente','pii')),
  provider text
    check (provider is null
      or char_length(trim(provider)) between 1 and 80),
  model text
    check (model is null
      or char_length(trim(model)) between 1 and 120),
  -- Rascunho vinculado (referência validada na escrita, sem FK:
  -- excluir o rascunho não apaga a mensagem do histórico).
  draft_id uuid,
  -- Idempotência da pergunta/resposta: retry com a mesma chave
  -- devolve o registro original; mesma chave com outro conteúdo
  -- é conflito 409 no repositório (hash conferido lá).
  idempotency_key text
    check (idempotency_key is null
      or char_length(idempotency_key) between 8 and 220),
  payload_hash text
    check (payload_hash is null or payload_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, conversation_id, user_id)
    references public.ai_conversations(company_id, id, user_id)
    on delete cascade,
  check ((idempotency_key is null) = (payload_hash is null)),
  check (role = 'assistente' or provider is null)
);
create unique index if not exists ai_messages_idem_uq
  on public.ai_messages(company_id, user_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists ai_messages_conversation_idx
  on public.ai_messages(company_id, conversation_id, created_at);
create index if not exists ai_messages_owner_idx
  on public.ai_messages(company_id, user_id, created_at desc);

-- ------------------------------------------------- reservas de cota
-- Molde da reserva do cupom (Fase 9): reserva antes de chamar o
-- provedor, consome com os tokens reais no sucesso, libera na
-- falha/expiração. Retry com a mesma chave não cobra de novo;
-- mesma chave com outro conteúdo é 409 no repositório.
create table if not exists public.ai_quota_reservations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  user_id uuid not null
    references public.profiles(id) on delete cascade,
  -- Referência validada na escrita, sem FK (ver cabeçalho).
  conversation_id uuid,
  -- Primeiro dia do mês civil no fuso da empresa (servidor).
  period_start date not null
    check (extract(day from period_start) = 1),
  status text not null default 'reservado'
    check (status in ('reservado','consumido','liberado')),
  reserved_calls int not null default 1
    check (reserved_calls between 1 and 100),
  reserved_tokens int not null default 0
    check (reserved_tokens between 0 and 10000000),
  consumed_calls int not null default 0
    check (consumed_calls between 0 and 100),
  consumed_tokens int not null default 0
    check (consumed_tokens between 0 and 10000000),
  release_reason text
    check (release_reason is null or release_reason in (
      'erro_provedor','expirado','cancelado','nao_configurado')),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null
    check (payload_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  check (status <> 'reservado'
    or (consumed_calls = 0 and consumed_tokens = 0
      and consumed_at is null and released_at is null
      and release_reason is null)),
  check (status <> 'consumido'
    or (consumed_calls >= 1 and consumed_at is not null
      and released_at is null and release_reason is null)),
  check (status <> 'liberado'
    or (consumed_calls = 0 and consumed_tokens = 0
      and released_at is not null and release_reason is not null
      and consumed_at is null))
);
create index if not exists ai_quota_reservations_period_idx
  on public.ai_quota_reservations(company_id, period_start, status);
create index if not exists ai_quota_reservations_user_idx
  on public.ai_quota_reservations(company_id, user_id, created_at desc);
create index if not exists ai_quota_reservations_expiry_idx
  on public.ai_quota_reservations(company_id, expires_at)
  where status = 'reservado';

-- ------------------------------------------------------------ uso
-- Append-only: metadados da chamada, sem prompt cru, sem
-- segredo, sem texto de resposta (isso vive só em ai_messages,
-- sob o RLS do dono). Custo é estimativa rotulada; sem provedor
-- real é zero (modo de teste/sem provedor).
create table if not exists public.ai_usage_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  user_id uuid not null
    references public.profiles(id) on delete cascade,
  -- Referências validadas na escrita, sem FK (ver cabeçalho);
  -- a reserva tem FK composta porque nunca é excluída sozinha.
  conversation_id uuid,
  reservation_id uuid,
  provider text not null
    check (char_length(trim(provider)) between 1 and 80),
  model text
    check (model is null
      or char_length(trim(model)) between 1 and 120),
  status text not null check (status in (
    'sucesso','erro_provedor','nao_configurado','cota_excedida',
    'recusado_permissao','cancelado')),
  error_code text
    check (error_code is null
      or error_code ~ '^[a-z0-9_]{3,80}$'),
  input_tokens int not null default 0
    check (input_tokens between 0 and 10000000),
  output_tokens int not null default 0
    check (output_tokens between 0 and 10000000),
  total_tokens int not null default 0
    check (total_tokens = input_tokens + output_tokens),
  estimated_cost_cents int not null default 0
    check (estimated_cost_cents between 0 and 100000000),
  latency_ms int
    check (latency_ms is null or latency_ms between 0 and 3600000),
  -- Nomes das ferramentas pedidas/chamadas (nunca argumentos
  -- com dado sensível).
  tool_names jsonb not null default '[]'::jsonb
    check (jsonb_typeof(tool_names) = 'array'),
  payload_hash text not null
    check (payload_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, reservation_id)
    references public.ai_quota_reservations(company_id, id)
    on delete cascade,
  check (status = 'sucesso' or error_code is not null
    or status in ('cota_excedida','recusado_permissao','cancelado'))
);
create index if not exists ai_usage_events_company_idx
  on public.ai_usage_events(company_id, created_at desc);
create index if not exists ai_usage_events_user_idx
  on public.ai_usage_events(company_id, user_id, created_at desc);
create index if not exists ai_usage_events_status_idx
  on public.ai_usage_events(company_id, status, created_at desc);

-- --------------------------- notificações internas do assistente
-- Cota em 80%/100% e provedor indisponível (deduplicadas no
-- repositório, padrão da migração 032).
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
    'producao_disposicao_pendente',
    'financeiro_vencendo','financeiro_atrasado','loja_pedido_novo',
    'loja_comprovante_pendente','loja_sinal_expirado',
    'loja_pedido_cancelado','loja_avaliacao_pendente',
    'ai_cota_80','ai_cota_100','ai_provedor_indisponivel'));

-- ---------------------------------------------------------- guardas
-- Conversa: empresa/dono imutáveis nem por SQL direto.
create or replace function app.check_ai_conversation_update()
returns trigger language plpgsql as $$
begin
  if new.company_id is distinct from old.company_id
     or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at then
    raise exception 'conversa_imutavel' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists ai_conversations_guard
  on public.ai_conversations;
create trigger ai_conversations_guard
  before update on public.ai_conversations
  for each row execute function app.check_ai_conversation_update();

-- Rascunho: origem imutável, conteúdo só muda pendente e os
-- estados seguem pendente -> aprovado -> aplicado (descartar/
-- expirar encerra; aplicado/descartado/expirado são terminais).
create or replace function app.check_ai_draft_update()
returns trigger language plpgsql as $$
begin
  if new.company_id is distinct from old.company_id
     or new.created_by is distinct from old.created_by
     or new.kind is distinct from old.kind
     or new.conversation_id is distinct from old.conversation_id
     or new.created_at is distinct from old.created_at then
    raise exception 'rascunho_imutavel' using errcode = '23514';
  end if;
  if old.status in ('aplicado','descartado','expirado')
     and (new.status is distinct from old.status
       or new.content is distinct from old.content
       or new.title is distinct from old.title) then
    raise exception 'rascunho_encerrado' using errcode = '23514';
  end if;
  if new.content is distinct from old.content
     and old.status <> 'pendente' then
    raise exception 'rascunho_nao_editavel' using errcode = '23514';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'pendente' and new.status in
         ('aprovado','descartado','expirado'))
    or (old.status = 'aprovado' and new.status in
         ('aplicado','descartado','expirado'))) then
    raise exception 'rascunho_transicao_invalida'
      using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists ai_drafts_guard on public.ai_drafts;
create trigger ai_drafts_guard
  before update on public.ai_drafts
  for each row execute function app.check_ai_draft_update();

-- Reserva: identidade/valor reservado imutáveis; encerrada
-- (consumida/liberada) não muda mais. Reservada pode prorrogar
-- o vencimento (retry que retoma) ou encerrar uma única vez.
create or replace function app.check_ai_quota_reservation_update()
returns trigger language plpgsql as $$
begin
  if new.company_id is distinct from old.company_id
     or new.user_id is distinct from old.user_id
     or new.conversation_id is distinct from old.conversation_id
     or new.period_start is distinct from old.period_start
     or new.reserved_calls is distinct from old.reserved_calls
     or new.reserved_tokens is distinct from old.reserved_tokens
     or new.idempotency_key is distinct from old.idempotency_key
     or new.payload_hash is distinct from old.payload_hash
     or new.created_at is distinct from old.created_at then
    raise exception 'reserva_imutavel' using errcode = '23514';
  end if;
  if old.status <> 'reservado' then
    raise exception 'reserva_encerrada' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists ai_quota_reservations_guard
  on public.ai_quota_reservations;
create trigger ai_quota_reservations_guard
  before update on public.ai_quota_reservations
  for each row execute function app.check_ai_quota_reservation_update();

-- Uso de cota do período (consumido + reservado vigente) para
-- qualquer membro: só o agregado da empresa, sem expor quem
-- usou quanto nem o conteúdo. Não-membro recebe vazio.
create or replace function app.ai_quota_usage(
  p_company_id uuid, p_period_start date)
returns table (calls_used int, tokens_used bigint)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.company_members m
                 where m.company_id = p_company_id
                   and m.user_id = app.current_user_id()) then
    return;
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
revoke all on function app.ai_quota_usage(uuid, date)
  from public, anon, storefront_server;
grant execute on function app.ai_quota_usage(uuid, date)
  to authenticated;

-- ------------------------------------------------------------------- RLS
do $$ declare t text; begin
  foreach t in array array[
    'ai_settings','ai_conversations','ai_drafts','ai_messages',
    'ai_quota_reservations','ai_usage_events']
  loop
    execute format('alter table public.%I enable row level security', t);
    -- Fora do alcance do visitante e do servidor da loja.
    execute format(
      'revoke all on public.%I from public, anon, storefront_server',
      t);
  end loop;
  foreach t in array array[
    'ai_settings','ai_conversations','ai_drafts',
    'ai_quota_reservations']
  loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- Configurações: membro lê (a tela precisa saber se está ligado;
-- cotas só são exibidas a owner/admin pelo repositório), escrita
-- só owner/admin. Sem delete: desligar é update auditado.
drop policy if exists ai_settings_select on public.ai_settings;
create policy ai_settings_select on public.ai_settings
  for select to authenticated
  using (app.is_company_member(company_id));
drop policy if exists ai_settings_insert on public.ai_settings;
create policy ai_settings_insert on public.ai_settings
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin']));
drop policy if exists ai_settings_update on public.ai_settings;
create policy ai_settings_update on public.ai_settings
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id,
    array['owner','admin']));
grant select, insert, update on public.ai_settings to authenticated;

-- Conversas: só o próprio usuário, em qualquer papel (viewer
-- pergunta o operacional resumido; o histórico é dele). Colega,
-- owner/admin de outra conversa e outra empresa não leem.
drop policy if exists ai_conversations_select
  on public.ai_conversations;
create policy ai_conversations_select on public.ai_conversations
  for select to authenticated
  using (user_id = app.current_user_id()
    and app.is_company_member(company_id));
drop policy if exists ai_conversations_insert
  on public.ai_conversations;
create policy ai_conversations_insert on public.ai_conversations
  for insert to authenticated
  with check (user_id = app.current_user_id()
    and app.is_company_member(company_id));
drop policy if exists ai_conversations_update
  on public.ai_conversations;
create policy ai_conversations_update on public.ai_conversations
  for update to authenticated
  using (user_id = app.current_user_id()
    and app.is_company_member(company_id))
  with check (user_id = app.current_user_id()
    and app.is_company_member(company_id));
drop policy if exists ai_conversations_delete
  on public.ai_conversations;
create policy ai_conversations_delete on public.ai_conversations
  for delete to authenticated
  using (user_id = app.current_user_id()
    and app.is_company_member(company_id));
grant select, insert, update, delete
  on public.ai_conversations to authenticated;

-- Mensagens: só via conversa do próprio usuário. Imutáveis
-- (sem update); exclusão é a da conversa inteira ou do dono.
drop policy if exists ai_messages_select on public.ai_messages;
create policy ai_messages_select on public.ai_messages
  for select to authenticated
  using (user_id = app.current_user_id()
    and app.is_company_member(company_id));
drop policy if exists ai_messages_insert on public.ai_messages;
create policy ai_messages_insert on public.ai_messages
  for insert to authenticated
  with check (user_id = app.current_user_id()
    and app.is_company_member(company_id)
    and exists (select 1 from public.ai_conversations c
      where c.company_id = ai_messages.company_id
        and c.id = ai_messages.conversation_id
        and c.user_id = app.current_user_id())
    and (draft_id is null or exists (
      select 1 from public.ai_drafts d
      where d.company_id = ai_messages.company_id
        and d.id = ai_messages.draft_id)));
drop policy if exists ai_messages_delete on public.ai_messages;
create policy ai_messages_delete on public.ai_messages
  for delete to authenticated
  using (user_id = app.current_user_id()
    and app.is_company_member(company_id));
grant select, insert, delete on public.ai_messages to authenticated;

-- Rascunhos: leitura de quem criou + owner/admin; criar/editar
-- exige papel de escrita (viewer é somente leitura também no
-- chat). Conversa vinculada precisa ser do próprio criador.
drop policy if exists ai_drafts_select on public.ai_drafts;
create policy ai_drafts_select on public.ai_drafts
  for select to authenticated
  using (app.is_company_member(company_id)
    and (created_by = app.current_user_id()
      or app.has_company_role(company_id, array['owner','admin'])));
drop policy if exists ai_drafts_insert on public.ai_drafts;
create policy ai_drafts_insert on public.ai_drafts
  for insert to authenticated
  with check (created_by = app.current_user_id()
    and app.has_company_role(company_id,
      array['owner','admin','member'])
    and (conversation_id is null or exists (
      select 1 from public.ai_conversations c
      where c.company_id = ai_drafts.company_id
        and c.id = ai_drafts.conversation_id
        and c.user_id = app.current_user_id())));
drop policy if exists ai_drafts_update on public.ai_drafts;
create policy ai_drafts_update on public.ai_drafts
  for update to authenticated
  using (app.is_company_member(company_id)
    and ((created_by = app.current_user_id()
        and app.has_company_role(company_id,
          array['owner','admin','member']))
      or app.has_company_role(company_id, array['owner','admin'])))
  with check (app.is_company_member(company_id)
    and ((created_by = app.current_user_id()
        and app.has_company_role(company_id,
          array['owner','admin','member']))
      or app.has_company_role(company_id, array['owner','admin'])));
drop policy if exists ai_drafts_delete on public.ai_drafts;
create policy ai_drafts_delete on public.ai_drafts
  for delete to authenticated
  using (app.is_company_member(company_id)
    and ((created_by = app.current_user_id()
        and app.has_company_role(company_id,
          array['owner','admin','member']))
      or app.has_company_role(company_id, array['owner','admin'])));
grant select, insert, update, delete
  on public.ai_drafts to authenticated;

-- Reservas: o próprio usuário reserva/encerra a sua (guardas de
-- transição acima); leitura do próprio + owner/admin. O
-- agregado da empresa sai só pela função ai_quota_usage.
drop policy if exists ai_quota_reservations_select
  on public.ai_quota_reservations;
create policy ai_quota_reservations_select
  on public.ai_quota_reservations
  for select to authenticated
  using (app.is_company_member(company_id)
    and (user_id = app.current_user_id()
      or app.has_company_role(company_id, array['owner','admin'])));
drop policy if exists ai_quota_reservations_insert
  on public.ai_quota_reservations;
create policy ai_quota_reservations_insert
  on public.ai_quota_reservations
  for insert to authenticated
  with check (user_id = app.current_user_id()
    and app.is_company_member(company_id)
    and (conversation_id is null or exists (
      select 1 from public.ai_conversations c
      where c.company_id = ai_quota_reservations.company_id
        and c.id = ai_quota_reservations.conversation_id
        and c.user_id = app.current_user_id())));
drop policy if exists ai_quota_reservations_update
  on public.ai_quota_reservations;
create policy ai_quota_reservations_update
  on public.ai_quota_reservations
  for update to authenticated
  using (user_id = app.current_user_id()
    and app.is_company_member(company_id))
  with check (user_id = app.current_user_id()
    and app.is_company_member(company_id));
grant select, insert, update
  on public.ai_quota_reservations to authenticated;

-- Uso: append-only. Insere o próprio usuário (a chamada é dele,
-- inclusive viewer no operacional); lê só owner/admin; sem
-- policy nem grant de update/delete para ninguém da aplicação.
drop policy if exists ai_usage_events_select
  on public.ai_usage_events;
create policy ai_usage_events_select on public.ai_usage_events
  for select to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));
drop policy if exists ai_usage_events_insert
  on public.ai_usage_events;
create policy ai_usage_events_insert on public.ai_usage_events
  for insert to authenticated
  with check (user_id = app.current_user_id()
    and app.is_company_member(company_id)
    and (conversation_id is null or exists (
      select 1 from public.ai_conversations c
      where c.company_id = ai_usage_events.company_id
        and c.id = ai_usage_events.conversation_id
        and c.user_id = app.current_user_id()))
    and (reservation_id is null or exists (
      select 1 from public.ai_quota_reservations r
      where r.company_id = ai_usage_events.company_id
        and r.id = ai_usage_events.reservation_id
        and r.user_id = app.current_user_id())));
grant select, insert on public.ai_usage_events to authenticated;
