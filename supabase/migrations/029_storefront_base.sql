-- GestConfeita Fase 9 · etapa 1 — base da loja, publicação e catálogo
-- somente leitura (plano fase9 §2.1, §2.2, §2.6, §3.1, §3.2).
--
-- Escopo: configurações/slug/aliases, horários, exceções, zonas,
-- publicação de produto/variação e adicionais. NÃO nascem aqui
-- carrinho, cotação, checkout, cupom, pagamento ou avaliação
-- (etapas 2–4). A loja nasce DESLIGADA: nenhuma linha de
-- configuração é criada por esta migração e
-- products.is_visible_in_store vira apenas intenção registrada
-- (legacy_intent), nunca publicação.
--
-- Acesso público: papel `anon` somente leitura nas views
-- public_storefront_* (predicado loja ligada + publicado + válido
-- no momento da leitura). Sem acesso às tabelas base. Custo,
-- margem, saldo exato, chave Pix, cupom, cliente e pedido não
-- aparecem em view nenhuma.
--
-- Pix e valor máximo para pagar na entrega ficam em
-- storefront_private_settings (RLS só owner/admin), separados da
-- configuração geral porque RLS é por linha, não por coluna:
-- member/viewer lendo a linha de configurações não podem alcançar
-- a chave nem por SQL direto. Member vê só a máscara, pela função
-- app.storefront_pix_masked() (confere o papel no servidor).

-- ------------------------------------------------------------ papel anon
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
end $$;
grant usage on schema public to anon;

-- ------------------------------------------------------------ funções base
create or replace function app.is_reserved_storefront_slug(p_slug text)
returns boolean language sql immutable as $$
  select p_slug = any(array[
    'api','loja','painel','admin','app','www','login','cadastro',
    'conta','checkout','carrinho','produto','produtos','categoria',
    'categorias','encomendas','orcamentos','clientes','estoque',
    'financeiro','producao','receitas','precificacao','relatorios',
    'agenda','compras','inventario','fornecedores','ingredientes',
    'loja-configuracoes','static','assets','suporte','ajuda',
    'termos','privacidade','gestconfeita','null','undefined','public',
    'auth','webhook','webhooks'])
$$;

-- Contraste WCAG entre duas cores #RRGGBB (razão 1..21).
create or replace function app.storefront_contrast_ratio(
  p_a text, p_b text) returns numeric
language plpgsql immutable as $$
declare
  la numeric; lb numeric;
begin
  -- Luminância relativa de cada cor, canal a canal.
  select sum(w * case when c <= 0.03928 then c / 12.92
                      else power((c + 0.055) / 1.055, 2.4) end)
    into la
    from (values
      (0.2126, ('x' || substr(p_a, 2, 2))::bit(8)::int / 255.0),
      (0.7152, ('x' || substr(p_a, 4, 2))::bit(8)::int / 255.0),
      (0.0722, ('x' || substr(p_a, 6, 2))::bit(8)::int / 255.0)
    ) as ch(w, c);
  select sum(w * case when c <= 0.03928 then c / 12.92
                      else power((c + 0.055) / 1.055, 2.4) end)
    into lb
    from (values
      (0.2126, ('x' || substr(p_b, 2, 2))::bit(8)::int / 255.0),
      (0.7152, ('x' || substr(p_b, 4, 2))::bit(8)::int / 255.0),
      (0.0722, ('x' || substr(p_b, 6, 2))::bit(8)::int / 255.0)
    ) as ch(w, c);
  return (greatest(la, lb) + 0.05) / (least(la, lb) + 0.05);
end $$;

-- Normalização para comparar bairro (caixa/acento/espaço).
create or replace function app.storefront_normalize_text(p text)
returns text language sql immutable as $$
  select regexp_replace(
    translate(lower(trim(coalesce(p, ''))),
      'áàâãäéèêëíìîïóòôõöúùûüçñ',
      'aaaaaeeeeiiiiooooouuuucn'),
    '\s+', ' ', 'g')
$$;

