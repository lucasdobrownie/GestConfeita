-- GestConfeita Fase 9 · etapa 4 — avaliações, anti-abuso e
-- fechamento (plano fase9 §2.5, §2.6, §3.5, etapa 4).
--
-- Avaliação só nasce de pedido da loja ENTREGUE, pelo token de
-- acompanhamento, uma por encomenda, com nome de exibição
-- derivado no servidor (primeiro nome + inicial — o nome completo
-- do cliente não mora aqui). Moderação obrigatória nasce ligada
-- (storefront_settings.review_moderation_required, migração 029):
-- pendente não aparece; média/contagem públicas só contam
-- aprovadas e sempre mostram a contagem — sem avaliação
-- aprovada, nenhuma nota é exibida (nunca nota inventada).
--
-- Anti-abuso: eventos de limite por loja/ação com hash de IP e
-- hash de contato — IP e telefone BRUTOS não são gravados nesta
-- tabela. Janela fixa por ação (cotação/checkout/cupom/
-- acompanhamento/comprovante/avaliação); limpeza idempotente das
-- janelas e cotações vencidas roda na sincronização existente
-- (leitura da fila/expiração), sem fingir cron externo.
--
-- Público (anon): só views de avaliação aprovada com colunas
-- seguras e predicado loja ligada + avaliações ligadas. Escrita
-- do visitante continua só pela rota do servidor (slug/token,
-- schema estrito) como storefront_server. Interno: member+
-- modera/responde; viewer lê só contagens/resumo sem texto,
-- nome nem motivo (repositório); owner/admin configuram
-- avaliações pela configuração existente (029).

-- ------------------------------------------------------- avaliações
create table if not exists public.storefront_reviews (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  sales_order_id uuid not null,
  storefront_order_id uuid not null,
  -- Produto avaliado (opcional): precisa ser item da encomenda
  -- (conferido no servidor; FK composta barra outra empresa).
  product_id uuid,
  product_title_snapshot text
    check (product_title_snapshot is null
      or char_length(trim(product_title_snapshot)) between 1 and 300),
  rating int not null check (rating between 1 and 5),
  review_text text
    check (review_text is null
      or char_length(trim(review_text)) between 1 and 2000),
  -- Primeiro nome + inicial, derivado do snapshot do pedido no
  -- servidor. Nunca o nome completo, telefone ou endereço.
  display_name text not null
    check (char_length(trim(display_name)) between 1 and 80),
  status text not null default 'pendente'
    check (status in ('pendente','aprovada','recusada','oculta')),
  store_reply text
    check (store_reply is null
      or char_length(trim(store_reply)) between 1 and 2000),
  store_reply_at timestamptz,
  store_reply_by uuid references public.profiles(id),
  moderated_by uuid references public.profiles(id),
  moderated_at timestamptz,
  moderation_reason text
    check (moderation_reason is null
      or char_length(trim(moderation_reason)) between 1 and 1000),
  -- Idempotência da submissão pelo token: retry devolve a mesma
  -- avaliação; mesma chave com outro conteúdo é conflito.
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text not null
    check (payload_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  -- Uma avaliação por pedido, para sempre (recusada/oculta não
  -- libera nova avaliação do mesmo pedido).
  unique (company_id, sales_order_id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, storefront_order_id)
    references public.storefront_orders(company_id, id),
  foreign key (company_id, product_id)
    references public.products(company_id, id),
  -- Coerência estado × moderação/resposta: recusar/ocultar exige
  -- quem/quando/motivo. Aprovada pode ser automática (moderação
  -- desligada por owner/admin: moderated_* nulos) ou moderada
  -- (quem/quando preenchidos). Resposta da loja exige
  -- quem/quando e só existe em avaliação aprovada.
  check (status in ('pendente','aprovada')
    or (moderated_by is not null and moderated_at is not null)),
  check (status not in ('recusada','oculta')
    or moderation_reason is not null),
  check ((store_reply is null) = (store_reply_at is null)
     and (store_reply is null) = (store_reply_by is null)),
  check (store_reply is null or status = 'aprovada'),
  check (product_id is not null
    or product_title_snapshot is null)
);
create unique index if not exists storefront_reviews_idem_uq
  on public.storefront_reviews(company_id, idempotency_key);
create index if not exists storefront_reviews_queue_idx
  on public.storefront_reviews(company_id, status, created_at);
create index if not exists storefront_reviews_product_idx
  on public.storefront_reviews(company_id, product_id, status)
  where product_id is not null;

-- ------------------------------------------- eventos anti-abuso
-- Uma linha por (empresa, ação, escopo, hash, janela): o servidor
-- incrementa a contagem e compara com o limite do domínio.
-- Escopos: 'loja' (hash fixo da loja), 'ip' e 'contato' — sempre
-- hash SHA-256 com sal do sistema, nunca IP/telefone bruto.
create table if not exists public.storefront_rate_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  action text not null check (action in (
    'cotacao','checkout','cupom','acompanhamento',
    'comprovante','avaliacao')),
  scope text not null check (scope in ('loja','ip','contato')),
  subject_hash text not null
    check (subject_hash ~ '^[0-9a-f]{64}$'),
  window_start_at timestamptz not null,
  window_seconds int not null
    check (window_seconds between 60 and 86400),
  event_count int not null default 0
    check (event_count between 0 and 1000000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, action, scope, subject_hash,
          window_start_at, window_seconds)
);
create index if not exists storefront_rate_events_cleanup_idx
  on public.storefront_rate_events(window_start_at);
