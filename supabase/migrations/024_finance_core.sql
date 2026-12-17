-- GestConfeita Fase 7 · etapa 1 — base financeira (plano fase7 §2–§3,
-- §4 etapa 1). Schema COMPLETO da fase já nesta migração para as
-- etapas 2 (integrações), 3 (parcelamento/recorrência/conciliação) e
-- 4 (relatórios/fechamento/migração antiga) não retrabalharem tabelas:
-- contas, categorias, títulos, baixas, alocações, transferências,
-- grupos de parcelas, regras recorrentes, extrato/conciliação,
-- fechamento de período, eventos de integração e staging legado.
--
-- Regras estruturais (plano §2.2–§2.4):
-- - company_id em tudo, FKs compostas (company_id, id), RLS por
--   associação real e matriz de papéis: ver = qualquer membro;
--   lançar título/baixa e conciliar = owner/admin/member; estornar,
--   cancelar título, contas/categorias/recorrências e fechar período
--   = owner/admin; reabrir período = owner. Viewer nunca escreve.
-- - Origem operacional em colunas FK próprias e EXCLUSIVAS (no máximo
--   uma por lançamento), nunca referência polimórfica solta.
-- - Baixa/alocação/transferência/conciliação são imutáveis: correção
--   é estorno (baixa inversa ligada à original), nunca edição.
-- - Título com baixa não muda valor/vencimento/competência/categoria.
-- - Idempotência por empresa (chave + payload_hash; conteúdo
--   divergente com a mesma chave é conflito no repositório).
-- - Saldo de conta e status de título são DERIVADOS (views
--   security_invoker abaixo), reconstruíveis dos lançamentos.
-- - Valores em numeric(14,2): centavos exatos, sem ponto flutuante.
-- Sem gateway e sem integração bancária fingida: extrato é importado
-- pela pessoa e a conciliação é manual/assistida (etapa 3).

-- ------------------------------------------------------------ contas
create table if not exists public.financial_accounts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 120),
  kind text not null default 'caixa'
    check (kind in ('caixa','banco','carteira','maquininha','outro')),
  -- Saldo inicial é o ponto de partida declarado na abertura; o saldo
  -- corrente é derivado das baixas e nunca editável.
  opening_balance numeric(14,2) not null default 0,
  opening_date date not null default current_date,
  is_active boolean not null default true,
  notes text check (notes is null or char_length(notes) <= 1000),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id)
);
create unique index if not exists financial_accounts_name_uq
  on public.financial_accounts(company_id, lower(trim(name)));
create index if not exists financial_accounts_company_idx
  on public.financial_accounts(company_id, is_active, name);

-- --------------------------------------------------------- categorias
-- Hierarquia receita/custo/despesa + adiantamento (passivo: sinal de
-- cliente, crédito com fornecedor) e ativo (estoque: compra a pagar
-- não é despesa até o consumo/CMV — plano §3.1–§3.2). Categorias do
-- sistema (system_key) são protegidas contra renomear/desativar.
create table if not exists public.financial_categories (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  parent_id uuid,
  kind text not null
    check (kind in ('receita','custo','despesa','adiantamento','ativo')),
  name text not null check (char_length(trim(name)) between 1 and 120),
  system_key text
    check (system_key is null or system_key ~ '^[a-z0-9_]{1,60}$'),
  is_system boolean not null default false,
  is_active boolean not null default true,
  sort_order int not null default 0
    check (sort_order between -9999 and 9999),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, parent_id)
    references public.financial_categories(company_id, id),
  check (parent_id is null or parent_id <> id),
  check (is_system = (system_key is not null))
);
create unique index if not exists financial_categories_system_uq
  on public.financial_categories(company_id, system_key)
  where system_key is not null;
create unique index if not exists financial_categories_name_uq
  on public.financial_categories(
    company_id, kind,
    coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(trim(name)));
create index if not exists financial_categories_company_idx
  on public.financial_categories(company_id, kind, sort_order, name);

-- Semeadura idempotente das categorias do sistema por empresa.
-- SECURITY DEFINER só para semear a empresa do próprio membro (a
-- checagem de associação é explícita); não é dado fictício de
-- negócio, é o plano de contas padrão protegido do plano §2.1.
create or replace function app.ensure_financial_system_categories(
  p_company_id uuid)
returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if not app.is_company_member(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  insert into public.financial_categories(
    company_id, parent_id, kind, name, system_key, is_system,
    sort_order)
  select p_company_id, null, v.kind, v.name, v.system_key, true,
    v.sort_order
  from (values
    ('receita','Receita operacional','receita_operacional',10),
    ('receita','Outras receitas','outras_receitas',19),
    ('custo','Custo dos produtos','custo_produtos',20),
    ('despesa','Despesas operacionais','despesas_operacionais',30),
    ('despesa','Despesas financeiras','despesas_financeiras',40),
    ('despesa','Outras despesas','outras_despesas',49),
    ('adiantamento','Adiantamento de cliente',
      'adiantamento_cliente',50),
    ('adiantamento','Crédito/adiantamento a fornecedor',
      'credito_fornecedor',51),
    ('ativo','Estoque de insumos','estoque_insumos',60)
  ) as v(kind, name, system_key, sort_order)
  on conflict (company_id, system_key) where system_key is not null
    do nothing;
  insert into public.financial_categories(
    company_id, parent_id, kind, name, system_key, is_system,
    sort_order)
  select p_company_id, p.id, v.kind, v.name, v.system_key, true,
    v.sort_order
  from (values
    ('receita','Venda de produtos','venda_produtos',
      'receita_operacional',11),
    ('receita','Taxa de entrega','taxa_entrega',
      'receita_operacional',12),
    ('receita','Retenção de cancelamento','retencao_cancelamento',
      'receita_operacional',13),
    ('custo','CMV (custo dos produtos vendidos)','cmv',
      'custo_produtos',21),
    ('custo','Perdas','perdas','custo_produtos',22),
    ('custo','Embalagens','embalagens','custo_produtos',23),
    ('custo','Frete de compra','frete_compra','custo_produtos',24),
    ('despesa','Aluguel','aluguel','despesas_operacionais',31),
    ('despesa','Energia, água e internet','utilidades',
      'despesas_operacionais',32),
    ('despesa','Equipe','equipe','despesas_operacionais',33),
    ('despesa','Marketing','marketing','despesas_operacionais',34),
    ('despesa','Custo de entrega','custo_entrega',
      'despesas_operacionais',35),
    ('despesa','Impostos','impostos','despesas_operacionais',36),
    ('despesa','Taxas de pagamento','taxas_pagamento',
      'despesas_financeiras',41),
    ('despesa','Taxas bancárias','taxas_bancarias',
      'despesas_financeiras',42)
  ) as v(kind, name, system_key, parent_key, sort_order)
  join public.financial_categories p
    on p.company_id = p_company_id and p.system_key = v.parent_key
  on conflict (company_id, system_key) where system_key is not null
    do nothing;
end $$;

-- ------------------------------------------- parcelamento/recorrência
-- Estrutura pronta para a etapa 3 (geração de parcelas/ocorrências).
create table if not exists public.financial_installment_groups (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  kind text not null check (kind in ('receber','pagar')),
  description text not null
    check (char_length(trim(description)) between 1 and 200),
  total_amount numeric(14,2) not null check (total_amount > 0),
  installment_count int not null
    check (installment_count between 2 and 360),
  category_id uuid,
  customer_id uuid,
  supplier_id uuid,
  counterparty_name text
    check (counterparty_name is null
      or char_length(trim(counterparty_name)) between 1 and 160),
  origin text not null default 'manual'
    check (origin in ('manual','encomenda','compra','recorrencia',
      'importacao','integracao','legado')),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null check (char_length(payload_hash) > 0),
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, category_id)
    references public.financial_categories(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  check (customer_id is null or supplier_id is null)
);

create table if not exists public.financial_recurring_rules (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  kind text not null check (kind in ('receber','pagar')),
  description text not null
    check (char_length(trim(description)) between 1 and 200),
  category_id uuid,
  customer_id uuid,
  supplier_id uuid,
  counterparty_name text
    check (counterparty_name is null
      or char_length(trim(counterparty_name)) between 1 and 160),
  -- Valor fixo ou variável (estimativa; a ocorrência nasce como
  -- previsão editável, nunca como baixa automática — plano §3.4).
  amount numeric(14,2) check (amount is null or amount > 0),
  estimated_amount numeric(14,2)
    check (estimated_amount is null or estimated_amount > 0),
  amount_is_variable boolean not null default false,
  frequency text not null default 'mensal'
    check (frequency in ('semanal','quinzenal','mensal','anual')),
  interval_count int not null default 1
    check (interval_count between 1 and 60),
  day_of_month int check (day_of_month between 1 and 31),
  weekday int check (weekday between 0 and 6),
  starts_on date not null,
  ends_on date,
  is_active boolean not null default true,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, category_id)
    references public.financial_categories(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  check (customer_id is null or supplier_id is null),
  check (ends_on is null or ends_on >= starts_on),
  check ((amount_is_variable and amount is null)
    or (not amount_is_variable and amount is not null
      and estimated_amount is null))
);
create index if not exists financial_recurring_rules_company_idx
  on public.financial_recurring_rules(company_id, is_active, starts_on);

-- ------------------------------------------------------------ títulos
-- Título a receber/pagar. Status (aberto/parcial/baixado/cancelado) é
-- derivado das alocações líquidas (view abaixo); só o cancelamento é
-- fato gravado, com autor/motivo, e exige saldo alocado zero.
create table if not exists public.financial_entries (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  kind text not null check (kind in ('receber','pagar')),
  description text not null
    check (char_length(trim(description)) between 1 and 200),
  category_id uuid,
  customer_id uuid,
  supplier_id uuid,
  counterparty_name text
    check (counterparty_name is null
      or char_length(trim(counterparty_name)) between 1 and 160),
  -- Competência (resultado) × vencimento (caixa previsto): plano §3.3.
  accrual_date date not null,
  due_date date not null,
  amount numeric(14,2) not null check (amount > 0),
  origin text not null default 'manual'
    check (origin in ('manual','encomenda','compra','recorrencia',
      'importacao','integracao','legado')),
  installment_group_id uuid,
  installment_number int
    check (installment_number is null or installment_number > 0),
  recurring_rule_id uuid,
  -- Chave de ocorrência da recorrência: retry não duplica (etapa 3).
  occurrence_key text
    check (occurrence_key is null
      or char_length(occurrence_key) between 1 and 120),
  -- Origens operacionais exclusivas (plano §2.2, etapa 2).
  sales_order_id uuid,
  sales_order_payment_id uuid,
  purchase_order_id uuid,
  goods_receipt_id uuid,
  stock_operation_id uuid,
  production_order_id uuid,
  legacy_id text,
  notes text check (notes is null or char_length(notes) <= 1000),
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles(id),
  cancellation_reason text,
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null check (char_length(payload_hash) > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, category_id)
    references public.financial_categories(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  foreign key (company_id, installment_group_id)
    references public.financial_installment_groups(company_id, id),
  foreign key (company_id, recurring_rule_id)
    references public.financial_recurring_rules(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_payment_id)
    references public.sales_order_payments(company_id, id),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id),
  foreign key (company_id, goods_receipt_id)
    references public.goods_receipts(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  check (customer_id is null or supplier_id is null),
  check ((sales_order_id is not null)::int
    + (sales_order_payment_id is not null)::int
    + (purchase_order_id is not null)::int
    + (goods_receipt_id is not null)::int
    + (stock_operation_id is not null)::int
    + (production_order_id is not null)::int <= 1),
  check ((installment_group_id is null)
    = (installment_number is null)),
  check ((recurring_rule_id is null) = (occurrence_key is null)),
  check (cancelled_at is null or (cancelled_by is not null
    and cancellation_reason is not null
    and char_length(trim(cancellation_reason)) > 0))
);
create unique index if not exists financial_entries_occurrence_uq
  on public.financial_entries(company_id, recurring_rule_id,
    occurrence_key)
  where recurring_rule_id is not null;
create unique index if not exists financial_entries_installment_uq
  on public.financial_entries(company_id, installment_group_id,
    installment_number)
  where installment_group_id is not null;
create unique index if not exists financial_entries_legacy_uq
  on public.financial_entries(company_id, legacy_id)
  where legacy_id is not null;
create index if not exists financial_entries_due_idx
  on public.financial_entries(company_id, kind, due_date)
  where cancelled_at is null;
create index if not exists financial_entries_accrual_idx
  on public.financial_entries(company_id, accrual_date);
create index if not exists financial_entries_category_idx
  on public.financial_entries(company_id, category_id);
create index if not exists financial_entries_customer_idx
  on public.financial_entries(company_id, customer_id)
  where customer_id is not null;
create index if not exists financial_entries_supplier_idx
  on public.financial_entries(company_id, supplier_id)
  where supplier_id is not null;

-- ------------------------------------------------------------- baixas
-- Baixa realizada: dinheiro que entrou/saiu de uma conta. Imutável.
-- Sobra sem alocação é adiantamento/crédito identificado (cliente ou
-- fornecedor da baixa), nunca some (plano §2.1). Estorno é baixa
-- inversa ligada à original, na mesma conta.
create table if not exists public.financial_settlements (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  account_id uuid not null,
  direction text not null check (direction in ('entrada','saida')),
  settlement_kind text not null default 'normal'
    check (settlement_kind in ('normal','estorno','transferencia')),
  amount numeric(14,2) not null check (amount > 0),
  settled_at timestamptz not null default now(),
  method text not null default 'pix'
    check (method in ('pix','dinheiro','cartao_credito',
      'cartao_debito','transferencia','boleto','outro')),
  description text
    check (description is null
      or char_length(trim(description)) between 1 and 200),
  category_id uuid,
  customer_id uuid,
  supplier_id uuid,
  counterparty_name text
    check (counterparty_name is null
      or char_length(trim(counterparty_name)) between 1 and 160),
  external_reference text
    check (external_reference is null
      or char_length(trim(external_reference)) between 1 and 120),
  proof_attachment_id uuid,
  reversal_of_id uuid,
  reversal_reason text,
  -- Origens operacionais exclusivas (plano §2.2, etapa 2).
  sales_order_id uuid,
  sales_order_payment_id uuid,
  purchase_order_id uuid,
  goods_receipt_id uuid,
  stock_operation_id uuid,
  production_order_id uuid,
  legacy_id text,
  notes text check (notes is null or char_length(notes) <= 1000),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null check (char_length(payload_hash) > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  foreign key (company_id, account_id)
    references public.financial_accounts(company_id, id),
  foreign key (company_id, category_id)
    references public.financial_categories(company_id, id),
  foreign key (company_id, customer_id)
    references public.customers(company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id),
  foreign key (company_id, proof_attachment_id)
    references public.sales_attachments(company_id, id),
  foreign key (company_id, reversal_of_id)
    references public.financial_settlements(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_payment_id)
    references public.sales_order_payments(company_id, id),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id),
  foreign key (company_id, goods_receipt_id)
    references public.goods_receipts(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  check (customer_id is null or supplier_id is null),
  check ((sales_order_id is not null)::int
    + (sales_order_payment_id is not null)::int
    + (purchase_order_id is not null)::int
    + (goods_receipt_id is not null)::int
    + (stock_operation_id is not null)::int
    + (production_order_id is not null)::int <= 1),
  check ((settlement_kind = 'estorno') = (reversal_of_id is not null)),
  check (settlement_kind <> 'estorno'
    or (reversal_reason is not null
      and char_length(trim(reversal_reason)) > 0)),
  check (settlement_kind <> 'transferencia'
    or (method = 'transferencia' and category_id is null))
);
create unique index if not exists financial_settlements_legacy_uq
  on public.financial_settlements(company_id, legacy_id)
  where legacy_id is not null;
create index if not exists financial_settlements_account_idx
  on public.financial_settlements(company_id, account_id, settled_at);
create index if not exists financial_settlements_reversal_idx
  on public.financial_settlements(company_id, reversal_of_id)
  where reversal_of_id is not null;

-- ---------------------------------------------------------- alocações
-- Liga baixa ↔ título. Uma baixa pode quitar vários títulos e um
-- título pode receber várias baixas (parcial). Alocação de estorno
-- espelha a alocação original e reduz o baixado líquido do título.
create table if not exists public.financial_settlement_allocations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  settlement_id uuid not null,
  entry_id uuid not null,
  amount numeric(14,2) not null check (amount > 0),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, settlement_id, entry_id),
  foreign key (company_id, settlement_id)
    references public.financial_settlements(company_id, id),
  foreign key (company_id, entry_id)
    references public.financial_entries(company_id, id)
);
create index if not exists financial_allocations_entry_idx
  on public.financial_settlement_allocations(company_id, entry_id);
create index if not exists financial_allocations_settlement_idx
  on public.financial_settlement_allocations(company_id, settlement_id);

-- ------------------------------------------------------- transferências
-- Par saída+entrada entre contas próprias, mesmo valor: não é
-- receita nem despesa (plano §2.1). Imutável; correção é estorno das
-- duas pernas (repositório).
create table if not exists public.financial_transfers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  from_account_id uuid not null,
  to_account_id uuid not null,
  out_settlement_id uuid not null,
  in_settlement_id uuid not null,
  amount numeric(14,2) not null check (amount > 0),
  transferred_at timestamptz not null default now(),
  description text
    check (description is null
      or char_length(trim(description)) between 1 and 200),
  idempotency_key text not null
    check (char_length(idempotency_key) between 8 and 200),
  payload_hash text not null check (char_length(payload_hash) > 0),
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, idempotency_key),
  unique (company_id, out_settlement_id),
  unique (company_id, in_settlement_id),
  foreign key (company_id, from_account_id)
    references public.financial_accounts(company_id, id),
  foreign key (company_id, to_account_id)
    references public.financial_accounts(company_id, id),
  foreign key (company_id, out_settlement_id)
    references public.financial_settlements(company_id, id),
  foreign key (company_id, in_settlement_id)
    references public.financial_settlements(company_id, id),
  check (from_account_id <> to_account_id),
  check (out_settlement_id <> in_settlement_id)
);
create index if not exists financial_transfers_company_idx
  on public.financial_transfers(company_id, transferred_at desc);