-- ---------------------------------------------------- configurações da loja
create table if not exists public.storefront_settings (
  company_id uuid primary key
    references public.companies(id) on delete cascade,
  slug text not null unique
    check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
      and char_length(slug) between 3 and 63
      and not app.is_reserved_storefront_slug(slug)),
  -- Nasce desligada; ligar é ação separada de owner/admin.
  is_enabled boolean not null default false,
  display_name text
    check (display_name is null
      or char_length(trim(display_name)) between 1 and 120),
  description text check (description is null
    or char_length(description) <= 2000),
  logo_storage_path text
    check (logo_storage_path is null
      or logo_storage_path like company_id::text || '/%'),
  primary_color text not null default '#3b2416'
    check (primary_color ~ '^#[0-9a-fA-F]{6}$'),
  background_color text not null default '#fff8ef'
    check (background_color ~ '^#[0-9a-fA-F]{6}$'),
  -- Só dígitos (DDI+DDD+número); formatação é da tela.
  whatsapp text check (whatsapp is null
    or whatsapp ~ '^[0-9]{10,15}$'),
  instagram text check (instagram is null
    or instagram ~ '^[A-Za-z0-9._]{1,30}$'),
  pickup_address text check (pickup_address is null
    or char_length(trim(pickup_address)) between 1 and 500),
  -- Fuso NÃO mora aqui: é company_sales_settings.timezone.
  min_lead_time_hours int not null default 0
    check (min_lead_time_hours between 0 and 8760),
  booking_horizon_days int not null default 30
    check (booking_horizon_days between 1 and 365),
  slot_interval_minutes int not null default 60
    check (slot_interval_minutes between 5 and 1440),
  max_orders_per_slot int
    check (max_orders_per_slot is null
      or max_orders_per_slot between 1 and 10000),
  deposit_payment_deadline_minutes int not null default 60
    check (deposit_payment_deadline_minutes between 5 and 10080),
  accepts_pickup boolean not null default true,
  accepts_delivery boolean not null default true,
  accepts_pay_on_pickup boolean not null default false,
  accepts_pay_on_delivery boolean not null default false,
  -- Aceitar sob encomenda sem capacidade configurada nasce desligado.
  accept_made_to_order_without_capacity boolean not null default false,
  show_low_stock boolean not null default true,
  low_stock_threshold int not null default 5
    check (low_stock_threshold between 1 and 10000),
  reviews_enabled boolean not null default true,
  review_moderation_required boolean not null default true,
  terms_text text check (terms_text is null
    or char_length(terms_text) <= 10000),
  cancellation_policy_text text
    check (cancellation_policy_text is null
      or char_length(cancellation_policy_text) <= 10000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  check (accepts_pickup or accepts_delivery),
  check (app.storefront_contrast_ratio(
    primary_color, background_color) >= 4.5)
);

-- Pix + teto de pagar na entrega: só owner/admin (ver cabeçalho).
create table if not exists public.storefront_private_settings (
  company_id uuid primary key
    references public.companies(id) on delete cascade,
  pix_key text check (pix_key is null
    or char_length(trim(pix_key)) between 3 and 200),
  pix_key_type text check (pix_key_type is null or pix_key_type in
    ('cpf','cnpj','email','telefone','aleatoria')),
  pix_receiver_name text check (pix_receiver_name is null
    or char_length(trim(pix_receiver_name)) between 1 and 120),
  max_pay_on_delivery_amount numeric(14,2)
    check (max_pay_on_delivery_amount is null
      or max_pay_on_delivery_amount >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  -- Chave Pix é tudo ou nada (tipo e recebedor acompanham).
  check ((pix_key is null) = (pix_key_type is null)
     and (pix_key is null) = (pix_receiver_name is null))
);

-- Slug antigo continua resolvendo para a mesma loja e não pode ser
-- tomado por outra (conferência cruzada por trigger abaixo).
create table if not exists public.storefront_slug_aliases (
  slug text primary key
    check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
      and char_length(slug) between 3 and 63
      and not app.is_reserved_storefront_slug(slug)),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles(id)
);
create index if not exists storefront_aliases_company_idx
  on public.storefront_slug_aliases(company_id);

-- security definer: a conferência é entre empresas, e a RLS do
-- usuário que grava esconderia o alias da outra loja.
create or replace function app.check_storefront_slug_free()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'storefront_settings' then
    if exists (select 1 from public.storefront_slug_aliases a
               where a.slug = new.slug
                 and a.company_id <> new.company_id) then
      raise exception 'slug_em_uso' using errcode = '23505';
    end if;
  else
    if exists (select 1 from public.storefront_settings s
               where s.slug = new.slug) then
      raise exception 'slug_em_uso' using errcode = '23505';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists storefront_settings_slug_free
  on public.storefront_settings;
create trigger storefront_settings_slug_free
  before insert or update of slug on public.storefront_settings
  for each row execute function app.check_storefront_slug_free();
drop trigger if exists storefront_aliases_slug_free
  on public.storefront_slug_aliases;
create trigger storefront_aliases_slug_free
  before insert or update of slug on public.storefront_slug_aliases
  for each row execute function app.check_storefront_slug_free();

