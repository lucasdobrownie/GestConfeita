-- GestConfeita · correção obrigatória da Etapa 1 (auditoria
-- complementar) · 038 — contexto cruzado, grants fechados,
-- matriz de permissões no banco e loja mínima.
--
-- DECISÃO ARQUITETURAL (registrada; vale até decisão contrária
-- implementada e auditada):
--   * O banco é acessado SOMENTE pelo servidor da aplicação, por
--     conexão direta com papel de login mínimo futuro (a criar na
--     Etapa 2; hoje PGlite local). O schema `app` fica FORA da
--     Data API e de qualquer exposição pública; `public` também
--     não é exposto a JWT de usuário nesta etapa.
--   * Os GUCs app.user_id / app.actor_kind / app.company_id são
--     CONTEXTO INTERNO DO SERVIDOR, não autenticação: quem executa
--     SQL na sessão pode redefini-los (achado C1). Por isso eles só
--     valem combinados com o papel assumido na transação
--     (authenticated+membro, storefront_server+loja) e nunca
--     atravessam de um ator para outro (ver helpers abaixo).
--   * Identidade real é Etapa 2: auth.uid()/claims assinadas
--     substituem app.current_user_id(); até lá, nenhuma garantia
--     desta migration vale contra quem já tem sessão SQL direta
--     com poder de SET ROLE/reset — vale contra os papéis da
--     aplicação assumidos pelo servidor e contra exposição
--     acidental futura (Data API/RPC) dos papéis anon/authenticated.
--   * service_role, se existir no provedor, NÃO é o caminho do
--     servidor: seus grants são revogados abaixo quando o papel
--     existe (sem criar papel desnecessário). Usá-lo como atalho
--     inverteria o fail-closed (BYPASSRLS).
-- PGlite é uma conexão só: nada aqui prova concorrência real
-- entre conexões nem defaults do provedor (PostgreSQL real).

-- ---------------------------------------------------- contexto (A)
-- current_user_id só existe em transação de membro: em transação
-- da loja, app.user_id forjado é ignorado; fora de authenticated
-- (seed/migração como dono) também não vira identidade.
create or replace function app.current_user_id() returns uuid
language sql stable set search_path = public, pg_temp as $$
  select case
    when coalesce(current_setting('role', true), '') = 'authenticated'
     and coalesce(current_setting('app.actor_kind', true), '') = 'membro'
    then nullif(current_setting('app.user_id', true), '')::uuid
    end
$$;

create or replace function app.is_storefront_server()
returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce(current_setting('role', true), '')
           = 'storefront_server'
     and coalesce(current_setting('app.actor_kind', true), '')
           = 'loja'
$$;

create or replace function app.current_storefront_company()
returns uuid
language sql stable set search_path = public, pg_temp as $$
  select case when app.is_storefront_server()
    then nullif(current_setting('app.company_id', true), '')::uuid
    end
$$;

create or replace function app.is_storefront_for(p_company_id uuid)
returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce(p_company_id is not null
     and app.current_storefront_company() = p_company_id, false)
$$;

-- Membro: loja escopada OU membro interno — nunca os dois: em
-- transação da loja o GUC de usuário é ignorado (current_user_id
-- nulo) e em transação de membro o GUC de empresa da loja é
-- ignorado (is_storefront_for falso fora do papel da loja).
create or replace function app.is_company_member(p_company_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select case
    when app.is_storefront_server()
      then app.is_storefront_for(p_company_id)
    when coalesce(current_setting('role', true), '')
           = 'authenticated'
      then exists (
        select 1 from public.company_members m
        where m.company_id = p_company_id
          and m.user_id = app.current_user_id())
    else false
    end
$$;

create or replace function app.has_company_role(
  p_company_id uuid, p_roles text[])
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select case
    when app.is_storefront_server()
      then app.is_storefront_for(p_company_id)
           and 'member' = any(p_roles)
    when coalesce(current_setting('role', true), '')
           = 'authenticated'
      then exists (
        select 1 from public.company_members m
        where m.company_id = p_company_id
          and m.user_id = app.current_user_id()
          and m.role = any(p_roles))
    else false
    end
$$;

-- Papel real do ator na empresa ('loja' distinto de 'member':
-- equivalência operacional da loja não vira capacidade interna).
create or replace function app.actor_role(p_company_id uuid)
returns text
language sql stable security definer
set search_path = public, pg_temp as $$
  select case
    when app.is_storefront_server()
      then case when app.is_storefront_for(p_company_id)
                then 'loja' end
    when coalesce(current_setting('role', true), '')
           = 'authenticated'
      then (select m.role from public.company_members m
            where m.company_id = p_company_id
              and m.user_id = app.current_user_id())
    end
$$;

create or replace function app.is_writer(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id)
                  in ('owner', 'admin', 'member'), false)
$$;

create or replace function app.is_company_admin(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id)
                  in ('owner', 'admin'), false)
$$;

-- Liberações da matriz (analytics_settings; ausência = fechado).
create or replace function app.member_release(
  p_company_id uuid, p_kind text)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce((
    select case p_kind
             when 'commercial' then s.member_commercial
             when 'financial' then s.member_financial
             when 'viewer_operational' then s.viewer_operational
             else false end
    from public.analytics_settings s
    where s.company_id = p_company_id), false)
$$;

create or replace function app.can_read_financial(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id) in ('owner', 'admin')
    or (app.actor_role(p_company_id) = 'member'
        and app.member_release(p_company_id, 'financial')), false)
$$;

