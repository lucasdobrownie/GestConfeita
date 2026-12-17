-- GestConfeita Fase 9 · etapa 3 — Pix manual, expiração,
-- cancelamento e compartilhamento (plano fase9 §2.4, §2.6,
-- §3.4, §3.5, etapa 3).
--
-- O estado do pagamento manual já nasceu na migração 030
-- (aguardando_pagamento/comprovante_enviado/em_verificacao/
-- confirmado_manual/sem_sinal_exigido/expirado/cancelado, sinal e
-- prazo congelados, declared_paid_at, proof_attachment_id, token
-- como hash com expiração/revogação). Aqui entram o histórico
-- completo das decisões (verificação/recusa/prorrogação/
-- expiração/cancelamento/rotação), os campos de decisão no
-- pedido da loja, contadores básicos anti-abuso, motivos
-- próprios de cancelamento e as permissões internas de escrita
-- (member+ verifica/prorroga; viewer não lê pedido nem Pix).
-- Gateway online NÃO ganha tabela nem estado simulado: a
-- interface de provedor vive no domínio e responde
-- "não configurado" nesta fase.

-- --------------------------------------- decisão no pedido da loja
alter table public.storefront_orders
  add column if not exists proof_submitted_at timestamptz;
alter table public.storefront_orders
  add column if not exists verified_at timestamptz;
alter table public.storefront_orders
  add column if not exists verified_by uuid
    references public.profiles(id);
alter table public.storefront_orders
  add column if not exists verification_payment_id uuid;
alter table public.storefront_orders
  add column if not exists verification_external_reference text
    check (verification_external_reference is null
      or char_length(verification_external_reference) <= 120);
alter table public.storefront_orders
  add column if not exists proof_rejected_at timestamptz;
alter table public.storefront_orders
  add column if not exists proof_rejected_by uuid
    references public.profiles(id);
alter table public.storefront_orders
  add column if not exists proof_rejection_reason text
    check (proof_rejection_reason is null
      or char_length(trim(proof_rejection_reason)) between 1 and 1000);
alter table public.storefront_orders
  add column if not exists cancelled_at timestamptz;
alter table public.storefront_orders
  add column if not exists cancelled_by uuid
    references public.profiles(id);
alter table public.storefront_orders
  add column if not exists cancellation_actor_kind text
    check (cancellation_actor_kind is null
      or cancellation_actor_kind in ('cliente','equipe','sistema'));
alter table public.storefront_orders
  add column if not exists cancellation_reason text
    check (cancellation_reason is null
      or char_length(trim(cancellation_reason)) between 1 and 1000);
alter table public.storefront_orders
  add column if not exists expired_at timestamptz;
alter table public.storefront_orders
  add column if not exists token_rotated_at timestamptz;
-- Limites básicos por pedido (anti-abuso completo é da etapa 4):
-- declaração/comprovante repetidos não viram fila infinita.
alter table public.storefront_orders
  add column if not exists declaration_count int not null default 0
    check (declaration_count between 0 and 1000);
alter table public.storefront_orders
  add column if not exists proof_upload_count int not null default 0
    check (proof_upload_count between 0 and 1000);
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'storefront_orders_verification_payment_fk') then
    alter table public.storefront_orders
      add constraint storefront_orders_verification_payment_fk
      foreign key (company_id, verification_payment_id)
      references public.sales_order_payments(company_id, id);
  end if;
end $$;
-- Coerência estado × decisão: confirmado manual tem quem/quando
-- verificou; expirado/cancelado têm data, ator e motivo.
alter table public.storefront_orders
  drop constraint if exists storefront_orders_decision_check;
alter table public.storefront_orders
  add constraint storefront_orders_decision_check
  check (
    (payment_state <> 'confirmado_manual'
      or (verified_at is not null and verified_by is not null))
    and (payment_state <> 'expirado' or expired_at is not null)
    and (payment_state <> 'cancelado'
      or (cancelled_at is not null
        and cancellation_actor_kind is not null
        and cancellation_reason is not null))
    and (cancellation_actor_kind is distinct from 'equipe'
      or cancelled_by is not null)
    and (proof_rejected_at is null
      or (proof_rejected_by is not null
        and proof_rejection_reason is not null))
    and (proof_attachment_id is null
      or proof_submitted_at is not null));
-- Fila de expiração: comprovante dentro do prazo pausa (o estado
-- comprovante_enviado fica fora da varredura); declaração sem
-- comprovante NÃO pausa.
drop index if exists public.storefront_orders_deadline_idx;
create index if not exists storefront_orders_deadline_idx
  on public.storefront_orders(company_id, deposit_deadline_at)
  where payment_state in ('aguardando_pagamento','em_verificacao')
    and deposit_deadline_at is not null;
create index if not exists storefront_orders_queue_idx
  on public.storefront_orders(company_id, payment_state,
    deposit_deadline_at);