-- Máscara do Pix para member (owner/admin leem a tabela privada).
-- Viewer e não-membro recebem linha vazia (pix_configured=false
-- apenas quando nem member é; para member, configured é verdade
-- operacional sem revelar a chave).
create or replace function app.storefront_pix_masked(p_company_id uuid)
returns table (pix_configured boolean, pix_key_type text,
               pix_receiver_name text, pix_masked text)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
declare v_role text; v_key text; v_type text; v_receiver text;
begin
  select m.role into v_role from public.company_members m
   where m.company_id = p_company_id
     and m.user_id = app.current_user_id();
  if v_role is null or v_role = 'viewer' then
    return query select false, null::text, null::text, null::text;
    return;
  end if;
  select p.pix_key, p.pix_key_type, p.pix_receiver_name
    into v_key, v_type, v_receiver
    from public.storefront_private_settings p
   where p.company_id = p_company_id;
  if v_key is null then
    return query select false, null::text, null::text, null::text;
    return;
  end if;
  return query select true, v_type, v_receiver,
    case when char_length(v_key) <= 4 then '••••'
         else '••••' || right(v_key, 4) end;
end $$;
revoke all on function app.storefront_pix_masked(uuid) from public, anon;
grant execute on function app.storefront_pix_masked(uuid)
  to authenticated;

-- ------------------------------------------------------------- horários
-- weekday: 0=domingo … 6=sábado. Mais de uma faixa por dia é
-- permitido; faixa sobreposta para o mesmo atendimento, não.
create table if not exists public.storefront_hours (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  weekday int not null check (weekday between 0 and 6),
  opens_at time not null,
  closes_at time not null,
  allows_pickup boolean not null default true,
  allows_delivery boolean not null default true,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  check (closes_at > opens_at),
  check (allows_pickup or allows_delivery)
);
create index if not exists storefront_hours_company_idx
  on public.storefront_hours(company_id, weekday, opens_at)
  where deleted_at is null;

create or replace function app.check_storefront_hours_overlap()
returns trigger language plpgsql as $$
begin
  if new.deleted_at is not null or not new.is_active then
    return new;
  end if;
  if exists (
    select 1 from public.storefront_hours h
     where h.company_id = new.company_id
       and h.id <> new.id
       and h.weekday = new.weekday
       and h.deleted_at is null and h.is_active
       and h.opens_at < new.closes_at
       and new.opens_at < h.closes_at
       and ((h.allows_pickup and new.allows_pickup)
         or (h.allows_delivery and new.allows_delivery))) then
    raise exception 'horario_sobreposto' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists storefront_hours_overlap
  on public.storefront_hours;
create trigger storefront_hours_overlap
  before insert or update on public.storefront_hours
  for each row execute function app.check_storefront_hours_overlap();

-- ---------------------------------------------- exceções de calendário
create table if not exists public.storefront_calendar_exceptions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  exception_date date not null,
  kind text not null check (kind in ('fechado','horario_especial')),
  opens_at time,
  closes_at time,
  allows_pickup boolean not null default true,
  allows_delivery boolean not null default true,
  max_orders int check (max_orders is null
    or max_orders between 0 and 10000),
  public_message text check (public_message is null
    or char_length(public_message) <= 500),
  internal_reason text check (internal_reason is null
    or char_length(internal_reason) <= 1000),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  check ((kind = 'fechado' and opens_at is null and closes_at is null)
      or (kind = 'horario_especial' and opens_at is not null
          and closes_at is not null and closes_at > opens_at)),
  check (allows_pickup or allows_delivery)
);
create unique index if not exists storefront_exceptions_date_uq
  on public.storefront_calendar_exceptions(company_id, exception_date)
  where deleted_at is null;
create index if not exists storefront_exceptions_company_idx
  on public.storefront_calendar_exceptions(company_id, exception_date)
  where deleted_at is null;

-- ---------------------------------------------------- zonas de entrega
-- Bairros (texto) e/ou faixas de CEP ([{"start":"50000000",
-- "end":"50099999"}]). Zona ativa sobreposta a outra ativa é
-- ambígua e recusada (trigger): o checkout nunca escolhe taxa
-- por sorteio. Sem zona ativa, vale a taxa padrão de
-- company_sales_settings (etapa 2); fora de todas as zonas com
-- zonas ativas, entrega não fecha.
create table if not exists public.storefront_delivery_zones (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 120),
  neighborhoods text[] not null default '{}',
  cep_ranges jsonb not null default '[]'::jsonb
    check (jsonb_typeof(cep_ranges) = 'array'),
  delivery_fee numeric(14,2) not null default 0
    check (delivery_fee >= 0),
  min_order_amount numeric(14,2) not null default 0
    check (min_order_amount >= 0),
  free_shipping_from numeric(14,2)
    check (free_shipping_from is null or free_shipping_from >= 0),
  extra_lead_time_hours int not null default 0
    check (extra_lead_time_hours between 0 and 8760),
  is_active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  check (cardinality(neighborhoods) > 0
      or jsonb_array_length(cep_ranges) > 0)
);
create unique index if not exists storefront_zones_name_uq
  on public.storefront_delivery_zones(company_id, lower(name))
  where deleted_at is null;
