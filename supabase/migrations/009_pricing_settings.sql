-- GestConfeita Fase 3 · configurações de precificação versionadas por empresa
-- Convenções das Fases 1–2: uuid, company_id em tudo, FKs compostas
-- (company_id, id), RLS por papel. Configurar é só owner/admin; leitura é de
-- qualquer membro. Versão ativa/arquivada é imutável (editar = clonar para
-- rascunho); no máximo uma versão ativa por empresa (índice único parcial).
-- Percentuais de configuração: numeric(9,4) (até 4 casas, plano §2.8);
-- markup desejado: numeric(7,2), 0–500 (regra validada, lucro sobre o custo).

create table if not exists public.pricing_settings (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  version_number int not null check (version_number > 0),
  status text not null default 'rascunho'
    check (status in ('rascunho','ativa','arquivada')),
  valid_from timestamptz,
  valid_to timestamptz,
  default_markup_pct numeric(7,2) not null default 0
    check (default_markup_pct >= 0 and default_markup_pct <= 500),
  default_loss_pct numeric(9,4) not null default 0
    check (default_loss_pct >= 0 and default_loss_pct < 100),
  labor_rate_default numeric(12,4)
    check (labor_rate_default is null or labor_rate_default >= 0),
  labor_charges_pct numeric(9,4) not null default 0
    check (labor_charges_pct >= 0),
  energy_tariff_per_kwh numeric(14,6)
    check (energy_tariff_per_kwh is null or energy_tariff_per_kwh >= 0),
  gas_tariff_per_kg numeric(14,6)
    check (gas_tariff_per_kg is null or gas_tariff_per_kg >= 0),
  water_tariff_per_liter numeric(14,6)
    check (water_tariff_per_liter is null or water_tariff_per_liter >= 0),
  indirect_method text not null default 'percentual_producao'
    check (indirect_method in
      ('percentual_producao','valor_unidade','valor_hora','bolo_mensal')),
  indirect_pct numeric(9,4)
    check (indirect_pct is null or indirect_pct >= 0),
  indirect_per_unit numeric(14,6)
    check (indirect_per_unit is null or indirect_per_unit >= 0),
  indirect_per_hour numeric(14,6)
    check (indirect_per_hour is null or indirect_per_hour >= 0),
  expected_monthly_units numeric(14,4)
    check (expected_monthly_units is null or expected_monthly_units > 0),
  expected_monthly_hours numeric(14,4)
    check (expected_monthly_hours is null or expected_monthly_hours > 0),
  -- FK composta para pricing_setting_items adicionada após criar os itens.
  default_payment_method_id uuid,
  rounding_mode text not null default 'half_up'
    check (rounding_mode in ('half_up','para_cima','comercial')),
  notes text,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, version_number),
  check (valid_to is null or valid_from is null or valid_to > valid_from),
  -- Método de rateio exige o campo do método preenchido (plano §4.2).
  -- bolo_mensal rateia por unidades OU por horas: exatamente uma base.
  check (
    (indirect_method = 'percentual_producao' and indirect_pct is not null)
    or (indirect_method = 'valor_unidade' and indirect_per_unit is not null)
    or (indirect_method = 'valor_hora' and indirect_per_hour is not null)
    or (indirect_method = 'bolo_mensal'
        and ((expected_monthly_units is not null)
             <> (expected_monthly_hours is not null)))
  )
);
create unique index if not exists pricing_settings_one_active_uq
  on public.pricing_settings(company_id) where status = 'ativa';
create index if not exists pricing_settings_company_status_idx
  on public.pricing_settings(company_id, status, version_number desc);

create table if not exists public.pricing_setting_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  pricing_setting_id uuid not null,
  kind text not null
    check (kind in ('imposto','taxa_pagamento','comissao','despesa_indireta')),
  name text not null check (char_length(trim(name)) > 0),
  -- rate_pct: % sobre o PREÇO BRUTO (imposto/taxa/comissão), nunca sobre custo.
  rate_pct numeric(9,4),
  -- fixed_fee: R$ por transação (só taxa_pagamento; informar 0 se não houver).
  fixed_fee numeric(14,4),
  -- monthly_amount: R$ mensal da despesa indireta (só despesa_indireta).
  monthly_amount numeric(14,2),
  is_active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, pricing_setting_id)
    references public.pricing_settings(company_id, id) on delete cascade,
  check (
    (kind in ('imposto','comissao')
      and rate_pct is not null and rate_pct >= 0 and rate_pct < 100
      and fixed_fee is null and monthly_amount is null)
    or (kind = 'taxa_pagamento'
      and rate_pct is not null and rate_pct >= 0 and rate_pct < 100
      and fixed_fee is not null and fixed_fee >= 0
      and monthly_amount is null)
    or (kind = 'despesa_indireta'
      and monthly_amount is not null and monthly_amount >= 0
      and rate_pct is null and fixed_fee is null)
  )
);
create unique index if not exists pricing_setting_items_name_uq
  on public.pricing_setting_items
    (company_id, pricing_setting_id, kind, lower(name));
create index if not exists pricing_setting_items_setting_idx
  on public.pricing_setting_items(company_id, pricing_setting_id, kind, sort_order);

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'pricing_settings_default_payment_fk'
      and conrelid = 'public.pricing_settings'::regclass
  ) then
    alter table public.pricing_settings
      add constraint pricing_settings_default_payment_fk
      foreign key (company_id, default_payment_method_id)
      references public.pricing_setting_items(company_id, id)
      deferrable initially deferred;
  end if;
