-- GestConfeita Fase 2 · snapshots imutáveis de custo + controle da migração do staging
-- Snapshot é foto do custo (publicação/manual/migração): preço novo muda o custo
-- ATUAL, nunca o snapshot. Sem policy/grant de update/delete + trigger que rejeita.

create table if not exists public.recipe_cost_snapshots (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  recipe_id uuid not null,
  recipe_version_id uuid not null,
  reason text not null check (reason in ('publicacao','manual','migracao')),
  calculated_at timestamptz not null default now(),
  is_complete boolean not null default true,
  section_subtotals jsonb not null default '[]'::jsonb,
  components_cost numeric(14,4) not null check (components_cost >= 0),
  direct_cost numeric(14,4) not null check (direct_cost >= 0),
  total_cost numeric(14,4) not null check (total_cost >= 0),
  unit_cost numeric(14,6) not null check (unit_cost >= 0),
  markup_pct numeric(7,2) not null check (markup_pct >= 0 and markup_pct <= 500),
  suggested_total numeric(14,4) not null check (suggested_total >= 0),
  suggested_unit numeric(14,6) not null check (suggested_unit >= 0),
  margin_pct numeric(9,4) not null check (margin_pct >= 0),
  detail jsonb not null default '{}'::jsonb,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id)
);
create index if not exists recipe_snapshots_recipe_idx
  on public.recipe_cost_snapshots(company_id, recipe_id, calculated_at desc);
create index if not exists recipe_snapshots_version_idx
  on public.recipe_cost_snapshots(company_id, recipe_version_id, calculated_at desc);

create or replace function app.check_recipe_snapshot_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'snapshot_imutavel' using errcode = '23514';
end $$;
drop trigger if exists recipe_cost_snapshots_immutable on public.recipe_cost_snapshots;
create trigger recipe_cost_snapshots_immutable
  before update or delete on public.recipe_cost_snapshots
  for each row execute function app.check_recipe_snapshot_immutable();

alter table public.recipe_cost_snapshots enable row level security;
drop policy if exists recipe_cost_snapshots_select on public.recipe_cost_snapshots;
create policy recipe_cost_snapshots_select on public.recipe_cost_snapshots
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists recipe_cost_snapshots_insert on public.recipe_cost_snapshots;
create policy recipe_cost_snapshots_insert on public.recipe_cost_snapshots
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin','member']));
-- Sem policy de update/delete de propósito (imutável pela aplicação).
revoke update, delete on public.recipe_cost_snapshots from authenticated;
grant select, insert on public.recipe_cost_snapshots to authenticated;

-- Controle da migração das receitas em staging (idempotência + pendências).
-- A migração roda como usuário da empresa: update só via RLS de membro escritor.
alter table public.legacy_staging_recipes
  add column if not exists migrated_recipe_id uuid,
  add column if not exists migration_status text not null default 'pendente'
    check (migration_status in ('pendente','migrada','pendencia')),
  add column if not exists migrated_at timestamptz,
  add column if not exists migration_notes text;

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'legacy_staging_recipes_migrated_recipe_fk'
      and conrelid = 'public.legacy_staging_recipes'::regclass
  ) then
    alter table public.legacy_staging_recipes
      add constraint legacy_staging_recipes_migrated_recipe_fk
      foreign key (company_id, migrated_recipe_id)
      references public.recipes(company_id, id);
  end if;
end $$;

create index if not exists staging_recipes_migration_idx
  on public.legacy_staging_recipes(company_id, migration_status);
create index if not exists staging_recipes_migrated_recipe_idx
  on public.legacy_staging_recipes(company_id, migrated_recipe_id);

drop policy if exists staging_rec_update on public.legacy_staging_recipes;
create policy staging_rec_update on public.legacy_staging_recipes
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(company_id, array['owner','admin','member']));
grant update on public.legacy_staging_recipes to authenticated;