create index if not exists storefront_zones_company_idx
  on public.storefront_delivery_zones(company_id, is_active, sort_order)
  where deleted_at is null;

create or replace function app.check_storefront_zone()
returns trigger language plpgsql as $$
declare r jsonb; other record; o jsonb; n text;
begin
  -- Forma das faixas de CEP.
  for r in select * from jsonb_array_elements(new.cep_ranges) loop
    if jsonb_typeof(r) <> 'object'
       or coalesce(r->>'start', '') !~ '^[0-9]{8}$'
       or coalesce(r->>'end', '') !~ '^[0-9]{8}$'
       or (r->>'start')::bigint > (r->>'end')::bigint then
      raise exception 'zona_cep_invalida' using errcode = '23514';
    end if;
  end loop;
  if new.deleted_at is not null or not new.is_active then
    return new;
  end if;
  for other in
    select * from public.storefront_delivery_zones z
     where z.company_id = new.company_id and z.id <> new.id
       and z.deleted_at is null and z.is_active
  loop
    foreach n in array new.neighborhoods loop
      if exists (select 1 from unnest(other.neighborhoods) x
                  where app.storefront_normalize_text(x)
                      = app.storefront_normalize_text(n)
                    and app.storefront_normalize_text(n) <> '') then
        raise exception 'zona_sobreposta' using errcode = '23514';
      end if;
    end loop;
    for r in select * from jsonb_array_elements(new.cep_ranges) loop
      for o in select * from jsonb_array_elements(other.cep_ranges) loop
        if (r->>'start')::bigint <= (o->>'end')::bigint
           and (o->>'start')::bigint <= (r->>'end')::bigint then
          raise exception 'zona_sobreposta' using errcode = '23514';
        end if;
      end loop;
    end loop;
  end loop;
  return new;
end $$;
drop trigger if exists storefront_zones_check
  on public.storefront_delivery_zones;
create trigger storefront_zones_check
  before insert or update on public.storefront_delivery_zones
  for each row execute function app.check_storefront_zone();

-- ------------------------------------------- publicação de produto/variação
create table if not exists public.storefront_products (
  company_id uuid not null
    references public.companies(id) on delete cascade,
  product_id uuid not null,
  is_published boolean not null default false,
  is_featured boolean not null default false,
  sort_order int not null default 0,
  display_title text check (display_title is null
    or char_length(trim(display_title)) between 1 and 180),
  display_description text check (display_description is null
    or char_length(display_description) <= 3000),
  min_qty int not null default 1 check (min_qty between 1 and 10000),
  max_qty int check (max_qty is null
    or max_qty between 1 and 10000),
  lead_time_hours_override int
    check (lead_time_hours_override is null
      or lead_time_hours_override between 0 and 8760),
  -- Intenção herdada de products.is_visible_in_store (não publica).
  legacy_intent boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  primary key (company_id, product_id),
  check (max_qty is null or max_qty >= min_qty),
  foreign key (company_id, product_id)
    references public.products(company_id, id) on delete cascade
);
create index if not exists storefront_products_company_idx
  on public.storefront_products(company_id, is_published, sort_order);

-- Um modo de venda por variação nesta fase (plano §2.2).
create table if not exists public.storefront_variants (
  company_id uuid not null
    references public.companies(id) on delete cascade,
  product_variant_id uuid not null,
  product_id uuid not null,
  is_published boolean not null default false,
  sort_order int not null default 0,
  sale_mode text not null default 'sob_encomenda'
    check (sale_mode in ('pronta_entrega','sob_encomenda')),
  stock_location_id uuid,
  max_qty int check (max_qty is null
    or max_qty between 1 and 10000),
  show_low_stock boolean not null default true,
  low_stock_threshold int
    check (low_stock_threshold is null
      or low_stock_threshold between 1 and 10000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id),
  primary key (company_id, product_variant_id),
  unique (company_id, product_id, product_variant_id),
  foreign key (company_id, product_id)
    references public.products(company_id, id) on delete cascade,
  foreign key (company_id, product_variant_id)
    references public.product_variants(company_id, id)
    on delete cascade,
  foreign key (company_id, stock_location_id)
    references public.stock_locations(company_id, id)
);
create index if not exists storefront_variants_product_idx
  on public.storefront_variants(company_id, product_id, sort_order);

