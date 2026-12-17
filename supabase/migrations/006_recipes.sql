-- GestConfeita Fase 2 · receitas, versões, seções, itens, vínculo com variação e fotos
-- Convenções da Fase 1: uuid, company_id em tudo, FKs compostas (company_id, id),
-- RLS por papel (owner/admin/member/viewer), soft delete onde há histórico.
-- Composição mora na VERSÃO (publicada = imutável); a receita é a identidade.
-- Anti-ciclo no banco seguindo TODAS as versões (rascunho inclusive).

create table if not exists public.recipes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) > 0),
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  purpose text not null default 'final' check (purpose in ('final','componente','ambos')),
  category_id uuid,
  description text,
  status text not null default 'rascunho' check (status in ('rascunho','ativa','inativa')),
  current_version_number int not null default 0 check (current_version_number >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, category_id) references public.categories(company_id, id)
);
create unique index if not exists recipes_slug_uq on public.recipes(company_id, slug) where deleted_at is null;
create index if not exists recipes_company_name_idx on public.recipes(company_id, name);
create index if not exists recipes_company_status_idx on public.recipes(company_id, status, purpose);
create index if not exists recipes_company_category_idx on public.recipes(company_id, category_id);

create table if not exists public.recipe_versions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  recipe_id uuid not null,
  version_number int not null check (version_number > 0),
  status text not null default 'rascunho' check (status in ('rascunho','publicada','arquivada')),
  yield_qty numeric(14,4) not null check (yield_qty > 0),
  yield_unit_code text not null references public.units(code),
  yield_label text,
  net_weight_g numeric(12,3) check (net_weight_g is null or net_weight_g > 0),
  density_g_per_ml numeric(10,6) check (density_g_per_ml is null or density_g_per_ml > 0),
  prep_minutes int check (prep_minutes is null or prep_minutes >= 0),
  oven_minutes int check (oven_minutes is null or oven_minutes >= 0),
  rest_minutes int check (rest_minutes is null or rest_minutes >= 0),
  instructions text,
  notes text,
  packaging_cost numeric(12,2) not null default 0 check (packaging_cost >= 0),
  gas_cost numeric(12,2) not null default 0 check (gas_cost >= 0),
  energy_cost numeric(12,2) not null default 0 check (energy_cost >= 0),
  labor_minutes int not null default 0 check (labor_minutes >= 0),
  labor_rate numeric(12,2) not null default 0 check (labor_rate >= 0),
  markup_pct numeric(7,2) not null default 0 check (markup_pct >= 0 and markup_pct <= 500),
  published_at timestamptz,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, recipe_id, version_number),
  unique (company_id, recipe_id, id),
  foreign key (company_id, recipe_id) references public.recipes(company_id, id) on delete cascade
);
create index if not exists recipe_versions_recipe_idx on public.recipe_versions(company_id, recipe_id, version_number desc);
create index if not exists recipe_versions_status_idx on public.recipe_versions(company_id, status);

create table if not exists public.recipe_sections (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  recipe_version_id uuid not null,
  kind text not null check (kind in ('massa','recheio','cobertura','calda','montagem','embalagem','outro')),
  title text not null default '',
  instructions text,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, recipe_version_id, kind),
  foreign key (company_id, recipe_version_id) references public.recipe_versions(company_id, id) on delete cascade
);
create index if not exists recipe_sections_version_idx on public.recipe_sections(company_id, recipe_version_id, sort_order);

create table if not exists public.recipe_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  section_id uuid not null,
  item_type text not null check (item_type in ('ingrediente','receita')),
  ingredient_id uuid,
  component_recipe_id uuid,
  component_version_id uuid,
  qty numeric(14,4) not null check (qty > 0),
  unit_code text not null references public.units(code),
  normalized_qty numeric(14,4) not null check (normalized_qty > 0),
  normalized_unit_code text not null references public.units(code),
  notes text,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, section_id) references public.recipe_sections(company_id, id) on delete cascade,
  foreign key (company_id, ingredient_id) references public.ingredients(company_id, id),
  foreign key (company_id, component_recipe_id, component_version_id)
    references public.recipe_versions(company_id, recipe_id, id),
  check (
    (item_type = 'ingrediente' and ingredient_id is not null
      and component_recipe_id is null and component_version_id is null)
    or
    (item_type = 'receita' and ingredient_id is null
      and component_recipe_id is not null and component_version_id is not null)
  )
);
create index if not exists recipe_items_section_idx on public.recipe_items(company_id, section_id, sort_order);
create index if not exists recipe_items_ingredient_idx on public.recipe_items(company_id, ingredient_id);
create index if not exists recipe_items_component_idx on public.recipe_items(company_id, component_recipe_id, component_version_id);

