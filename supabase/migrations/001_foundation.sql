-- GestConfeita Fase 1 · fundação multiempresa (sem login comercial ainda)
-- gen_random_uuid() é nativo do PostgreSQL 13+ (sem pgcrypto; compatível com PGlite e Supabase)
create schema if not exists app;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end $$;

create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(trim(name)) > 0),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  status text not null default 'ativa' check (status in ('ativa','suspensa','encerrada')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (id)
);
create table if not exists public.profiles (
  id uuid primary key,
  display_name text not null default '',
  email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.company_members (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role text not null check (role in ('owner','admin','member','viewer')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (company_id, user_id)
);
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  actor_user_id uuid references public.profiles(id),
  action text not null,
  entity text not null,
  entity_id uuid,
  summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_company_created_idx on public.audit_logs(company_id, created_at desc);

create or replace function app.current_user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;
-- Na fase comercial, o corpo acima passa a ser: select auth.uid();

create or replace function app.is_company_member(p_company_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from public.company_members m
    where m.company_id = p_company_id and m.user_id = app.current_user_id()
  )
$$;
create or replace function app.has_company_role(p_company_id uuid, p_roles text[]) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from public.company_members m
    where m.company_id = p_company_id and m.user_id = app.current_user_id() and m.role = any(p_roles)
  )
$$;
create or replace function app.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;

drop trigger if exists companies_touch on public.companies;
create trigger companies_touch before update on public.companies for each row execute function app.touch_updated_at();
drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before update on public.profiles for each row execute function app.touch_updated_at();
drop trigger if exists company_members_touch on public.company_members;
create trigger company_members_touch before update on public.company_members for each row execute function app.touch_updated_at();

alter table public.companies enable row level security;
alter table public.profiles enable row level security;
alter table public.company_members enable row level security;
alter table public.audit_logs enable row level security;

drop policy if exists companies_select on public.companies;
create policy companies_select on public.companies for select to authenticated
  using (app.is_company_member(id));
drop policy if exists companies_update on public.companies;
create policy companies_update on public.companies for update to authenticated
  using (app.has_company_role(id, array['owner','admin']))
  with check (app.has_company_role(id, array['owner','admin']));

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (id = app.current_user_id() or exists (
    select 1 from public.company_members mine
    join public.company_members other on other.company_id = mine.company_id
    where mine.user_id = app.current_user_id() and other.user_id = profiles.id));
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = app.current_user_id()) with check (id = app.current_user_id());

drop policy if exists members_select on public.company_members;
create policy members_select on public.company_members for select to authenticated
  using (app.is_company_member(company_id));
drop policy if exists members_write on public.company_members;
create policy members_write on public.company_members for all to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id, array['owner','admin']));

drop policy if exists audit_select on public.audit_logs;
create policy audit_select on public.audit_logs for select to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));
drop policy if exists audit_insert on public.audit_logs;
create policy audit_insert on public.audit_logs for insert to authenticated
  with check (app.is_company_member(company_id) and actor_user_id = app.current_user_id());

grant usage on schema public, app to authenticated;
grant select, update on public.companies to authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.company_members to authenticated;
grant select, insert on public.audit_logs to authenticated;
grant execute on function app.current_user_id(), app.is_company_member(uuid), app.has_company_role(uuid, text[]) to authenticated;