create or replace function app.check_storefront_variant_product()
returns trigger language plpgsql as $$
begin
  if not exists (select 1 from public.product_variants v
                  where v.company_id = new.company_id
                    and v.id = new.product_variant_id
                    and v.product_id = new.product_id) then
    raise exception 'variacao_produto_incompativel'
      using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists storefront_variants_product
  on public.storefront_variants;
create trigger storefront_variants_product
  before insert or update on public.storefront_variants
  for each row execute function app.check_storefront_variant_product();

-- Intenção antiga vira registro NÃO publicado (só produto ativo,
-- como o plano manda); publicar continua ação conferida.
insert into public.storefront_products(
  company_id, product_id, is_published, legacy_intent, sort_order)
select p.company_id, p.id, false, true, p.sort_order
  from public.products p
 where p.is_visible_in_store and p.status = 'ativo'
   and p.deleted_at is null
on conflict (company_id, product_id) do nothing;

-- ------------------------------------------------------------- adicionais
create table if not exists public.storefront_addon_groups (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 120),
  description text check (description is null
    or char_length(description) <= 1000),
  min_choices int not null default 0
    check (min_choices between 0 and 100),
  max_choices int not null default 1
    check (max_choices between 1 and 100),
  sort_order int not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  check (min_choices <= max_choices)
);
create unique index if not exists storefront_addon_groups_name_uq
  on public.storefront_addon_groups(company_id, lower(name))
  where deleted_at is null;

