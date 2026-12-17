-- GestConfeita Fase 3 · campos novos na ficha/variação, snapshots de
-- precificação, fila de revisões, histórico de preço da variação e
-- endurecimento do histórico de preço de ingrediente (plano §3.2–§3.5).
-- Snapshots e históricos são imutáveis pela aplicação (sem policy/grant de
-- update/delete + trigger). Aplicar preço é só owner/admin; salvar simulação
-- e revisar é owner/admin/member; leitura é de qualquer membro.

-- ---------------------------------------------------------------- ficha
-- Água, consumos de utilidades (exclusivos com o valor manual), perda
-- anulável (nulo = padrão da empresa) e valor/hora anulável (nulo = padrão
-- da empresa). Padrões zero/nulo: fichas existentes não mudam de custo.
alter table public.recipe_versions
  add column if not exists water_cost numeric(12,2) not null default 0
    check (water_cost >= 0),
  add column if not exists water_liters numeric(14,4)
    check (water_liters is null or water_liters >= 0),
  add column if not exists energy_kwh numeric(14,4)
    check (energy_kwh is null or energy_kwh >= 0),
  add column if not exists gas_kg numeric(14,4)
    check (gas_kg is null or gas_kg >= 0),
  add column if not exists loss_pct numeric(9,4)
    check (loss_pct is null or (loss_pct >= 0 and loss_pct < 100));
alter table public.recipe_versions alter column labor_rate drop not null;
alter table public.recipe_versions alter column labor_rate set default null;

do $$ begin
  -- Utilidade em um modo só: consumo informado => valor manual zerado.
  if not exists (select 1 from pg_constraint
    where conname = 'recipe_versions_water_mode_check'
      and conrelid = 'public.recipe_versions'::regclass) then
    alter table public.recipe_versions
      add constraint recipe_versions_water_mode_check
      check (water_liters is null or water_cost = 0);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'recipe_versions_energy_mode_check'
      and conrelid = 'public.recipe_versions'::regclass) then
    alter table public.recipe_versions
      add constraint recipe_versions_energy_mode_check
      check (energy_kwh is null or energy_cost = 0);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'recipe_versions_gas_mode_check'
      and conrelid = 'public.recipe_versions'::regclass) then
    alter table public.recipe_versions
      add constraint recipe_versions_gas_mode_check
      check (gas_kg is null or gas_cost = 0);
  end if;
end $$;

-- Imutabilidade da versão publicada/arquivada passa a cobrir os campos novos
-- (mesma função da migração 006, estendida).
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
    or new.water_cost is distinct from old.water_cost
    or new.water_liters is distinct from old.water_liters
    or new.energy_kwh is distinct from old.energy_kwh
    or new.gas_kg is distinct from old.gas_kg
    or new.loss_pct is distinct from old.loss_pct
    or new.labor_minutes is distinct from old.labor_minutes
    or new.labor_rate is distinct from old.labor_rate
    or new.markup_pct is distinct from old.markup_pct
    or new.created_by is distinct from old.created_by
    or new.created_at is distinct from old.created_at
  ) then raise exception 'versao_imutavel' using errcode = '23514'; end if;
  return new;
end $$;

-- ------------------------------------------------------------- variação
alter table public.product_variants
  add column if not exists target_markup_pct numeric(7,2)
    check (target_markup_pct is null
      or (target_markup_pct >= 0 and target_markup_pct <= 500)),
  add column if not exists pricing_payment_method_id uuid;

do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'product_variants_pricing_payment_fk'
      and conrelid = 'public.product_variants'::regclass) then
    alter table public.product_variants
      add constraint product_variants_pricing_payment_fk
      foreign key (company_id, pricing_payment_method_id)
      references public.pricing_setting_items(company_id, id);
  end if;
end $$;

create or replace function app.check_variant_payment_method() returns trigger
language plpgsql as $$
begin
  if new.pricing_payment_method_id is not null and not exists (
    select 1 from public.pricing_setting_items i
    where i.company_id = new.company_id
      and i.id = new.pricing_payment_method_id
      and i.kind = 'taxa_pagamento'
  ) then raise exception 'metodo_pagamento_invalido' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists product_variants_payment_method on public.product_variants;
create trigger product_variants_payment_method
  before insert or update on public.product_variants
  for each row execute function app.check_variant_payment_method();

