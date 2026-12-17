-- Staging da migração OrbeConfeitaria: preserva estoque/validade (Fase 4) e receitas (Fase 2)
create table if not exists public.legacy_staging_ingredients (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  legacy_id text not null,
  ingredient_id uuid,
  stock_qty numeric(14,4), min_qty numeric(14,4), expires_at date,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (company_id, legacy_id),
  foreign key (company_id, ingredient_id) references public.ingredients(company_id, id)
);
create table if not exists public.legacy_staging_recipes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  legacy_id text not null,
  product_id uuid,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (company_id, legacy_id),
  foreign key (company_id, product_id) references public.products(company_id, id)
);
alter table public.legacy_staging_ingredients enable row level security;
alter table public.legacy_staging_recipes enable row level security;
drop policy if exists staging_ing_select on public.legacy_staging_ingredients;
create policy staging_ing_select on public.legacy_staging_ingredients for select to authenticated using (app.is_company_member(company_id));
drop policy if exists staging_rec_select on public.legacy_staging_recipes;
create policy staging_rec_select on public.legacy_staging_recipes for select to authenticated using (app.is_company_member(company_id));
grant select on public.legacy_staging_ingredients, public.legacy_staging_recipes to authenticated;