create table if not exists public.storefront_addon_options (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  group_id uuid not null,
  name text not null check (char_length(trim(name)) between 1 and 120),
  description text check (description is null
    or char_length(description) <= 1000),
  -- Preço próprio do adicional (o navegador nunca informa preço).
  price numeric(14,2) not null default 0 check (price >= 0),
  is_active boolean not null default true,
  sort_order int not null default 0,
  -- Vínculo opcional para baixar estoque; sem vínculo, não
  -- movimenta estoque (explícito no cadastro, plano §2.2).
  linked_variant_id uuid,
  stock_qty_per_unit numeric(18,6) not null default 1
    check (stock_qty_per_unit > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  unique (company_id, group_id, id),
  foreign key (company_id, group_id)
    references public.storefront_addon_groups(company_id, id)
    on delete cascade,
  foreign key (company_id, linked_variant_id)
    references public.product_variants(company_id, id)
);
create unique index if not exists storefront_addon_options_name_uq
  on public.storefront_addon_options(company_id, group_id, lower(name))
  where deleted_at is null;
create index if not exists storefront_addon_options_group_idx
  on public.storefront_addon_options(company_id, group_id, sort_order)
  where deleted_at is null;

create table if not exists public.storefront_product_addon_groups (
  company_id uuid not null
    references public.companies(id) on delete cascade,
  product_id uuid not null,
  group_id uuid not null,
  sort_order int not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (company_id, product_id, group_id),
  foreign key (company_id, product_id)
    references public.products(company_id, id) on delete cascade,
  foreign key (company_id, group_id)
    references public.storefront_addon_groups(company_id, id)
    on delete cascade
);
create index if not exists storefront_product_addons_idx
  on public.storefront_product_addon_groups(company_id, product_id);

-- ------------------------------------------------------------------- RLS
-- Leitura interna: qualquer membro (a matriz fina — Pix, valores
-- sensíveis — é aplicada no repositório e pela tabela privada).
-- Escrita de configuração/publicação/adicional: só owner/admin,
-- inclusive por SQL direto. Auditoria é do repositório.
do $$ declare t text; begin
  foreach t in array array[
    'storefront_settings','storefront_slug_aliases',
    'storefront_hours','storefront_calendar_exceptions',
    'storefront_delivery_zones','storefront_products',
    'storefront_variants','storefront_addon_groups',
    'storefront_addon_options','storefront_product_addon_groups']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('drop policy if exists %I_insert on public.%I', t, t);
    execute format(
      'create policy %I_insert on public.%I for insert to authenticated '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
    execute format('drop policy if exists %I_update on public.%I', t, t);
    execute format(
      'create policy %I_update on public.%I for update to authenticated '
      'using (app.has_company_role(company_id, '
      'array[''owner'',''admin''])) '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
    execute format('drop policy if exists %I_delete on public.%I', t, t);
    execute format(
      'create policy %I_delete on public.%I for delete to authenticated '
      'using (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
    execute format(
      'grant select, insert, update, delete on public.%I '
      'to authenticated', t);
    execute format('revoke all on public.%I from anon, public', t);
  end loop;
end $$;

-- Tabela privada: nem leitura para member/viewer.
alter table public.storefront_private_settings
  enable row level security;
drop policy if exists storefront_private_settings_all
  on public.storefront_private_settings;
create policy storefront_private_settings_all
  on public.storefront_private_settings for all to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id, array['owner','admin']));
grant select, insert, update, delete
  on public.storefront_private_settings to authenticated;
revoke all on public.storefront_private_settings from anon, public;

do $$ declare t text; begin
  foreach t in array array[
    'storefront_settings','storefront_private_settings',
    'storefront_hours','storefront_calendar_exceptions',
    'storefront_delivery_zones','storefront_products',
    'storefront_variants','storefront_addon_groups',
    'storefront_addon_options','storefront_product_addon_groups']
  loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- Anon não lê tabela base nenhuma (nem as anteriores à loja).
revoke all on public.companies, public.profiles,
  public.company_members, public.audit_logs, public.categories,
  public.products, public.flavors, public.product_flavors,
  public.product_variants, public.product_images,
  public.company_sales_settings, public.stock_locations,
  public.stock_items, public.stock_lots, public.stock_lot_balances,
  public.stock_item_balances, public.recipes, public.recipe_versions,
  public.product_variant_recipes, public.company_production_settings
  from anon;

-- ------------------------------------------------- views públicas seguras
-- Variação publicada E válida agora (uso interno das views/função
-- de foto; sem grant para anon/authenticated, e mesmo assim sem
-- custo/margem/saldo exato/Pix nas colunas).
create or replace view public.storefront_valid_variants
with (security_barrier = true) as
select
  s.slug as storefront_slug,
  s.company_id,
  p.id as product_id,
  p.slug as product_slug,
  coalesce(sp.display_title, p.name) as title,
  coalesce(sp.display_description, p.description) as description,
  sp.is_featured,
  sp.sort_order as product_sort_order,
  sp.min_qty,
  case when sp.max_qty is null then sv.max_qty
       when sv.max_qty is null then sp.max_qty
       else least(sp.max_qty, sv.max_qty) end as max_qty,
  c.id as category_id,
  c.name as category_name,
  c.slug as category_slug,
  v.id as variant_id,
  v.name as variant_name,
  v.size_label,
  v.net_weight_g,
  v.flavor_id,
  f.name as flavor_name,
  v.price_override as price,
  sv.sale_mode,
  sv.sort_order as variant_sort_order,
  greatest(s.min_lead_time_hours,
    coalesce(sp.lead_time_hours_override, p.lead_time_hours, 0))
    as lead_time_hours,
  case
    when sv.sale_mode = 'pronta_entrega' then
      case
        when coalesce(avail.qty, 0) <= 0 then 'esgotado'
        when s.show_low_stock and sv.show_low_stock
             and avail.qty <= coalesce(sv.low_stock_threshold,
                                       s.low_stock_threshold)
          then 'ultimas_unidades'
        else 'disponivel' end
    when s.accept_made_to_order_without_capacity
         or exists (select 1
                      from public.company_production_settings ps
                     where ps.company_id = s.company_id
                       and ps.daily_capacity_minutes is not null)
      then 'sob_encomenda'
    else 'sob_encomenda_a_confirmar' end as availability_status
from public.storefront_settings s
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
join public.storefront_products sp
  on sp.company_id = s.company_id and sp.is_published
join public.products p
  on p.company_id = sp.company_id and p.id = sp.product_id
 and p.status = 'ativo' and p.deleted_at is null
join public.storefront_variants sv
  on sv.company_id = s.company_id and sv.product_id = p.id
 and sv.is_published
join public.product_variants v
  on v.company_id = sv.company_id
 and v.id = sv.product_variant_id
 and v.is_active and v.deleted_at is null
 and v.price_override is not null and v.price_override > 0
left join public.categories c
  on c.company_id = p.company_id and c.id = p.category_id
left join public.flavors f
  on f.company_id = v.company_id and f.id = v.flavor_id
left join lateral (
  select sum(greatest(b.qty_on_hand - b.qty_reserved, 0)) as qty
    from public.stock_items si
    join public.stock_locations loc
      on loc.company_id = si.company_id
     and loc.id = coalesce(sv.stock_location_id,
       (select d.id from public.stock_locations d
         where d.company_id = si.company_id and d.is_default
           and d.deleted_at is null and d.is_active limit 1))
     and loc.deleted_at is null and loc.is_active
    join public.stock_lots lot
      on lot.company_id = si.company_id
     and lot.stock_item_id = si.id
     and lot.location_id = loc.id
     and lot.status = 'ativo'
     and (lot.expires_at is null or lot.expires_at >= current_date)
    join public.stock_lot_balances b
      on b.company_id = lot.company_id and b.lot_id = lot.id
   where si.company_id = v.company_id
     and si.product_variant_id = v.id
) avail on true
where s.is_enabled
  -- Categoria/sabor, quando existem, precisam estar ativos.
  and (p.category_id is null
       or (c.id is not null and c.is_active
           and c.deleted_at is null and c.scope = 'produto'))
  and (v.flavor_id is null
       or (f.id is not null and f.is_active
           and f.deleted_at is null))
  and (
    -- Pronta entrega: item de estoque controlando saldo no local.
    (sv.sale_mode = 'pronta_entrega' and exists (
      select 1 from public.stock_items si
       where si.company_id = v.company_id
         and si.product_variant_id = v.id
         and si.track_stock and si.is_active
         and si.deleted_at is null
         and si.item_kind in ('revenda','produto_acabado')
         and exists (select 1 from public.stock_locations loc
                      where loc.company_id = si.company_id
                        and loc.deleted_at is null and loc.is_active
                        and loc.id = coalesce(sv.stock_location_id,
                          (select d.id from public.stock_locations d
                            where d.company_id = si.company_id
                              and d.is_default
                              and d.deleted_at is null
                              and d.is_active limit 1)))))
    -- Sob encomenda: ficha publicada ou tempo conhecido.
    or (sv.sale_mode = 'sob_encomenda' and (
      p.prep_minutes is not null
      or p.lead_time_hours is not null
      or sp.lead_time_hours_override is not null
      or exists (
        select 1 from public.product_variant_recipes pvr
        join public.recipes r
          on r.company_id = pvr.company_id and r.id = pvr.recipe_id
         and r.status = 'ativa' and r.deleted_at is null
        join public.recipe_versions rv
          on rv.company_id = pvr.company_id
         and rv.recipe_id = pvr.recipe_id
         and rv.status = 'publicada'
         and (pvr.recipe_version_id is null
              or rv.id = pvr.recipe_version_id)
         where pvr.company_id = v.company_id
           and pvr.product_variant_id = v.id
           and pvr.deleted_at is null))));
revoke all on public.storefront_valid_variants
  from anon, authenticated, public;

create or replace view public.public_storefronts
with (security_barrier = true) as
select
  s.slug,
  s.display_name,
  s.description,
  s.primary_color,
  s.background_color,
  s.whatsapp,
  s.instagram,
  case when s.accepts_pickup then s.pickup_address end
    as pickup_address,
  s.accepts_pickup,
  s.accepts_delivery,
  s.min_lead_time_hours,
  s.booking_horizon_days,
  s.slot_interval_minutes,
  s.terms_text,
  s.cancellation_policy_text,
  coalesce(css.timezone, 'America/Sao_Paulo') as timezone
from public.storefront_settings s
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
left join public.company_sales_settings css
  on css.company_id = s.company_id
where s.is_enabled;

create or replace view public.public_storefront_aliases
with (security_barrier = true) as
select a.slug as alias_slug, s.slug as canonical_slug
from public.storefront_slug_aliases a
join public.storefront_settings s
  on s.company_id = a.company_id and s.is_enabled
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null;

create or replace view public.public_storefront_hours
with (security_barrier = true) as
select s.slug as storefront_slug, h.weekday, h.opens_at,
       h.closes_at, h.allows_pickup, h.allows_delivery
from public.storefront_hours h
join public.storefront_settings s
  on s.company_id = h.company_id and s.is_enabled
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
where h.is_active and h.deleted_at is null;

create or replace view public.public_storefront_calendar_exceptions
with (security_barrier = true) as
select s.slug as storefront_slug, e.exception_date, e.kind,
       e.opens_at, e.closes_at, e.allows_pickup, e.allows_delivery,
       e.public_message
from public.storefront_calendar_exceptions e
join public.storefront_settings s
  on s.company_id = e.company_id and s.is_enabled
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
where e.is_active and e.deleted_at is null
  and e.exception_date >= current_date - 1;

create or replace view public.public_storefront_delivery_zones
with (security_barrier = true) as
select s.slug as storefront_slug, z.id, z.name, z.neighborhoods,
       z.cep_ranges, z.delivery_fee, z.min_order_amount,
       z.free_shipping_from, z.extra_lead_time_hours, z.sort_order
from public.storefront_delivery_zones z
join public.storefront_settings s
  on s.company_id = z.company_id and s.is_enabled
  and s.accepts_delivery
join public.companies co
  on co.id = s.company_id and co.status = 'ativa'
 and co.deleted_at is null
where z.is_active and z.deleted_at is null;

create or replace view public.public_storefront_catalog
with (security_barrier = true) as
select storefront_slug, product_id, product_slug, title,
       description, is_featured, product_sort_order, min_qty,
       max_qty, category_id, category_name, category_slug,
       variant_id, variant_name, size_label, net_weight_g,
       flavor_id, flavor_name, price, sale_mode,
       variant_sort_order, lead_time_hours, availability_status
from public.storefront_valid_variants;

create or replace view public.public_storefront_product_flavors
with (security_barrier = true) as
select distinct vv.storefront_slug, vv.product_id,
       f.id as flavor_id, f.name as flavor_name
from public.storefront_valid_variants vv
join public.product_flavors pf
  on pf.company_id = vv.company_id and pf.product_id = vv.product_id
join public.flavors f
  on f.company_id = pf.company_id and f.id = pf.flavor_id
 and f.is_active and f.deleted_at is null;

-- Só metadados da foto; o caminho de storage nunca vai para a view.
create or replace view public.public_storefront_product_images
with (security_barrier = true) as
select distinct vv.storefront_slug, vv.product_id,
       i.id as image_id, i.alt_text, i.sort_order, i.is_primary
from public.storefront_valid_variants vv
join public.product_images i
  on i.company_id = vv.company_id and i.product_id = vv.product_id
 and i.deleted_at is null;

create or replace view public.public_storefront_addon_groups
with (security_barrier = true) as
select distinct vv.storefront_slug, vv.product_id,
       g.id as group_id, g.name, g.description,
       g.min_choices, g.max_choices,
       link.sort_order
from public.storefront_valid_variants vv
join public.storefront_product_addon_groups link
  on link.company_id = vv.company_id
 and link.product_id = vv.product_id and link.is_active
join public.storefront_addon_groups g
  on g.company_id = link.company_id and g.id = link.group_id
 and g.is_active and g.deleted_at is null
where (
  select count(*) from public.storefront_addon_options o
   where o.company_id = g.company_id and o.group_id = g.id
     and o.is_active and o.deleted_at is null
     and (o.linked_variant_id is null or exists (
       select 1 from public.product_variants lv
        where lv.company_id = o.company_id
          and lv.id = o.linked_variant_id
          and lv.is_active and lv.deleted_at is null))
) >= g.min_choices;

create or replace view public.public_storefront_addon_options
with (security_barrier = true) as
select pg.storefront_slug, pg.product_id, o.group_id,
       o.id as option_id, o.name, o.description, o.price,
       o.sort_order
from public.public_storefront_addon_groups pg
join public.storefront_addon_options o
  on o.company_id = (
        select s.company_id from public.storefront_settings s
         where s.slug = pg.storefront_slug)
 and o.group_id = pg.group_id
 and o.is_active and o.deleted_at is null
 and (o.linked_variant_id is null or exists (
   select 1 from public.product_variants lv
    where lv.company_id = o.company_id
      and lv.id = o.linked_variant_id
      and lv.is_active and lv.deleted_at is null));

do $$ declare v text; begin
  foreach v in array array[
    'public_storefronts','public_storefront_aliases',
    'public_storefront_hours',
    'public_storefront_calendar_exceptions',
    'public_storefront_delivery_zones','public_storefront_catalog',
    'public_storefront_product_flavors',
    'public_storefront_product_images',
    'public_storefront_addon_groups',
    'public_storefront_addon_options']
  loop
    execute format('revoke all on public.%I from public, authenticated', v);
    execute format('grant select on public.%I to anon', v);
  end loop;
end $$;

-- Bytes da foto publicada: o caminho só sai daqui, com o mesmo
-- predicado da vitrine (loja ligada + produto com variação
-- publicada e válida + foto daquele produto/empresa). A rota
-- pública devolve os bytes, nunca o caminho.
create or replace function app.public_storefront_image(
  p_slug text, p_image_id uuid)
returns table (storage_path text, mime_type text)
language sql stable security definer
set search_path = public, pg_temp as $$
  select i.storage_path, i.mime_type
    from public.storefront_valid_variants vv
    join public.product_images i
      on i.company_id = vv.company_id
     and i.product_id = vv.product_id
     and i.id = p_image_id and i.deleted_at is null
   where vv.storefront_slug = p_slug
   limit 1
$$;
revoke all on function app.public_storefront_image(text, uuid)
  from public, authenticated;
grant usage on schema app to anon;
grant execute on function app.public_storefront_image(text, uuid)
  to anon;
