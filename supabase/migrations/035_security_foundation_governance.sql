-- GestConfeita Etapa 1 (frente SQL) · 035 — fundação de segurança
-- multiempresa: contexto escopado da loja, governança de membros,
-- auditoria só por função confiável, campos sensíveis de companies
-- e contadores de numeração sem manipulação direta.
--
-- Regras valem para os papéis da aplicação (authenticated e
-- storefront_server assumidos por transação). Seed/migração como
-- superusuário (sem SET ROLE) continua criando a primeira empresa
-- e o primeiro owner — sem isso não há bootstrap. Nenhuma
-- migration antiga é reescrita; funções são redefinidas aqui.

-- ------------------------------------------------ contexto da loja
-- A empresa da loja vem do slug resolvido no servidor e entra na
-- transação como app.company_id ANTES de assumir o papel
-- storefront_server (lib/db/client.ts). Sem contexto, o ator da
-- loja não é membro de empresa nenhuma.
create or replace function app.current_storefront_company()
returns uuid
language sql stable as $$
  select case when app.is_storefront_server()
    then nullif(current_setting('app.company_id', true), '')::uuid
    end
$$;
revoke all on function app.current_storefront_company()
  from public, anon;
grant execute on function app.current_storefront_company()
  to authenticated, storefront_server;

create or replace function app.is_storefront_for(p_company_id uuid)
returns boolean
language sql stable as $$
  select coalesce(p_company_id is not null
     and app.current_storefront_company() = p_company_id, false)
$$;
revoke all on function app.is_storefront_for(uuid)
  from public, anon;
grant execute on function app.is_storefront_for(uuid)
  to authenticated, storefront_server;

-- Membro: usuário interno da empresa OU ator da loja escopado
-- exatamente nesta empresa (antes: loja era "membro" de todas).
create or replace function app.is_company_member(p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.is_storefront_for(p_company_id), false)
      or exists (
    select 1 from public.company_members m
    where m.company_id = p_company_id
      and m.user_id = app.current_user_id()
  )
$$;

-- Papel: a loja equivale operacionalmente a `member` da empresa
-- do contexto — passa nos núcleos transacionais (vendas, estoque,
-- produção, integração financeira espelhada) e NÃO equivale a
-- owner/admin (governança, cancelamento manual de título,
-- estorno, reembolso, fechamento continuam owner/admin no banco).
create or replace function app.has_company_role(
  p_company_id uuid, p_roles text[])
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.is_storefront_for(p_company_id)
          and 'member' = any(p_roles), false)
      or exists (
    select 1 from public.company_members m
    where m.company_id = p_company_id
      and m.user_id = app.current_user_id()
      and m.role = any(p_roles)
  )
$$;
revoke all on function app.is_company_member(uuid),
  app.has_company_role(uuid, text[]) from public, anon;
grant execute on function app.is_company_member(uuid),
  app.has_company_role(uuid, text[])
  to authenticated, storefront_server;

-- Resolução slug -> empresa ANTES da transação da loja (leitura
-- pública mínima: só devolve o id de loja ligada de empresa ativa;
-- o id não é credencial — quem escopa é o contexto da transação).
create or replace function app.storefront_company_id_for_slug(
  p_slug text)
returns uuid
language sql stable security definer
set search_path = public, pg_temp as $$
  select s.company_id
    from public.storefront_settings s
    join public.companies co
      on co.id = s.company_id and co.status = 'ativa'
     and co.deleted_at is null
   where s.is_enabled
     and p_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
     and char_length(p_slug) between 3 and 63
     and (s.slug = p_slug or exists (
       select 1 from public.storefront_slug_aliases a
        where a.company_id = s.company_id and a.slug = p_slug))
   order by (s.slug = p_slug) desc
   limit 1
$$;
revoke all on function app.storefront_company_id_for_slug(text)
  from public;
grant execute on function app.storefront_company_id_for_slug(text)
  to anon, authenticated, storefront_server;

-- ------------------------------------------------------- auditoria
-- Registro só por esta função SECURITY DEFINER: o ator é derivado
-- do contexto (membro autenticado ou loja escopada), nunca de
-- parâmetro. INSERT direto em audit_logs é revogado abaixo;
-- UPDATE/DELETE nunca foram concedidos e seguem negados.
create or replace function app.log_audit(
  p_company_id uuid, p_action text, p_entity text,
  p_entity_id uuid, p_summary jsonb)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid;
  v_summary jsonb := coalesce(p_summary, '{}'::jsonb);
  v_id uuid;
begin
  if p_company_id is null
     or p_action is null
     or char_length(trim(p_action)) not between 1 and 120
     or p_entity is null
     or char_length(trim(p_entity)) not between 1 and 120
     or jsonb_typeof(v_summary) <> 'object'
     or pg_column_size(v_summary) > 65536 then
    raise exception 'auditoria_invalida' using errcode = '23514';
  end if;
  if app.is_storefront_server() then
    if not app.is_storefront_for(p_company_id) then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
    v_actor := null;
    v_summary := v_summary
      || jsonb_build_object('actorKind', 'loja');
  else
    v_actor := app.current_user_id();
    if v_actor is null or not exists (
      select 1 from public.company_members m
       where m.company_id = p_company_id
         and m.user_id = v_actor) then
      raise exception 'sem_acesso_a_empresa' using errcode = '42501';
    end if;
  end if;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (p_company_id, v_actor, p_action, p_entity,
          p_entity_id, v_summary)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function
  app.log_audit(uuid, text, text, uuid, jsonb) from public, anon;
