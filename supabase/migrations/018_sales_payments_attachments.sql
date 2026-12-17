-- GestConfeita Fase 5 · etapa 3 — pagamentos, anexos, agenda, notificações
-- e mensagens (plano fase5 §2.6, §2.7, §2.9, §3.4, §3.6–§3.8,
-- §4 etapa 3).
--
-- Pagamento é registro OPERACIONAL de sinal/saldo da encomenda: sem
-- gateway, sem cobrança, sem financeiro completo (Fase 7). Lançamento é
-- imutável e idempotente; correção é estorno + novo lançamento.
-- Reembolso, retenção combinada e crédito do cliente no cancelamento
-- são registros próprios e auditáveis (plano §3.6) — por isso os tipos
-- 'retencao' e 'credito' além dos cinco do plano §2.6: sem eles, um
-- cancelamento com retenção parcial ficaria "reembolso pendente" para
-- sempre. Nenhum percentual de retenção é presumido pelo sistema.
--
-- Anexos são privados por empresa (referência/comprovante), validados
-- por conteúdo no servidor (imagem JPG/PNG/WebP e PDF, até 10 MB) e
-- lidos só por rota que confere empresa/papel — nunca URL pública.
-- WhatsApp é mensagem preparada com link manual; o registro não finge
-- envio automático. Reserva/baixa de estoque continua sendo etapa 4.

-- ------------------------------------------- ajustes de configuração
-- Prazos dos alertas internos (orçamento vencendo / aniversário).
alter table public.company_sales_settings
  add column if not exists quote_expiring_notice_days int
    not null default 2
    check (quote_expiring_notice_days between 0 and 30);
alter table public.company_sales_settings
  add column if not exists birthday_notice_days int
    not null default 7
    check (birthday_notice_days between 0 and 60);

-- ------------------------------------------------------------- pagamentos
create table if not exists public.sales_order_payments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  sales_order_id uuid not null,
  kind text not null check (kind in ('sinal','saldo','parcial',
    'reembolso','estorno','retencao','credito')),
  amount numeric(14,2) not null check (amount > 0),
  method text not null check (method in ('pix','dinheiro',
    'cartao_credito','cartao_debito','transferencia','outro')),
  paid_at timestamptz not null default now(),
  received_by uuid references public.profiles(id),
  external_reference text
    check (external_reference is null
      or char_length(trim(external_reference)) between 1 and 120),
  notes text,
  -- Comprovante opcional: anexo privado da mesma encomenda. Nunca é
  -- prova automática de compensação bancária (plano §3.4).
  proof_attachment_id uuid,
  -- Estorno/reembolso apontam para o lançamento original.
  reversal_of_id uuid,
  reversal_reason text,
  -- Pagamento acima do saldo só como crédito explícito do cliente,
  -- autorizado por owner/admin com motivo (plano §3.4).
  is_customer_credit boolean not null default false,
  credit_reason text,
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null,
  legacy_id text,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, reversal_of_id)
    references public.sales_order_payments(company_id, id),
  check (kind <> 'estorno' or (reversal_of_id is not null
    and reversal_reason is not null
    and char_length(trim(reversal_reason)) > 0)),
  check (kind not in ('reembolso','retencao','credito')
    or (reversal_reason is not null
      and char_length(trim(reversal_reason)) > 0)),
  check (kind not in ('retencao','credito') or method = 'outro'),
  check (not is_customer_credit
    or (kind in ('sinal','saldo','parcial')
      and credit_reason is not null
      and char_length(trim(credit_reason)) > 0))
);
-- Retry com a mesma chave não duplica (conteúdo divergente é conflito
-- no repositório, conferido pelo payload_hash).
create unique index if not exists sales_payments_idempotency_uq
  on public.sales_order_payments(company_id, sales_order_id, idempotency_key);
-- Mesmo Pix/referência externa lançado duas vezes na mesma encomenda
-- com outra chave também não entra.
create unique index if not exists sales_payments_external_ref_uq
  on public.sales_order_payments(company_id, sales_order_id,
    external_reference)
  where external_reference is not null
    and kind in ('sinal','saldo','parcial');
create unique index if not exists sales_payments_legacy_uq
  on public.sales_order_payments(company_id, legacy_id)
  where legacy_id is not null;
create index if not exists sales_payments_order_idx
  on public.sales_order_payments(company_id, sales_order_id, paid_at);