-- --------------------------------- histórico do pagamento manual
-- Uma linha por decisão/ação, com ator explícito (cliente pelo
-- token, equipe ou sistema da expiração), motivo, prazo
-- antes/depois e chave de idempotência por pedido: retry de
-- declaração/upload/verificação/recusa/prorrogação/expiração/
-- cancelamento não duplica efeito nem histórico.
create table if not exists public.storefront_payment_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  storefront_order_id uuid not null,
  sales_order_id uuid not null,
  event_type text not null check (event_type in (
    'declarado','comprovante_enviado','verificado',
    'comprovante_recusado','prazo_prorrogado','expirado',
    'cancelado_cliente','cancelado_equipe','token_rotacionado',
    'token_revogado')),
  actor_kind text not null
    check (actor_kind in ('cliente','equipe','sistema')),
  actor_user_id uuid references public.profiles(id),
  from_state text,
  to_state text,
  reason text
    check (reason is null
      or char_length(trim(reason)) between 1 and 1000),
  deadline_before_at timestamptz,
  deadline_after_at timestamptz,
  attachment_id uuid,
  payment_id uuid,
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 220),
  payload_hash text check (payload_hash is null
    or payload_hash ~ '^[0-9a-f]{64}$'),
  metadata jsonb not null default '{}'::jsonb
    check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, storefront_order_id)
    references public.storefront_orders(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, attachment_id)
    references public.sales_attachments(company_id, id),
  foreign key (company_id, payment_id)
    references public.sales_order_payments(company_id, id),
  check ((actor_kind = 'equipe') = (actor_user_id is not null)),
  check (event_type <> 'prazo_prorrogado'
    or deadline_after_at is not null),
  check (event_type not in ('comprovante_recusado',
      'cancelado_cliente','cancelado_equipe')
    or reason is not null)
);
create unique index if not exists storefront_payment_events_idem_uq
  on public.storefront_payment_events(
    company_id, storefront_order_id, idempotency_key);
create index if not exists storefront_payment_events_order_idx
  on public.storefront_payment_events(
    company_id, storefront_order_id, created_at);

-- --------------------------- motivos próprios na encomenda
-- Expiração do sinal e cancelamento pelo cliente da loja não se
-- misturam com desistência genérica nos relatórios.
alter table public.sales_orders
  drop constraint if exists sales_orders_cancellation_reason_check;
do $$ declare c text; begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.sales_orders'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%cancellation_reason_code%'
      and pg_get_constraintdef(oid) like '%cliente_desistiu%'
  loop
    execute format(
      'alter table public.sales_orders drop constraint %I', c);
  end loop;
end $$;
alter table public.sales_orders
  add constraint sales_orders_cancellation_reason_check
  check (cancellation_reason_code is null
    or cancellation_reason_code in ('cliente_desistiu',
      'sem_resposta','erro_cadastro','sem_estoque',
      'data_inviavel','outro','sinal_expirado','cliente_loja'));

-- ------------------------- eventos/notificações da etapa 3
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
    'loja_token_rotacionado'));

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
    'loja_pedido_cancelado'));

-- Prorrogar o prazo do sinal prorroga a espera de estoque junto:
-- sem isso a adoção na confirmação enxergaria espera vencida e
-- reservaria de novo. Escrita em stock_reservations continua só
-- por função (contrato da Fase 4); member+ ou servidor da loja.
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
revoke all on function
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz)
  from public, anon;
grant execute on function
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz)
  to authenticated, storefront_server;

-- ------------------------------------------------------------------- RLS
-- Fila interna: member+ lê e decide (verifica/recusa/prorroga/
-- cancela antes da confirmação); viewer não lê pedido da loja
-- (sem Pix nem valores sensíveis — resumo vem por função do
-- repositório, sem valores). Histórico: member+ lê e registra a
-- própria decisão; cliente/sistema escrevem pelo servidor da
-- loja. Cupom: member+ consome/libera na decisão.
alter table public.storefront_payment_events
  enable row level security;
revoke all on public.storefront_payment_events from anon, public;
drop policy if exists storefront_payment_events_select
  on public.storefront_payment_events;
create policy storefront_payment_events_select
  on public.storefront_payment_events
  for select to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists storefront_payment_events_insert
  on public.storefront_payment_events;
create policy storefront_payment_events_insert
  on public.storefront_payment_events
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and ((actor_kind = 'equipe'
      and actor_user_id = app.current_user_id())
      -- Rotina de expiração acionada pela equipe registra o
      -- ator sistema (quem acionou fica na auditoria).
      or (actor_kind = 'sistema' and actor_user_id is null)));
grant select, insert on public.storefront_payment_events
  to authenticated;
drop policy if exists storefront_payment_events_storefront_server
  on public.storefront_payment_events;
create policy storefront_payment_events_storefront_server
  on public.storefront_payment_events
  for all to storefront_server
  using (app.is_storefront_server())
  with check (app.is_storefront_server());
grant select, insert, update, delete
  on public.storefront_payment_events to storefront_server;

drop policy if exists storefront_orders_update
  on public.storefront_orders;
create policy storefront_orders_update
  on public.storefront_orders
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
grant update on public.storefront_orders to authenticated;

drop policy if exists storefront_coupon_redemptions_update
  on public.storefront_coupon_redemptions;
create policy storefront_coupon_redemptions_update
  on public.storefront_coupon_redemptions
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
grant update on public.storefront_coupon_redemptions
  to authenticated;
