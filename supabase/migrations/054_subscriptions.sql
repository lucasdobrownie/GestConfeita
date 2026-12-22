set role app_owner;

-- Etapa 8 (preparação): persistência de planos e assinaturas.
-- NÃO aplicada em nenhum banco; aguarda gate do descartável e
-- autorização específica. Segue o padrão das migrations 001-053:
-- company_id, RLS, financeiro restrito a owner/admin.

create table if not exists public.plans (
  id text primary key,
  name text not null,
  price_cents integer not null check (price_cents >= 0),
  limits jsonb not null default '{}'::jsonb,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.company_subscriptions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  plan_id text not null references public.plans(id),
  status text not null check (status in
    ('teste','ativa','tolerancia','bloqueada','cancelada')),
  trial_started_at timestamptz,
  current_period_ends_at timestamptz,
  cancel_at_period_end boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id)
);

-- Teste gratuito uma única vez por empresa.
create unique index if not exists company_subscriptions_trial_once
  on public.company_subscriptions (company_id)
  where trial_started_at is not null;

insert into public.plans (id, name, price_cents, active) values
  ('essencial', 'Essencial', 2990, true),
  ('profissional', 'Profissional', 5990, true),
  ('premium', 'Premium', 9990, false)
on conflict (id) do nothing;

alter table public.plans enable row level security;
alter table public.plans force row level security;
alter table public.company_subscriptions enable row level security;
alter table public.company_subscriptions force row level security;

-- Planos: leitura para autenticados (catálogo comercial).
create policy plans_read on public.plans
  for select to authenticated using (true);

-- Assinatura: leitura só de membros da própria empresa;
-- escrita somente pelo servidor (sem policy de escrita direta).
create policy company_subscriptions_read on public.company_subscriptions
  for select to authenticated
  using (exists (
    select 1 from public.company_members m
    where m.company_id = company_subscriptions.company_id
      and m.user_id = app.current_user_id()
      and m.role in ('owner','admin')
  ));

grant select on public.plans to authenticated;
grant select on public.company_subscriptions to authenticated;

-- Policies de dono (padrão 049): escopo bootstrap do servidor.
create policy owner_select on public.plans for select to app_owner using (app.owner_bootstrap_scope());
create policy owner_insert on public.plans for insert to app_owner with check (app.owner_bootstrap_scope());
create policy owner_update on public.plans for update to app_owner using (app.owner_bootstrap_scope()) with check (app.owner_bootstrap_scope());
create policy owner_select on public.company_subscriptions for select to app_owner using (app.owner_scope(company_id));
create policy owner_insert on public.company_subscriptions for insert to app_owner with check (app.owner_scope(company_id));
create policy owner_update on public.company_subscriptions for update to app_owner using (app.owner_scope(company_id)) with check (app.owner_scope(company_id));

reset role;