create or replace function app.can_read_costs(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.can_read_financial(p_company_id)
$$;

create or replace function app.can_read_commercial(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select coalesce(app.actor_role(p_company_id) in ('owner', 'admin')
    or (app.actor_role(p_company_id) = 'member'
        and (app.member_release(p_company_id, 'commercial')
             or app.member_release(p_company_id, 'financial'))),
    false)
$$;

create or replace function app.can_write_financial(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.can_read_financial(p_company_id)
$$;

-- Documento/dado pessoal: owner/admin apenas. Liberação
-- comercial/financeira do member NÃO libera dado pessoal
-- (matriz lib/domain/permissions.ts).
create or replace function app.can_read_personal(p_company_id uuid)
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_company_admin(p_company_id)
$$;

-- Helpers puros ganham search_path próprio (baixo da auditoria).
alter function app.storefront_normalize_text(text)
  set search_path = public, pg_temp;
alter function app.is_reserved_storefront_slug(text)
  set search_path = public, pg_temp;
alter function app.storefront_contrast_ratio(text, text)
  set search_path = public, pg_temp;

-- --------------------------------------- Pix só por função (F)
-- A loja não lê storefront_private_settings: recebe o Pix da
-- própria empresa, quando o checkout vai exibi-lo, por esta
-- função controlada (owner/admin também, para conferência).
create or replace function app.storefront_pix_for_checkout(
  p_company_id uuid)
returns table (pix_key text, pix_key_type text,
               pix_receiver_name text,
               max_pay_on_delivery_amount numeric)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_company_admin(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select p.pix_key, p.pix_key_type, p.pix_receiver_name,
           p.max_pay_on_delivery_amount
    from public.storefront_private_settings p
    where p.company_id = p_company_id;
end $$;

-- Cliente do checkout por contato exato, campos mínimos: a loja
-- não varre clientes/contatos (ver policies restritivas abaixo).
create or replace function app.storefront_find_customer_by_contact(
  p_company_id uuid, p_normalized_contact text)
returns table (id uuid, name text, privacy_notice_ack_at timestamptz,
               marketing_consent_at timestamptz,
               marketing_consent_source text)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_normalized_contact is null
     or char_length(p_normalized_contact) not between 8 and 20 then
    return;
  end if;
  return query
    select c.id, c.name, c.privacy_notice_ack_at,
           c.marketing_consent_at, c.marketing_consent_source
    from public.customer_contacts cc
    join public.customers c
      on c.company_id = cc.company_id and c.id = cc.customer_id
     and c.deleted_at is null
    where cc.company_id = p_company_id and cc.deleted_at is null
      and cc.kind in ('whatsapp', 'telefone')
      and cc.normalized_value = p_normalized_contact
    order by cc.is_primary desc, cc.created_at
    limit 1;
end $$;

create or replace function app.storefront_customer_addresses(
  p_company_id uuid, p_customer_id uuid)
returns table (id uuid, zip_code text, street text, number text,
               district text, is_default boolean)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select a.id, a.zip_code, a.street, a.number, a.district,
           a.is_default
    from public.customer_addresses a
    where a.company_id = p_company_id
      and a.customer_id = p_customer_id
      and a.deleted_at is null;
end $$;

-- Capacidade de produção agregada (sem user_id dos membros).
create or replace function app.storefront_production_capacity(
  p_company_id uuid)
returns table (daily_capacity_minutes int, working_days int[],
               is_active boolean)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_company_member(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select c.daily_capacity_minutes, c.working_days, c.is_active
    from public.production_member_capacity c
    where c.company_id = p_company_id;
end $$;

-- --------------------------- travas do checkout (G)
-- Ordem uniforme de travas do checkout (documentada; o
-- repositório chama ANTES de contar janela/capacidade e de
-- conferir idempotência — Frente 2):
--   1. idempotência (empresa+chave);
--   2. janela/dia (empresa+data da janela);
--   3. capacidade (empresa+dia planejado).
-- Advisory transacional: serializa checkouts concorrentes da
-- mesma empresa/janela sem travar a empresa inteira o dia todo
-- além da transação.
create or replace function app.storefront_checkout_lock(
  p_company_id uuid, p_window_start timestamptz,
  p_planned_date date, p_idempotency_key text)
returns void
language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if not (app.is_storefront_for(p_company_id)
          or app.is_writer(p_company_id)) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_idempotency_key is not null then
    perform pg_advisory_xact_lock(hashtextextended(
      'gestconfeita:checkout-idem:' || p_company_id::text
      || ':' || p_idempotency_key, 0));
  end if;
  if p_window_start is not null then
    perform pg_advisory_xact_lock(hashtextextended(
      'gestconfeita:checkout-janela:' || p_company_id::text
      || ':' || (p_window_start at time zone 'UTC')::date::text, 0));
  end if;
  if p_planned_date is not null then
    perform pg_advisory_xact_lock(hashtextextended(
      'gestconfeita:checkout-capacidade:' || p_company_id::text
      || ':' || p_planned_date::text, 0));
  end if;
end $$;

-- Retry concorrente devolve o pedido existente (com a trava de
-- idempotência acima, quem chega depois enxerga o primeiro).
create or replace function app.storefront_checkout_existing(
  p_company_id uuid, p_idempotency_key text)
returns table (storefront_order_id uuid, sales_order_id uuid,
               payload_hash text)
language plpgsql stable security definer
set search_path = public, pg_temp as $$
begin
  if not app.is_storefront_for(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  return query
    select so.id, so.sales_order_id, so.payload_hash
    from public.storefront_orders so
    where so.company_id = p_company_id
      and so.idempotency_key = p_idempotency_key;
end $$;

-- Slug alias × settings com trava por slug (corrida da auditoria):
-- a mesma chave serializa insert/update nas duas tabelas.
create or replace function app.check_storefront_slug_free()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(
    'gestconfeita:slug:' || new.slug, 0));
  if tg_op = 'UPDATE' and tg_table_name = 'storefront_slug_aliases'
     and new.company_id is distinct from old.company_id then
    raise exception 'slug_imutavel' using errcode = '23514';
  end if;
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
drop trigger if exists storefront_aliases_slug_free
  on public.storefront_slug_aliases;
create trigger storefront_aliases_slug_free
  before insert or update of slug, company_id
  on public.storefront_slug_aliases
  for each row execute function app.check_storefront_slug_free();

-- ------------------------------------------------ matriz no banco (E)
-- Policies RESTRITIVAS (AND com as permissivas existentes) para
-- authenticated. Member/viewer sem liberação não leem financeiro,
-- custo/precificação, documento/anexo financeiro por SQL direto;
-- owner/admin leem; member com liberação lê o liberado.
-- Tabelas mistas (operacional + sensível na mesma linha) que os
-- repositórios de member/viewer leem para operar — encomenda e
-- valores dela, clientes/contatos/endereço de entrega, saldos e
-- lotes por quantidade, compras/recebimento por quantidade,
-- receita/produção — continuam legíveis por quem opera, com
-- views operacionais sem as colunas sensíveis abaixo para a
-- Frente 2 migrar as leituras e então fechar a base. Resíduo
-- documentado no relatório: nessas tabelas mistas, SQL direto de
-- member (e, nas de leitura resumida, viewer) ainda alcança a
-- coluna sensível da própria empresa; a aplicação omite/mascara.

-- Financeiro puro: só quem lê financeiro.
do $$ declare t text; begin
  foreach t in array array[
    'financial_period_closings', 'financial_transfers',
    'financial_recurring_rules', 'bank_statement_imports',
    'bank_statement_lines', 'financial_reconciliation_matches',
    'legacy_staging_financial_entries',
    'legacy_staging_customers', 'legacy_staging_recipes',
    'legacy_staging_ingredients', 'legacy_staging_sales_orders',
    'legacy_staging_sales_payments']
  loop
    execute format(
      'drop policy if exists %I_matrix_select on public.%I', t, t);
    execute format(
      'create policy %I_matrix_select on public.%I '
      'as restrictive for select to authenticated '
      'using (app.can_read_financial(company_id))', t, t);
    execute format(
      'drop policy if exists %I_matrix_write on public.%I', t, t);
    execute format(
      'create policy %I_matrix_write on public.%I '
      'as restrictive for all to authenticated '
      'using (app.can_write_financial(company_id)) '
      'with check (app.can_write_financial(company_id))', t, t);
  end loop;
end $$;

-- Financeiro de integração: member que opera a encomenda/compra
-- lê e escreve SÓ a linha vinculada à operação (título/baixa da
-- encomenda que opera); título manual/caixa é financeiro puro.
-- Viewer não lê nem escreve nenhuma.
do $$ declare r record; begin
  for r in select * from (values
    ('financial_entries',
     'sales_order_id is not null or purchase_order_id is not null '
     || 'or goods_receipt_id is not null '
     || 'or stock_operation_id is not null '
     || 'or production_order_id is not null '
     || 'or integration_role is not null'),
    ('financial_settlements',
     'sales_order_id is not null or sales_order_payment_id is not null '
     || 'or purchase_order_id is not null '
     || 'or goods_receipt_id is not null '
     || 'or stock_operation_id is not null '
     || 'or production_order_id is not null '
     || 'or integration_role is not null'),
    ('financial_accrual_postings',
     'sales_order_id is not null or purchase_order_id is not null '
     || 'or goods_receipt_id is not null '
     || 'or stock_operation_id is not null '
     || 'or production_order_id is not null '
     || 'or integration_role is not null'),
    ('financial_integration_events',
     'sales_order_id is not null or purchase_order_id is not null '
     || 'or goods_receipt_id is not null '
     || 'or stock_operation_id is not null '
     || 'or production_order_id is not null'),
    ('financial_installment_groups',
     'origin in (''encomenda'', ''compra'', ''integracao'')'),
    ('financial_settlement_allocations',
     'exists (select 1 from public.financial_settlements s '
     || 'where s.company_id = financial_settlement_allocations.company_id and s.id = financial_settlement_allocations.settlement_id '
     || 'and (s.sales_order_id is not null '
     || 'or s.integration_role is not null))')
  ) as v(tbl, linked)
  loop
    execute format(
      'drop policy if exists %I_matrix_select on public.%I',
      r.tbl, r.tbl);
    execute format(
      'create policy %I_matrix_select on public.%I '
      'as restrictive for select to authenticated '
      'using (app.can_read_financial(company_id) '
      'or (app.is_writer(company_id) and (%s)))',
      r.tbl, r.tbl, r.linked);
    execute format(
      'drop policy if exists %I_matrix_write on public.%I',
      r.tbl, r.tbl);
    execute format(
      'create policy %I_matrix_write on public.%I '
      'as restrictive for all to authenticated '
      'using (app.can_write_financial(company_id) '
      'or (app.is_writer(company_id) and (%s))) '
      'with check (app.can_write_financial(company_id) '
      'or (app.is_writer(company_id) and (%s)))',
      r.tbl, r.tbl, r.linked, r.linked);
  end loop;
end $$;

-- Contas/categorias: leitura operacional (nome/tipo, sem saldo
-- nas views para quem não lê financeiro — as views de saldo são
-- security_invoker e as baixas acima já filtram); escrita só
-- owner/admin (semeadura é por função definer).
do $$ declare t text; cmd text; begin
  foreach t in array array[
    'financial_accounts', 'financial_categories',
    'analytics_settings', 'ai_settings',
    'production_member_capacity', 'storefront_private_settings']
  loop
    foreach cmd in array array['insert', 'update', 'delete'] loop
      execute format(
        'drop policy if exists %I_matrix_admin_%s on public.%I',
        t, cmd, t);
      execute format(
        'create policy %I_matrix_admin_%s on public.%I '
        'as restrictive for %s to authenticated %s',
        t, cmd, t, cmd,
        case cmd
          when 'insert' then
            'with check (app.is_company_admin(company_id))'
          when 'delete' then
            'using (app.is_company_admin(company_id))'
          else 'using (app.is_company_admin(company_id)) '
               || 'with check (app.is_company_admin(company_id))'
        end);
    end loop;
  end loop;
end $$;
-- Pix integral: authenticated só owner/admin (member usa a
-- função mascarada; loja usa storefront_pix_for_checkout).
drop policy if exists storefront_private_settings_matrix_select
  on public.storefront_private_settings;
create policy storefront_private_settings_matrix_select
  on public.storefront_private_settings
  as restrictive for select to authenticated
  using (app.is_company_admin(company_id));

-- supplier_items não tinha autor; sem ele, member que cadastra
-- preço de compra não enxergaria a própria linha no RETURNING
-- (custo alheio segue fechado). Default pelo contexto do
-- servidor; linhas antigas ficam null (só owner/admin/liberação).
alter table public.supplier_items
  add column if not exists created_by uuid
    references public.profiles(id);
alter table public.supplier_items
  alter column created_by set default app.current_user_id();

-- Custo/precificação puros: só quem lê custo. Linha criada pelo
-- próprio member continua legível por ele (ele acabou de
-- calcular/cadastrar; o shape da aplicação omite sem liberação).
do $$ declare t text; begin
  foreach t in array array[
    'pricing_settings', 'pricing_setting_items']
  loop
    execute format(
      'drop policy if exists %I_matrix_select on public.%I', t, t);
    execute format(
      'create policy %I_matrix_select on public.%I '
      'as restrictive for select to authenticated '
      'using (app.can_read_costs(company_id))', t, t);
  end loop;
  foreach t in array array[
    'pricing_snapshots', 'recipe_cost_snapshots',
    'ingredient_price_history', 'pricing_reviews',
    'supplier_items']
  loop
    execute format(
      'drop policy if exists %I_matrix_select on public.%I', t, t);
    execute format(
      'create policy %I_matrix_select on public.%I '
      'as restrictive for select to authenticated '
      'using (app.can_read_costs(company_id) '
      'or created_by = app.current_user_id())', t, t);
  end loop;
end $$;

-- Metas comerciais/financeiras e uso de IA (custo estimado).
drop policy if exists analytics_goals_matrix_select
  on public.analytics_goals;
create policy analytics_goals_matrix_select on public.analytics_goals
  as restrictive for select to authenticated
  using (case
    when metric_key in ('encomendas_entregues_mes',
      'perda_producao_pct_max', 'rupturas_max',
      'clientes_recorrentes_90d')
      then app.is_company_member(company_id)
    when metric_key in ('faturamento_mensal', 'ticket_medio_mensal')
      then app.can_read_commercial(company_id)
    else app.can_read_financial(company_id) end);
do $$ declare cmd text; begin
  foreach cmd in array array['insert', 'update', 'delete'] loop
    execute format(
      'drop policy if exists analytics_goals_matrix_%s '
      'on public.analytics_goals', cmd);
    execute format(
      'create policy analytics_goals_matrix_%s '
      'on public.analytics_goals as restrictive for %s '
      'to authenticated %s', cmd, cmd,
      case cmd
        when 'insert' then
          'with check (app.is_company_admin(company_id))'
        when 'delete' then
          'using (app.is_company_admin(company_id))'
        else 'using (app.is_company_admin(company_id)) '
             || 'with check (app.is_company_admin(company_id))'
      end);
  end loop;
end $$;
drop policy if exists ai_usage_events_matrix_select
  on public.ai_usage_events;
create policy ai_usage_events_matrix_select on public.ai_usage_events
  as restrictive for select to authenticated
  using (app.is_company_admin(company_id)
         or user_id = app.current_user_id());

-- Anexos: comprovante é financeiro; referência/outro é
-- operacional do member; viewer não lê anexo nenhum por SQL.
drop policy if exists sales_attachments_matrix_select
  on public.sales_attachments;
create policy sales_attachments_matrix_select
  on public.sales_attachments
  as restrictive for select to authenticated
  using (app.can_read_financial(company_id)
         or (app.is_writer(company_id)
             and purpose in ('referencia', 'outro')));

-- Mensagens ao cliente (telefone/texto) e notificações internas:
-- só quem escreve opera; viewer não lê por SQL direto.
do $$ declare t text; begin
  foreach t in array array[
    'customer_message_log', 'internal_notifications',
    'production_member_capacity']
  loop
    execute format(
      'drop policy if exists %I_matrix_select on public.%I', t, t);
    execute format(
      'create policy %I_matrix_select on public.%I '
      'as restrictive for select to authenticated '
      'using (app.is_writer(company_id))', t, t);
  end loop;
end $$;

-- Perfil: só o próprio é alterável (e-mail já fora do SELECT).
drop policy if exists profiles_matrix_update on public.profiles;
create policy profiles_matrix_update on public.profiles
  as restrictive for update to authenticated
  using (id = app.current_user_id())
  with check (id = app.current_user_id());

-- Viewer não escreve nada (tabelas da empresa), salvo o
-- assistente de IA do próprio usuário (ai_* já é own-user) e o
-- próprio perfil acima. Restritiva: não concede escrita a ninguém.
do $$ declare r record; begin
  for r in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid
     and a.attname = 'company_id' and a.attnum > 0
     and not a.attisdropped
    where n.nspname = 'public' and c.relkind = 'r'
      and c.relname not like 'ai\_%'
      and c.relname <> 'schema_migrations'
  loop
    execute format(
      'drop policy if exists %I_matrix_viewer_insert on public.%I',
      r.relname, r.relname);
    execute format(
      'create policy %I_matrix_viewer_insert on public.%I '
      'as restrictive for insert to authenticated '
      'with check (app.is_writer(company_id))',
      r.relname, r.relname);
    execute format(
      'drop policy if exists %I_matrix_viewer_update on public.%I',
      r.relname, r.relname);
    execute format(
      'create policy %I_matrix_viewer_update on public.%I '
      'as restrictive for update to authenticated '
      'using (app.is_writer(company_id)) '
      'with check (app.is_writer(company_id))',
      r.relname, r.relname);
    execute format(
      'drop policy if exists %I_matrix_viewer_delete on public.%I',
      r.relname, r.relname);
    execute format(
      'create policy %I_matrix_viewer_delete on public.%I '
      'as restrictive for delete to authenticated '
      'using (app.is_writer(company_id))',
      r.relname, r.relname);
  end loop;
end $$;

-- Validação de comprovante para registrar pagamento sem expor o
-- anexo: writer confirma vínculo anexo<->encomenda sem ler
-- metadados do comprovante (Frente 2 usa no lugar do SELECT).
create or replace function app.sales_attachment_for_payment(
  p_company_id uuid, p_attachment_id uuid, p_order_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp as $$
  select app.is_writer(p_company_id) and exists (
    select 1 from public.sales_attachments a
     where a.company_id = p_company_id and a.id = p_attachment_id
       and a.sales_order_id = p_order_id
       and a.deleted_at is null)
$$;
comment on function app.sales_attachment_for_payment(uuid,uuid,uuid) is
  'Confirma vínculo comprovante/encomenda para writer sem expor anexo.';

-- ------------------------------------------ views operacionais
-- Sem colunas sensíveis, filtradas pelo ator (dono da view não
-- vaza: o WHERE é o escopo). Frente 2 migra as leituras de
-- member/viewer/loja para cá; depois a base pode fechar mais.
create or replace view public.stock_item_balances_operational
with (security_barrier = true) as
  select company_id, stock_item_id, location_id, qty_on_hand,
         qty_reserved, last_movement_at, updated_at
  from public.stock_item_balances
  where app.is_company_member(company_id);
create or replace view public.stock_lots_operational
with (security_barrier = true) as
  select id, company_id, stock_item_id, location_id, lot_code,
         is_implicit_default, supplier_id, received_at,
         manufactured_at, expires_at, initial_qty, status,
         status_reason, created_at, updated_at
  from public.stock_lots
  where app.is_company_member(company_id);
create or replace view public.recipe_versions_operational
with (security_barrier = true) as
  select id, company_id, recipe_id, version_number, status,
         yield_qty, yield_unit_code, yield_label, net_weight_g,
         density_g_per_ml, prep_minutes, oven_minutes,
         rest_minutes, instructions, notes, labor_minutes,
         published_at, created_at, updated_at, water_liters,
         energy_kwh, gas_kg, loss_pct
  from public.recipe_versions
  where app.is_company_member(company_id);
create or replace view public.customers_operational
with (security_barrier = true) as
  select id, company_id, person_type, name, status, source,
         birthday_month, birthday_day, tags, marketing_consent_at,
         privacy_notice_ack_at, anonymized_at, created_at,
         updated_at, deleted_at
  from public.customers
  where app.is_writer(company_id);
create or replace view public.suppliers_operational
with (security_barrier = true) as
  select id, company_id, name, phone, email, is_active,
         trade_name, person_type, lead_time_days, created_at,
         updated_at, deleted_at
  from public.suppliers
  where app.is_writer(company_id);
revoke all on public.stock_item_balances_operational,
  public.stock_lots_operational,
  public.recipe_versions_operational,
  public.customers_operational, public.suppliers_operational
  from public, anon;
grant select on public.stock_item_balances_operational,
  public.stock_lots_operational,
  public.recipe_versions_operational
  to authenticated, storefront_server;
grant select on public.customers_operational,
  public.suppliers_operational to authenticated;

-- ------------------------------------------------- loja mínima (F)
-- Sem leitura geral de clientes/custos/financeiro/Pix/documentos:
-- só o fluxo do checkout da própria empresa, contexto validado
-- (is_storefront_for nas policies permissivas da 036 + restritivas
-- abaixo), escrita só nos fluxos do checkout, DELETE só antiabuso
-- (storefront_rate_events, já era o único).
revoke select on public.storefront_private_settings
  from storefront_server;
drop policy if exists storefront_private_settings_storefront_server
  on public.storefront_private_settings;
revoke select on public.production_member_capacity,
  public.financial_period_closings,
  public.financial_account_balances,
  public.stock_item_balances, public.stock_lots,
  public.stock_movement_lines, public.stock_operations
  from storefront_server;
drop policy if exists production_member_capacity_storefront_server
  on public.production_member_capacity;
drop policy if exists financial_period_closings_storefront_server
  on public.financial_period_closings;
drop policy if exists stock_item_balances_storefront_server
  on public.stock_item_balances;
drop policy if exists stock_lots_storefront_server
  on public.stock_lots;
drop policy if exists stock_movement_lines_storefront_server
  on public.stock_movement_lines;
drop policy if exists stock_operations_storefront_server
  on public.stock_operations;
-- Disponibilidade/capacidade da loja passam pelas views
-- operacionais e pela função agregada acima (Frente 2 ajusta as
-- consultas que ainda leem a base).

-- Notificações: loja só cria (checkout), não lê/altera as internas.
revoke select, update on public.internal_notifications
  from storefront_server;
drop policy if exists internal_notifications_storefront_server
  on public.internal_notifications;
create policy internal_notifications_storefront_insert
  on public.internal_notifications
  for insert to storefront_server
  with check (app.is_storefront_for(company_id));

-- Clientes/contatos/endereços: leitura só de quem já é cliente
-- da loja (origem loja ou pedido da loja); cadastro manual é
-- alcançado só pelo contato exato via função controlada.
drop policy if exists customers_storefront_matrix_select
  on public.customers;
create policy customers_storefront_matrix_select
  on public.customers as restrictive for select
  to storefront_server
  using (source = 'loja' or exists (
    select 1 from public.storefront_orders so
    join public.sales_orders o
      on o.company_id = so.company_id and o.id = so.sales_order_id
    where so.company_id = customers.company_id
      and o.customer_id = customers.id));
do $$ declare t text; begin
  foreach t in array array['customer_contacts', 'customer_addresses']
  loop
    execute format(
      'drop policy if exists %I_storefront_matrix_select on public.%I',
      t, t);
    execute format(
      'create policy %I_storefront_matrix_select on public.%I '
      'as restrictive for select to storefront_server '
      'using (exists (select 1 from public.customers c '
      'where c.company_id = %I.company_id and c.id = %I.customer_id '
      'and (c.source = ''loja'' or exists ('
      'select 1 from public.storefront_orders so '
      'join public.sales_orders o on o.company_id = so.company_id '
      'and o.id = so.sales_order_id '
      'where so.company_id = c.company_id '
      'and o.customer_id = c.id))))', t, t, t, t);
  end loop;
end $$;

-- Encomendas da loja: só origem loja (itens/pagamentos/eventos/
-- requisitos/anexos/produção vinculados a ela).
drop policy if exists sales_orders_storefront_matrix_select
  on public.sales_orders;
create policy sales_orders_storefront_matrix_select
  on public.sales_orders as restrictive for select
  to storefront_server using (origin = 'loja');
do $$ declare t text; begin
  foreach t in array array[
    'sales_order_items', 'sales_order_payments',
    'sales_order_events', 'sales_order_stock_requirements']
  loop
    execute format(
      'drop policy if exists %I_storefront_matrix_select on public.%I',
      t, t);
    execute format(
      'create policy %I_storefront_matrix_select on public.%I '
      'as restrictive for select to storefront_server '
      'using (exists (select 1 from public.sales_orders o '
      'where o.company_id = %I.company_id '
      'and o.id = %I.sales_order_id '
      'and o.origin = ''loja''))', t, t, t, t);
  end loop;
  foreach t in array array[
    'production_demands', 'production_order_allocations']
  loop
    execute format(
      'drop policy if exists %I_storefront_matrix_select on public.%I',
      t, t);
    execute format(
      'create policy %I_storefront_matrix_select on public.%I '
      'as restrictive for select to storefront_server '
      'using (sales_order_id is not null and exists ('
      'select 1 from public.sales_orders o '
      'where o.company_id = %I.company_id '
      'and o.id = %I.sales_order_id '
      'and o.origin = ''loja''))', t, t, t, t);
  end loop;
end $$;
drop policy if exists sales_attachments_storefront_matrix_select
  on public.sales_attachments;
create policy sales_attachments_storefront_matrix_select
  on public.sales_attachments as restrictive for select
  to storefront_server
  using (purpose = 'comprovante' and exists (
    select 1 from public.storefront_orders so
    where so.company_id = sales_attachments.company_id
      and so.proof_attachment_id = sales_attachments.id));

-- Financeiro da loja: só integração vinculada ao pedido da loja;
-- contas só sistema/padrão (sem saldo: view revogada acima).
do $$ declare t text; begin
  foreach t in array array[
    'financial_entries', 'financial_settlements',
    'financial_accrual_postings', 'financial_integration_events']
  loop
    execute format(
      'drop policy if exists %I_storefront_matrix_select on public.%I',
      t, t);
    execute format(
      'create policy %I_storefront_matrix_select on public.%I '
      'as restrictive for select to storefront_server '
      'using (sales_order_id is not null and exists ('
      'select 1 from public.sales_orders o '
      'where o.company_id = %I.company_id '
      'and o.id = %I.sales_order_id '
      'and o.origin = ''loja''))', t, t, t, t);
  end loop;
end $$;
drop policy if exists financial_accounts_storefront_matrix_select
  on public.financial_accounts;
create policy financial_accounts_storefront_matrix_select
  on public.financial_accounts as restrictive for select
  to storefront_server using (is_system or is_default);
drop policy if exists
  financial_settlement_allocations_storefront_matrix_select
  on public.financial_settlement_allocations;
create policy
  financial_settlement_allocations_storefront_matrix_select
  on public.financial_settlement_allocations
  as restrictive for select to storefront_server
  using (exists (select 1 from public.financial_settlements s
                 join public.sales_orders o
                   on o.company_id = s.company_id
                  and o.id = s.sales_order_id
                 where s.company_id =
                     financial_settlement_allocations.company_id
                   and s.id =
                     financial_settlement_allocations.settlement_id
                   and o.origin = 'loja'));
drop policy if exists
  financial_installment_groups_storefront_matrix_select
  on public.financial_installment_groups;
create policy financial_installment_groups_storefront_matrix_select
  on public.financial_installment_groups
  as restrictive for select to storefront_server
  using (origin = 'encomenda');

-- Reservas: loja só holds dela / da encomenda da loja.
drop policy if exists stock_reservations_storefront_matrix_select
  on public.stock_reservations;
create policy stock_reservations_storefront_matrix_select
  on public.stock_reservations as restrictive for select
  to storefront_server
  using (source_type = 'loja'
         or (source_type = 'encomenda' and exists (
           select 1 from public.sales_orders o
           where o.company_id = stock_reservations.company_id
             and o.id = stock_reservations.source_id
             and o.origin = 'loja')));
drop policy if exists
  stock_reservation_lines_storefront_matrix_select
  on public.stock_reservation_lines;
create policy stock_reservation_lines_storefront_matrix_select
  on public.stock_reservation_lines as restrictive for select
  to storefront_server
  using (exists (select 1 from public.stock_reservations r
                 where r.company_id = stock_reservation_lines.company_id
                   and r.id = stock_reservation_lines.reservation_id
                   and (r.source_type = 'loja'
                        or r.source_type = 'encomenda')));

-- ------------------------------------------------ grants (B)
-- EXECUTE: revoga de todos os papéis da aplicação em TODAS as
-- funções de app (trigger inclusive — disparo legítimo não
-- precisa de EXECUTE e anexo a tabela temporária fica impossível)
-- e concede só listas fechadas justificadas.
do $$ declare f record; extra text := ''; begin
  if exists (select 1 from pg_roles where rolname = 'service_role')
  then extra := ', service_role'; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticator')
  then extra := extra || ', authenticator'; end if;
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app'
  loop
    execute format(
      'revoke all on function %s from public, anon, authenticated, '
      'storefront_server' || extra, f.sig);
  end loop;
end $$;

-- anon: só slug público, imagem e logo.
grant execute on function
  app.storefront_company_id_for_slug(text),
  app.public_storefront_image(text, uuid),
  app.public_storefront_logo(text)
  to anon;

-- authenticated (servidor como membro): helpers de policy/
-- contexto, slug, auditoria, contadores, núcleos de estoque,
-- semeaduras financeiras da integração, oráculos escopados,
-- assistente, resumos/máscara da loja e helpers puros usados em
-- check/trigger. Nenhuma função de trigger.
grant execute on function
  app.current_user_id(),
  app.current_storefront_company(),
  app.is_storefront_server(),
  app.is_storefront_for(uuid),
  app.is_company_member(uuid),
  app.has_company_role(uuid, text[]),
  app.actor_role(uuid),
  app.is_writer(uuid),
  app.is_company_admin(uuid),
  app.member_release(uuid, text),
  app.can_read_financial(uuid),
  app.can_read_costs(uuid),
  app.can_read_commercial(uuid),
  app.can_write_financial(uuid),
  app.can_read_personal(uuid),
  app.storefront_company_id_for_slug(text),
  app.log_audit(uuid, text, text, uuid, jsonb),
  app.next_sales_document_number(uuid, text, int),
  app.next_production_order_number(uuid, int),
  app.post_stock_operation(jsonb),
  app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid),
  app.consume_stock_reservation_partial(jsonb),
  app.restore_stock_reservation_consumption(jsonb),
  app.set_stock_lot_status(uuid, uuid, text, text),
  app.rebuild_stock_balances(uuid),
  app.link_stock_lot_receipt_item(uuid, uuid, uuid),
  app.ensure_stock_item_for_ingredient(uuid, uuid),
  app.ensure_stock_item_for_variant(uuid, uuid),
  app.ensure_financial_integration_account(uuid),
  app.ensure_financial_system_categories(uuid),
  app.company_timezone(uuid),
  app.financial_period_locked(uuid, date),
  app.financial_category_compatible(uuid, uuid, text[]),
  app.ai_notify(uuid, text, text),
  app.ai_quota_usage(uuid, date),
  app.storefront_pix_masked(uuid),
  app.sales_attachment_for_payment(uuid, uuid, uuid),
  app.storefront_pix_for_checkout(uuid),
  app.storefront_coupon_summary(uuid),
  app.storefront_review_summary(uuid),
  app.storefront_production_capacity(uuid),
  app.storefront_checkout_lock(uuid, timestamptz, date, text),
  app.storefront_normalize_text(text),
  app.is_reserved_storefront_slug(text),
  app.storefront_contrast_ratio(text, text)
  to authenticated;

-- storefront_server: helpers/contexto, slug, auditoria do
-- checkout, numeração de venda, holds de estoque, semeaduras da
-- integração, oráculos escopados, Pix/cliente/capacidade por
-- função e travas do checkout. Nada de IA, postagem de estoque,
-- consumo/restauração, Pix mascarado ou resumos internos.
grant execute on function
  app.current_user_id(),
  app.current_storefront_company(),
  app.is_storefront_server(),
  app.is_storefront_for(uuid),
  app.is_company_member(uuid),
  app.has_company_role(uuid, text[]),
  app.actor_role(uuid),
  app.is_writer(uuid),
  app.is_company_admin(uuid),
  app.member_release(uuid, text),
  app.can_read_financial(uuid),
  app.can_read_costs(uuid),
  app.can_read_commercial(uuid),
  app.can_write_financial(uuid),
  app.can_read_personal(uuid),
  app.storefront_company_id_for_slug(text),
  app.log_audit(uuid, text, text, uuid, jsonb),
  app.next_sales_document_number(uuid, text, int),
  app.create_stock_reservation(jsonb),
  app.transition_stock_reservation(uuid, uuid, text),
  app.adopt_storefront_stock_hold(uuid, uuid),
  app.extend_storefront_stock_hold(uuid, uuid, timestamptz),
  app.expire_stock_reservations(uuid),
  app.ensure_stock_item_for_ingredient(uuid, uuid),
  app.ensure_stock_item_for_variant(uuid, uuid),
  app.ensure_financial_integration_account(uuid),
  app.ensure_financial_system_categories(uuid),
  app.company_timezone(uuid),
  app.financial_period_locked(uuid, date),
  app.financial_category_compatible(uuid, uuid, text[]),
  app.storefront_pix_for_checkout(uuid),
  app.storefront_find_customer_by_contact(uuid, text),
  app.storefront_customer_addresses(uuid, uuid),
  app.storefront_production_capacity(uuid),
  app.storefront_checkout_lock(uuid, timestamptz, date, text),
  app.storefront_checkout_existing(uuid, text),
  app.storefront_normalize_text(text),
  app.is_reserved_storefront_slug(text)
  to storefront_server;

-- Grants excessivos herdados (TRUNCATE/REFERENCES/TRIGGER não
-- passam por RLS) fora de todos os papéis da aplicação; idem
-- service_role/authenticator quando existirem no provedor.
do $$ declare r record; extra text := ''; begin
  if exists (select 1 from pg_roles where rolname = 'service_role')
  then extra := ', service_role'; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticator')
  then extra := extra || ', authenticator'; end if;
  for r in
    select c.relname, c.relkind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'S')
  loop
    if r.relkind = 'S' then
      execute format(
        'revoke all on sequence public.%I from public, anon, '
        'authenticated, storefront_server' || extra, r.relname);
    else
      execute format(
        'revoke truncate, references, trigger on public.%I '
        'from public, anon, authenticated, storefront_server'
        || extra, r.relname);
      if extra <> '' then
        execute format(
          'revoke all on public.%I from service_role', r.relname);
      end if;
    end if;
  end loop;
end $$;

-- Schemas e TEMP: sem CREATE para papéis da aplicação; TEMP fora
-- (anexo de trigger a tabela temporária também morre aqui).
revoke create on schema public, app
  from public, anon, authenticated, storefront_server;
do $$ begin
  execute format(
    'revoke temporary on database %I from public, anon, '
    'authenticated, storefront_server', current_database());
  if exists (select 1 from pg_roles where rolname = 'service_role')
  then
    execute 'revoke all on schema public, app from service_role';
    execute format(
      'revoke temporary on database %I from service_role',
      current_database());
  end if;
exception when insufficient_privilege then
  raise notice 'sem privilégio para revogar TEMP/schema: conferir '
    'no PostgreSQL real com o papel migrador';
end $$;

-- Default privileges: função/tabela/sequência nova NÃO nasce
-- executável/legível por PUBLIC/anon/authenticated/loja (nem
-- service_role). Global + por schema + FOR ROLE dos papéis que
-- podem criar objetos no provedor, quando existirem e o migrador
-- tiver poder sobre eles; o que não der, vira NOTICE para
-- conferência no PostgreSQL real (não finge fechamento).
do $$
declare
  grantees text := 'public, anon, authenticated, storefront_server';
  owner_role text;
  v_stmt text;
begin
  if exists (select 1 from pg_roles where rolname = 'service_role')
  then grantees := grantees || ', service_role'; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticator')
  then grantees := grantees || ', authenticator'; end if;
  foreach v_stmt in array array[
    'alter default privileges revoke execute on functions from '
      || grantees,
    'alter default privileges in schema public '
      || 'revoke execute on functions from ' || grantees,
    'alter default privileges in schema app '
      || 'revoke execute on functions from ' || grantees,
    'alter default privileges revoke all on tables from '
      || grantees,
    'alter default privileges in schema public '
      || 'revoke all on tables from ' || grantees,
    'alter default privileges in schema app '
      || 'revoke all on tables from ' || grantees,
    'alter default privileges revoke all on sequences from '
      || grantees,
    'alter default privileges in schema public '
      || 'revoke all on sequences from ' || grantees,
    'alter default privileges in schema app '
      || 'revoke all on sequences from ' || grantees]
  loop
    execute v_stmt;
  end loop;
  foreach owner_role in array array[
    'postgres', 'supabase_admin', 'service_role', 'authenticated',
    'anon', 'storefront_server', 'authenticator']
  loop
    if exists (select 1 from pg_roles where rolname = owner_role)
    then
      begin
        execute format(
          'alter default privileges for role %I '
          'revoke execute on functions from ' || grantees,
          owner_role);
        execute format(
          'alter default privileges for role %I in schema public '
          'revoke execute on functions from ' || grantees,
          owner_role);
        execute format(
          'alter default privileges for role %I in schema app '
          'revoke execute on functions from ' || grantees,
          owner_role);
        execute format(
          'alter default privileges for role %I '
          'revoke all on tables from ' || grantees, owner_role);
        execute format(
          'alter default privileges for role %I in schema public '
          'revoke all on tables from ' || grantees, owner_role);
        execute format(
          'alter default privileges for role %I in schema app '
          'revoke all on tables from ' || grantees, owner_role);
        execute format(
          'alter default privileges for role %I '
          'revoke all on sequences from ' || grantees, owner_role);
      exception when insufficient_privilege or others then
        raise notice 'default privileges FOR ROLE % não aplicados '
          'por este migrador (%): conferir no PostgreSQL real',
          owner_role, sqlerrm;
      end;
    end if;
  end loop;
end $$;

-- Views públicas da loja continuam security_barrier como dono:
-- security_invoker quebraria o anon (sem grant nas bases) e as
-- colunas expostas são só catálogo público (conferido na
-- auditoria). Coluna sensível futura numa dessas views vaza para
-- anon: qualquer alteração nelas exige revisão de colunas.
comment on schema app is
  'Funções internas do servidor. Fora da Data API/exposição '
  'pública até decisão contrária implementada (038). GUCs app.* '
  'são contexto interno do servidor, não autenticação; '
  'identidade real (auth.uid) é Etapa 2.';
