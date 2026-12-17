-- GestConfeita Fase 4 · etapa 3 — migração de abertura do estoque antigo
-- (plano §2.9, §3.9). O staging de ingredientes ganha controle de
-- migração no mesmo padrão do staging de receitas: a abertura é uma
-- operação `abertura` idempotente por item legado (origem única no
-- livro-razão), com lote de migração + validade preservada, custo do
-- histórico vigente (ou do payload) e `min_qty` virando política do
-- item. Exemplo rotulado nunca migra como saldo real; saldo inválido
-- ou unidade incompatível vira pendência relatada, não dado real.

alter table public.legacy_staging_ingredients
  add column if not exists migration_status text not null default 'pendente'
    check (migration_status in ('pendente','migrado','pendencia')),
  add column if not exists migrated_operation_id uuid,
  add column if not exists migrated_at timestamptz,
  add column if not exists migration_notes text;

-- FK composta: a operação de abertura é da mesma empresa do staging.
do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'legacy_staging_ingredients_migrated_operation_fk'
       and conrelid = 'public.legacy_staging_ingredients'::regclass
  ) then
    alter table public.legacy_staging_ingredients
      add constraint legacy_staging_ingredients_migrated_operation_fk
      foreign key (company_id, migrated_operation_id)
      references public.stock_operations(company_id, id);
  end if;
end $$;

create index if not exists legacy_staging_ingredients_status_idx
  on public.legacy_staging_ingredients(company_id, migration_status);

-- Escrita do controle de migração só owner/admin (abertura é ação
-- administrativa); leitura continua de membro (política da migração 005).
drop policy if exists staging_ing_update
  on public.legacy_staging_ingredients;
create policy staging_ing_update on public.legacy_staging_ingredients
  for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin']))
  with check (app.has_company_role(company_id, array['owner','admin']));
grant update on public.legacy_staging_ingredients to authenticated;
