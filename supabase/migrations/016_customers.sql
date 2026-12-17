-- GestConfeita Fase 5 · etapa 1 — clientes e configurações de venda
-- (plano fase5 §2.1, §2.2, §2.9, §3.7, §4 etapa 1).
--
-- Convenções das fases anteriores: uuid, company_id em tudo, FKs compostas
-- (company_id, id), RLS por papel (owner/admin/member/viewer), soft delete,
-- auditoria em audit_logs. Nenhuma tabela de orçamento/encomenda nasce aqui
-- (etapa 2); o histórico do cliente é derivado e, por ora, vazio/preparado.
--
-- Privacidade: documento só com dígitos e validado no servidor; telefone e
-- e-mail guardam valor original + normalizado (busca/duplicidade); contato
-- compartilhado (mesmo telefone de duas pessoas) só com confirmação
-- explícita — a linha nova nasce is_shared e sai do índice único.
-- Cliente anonimizado não volta a receber identificadores (trigger).

-- ------------------------------------------------- configurações de venda
-- Uma linha por empresa; a configuração é copiada como snapshot para cada
-- orçamento/encomenda nas etapas seguintes — mudar aqui não muda documento
-- já emitido. Alterações são auditadas no repositório.
create table if not exists public.company_sales_settings (
  company_id uuid primary key
    references public.companies(id) on delete cascade,
  timezone text not null default 'America/Sao_Paulo'
    check (char_length(trim(timezone)) between 1 and 80),
  quote_validity_days int not null default 7
    check (quote_validity_days between 1 and 365),
  deposit_required_pct numeric(5,2) not null default 50
    check (deposit_required_pct >= 0 and deposit_required_pct <= 100),
  deposit_min_amount numeric(14,2) not null default 0
    check (deposit_min_amount >= 0),
  default_delivery_fee numeric(14,2) not null default 0
    check (default_delivery_fee >= 0),
  -- Desconto de documento acima deste % exige owner/admin (plano §3.3).
  discount_limit_pct numeric(5,2) not null default 10
    check (discount_limit_pct >= 0 and discount_limit_pct <= 100),
  allow_confirm_with_shortage boolean not null default false,
  allow_delivery_with_balance boolean not null default false,
  quote_terms text,
  cancellation_terms text,
  -- Modelos de mensagem (WhatsApp manual, etapa 3): {chave: texto}.
  message_templates jsonb not null default '{}'::jsonb
    check (jsonb_typeof(message_templates) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id)
);

-- ------------------------------------------------------------- clientes
create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  person_type text not null default 'fisica'
    check (person_type in ('fisica','juridica')),
  name text not null check (char_length(trim(name)) > 0),
  legal_name text,
  -- CPF (11) ou CNPJ (14), só dígitos; dígitos verificadores no servidor.
  document text
    check (document is null or document ~ '^\d{11}$' or document ~ '^\d{14}$'),
  status text not null default 'ativo'
    check (status in ('ativo','inativo','bloqueado')),
  source text not null default 'manual'
    check (source in ('manual','indicacao','instagram','whatsapp',
                      'loja','migracao','outro')),
  -- Aniversário sem exigir ano (plano §2.2).
  birthday_month int check (birthday_month is null
    or birthday_month between 1 and 12),
  birthday_day int check (birthday_day is null
    or birthday_day between 1 and 31),
  birthday_year int check (birthday_year is null
    or birthday_year between 1900 and 2100),
  preferences text,
  -- Restrição alimentar é dado operacional sensível (plano §3.7).
  dietary_restrictions text,
  notes text,
  tags text[] not null default '{}',
  marketing_consent_at timestamptz,
  marketing_consent_source text,
  privacy_notice_ack_at timestamptz,
  anonymized_at timestamptz,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  check (document is null
    or (person_type = 'fisica' and char_length(document) = 11)
    or (person_type = 'juridica' and char_length(document) = 14)),
  -- Dia/mês precisam existir (29/02 só com ano bissexto ou sem ano).
  check (birthday_day is null or birthday_month is not null),
  check (birthday_month is null or birthday_day is null or (
    birthday_day <= case birthday_month
      when 2 then case
        when birthday_year is null then 29
        when (birthday_year % 4 = 0 and birthday_year % 100 <> 0)
          or birthday_year % 400 = 0 then 29
        else 28 end
      when 4 then 30 when 6 then 30 when 9 then 30 when 11 then 30
      else 31 end
  ))
);
-- Documento único por empresa entre cadastros vivos e não anonimizados.
create unique index if not exists customers_document_uq
  on public.customers(company_id, document)
  where document is not null and deleted_at is null
    and anonymized_at is null;
