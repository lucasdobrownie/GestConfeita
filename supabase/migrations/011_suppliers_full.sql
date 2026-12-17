-- GestConfeita Fase 4 · etapa 1 — fornecedores completos (plano §2.5).
-- Expande `suppliers` sem recriar: documento CPF/CNPJ (só dígitos,
-- validação de dígitos verificadores no servidor), endereço estruturado,
-- condições comerciais e contatos múltiplos. O vínculo com itens
-- fornecidos (`supplier_items`) nasce na migração 012, depois de
-- `stock_items`, porque referencia o item de estoque.

alter table public.suppliers
  add column if not exists legal_name text,
  add column if not exists trade_name text,
  add column if not exists person_type text
    check (person_type is null or person_type in ('fisica','juridica')),
  add column if not exists document text
    check (document is null or document ~ '^\d{11}$' or document ~ '^\d{14}$'),
  add column if not exists state_registration text,
  add column if not exists address_street text,
  add column if not exists address_number text,
  add column if not exists address_complement text,
  add column if not exists address_district text,
  add column if not exists address_city text,
  add column if not exists address_state text
    check (address_state is null or address_state ~ '^[A-Z]{2}$'),
  add column if not exists address_zip text
    check (address_zip is null or address_zip ~ '^\d{8}$'),
  add column if not exists payment_terms text,
  add column if not exists lead_time_days int
    check (lead_time_days is null or lead_time_days >= 0),
  add column if not exists min_order_value numeric(14,2)
    check (min_order_value is null or min_order_value >= 0),
  add column if not exists delivery_fee numeric(14,2)
    check (delivery_fee is null or delivery_fee >= 0);

do $$ begin
  -- Tipo de pessoa e documento precisam combinar (CPF=11, CNPJ=14).
  if not exists (select 1 from pg_constraint
    where conname = 'suppliers_document_person_check'
      and conrelid = 'public.suppliers'::regclass) then
    alter table public.suppliers
      add constraint suppliers_document_person_check
      check (
        document is null
        or (person_type = 'fisica' and char_length(document) = 11)
        or (person_type = 'juridica' and char_length(document) = 14)
      );
  end if;
end $$;

-- Documento único por empresa quando informado (cadastro ativo).
create unique index if not exists suppliers_document_uq
  on public.suppliers(company_id, document)
  where document is not null and deleted_at is null;

-- Contatos múltiplos do fornecedor (um principal por fornecedor).
create table if not exists public.supplier_contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  supplier_id uuid not null,
  name text not null check (char_length(trim(name)) > 0),
  role_label text,
  phone text,
  whatsapp text,
  email text,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (company_id, id),
  foreign key (company_id, supplier_id)
    references public.suppliers(company_id, id)
);
create unique index if not exists supplier_contacts_primary_uq
  on public.supplier_contacts(company_id, supplier_id)
  where is_primary and deleted_at is null;
create index if not exists supplier_contacts_supplier_idx
  on public.supplier_contacts(company_id, supplier_id);

drop trigger if exists supplier_contacts_touch on public.supplier_contacts;
create trigger supplier_contacts_touch before update on public.supplier_contacts
  for each row execute function app.touch_updated_at();

alter table public.supplier_contacts enable row level security;
drop policy if exists supplier_contacts_select on public.supplier_contacts;
create policy supplier_contacts_select on public.supplier_contacts
  for select to authenticated using (app.is_company_member(company_id));
drop policy if exists supplier_contacts_insert on public.supplier_contacts;
create policy supplier_contacts_insert on public.supplier_contacts
  for insert to authenticated
  with check (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists supplier_contacts_update on public.supplier_contacts;
create policy supplier_contacts_update on public.supplier_contacts
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  -- Contato faz parte da edição do fornecedor (member+ substitui o
  -- conjunto com soft delete); excluir o fornecedor é owner/admin.
  with check (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists supplier_contacts_delete on public.supplier_contacts;
create policy supplier_contacts_delete on public.supplier_contacts
  for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin']));
grant select, insert, update, delete on public.supplier_contacts to authenticated;