create index if not exists storefront_rate_events_company_idx
  on public.storefront_rate_events(
    company_id, action, window_start_at);

-- ------------------------------ eventos/notificações da etapa 4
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
    'migrado','producao_planejada','producao_iniciada',
    'producao_concluida','producao_bloqueada','producao_cancelada',
    'producao_perda','producao_retrabalho','producao_disposicao',
    'loja_pedido_criado','loja_pagamento_declarado',
    'loja_comprovante_enviado','loja_sinal_expirado',
    'loja_pedido_confirmado','loja_comprovante_recusado',
    'loja_prazo_prorrogado','loja_pedido_cancelado',
    'loja_token_rotacionado','loja_avaliacao_recebida',
    'loja_avaliacao_moderada'));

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
    'loja_pedido_cancelado','loja_avaliacao_pendente'));

-- ------------------------------------------------- views públicas
-- Só aprovadas, loja ligada e avaliações ligadas. Colunas
-- seguras: nota, texto, nome de exibição, produto, resposta da
-- loja e datas. Sem encomenda, cliente, contato, motivo de
-- moderação ou quem moderou.
create or replace view public.public_storefront_reviews
with (security_barrier = true) as
select
  s.slug as storefront_slug,
  r.id as review_id,
  r.product_id,
  r.product_title_snapshot as product_title,
  r.rating,
  r.review_text,
  r.display_name,
  r.store_reply,
  r.store_reply_at,
  r.created_at
from public.storefront_reviews r
join public.storefront_settings s
  on s.company_id = r.company_id and s.is_enabled
  and s.reviews_enabled
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
where r.status = 'aprovada';

-- Média/contagem da loja: só aprovadas; contagem sempre junto.
-- Sem aprovada, a linha não existe — a tela não mostra nota.
create or replace view public.public_storefront_review_summary
with (security_barrier = true) as
select
  storefront_slug,
  count(*)::int as review_count,
  round(avg(rating)::numeric, 2) as rating_average
from public.public_storefront_reviews
group by storefront_slug;

-- Média/contagem por produto (só avaliações que apontam o
-- produto; avaliação da loja sem produto não entra aqui).
create or replace view public.public_storefront_product_reviews
with (security_barrier = true) as
select
  storefront_slug,
  product_id,
  count(*)::int as review_count,
  round(avg(rating)::numeric, 2) as rating_average
from public.public_storefront_reviews
where product_id is not null
group by storefront_slug, product_id;

-- Extras da vitrine (avaliações ligadas, existência de logo) em
-- view própria: recriar public_storefronts com colunas novas
-- quebraria a reaplicação idempotente da migração 029.
create or replace view public.public_storefront_extras
with (security_barrier = true) as
select
  s.slug,
  s.reviews_enabled,
  (s.logo_storage_path is not null) as has_logo
from public.storefront_settings s
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
where s.is_enabled;

