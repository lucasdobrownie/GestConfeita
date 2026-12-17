-- GestConfeita · Etapa 2, subetapa 2.5 · 043 — identidade por
-- claims: fim da confiança nos GUCs forjáveis app.user_id /
-- app.company_id / app.actor_kind (achado C1).
--
-- VERDADE CENTRAL (plano §2.3): trocar app.user_id por
-- request.jwt.claims NÃO fecha o C1 por si só — claims em GUC
-- continuam redefiníveis por quem executa SQL na sessão. O que
-- fecha é a FRONTEIRA: o cliente nunca executa SQL nem define
-- claims; quem afirma a identidade é o servidor, por transação,
-- a partir da sessão verificada (Auth real é a subetapa 2.6;
-- até lá, identidade sintética atrás da trava de ambiente).
-- A afirmação viaja como claims transaction-local porque é o
-- formato que as policies entendem e o mesmo que o PostgREST
-- afirmaria a partir de JWT verificado se a Data API um dia
-- abrir (hoje fechada, 042). A prova é a validação no servidor
-- + a inalcançabilidade do papel de login mínimo (app_server).
--
-- RESÍDUO DECLARADO: SQLi dentro da transação já como
-- authenticated poderia redefinir as claims para outro usuário
-- e atravessar empresas. Mitigações vigentes: parametrização
-- total, login mínimo sem grant de tabela, Data API fechada.
-- Endurecimento opcional anti-SQLi (registro de identidade por
-- função de entrada) tem gatilhos registrados no plano §2.3 e
-- NÃO é adotado aqui. Não declarar "C1 fechado contra SQLi".
--
-- Regras desta migration:
--   * app.current_user_id() deriva SOMENTE das claims
--     (sub + role=authenticated + exp válido), com cast
--     protegido: claims ausentes/malformadas/expiradas = sem
--     identidade (fail-closed), nunca membro.
--   * Loja: escopo vem das claims montadas pelo servidor após
--     resolver o slug ({role:'storefront_server',
--     actor_kind:'loja', company_id, exp curto}); não é prova
--     criptográfica e é declarado assim.
--   * Os GUCs app.* deixam de ser lidos por qualquer helper:
--     forjá-los não concede identidade, empresa nem ator.
--   * Papel/empresa NUNCA vêm das claims como autoridade:
--     continuam resolvidos contra company_members por
--     transação (helpers da 038 intactos nesse ponto).
--   * Bootstrap de empresa sem GUC novo e sem amarra ao nome
--     do migrador: exceção estreita na governança (primeiro
--     owner = próprio ator das claims, empresa sem nenhum
--     membro, sob advisory lock) + app.create_company()
--     definer. is_internal_bootstrap() deixa de reconhecer
--     nomes ('postgres'/'supabase_admin') e passa a reconhecer
--     capacidade: superusuário OU membro de app_owner (só o
--     migrador, 042), sem papel de aplicação assumido e sem
--     claims de ator válidas.

-- DDL como app_owner (template da 042): o schema app é do dono
-- NOLOGIN e o migrador só tem membership SET sem herança —
-- criar/redefinir função sem assumir o dono é permission
-- denied no PostgreSQL real (provado). Objeto novo já nasce
-- do app_owner, sem ALTER OWNER posterior.
set role app_owner;

-- ---------------------------------------------------- claims
-- Leitura própria de claims (não auth.uid() direto): mantém
-- paridade PGlite dev/teste e funciona igual se a Data API um
-- dia abrir. Cast protegido: qualquer malformação = null.
create or replace function app.jwt_claims() returns jsonb
language plpgsql stable set search_path = public, pg_temp as $$
declare
  v_raw text := nullif(current_setting('request.jwt.claims', true), '');
  v_claims jsonb;
begin
  if v_raw is null then return null; end if;
  begin
    v_claims := v_raw::jsonb;
  exception when others then
    return null;
  end;
  if jsonb_typeof(v_claims) <> 'object' then return null; end if;
  return v_claims;
end $$;
revoke all on function app.jwt_claims()
  from public, anon, app_server, app_job;
-- EXECUTE para os papéis de ator: os helpers de contexto são
-- invoker (policies os chamam) e estas funções só leem as
-- claims da própria transação — nenhum dado de outra empresa.
grant execute on function app.jwt_claims()
  to authenticated, storefront_server, app_owner;

