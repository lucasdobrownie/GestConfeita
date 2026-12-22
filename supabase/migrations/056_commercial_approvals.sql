set role app_owner;

-- Aprovações comerciais (ex.: ativação do Premium).
-- Preparada, NÃO aplicada. RLS + FORCE, sem policies: leitura e
-- escrita somente pelo servidor. Consumo único garantido por
-- índice único parcial e atualização condicional na transação.

create table if not exists public.commercial_approvals (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid not null references public.profiles(id),
  plan_id text not null references public.plans(id),
  decision text not null check (decision in ('aprovada','revogada')),
  reason text not null check (char_length(trim(reason)) > 0),
  expires_at timestamptz,
  consumed_at timestamptz,
  consumed_by uuid references public.profiles(id),
  created_at timestamptz not null default now()
);

create unique index if not exists commercial_approvals_single_use
  on public.commercial_approvals (id)
  where consumed_at is not null;

create index if not exists commercial_approvals_plan_idx
  on public.commercial_approvals (plan_id, created_at desc);

alter table public.commercial_approvals enable row level security;
alter table public.commercial_approvals force row level security;
-- Sem policies: somente o servidor opera.

create policy owner_select on public.commercial_approvals for select to app_owner using (app.owner_bootstrap_scope());
create policy owner_insert on public.commercial_approvals for insert to app_owner with check (app.owner_bootstrap_scope());
create policy owner_update on public.commercial_approvals for update to app_owner using (app.owner_bootstrap_scope()) with check (app.owner_bootstrap_scope());

reset role;