create table if not exists public.product_variant_recipes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_variant_id uuid not null,
  recipe_id uuid not null,
  recipe_version_id uuid,
  scale_factor numeric(14,4) not null default 1 check (scale_factor > 0),
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, product_variant_id) references public.product_variants(company_id, id) on delete cascade,
  foreign key (company_id, recipe_id) references public.recipes(company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id)
);
create unique index if not exists variant_recipes_primary_uq
  on public.product_variant_recipes(company_id, product_variant_id)
  where is_primary and deleted_at is null;
create index if not exists variant_recipes_variant_idx on public.product_variant_recipes(company_id, product_variant_id);
create index if not exists variant_recipes_recipe_idx on public.product_variant_recipes(company_id, recipe_id);

create table if not exists public.recipe_images (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  recipe_id uuid not null,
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
  foreign key (company_id, recipe_id) references public.recipes(company_id, id) on delete cascade
);
create unique index if not exists recipe_images_primary_uq
  on public.recipe_images(company_id, recipe_id)
  where is_primary and deleted_at is null;
create index if not exists recipe_images_recipe_idx on public.recipe_images(company_id, recipe_id, sort_order);

-- Categoria da receita é do escopo 'produto' (organiza fichas como produtos)
create or replace function app.check_recipe_category_scope() returns trigger
language plpgsql as $$
begin
  if new.category_id is not null and not exists (
    select 1 from public.categories c
    where c.company_id = new.company_id and c.id = new.category_id and c.scope = 'produto'
  ) then raise exception 'categoria_incompativel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists recipes_category_scope on public.recipes;
create trigger recipes_category_scope before insert or update on public.recipes
  for each row execute function app.check_recipe_category_scope();

-- Título padrão da seção quando não informado (rótulos do plano §2.1)
create or replace function app.fill_recipe_section_title() returns trigger
language plpgsql as $$
begin
  if new.title is null or char_length(trim(new.title)) = 0 then
    new.title := case new.kind
      when 'massa' then 'Ingredientes da receita (massa/base)'
      when 'recheio' then 'Ingredientes do recheio'
      when 'cobertura' then 'Cobertura'
      when 'calda' then 'Calda'
      when 'montagem' then 'Montagem e finalização'
      when 'embalagem' then 'Embalagem'
      else 'Outro'
    end;
  end if;
  return new;
end $$;
drop trigger if exists recipe_sections_title on public.recipe_sections;
create trigger recipe_sections_title before insert or update on public.recipe_sections
  for each row execute function app.fill_recipe_section_title();

-- Versão publicada/arquivada é imutável: só status, published_at e updated_at mudam
create or replace function app.check_recipe_version_immutable() returns trigger
language plpgsql as $$
begin
  if old.status in ('publicada','arquivada') and (
    new.id is distinct from old.id
    or new.company_id is distinct from old.company_id
    or new.recipe_id is distinct from old.recipe_id
    or new.version_number is distinct from old.version_number
    or new.yield_qty is distinct from old.yield_qty
    or new.yield_unit_code is distinct from old.yield_unit_code
    or new.yield_label is distinct from old.yield_label
    or new.net_weight_g is distinct from old.net_weight_g
    or new.density_g_per_ml is distinct from old.density_g_per_ml
    or new.prep_minutes is distinct from old.prep_minutes
    or new.oven_minutes is distinct from old.oven_minutes
    or new.rest_minutes is distinct from old.rest_minutes
    or new.instructions is distinct from old.instructions
    or new.notes is distinct from old.notes
    or new.packaging_cost is distinct from old.packaging_cost
    or new.gas_cost is distinct from old.gas_cost
    or new.energy_cost is distinct from old.energy_cost
    or new.labor_minutes is distinct from old.labor_minutes
    or new.labor_rate is distinct from old.labor_rate
    or new.markup_pct is distinct from old.markup_pct
    or new.created_by is distinct from old.created_by
    or new.created_at is distinct from old.created_at
  ) then raise exception 'versao_imutavel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists recipe_versions_immutable on public.recipe_versions;
create trigger recipe_versions_immutable before update on public.recipe_versions
  for each row execute function app.check_recipe_version_immutable();

-- Publicar exige componentes fora de rascunho (versão fixada publicada/arquivada)
create or replace function app.check_recipe_version_publish() returns trigger
language plpgsql as $$
begin
  if new.status = 'publicada' and (tg_op = 'INSERT' or old.status <> 'publicada') then
    if exists (
      select 1
      from public.recipe_sections s
      join public.recipe_items i
        on i.company_id = s.company_id and i.section_id = s.id and i.item_type = 'receita'
      join public.recipe_versions cv
        on cv.company_id = i.company_id and cv.id = i.component_version_id
      where s.company_id = new.company_id and s.recipe_version_id = new.id
        and cv.status = 'rascunho'
    ) then raise exception 'componente_em_rascunho' using errcode = '23514'; end if;
  end if;
  return new;
end $$;
drop trigger if exists recipe_versions_publish on public.recipe_versions;
create trigger recipe_versions_publish before insert or update on public.recipe_versions
  for each row execute function app.check_recipe_version_publish();