-- ------------------------------------------------- snapshots de precificação
-- Foto imutável da conta (plano §3.3). Totais numeric(16,6) e unitários
-- numeric(16,6): precisão acima do mínimo do §2.8; detail guarda o exato.
create table if not exists public.pricing_snapshots (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_variant_id uuid not null,
  recipe_id uuid,
  recipe_version_id uuid,
  pricing_setting_id uuid,
  payment_method_item_id uuid,
  reason text not null
    check (reason in ('simulacao_salva','aplicacao','manual','revisao')),
  calculated_at timestamptz not null default now(),
  is_complete boolean not null default true,
  scale_factor numeric(14,4) not null default 1 check (scale_factor > 0),
  yield_qty numeric(14,4) check (yield_qty is null or yield_qty > 0),
  markup_pct numeric(7,2) not null default 0
    check (markup_pct >= 0 and markup_pct <= 500),
  items_cost numeric(16,6) check (items_cost is null or items_cost >= 0),
  loss_cost numeric(16,6) check (loss_cost is null or loss_cost >= 0),
  direct_cost numeric(16,6) check (direct_cost is null or direct_cost >= 0),
  production_cost numeric(16,6)
    check (production_cost is null or production_cost >= 0),
  indirect_cost numeric(16,6)
    check (indirect_cost is null or indirect_cost >= 0),
  full_cost numeric(16,6) check (full_cost is null or full_cost >= 0),
  unit_full_cost numeric(16,6)
    check (unit_full_cost is null or unit_full_cost >= 0),
  tax_pct numeric(9,4) not null default 0 check (tax_pct >= 0),
  payment_fee_pct numeric(9,4) not null default 0 check (payment_fee_pct >= 0),
  commission_pct numeric(9,4) not null default 0 check (commission_pct >= 0),
  fixed_fee numeric(14,4) not null default 0 check (fixed_fee >= 0),
  minimum_price numeric(16,6)
    check (minimum_price is null or minimum_price >= 0),
  suggested_price numeric(16,6)
    check (suggested_price is null or suggested_price >= 0),
  suggested_unit_price numeric(16,6)
    check (suggested_unit_price is null or suggested_unit_price >= 0),
  current_price_before numeric(14,4)
    check (current_price_before is null or current_price_before >= 0),
  applied_price numeric(14,4)
    check (applied_price is null or applied_price >= 0),
  estimated_profit numeric(16,6),
  contribution_margin numeric(16,6),
  contribution_margin_pct numeric(12,4),
  profit_margin_pct numeric(12,4),
  realized_markup_pct numeric(12,4),
  detail jsonb not null default '{}'::jsonb,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id),
  foreign key (company_id, recipe_id, recipe_version_id)
    references public.recipe_versions(company_id, recipe_id, id),
  foreign key (company_id, pricing_setting_id)
    references public.pricing_settings(company_id, id),
  foreign key (company_id, payment_method_item_id)
    references public.pricing_setting_items(company_id, id),
  check ((recipe_id is null) = (recipe_version_id is null))
);
create index if not exists pricing_snapshots_variant_idx
  on public.pricing_snapshots(company_id, product_variant_id, calculated_at desc);
create index if not exists pricing_snapshots_setting_idx
  on public.pricing_snapshots(company_id, pricing_setting_id, calculated_at desc);

-- Método do snapshot é taxa_pagamento e, havendo configuração, item dela.
create or replace function app.check_pricing_snapshot_payment() returns trigger
language plpgsql as $$
begin
  if new.payment_method_item_id is not null and not exists (
    select 1 from public.pricing_setting_items i
    where i.company_id = new.company_id
      and i.id = new.payment_method_item_id
      and i.kind = 'taxa_pagamento'
      and (new.pricing_setting_id is null
           or i.pricing_setting_id = new.pricing_setting_id)
  ) then raise exception 'metodo_pagamento_invalido' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists pricing_snapshots_payment on public.pricing_snapshots;
create trigger pricing_snapshots_payment
  before insert on public.pricing_snapshots
  for each row execute function app.check_pricing_snapshot_payment();

create or replace function app.check_pricing_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
drop trigger if exists pricing_snapshots_immutable on public.pricing_snapshots;
create trigger pricing_snapshots_immutable
  before update or delete on public.pricing_snapshots
  for each row execute function app.check_pricing_immutable();

alter table public.pricing_snapshots enable row level security;
drop policy if exists pricing_snapshots_select on public.pricing_snapshots;
create policy pricing_snapshots_select on public.pricing_snapshots
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists pricing_snapshots_insert on public.pricing_snapshots;
create policy pricing_snapshots_insert on public.pricing_snapshots
  for insert to authenticated
  with check (
    (reason in ('simulacao_salva','revisao')
      and app.has_company_role(company_id, array['owner','admin','member']))
    or (reason in ('aplicacao','manual')
      and app.has_company_role(company_id, array['owner','admin']))
  );
-- Sem policy de update/delete de propósito (imutável pela aplicação).
revoke update, delete on public.pricing_snapshots from authenticated;
grant select, insert on public.pricing_snapshots to authenticated;