-- ------------------------------------------- extrato e conciliação
-- Estrutura pronta para a etapa 3: linha importada nunca altera
-- saldo sozinha; conciliação só confere (plano §3.5). Desfazer é
-- registro novo ligado ao match, não edição.
create table if not exists public.bank_statement_imports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  account_id uuid not null,
  source_format text not null check (source_format in ('ofx','csv')),
  file_name text
    check (file_name is null
      or char_length(trim(file_name)) between 1 and 200),
  file_sha256 text
    check (file_sha256 is null or file_sha256 ~ '^[0-9a-f]{64}$'),
  period_start date,
  period_end date,
  lines_count int not null default 0 check (lines_count >= 0),
  imported_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, account_id)
    references public.financial_accounts(company_id, id),
  check (period_end is null or period_start is null
    or period_end >= period_start)
);
create unique index if not exists bank_statement_imports_file_uq
  on public.bank_statement_imports(company_id, account_id, file_sha256)
  where file_sha256 is not null;

create table if not exists public.bank_statement_lines (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  import_id uuid not null,
  account_id uuid not null,
  posted_date date not null,
  -- Valor com sinal do extrato: positivo entrou, negativo saiu.
  amount numeric(14,2) not null check (amount <> 0),
  description text not null
    check (char_length(trim(description)) between 1 and 300),
  normalized_description text not null,
  external_id text
    check (external_id is null
      or char_length(trim(external_id)) between 1 and 120),
  -- Hash de duplicidade (conta+data+valor+descrição normalizada,
  -- calculado na etapa 3): reimportar não duplica.
  line_hash text not null check (char_length(line_hash) between 8 and 128),
  balance_after numeric(14,2),
  ignored_at timestamptz,
  ignored_by uuid references public.profiles(id),
  ignore_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, account_id, line_hash),
  foreign key (company_id, import_id)
    references public.bank_statement_imports(company_id, id),
  foreign key (company_id, account_id)
    references public.financial_accounts(company_id, id),
  check (ignored_at is null or (ignored_by is not null
    and ignore_reason is not null
    and char_length(trim(ignore_reason)) > 0))
);
create index if not exists bank_statement_lines_account_idx
  on public.bank_statement_lines(company_id, account_id, posted_date);

create table if not exists public.financial_reconciliation_matches (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  statement_line_id uuid not null,
  settlement_id uuid not null,
  match_kind text not null default 'conciliacao'
    check (match_kind in ('conciliacao','desfazer')),
  reversal_of_id uuid,
  reason text,
  matched_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, statement_line_id)
    references public.bank_statement_lines(company_id, id),
  foreign key (company_id, settlement_id)
    references public.financial_settlements(company_id, id),
  foreign key (company_id, reversal_of_id)
    references public.financial_reconciliation_matches(company_id, id),
  check ((match_kind = 'desfazer') = (reversal_of_id is not null)),
  check (match_kind <> 'desfazer'
    or (reason is not null and char_length(trim(reason)) > 0))
);
create index if not exists financial_reconciliation_line_idx
  on public.financial_reconciliation_matches(
    company_id, statement_line_id);
create index if not exists financial_reconciliation_settlement_idx
  on public.financial_reconciliation_matches(company_id, settlement_id);

-- ------------------------------------------------ fechamento de período
-- Estrutura pronta para a etapa 4: fechar congela saldos/totais e
-- trava lançamentos com data no período (guardas abaixo); correção é
-- estorno no período aberto; reabrir é só owner, com motivo.
create table if not exists public.financial_period_closings (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  period_start date not null,
  period_end date not null,
  status text not null default 'fechado'
    check (status in ('fechado','reaberto')),
  balances_snapshot jsonb not null default '{}'::jsonb
    check (jsonb_typeof(balances_snapshot) = 'object'),
  totals_snapshot jsonb not null default '{}'::jsonb
    check (jsonb_typeof(totals_snapshot) = 'object'),
  closed_by uuid not null references public.profiles(id),
  closed_at timestamptz not null default now(),
  reopened_by uuid references public.profiles(id),
  reopened_at timestamptz,
  reopen_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  check (period_end >= period_start),
  check (status <> 'reaberto' or (reopened_by is not null
    and reopened_at is not null and reopen_reason is not null
    and char_length(trim(reopen_reason)) > 0))
);
create unique index if not exists financial_period_closings_active_uq
  on public.financial_period_closings(
    company_id, period_start, period_end)
  where status = 'fechado';