create index if not exists customers_company_name_idx
  on public.customers(company_id, lower(name)) where deleted_at is null;
create index if not exists customers_company_status_idx
  on public.customers(company_id, status) where deleted_at is null;
create index if not exists customers_birthday_idx
  on public.customers(company_id, birthday_month, birthday_day)
  where deleted_at is null and anonymized_at is null
    and birthday_month is not null;

-- Cliente anonimizado é terminal quanto a identificadores: nem owner/admin
-- (nem SQL direto sob RLS) recoloca nome/documento/preferências etc.
-- Status pode mudar (ex.: bloquear); anonymized_at nunca é desfeito.
create or replace function app.check_customer_anonymized()
returns trigger language plpgsql as $$
begin
  if old.anonymized_at is not null and (
    new.anonymized_at is distinct from old.anonymized_at
    or new.name is distinct from old.name
    or new.legal_name is distinct from old.legal_name
    or new.document is distinct from old.document
    or new.birthday_month is distinct from old.birthday_month
    or new.birthday_day is distinct from old.birthday_day
    or new.birthday_year is distinct from old.birthday_year
    or new.preferences is distinct from old.preferences
    or new.dietary_restrictions is distinct from old.dietary_restrictions
    or new.notes is distinct from old.notes
    or new.tags is distinct from old.tags
    or new.marketing_consent_at is distinct from old.marketing_consent_at
    or new.marketing_consent_source
       is distinct from old.marketing_consent_source
    or new.privacy_notice_ack_at is distinct from old.privacy_notice_ack_at
  ) then
    raise exception 'cliente_anonimizado' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists customers_anonymized_guard on public.customers;
create trigger customers_anonymized_guard
  before update on public.customers
  for each row execute function app.check_customer_anonymized();

-- -------------------------------------------------------------- contatos
create table if not exists public.customer_contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  customer_id uuid not null,
  kind text not null check (kind in ('whatsapp','telefone','email')),
  -- value: como a pessoa informou; normalized_value: busca/duplicidade
  -- (telefone só dígitos com DDI 55; e-mail em minúsculas).
  value text not null check (char_length(trim(value)) > 0),
  normalized_value text not null
    check (char_length(trim(normalized_value)) > 0),
  is_primary boolean not null default false,
  can_message boolean not null default true,
  -- Telefone/e-mail compartilhado entre clientes, confirmado explicitamente.
  is_shared boolean not null default false,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  check (kind = 'email' or normalized_value ~ '^\d{12,13}$'),
  check (kind <> 'email' or normalized_value = lower(normalized_value))
);
create unique index if not exists customer_contacts_primary_uq
  on public.customer_contacts(company_id, customer_id)
  where is_primary and deleted_at is null;
-- Duplicidade: mesmo telefone (whatsapp OU telefone) / mesmo e-mail só pode
-- existir uma vez por empresa, salvo contato compartilhado confirmado.
create unique index if not exists customer_contacts_normalized_uq
  on public.customer_contacts(
    company_id,
    (case when kind in ('whatsapp','telefone') then 'fone' else kind end),
    normalized_value)
  where deleted_at is null and not is_shared;
create index if not exists customer_contacts_customer_idx
  on public.customer_contacts(company_id, customer_id)
  where deleted_at is null;