-- Claims utilizáveis: objeto, exp numérico no futuro (conferido
-- também no banco, além do servidor) e iat não futuro além de
-- tolerância de relógio. Sem exp = inválidas (fail-closed):
-- quem afirma (servidor/PostgREST) sempre emite exp.
create or replace function app.claims_valid(p_claims jsonb)
returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce(
    p_claims is not null
    and jsonb_typeof(p_claims -> 'exp') = 'number'
    and (p_claims ->> 'exp')::numeric
          > extract(epoch from now())
    and (jsonb_typeof(p_claims -> 'iat') is null
         or (jsonb_typeof(p_claims -> 'iat') = 'number'
             and (p_claims ->> 'iat')::numeric
                   <= extract(epoch from now()) + 300)),
    false)
$$;
revoke all on function app.claims_valid(jsonb)
  from public, anon, app_server, app_job;
-- EXECUTE para os papéis de ator: os helpers de contexto são
-- invoker (policies os chamam) e estas funções só leem as
-- claims da própria transação — nenhum dado de outra empresa.
grant execute on function app.claims_valid(jsonb)
  to authenticated, storefront_server, app_owner;

create or replace function app.claim_uuid(p_claims jsonb, p_key text)
returns uuid
language sql stable set search_path = public, pg_temp as $$
  select case
    when coalesce(p_claims ->> p_key, '')
           ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    then (p_claims ->> p_key)::uuid
    end
$$;
revoke all on function app.claim_uuid(jsonb, text)
  from public, anon, app_server, app_job;
-- EXECUTE para os papéis de ator: os helpers de contexto são
-- invoker (policies os chamam) e estas funções só leem as
-- claims da própria transação — nenhum dado de outra empresa.
grant execute on function app.claim_uuid(jsonb, text)
  to authenticated, storefront_server, app_owner;

-- ------------------------------------------- identidade (membro)
-- Só existe em transação authenticated com claims de membro
-- válidas. Em transação da loja, claims/GUC de usuário forjados
-- são ignorados; fora de authenticated também não vira
-- identidade. aud, quando presente, tem de ser 'authenticated'
-- (JWT do provedor); claims afirmadas pelo servidor a incluem.
create or replace function app.current_user_id() returns uuid
language sql stable set search_path = public, pg_temp as $$
  select case
    when coalesce(current_setting('role', true), '')
           = 'authenticated'
     and app.claims_valid(app.jwt_claims())
     and app.jwt_claims() ->> 'role' = 'authenticated'
     and coalesce(app.jwt_claims() ->> 'aud', 'authenticated')
           = 'authenticated'
    then app.claim_uuid(app.jwt_claims(), 'sub')
    end
$$;

-- ------------------------------------------------- loja (escopo)
create or replace function app.is_storefront_server()
returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce(
    current_setting('role', true) = 'storefront_server'
    and app.claims_valid(app.jwt_claims())
    and app.jwt_claims() ->> 'role' = 'storefront_server'
    and app.jwt_claims() ->> 'actor_kind' = 'loja'
    and app.claim_uuid(app.jwt_claims(), 'company_id')
          is not null,
    false)
$$;

create or replace function app.current_storefront_company()
returns uuid
language sql stable set search_path = public, pg_temp as $$
  select case when app.is_storefront_server()
    then app.claim_uuid(app.jwt_claims(), 'company_id')
    end
$$;

-- is_storefront_for / is_company_member / has_company_role /
-- actor_role (038) delegam aos helpers acima e não mudam:
-- papel continua vindo de company_members, nunca das claims.

-- --------------------------------------------- bootstrap interno
-- Sem amarra ao nome do migrador: capacidade, não nome.
-- app_server/app_job NÃO são membros de app_owner (042) e não
-- passam; o migrador (membership ADMIN+SET em app_owner) e
-- superusuário de manutenção passam, desde que nenhum papel
-- de aplicação esteja assumido e não haja claims de ator
-- válidas (transação de membro/loja nunca é bootstrap).
create or replace function app.is_internal_bootstrap()
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(
    current_setting('role', true) is null
    or current_setting('role', true) in ('none', ''),
    false)
  and app.current_user_id() is null
  and not app.is_storefront_server()
  and exists (select 1 from pg_roles r
               where r.rolname = session_user
                 and (r.rolsuper
                      or pg_has_role(session_user,
                                     'app_owner', 'member')))
$$;
revoke all on function app.is_internal_bootstrap()
  from public, anon, authenticated, storefront_server,
       app_server, app_job;

