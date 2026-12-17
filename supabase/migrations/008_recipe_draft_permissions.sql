-- Fase 2 · ajuste de permissões do rascunho
-- Quem pode escrever a ficha (owner/admin/member) também pode remover
-- seções/itens do rascunho e desvincular a variação. A imutabilidade de
-- versão publicada continua garantida pelos triggers da migração 006,
-- e excluir a receita (soft delete) continua só owner/admin.
drop policy if exists recipe_sections_delete on public.recipe_sections;
create policy recipe_sections_delete on public.recipe_sections for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists recipe_items_delete on public.recipe_items;
create policy recipe_items_delete on public.recipe_items for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists product_variant_recipes_update on public.product_variant_recipes;
create policy product_variant_recipes_update on public.product_variant_recipes for update to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']))
  with check (app.has_company_role(company_id, array['owner','admin','member']));
drop policy if exists product_variant_recipes_delete on public.product_variant_recipes;
create policy product_variant_recipes_delete on public.product_variant_recipes for delete to authenticated
  using (app.has_company_role(company_id, array['owner','admin','member']));
