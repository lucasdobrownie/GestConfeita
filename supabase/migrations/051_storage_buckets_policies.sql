-- GestConfeita · Etapa 3, subetapa 3.3 (plano S1/S6/S7) —
-- buckets e políticas de arquivo.
--
-- Desenho (inventário 3.2, simulação sobre documentação
-- oficial do provedor; suposições S-1–S-8 registradas lá):
-- três buckets — storefront-public (público, só logo, 5 MB,
-- JPG/PNG/WebP), company-media-private (privado, fotos
-- produto/receita, 5 MB), company-attachments-private
-- (privado, anexos/comprovantes, 10 MB, +PDF) — e políticas
-- em storage.objects por bucket + empresa do primeiro
-- segmento do caminho + papel/liberação da matriz.
-- Nenhuma política anon, nenhuma só por bucket_id (SELECT
-- amplo libera listagem — fechamento 2 da 3.2), nenhuma de
-- UPDATE (sem upsert). Comprovante amarrado à liberação
-- financeira real (app.can_read_financial, 038); legado sem
-- prefixo vendas/comprovante|referencia é tratado como
-- comprovante (fail-closed S7). Quarentena com
-- leitura/remoção escopadas ao writer da própria empresa
-- (confirmação 3.4); purga é job com credencial própria.
--
-- GATE DE CATÁLOGO (fechamento 1 da 3.2): esta migration
-- foi escrita sobre catálogo simulado. Se o schema storage
-- existir mas divergir do esperado (tabelas/colunas/RLS/
-- papéis/políticas residuais), ela ABORTA com erro claro
-- em vez de aplicar pela metade. Antes de qualquer
-- ambiente real do provedor, inventário real e conferência
-- das suposições S-1–S-8 continuam obrigatórios.
--
-- Sem schema storage (PGlite dev/test, PostgreSQL local sem
-- provedor): no-op documentado com NOTICE allowlistado no
-- migrador e inventário declarando a ausência — arquivo
-- continua no disco atrás da trava (3.1) e preview/
-- production seguem recusando operar arquivo até 3.4/3.5.
-- Em projeto do provedor o schema sempre existe; ausência
-- lá não é caminho de produção.
--
-- Nome real por ambiente: o migrador afirma
-- app.storage_bucket_prefix ('' produção, 'preview-'
-- preview) a partir de GESTCONFEITA_STORAGE_BUCKET_PREFIX;
-- as políticas reconhecem os dois conjuntos pelo helper
-- app.storage_bucket_kind, e a trava de inventário exige
-- exatamente um conjunto coerente. Migrations anteriores
-- intactas; head 51.

-- Helpers puros de política (sem depender de helper do
-- provedor — suposição S-5 não vira dependência), donos
-- app_owner como todo objeto app.* (042). O DDL de
-- buckets/políticas roda como migrador (reset role): no
-- provedor é o papel com poder sobre o schema storage;
-- app_owner não tem grant lá e não deve ter.
set role app_owner;
create or replace function app.storage_company_id(p_name text)
returns uuid
language sql immutable
set search_path = public, pg_temp as $$
  select case
    when split_part(coalesce(p_name, ''), '/', 1)
         ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    then split_part(p_name, '/', 1)::uuid
  end
$$;

create or replace function app.storage_bucket_kind(p_bucket_id text)
returns text
language sql immutable
set search_path = public, pg_temp as $$
  select case
    when p_bucket_id in ('storefront-public',
                         'preview-storefront-public')
      then 'publico'
    when p_bucket_id in ('company-media-private',
                         'preview-company-media-private')
      then 'midia-privada'
    when p_bucket_id in ('company-attachments-private',
                         'preview-company-attachments-private')
      then 'anexos-privados'
  end
$$;

revoke all on function app.storage_company_id(text),
  app.storage_bucket_kind(text)
  from public, anon, storefront_server, app_server, app_job;
grant execute on function app.storage_company_id(text),
  app.storage_bucket_kind(text) to authenticated;

-- Criar política que referencia helper app.* exige USAGE no
-- schema app + EXECUTE no helper para quem cria (migrador),
-- provado em PG real na 3.3 (PGlite superusuário mascarava).
-- Concessão mínima ao session_user desta migration, revogada
-- ao final dela; em tempo de consulta quem executa é
-- authenticated, que já tem os dois.
do $$
begin
  if session_user <> 'app_owner' then
    execute format('grant usage on schema app to %I',
                   session_user);
    execute format(
      'grant execute on function app.storage_company_id(text),'
      ' app.storage_bucket_kind(text) to %I', session_user);
  end if;
end $$;

reset role;