-- ------------------------------------------------------------ revisões
create table if not exists public.pricing_reviews (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_variant_id uuid not null,
  trigger_kind text not null
    check (trigger_kind in
      ('preco_ingrediente','configuracao','nova_versao_receita','vinculo_escala')),
  trigger_ref_id uuid not null,
  status text not null default 'pendente'
    check (status in ('pendente','revisada','descartada')),
  full_cost_before numeric(16,6)
    check (full_cost_before is null or full_cost_before >= 0),
  full_cost_after numeric(16,6)
    check (full_cost_after is null or full_cost_after >= 0),
  suggested_before numeric(16,6)
    check (suggested_before is null or suggested_before >= 0),
  suggested_after numeric(16,6)
    check (suggested_after is null or suggested_after >= 0),
  current_price numeric(14,4)
    check (current_price is null or current_price >= 0),
  estimated_profit_after numeric(16,6),
  created_by uuid references public.profiles(id),
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, trigger_kind, trigger_ref_id, product_variant_id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id)
);
create index if not exists pricing_reviews_status_idx
  on public.pricing_reviews(company_id, status, created_at desc);
create index if not exists pricing_reviews_variant_idx
  on public.pricing_reviews(company_id, product_variant_id, created_at desc);

-- Só a resolução muda: pendente -> revisada|descartada (terminal), com
-- reviewed_by/reviewed_at preenchidos se a aplicação não informar.
create or replace function app.check_pricing_review_update() returns trigger
language plpgsql as $$
begin
  if old.status <> 'pendente' then
    raise exception 'revisao_encerrada' using errcode = '23514';
  end if;
  if new.status not in ('revisada','descartada') then
    raise exception 'revisao_invalida' using errcode = '23514';
  end if;
  if new.id is distinct from old.id
    or new.company_id is distinct from old.company_id
    or new.product_variant_id is distinct from old.product_variant_id
    or new.trigger_kind is distinct from old.trigger_kind
    or new.trigger_ref_id is distinct from old.trigger_ref_id
    or new.full_cost_before is distinct from old.full_cost_before
    or new.full_cost_after is distinct from old.full_cost_after
    or new.suggested_before is distinct from old.suggested_before
    or new.suggested_after is distinct from old.suggested_after
    or new.current_price is distinct from old.current_price
    or new.estimated_profit_after is distinct from old.estimated_profit_after
    or new.created_by is distinct from old.created_by
    or new.created_at is distinct from old.created_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  if new.reviewed_by is null then new.reviewed_by := app.current_user_id(); end if;
  if new.reviewed_at is null then new.reviewed_at := now(); end if;
  return new;
end $$;
drop trigger if exists pricing_reviews_update_guard on public.pricing_reviews;
create trigger pricing_reviews_update_guard
  before update on public.pricing_reviews
  for each row execute function app.check_pricing_review_update();
drop trigger if exists pricing_reviews_immutable on public.pricing_reviews;
create trigger pricing_reviews_immutable
  before delete on public.pricing_reviews
  for each row execute function app.check_pricing_immutable();

drop trigger if exists pricing_reviews_touch on public.pricing_reviews;
create trigger pricing_reviews_touch before update on public.pricing_reviews
  for each row execute function app.touch_updated_at();
alter table public.pricing_reviews enable row level security;
drop policy if exists pricing_reviews_select on public.pricing_reviews;
create policy pricing_reviews_select on public.pricing_reviews
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists pricing_reviews_insert on public.pricing_reviews;
create policy pricing_reviews_insert on public.pricing_reviews
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists pricing_reviews_update on public.pricing_reviews;
create policy pricing_reviews_update on public.pricing_reviews
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(company_id, array['owner','admin','member']));
-- Sem policy de delete de propósito.
revoke delete on public.pricing_reviews from authenticated;
grant select, insert, update on public.pricing_reviews to authenticated;

-- ------------------------------------------- histórico de preço da variação
create table if not exists public.product_variant_price_history (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  product_variant_id uuid not null,
  old_price numeric(14,4) check (old_price is null or old_price >= 0),
  new_price numeric(14,4) not null check (new_price >= 0),
  source text not null
    check (source in ('aplicacao_sugerido','manual','migracao')),
  pricing_snapshot_id uuid,
  reason text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id),
  foreign key (company_id, pricing_snapshot_id)
    references public.pricing_snapshots(company_id, id),
  -- Preço manual exige motivo; aplicação do sugerido exige o snapshot da conta.
  check (source <> 'manual'
    or (reason is not null and char_length(trim(reason)) > 0)),
  check (source <> 'aplicacao_sugerido' or pricing_snapshot_id is not null)
);
create index if not exists variant_price_history_variant_idx
  on public.product_variant_price_history
    (company_id, product_variant_id, created_at desc);

