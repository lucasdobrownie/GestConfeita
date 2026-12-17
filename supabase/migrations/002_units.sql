-- Unidades de referência (somente leitura para a aplicação)
create table if not exists public.units (
  code text primary key,
  dimension text not null check (dimension in ('massa','volume','contagem')),
  factor_to_base numeric(14,6) not null check (factor_to_base > 0),
  label text not null
);
insert into public.units(code, dimension, factor_to_base, label) values
  ('g','massa',1,'grama'), ('kg','massa',1000,'quilograma'),
  ('ml','volume',1,'mililitro'), ('l','volume',1000,'litro'),
  ('un','contagem',1,'unidade')
on conflict (code) do update set dimension=excluded.dimension, factor_to_base=excluded.factor_to_base, label=excluded.label;
alter table public.units enable row level security;
drop policy if exists units_select on public.units;
create policy units_select on public.units for select to authenticated using (true);
grant select on public.units to authenticated;
