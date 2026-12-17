-- Categorias, fornecedores e ingredientes
create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  scope text not null check (scope in ('produto','ingrediente')),
  name text not null check (char_length(trim(name)) > 0),
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  parent_id uuid,
  sort_order int not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, parent_id) references public.categories(company_id, id)
);
create unique index if not exists categories_name_uq on public.categories(company_id, scope, lower(name)) where deleted_at is null;
create unique index if not exists categories_slug_uq on public.categories(company_id, scope, slug) where deleted_at is null;
create index if not exists categories_company_scope_idx on public.categories(company_id, scope, sort_order, name);

create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) > 0),
  phone text, email text, notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id)
);
create unique index if not exists suppliers_name_uq on public.suppliers(company_id, lower(name)) where deleted_at is null;
create index if not exists suppliers_company_name_idx on public.suppliers(company_id, name);

create table if not exists public.ingredients (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  category_id uuid,
  name text not null check (char_length(trim(name)) > 0),
  kind text not null default 'ingrediente' check (kind in ('ingrediente','embalagem','insumo')),
  base_unit_code text not null references public.units(code),
  density_g_per_ml numeric(10,6) check (density_g_per_ml is null or density_g_per_ml > 0),
  notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, category_id) references public.categories(company_id, id)
);
create unique index if not exists ingredients_name_uq on public.ingredients(company_id, lower(name), kind) where deleted_at is null;
create index if not exists ingredients_company_name_idx on public.ingredients(company_id, name);
create index if not exists ingredients_company_category_idx on public.ingredients(company_id, category_id);

create table if not exists public.ingredient_suppliers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  ingredient_id uuid not null,
  supplier_id uuid not null,
  purchase_qty numeric(14,4) not null check (purchase_qty > 0),
  purchase_unit_code text not null references public.units(code),
  purchase_price numeric(12,2) not null check (purchase_price >= 0),
  is_preferred boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  unique (company_id, ingredient_id, supplier_id),
  foreign key (company_id, ingredient_id) references public.ingredients(company_id, id),
  foreign key (company_id, supplier_id) references public.suppliers(company_id, id)
);
create table if not exists public.ingredient_price_history (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  ingredient_id uuid not null,
  supplier_id uuid,
  purchase_qty numeric(14,4) not null check (purchase_qty > 0),
  purchase_unit_code text not null references public.units(code),
  purchase_price numeric(12,2) not null check (purchase_price >= 0),
  unit_cost_base numeric(14,6) not null check (unit_cost_base >= 0),
  source text not null default 'cadastro' check (source in ('cadastro','compra','migracao')),
  valid_from timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, ingredient_id) references public.ingredients(company_id, id),
  foreign key (company_id, supplier_id) references public.suppliers(company_id, id)
);
create index if not exists price_history_latest_idx on public.ingredient_price_history(company_id, ingredient_id, valid_from desc);

-- Escopo da categoria precisa combinar com o uso
create or replace function app.check_ingredient_category_scope() returns trigger
language plpgsql as $$
begin
  if new.category_id is not null and not exists (
    select 1 from public.categories c where c.company_id = new.company_id and c.id = new.category_id and c.scope = 'ingrediente'
  ) then raise exception 'categoria_incompativel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists ingredients_category_scope on public.ingredients;
create trigger ingredients_category_scope before insert or update on public.ingredients
  for each row execute function app.check_ingredient_category_scope();

do $$ declare t text; begin
  foreach t in array array['categories','suppliers','ingredients','ingredient_suppliers','ingredient_price_history'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function app.touch_updated_at()', t, t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format('create policy %I_select on public.%I for select to authenticated using (app.is_company_member(company_id))', t, t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format('create policy %I_insert on public.%I for insert to authenticated with check (app.has_company_role(company_id, array[''owner'',''admin'',''member'']))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format('create policy %I_update on public.%I for update to authenticated using (app.has_company_role(company_id, array[''owner'',''admin'',''member''])) with check (app.has_company_role(company_id, array[''owner'',''admin'',''member'']) and (deleted_at is null or app.has_company_role(company_id, array[''owner'',''admin''])))', t, t);
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format('create policy %I_delete on public.%I for delete to authenticated using (app.has_company_role(company_id, array[''owner'',''admin'']))', t, t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