end $$;

-- Método padrão precisa ser item taxa_pagamento DESTA versão de configuração.
create or replace function app.check_pricing_default_payment() returns trigger
language plpgsql as $$
begin
  if new.default_payment_method_id is not null and not exists (
    select 1 from public.pricing_setting_items i
    where i.company_id = new.company_id
      and i.id = new.default_payment_method_id
      and i.pricing_setting_id = new.id
      and i.kind = 'taxa_pagamento'
  ) then raise exception 'metodo_pagamento_invalido' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists pricing_settings_default_payment on public.pricing_settings;
create trigger pricing_settings_default_payment
  before insert or update on public.pricing_settings
  for each row execute function app.check_pricing_default_payment();

-- Imutabilidade: ativa/arquivada não mudam de conteúdo. Transições válidas:
-- rascunho -> ativa | arquivada; ativa -> arquivada (só status/valid_to).
-- Arquivada é terminal (reativar = clonar para novo rascunho e ativar).
create or replace function app.check_pricing_setting_immutable() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'rascunho' then
      raise exception 'configuracao_imutavel' using errcode = '23514';
    end if;
    return old;
  end if;
  if old.status = 'arquivada' and new.status <> 'arquivada' then
    raise exception 'configuracao_imutavel' using errcode = '23514';
  end if;
  if old.status = 'ativa' and new.status not in ('ativa','arquivada') then
    raise exception 'configuracao_imutavel' using errcode = '23514';
  end if;
  if old.status in ('ativa','arquivada') and (
    new.id is distinct from old.id
    or new.company_id is distinct from old.company_id
    or new.version_number is distinct from old.version_number
    or new.valid_from is distinct from old.valid_from
    or (old.status = 'arquivada' and new.valid_to is distinct from old.valid_to)
    or new.default_markup_pct is distinct from old.default_markup_pct
    or new.default_loss_pct is distinct from old.default_loss_pct
    or new.labor_rate_default is distinct from old.labor_rate_default
    or new.labor_charges_pct is distinct from old.labor_charges_pct
    or new.energy_tariff_per_kwh is distinct from old.energy_tariff_per_kwh
    or new.gas_tariff_per_kg is distinct from old.gas_tariff_per_kg
    or new.water_tariff_per_liter is distinct from old.water_tariff_per_liter
    or new.indirect_method is distinct from old.indirect_method
    or new.indirect_pct is distinct from old.indirect_pct
    or new.indirect_per_unit is distinct from old.indirect_per_unit
    or new.indirect_per_hour is distinct from old.indirect_per_hour
    or new.expected_monthly_units is distinct from old.expected_monthly_units
    or new.expected_monthly_hours is distinct from old.expected_monthly_hours
    or new.default_payment_method_id is distinct from old.default_payment_method_id
    or new.rounding_mode is distinct from old.rounding_mode
    or new.notes is distinct from old.notes
    or new.created_by is distinct from old.created_by
    or new.created_at is distinct from old.created_at
  ) then raise exception 'configuracao_imutavel' using errcode = '23514'; end if;
  return new;
end $$;
drop trigger if exists pricing_settings_immutable on public.pricing_settings;
create trigger pricing_settings_immutable
  before update or delete on public.pricing_settings
  for each row execute function app.check_pricing_setting_immutable();

-- Itens só mudam enquanto a versão é rascunho (como seções/itens da ficha).
create or replace function app.check_pricing_item_mutable() returns trigger
language plpgsql as $$
declare
  v_status text;
begin
  if tg_op in ('UPDATE','DELETE') then
    select status into v_status from public.pricing_settings
      where company_id = old.company_id and id = old.pricing_setting_id;
    if v_status is not null and v_status <> 'rascunho' then
      raise exception 'configuracao_imutavel' using errcode = '23514';
    end if;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    select status into v_status from public.pricing_settings
      where company_id = new.company_id and id = new.pricing_setting_id;
    if v_status is not null and v_status <> 'rascunho' then
      raise exception 'configuracao_imutavel' using errcode = '23514';
    end if;
    return new;
  end if;
  return old;
end $$;
drop trigger if exists pricing_setting_items_mutable on public.pricing_setting_items;
create trigger pricing_setting_items_mutable
  before insert or update or delete on public.pricing_setting_items
  for each row execute function app.check_pricing_item_mutable();

-- RLS (plano §3.5): leitura de qualquer membro; configurar só owner/admin.
do $$ declare t text; begin
  foreach t in array array['pricing_settings','pricing_setting_items'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function app.touch_updated_at()', t, t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format('create policy %I_select on public.%I for select to authenticated using (app.is_company_member(company_id))', t, t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format('create policy %I_insert on public.%I for insert to authenticated with check (app.has_company_role(company_id, array[''owner'',''admin'']))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format('create policy %I_update on public.%I for update to authenticated using (app.has_company_role(company_id, array[''owner'',''admin''])) with check (app.has_company_role(company_id, array[''owner'',''admin'']))', t, t);
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format('create policy %I_delete on public.%I for delete to authenticated using (app.has_company_role(company_id, array[''owner'',''admin'']))', t, t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