-- Seções/itens só mudam em versão rascunho (salvar rascunho com delete+insert ok)
create or replace function app.check_recipe_section_mutable() returns trigger
language plpgsql as $$
declare
  v_status text;
begin
  if tg_op in ('UPDATE','DELETE') then
    select status into v_status from public.recipe_versions
      where company_id = old.company_id and id = old.recipe_version_id;
    if v_status is not null and v_status <> 'rascunho' then
      raise exception 'versao_imutavel' using errcode = '23514';
    end if;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    select status into v_status from public.recipe_versions
      where company_id = new.company_id and id = new.recipe_version_id;
    if v_status is not null and v_status <> 'rascunho' then
      raise exception 'versao_imutavel' using errcode = '23514';
    end if;
    return new;
  end if;
  return old;
end $$;
drop trigger if exists recipe_sections_mutable on public.recipe_sections;
create trigger recipe_sections_mutable before insert or update or delete on public.recipe_sections
  for each row execute function app.check_recipe_section_mutable();

create or replace function app.check_recipe_item_mutable() returns trigger
language plpgsql as $$
declare
  v_status text;
begin
  if tg_op in ('UPDATE','DELETE') then
    select v.status into v_status
      from public.recipe_sections s
      join public.recipe_versions v
        on v.company_id = s.company_id and v.id = s.recipe_version_id
      where s.company_id = old.company_id and s.id = old.section_id;
    if v_status is not null and v_status <> 'rascunho' then
      raise exception 'versao_imutavel' using errcode = '23514';
    end if;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    select v.status into v_status
      from public.recipe_sections s
      join public.recipe_versions v
        on v.company_id = s.company_id and v.id = s.recipe_version_id
      where s.company_id = new.company_id and s.id = new.section_id;
    if v_status is not null and v_status <> 'rascunho' then
      raise exception 'versao_imutavel' using errcode = '23514';
    end if;
    return new;
  end if;
  return old;
end $$;
drop trigger if exists recipe_items_mutable on public.recipe_items;
create trigger recipe_items_mutable before insert or update or delete on public.recipe_items
  for each row execute function app.check_recipe_item_mutable();

-- Anti-ciclo: componente não pode alcançar a receita-mãe seguindo TODAS as
-- versões da empresa (rascunho e publicada/arquivada). Caminho com array
-- evita recursão infinita se já existir ciclo gravado por fora do trigger.
create or replace function app.check_recipe_item_cycle() returns trigger
language plpgsql as $$
declare
  v_mother_recipe_id uuid;
begin
  if new.item_type <> 'receita' then return new; end if;
  select v.recipe_id into v_mother_recipe_id
    from public.recipe_sections s
    join public.recipe_versions v
      on v.company_id = s.company_id and v.id = s.recipe_version_id
    where s.company_id = new.company_id and s.id = new.section_id;
  if v_mother_recipe_id is null then return new; end if; -- FK composta barra depois
  if new.component_recipe_id = v_mother_recipe_id then
    raise exception 'receita_ciclo' using errcode = '23514';
  end if;
  if exists (
    with recursive reachable(recipe_id, path) as (
      select new.component_recipe_id, array[new.component_recipe_id]
      union all
      select i.component_recipe_id, r.path || i.component_recipe_id
        from reachable r
        join public.recipe_versions v
          on v.company_id = new.company_id and v.recipe_id = r.recipe_id
        join public.recipe_sections s
          on s.company_id = new.company_id and s.recipe_version_id = v.id
        join public.recipe_items i
          on i.company_id = new.company_id and i.section_id = s.id
         and i.item_type = 'receita' and i.id <> new.id
        where not (i.component_recipe_id = any(r.path))
    )
    select 1 from reachable where recipe_id = v_mother_recipe_id
  ) then raise exception 'receita_ciclo' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists recipe_items_cycle on public.recipe_items;
create trigger recipe_items_cycle before insert or update on public.recipe_items
  for each row execute function app.check_recipe_item_cycle();

-- RLS padrão da Fase 1. Tabelas com deleted_at: soft delete só owner/admin.
-- Delete (hard) só owner/admin em todas; escrita owner/admin/member; leitura membro.
do $$ declare t text; begin
  foreach t in array array['recipes','product_variant_recipes','recipe_images'] loop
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
  foreach t in array array['recipe_versions','recipe_sections','recipe_items'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function app.touch_updated_at()', t, t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format('create policy %I_select on public.%I for select to authenticated using (app.is_company_member(company_id))', t, t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format('create policy %I_insert on public.%I for insert to authenticated with check (app.has_company_role(company_id, array[''owner'',''admin'',''member'']))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format('create policy %I_update on public.%I for update to authenticated using (app.has_company_role(company_id, array[''owner'',''admin'',''member''])) with check (app.has_company_role(company_id, array[''owner'',''admin'',''member'']))', t, t);
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format('create policy %I_delete on public.%I for delete to authenticated using (app.has_company_role(company_id, array[''owner'',''admin'']))', t, t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