create index if not exists customer_contacts_lookup_idx
  on public.customer_contacts(company_id, normalized_value)
  where deleted_at is null;

-- ------------------------------------------------------------- endereços
create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  customer_id uuid not null,
  label text not null default 'Principal'
    check (char_length(trim(label)) > 0),
  zip_code text check (zip_code is null or zip_code ~ '^\d{8}$'),
  street text,
  number text,
  complement text,
  district text,
  city text,
  state text check (state is null or state ~ '^[A-Z]{2}$'),
  reference text,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id)
);
create unique index if not exists customer_addresses_default_uq
  on public.customer_addresses(company_id, customer_id)
  where is_default and deleted_at is null;
create index if not exists customer_addresses_customer_idx
  on public.customer_addresses(company_id, customer_id)
  where deleted_at is null;

-- Contato/endereço não nasce nem volta para cliente anonimizado/excluído.
create or replace function app.check_customer_child_active()
returns trigger language plpgsql as $$
begin
  if tg_op in ('INSERT','UPDATE') and new.deleted_at is null and exists (
    select 1 from public.customers c
    where c.company_id = new.company_id and c.id = new.customer_id
      and (c.anonymized_at is not null or c.deleted_at is not null)
  ) then
    raise exception 'cliente_anonimizado' using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
drop trigger if exists customer_contacts_parent_guard
  on public.customer_contacts;
create trigger customer_contacts_parent_guard
  before insert or update on public.customer_contacts
  for each row execute function app.check_customer_child_active();
drop trigger if exists customer_addresses_parent_guard
  on public.customer_addresses;
create trigger customer_addresses_parent_guard
  before insert or update on public.customer_addresses
  for each row execute function app.check_customer_child_active();

-- ------------------------------------------------------------------- RLS
-- Matriz do plano §2.9 no recorte da etapa 1: ler = qualquer membro;
-- criar/editar cliente = owner/admin/member; excluir (soft) e anonimizar
-- = owner/admin; configurar vendas = owner/admin. Viewer não escreve.
do $$ declare t text; begin
  foreach t in array array[
    'company_sales_settings','customers',
    'customer_contacts','customer_addresses'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('grant select, insert, update, delete on public.%I '
      'to authenticated', t);
  end loop;
end $$;

drop policy if exists company_sales_settings_insert
  on public.company_sales_settings;
create policy company_sales_settings_insert
  on public.company_sales_settings for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin']));
drop policy if exists company_sales_settings_update
  on public.company_sales_settings;
create policy company_sales_settings_update
  on public.company_sales_settings for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id, array['owner','admin']));
drop policy if exists company_sales_settings_delete
  on public.company_sales_settings;
create policy company_sales_settings_delete
  on public.company_sales_settings for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));

drop policy if exists customers_insert on public.customers;
create policy customers_insert on public.customers
  for insert to authenticated
  with check (
    app.has_company_role(company_id, array['owner','admin','member'])
    and anonymized_at is null and deleted_at is null);
drop policy if exists customers_update on public.customers;
create policy customers_update on public.customers
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (
    app.has_company_role(company_id, array['owner','admin','member'])
    -- Excluir (soft) e anonimizar são owner/admin, mesmo via SQL direto.
    and ((deleted_at is null and anonymized_at is null)
      or app.has_company_role(company_id, array['owner','admin'])));
drop policy if exists customers_delete on public.customers;
create policy customers_delete on public.customers
  for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));

-- Contatos/endereços fazem parte da edição do cliente (member substitui o
-- conjunto com soft delete); exclusão definitiva é owner/admin.
do $$ declare t text; begin
  foreach t in array array['customer_contacts','customer_addresses'] loop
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
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format(
      'create policy %I_delete on public.%I for delete to authenticated '
      'using (app.has_company_role(company_id, array[''owner'',''admin'']))',
      t, t);
  end loop;
end $$;
