set role app_owner;

-- Administração comercial dos planos: auditoria.
-- Preparada, NÃO aplicada. Escrita em plans continua sem policy
-- para authenticated: somente serviço de servidor do
-- administrador da plataforma, com auditoria obrigatória.

create table if not exists public.plan_audit_log (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid not null references public.profiles(id),
  plan_id text not null references public.plans(id),
  before jsonb not null,
  after jsonb not null,
  created_at timestamptz not null default now()
);

alter table public.plan_audit_log enable row level security;
alter table public.plan_audit_log force row level security;
-- Sem policies: leitura/escrita só pelo servidor.

reset role;