-- --------------------------------------------- eventos de integração
-- Trava anti-duplicidade das integrações (etapa 2) e trilha do
-- backfill: um evento por chave de fonte, por empresa (plano §2.1).
create table if not exists public.financial_integration_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  source_type text not null
    check (source_type in ('encomenda','pagamento_encomenda','compra',
      'recebimento','estoque','producao','backfill','legado')),
  event_type text not null
    check (event_type ~ '^[a-z0-9_]{1,80}$'),
  -- Chave única do evento-fonte (ex.: 'sales_payment:<uuid>:sinal').
  event_key text not null
    check (char_length(event_key) between 3 and 240),
  payload_hash text not null check (char_length(payload_hash) > 0),
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  status text not null default 'processado'
    check (status in ('pendente','processado','ignorado','erro')),
  error_message text,
  financial_entry_id uuid,
  financial_settlement_id uuid,
  reversal_of_event_id uuid,
  -- Origens operacionais exclusivas (plano §2.2).
  sales_order_id uuid,
  sales_order_payment_id uuid,
  purchase_order_id uuid,
  goods_receipt_id uuid,
  stock_operation_id uuid,
  production_order_id uuid,
  created_by uuid references public.profiles(id),
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, event_key),
  foreign key (company_id, financial_entry_id)
    references public.financial_entries(company_id, id),
  foreign key (company_id, financial_settlement_id)
    references public.financial_settlements(company_id, id),
  foreign key (company_id, reversal_of_event_id)
    references public.financial_integration_events(company_id, id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, sales_order_payment_id)
    references public.sales_order_payments(company_id, id),
  foreign key (company_id, purchase_order_id)
    references public.purchase_orders(company_id, id),
  foreign key (company_id, goods_receipt_id)
    references public.goods_receipts(company_id, id),
  foreign key (company_id, stock_operation_id)
    references public.stock_operations(company_id, id),
  foreign key (company_id, production_order_id)
    references public.production_orders(company_id, id),
  check ((sales_order_id is not null)::int
    + (sales_order_payment_id is not null)::int
    + (purchase_order_id is not null)::int
    + (goods_receipt_id is not null)::int
    + (stock_operation_id is not null)::int
    + (production_order_id is not null)::int <= 1)
);
create index if not exists financial_integration_events_status_idx
  on public.financial_integration_events(company_id, status, created_at);

-- -------------------------------------------- staging da migração antiga
-- Estrutura pronta para a etapa 4: `transactions` do sistema anterior
-- entram conferidas aqui antes de virar título/baixa; exemplo nunca
-- migra como dado real (plano §2.1, §4 etapa 4).
create table if not exists public.legacy_staging_financial_entries (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id)
    on delete cascade,
  legacy_id text not null
    check (char_length(trim(legacy_id)) between 1 and 120),
  kind text not null check (kind in ('receber','pagar')),
  description text not null
    check (char_length(trim(description)) between 1 and 300),
  category_text text,
  -- Valor original (ponto flutuante no sistema antigo) e o valor
  -- convertido em centavos exatos, conferido na migração.
  legacy_amount numeric(18,6) not null,
  amount numeric(14,2) check (amount is null or amount > 0),
  due_date date,
  is_paid boolean not null default false,
  paid_at timestamptz,
  counterparty_name text,
  legacy_sales_order_ref text,
  sales_order_id uuid,
  is_example boolean not null default false,
  status text not null default 'pendente'
    check (status in ('pendente','importado','ignorado','erro')),
  issues jsonb not null default '[]'::jsonb
    check (jsonb_typeof(issues) = 'array'),
  imported_entry_id uuid,
  imported_settlement_id uuid,
  batch_key text
    check (batch_key is null
      or char_length(batch_key) between 1 and 120),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, legacy_id),
  foreign key (company_id, sales_order_id)
    references public.sales_orders(company_id, id),
  foreign key (company_id, imported_entry_id)
    references public.financial_entries(company_id, id),
  foreign key (company_id, imported_settlement_id)
    references public.financial_settlements(company_id, id),
  check (not is_example or status <> 'importado'),
  check (status <> 'importado' or amount is not null)
);
create index if not exists legacy_staging_financial_status_idx
  on public.legacy_staging_financial_entries(company_id, status);

-- ------------------------------------------------- derivados (views)
-- Saldo/status nunca são coluna editável: são reconstruíveis dos
-- lançamentos (plano §2.3). security_invoker: a RLS de quem lê vale.
create or replace view public.financial_account_balances
with (security_invoker = true) as
select a.company_id, a.id as account_id,
  a.opening_balance
    + coalesce(sum(case when s.direction = 'entrada'
        then s.amount else -s.amount end), 0) as balance,
  coalesce(sum(case when s.direction = 'entrada'
      then s.amount else 0 end), 0) as total_in,
  coalesce(sum(case when s.direction = 'saida'
      then s.amount else 0 end), 0) as total_out,
  count(s.id) as settlements_count
from public.financial_accounts a
left join public.financial_settlements s
  on s.company_id = a.company_id and s.account_id = a.id
group by a.company_id, a.id, a.opening_balance;

create or replace view public.financial_entry_balances
with (security_invoker = true) as
select e.company_id, e.id as entry_id, e.amount,
  coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) as allocated_amount,
  e.amount - coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) as open_amount,
  case
    when e.cancelled_at is not null then 'cancelado'
    when coalesce(sum(case when s.settlement_kind = 'estorno'
        then -al.amount else al.amount end), 0) >= e.amount
      then 'baixado'
    when coalesce(sum(case when s.settlement_kind = 'estorno'
        then -al.amount else al.amount end), 0) > 0 then 'parcial'
    else 'aberto'
  end as derived_status
from public.financial_entries e
left join public.financial_settlement_allocations al
  on al.company_id = e.company_id and al.entry_id = e.id
left join public.financial_settlements s
  on s.company_id = al.company_id and s.id = al.settlement_id
group by e.company_id, e.id, e.amount, e.cancelled_at;

-- Adiantamento líquido de uma baixa normal: caixa líquido (valor −
-- estornos) menos o alocado líquido. Nunca some: fica identificado
-- no cliente/fornecedor da baixa até alocar ou devolver.
create or replace view public.financial_settlement_balances
with (security_invoker = true) as
select s.company_id, s.id as settlement_id, s.amount,
  coalesce((select sum(al.amount)
    from public.financial_settlement_allocations al
    where al.company_id = s.company_id
      and al.settlement_id = s.id), 0) as allocated_amount,
  coalesce((select sum(r.amount)
    from public.financial_settlements r
    where r.company_id = s.company_id and r.reversal_of_id = s.id), 0)
    as reversed_amount,
  case when s.settlement_kind = 'normal' then
    (s.amount
      - coalesce((select sum(r.amount)
          from public.financial_settlements r
          where r.company_id = s.company_id
            and r.reversal_of_id = s.id), 0))
    - (coalesce((select sum(al.amount)
          from public.financial_settlement_allocations al
          where al.company_id = s.company_id
            and al.settlement_id = s.id), 0)
       - coalesce((select sum(al.amount)
          from public.financial_settlement_allocations al
          join public.financial_settlements r
            on r.company_id = al.company_id
            and r.id = al.settlement_id
          where al.company_id = s.company_id
            and r.reversal_of_id = s.id), 0))
  else 0 end as advance_amount
from public.financial_settlements s;

-- ------------------------------------------------------------ guardas
-- Funções de guarda são SECURITY DEFINER: elas leem/travam linhas
-- (FOR UPDATE) de tabelas imutáveis sem policy de update, que sob
-- RLS ficariam invisíveis para o lock. Todas escopam por company_id
-- da linha sendo escrita — e a policy de insert/update já restringiu
-- essa linha à empresa do usuário. Nenhuma guarda escreve dados.
create or replace function app.financial_period_locked(
  p_company_id uuid, p_date date)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.financial_period_closings c
    where c.company_id = p_company_id and c.status = 'fechado'
      and p_date between c.period_start and c.period_end)
$$;

create or replace function app.check_financial_category()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  parent record;
  cursor_id uuid;
  hops int := 0;