do $$
declare
  v_prefix text := coalesce(
    nullif(current_setting('app.storage_bucket_prefix', true), ''), '');
  v_missing text;
  v_residual text;
  v_bucket record;
  v_expected text[] := array[
    'gestconfeita_media_select', 'gestconfeita_media_insert',
    'gestconfeita_media_delete',
    'gestconfeita_attachments_select',
    'gestconfeita_attachments_insert',
    'gestconfeita_attachments_delete',
    'gestconfeita_logo_select', 'gestconfeita_logo_insert',
    'gestconfeita_logo_delete'];
begin
  if v_prefix not in ('', 'preview-') then
    raise exception
      'storage_bucket_prefix_invalido: % (esperado vazio ou preview-)',
      v_prefix using errcode = '22023';
  end if;

  if not exists (select 1 from pg_namespace
                 where nspname = 'storage') then
    raise notice
      'GestConfeita 051: schema storage ausente — buckets e '
      'politicas nao aplicados (dev/test sem provedor)';
    return;
  end if;

  -- Gate: catálogo precisa ser o esperado (S-1–S-4). Divergiu,
  -- aborta inteiro — nada de aplicar pela metade.
  select string_agg(item, ', ') into v_missing
  from (
    select 'tabela storage.buckets' as item
    where to_regclass('storage.buckets') is null
    union all
    select 'tabela storage.objects'
    where to_regclass('storage.objects') is null
    union all
    select 'coluna storage.buckets.' || c
    from unnest(array['id', 'name', 'public', 'file_size_limit',
                      'allowed_mime_types']) as c
    where to_regclass('storage.buckets') is not null
      and not exists (
        select 1 from pg_attribute a
        where a.attrelid = 'storage.buckets'::regclass
          and a.attname = c and a.attnum > 0
          and not a.attisdropped)
    union all
    select 'coluna storage.objects.' || c
    from unnest(array['bucket_id', 'name']) as c
    where to_regclass('storage.objects') is not null
      and not exists (
        select 1 from pg_attribute a
        where a.attrelid = 'storage.objects'::regclass
          and a.attname = c and a.attnum > 0
          and not a.attisdropped)
    union all
    select 'RLS em storage.objects'
    where to_regclass('storage.objects') is not null
      and not exists (
        select 1 from pg_class
        where oid = 'storage.objects'::regclass
          and relrowsecurity)
    union all
    select 'papel ' || r
    from unnest(array['anon', 'authenticated']) as r
    where not exists (select 1 from pg_roles where rolname = r)
  ) faltando;
  if v_missing is not null then
    raise exception
      'storage_catalogo_divergente: falta % — conferir '
      'inventario real do provedor (3.2, S-1-S-4) antes de '
      'aplicar buckets/politicas', v_missing
      using errcode = '42P01';
  end if;

  -- Política residual desconhecida em storage.objects pode
  -- ser permissiva e furar o desenho: aborta para revisão,
  -- nunca convive em silêncio.
  select string_agg(policyname, ', ') into v_residual
  from pg_policies
  where schemaname = 'storage' and tablename = 'objects'
    and policyname <> all (v_expected);
  if v_residual is not null then
    raise exception
      'storage_politica_residual: % — revisar/remover antes '
      'da 051; politica desconhecida pode liberar objeto',
      v_residual using errcode = '42501';
  end if;

  -- Buckets idempotentes: cria se falta; se existe divergente
  -- (público/limite/MIME), aborta em vez de corrigir calado.
  insert into storage.buckets
    (id, name, public, file_size_limit, allowed_mime_types)
  values
    (v_prefix || 'storefront-public',
     v_prefix || 'storefront-public', true, 5242880,
     array['image/jpeg', 'image/png', 'image/webp']),
    (v_prefix || 'company-media-private',
     v_prefix || 'company-media-private', false, 5242880,
     array['image/jpeg', 'image/png', 'image/webp']),
    (v_prefix || 'company-attachments-private',
     v_prefix || 'company-attachments-private', false, 10485760,
     array['image/jpeg', 'image/png', 'image/webp',
           'application/pdf'])
  on conflict (id) do nothing;

  for v_bucket in
    select * from (values
      (v_prefix || 'storefront-public', true, 5242880::bigint,
       array['image/jpeg', 'image/png', 'image/webp']),
      (v_prefix || 'company-media-private', false, 5242880::bigint,
       array['image/jpeg', 'image/png', 'image/webp']),
      (v_prefix || 'company-attachments-private', false,
       10485760::bigint,
       array['image/jpeg', 'image/png', 'image/webp',
             'application/pdf'])
    ) as esperado(id, publico, limite, mimes)
  loop
    if not exists (
      select 1 from storage.buckets b
      where b.id = v_bucket.id
        and b.public = v_bucket.publico
        and b.file_size_limit = v_bucket.limite
        and b.allowed_mime_types @> v_bucket.mimes
        and v_bucket.mimes @> b.allowed_mime_types) then
      raise exception
        'storage_bucket_divergente: % existe fora do desenho '
        '(publico/limite/MIME) — conferir antes de aplicar',
        v_bucket.id using errcode = '23514';
    end if;
  end loop;

  -- Políticas (drop+create: reexecução manual idempotente).
  -- Mídia privada: viewer lê foto operacional, só writer
  -- escreve/apaga; quarentena só writer lê/apaga.
  execute 'drop policy if exists gestconfeita_media_select '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_media_select
      on storage.objects for select to authenticated
      using (
        app.storage_bucket_kind(bucket_id) = 'midia-privada'
        and split_part(name, '/', 2)
            in ('produtos', 'receitas', 'quarantine')
        and case when split_part(name, '/', 2) = 'quarantine'
                 then app.is_writer(app.storage_company_id(name))
                 else app.is_company_member(
                        app.storage_company_id(name))
            end)
  $pol$;
  execute 'drop policy if exists gestconfeita_media_insert '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_media_insert
      on storage.objects for insert to authenticated
      with check (
        app.storage_bucket_kind(bucket_id) = 'midia-privada'
        and split_part(name, '/', 2)
            in ('produtos', 'receitas', 'quarantine')
        and app.is_writer(app.storage_company_id(name)))
  $pol$;
  execute 'drop policy if exists gestconfeita_media_delete '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_media_delete
      on storage.objects for delete to authenticated
      using (
        app.storage_bucket_kind(bucket_id) = 'midia-privada'
        and split_part(name, '/', 2)
            in ('produtos', 'receitas', 'quarantine')
        and app.is_writer(app.storage_company_id(name)))
  $pol$;

  -- Anexos: referência writer; comprovante e legado sem
  -- prefixo só owner/admin ou liberação financeira real;
  -- quarentena writer; apagar só owner/admin.
  execute 'drop policy if exists gestconfeita_attachments_select '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_attachments_select
      on storage.objects for select to authenticated
      using (
        app.storage_bucket_kind(bucket_id) = 'anexos-privados'
        and split_part(name, '/', 2) in ('vendas', 'quarantine')
        and case
          when split_part(name, '/', 2) = 'quarantine'
            then app.is_writer(app.storage_company_id(name))
          when split_part(name, '/', 3) = 'referencia'
            then app.is_writer(app.storage_company_id(name))
          else app.can_read_financial(
                 app.storage_company_id(name))
        end)
  $pol$;
  execute 'drop policy if exists gestconfeita_attachments_insert '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_attachments_insert
      on storage.objects for insert to authenticated
      with check (
        app.storage_bucket_kind(bucket_id) = 'anexos-privados'
        and split_part(name, '/', 2) in ('vendas', 'quarantine')
        and app.is_writer(app.storage_company_id(name)))
  $pol$;
  execute 'drop policy if exists gestconfeita_attachments_delete '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_attachments_delete
      on storage.objects for delete to authenticated
      using (
        app.storage_bucket_kind(bucket_id) = 'anexos-privados'
        and split_part(name, '/', 2) in ('vendas', 'quarantine')
        and app.is_company_admin(app.storage_company_id(name)))
  $pol$;

  -- Logo público: escrita/leitura direta só owner/admin no
  -- prefixo do logo. Leitura pública é do serviço (bucket
  -- público), sem SELECT amplo que liberaria listagem.
  execute 'drop policy if exists gestconfeita_logo_select '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_logo_select
      on storage.objects for select to authenticated
      using (
        app.storage_bucket_kind(bucket_id) = 'publico'
        and split_part(name, '/', 2) = 'loja'
        and split_part(name, '/', 3) = 'logo'
        and app.is_company_admin(app.storage_company_id(name)))
  $pol$;
  execute 'drop policy if exists gestconfeita_logo_insert '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_logo_insert
      on storage.objects for insert to authenticated
      with check (
        app.storage_bucket_kind(bucket_id) = 'publico'
        and split_part(name, '/', 2) = 'loja'
        and split_part(name, '/', 3) = 'logo'
        and app.is_company_admin(app.storage_company_id(name)))
  $pol$;
  execute 'drop policy if exists gestconfeita_logo_delete '
          'on storage.objects';
  execute $pol$
    create policy gestconfeita_logo_delete
      on storage.objects for delete to authenticated
      using (
        app.storage_bucket_kind(bucket_id) = 'publico'
        and split_part(name, '/', 2) = 'loja'
        and split_part(name, '/', 3) = 'logo'
        and app.is_company_admin(app.storage_company_id(name)))
  $pol$;
end $$;

-- Revoga a concessão temporária do migrador (acima).
set role app_owner;
do $$
begin
  if session_user <> 'app_owner' then
    execute format(
      'revoke execute on function app.storage_company_id(text),'
      ' app.storage_bucket_kind(text) from %I', session_user);
    execute format('revoke usage on schema app from %I',
                   session_user);
  end if;
end $$;
reset role;