-- Snapshot referenciado precisa ser da mesma variação.
create or replace function app.check_variant_price_history_snapshot()
returns trigger
language plpgsql as $$
begin
  if new.pricing_snapshot_id is not null and not exists (
    select 1 from public.pricing_snapshots s
    where s.company_id = new.company_id
      and s.id = new.pricing_snapshot_id
      and s.product_variant_id = new.product_variant_id
  ) then raise exception 'snapshot_incompativel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists variant_price_history_snapshot
  on public.product_variant_price_history;
create trigger variant_price_history_snapshot
  before insert on public.product_variant_price_history
  for each row execute function app.check_variant_price_history_snapshot();
drop trigger if exists variant_price_history_immutable
  on public.product_variant_price_history;
create trigger variant_price_history_immutable
  before update or delete on public.product_variant_price_history
  for each row execute function app.check_pricing_immutable();

alter table public.product_variant_price_history enable row level security;
drop policy if exists variant_price_history_select
  on public.product_variant_price_history;
create policy variant_price_history_select
  on public.product_variant_price_history
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists variant_price_history_insert
  on public.product_variant_price_history;
create policy variant_price_history_insert
  on public.product_variant_price_history
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin']));
-- Sem policy de update/delete de propósito (imutável pela aplicação).
revoke update, delete on public.product_variant_price_history from authenticated;
grant select, insert on public.product_variant_price_history to authenticated;

-- ------------------------------- histórico de preço de ingrediente (§3.4)
alter table public.ingredient_price_history
  add column if not exists valid_to timestamptz,
  add column if not exists notes text,
  add column if not exists created_by uuid references public.profiles(id),
  add column if not exists supersedes_id uuid;

alter table public.ingredient_price_history
  drop constraint if exists ingredient_price_history_source_check;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'ingredient_price_history_source_check'
      and conrelid = 'public.ingredient_price_history'::regclass) then
    alter table public.ingredient_price_history
      add constraint ingredient_price_history_source_check
      check (source in ('cadastro','compra','migracao','correcao'));
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'ingredient_price_history_valid_range_check'
      and conrelid = 'public.ingredient_price_history'::regclass) then
    alter table public.ingredient_price_history
      add constraint ingredient_price_history_valid_range_check
      check (valid_to is null or valid_to > valid_from);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'ingredient_price_history_supersedes_fk'
      and conrelid = 'public.ingredient_price_history'::regclass) then
    alter table public.ingredient_price_history
      add constraint ingredient_price_history_supersedes_fk
      foreign key (company_id, supersedes_id)
      references public.ingredient_price_history(company_id, id);
  end if;
  if not exists (select 1 from pg_constraint
    where conname = 'ingredient_price_history_supersedes_self_check'
      and conrelid = 'public.ingredient_price_history'::regclass) then
    alter table public.ingredient_price_history
      add constraint ingredient_price_history_supersedes_self_check
      check (supersedes_id is null or supersedes_id <> id);
  end if;
end $$;
create index if not exists price_history_validity_idx
  on public.ingredient_price_history
    (company_id, ingredient_id, valid_from desc, valid_to);

-- Histórico não se edita nem apaga: correção é registro novo (supersedes_id)
-- encerrando a vigência do anterior. Único update permitido: valid_to de
-- nulo para um instante (e o updated_at do touch).
create or replace function app.check_ingredient_price_history_immutable()
returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if old.valid_to is not null
    or new.valid_to is null
    or new.id is distinct from old.id
    or new.company_id is distinct from old.company_id
    or new.ingredient_id is distinct from old.ingredient_id
    or new.supplier_id is distinct from old.supplier_id
    or new.purchase_qty is distinct from old.purchase_qty
    or new.purchase_unit_code is distinct from old.purchase_unit_code
    or new.purchase_price is distinct from old.purchase_price
    or new.unit_cost_base is distinct from old.unit_cost_base
    or new.source is distinct from old.source
    or new.valid_from is distinct from old.valid_from
    or new.notes is distinct from old.notes
    or new.created_by is distinct from old.created_by
    or new.supersedes_id is distinct from old.supersedes_id
    or new.created_at is distinct from old.created_at
    or new.deleted_at is distinct from old.deleted_at
  then raise exception 'registro_imutavel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists ingredient_price_history_immutable
  on public.ingredient_price_history;
create trigger ingredient_price_history_immutable
  before update or delete on public.ingredient_price_history
  for each row execute function app.check_ingredient_price_history_immutable();

-- Registrar preço: owner/admin/member (viewer não), como nas Fases 1–2.
-- Update só para encerrar vigência (trigger acima); delete sem policy/grant.
drop policy if exists ingredient_price_history_delete
  on public.ingredient_price_history;
revoke delete on public.ingredient_price_history from authenticated;