create index if not exists sales_payments_reversal_idx
  on public.sales_order_payments(company_id, reversal_of_id)
  where reversal_of_id is not null;

-- ---------------------------------------------------------------- anexos
create table if not exists public.sales_attachments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  -- Dono XOR: exatamente um de cliente/documento/item/pagamento.
  customer_id uuid,
  sales_order_id uuid,
  sales_order_item_id uuid,
  payment_id uuid,
  purpose text not null check (purpose in
    ('referencia','comprovante','outro')),
  storage_path text not null
    check (storage_path like company_id::text || '/%'),
  original_name text not null
    check (char_length(trim(original_name)) between 1 and 160),
  mime_type text not null check (mime_type in
    ('image/jpeg','image/png','image/webp','application/pdf')),
  size_bytes int not null check (size_bytes > 0
    and size_bytes <= 10485760),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  legacy_id text,
  uploaded_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid references public.profiles(id),
  delete_reason text,
  unique (company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_item_id)
    references public.sales_order_items(company_id, id),
  foreign key (company_id, payment_id)
    references public.sales_order_payments(company_id, id),
  check ((customer_id is not null)::int
    + (sales_order_id is not null)::int
    + (sales_order_item_id is not null)::int
    + (payment_id is not null)::int = 1),
  -- Comprovante é de documento/pagamento; referência, de documento,
  -- item ou cliente. Item não guarda comprovante, pagamento não guarda
  -- referência.
  check (purpose <> 'comprovante'
    or sales_order_id is not null or payment_id is not null),
  check (purpose <> 'referencia' or payment_id is null),
  check (deleted_at is null or deleted_by is not null)
);
create unique index if not exists sales_attachments_legacy_uq
  on public.sales_attachments(company_id, legacy_id)
  where legacy_id is not null;
create index if not exists sales_attachments_order_idx
  on public.sales_attachments(company_id, sales_order_id)
  where deleted_at is null;
create index if not exists sales_attachments_item_idx
  on public.sales_attachments(company_id, sales_order_item_id)
  where deleted_at is null;
create index if not exists sales_attachments_payment_idx
  on public.sales_attachments(company_id, payment_id)
  where deleted_at is null;
create index if not exists sales_attachments_customer_idx
  on public.sales_attachments(company_id, customer_id)
  where deleted_at is null;

-- FK do comprovante no pagamento (circular com o dono do anexo).
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'sales_payments_proof_attachment_fk') then
    alter table public.sales_order_payments
      add constraint sales_payments_proof_attachment_fk
      foreign key (company_id, proof_attachment_id)
      references public.sales_attachments(company_id, id);
  end if;
end $$;

-- ----------------------------------------------------------- notificações
create table if not exists public.internal_notifications (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  -- Tipos do plano §2.7 + 'reembolso_pendente' (fila do cancelamento
  -- com sinal pago, §3.6). 'estoque_insuficiente' nasce aqui mas só é
  -- gerado na etapa 4.
  type text not null check (type in ('orcamento_vencendo',
    'sinal_pendente','entrega_hoje','entrega_atrasada',
    'estoque_insuficiente','aniversario_cliente','saldo_pendente',
    'reembolso_pendente')),
  sales_order_id uuid,
  customer_id uuid,
  title text not null check (char_length(trim(title)) > 0),
  body text,
  due_at timestamptz,
  -- Deduplicação: uma notificação viva por condição/empresa.
  dedup_key text not null
    check (char_length(dedup_key) between 3 and 200),
  read_at timestamptz,
  read_by uuid references public.profiles(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, dedup_key),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  check (read_at is null or read_by is not null)
);
create index if not exists internal_notifications_unread_idx
  on public.internal_notifications(company_id, created_at desc)
  where read_at is null and resolved_at is null;
create index if not exists internal_notifications_order_idx
  on public.internal_notifications(company_id, sales_order_id);

