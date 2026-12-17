-- GestConfeita Fase 8 · etapas 1–2 — relatórios e indicadores:
-- configurações, metas e snapshot de categoria (plano fase8 §2,
-- §3.8, §4.1, §4.4).
--
-- Indicador continua derivado das fontes operacionais/financeiras;
-- aqui só gravam configuração, metas e o snapshot necessário para
-- relatório histórico por categoria não usar a categoria atual
-- retroativamente sem aviso. Nenhuma tabela de agregados/cache.
--
-- Permissão (decisão do usuário): financeiro/lucro/margem/custo/
-- receita detalhada/rankings monetários restritos por padrão a
-- owner/admin. member vê operação e quantidades, com liberação
-- comercial/financeira opcional abaixo; viewer vê só o painel
-- operacional resumido, sem valores sensíveis e sem nomes. A matriz
-- é aplicada no servidor (lib/domain/analytics.ts) e na exportação;
-- a RLS daqui isola empresas e reserva a escrita a owner/admin.
--
-- Snapshot de categoria: item novo grava a categoria do produto no
-- momento da venda (source 'venda', no repositório de vendas). O
-- backfill histórico usa a categoria ATUAL do produto e marca
-- 'atual_backfill' — aproximação rotulada, nunca snapshot fingido.
-- Personalizado sem produto fica sem categoria (linha própria
-- "sem categoria" no relatório).

-- ---------------------------------------------------- configurações
-- Uma linha por empresa; leitura sem linha usa os padrões do domínio
-- (leitura não escreve). Alteração só owner/admin, auditada.
create table if not exists public.analytics_settings (
  company_id uuid primary key
    references public.companies(id) on delete cascade,
  recurrence_window_days int not null default 90
    check (recurrence_window_days between 1 and 730),
  inactivity_window_days int not null default 90
    check (inactivity_window_days between 1 and 730),
  stale_stock_window_days int not null default 90
    check (stale_stock_window_days between 1 and 730),
  birthday_notice_days int not null default 30
    check (birthday_notice_days between 0 and 365),
  -- Liberações opcionais de leitura para member (padrão: restrito).
  member_commercial boolean not null default false,
  member_financial boolean not null default false,
  -- Viewer no painel operacional resumido (sem valores/nomes).
  viewer_operational boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id)
);

-- ------------------------------------------------------------- metas
-- Catálogo fechado (plano §4.1); alvo conferido por métrica aqui e
-- no domínio. Sem valor padrão inventado: meta só existe se
-- owner/admin cadastrar. Desativação é soft (is_active=false), sem
-- apagar o histórico usado em relatório impresso.
create table if not exists public.analytics_goals (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null
    references public.companies(id) on delete cascade,
  metric_key text not null check (metric_key in (
    'faturamento_mensal','encomendas_entregues_mes',
    'ticket_medio_mensal','margem_contribuicao_pct','lucro_mensal',
    'perda_producao_pct_max','rupturas_max','caixa_minimo',
    'clientes_recorrentes_90d')),
  target_value numeric(14,2) not null,
  period_kind text not null
    check (period_kind in ('mensal','janela_movel')),
  -- Vigência opcional: sem datas, a meta vale para todo período de
  -- apuração; com datas, só para a vigência (ambas ou nenhuma).
  starts_on date,
  ends_on date,
  is_active boolean not null default true,
  created_by uuid references public.profiles(id),
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  check ((starts_on is null) = (ends_on is null)),
  check (ends_on is null or ends_on >= starts_on),
  -- Métrica × período de apuração compatíveis (plano §4.1).
  check ((period_kind = 'mensal' and metric_key in (
      'faturamento_mensal','encomendas_entregues_mes',
      'ticket_medio_mensal','margem_contribuicao_pct','lucro_mensal',
      'perda_producao_pct_max'))
    or (period_kind = 'janela_movel' and metric_key in (
      'rupturas_max','caixa_minimo','clientes_recorrentes_90d'))),
  -- Alvo conforme a métrica: contagem inteira, percentual até 100,
  -- teto/caixa/lucro aceitam zero, os demais exigem positivo.
  check (
    (metric_key in ('faturamento_mensal','ticket_medio_mensal')
      and target_value > 0)
    or (metric_key in ('encomendas_entregues_mes',
        'clientes_recorrentes_90d')
      and target_value > 0
      and target_value = trunc(target_value))
    or (metric_key = 'margem_contribuicao_pct'
      and target_value > 0 and target_value <= 100)
    or (metric_key in ('lucro_mensal','caixa_minimo')
      and target_value >= 0)
    or (metric_key = 'perda_producao_pct_max'
      and target_value >= 0 and target_value <= 100)
    or (metric_key = 'rupturas_max'
      and target_value >= 0
      and target_value = trunc(target_value)))
);
-- Uma meta ativa por empresa/métrica/período/vigência. Vigências
-- diferentes que se sobrepõem são recusadas no repositório (a
-- unicidade aqui cobre a mesma vigência, inclusive sem datas).
create unique index if not exists analytics_goals_active_uq
  on public.analytics_goals(
    company_id, metric_key, period_kind,
    coalesce(starts_on, '-infinity'::date),
    coalesce(ends_on, 'infinity'::date))
  where is_active;
