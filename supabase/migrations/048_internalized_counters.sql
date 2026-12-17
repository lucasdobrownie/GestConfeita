-- GestConfeita · Etapa 2, subetapa 2.8 · 048 — contadores
-- internalizados: número de documento nasce no banco, na
-- transição de emissão, sem função chamável nem grant de
-- tabela contador para papel da aplicação.
--
-- Desenho:
-- * Tabelas contador (sales_document_counters,
--   production_order_counters, purchase_order_counters) sem
--   nenhum grant de aplicação (anon/authenticated/loja/
--   servidor/provedor). Quem escreve é o trigger definer do
--   dono; a guarda de incremento (035) continua valendo.
-- * sales_orders: trigger BEFORE INSERT/UPDATE aloca só na
--   emissão — orçamento emitido (status fora de rascunho/
--   cancelado sem número) ganha quote_number; encomenda sem
--   order_number ganha o seu. Ano vem do documento quando
--   informado (TS passa o ano no fuso da empresa; legado
--   passa o ano histórico) ou do relógio no fuso da empresa.
--   Rascunho numerado por papel da aplicação é rejeitado;
--   número explícito em emissão por papel da aplicação é
--   rejeitado (quem numera é o trigger); alteração de número
--   emitido segue rejeitada pela guarda da 017. Bootstrap/
--   legado interno (sem papel assumido, capacidade da 043)
--   pode inserir número explícito — fixtures e manutenção.
-- * production_orders: BEFORE INSERT aloca quando o número
--   vem nulo; explícito por papel da aplicação rejeitado;
--   bootstrap pode explícito. Replay/idempotência não aloca:
--   o TS confere a chave antes de inserir e o trigger só
--   roda em INSERT novo (UPDATE nunca renumera).
-- * app.next_sales_document_number /
--   app.next_production_order_number são removidas: nenhum
--   chamador pode queimar número sem emitir documento.
--
-- Revokes condicionais ao catálogo (WARNING reprova no
-- migrador). Asserção final aborta se regressão ficar de pé.
set role app_owner;

-- Backfill: contador nunca atrás do maior número já emitido
-- (legado/bootstrap explícito não avançava o contador).
alter table public.sales_document_counters
  disable trigger sales_document_counters_guard;
insert into public.sales_document_counters(
  company_id, document_kind, year, next_number)
select company_id, 'encomenda', order_year, max(order_number) + 1
from public.sales_orders
where order_number is not null and order_year is not null
group by company_id, order_year
on conflict (company_id, document_kind, year)
do update set next_number = greatest(
  public.sales_document_counters.next_number,
  excluded.next_number);
insert into public.sales_document_counters(
  company_id, document_kind, year, next_number)
select company_id, 'orcamento', quote_year, max(quote_number) + 1
from public.sales_orders
where quote_number is not null and quote_year is not null
group by company_id, quote_year
on conflict (company_id, document_kind, year)
do update set next_number = greatest(
  public.sales_document_counters.next_number,
  excluded.next_number);
alter table public.sales_document_counters
  enable trigger sales_document_counters_guard;
alter table public.production_order_counters
  disable trigger production_order_counters_guard;
insert into public.production_order_counters(
  company_id, year, next_number)
select company_id, order_year, max(order_number) + 1
from public.production_orders
where order_number is not null and order_year is not null
group by company_id, order_year
on conflict (company_id, year)
do update set next_number = greatest(
  public.production_order_counters.next_number,
  excluded.next_number);
alter table public.production_order_counters
  enable trigger production_order_counters_guard;

-- ------------------------------------------ alocação interna
-- Sem EXECUTE para a aplicação: só os triggers abaixo chamam
-- (definer do dono). Incremento atômico idêntico ao das
-- funções removidas; a guarda da 035 confere +1.
create or replace function app.allocate_document_number(
  p_company_id uuid, p_kind text, p_year int)
returns int
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_number int;
begin
  if p_kind not in ('orcamento', 'encomenda')
     or p_year not between 2000 and 2100 then
    raise exception 'contador_invalido' using errcode = '23514';
  end if;
  insert into public.sales_document_counters(
    company_id, document_kind, year, next_number)
  values (p_company_id, p_kind, p_year, 2)
  on conflict (company_id, document_kind, year)
  do update set next_number =
    public.sales_document_counters.next_number + 1
  returning next_number - 1 into v_number;
  return v_number;
end $$;

create or replace function app.allocate_production_number(
  p_company_id uuid, p_year int)