-- ------------------------------------------------- registro de mensagens
create table if not exists public.customer_message_log (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  customer_id uuid not null,
  sales_order_id uuid,
  channel text not null default 'whatsapp' check (channel = 'whatsapp'),
  template_key text not null
    check (template_key ~ '^[a-z0-9_]{1,60}$'),
  message_text text not null
    check (char_length(trim(message_text)) between 1 and 4000),
  -- Telefone snapshot (só dígitos com DDI) do momento da preparação.
  phone_snapshot text not null check (phone_snapshot ~ '^\d{12,13}$'),
  -- Abrir o link wa.me não prova envio (plano §2.7).
  state text not null default 'preparada'
    check (state in ('preparada','aberta_no_whatsapp','marcada_enviada')),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null,
  created_by uuid not null references public.profiles(id),
  opened_at timestamptz,
  marked_sent_at timestamptz,
  marked_sent_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id)
);
create index if not exists customer_message_log_order_idx
  on public.customer_message_log(company_id, sales_order_id, created_at desc);
create index if not exists customer_message_log_customer_idx
  on public.customer_message_log(company_id, customer_id, created_at desc);

-- Eventos de pagamento/anexo/mensagem no histórico imutável do documento.
alter table public.sales_order_events
  drop constraint if exists sales_order_events_event_type_check;
alter table public.sales_order_events
  add constraint sales_order_events_event_type_check
  check (event_type in ('criado','editado','emitido','revisado',
    'aprovado_convertido','recusado','expirado','confirmado',
    'sinal_dispensado','em_producao','pronto','entregue','cancelado',
    'duplicado','excluido','pagamento_registrado','pagamento_estornado',
    'reembolso_registrado','retencao_registrada','credito_registrado',
    'anexo_adicionado','anexo_excluido','mensagem_preparada'));

-- --------------------------------------------------------------- guardas
-- Saldo/sinal coerentes nem por SQL direto sob RLS: pagamento só em
-- encomenda, nunca acima do saldo sem crédito autorizado, reembolso/
-- retenção/crédito só até o valor líquido pago, estorno só até o
-- lançamento original. Estorno/reembolso/retenção/crédito e crédito
-- acima do saldo são owner/admin (plano §2.9).
create or replace function app.check_sales_payment_insert()
returns trigger language plpgsql as $$
declare
  doc record;
  agg record;
  target record;
  net_paid numeric;
  settlements numeric;
  refund_pending numeric;
  is_admin boolean;
begin
  select document_kind, status, total_amount into doc
    from public.sales_orders
    where company_id = new.company_id and id = new.sales_order_id
      and deleted_at is null;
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
drop trigger if exists sales_order_payments_guard
  on public.sales_order_payments;
create trigger sales_order_payments_guard
  before insert on public.sales_order_payments
  for each row execute function app.check_sales_payment_insert();

-- Pagamento é imutável: correção é estorno + novo lançamento.
create or replace function app.check_sales_payment_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
drop trigger if exists sales_order_payments_immutable
  on public.sales_order_payments;
create trigger sales_order_payments_immutable
  before update or delete on public.sales_order_payments
  for each row execute function app.check_sales_payment_immutable();

-- Anexo: dono não muda; só soft delete auditado (uma vez).
create or replace function app.check_sales_attachment_update()
returns trigger language plpgsql as $$
begin
  if (new.company_id, new.customer_id, new.sales_order_id,
      new.sales_order_item_id, new.payment_id, new.purpose,
      new.storage_path, new.original_name, new.mime_type,
      new.size_bytes, new.sha256, new.uploaded_by)
    is distinct from
    (old.company_id, old.customer_id, old.sales_order_id,
      old.sales_order_item_id, old.payment_id, old.purpose,
      old.storage_path, old.original_name, old.mime_type,
      old.size_bytes, old.sha256, old.uploaded_by) then
    raise exception 'anexo_imutavel' using errcode = '23514';
  end if;
  if old.deleted_at is not null
    and new.deleted_at is distinct from old.deleted_at then
    raise exception 'anexo_imutavel' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists sales_attachments_guard on public.sales_attachments;
create trigger sales_attachments_guard
  before update on public.sales_attachments
  for each row execute function app.check_sales_attachment_update();
drop trigger if exists sales_attachments_no_delete
  on public.sales_attachments;
create trigger sales_attachments_no_delete
  before delete on public.sales_attachments
  for each row execute function app.check_sales_payment_immutable();

-- Mensagem: conteúdo/destinatário imutáveis; estado só avança
-- preparada -> aberta_no_whatsapp -> marcada_enviada (ou direto para
-- marcada_enviada quando a pessoa confirma o envio manual).
create or replace function app.check_customer_message()
returns trigger language plpgsql as $$
declare
  doc_customer uuid;