create index if not exists analytics_goals_company_idx
  on public.analytics_goals(company_id, is_active, metric_key,
    starts_on);

-- ------------------------------------------------ snapshot de categoria
alter table public.sales_order_items
  add column if not exists category_id_snapshot uuid,
  add column if not exists category_name_snapshot text
    check (category_name_snapshot is null
      or char_length(trim(category_name_snapshot)) > 0),
  add column if not exists category_snapshot_source text
    check (category_snapshot_source is null
      or category_snapshot_source in ('venda','atual_backfill'));
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'sales_order_items_category_snapshot_fk') then
    alter table public.sales_order_items
      add constraint sales_order_items_category_snapshot_fk
      foreign key (company_id, category_id_snapshot)
      references public.categories(company_id, id);
  end if;
  -- Coerência do snapshot: origem só existe com categoria gravada;
  -- categoria gravada sempre tem nome e origem rotulada.
  if not exists (select 1 from pg_constraint
    where conname = 'sales_order_items_category_snapshot_check') then
    alter table public.sales_order_items
      add constraint sales_order_items_category_snapshot_check
      check ((category_id_snapshot is null
          and category_name_snapshot is null
          and category_snapshot_source is null)
        or (category_id_snapshot is not null
          and category_name_snapshot is not null
          and category_snapshot_source is not null));
  end if;
end $$;

-- Backfill histórico rotulado: categoria atual do produto, marcada
-- como aproximação. Item sem produto ou produto sem categoria fica
-- sem snapshot (não inventa categoria).
update public.sales_order_items i
   set category_id_snapshot = p.category_id,
       category_name_snapshot = c.name,
       category_snapshot_source = 'atual_backfill'
  from public.products p
  join public.categories c
    on c.company_id = p.company_id and c.id = p.category_id
 where i.company_id = p.company_id
   and i.product_id = p.id
   and i.category_id_snapshot is null
   and p.category_id is not null;

-- --------------------------------------------------- índices analytics
-- Agregação no SQL por empresa/período (plano §4.3); nomes novos,
-- sem duplicar os índices operacionais existentes.
create index if not exists sales_orders_analytics_delivered_idx
  on public.sales_orders(company_id, status, delivered_at)
  where deleted_at is null and delivered_at is not null;
create index if not exists sales_orders_analytics_scheduled_idx
  on public.sales_orders(
    company_id, status, scheduled_start_at, scheduled_end_at)
  where deleted_at is null and scheduled_start_at is not null;
create index if not exists sales_order_events_analytics_idx
  on public.sales_order_events(company_id, event_type, created_at);
create index if not exists sales_order_items_analytics_product_idx
  on public.sales_order_items(
    company_id, product_id, product_variant_id)
  where deleted_at is null and product_id is not null;
create index if not exists sales_order_items_analytics_category_idx
  on public.sales_order_items(company_id, category_id_snapshot)
  where deleted_at is null and category_id_snapshot is not null;
create index if not exists production_orders_analytics_planned_idx
  on public.production_orders(company_id, status, planned_date);
create index if not exists production_orders_analytics_completed_idx
  on public.production_orders(company_id, status, completed_at)
  where completed_at is not null;
-- (company_id, stock_item_id, created_at) já existe da Fase 4
-- (stock_lines_item_idx); este cobre consumo do período inteiro.
create index if not exists stock_movement_lines_analytics_period_idx
  on public.stock_movement_lines(company_id, created_at, stock_item_id);
create index if not exists goods_receipts_analytics_received_idx
  on public.goods_receipts(company_id, status, received_at);

-- ------------------------------------------------------------------- RLS
-- Leitura: qualquer membro da empresa. Escrita (inclusive excluir):
-- só owner/admin, mesmo por SQL direto. Auditoria das alterações é
-- do repositório (audit_logs), como nas fases anteriores.
do $$ declare t text; begin
  foreach t in array array['analytics_settings','analytics_goals'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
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
    execute format('grant select, insert, update, delete on public.%I '
      'to authenticated', t);
  end loop;
end $$;
