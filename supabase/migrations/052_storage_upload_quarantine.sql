-- GestConfeita · Etapa 3, subetapa 3.4 · 052 — registro de
-- upload via quarentena (plano S10/S11). Emissão e confirmação
-- são idempotentes por (empresa, ator, chave de idempotência);
-- o objeto nasce em {empresa}/quarantine/{uuid}.ext no bucket
-- da família (logo: mídia privada, nunca no bucket público
-- antes de validado) e só ganha chave final/linha após a
-- validação por conteúdo no servidor. Chave de quarentena e
-- final são dado sensível: leitura direta só de quem emitiu
-- (writer), owner/admin da empresa ou ator loja escopado.
set role app_owner;

create table if not exists public.storage_upload_quarantine (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  family text not null check (family in
    ('foto-produto','foto-receita','logo','anexo')),
  purpose text check (purpose is null or purpose in
    ('referencia','comprovante','outro')),
  bucket_kind text not null check (bucket_kind in
    ('publico','midia-privada','anexos-privados')),
  quarantine_key text not null unique
    check (quarantine_key like company_id::text || '/quarantine/%'),
  final_key text
    check (final_key is null
           or final_key like company_id::text || '/%'),
  target jsonb not null default '{}'::jsonb,
  declared_mime text not null,
  declared_size bigint not null check (declared_size > 0),
  original_name text,
  actor_kind text not null check (actor_kind in ('membro','loja')),
  requested_by uuid references public.profiles(id),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'emitida' check (status in
    ('emitida','confirmando','confirmada','rejeitada','expirada')),
  result jsonb,
  sha256 text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  mime_type text,
  size_bytes bigint check (size_bytes is null or size_bytes > 0),
  expires_at timestamptz not null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expires_at > created_at),
  check ((actor_kind = 'membro') = (requested_by is not null)),
  check (family = 'anexo' or purpose is null),
  check (status <> 'confirmada'
         or (confirmed_at is not null and final_key is not null
             and sha256 is not null))
);
create unique index if not exists storage_upload_quarantine_idem_uq
  on public.storage_upload_quarantine
     (company_id, actor_kind,
      coalesce(requested_by,
               '00000000-0000-4000-8000-000000000000'::uuid),
      idempotency_key);
create index if not exists storage_upload_quarantine_pending_idx
  on public.storage_upload_quarantine(company_id, status, expires_at);

alter table public.storage_upload_quarantine
  enable row level security;
alter table public.storage_upload_quarantine
  force row level security;

-- Ator membro: writer emite/lê/atualiza só o próprio upload;
-- owner/admin enxerga e purga (status) o da empresa.
drop policy if exists storage_upload_quarantine_member_select
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_member_select
  on public.storage_upload_quarantine
  for select to authenticated
  using (app.is_writer(company_id)
         and (requested_by = app.current_user_id()
              or app.is_company_admin(company_id)));
drop policy if exists storage_upload_quarantine_member_insert
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_member_insert
  on public.storage_upload_quarantine
  for insert to authenticated
  with check (actor_kind = 'membro'
              and requested_by = app.current_user_id()
              and app.is_writer(company_id)
              and status = 'emitida');
drop policy if exists storage_upload_quarantine_member_update
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_member_update
  on public.storage_upload_quarantine
  for update to authenticated
  using (app.is_writer(company_id)
         and (requested_by = app.current_user_id()
              or app.is_company_admin(company_id)))
  with check (app.is_writer(company_id)
              and (requested_by = app.current_user_id()
                   or app.is_company_admin(company_id)));

-- Ator loja: só a empresa do slug, só comprovante de anexo.
drop policy if exists storage_upload_quarantine_loja_select
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_loja_select
  on public.storage_upload_quarantine
  for select to storefront_server
  using (actor_kind = 'loja'
         and app.is_storefront_for(company_id));
drop policy if exists storage_upload_quarantine_loja_insert
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_loja_insert
  on public.storage_upload_quarantine
  for insert to storefront_server
  with check (actor_kind = 'loja' and requested_by is null
              and family = 'anexo' and purpose = 'comprovante'
              and app.is_storefront_for(company_id)
              and status = 'emitida');
drop policy if exists storage_upload_quarantine_loja_update
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_loja_update
  on public.storage_upload_quarantine
  for update to storefront_server
  using (actor_kind = 'loja'
         and app.is_storefront_for(company_id))
  with check (actor_kind = 'loja' and requested_by is null
              and app.is_storefront_for(company_id));

-- Dono (FORCE RLS, desenho da 049): só com escopo do ator da
-- transação chamadora (writer ou loja da empresa).
drop policy if exists storage_upload_quarantine_owner_select
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_owner_select
  on public.storage_upload_quarantine
  for select to app_owner
  using (app.owner_private_select_scope(company_id));
drop policy if exists storage_upload_quarantine_owner_insert
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_owner_insert
  on public.storage_upload_quarantine
  for insert to app_owner
  with check (app.owner_private_select_scope(company_id));
drop policy if exists storage_upload_quarantine_owner_update
  on public.storage_upload_quarantine;
create policy storage_upload_quarantine_owner_update
  on public.storage_upload_quarantine
  for update to app_owner
  using (app.owner_private_select_scope(company_id))
  with check (app.owner_private_select_scope(company_id));

revoke all on public.storage_upload_quarantine
  from public, anon, app_server, app_job;
do $$
declare r text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format(
        'revoke all on public.storage_upload_quarantine from %I', r);
    end if;
  end loop;
end $$;
grant select, insert, update
  on public.storage_upload_quarantine
  to authenticated, storefront_server;

reset role;

-- Idempotência da confirmação (3.4): localizar linha já
-- vinculada ao caminho final sem expor storage_path (coluna
-- sensível da 045). Só writer da empresa; devolve só o id.
set role app_owner;
create or replace function app.find_file_row_by_storage_path(
  p_company_id uuid, p_kind text, p_storage_path text)
returns uuid
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if not app.is_writer(p_company_id) then
    return null;
  end if;
  if p_kind = 'product' then
    select id into v_id from public.product_images
     where company_id = p_company_id
       and storage_path = p_storage_path and deleted_at is null;
  elsif p_kind = 'recipe' then
    select id into v_id from public.recipe_images
     where company_id = p_company_id
       and storage_path = p_storage_path and deleted_at is null;
  elsif p_kind = 'attachment' then
    select id into v_id from public.sales_attachments
     where company_id = p_company_id
       and storage_path = p_storage_path and deleted_at is null;
  else
    return null;
  end if;
  return v_id;
end $$;
revoke all on function
  app.find_file_row_by_storage_path(uuid, text, text)
  from public, anon, storefront_server, app_server, app_job;
do $$
declare r text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format(
        'revoke all on function '
        'app.find_file_row_by_storage_path(uuid, text, text) '
        'from %I', r);
    end if;
  end loop;
end $$;
grant execute on function
  app.find_file_row_by_storage_path(uuid, text, text)
  to authenticated;
reset role;