begin
  if tg_op = 'INSERT' then
    if new.sales_order_id is not null then
      select customer_id into doc_customer from public.sales_orders
        where company_id = new.company_id and id = new.sales_order_id;
      if doc_customer is distinct from new.customer_id then
        raise exception 'mensagem_cliente_divergente'
          using errcode = '23514';
      end if;
    end if;
    return new;
  end if;
  if (new.company_id, new.customer_id, new.sales_order_id, new.channel,
      new.template_key, new.message_text, new.phone_snapshot,
      new.idempotency_key, new.payload_hash, new.created_by)
    is distinct from
    (old.company_id, old.customer_id, old.sales_order_id, old.channel,
      old.template_key, old.message_text, old.phone_snapshot,
      old.idempotency_key, old.payload_hash, old.created_by) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if new.state is distinct from old.state and not (
    (old.state = 'preparada'
      and new.state in ('aberta_no_whatsapp','marcada_enviada'))
    or (old.state = 'aberta_no_whatsapp'
      and new.state = 'marcada_enviada')) then
    raise exception 'transicao_invalida' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists customer_message_log_guard
  on public.customer_message_log;
create trigger customer_message_log_guard
  before insert or update on public.customer_message_log
  for each row execute function app.check_customer_message();
drop trigger if exists customer_message_log_no_delete
  on public.customer_message_log;
create trigger customer_message_log_no_delete
  before delete on public.customer_message_log
  for each row execute function app.check_sales_payment_immutable();

-- Notificação: documento e cliente precisam ser do mesmo cadastro.
create or replace function app.check_internal_notification()
returns trigger language plpgsql as $$
declare
  doc_customer uuid;
begin
  if new.sales_order_id is not null and new.customer_id is not null then
    select customer_id into doc_customer from public.sales_orders
      where company_id = new.company_id and id = new.sales_order_id;
    if doc_customer is distinct from new.customer_id then
      raise exception 'notificacao_cliente_divergente'
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists internal_notifications_guard
  on public.internal_notifications;
create trigger internal_notifications_guard
  before insert or update on public.internal_notifications
  for each row execute function app.check_internal_notification();

-- ------------------------------------------------------------------- RLS
-- Matriz do plano §2.9 no recorte da etapa 3: ler = qualquer membro;
-- pagamento comum/anexo/mensagem/notificação = owner/admin/member;
-- estorno/reembolso/entrega com saldo = owner/admin (trigger +
-- repositório); viewer não escreve; exclusão definitiva não existe
-- (soft delete auditado de anexo).
do $$ declare t text; begin
  foreach t in array array[
    'sales_order_payments','sales_attachments',
    'internal_notifications','customer_message_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('grant select, insert, update, delete on public.%I '
      'to authenticated', t);
  end loop;
  foreach t in array array[
    'sales_attachments','internal_notifications',
    'customer_message_log'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

drop policy if exists sales_order_payments_insert
  on public.sales_order_payments;
create policy sales_order_payments_insert on public.sales_order_payments
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
-- Sem policy de update/delete: lançamento é imutável também por RLS.

drop policy if exists sales_attachments_insert on public.sales_attachments;
create policy sales_attachments_insert on public.sales_attachments
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and uploaded_by = app.current_user_id()
    and deleted_at is null);
-- Soft delete: comprovante só owner/admin; referência/outro também quem
-- enviou. O trigger limita a alteração aos campos de exclusão.
drop policy if exists sales_attachments_update on public.sales_attachments;
create policy sales_attachments_update on public.sales_attachments
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin'])
    or (app.has_company_role(company_id, array['member'])
      and uploaded_by = app.current_user_id()
      and purpose <> 'comprovante'))
  with check (app.has_company_role(company_id, array['owner','admin'])
    or (app.has_company_role(company_id, array['member'])
      and uploaded_by = app.current_user_id()
      and purpose <> 'comprovante'));

drop policy if exists internal_notifications_insert
  on public.internal_notifications;
create policy internal_notifications_insert
  on public.internal_notifications for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists internal_notifications_update
  on public.internal_notifications;
create policy internal_notifications_update
  on public.internal_notifications for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

drop policy if exists customer_message_log_insert
  on public.customer_message_log;
create policy customer_message_log_insert on public.customer_message_log
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
drop policy if exists customer_message_log_update
  on public.customer_message_log;
create policy customer_message_log_update on public.customer_message_log
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