begin
  if tg_op = 'UPDATE' then
    if new.company_id <> old.company_id
      or new.system_key is distinct from old.system_key
      or new.is_system <> old.is_system then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    if old.is_system and (
      new.name <> old.name or new.kind <> old.kind
      or new.parent_id is distinct from old.parent_id
      or not new.is_active) then
      raise exception 'categoria_sistema_protegida'
        using errcode = '23514';
    end if;
    if new.kind <> old.kind and (
      exists (select 1 from public.financial_categories c
        where c.company_id = old.company_id and c.parent_id = old.id)
      or exists (select 1 from public.financial_entries e
        where e.company_id = old.company_id
          and e.category_id = old.id)
      or exists (select 1 from public.financial_settlements s
        where s.company_id = old.company_id
          and s.category_id = old.id)) then
      raise exception 'categoria_em_uso' using errcode = '23514';
    end if;
  end if;
  if new.parent_id is not null then
    select kind into parent from public.financial_categories
      where company_id = new.company_id and id = new.parent_id;
    if parent is null or parent.kind <> new.kind then
      raise exception 'categoria_incompativel' using errcode = '23514';
    end if;
    cursor_id := new.parent_id;
    while cursor_id is not null loop
      hops := hops + 1;
      if hops > 20 or cursor_id = new.id then
        raise exception 'categoria_ciclo' using errcode = '23514';
      end if;
      select parent_id into cursor_id
        from public.financial_categories
        where company_id = new.company_id and id = cursor_id;
    end loop;
  end if;
  return new;
end $$;
drop trigger if exists financial_categories_guard
  on public.financial_categories;
create trigger financial_categories_guard
  before insert or update on public.financial_categories
  for each row execute function app.check_financial_category();

create or replace function app.check_financial_account_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if new.company_id <> old.company_id
    or new.created_by is distinct from old.created_by then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if (new.opening_balance <> old.opening_balance
      or new.opening_date <> old.opening_date)
    and exists (select 1 from public.financial_settlements s
      where s.company_id = old.company_id and s.account_id = old.id)
  then
    raise exception 'saldo_inicial_imutavel' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_accounts_guard
  on public.financial_accounts;
create trigger financial_accounts_guard
  before update on public.financial_accounts
  for each row execute function app.check_financial_account_update();

-- Compatibilidade categoria × título/baixa (plano §3.1–§3.2):
-- receber nasce de receita/adiantamento; pagar, de custo/despesa/
-- adiantamento/ativo (compra a pagar contra estoque, não despesa).
create or replace function app.financial_category_compatible(
  p_company_id uuid, p_category_id uuid, p_kinds text[])
returns void language plpgsql security definer
set search_path = public, pg_temp as $$
declare cat record;
begin
  if p_category_id is null then return; end if;
  select kind, is_active into cat from public.financial_categories
    where company_id = p_company_id and id = p_category_id;
  if cat is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if not cat.is_active then
    raise exception 'categoria_inativa' using errcode = '23514';
  end if;
  if not (cat.kind = any(p_kinds)) then
    raise exception 'categoria_incompativel' using errcode = '23514';
  end if;
end $$;

create or replace function app.check_financial_entry()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  grp record;
  rule record;
  net_allocated numeric;
begin
  if tg_op = 'INSERT' then
    if new.cancelled_at is not null then
      raise exception 'titulo_nasce_cancelado' using errcode = '23514';
    end if;
    perform app.financial_category_compatible(new.company_id,
      new.category_id,
      case when new.kind = 'receber'
        then array['receita','adiantamento']
        else array['custo','despesa','adiantamento','ativo'] end);
    if new.customer_id is not null and not exists (
      select 1 from public.customers c
      where c.company_id = new.company_id and c.id = new.customer_id
        and c.deleted_at is null) then
      raise exception 'vinculo_invalido' using errcode = '23503';
    end if;
    if new.supplier_id is not null and not exists (
      select 1 from public.suppliers s
      where s.company_id = new.company_id and s.id = new.supplier_id
        and s.deleted_at is null) then
      raise exception 'vinculo_invalido' using errcode = '23503';
    end if;
    if app.financial_period_locked(new.company_id, new.accrual_date)
    then
      raise exception 'periodo_fechado' using errcode = '23514';
    end if;
    if new.installment_group_id is not null then
      select * into grp from public.financial_installment_groups
        where company_id = new.company_id
          and id = new.installment_group_id for update;
      if grp is null or grp.kind <> new.kind
        or new.installment_number > grp.installment_count then
        raise exception 'parcela_invalida' using errcode = '23514';
      end if;
      if coalesce((select sum(amount) from public.financial_entries e
            where e.company_id = new.company_id
              and e.installment_group_id = new.installment_group_id
              and e.cancelled_at is null), 0) + new.amount
          > grp.total_amount then
        raise exception 'parcelas_maior_que_total'
          using errcode = '23514';
      end if;
    end if;
    if new.recurring_rule_id is not null then
      select kind into rule from public.financial_recurring_rules
        where company_id = new.company_id
          and id = new.recurring_rule_id;
      if rule is null or rule.kind <> new.kind then
        raise exception 'recorrencia_invalida' using errcode = '23514';
      end if;
    end if;
    return new;
  end if;
  -- UPDATE
  if old.cancelled_at is not null then
    raise exception 'titulo_cancelado_imutavel' using errcode = '23514';
  end if;
  if (new.company_id, new.kind, new.origin, new.sales_order_id,
      new.sales_order_payment_id, new.purchase_order_id,
      new.goods_receipt_id, new.stock_operation_id,
      new.production_order_id, new.installment_group_id,
      new.installment_number, new.recurring_rule_id,
      new.occurrence_key, new.legacy_id, new.idempotency_key,
      new.payload_hash, new.created_by)
    is distinct from
    (old.company_id, old.kind, old.origin, old.sales_order_id,
      old.sales_order_payment_id, old.purchase_order_id,
      old.goods_receipt_id, old.stock_operation_id,
      old.production_order_id, old.installment_group_id,
      old.installment_number, old.recurring_rule_id,
      old.occurrence_key, old.legacy_id, old.idempotency_key,
      old.payload_hash, old.created_by) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  select coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) into net_allocated
    from public.financial_settlement_allocations al
    join public.financial_settlements s
      on s.company_id = al.company_id and s.id = al.settlement_id
    where al.company_id = old.company_id and al.entry_id = old.id;
  if new.cancelled_at is not null then
    -- Cancelar título é owner/admin (matriz §2.4), nem por SQL direto.
    if not app.has_company_role(old.company_id,
        array['owner','admin']) then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
    if net_allocated <> 0 then
      raise exception 'titulo_com_baixa' using errcode = '23514';
    end if;
  elsif (new.amount, new.due_date, new.accrual_date, new.category_id,
      new.customer_id, new.supplier_id)
    is distinct from
    (old.amount, old.due_date, old.accrual_date, old.category_id,
      old.customer_id, old.supplier_id) then
    if net_allocated <> 0 then
      raise exception 'titulo_com_baixa' using errcode = '23514';
    end if;
    perform app.financial_category_compatible(new.company_id,
      new.category_id,
      case when new.kind = 'receber'
        then array['receita','adiantamento']
        else array['custo','despesa','adiantamento','ativo'] end);
    if app.financial_period_locked(new.company_id, new.accrual_date)
      or app.financial_period_locked(old.company_id, old.accrual_date)
    then
      raise exception 'periodo_fechado' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists financial_entries_guard
  on public.financial_entries;
create trigger financial_entries_guard
  before insert or update on public.financial_entries
  for each row execute function app.check_financial_entry();

create or replace function app.check_financial_settlement_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  acc record;
  target record;
