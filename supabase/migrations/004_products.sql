-- Produtos, sabores, variações e fotos (produto separado da receita; vínculo é Fase 2)
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  category_id uuid,
  name text not null check (char_length(trim(name)) > 0),
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  description text,
  status text not null default 'rascunho' check (status in ('rascunho','ativo','inativo')),
  product_type text not null default 'produzido' check (product_type in ('produzido','revenda')),
  net_weight_g numeric(12,3) check (net_weight_g is null or net_weight_g > 0),
  yield_qty numeric(14,4) check (yield_qty is null or yield_qty > 0),
  yield_unit text,
  prep_minutes int check (prep_minutes is null or prep_minutes >= 0),
  lead_time_hours int check (lead_time_hours is null or lead_time_hours >= 0),
  is_visible_in_store boolean not null default false,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, category_id) references public.categories(company_id, id)
);
create unique index if not exists products_slug_uq on public.products(company_id, slug) where deleted_at is null;
create index if not exists products_company_name_idx on public.products(company_id, name);
create index if not exists products_company_status_idx on public.products(company_id, status, category_id);

create table if not exists public.flavors (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) > 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id)
);
create unique index if not exists flavors_name_uq on public.flavors(company_id, lower(name)) where deleted_at is null;

create table if not exists public.product_flavors (
  company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null,
  flavor_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (company_id, product_id, flavor_id),
  foreign key (company_id, product_id) references public.products(company_id, id) on delete cascade,
  foreign key (company_id, flavor_id) references public.flavors(company_id, id)
);
create table if not exists public.product_variants (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null,
  sku text,
  name text not null check (char_length(trim(name)) > 0),
  flavor_id uuid,
  size_label text,
  net_weight_g numeric(12,3) check (net_weight_g is null or net_weight_g > 0),
  yield_qty numeric(14,4) check (yield_qty is null or yield_qty > 0),
  price_override numeric(12,2) check (price_override is null or price_override >= 0),
  is_active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, product_id) references public.products(company_id, id) on delete cascade,
  foreign key (company_id, flavor_id) references public.flavors(company_id, id)
);
create unique index if not exists variants_sku_uq on public.product_variants(company_id, sku) where sku is not null and deleted_at is null;
create index if not exists variants_product_idx on public.product_variants(company_id, product_id, sort_order);

create table if not exists public.product_images (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_id uuid not null,
  storage_path text not null check (storage_path like company_id::text || '/%'),
  alt_text text,
  mime_type text not null check (mime_type in ('image/jpeg','image/png','image/webp')),
  size_bytes int not null check (size_bytes > 0 and size_bytes <= 5242880),
  sort_order int not null default 0,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, product_id) references public.products(company_id, id) on delete cascade
);
create unique index if not exists images_primary_uq on public.product_images(company_id, product_id) where is_primary and deleted_at is null;
create index if not exists images_product_idx on public.product_images(company_id, product_id, sort_order);

create or replace function app.check_product_category_scope() returns trigger
language plpgsql as $$
begin
  if new.category_id is not null and not exists (
    select 1 from public.categories c where c.company_id = new.company_id and c.id = new.category_id and c.scope = 'produto'
  ) then raise exception 'categoria_incompativel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists products_category_scope on public.products;
create trigger products_category_scope before insert or update on public.products
  for each row execute function app.check_product_category_scope();

do $$ declare t text; begin
  foreach t in array array['products','flavors','product_variants','product_images'] loop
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

alter table public.product_flavors enable row level security;
drop policy if exists product_flavors_select on public.product_flavors;
create policy product_flavors_select on public.product_flavors for select to authenticated using (app.is_company_member(company_id));
drop policy if exists product_flavors_write on public.product_flavors;
create policy product_flavors_write on public.product_flavors for all to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(company_id, array['owner','admin','member']));
grant select, insert, delete on public.product_flavors to authenticated;
