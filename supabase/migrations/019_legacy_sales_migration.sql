-- GestConfeita Fase 5 · etapa 4 — estoque transacional da venda +
-- migração de clientes/encomendas/pagamentos antigos
-- (plano fase5 §2.5, §2.8, §3.5, §4 etapa 4).
--
-- A necessidade de estoque congelada na confirmação mora em
-- sales_order_stock_requirements (017); aqui ela ganha nome/unidade
-- snapshot e a conferência aritmética fechada
-- (pendente = necessário - reservado - consumido). Reserva/baixa/
-- liberação usam o contrato da Fase 4 (reservas FEFO por lote +
-- livro-razão), em duas reservas por encomenda: origem 'encomenda',
-- tipo 'insumos' (baixa ao ficar pronto) e tipo 'produtos' — revenda/
-- produto acabado (baixa na entrega). Falta é explícita
-- (stock_status pendente/parcial + notificação estoque_insuficiente);
-- parcial só com autorização registrada em evento.
--
-- Staging dos dados antigos (clients/orders/order_items/payments do
-- sistema anterior): payload preservado, destino e pendências por
-- linha, exemplo rotulado nunca migra como dado real e
-- stockDeducted antigo vira stock_status 'legado_baixado' sem baixar
-- de novo. Reexecutar a migração não duplica (legacy_id único).

-- ------------------------------------------------- snapshot do item
-- Rendimento próprio da variação no momento da emissão: a explosão
-- da ficha usa quantidade × escala ÷ rendimento da variação
-- (mesma fórmula da precificação/reposicao das Fases 3–4).
alter table public.sales_order_items
  add column if not exists variant_yield_qty numeric(14,4)
    check (variant_yield_qty is null or variant_yield_qty > 0);

-- ------------------------------------------- necessidade de estoque
alter table public.sales_order_stock_requirements
  add column if not exists item_name_snapshot text,
  add column if not exists base_unit_code text;

-- Conferência fechada: reservado é o que está reservado AGORA (a
-- baixa move reservado -> consumido); pendente é o restante.
alter table public.sales_order_stock_requirements
  drop constraint if exists
    sales_order_stock_requirements_qty_reserved_check;
do $$ begin
  if not exists (select 1 from pg_constraint
    where conname = 'sales_stock_requirements_qty_check') then
    alter table public.sales_order_stock_requirements
      add constraint sales_stock_requirements_qty_check
      check (qty_reserved + qty_consumed <= qty_required
        and qty_pending = qty_required - qty_reserved - qty_consumed);
  end if;
end $$;

-- Eventos de estoque no histórico imutável do documento.
alter table public.sales_order_events
  drop constraint if exists sales_order_events_event_type_check;
alter table public.sales_order_events
  add constraint sales_order_events_event_type_check
  check (event_type in ('criado','editado','emitido','revisado',
    'aprovado_convertido','recusado','expirado','confirmado',
    'sinal_dispensado','em_producao','pronto','entregue','cancelado',
    'duplicado','excluido','pagamento_registrado','pagamento_estornado',
    'reembolso_registrado','retencao_registrada','credito_registrado',
    'anexo_adicionado','anexo_excluido','mensagem_preparada',
    'estoque_reservado','estoque_parcial','estoque_pendente',
    'estoque_liberado','estoque_baixado','estoque_recalculado',
    'migrado'));

-- Cliente migrado guarda o id antigo (idempotência da migração).
alter table public.customers
  add column if not exists legacy_id text;
create unique index if not exists customers_legacy_uq
  on public.customers(company_id, legacy_id)
  where legacy_id is not null;

-- ------------------------------------------------ staging dos antigos
create table if not exists public.legacy_staging_customers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  legacy_id text not null,
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  migration_status text not null default 'pendente'
    check (migration_status in
      ('pendente','migrado','pendencia','ignorado_exemplo')),
  migrated_customer_id uuid,
  migration_notes text,
  migrated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, legacy_id),
  foreign key (company_id, migrated_customer_id)
    references public.customers(company_id, id)
);
create table if not exists public.legacy_staging_sales_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  legacy_id text not null,
  -- Payload da encomenda antiga com os itens embutidos (items[]).
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  migration_status text not null default 'pendente'
    check (migration_status in
      ('pendente','migrado','pendencia','ignorado_exemplo')),
  migrated_sales_order_id uuid,
  migration_notes text,
  migrated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, legacy_id),
  foreign key (company_id, migrated_sales_order_id)
    references public.sales_orders(company_id, id)
);
create table if not exists public.legacy_staging_sales_payments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  legacy_id text not null,
  legacy_order_id text,
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  migration_status text not null default 'pendente'
    check (migration_status in
      ('pendente','migrado','pendencia','ignorado_exemplo')),
  migrated_payment_id uuid,
  migration_notes text,
  migrated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, legacy_id),
  foreign key (company_id, migrated_payment_id)
    references public.sales_order_payments(company_id, id)
);
create index if not exists legacy_staging_customers_status_idx
  on public.legacy_staging_customers(company_id, migration_status);
create index if not exists legacy_staging_sales_orders_status_idx
  on public.legacy_staging_sales_orders(company_id, migration_status);
create index if not exists legacy_staging_sales_payments_status_idx
  on public.legacy_staging_sales_payments(company_id, migration_status);
create index if not exists legacy_staging_sales_payments_order_idx
  on public.legacy_staging_sales_payments(company_id, legacy_order_id);

-- RLS: leitura de membro; carregar/migrar é owner/admin (a migração
-- cria cliente/encomenda/pagamento histórico). Sem delete: staging é
-- a trilha da migração.
do $$ declare t text; begin
  foreach t in array array[
    'legacy_staging_customers','legacy_staging_sales_orders',
    'legacy_staging_sales_payments'] loop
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
      'using (app.has_company_role(company_id, array[''owner'',''admin''])) '
      'with check (app.has_company_role(company_id, '
      'array[''owner'',''admin'']))', t, t);
    execute format('revoke delete on public.%I from authenticated', t);
    execute format('grant select, insert, update on public.%I '
      'to authenticated', t);
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;