grant execute on function
  app.log_audit(uuid, text, text, uuid, jsonb)
  to authenticated, storefront_server;

drop policy if exists audit_insert on public.audit_logs;
revoke insert, update, delete on public.audit_logs
  from authenticated, anon, storefront_server, public;
-- SELECT continua owner/admin (policy audit_select da 001).

-- E-mail de co-membro fora da leitura comum: a coluna sai do
-- grant de SELECT de authenticated (nome de exibição continua
-- legível para listas operacionais; o próprio usuário lê o seu
-- e-mail pelo fluxo de conta da camada comercial, não daqui).
revoke select on public.profiles from authenticated;
grant select (id, display_name, created_at, updated_at)
  on public.profiles to authenticated;

-- ------------------------------------------- governança de membros
-- Só owner concede/remove owner (e admin); admin administra
-- member/viewer; nunca remover/rebaixar o último owner, inclusive
-- em concorrência (advisory lock transacional por empresa, sempre
-- a primeira trava desta governança). Toda alteração feita por
-- authenticated é auditada na mesma transação.
create or replace function app.guard_company_member_write()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_actor_role text;
  v_company uuid := coalesce(new.company_id, old.company_id);
  v_owners int;
begin
  -- Bootstrap/seed/migração como superusuário, sem papel da
  -- aplicação assumido: fora do alcance desta guarda.
  if coalesce(current_setting('role', true), 'none')
       <> 'authenticated' then
    return coalesce(new, old);
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:membros:' || v_company::text, 0));
  select m.role into v_actor_role
    from public.company_members m
   where m.company_id = v_company and m.user_id = v_actor;
  if v_actor_role is null
     or v_actor_role not in ('owner', 'admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if new.role in ('owner', 'admin')
       and v_actor_role <> 'owner' then
      raise exception 'somente_proprietario_concede_papel'
        using errcode = '42501';
    end if;
    insert into public.audit_logs(
      company_id, actor_user_id, action, entity, entity_id, summary)
    values (v_company, v_actor, 'member_created',
            'company_members', new.user_id,
            jsonb_build_object('targetUserId', new.user_id,
                               'role', new.role));
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id
       or new.user_id is distinct from old.user_id then
      raise exception 'membro_imutavel' using errcode = '23514';
    end if;
    if v_actor_role = 'admin'
       and (old.role not in ('member', 'viewer')
            or new.role not in ('member', 'viewer')) then
      raise exception 'somente_proprietario_concede_papel'
        using errcode = '42501';
    end if;
    if old.role = 'owner' and new.role <> 'owner' then
      select count(*) into v_owners
        from public.company_members m
       where m.company_id = v_company and m.role = 'owner';
      if v_owners <= 1 then
        raise exception 'ultimo_proprietario' using errcode = '23514';
      end if;
    end if;
    if new.role is distinct from old.role then
      insert into public.audit_logs(
        company_id, actor_user_id, action, entity, entity_id,
        summary)
      values (v_company, v_actor, 'member_role_changed',
              'company_members', new.user_id,
              jsonb_build_object('targetUserId', new.user_id,
                                 'from', old.role, 'to', new.role));
    end if;
    return new;
  end if;

  -- DELETE
  if v_actor_role = 'admin'
     and old.role not in ('member', 'viewer') then
    raise exception 'somente_proprietario_remove_papel'
      using errcode = '42501';
  end if;
  if old.role = 'owner' then
    select count(*) into v_owners
      from public.company_members m
     where m.company_id = v_company and m.role = 'owner';
    if v_owners <= 1 then
      raise exception 'ultimo_proprietario' using errcode = '23514';
    end if;
  end if;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, v_actor, 'member_removed',
          'company_members', old.user_id,
          jsonb_build_object('targetUserId', old.user_id,
                             'role', old.role));
  return old;
end $$;
drop trigger if exists company_members_governance
  on public.company_members;
create trigger company_members_governance
  before insert or update or delete on public.company_members
  for each row execute function app.guard_company_member_write();
revoke all on function app.guard_company_member_write()
  from public, anon, authenticated, storefront_server;

-- -------------------------------------------------------- companies
-- Campos sensíveis (status, slug, exclusão) só owner; admin pode
-- alterar o nome. A loja só lê a própria empresa (036). Toda
-- alteração por authenticated é auditada.
create or replace function app.guard_company_update()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_actor_role text;
  v_changed text[] := array[]::text[];