-- --------------------------------------- perfil e empresa (bootstrap)
-- Perfil preguiçoso a partir das claims (plano §2.2): uid e
-- e-mail das claims verificadas, idempotente. Sem claims de
-- membro válidas, nega. A FK profiles→auth.users e as
-- superfícies de conta são da 2.6 (Auth real).
create or replace function app.ensure_profile()
returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_uid uuid := app.current_user_id();
  v_email text := nullif(app.jwt_claims() ->> 'email', '');
begin
  if v_uid is null then
    raise exception 'sem_identidade' using errcode = '42501';
  end if;
  insert into public.profiles(id, email)
  values (v_uid, v_email)
  on conflict (id) do nothing;
  return v_uid;
end $$;
revoke all on function app.ensure_profile()
  from public, anon, storefront_server, app_server, app_job;
grant execute on function app.ensure_profile() to authenticated;

-- Criação de empresa + primeiro owner numa transação (plano
-- §2.2): claims → ensure_profile → companies →
-- company_members(owner) → auditoria. A exceção de bootstrap
-- na governança (abaixo) é o que permite o primeiro membro;
-- empresa+membro na mesma transação ⇒ não existe empresa
-- vazia commitada visível para auto-inserção. Teto de
-- empresas por usuário como trava anti-abuso inicial
-- (decisão de produto a rever na camada comercial).
create or replace function app.create_company(
  p_name text, p_slug text)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_uid uuid := app.current_user_id();
  v_company uuid;
  v_owned int;
begin
  if v_uid is null then
    raise exception 'sem_identidade' using errcode = '42501';
  end if;
  if p_name is null or char_length(trim(p_name)) = 0
     or p_slug is null
     or p_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    raise exception 'empresa_invalida' using errcode = '23514';
  end if;
  perform app.ensure_profile();
  select count(*) into v_owned
    from public.company_members m
   where m.user_id = v_uid and m.role = 'owner';
  if v_owned >= 10 then
    raise exception 'limite_empresas' using errcode = '23514';
  end if;
  begin
    insert into public.companies(name, slug)
    values (trim(p_name), p_slug)
    returning id into v_company;
  exception when unique_violation then
    raise exception 'slug_em_uso' using errcode = '23505';
  end;
  insert into public.company_members(company_id, user_id, role)
  values (v_company, v_uid, 'owner');
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_company, v_uid, 'company_created', 'companies',
          v_company, jsonb_build_object('slug', p_slug));
  return v_company;
end $$;
revoke all on function app.create_company(text, text)
  from public, anon, storefront_server, app_server, app_job;
grant execute on function app.create_company(text, text)
  to authenticated;

-- ------------------------------ exceção de bootstrap na governança
-- Redefine a guarda da 035 com UMA exceção estreita: INSERT do
-- primeiro membro, papel owner, user_id = ator das claims,
-- empresa ainda sem nenhum membro — sob o advisory lock que já
-- é a primeira trava da governança. Todo o resto idêntico.
create or replace function app.guard_company_member_write()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_actor_role text;
  v_company uuid := coalesce(new.company_id, old.company_id);
  v_owners int;
  v_members int;
begin
  -- Bootstrap/seed/migração sem papel da aplicação assumido:
  -- fora do alcance desta guarda (capacidade conferida por
  -- app.is_internal_bootstrap() onde a função é chamável).
  if coalesce(current_setting('role', true), 'none')
       <> 'authenticated' then
    return coalesce(new, old);
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:membros:' || v_company::text, 0));

  -- Exceção de bootstrap (043): primeiro owner é o próprio
  -- ator das claims, empresa sem nenhum membro. Sem GUC, sem
  -- flag: a condição é o estado + a identidade verificada.
  if tg_op = 'INSERT' and v_actor is not null
     and new.user_id = v_actor and new.role = 'owner' then
    select count(*) into v_members
      from public.company_members m
     where m.company_id = v_company;
    if v_members = 0 then
      insert into public.audit_logs(
        company_id, actor_user_id, action, entity, entity_id,
        summary)
      values (v_company, v_actor, 'member_created',
              'company_members', new.user_id,
              jsonb_build_object('targetUserId', new.user_id,
                                 'role', new.role,
                                 'bootstrap', true));
      return new;
    end if;
  end if;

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
revoke all on function app.guard_company_member_write()
  from public, anon, authenticated, storefront_server,
       app_server, app_job;

reset role;