begin
  select is_active into acc from public.financial_accounts
    where company_id = new.company_id and id = new.account_id;
  if acc is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if not acc.is_active and new.settlement_kind <> 'estorno' then
    raise exception 'conta_inativa' using errcode = '23514';
  end if;
  perform app.financial_category_compatible(new.company_id,
    new.category_id,
    case when new.direction = 'entrada'
      then array['receita','adiantamento','ativo']
      else array['custo','despesa','adiantamento','ativo'] end);
  if new.customer_id is not null and not exists (
    select 1 from public.customers c
    where c.company_id = new.company_id and c.id = new.customer_id
      and c.deleted_at is null) then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if new.supplier_id is not null and not exists (
    select 1 from public.suppliers s
    where s.company_id = new.company_id and s.id = new.supplier_id
      and s.deleted_at is null) then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if app.financial_period_locked(new.company_id,
      (new.settled_at at time zone 'America/Recife')::date) then
    raise exception 'periodo_fechado' using errcode = '23514';
  end if;
  if new.settlement_kind = 'estorno' then
    -- Estornar baixa é owner/admin (matriz §2.4), nem por SQL direto.
    if not app.has_company_role(new.company_id,
        array['owner','admin']) then
      raise exception 'requer_administrador' using errcode = '42501';
    end if;
    select * into target from public.financial_settlements
      where company_id = new.company_id and id = new.reversal_of_id
      for update;
    if target is null
      or target.settlement_kind = 'estorno'
      or target.account_id <> new.account_id
      or target.direction = new.direction then
      raise exception 'estorno_vinculo_invalido' using errcode = '23514';
    end if;
    if new.amount + coalesce((
        select sum(amount) from public.financial_settlements r
        where r.company_id = new.company_id
          and r.reversal_of_id = new.reversal_of_id), 0)
        > target.amount then
      raise exception 'estorno_maior_que_original'
        using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists financial_settlements_guard
  on public.financial_settlements;
create trigger financial_settlements_guard
  before insert on public.financial_settlements
  for each row execute function app.check_financial_settlement_insert();

create or replace function app.check_financial_allocation_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  st record;
  en record;
  settlement_allocated numeric;
  entry_net numeric;
  original_allocated numeric;
  reversed_allocated numeric;
begin
  select * into st from public.financial_settlements
    where company_id = new.company_id and id = new.settlement_id
    for update;
  select * into en from public.financial_entries
    where company_id = new.company_id and id = new.entry_id
    for update;
  if st is null or en is null then
    raise exception 'vinculo_invalido' using errcode = '23503';
  end if;
  if st.settlement_kind = 'transferencia' then
    raise exception 'transferencia_sem_alocacao' using errcode = '23514';
  end if;
  if en.cancelled_at is not null then
    raise exception 'titulo_cancelado' using errcode = '23514';
  end if;
  -- Entrada normal quita a receber; saída normal quita a pagar;
  -- alocação de estorno espelha a original (sinal invertido).
  if ((st.direction = 'entrada')
        and st.settlement_kind <> 'estorno'
        and en.kind <> 'receber')
    or ((st.direction = 'saida')
        and st.settlement_kind <> 'estorno'
        and en.kind <> 'pagar')
    or ((st.direction = 'saida')
        and st.settlement_kind = 'estorno'
        and en.kind <> 'receber')
    or ((st.direction = 'entrada')
        and st.settlement_kind = 'estorno'
        and en.kind <> 'pagar') then
    raise exception 'alocacao_incompativel' using errcode = '23514';
  end if;
  if st.settlement_kind = 'estorno'
    and not app.has_company_role(new.company_id,
      array['owner','admin']) then
    raise exception 'requer_administrador' using errcode = '42501';
  end if;
  select coalesce(sum(amount), 0) into settlement_allocated
    from public.financial_settlement_allocations
    where company_id = new.company_id
      and settlement_id = new.settlement_id;
  if settlement_allocated + new.amount > st.amount then
    raise exception 'alocacao_maior_que_baixa' using errcode = '23514';
  end if;
  select coalesce(sum(case when s.settlement_kind = 'estorno'
      then -al.amount else al.amount end), 0) into entry_net
    from public.financial_settlement_allocations al
    join public.financial_settlements s
      on s.company_id = al.company_id and s.id = al.settlement_id
    where al.company_id = new.company_id and al.entry_id = new.entry_id;
  if st.settlement_kind = 'estorno' then
    select coalesce(sum(amount), 0) into original_allocated
      from public.financial_settlement_allocations
      where company_id = new.company_id
        and settlement_id = st.reversal_of_id
        and entry_id = new.entry_id;
    select coalesce(sum(al.amount), 0) into reversed_allocated
      from public.financial_settlement_allocations al
      join public.financial_settlements r
        on r.company_id = al.company_id and r.id = al.settlement_id
      where al.company_id = new.company_id
        and r.reversal_of_id = st.reversal_of_id
        and al.entry_id = new.entry_id;
    if new.amount > original_allocated - reversed_allocated
      or new.amount > entry_net then
      raise exception 'estorno_maior_que_alocado'
        using errcode = '23514';
    end if;
  elsif entry_net + new.amount > en.amount then
    raise exception 'alocacao_maior_que_titulo' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_allocations_guard
  on public.financial_settlement_allocations;
create trigger financial_allocations_guard
  before insert on public.financial_settlement_allocations
  for each row execute function app.check_financial_allocation_insert();

create or replace function app.check_financial_transfer_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  out_s record;
  in_s record;
begin
  select * into out_s from public.financial_settlements
    where company_id = new.company_id and id = new.out_settlement_id;
  select * into in_s from public.financial_settlements
    where company_id = new.company_id and id = new.in_settlement_id;
  if out_s is null or in_s is null
    or out_s.settlement_kind <> 'transferencia'
    or in_s.settlement_kind <> 'transferencia'
    or out_s.direction <> 'saida' or in_s.direction <> 'entrada'
    or out_s.account_id <> new.from_account_id
    or in_s.account_id <> new.to_account_id
    or out_s.amount <> new.amount or in_s.amount <> new.amount then
    raise exception 'transferencia_invalida' using errcode = '23514';
  end if;
  if app.financial_period_locked(new.company_id,
      (new.transferred_at at time zone 'America/Recife')::date) then
    raise exception 'periodo_fechado' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_transfers_guard
  on public.financial_transfers;
create trigger financial_transfers_guard
  before insert on public.financial_transfers
  for each row execute function app.check_financial_transfer_insert();

-- Imutabilidade genérica: baixa, alocação, transferência, grupo de
-- parcelas, match de conciliação e título (exclusão) não editam nem
-- apagam; correção é registro novo (estorno/cancelamento auditado).
create or replace function app.check_financial_immutable()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  raise exception 'registro_imutavel' using errcode = '23514';
end $$;
do $$ declare t text; begin
  foreach t in array array[
    'financial_settlements','financial_settlement_allocations',
    'financial_transfers','financial_reconciliation_matches'] loop
    execute format('drop trigger if exists %I_immutable on public.%I',
      t, t);
    execute format(
      'create trigger %I_immutable before update or delete '
      'on public.%I for each row '
      'execute function app.check_financial_immutable()', t, t);
  end loop;
  foreach t in array array[
    'financial_accounts','financial_categories','financial_entries',
    'financial_installment_groups','financial_recurring_rules',
    'bank_statement_imports','bank_statement_lines',
    'financial_period_closings','financial_integration_events',
    'legacy_staging_financial_entries'] loop
    execute format('drop trigger if exists %I_no_delete on public.%I',
      t, t);
    execute format(
      'create trigger %I_no_delete before delete on public.%I '
      'for each row execute function app.check_financial_immutable()',
      t, t);
  end loop;
end $$;

-- Grupo de parcelas/recorrência: núcleo imutável após criar.
create or replace function app.check_financial_group_rule_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'financial_installment_groups' then
    if (new.company_id, new.kind, new.total_amount,
        new.installment_count, new.category_id, new.customer_id,
        new.supplier_id, new.origin, new.idempotency_key,
        new.payload_hash, new.created_by)
      is distinct from
      (old.company_id, old.kind, old.total_amount,
        old.installment_count, old.category_id, old.customer_id,
        old.supplier_id, old.origin, old.idempotency_key,
        old.payload_hash, old.created_by) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
  else
    if tg_op = 'UPDATE' and (new.company_id <> old.company_id
      or new.created_by <> old.created_by) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
    if tg_op = 'UPDATE' and new.kind <> old.kind and exists (
      select 1 from public.financial_entries e
      where e.company_id = old.company_id
        and e.recurring_rule_id = old.id) then
      raise exception 'recorrencia_em_uso' using errcode = '23514';
    end if;
    perform app.financial_category_compatible(new.company_id,
      new.category_id,
      case when new.kind = 'receber'
        then array['receita','adiantamento']
        else array['custo','despesa','adiantamento','ativo'] end);
  end if;
  return new;