begin
  if coalesce(current_setting('role', true), 'none')
       <> 'authenticated' then
    return new;
  end if;
  select m.role into v_actor_role
    from public.company_members m
   where m.company_id = old.id and m.user_id = v_actor;
  if v_actor_role is null
     or v_actor_role not in ('owner', 'admin') then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  if new.id is distinct from old.id
     or new.created_at is distinct from old.created_at then
    raise exception 'empresa_imutavel' using errcode = '23514';
  end if;
  if v_actor_role <> 'owner' and (
       new.status is distinct from old.status
       or new.slug is distinct from old.slug
       or new.deleted_at is distinct from old.deleted_at) then
    raise exception 'somente_proprietario_altera_empresa'
      using errcode = '42501';
  end if;
  if new.name is distinct from old.name then
    v_changed := array_append(v_changed, 'name');
  end if;
  if new.slug is distinct from old.slug then
    v_changed := array_append(v_changed, 'slug');
  end if;
  if new.status is distinct from old.status then
    v_changed := array_append(v_changed, 'status');
  end if;
  if new.deleted_at is distinct from old.deleted_at then
    v_changed := array_append(v_changed, 'deleted_at');
  end if;
  if cardinality(v_changed) > 0 then
    insert into public.audit_logs(
      company_id, actor_user_id, action, entity, entity_id, summary)
    values (old.id, v_actor, 'company_updated', 'companies',
            old.id,
            jsonb_build_object(
              'changed', to_jsonb(v_changed),
              'name', new.name, 'slug', new.slug,
              'status', new.status));
  end if;
  return new;
end $$;
drop trigger if exists companies_governance on public.companies;
create trigger companies_governance
  before update on public.companies
  for each row execute function app.guard_company_update();
revoke all on function app.guard_company_update()
  from public, anon, authenticated, storefront_server;

-- -------------------------------------------------------- contadores
-- Numeração sequencial (vendas/produção): o incremento atômico
-- existente (insert ... on conflict do update +1) continua, mas
-- ninguém define valor arbitrário, volta o contador ou apaga a
-- linha por SQL direto. Funções definer abaixo são o caminho
-- preferido para chamadores novos (a loja já usa).
create or replace function app.guard_document_counter()
returns trigger
language plpgsql as $$
begin
  if coalesce(current_setting('role', true), 'none')
       not in ('authenticated', 'storefront_server') then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    -- Primeira emissão consome o número 1 (next_number = 2).
    if new.next_number <> 2 then
      raise exception 'contador_invalido' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.next_number <> old.next_number + 1 then
    raise exception 'contador_invalido' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function app.guard_document_counter()
  from public, anon, authenticated, storefront_server;

drop trigger if exists sales_document_counters_guard
  on public.sales_document_counters;
create trigger sales_document_counters_guard
  before insert or update or delete
  on public.sales_document_counters
  for each row execute function app.guard_document_counter();
drop trigger if exists production_order_counters_guard
  on public.production_order_counters;
create trigger production_order_counters_guard
  before insert or update or delete
  on public.production_order_counters
  for each row execute function app.guard_document_counter();

revoke delete on public.sales_document_counters,
  public.production_order_counters
  from authenticated, storefront_server, anon, public;
-- purchase_order_counters já era só do trigger definer (013);
-- confirma o fechamento também para loja/anon.
revoke all on public.purchase_order_counters
  from authenticated, storefront_server, anon, public;

create or replace function app.next_sales_document_number(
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
  if not (app.is_storefront_for(p_company_id)
          or app.has_company_role(p_company_id,
               array['owner', 'admin', 'member'])) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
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
revoke all on function
  app.next_sales_document_number(uuid, text, int)
  from public, anon;
grant execute on function
  app.next_sales_document_number(uuid, text, int)
  to authenticated, storefront_server;

create or replace function app.next_production_order_number(
  p_company_id uuid, p_year int)
returns int
language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_number int;
begin
  if p_year not between 2000 and 2100 then
    raise exception 'contador_invalido' using errcode = '23514';
  end if;
  if not app.has_company_role(p_company_id,
       array['owner', 'admin', 'member']) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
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
  app.next_production_order_number(uuid, int) from public, anon;
grant execute on function
  app.next_production_order_number(uuid, int) to authenticated;

-- Contadores anti-abuso do pedido da loja (declarações/uploads):
-- só a loja escopada incrementa, de 1 em 1; equipe não zera o
-- limite por SQL direto.
create or replace function app.guard_storefront_order_counters()
returns trigger
language plpgsql as $$
begin
  if coalesce(current_setting('role', true), 'none')
       not in ('authenticated', 'storefront_server') then
    return new;
  end if;
  if new.declaration_count is distinct from old.declaration_count
     and not (app.is_storefront_for(old.company_id)
              and new.declaration_count
                    = old.declaration_count + 1) then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  if new.proof_upload_count is distinct from old.proof_upload_count
     and not (app.is_storefront_for(old.company_id)
              and new.proof_upload_count
                    = old.proof_upload_count + 1) then
    raise exception 'contador_imutavel' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function app.guard_storefront_order_counters()
  from public, anon, authenticated, storefront_server;
drop trigger if exists storefront_orders_counters_guard
  on public.storefront_orders;
create trigger storefront_orders_counters_guard
  before update on public.storefront_orders
  for each row
  execute function app.guard_storefront_order_counters();