returns int
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_number int;
begin
  if p_year not between 2000 and 2100 then
    raise exception 'contador_invalido' using errcode = '23514';
  end if;
  alter table public.production_order_counters
  disable trigger production_order_counters_guard;
insert into public.production_order_counters(
    company_id, year, next_number)
  values (p_company_id, p_year, 2)
  on conflict (company_id, year)
  do update set next_number =
    public.production_order_counters.next_number + 1
  returning next_number - 1 into v_number;
  return v_number;
end $$;

revoke all on function
  app.allocate_document_number(uuid, text, int),
  app.allocate_production_number(uuid, int)
  from public, anon, authenticated, storefront_server,
       app_server, app_job;

-- Ano corrente no fuso da empresa (sem chamar
-- company_timezone: ela é oráculo de ator e o trigger roda
-- também no bootstrap).
create or replace function app.company_current_year(
  p_company_id uuid)
returns int
language sql stable security definer
set search_path = public, pg_temp as $$
  select extract(year from now() at time zone coalesce(
    (select s.timezone from public.company_sales_settings s
     where s.company_id = p_company_id
       and exists (select 1 from pg_timezone_names z
                   where z.name = s.timezone)),
    'America/Recife'))::int
$$;
revoke all on function app.company_current_year(uuid)
  from public, anon, authenticated, storefront_server,
       app_server, app_job;

-- --------------------------------------------- sales_orders
create or replace function app.assign_sales_document_number()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_app boolean := coalesce(current_setting('role', true), '')
    in ('authenticated', 'storefront_server');
begin
  if tg_op = 'INSERT' then
    if new.status = 'orcamento_rascunho' then
      if v_app and (new.quote_number is not null
                    or new.order_number is not null) then
        raise exception 'rascunho_numerado' using errcode = '23514';
      end if;
      return new;
    end if;
    -- Emissão na criação (orçamento emitido, pedido rápido,
    -- checkout da loja, legado): número explícito de papel da
    -- aplicação não entra; bootstrap/legado interno pode.
    if v_app and (new.quote_number is not null
                  or new.order_number is not null) then
      raise exception 'numero_explicito' using errcode = '23514';
    end if;
    if new.document_kind = 'orcamento'
       and new.quote_number is null then
      new.quote_year := coalesce(new.quote_year,
        app.company_current_year(new.company_id));
      new.quote_number := app.allocate_document_number(
        new.company_id, 'orcamento', new.quote_year);
    end if;
    if new.document_kind = 'encomenda'
       and new.order_number is null then
      new.order_year := coalesce(new.order_year,
        app.company_current_year(new.company_id));
      new.order_number := app.allocate_document_number(
        new.company_id, 'encomenda', new.order_year);
    end if;
    return new;
  end if;

  -- UPDATE: só transições de emissão alocam. Número já
  -- emitido é imutável (guarda da 017 confere a troca).
  if old.quote_number is null and new.quote_number is not null
     and v_app then
    raise exception 'numero_explicito' using errcode = '23514';
  end if;
  if old.order_number is null and new.order_number is not null
     and v_app then
    raise exception 'numero_explicito' using errcode = '23514';
  end if;
  if new.document_kind = 'orcamento'
     and old.quote_number is null and new.quote_number is null
     and new.status in ('orcamento', 'orcamento_recusado',
                        'orcamento_expirado') then
    new.quote_year := coalesce(new.quote_year,
      app.company_current_year(new.company_id));
    new.quote_number := app.allocate_document_number(
      new.company_id, 'orcamento', new.quote_year);
  end if;
  if new.document_kind = 'encomenda'
     and old.order_number is null and new.order_number is null then
    new.order_year := coalesce(new.order_year,
      app.company_current_year(new.company_id));
    new.order_number := app.allocate_document_number(
      new.company_id, 'encomenda', new.order_year);
  end if;
  return new;
end $$;
revoke all on function app.assign_sales_document_number()
  from public, anon, authenticated, storefront_server,
       app_server, app_job;

drop trigger if exists sales_orders_assign_number
  on public.sales_orders;
create trigger sales_orders_assign_number
  before insert or update on public.sales_orders
  for each row execute function app.assign_sales_document_number();

-- ---------------------------------------- production_orders
create or replace function app.assign_production_order_number()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_app boolean := coalesce(current_setting('role', true), '')
    in ('authenticated', 'storefront_server');
begin
  if new.order_number is not null then
    if v_app then
      raise exception 'numero_explicito' using errcode = '23514';
    end if;
    return new;
  end if;
  new.order_year := coalesce(new.order_year,
    app.company_current_year(new.company_id));
  new.order_number := app.allocate_production_number(
    new.company_id, new.order_year);
  return new;