end $$;
drop trigger if exists financial_installment_groups_guard
  on public.financial_installment_groups;
create trigger financial_installment_groups_guard
  before update on public.financial_installment_groups
  for each row execute function app.check_financial_group_rule_update();
drop trigger if exists financial_recurring_rules_guard
  on public.financial_recurring_rules;
create trigger financial_recurring_rules_guard
  before insert or update on public.financial_recurring_rules
  for each row execute function app.check_financial_group_rule_update();

-- Extrato: importação só ajusta a contagem de linhas; linha só muda
-- o estado de ignorada; match ativo é único por linha e por baixa.
create or replace function app.check_bank_statement_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'bank_statement_imports' then
    if (new.company_id, new.account_id, new.source_format,
        new.file_name, new.file_sha256, new.period_start,
        new.period_end, new.imported_by)
      is distinct from
      (old.company_id, old.account_id, old.source_format,
        old.file_name, old.file_sha256, old.period_start,
        old.period_end, old.imported_by) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
  else
    if (new.company_id, new.import_id, new.account_id,
        new.posted_date, new.amount, new.description,
        new.normalized_description, new.external_id, new.line_hash,
        new.balance_after)
      is distinct from
      (old.company_id, old.import_id, old.account_id,
        old.posted_date, old.amount, old.description,
        old.normalized_description, old.external_id, old.line_hash,
        old.balance_after) then
      raise exception 'registro_imutavel' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists bank_statement_imports_guard
  on public.bank_statement_imports;
create trigger bank_statement_imports_guard
  before update on public.bank_statement_imports
  for each row execute function app.check_bank_statement_update();
-- bank_statement_lines tem updated_at próprio (sem touch genérico
-- duplicado abaixo, ela entra na lista de touch).
drop trigger if exists bank_statement_lines_guard
  on public.bank_statement_lines;
create trigger bank_statement_lines_guard
  before update on public.bank_statement_lines
  for each row execute function app.check_bank_statement_update();

create or replace function app.check_reconciliation_match_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare target record;
begin
  if new.match_kind = 'desfazer' then
    select * into target
      from public.financial_reconciliation_matches
      where company_id = new.company_id and id = new.reversal_of_id
      for update;
    if target is null or target.match_kind <> 'conciliacao'
      or target.statement_line_id <> new.statement_line_id
      or target.settlement_id <> new.settlement_id
      or exists (select 1
          from public.financial_reconciliation_matches m
          where m.company_id = new.company_id
            and m.reversal_of_id = new.reversal_of_id) then
      raise exception 'conciliacao_invalida' using errcode = '23514';
    end if;
    return new;
  end if;
  if exists (
    select 1 from public.financial_reconciliation_matches m
    where m.company_id = new.company_id
      and m.match_kind = 'conciliacao'
      and (m.statement_line_id = new.statement_line_id
        or m.settlement_id = new.settlement_id)
      and not exists (
        select 1 from public.financial_reconciliation_matches u
        where u.company_id = m.company_id
          and u.reversal_of_id = m.id)) then
    raise exception 'ja_conciliado' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_reconciliation_matches_guard
  on public.financial_reconciliation_matches;
create trigger financial_reconciliation_matches_guard
  before insert on public.financial_reconciliation_matches
  for each row execute function app.check_reconciliation_match_insert();

-- Fechamento: mês cheio, sem sobreposição ativa; reabrir só owner
-- (matriz §2.4), com motivo, sem tocar nos snapshots congelados.
create or replace function app.check_period_closing()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if extract(day from new.period_start) <> 1
      or new.period_end <> (new.period_start
        + interval '1 month' - interval '1 day')::date then
      raise exception 'periodo_nao_e_mes' using errcode = '23514';
    end if;
    if exists (select 1 from public.financial_period_closings c
        where c.company_id = new.company_id and c.status = 'fechado'
          and new.period_start <= c.period_end
          and new.period_end >= c.period_start) then
      raise exception 'periodo_sobreposto' using errcode = '23514';
    end if;
    return new;
  end if;
  if (new.company_id, new.period_start, new.period_end,
      new.balances_snapshot, new.totals_snapshot, new.closed_by,
      new.closed_at)
    is distinct from
    (old.company_id, old.period_start, old.period_end,
      old.balances_snapshot, old.totals_snapshot, old.closed_by,
      old.closed_at) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if old.status <> 'fechado' or new.status <> 'reaberto' then
    raise exception 'transicao_invalida' using errcode = '23514';
  end if;
  if not app.has_company_role(old.company_id, array['owner']) then
    raise exception 'requer_proprietario' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists financial_period_closings_guard
  on public.financial_period_closings;
create trigger financial_period_closings_guard
  before insert or update on public.financial_period_closings
  for each row execute function app.check_period_closing();

-- Evento de integração: núcleo imutável; só status/erro/vínculos
-- resultantes avançam (pendente/erro -> processado/ignorado).
create or replace function app.check_integration_event_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if (new.company_id, new.source_type, new.event_type, new.event_key,
      new.payload_hash, new.payload, new.reversal_of_event_id,
      new.sales_order_id, new.sales_order_payment_id,
      new.purchase_order_id, new.goods_receipt_id,
      new.stock_operation_id, new.production_order_id, new.created_by)
    is distinct from
    (old.company_id, old.source_type, old.event_type, old.event_key,
      old.payload_hash, old.payload, old.reversal_of_event_id,
      old.sales_order_id, old.sales_order_payment_id,
      old.purchase_order_id, old.goods_receipt_id,
      old.stock_operation_id, old.production_order_id,
      old.created_by) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if old.status in ('processado','ignorado')
    and new.status is distinct from old.status then
    raise exception 'transicao_invalida' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists financial_integration_events_guard
  on public.financial_integration_events;
create trigger financial_integration_events_guard
  before update on public.financial_integration_events
  for each row execute function app.check_integration_event_update();

-- Staging legado: depois de importado, nada muda (trilha da etapa 4).
create or replace function app.check_legacy_staging_update()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  if old.status = 'importado' then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  if (new.company_id, new.legacy_id, new.kind, new.legacy_amount,
      new.is_example, new.created_by)
    is distinct from
    (old.company_id, old.legacy_id, old.kind, old.legacy_amount,
      old.is_example, old.created_by) then
    raise exception 'registro_imutavel' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists legacy_staging_financial_entries_guard
  on public.legacy_staging_financial_entries;
create trigger legacy_staging_financial_entries_guard
  before update on public.legacy_staging_financial_entries
  for each row execute function app.check_legacy_staging_update();

