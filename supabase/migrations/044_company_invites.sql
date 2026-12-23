-- GestConfeita · Etapa 2, subetapa 2.6 · 044 — convites
-- próprios de membros (sem service_role) e FK condicional do
-- perfil para auth.users quando o schema do provedor existir.
--
-- Convite (plano §2.2): token de >=32 bytes gerado no servidor,
-- só o SHA-256 gravado; expiração de 7 dias; revogável; um
-- pendente por empresa+e-mail; admin convida member/viewer,
-- owner qualquer papel (governança da Etapa 1 continua valendo
-- no aceite e em qualquer escrita posterior em company_members).
-- Aceite exige sessão com e-mail confirmado igual ao convidado:
-- o servidor afirma email/email_verified nas claims a partir de
-- getUser() validado; token sozinho não concede nada. Link
-- vazado sem a conta certa é inútil. E-mail transacional é
-- camada posterior — o link é copiável pela UI.
set role app_owner;

create table if not exists public.company_invites (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  email text not null check (email = lower(trim(email)) and position('@' in email) > 1),
  role text not null check (role in ('owner','admin','member','viewer')),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  invited_by uuid not null references public.profiles(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by uuid references public.profiles(id),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (expires_at > created_at),
  check (accepted_at is null or revoked_at is null)
);
create unique index if not exists company_invites_pending_unique
  on public.company_invites(company_id, email)
  where accepted_at is null and revoked_at is null;
create index if not exists company_invites_company_idx
  on public.company_invites(company_id, created_at desc);

alter table public.company_invites enable row level security;

-- Gestão só owner/admin da própria empresa. O convidado NÃO lê
-- a tabela: o aceite é pela função definer abaixo, escopada ao
-- hash apresentado + e-mail confirmado das claims.
drop policy if exists company_invites_select on public.company_invites;
create policy company_invites_select on public.company_invites
  for select to authenticated
  using (app.is_company_admin(company_id));
drop policy if exists company_invites_insert on public.company_invites;
create policy company_invites_insert on public.company_invites
  for insert to authenticated
  with check (
    app.is_company_admin(company_id)
    and invited_by = app.current_user_id()
    and accepted_at is null and accepted_by is null
    and revoked_at is null
    -- admin não concede owner/admin (governança Etapa 1);
    -- só owner convida para papéis administrativos.
    and (role in ('member','viewer')
         or app.actor_role(company_id) = 'owner'));
drop policy if exists company_invites_update on public.company_invites;
create policy company_invites_update on public.company_invites
  for update to authenticated
  using (app.is_company_admin(company_id)
         and accepted_at is null and revoked_at is null)
  with check (app.is_company_admin(company_id)
              and accepted_at is null and accepted_by is null);
drop policy if exists company_invites_delete on public.company_invites;
create policy company_invites_delete on public.company_invites
  for delete to authenticated
  using (app.is_company_admin(company_id));

revoke all on public.company_invites
  from public, anon, storefront_server, app_server, app_job;
-- Papéis do provedor podem não existir (PGlite dev/teste):
-- revoke condicional, como na 042 — onde existem, fecham.
do $$
declare r text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.company_invites from %I', r);
    end if;
  end loop;
end $$;
grant select, insert, update, delete
  on public.company_invites to authenticated;

-- Aceite: uma transação, trava da linha, duplo aceite tem um
-- vencedor; já-membro é idempotente sem mudar o papel. A
-- inserção em company_members passa pela guarda de governança
-- (exceção estreita de convite abaixo): papel administrativo
-- só entra se um owner convidou para ele (policy de insert).
create or replace function app.accept_company_invite(p_token_hash text)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_uid uuid := app.current_user_id();
  v_email text := lower(nullif(app.jwt_claims() ->> 'email', ''));
  v_verified boolean :=
    coalesce((app.jwt_claims() ->> 'email_verified')::boolean, false);
  v_invite public.company_invites%rowtype;
begin
  if v_uid is null or v_email is null or not v_verified then
    raise exception 'convite_exige_email_confirmado'
      using errcode = '42501';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'convite_invalido' using errcode = '23514';
  end if;
  perform app.ensure_profile();
  select * into v_invite
    from public.company_invites
   where token_hash = p_token_hash
   for update;
  if not found or v_invite.revoked_at is not null
     or v_invite.expires_at <= now() then
    raise exception 'convite_invalido_ou_expirado'
      using errcode = '23514';
  end if;
  if v_invite.email <> v_email then
    raise exception 'convite_outro_email' using errcode = '42501';
  end if;
  if v_invite.accepted_at is not null then
    if v_invite.accepted_by = v_uid then
      return v_invite.company_id; -- idempotente
    end if;
    raise exception 'convite_ja_utilizado' using errcode = '23514';
  end if;
  if exists (select 1 from public.company_members m
              where m.company_id = v_invite.company_id
                and m.user_id = v_uid) then
    update public.company_invites
       set accepted_at = now(), accepted_by = v_uid
     where id = v_invite.id;
    return v_invite.company_id; -- já-membro: papel intacto
  end if;
  insert into public.company_members(company_id, user_id, role)
  values (v_invite.company_id, v_uid, v_invite.role);
  update public.company_invites
     set accepted_at = now(), accepted_by = v_uid
   where id = v_invite.id;
  insert into public.audit_logs(
    company_id, actor_user_id, action, entity, entity_id, summary)
  values (v_invite.company_id, v_uid, 'invite_accepted',
          'company_invites', v_invite.id,
          jsonb_build_object('role', v_invite.role));
  return v_invite.company_id;
end $$;
revoke all on function app.accept_company_invite(text)
  from public, anon, storefront_server, app_server, app_job;
grant execute on function app.accept_company_invite(text)
  to authenticated;
do $$
declare r text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format(
        'revoke all on function app.accept_company_invite(text) from %I', r);
    end if;
  end loop;
end $$;

-- Lista de membros: e-mail de perfil é coluna fechada na
-- matriz (038); esta definer devolve nome/papel a qualquer
-- membro e e-mail só a owner/admin da empresa.
create or replace function app.list_company_members(p_company_id uuid)
returns table(user_id uuid, display_name text, email text,
              role text, created_at timestamptz)
language sql stable security definer
set search_path = public, pg_temp as $$
  select m.user_id, p.display_name,
         case when app.is_company_admin(p_company_id)
              then p.email end,
         m.role, m.created_at
    from public.company_members m
    join public.profiles p on p.id = m.user_id
   where m.company_id = p_company_id
     and app.is_company_member(p_company_id)
   order by case m.role when 'owner' then 0 when 'admin' then 1
            when 'member' then 2 else 3 end, p.display_name
$$;
revoke all on function app.list_company_members(uuid)
  from public, anon, storefront_server, app_server, app_job;
grant execute on function app.list_company_members(uuid)
  to authenticated;
do $$
declare r text;
begin
  foreach r in array array['service_role', 'authenticator'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format(
        'revoke all on function app.list_company_members(uuid) from %I', r);
    end if;
  end loop;
end $$;

-- FK perfil → auth.users, condicional à existência do schema
-- e às permissões que o provedor disponibiliza ao app_owner.
-- Em alguns projetos hosted, auth é gerenciado por supabase_admin
-- e o migrador não pode delegar USAGE/REFERENCES ao dono NOLOGIN
-- da aplicação. Não ampliamos grants no schema interno do provedor:
-- nesse caso a FK é explicitamente omitida (NOTICE); a identidade
-- continua validada pelo servidor via getUser()/claims, e a
-- exclusão de conta segue fora do fluxo da aplicação.
-- Quando app_owner já possui ambas as permissões, cria a FK com
-- ON DELETE RESTRICT; perfis órfãos fazem a migration abortar.
do $$
declare
  v_auth_users oid;
  v_auth_schema oid;
begin
  select n.oid into v_auth_schema
    from pg_namespace n where n.nspname = 'auth';
  select c.oid into v_auth_users
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'auth' and c.relname = 'users';

  if v_auth_schema is not null and v_auth_users is not null
     and not exists (select 1 from pg_constraint
                      where conname = 'profiles_auth_user_fk'
                        and conrelid = 'public.profiles'::regclass) then
    if has_schema_privilege('app_owner', v_auth_schema, 'USAGE')
       and has_table_privilege('app_owner', v_auth_users, 'REFERENCES') then
      alter table public.profiles
        add constraint profiles_auth_user_fk
        foreign key (id) references auth.users(id) on delete restrict;
    else
      raise notice
        'profiles_auth_user_fk não criada: app_owner não possui '
        'USAGE/REFERENCES em auth.users; grants do schema gerenciado '
        'não serão ampliados (044)';
    end if;
  end if;
end $$;

-- Guarda de governança redefinida com a exceção estreita de
-- convite (restante idêntico à 043).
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


  -- Exceção de convite (044): o próprio convidado, com e-mail
  -- confirmado nas claims igual ao convite pendente e papel
  -- idêntico ao convidado, entra sem ser administrador. O
  -- direito é do e-mail confirmado; o token é o veículo de
  -- entrega validado em app.accept_company_invite(). Convite
  -- revogado/expirado/aceito ou papel divergente não abre nada.
  if tg_op = 'INSERT' and v_actor is not null
     and new.user_id = v_actor
     and coalesce((app.jwt_claims() ->> 'email_verified')::boolean, false)
     and exists (select 1 from public.company_invites i
                  where i.company_id = v_company
                    and i.email = lower(app.jwt_claims() ->> 'email')
                    and i.role = new.role
                    and i.accepted_at is null
                    and i.revoked_at is null
                    and i.expires_at > now()) then
    insert into public.audit_logs(
      company_id, actor_user_id, action, entity, entity_id,
      summary)
    values (v_company, v_actor, 'member_created',
            'company_members', new.user_id,
            jsonb_build_object('targetUserId', new.user_id,
                               'role', new.role, 'invite', true));
    return new;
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