-- Bytes do logo: mesmo predicado da vitrine (loja ligada). A rota
-- pública devolve os bytes, nunca o caminho.
create or replace function app.public_storefront_logo(p_slug text)
returns table (storage_path text)
language sql stable security definer
set search_path = public, pg_temp as $$
  select s.logo_storage_path
    from public.storefront_settings s
    join public.companies co
      on co.id = s.company_id and co.status = 'ativa'
     and co.deleted_at is null
   where s.slug = p_slug and s.is_enabled
     and s.logo_storage_path is not null
   limit 1
$$;
revoke all on function app.public_storefront_logo(text)
  from public, authenticated;
grant execute on function app.public_storefront_logo(text) to anon;

do $$ declare v text; begin
  foreach v in array array[
    'public_storefront_reviews',
    'public_storefront_review_summary',
    'public_storefront_product_reviews',
    'public_storefront_extras']
  loop
    execute format('revoke all on public.%I from public, authenticated', v);
    execute format('grant select on public.%I to anon', v);
  end loop;
end $$;

-- ------------------------------------------------------------------- RLS
-- Avaliações: member+ lê a fila completa e modera/responde;
-- viewer não lê a tabela (resumo por contagens no repositório,
-- sem texto/nome/motivo). Cliente escreve só pelo servidor da
-- loja (token conferido no repositório). Ninguém apaga avaliação
-- pela aplicação: recusar/ocultar com motivo é o caminho.
alter table public.storefront_reviews enable row level security;
revoke all on public.storefront_reviews from anon, public;
drop policy if exists storefront_reviews_select
  on public.storefront_reviews;
create policy storefront_reviews_select
  on public.storefront_reviews
  for select to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists storefront_reviews_update
  on public.storefront_reviews;
create policy storefront_reviews_update
  on public.storefront_reviews
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
grant select, update on public.storefront_reviews to authenticated;
drop policy if exists storefront_reviews_storefront_server
  on public.storefront_reviews;
create policy storefront_reviews_storefront_server
  on public.storefront_reviews
  for all to storefront_server
  using (app.is_storefront_server())
  with check (app.is_storefront_server());
grant select, insert, update, delete
  on public.storefront_reviews to storefront_server;

-- Eventos anti-abuso: só o servidor da loja escreve/lê; equipe
-- não precisa (e não deve) enxergar hash de IP/contato. Limpeza
-- também é do servidor/rotina interna acionada pela equipe via
-- repositório (que roda como storefront_server na limpeza).
alter table public.storefront_rate_events enable row level security;
revoke all on public.storefront_rate_events
  from anon, public, authenticated;
drop policy if exists storefront_rate_events_storefront_server
  on public.storefront_rate_events;
create policy storefront_rate_events_storefront_server
  on public.storefront_rate_events
  for all to storefront_server
  using (app.is_storefront_server())
  with check (app.is_storefront_server());
grant select, insert, update, delete
  on public.storefront_rate_events to storefront_server;

drop trigger if exists storefront_reviews_touch
  on public.storefront_reviews;
create trigger storefront_reviews_touch
  before update on public.storefront_reviews
  for each row execute function app.touch_updated_at();
drop trigger if exists storefront_rate_events_touch
  on public.storefront_rate_events;
create trigger storefront_rate_events_touch
  before update on public.storefront_rate_events
  for each row execute function app.touch_updated_at();

-- Resumo de avaliações para qualquer membro (inclusive viewer,
-- que não lê a tabela): só contagens por estado e média das
-- aprovadas, sem texto/nome/motivo. Não-membro recebe vazio.
create or replace function app.storefront_review_summary(
  p_company_id uuid)
returns table (status text, n int, approved_avg numeric)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.company_members m
                 where m.company_id = p_company_id
                   and m.user_id = app.current_user_id()) then
    return;
  end if;
  return query
    select r.status, count(*)::int,
      avg(r.rating) filter (where r.status = 'aprovada')
    from public.storefront_reviews r
    where r.company_id = p_company_id
    group by r.status;
end $$;
revoke all on function app.storefront_review_summary(uuid)
  from public, anon;
grant execute on function app.storefront_review_summary(uuid)
  to authenticated;