end $$;
revoke all on function app.assign_production_order_number()
  from public, anon, authenticated, storefront_server,
       app_server, app_job;

drop trigger if exists production_orders_assign_number
  on public.production_orders;
create trigger production_orders_assign_number
  before insert on public.production_orders
  for each row execute function app.assign_production_order_number();

-- --------------------------- contadores sem grant de aplicação
do $$
declare
  spec record;
begin
  for spec in
    select c.relname as tbl, g.rolname as grantee,
           a.privilege_type as priv
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(c.relacl) a
    join pg_roles g on g.oid = a.grantee
    where n.nspname = 'public'
      and c.relname in ('sales_document_counters',
                        'production_order_counters',
                        'purchase_order_counters')
      and g.rolname in ('anon', 'authenticated',
                        'storefront_server', 'service_role',
                        'authenticator', 'app_server', 'app_job')
  loop
    execute format('revoke %s on public.%I from %I',
                   lower(spec.priv), spec.tbl, spec.grantee);
  end loop;
  -- PUBLIC (grantee 0) idem, quando existir.
  for spec in
    select c.relname as tbl, a.privilege_type as priv
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(c.relacl) a
    where n.nspname = 'public'
      and c.relname in ('sales_document_counters',
                        'production_order_counters',
                        'purchase_order_counters')
      and a.grantee = 0
  loop
    execute format('revoke %s on public.%I from public',
                   lower(spec.priv), spec.tbl);
  end loop;
  -- Grants de coluna idem.
  for spec in
    select c.relname as tbl, at.attname as col,
           g.rolname as grantee, a.privilege_type as priv
    from pg_attribute at
    join pg_class c on c.oid = at.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(at.attacl) a
    join pg_roles g on g.oid = a.grantee
    where n.nspname = 'public'
      and c.relname in ('sales_document_counters',
                        'production_order_counters',
                        'purchase_order_counters')
      and at.attnum > 0 and not at.attisdropped
      and g.rolname in ('anon', 'authenticated',
                        'storefront_server', 'service_role',
                        'authenticator', 'app_server', 'app_job')
  loop
    execute format('revoke %s (%I) on public.%I from %I',
                   lower(spec.priv), spec.col, spec.tbl,
                   spec.grantee);
  end loop;
end $$;

-- ------------------------------ funções next_* removidas
drop function if exists
  app.next_sales_document_number(uuid, text, int);
drop function if exists
  app.next_production_order_number(uuid, int);

-- ------------------------------------------------ asserção final
do $$
declare v_role text;
begin
  if to_regprocedure(
       'app.next_sales_document_number(uuid,text,int)') is not null
     or to_regprocedure(
       'app.next_production_order_number(uuid,int)') is not null
  then
    raise exception '048_next_presente';
  end if;
  foreach v_role in array array['anon', 'authenticated',
      'storefront_server', 'app_server', 'app_job'] loop
    if has_table_privilege(v_role,
         'public.sales_document_counters', 'SELECT')
       or has_table_privilege(v_role,
         'public.sales_document_counters', 'INSERT')
       or has_table_privilege(v_role,
         'public.sales_document_counters', 'UPDATE')
       or has_table_privilege(v_role,
         'public.production_order_counters', 'SELECT')
       or has_table_privilege(v_role,
         'public.production_order_counters', 'INSERT')
       or has_table_privilege(v_role,
         'public.production_order_counters', 'UPDATE')
       or has_table_privilege(v_role,
         'public.purchase_order_counters', 'SELECT')
       or has_table_privilege(v_role,
         'public.purchase_order_counters', 'INSERT')
       or has_table_privilege(v_role,
         'public.purchase_order_counters', 'UPDATE') then
      raise exception '048_contador_concedido: %', v_role;
    end if;
    if has_function_privilege(v_role,
         'app.allocate_document_number(uuid,text,int)', 'EXECUTE')
       or has_function_privilege(v_role,
         'app.allocate_production_number(uuid,int)', 'EXECUTE')
    then
      raise exception '048_alocador_executavel: %', v_role;
    end if;
  end loop;
  if not exists (select 1 from pg_trigger
                 where tgname = 'sales_orders_assign_number'
                   and not tgisinternal)
     or not exists (select 1 from pg_trigger
                    where tgname
                            = 'production_orders_assign_number'
                      and not tgisinternal) then
    raise exception '048_trigger_ausente';
  end if;
end $$;

reset role;