-- ------------------------------------------------------------------ RLS
-- Matriz do plano §2.4. Sem policy de delete em nenhuma tabela
-- financeira (e trigger bloqueia até SQL direto sob RLS).
do $$ declare t text; begin
  foreach t in array array[
    'financial_accounts','financial_categories',
    'financial_installment_groups','financial_recurring_rules',
    'financial_entries','financial_settlements',
    'financial_settlement_allocations','financial_transfers',
    'bank_statement_imports','bank_statement_lines',
    'financial_reconciliation_matches','financial_period_closings',
    'financial_integration_events',
    'legacy_staging_financial_entries'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I_select on public.%I', t, t);
    execute format(
      'create policy %I_select on public.%I for select to authenticated '
      'using (app.is_company_member(company_id))', t, t);
    execute format('grant select, insert, update, delete on public.%I '
      'to authenticated', t);
  end loop;
  foreach t in array array[
    'financial_accounts','financial_categories',
    'financial_installment_groups','financial_recurring_rules',
    'financial_entries','bank_statement_lines',
    'financial_period_closings','financial_integration_events',
    'legacy_staging_financial_entries'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format(
      'create trigger %I_touch before update on public.%I '
      'for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- Contas/categorias/recorrências: owner/admin (matriz §2.4).
do $$ declare t text; begin
  foreach t in array array[
    'financial_accounts','financial_categories',
    'financial_recurring_rules'] loop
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
  end loop;
end $$;

-- Lançar título/baixa, transferir, conciliar: owner/admin/member.
-- Autor é sempre quem está logado (nunca forjado pelo navegador).
drop policy if exists financial_entries_insert
  on public.financial_entries;
create policy financial_entries_insert on public.financial_entries
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
drop policy if exists financial_entries_update
  on public.financial_entries;
create policy financial_entries_update on public.financial_entries
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

drop policy if exists financial_settlements_insert
  on public.financial_settlements;
create policy financial_settlements_insert
  on public.financial_settlements
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
-- Sem update/delete: baixa é imutável também por RLS.

drop policy if exists financial_settlement_allocations_insert
  on public.financial_settlement_allocations;
create policy financial_settlement_allocations_insert
  on public.financial_settlement_allocations
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());

drop policy if exists financial_transfers_insert
  on public.financial_transfers;
create policy financial_transfers_insert on public.financial_transfers
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());

drop policy if exists financial_installment_groups_insert
  on public.financial_installment_groups;
create policy financial_installment_groups_insert
  on public.financial_installment_groups
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and created_by = app.current_user_id());
drop policy if exists financial_installment_groups_update
  on public.financial_installment_groups;
create policy financial_installment_groups_update
  on public.financial_installment_groups
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

drop policy if exists bank_statement_imports_insert
  on public.bank_statement_imports;
create policy bank_statement_imports_insert
  on public.bank_statement_imports
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and imported_by = app.current_user_id());
drop policy if exists bank_statement_imports_update
  on public.bank_statement_imports;
create policy bank_statement_imports_update
  on public.bank_statement_imports
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

drop policy if exists bank_statement_lines_insert
  on public.bank_statement_lines;
create policy bank_statement_lines_insert on public.bank_statement_lines
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));
drop policy if exists bank_statement_lines_update
  on public.bank_statement_lines;
create policy bank_statement_lines_update on public.bank_statement_lines
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

drop policy if exists financial_reconciliation_matches_insert
  on public.financial_reconciliation_matches;
create policy financial_reconciliation_matches_insert
  on public.financial_reconciliation_matches
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and matched_by = app.current_user_id());

-- Fechar período owner/admin; reabrir só owner (trigger repete).
drop policy if exists financial_period_closings_insert
  on public.financial_period_closings;
create policy financial_period_closings_insert
  on public.financial_period_closings
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin'])
    and closed_by = app.current_user_id());
drop policy if exists financial_period_closings_update
  on public.financial_period_closings;
create policy financial_period_closings_update
  on public.financial_period_closings
  for update to authenticated
  using (app.has_company_role(company_id, array['owner']))
  with check (app.has_company_role(company_id, array['owner']));

-- Integração roda na transação de quem fez a ação operacional.
drop policy if exists financial_integration_events_insert
  on public.financial_integration_events;
create policy financial_integration_events_insert
  on public.financial_integration_events
  for insert to authenticated
  with check (app.has_company_role(company_id,
      array['owner','admin','member'])
    and (created_by is null
      or created_by = app.current_user_id()));
drop policy if exists financial_integration_events_update
  on public.financial_integration_events;
create policy financial_integration_events_update
  on public.financial_integration_events
  for update to authenticated
  using (app.has_company_role(company_id,
    array['owner','admin','member']))
  with check (app.has_company_role(company_id,
    array['owner','admin','member']));

-- Migração antiga é operação administrativa (etapa 4).
drop policy if exists legacy_staging_financial_entries_insert
  on public.legacy_staging_financial_entries;
create policy legacy_staging_financial_entries_insert
  on public.legacy_staging_financial_entries
  for insert to authenticated
  with check (app.has_company_role(company_id,
    array['owner','admin']));
drop policy if exists legacy_staging_financial_entries_update
  on public.legacy_staging_financial_entries;
create policy legacy_staging_financial_entries_update
  on public.legacy_staging_financial_entries
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id,
    array['owner','admin']));

grant select on public.financial_account_balances,
  public.financial_entry_balances,
  public.financial_settlement_balances to authenticated;
grant execute on function
  app.ensure_financial_system_categories(uuid),
  app.financial_period_locked(uuid, date) to authenticated;

-- Categorias do sistema para as empresas que já existem nesta
-- migração (empresas novas semeiam na primeira leitura do financeiro,
-- pela função acima). Idempotente pelo índice de system_key.
insert into public.financial_categories(
  company_id, parent_id, kind, name, system_key, is_system, sort_order)
select c.id, null, v.kind, v.name, v.system_key, true, v.sort_order
from public.companies c
cross join (values
  ('receita','Receita operacional','receita_operacional',10),
  ('receita','Outras receitas','outras_receitas',19),
  ('custo','Custo dos produtos','custo_produtos',20),
  ('despesa','Despesas operacionais','despesas_operacionais',30),
  ('despesa','Despesas financeiras','despesas_financeiras',40),
  ('despesa','Outras despesas','outras_despesas',49),
  ('adiantamento','Adiantamento de cliente','adiantamento_cliente',50),
  ('adiantamento','Crédito/adiantamento a fornecedor',
    'credito_fornecedor',51),
  ('ativo','Estoque de insumos','estoque_insumos',60)
) as v(kind, name, system_key, sort_order)
on conflict (company_id, system_key) where system_key is not null
  do nothing;
insert into public.financial_categories(
  company_id, parent_id, kind, name, system_key, is_system, sort_order)
select c.id, p.id, v.kind, v.name, v.system_key, true, v.sort_order
from public.companies c
cross join (values
  ('receita','Venda de produtos','venda_produtos',
    'receita_operacional',11),
  ('receita','Taxa de entrega','taxa_entrega','receita_operacional',12),
  ('receita','Retenção de cancelamento','retencao_cancelamento',
    'receita_operacional',13),
  ('custo','CMV (custo dos produtos vendidos)','cmv','custo_produtos',21),
  ('custo','Perdas','perdas','custo_produtos',22),
  ('custo','Embalagens','embalagens','custo_produtos',23),
  ('custo','Frete de compra','frete_compra','custo_produtos',24),
  ('despesa','Aluguel','aluguel','despesas_operacionais',31),
  ('despesa','Energia, água e internet','utilidades',
    'despesas_operacionais',32),
  ('despesa','Equipe','equipe','despesas_operacionais',33),
  ('despesa','Marketing','marketing','despesas_operacionais',34),
  ('despesa','Custo de entrega','custo_entrega',
    'despesas_operacionais',35),
  ('despesa','Impostos','impostos','despesas_operacionais',36),
  ('despesa','Taxas de pagamento','taxas_pagamento',
    'despesas_financeiras',41),
  ('despesa','Taxas bancárias','taxas_bancarias',
    'despesas_financeiras',42)
) as v(kind, name, system_key, parent_key, sort_order)
join public.financial_categories p
  on p.company_id = c.id and p.system_key = v.parent_key
on conflict (company_id, system_key) where system_key is not null
  do nothing;

-- Grupo de parcelas: categoria compatível já na criação (etapa 3).
create or replace function app.check_financial_group_insert()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
begin
  perform app.financial_category_compatible(new.company_id,
    new.category_id,
    case when new.kind = 'receber'
      then array['receita','adiantamento']
      else array['custo','despesa','adiantamento','ativo'] end);
  return new;
end $$;
drop trigger if exists financial_installment_groups_insert_guard
  on public.financial_installment_groups;
create trigger financial_installment_groups_insert_guard
  before insert on public.financial_installment_groups
  for each row execute function app.check_financial_group_insert();
