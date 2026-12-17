-- Seed SOMENTE de desenvolvimento, claramente rotulado como exemplo. Não é dado real.
insert into public.companies(id, name, slug) values
  ('11111111-1111-4111-8111-111111111111','Confeitaria de desenvolvimento (exemplo)','dev-exemplo')
on conflict (id) do nothing;
insert into public.profiles(id, display_name, email) values
  ('22222222-2222-4222-8222-222222222222','Usuária de desenvolvimento (exemplo)','dev@exemplo.local')
on conflict (id) do nothing;
insert into public.company_members(company_id, user_id, role) values
  ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','owner')
on conflict do nothing;
insert into public.categories(company_id, scope, name, slug, sort_order) values
  ('11111111-1111-4111-8111-111111111111','produto','Brownies (exemplo)','brownies-exemplo',1),
  ('11111111-1111-4111-8111-111111111111','ingrediente','Chocolates (exemplo)','chocolates-exemplo',1)
on conflict do nothing;

-- Fase 2 · brownie recheado de EXEMPLO (só dev, rotulado, nunca dado real).
-- Referência de custo: massa R$ 9,00 + recheio R$ 11,50 + diretos R$ 21,19
-- = R$ 41,69 ÷ 15 unidades = R$ 2,78/un; lucro 99% sobre o custo → R$ 5,53/un.
-- IDs fixos e idempotente. A versão entra como rascunho, recebe seções/itens
-- e só depois é publicada (triggers de imutabilidade da migração 006).
insert into public.ingredients(id, company_id, category_id, name, kind, base_unit_code, notes) values
  ('a0000000-0000-4000-8000-000000000001','11111111-1111-4111-8111-111111111111',
   (select id from public.categories where company_id='11111111-1111-4111-8111-111111111111' and slug='chocolates-exemplo'),
   'Chocolate meio amargo (exemplo)','ingrediente','g','Seed de desenvolvimento — exemplo, não é dado real.'),
  ('a0000000-0000-4000-8000-000000000002','11111111-1111-4111-8111-111111111111',null,
   'Farinha de trigo (exemplo)','ingrediente','g','Seed de desenvolvimento — exemplo, não é dado real.'),
  ('a0000000-0000-4000-8000-000000000003','11111111-1111-4111-8111-111111111111',null,
   'Ovos (exemplo)','ingrediente','un','Seed de desenvolvimento — exemplo, não é dado real.'),
  ('a0000000-0000-4000-8000-000000000004','11111111-1111-4111-8111-111111111111',null,
   'Leite condensado (exemplo)','ingrediente','g','Seed de desenvolvimento — exemplo, não é dado real.'),
  ('a0000000-0000-4000-8000-000000000005','11111111-1111-4111-8111-111111111111',null,
   'Creme de leite (exemplo)','ingrediente','g','Seed de desenvolvimento — exemplo, não é dado real.'),
  ('a0000000-0000-4000-8000-000000000006','11111111-1111-4111-8111-111111111111',null,
   'Cacau em pó (exemplo)','ingrediente','g','Seed de desenvolvimento — exemplo, não é dado real.'),
  ('a0000000-0000-4000-8000-000000000007','11111111-1111-4111-8111-111111111111',null,
   'Manteiga (exemplo)','ingrediente','g','Seed de desenvolvimento — exemplo, não é dado real.')
on conflict (id) do nothing;
-- Preços históricos coerentes com o unit_cost_base de cada ingrediente.
insert into public.ingredient_price_history(id, company_id, ingredient_id, purchase_qty, purchase_unit_code, purchase_price, unit_cost_base, source) values
  ('b0000000-0000-4000-8000-000000000001','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000001',1,'kg',20.00,0.020000,'cadastro'),
  ('b0000000-0000-4000-8000-000000000002','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000002',1,'kg',4.00,0.004000,'cadastro'),
  ('b0000000-0000-4000-8000-000000000003','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000003',12,'un',3.00,0.250000,'cadastro'),
  ('b0000000-0000-4000-8000-000000000004','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000004',395,'g',7.90,0.020000,'cadastro'),
  ('b0000000-0000-4000-8000-000000000005','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000005',200,'g',2.00,0.010000,'cadastro'),
  ('b0000000-0000-4000-8000-000000000006','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000006',200,'g',10.00,0.050000,'cadastro'),
  ('b0000000-0000-4000-8000-000000000007','11111111-1111-4111-8111-111111111111','a0000000-0000-4000-8000-000000000007',1,'kg',5.00,0.005000,'cadastro')
on conflict (id) do nothing;

insert into public.products(id, company_id, category_id, name, slug, description, status, product_type, yield_qty, yield_unit) values
  ('c0000000-0000-4000-8000-000000000001','11111111-1111-4111-8111-111111111111',
   (select id from public.categories where company_id='11111111-1111-4111-8111-111111111111' and slug='brownies-exemplo'),
   'Brownie recheado (exemplo)','brownie-recheado-exemplo',
   'Produto de exemplo do seed de desenvolvimento — não é dado real.','rascunho','produzido',15,'unidades')
on conflict (id) do nothing;
insert into public.product_variants(id, company_id, product_id, sku, name, yield_qty, sort_order) values
  ('c0000000-0000-4000-8000-000000000002','11111111-1111-4111-8111-111111111111',
   'c0000000-0000-4000-8000-000000000001','EXEMPLO-BROWNIE-01','Padrão',15,0)
on conflict (id) do nothing;

insert into public.recipes(id, company_id, name, slug, purpose, category_id, description, status, current_version_number) values
  ('d0000000-0000-4000-8000-000000000001','11111111-1111-4111-8111-111111111111',
   'Brownie recheado (exemplo)','brownie-recheado-exemplo','final',
   (select id from public.categories where company_id='11111111-1111-4111-8111-111111111111' and slug='brownies-exemplo'),
   'Ficha técnica de exemplo do seed de desenvolvimento — não é dado real.','ativa',1)
on conflict (id) do nothing;
-- Versão 1 entra como rascunho; publicada só no update ao final.
insert into public.recipe_versions(
  id, company_id, recipe_id, version_number, status, yield_qty, yield_unit_code, yield_label,
  prep_minutes, oven_minutes, rest_minutes, instructions, notes,
  packaging_cost, gas_cost, energy_cost, labor_minutes, labor_rate, markup_pct, created_by) values
  ('d0000000-0000-4000-8000-000000000002','11111111-1111-4111-8111-111111111111',
   'd0000000-0000-4000-8000-000000000001',1,'rascunho',15,'un','unidades',
   30,25,20,
   'Exemplo: prepare a massa, asse, deixe descansar, recheie e corte em 15 unidades.',
   'Seed de desenvolvimento — exemplo, não é dado real.',
   0.69,0.50,0.50,60,19.50,99,'22222222-2222-4222-8222-222222222222')
on conflict (id) do nothing;
-- Guardas "where not exists": em reexecução a versão já está publicada e o
-- trigger de imutabilidade rejeitaria até o insert com on conflict.
insert into public.recipe_sections(id, company_id, recipe_version_id, kind, title, instructions, sort_order)
select v.id, v.company_id, v.recipe_version_id, v.kind, v.title, v.instructions, v.sort_order
from (values
  ('d0000000-0000-4000-8000-000000000003'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000002'::uuid,'massa','Ingredientes da receita (massa/base)',
   'Exemplo: derreta o chocolate, misture ovos e farinha.',0),
  ('d0000000-0000-4000-8000-000000000004'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000002'::uuid,'recheio','Ingredientes do recheio',
   'Exemplo: cozinhe até ponto de brigadeiro cremoso.',1)
) as v(id, company_id, recipe_version_id, kind, title, instructions, sort_order)
where not exists (select 1 from public.recipe_sections s where s.id = v.id);
insert into public.recipe_items(
  id, company_id, section_id, item_type, ingredient_id, qty, unit_code, normalized_qty, normalized_unit_code, sort_order)
select v.id, v.company_id, v.section_id, 'ingrediente', v.ingredient_id, v.qty, v.unit_code, v.qty, v.unit_code, v.sort_order
from (values
  -- Massa: 350g×0,02=7,00 + 250g×0,004=1,00 + 4un×0,25=1,00 → R$ 9,00
  ('e0000000-0000-4000-8000-000000000001'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000003'::uuid,'a0000000-0000-4000-8000-000000000001'::uuid,350::numeric,'g',0),
  ('e0000000-0000-4000-8000-000000000002'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000003'::uuid,'a0000000-0000-4000-8000-000000000002'::uuid,250::numeric,'g',1),
  ('e0000000-0000-4000-8000-000000000003'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000003'::uuid,'a0000000-0000-4000-8000-000000000003'::uuid,4::numeric,'un',2),
  -- Recheio: 395g×0,02=7,90 + 200g×0,01=2,00 + 30g×0,05=1,50 + 20g×0,005=0,10 → R$ 11,50
  ('e0000000-0000-4000-8000-000000000004'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000004'::uuid,'a0000000-0000-4000-8000-000000000004'::uuid,395::numeric,'g',0),
  ('e0000000-0000-4000-8000-000000000005'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000004'::uuid,'a0000000-0000-4000-8000-000000000005'::uuid,200::numeric,'g',1),
  ('e0000000-0000-4000-8000-000000000006'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000004'::uuid,'a0000000-0000-4000-8000-000000000006'::uuid,30::numeric,'g',2),
  ('e0000000-0000-4000-8000-000000000007'::uuid,'11111111-1111-4111-8111-111111111111'::uuid,
   'd0000000-0000-4000-8000-000000000004'::uuid,'a0000000-0000-4000-8000-000000000007'::uuid,20::numeric,'g',3)
) as v(id, company_id, section_id, ingredient_id, qty, unit_code, sort_order)
where not exists (select 1 from public.recipe_items i where i.id = v.id);
-- Publica a versão 1 (só na primeira execução).
update public.recipe_versions
   set status = 'publicada', published_at = now()
 where id = 'd0000000-0000-4000-8000-000000000002' and status = 'rascunho';
-- Vínculo com a variação padrão: escala 1, principal, acompanha a publicada.
insert into public.product_variant_recipes(id, company_id, product_variant_id, recipe_id, recipe_version_id, scale_factor, is_primary) values
  ('f0000000-0000-4000-8000-000000000001','11111111-1111-4111-8111-111111111111',
   'c0000000-0000-4000-8000-000000000002','d0000000-0000-4000-8000-000000000001',null,1,true)
on conflict do nothing;
-- Foto do custo na publicação: 41,69 total; 2,779333/un; 99% → 82,9631 / 5,530873.
insert into public.recipe_cost_snapshots(
  id, company_id, recipe_id, recipe_version_id, reason, is_complete, section_subtotals,
  components_cost, direct_cost, total_cost, unit_cost, markup_pct,
  suggested_total, suggested_unit, margin_pct, detail, created_by) values
  ('f0000000-0000-4000-8000-000000000002','11111111-1111-4111-8111-111111111111',
   'd0000000-0000-4000-8000-000000000001','d0000000-0000-4000-8000-000000000002','publicacao',true,
   '[{"kind":"massa","title":"Ingredientes da receita (massa/base)","subtotal":9.00},{"kind":"recheio","title":"Ingredientes do recheio","subtotal":11.50}]'::jsonb,
   0,21.19,41.69,2.779333,99,82.9631,5.530873,49.7487,
   '{"seed":"exemplo-dev","nota":"Brownie de exemplo do seed de desenvolvimento."}'::jsonb,
   '22222222-2222-4222-8222-222222222222')
on conflict (id) do nothing;

-- Fase 4 etapa 1 · estoque de EXEMPLO (só dev, rotulado, nunca dado real):
-- entrada manual de 1.000 g do chocolate de exemplo a R$ 0,020/g em lote
-- com validade, política mínima de 500 g. Idempotente pela chave da
-- operação; reexecutar o seed não duplica saldo.
do $$
declare
  v_company uuid := '11111111-1111-4111-8111-111111111111';
  v_item uuid;
  v_location uuid;
  v_lot uuid := 'a1000000-0000-4000-8000-000000000001';
  v_operation uuid := 'a1000000-0000-4000-8000-000000000002';
begin
  if exists (select 1 from public.stock_operations
             where company_id = v_company
               and idempotency_key = 'seed-exemplo-estoque-chocolate-v1')
  then
    return;
  end if;
  select id into v_item from public.stock_items
   where company_id = v_company
     and ingredient_id = 'a0000000-0000-4000-8000-000000000001';
  select id into v_location from public.stock_locations
   where company_id = v_company and is_default and deleted_at is null;
  if v_item is null or v_location is null then
    return;
  end if;
  update public.stock_items
     set min_qty = 500, lot_tracking = 'opcional'
   where id = v_item and min_qty is null;
  insert into public.stock_lots(
    id, company_id, stock_item_id, location_id, lot_code, received_at,
    expires_at, initial_qty, acquisition_unit_cost, status, created_by)
  values (v_lot, v_company, v_item, v_location, 'EXEMPLO-001', now(),
          current_date + 30, 1000, 0.0200000000, 'ativo',
          '22222222-2222-4222-8222-222222222222')
  on conflict (id) do nothing;
  insert into public.stock_operations(
    id, company_id, operation_kind, idempotency_key, payload_hash,
    reason_code, reason_notes, occurred_at, created_by)
  values (v_operation, v_company, 'entrada_manual',
          'seed-exemplo-estoque-chocolate-v1', 'seed-exemplo',
          'correcao_abertura',
          'Seed de desenvolvimento — exemplo, não é dado real.',
          now(), '22222222-2222-4222-8222-222222222222')
  on conflict (id) do nothing;
  insert into public.stock_movement_lines(
    company_id, operation_id, stock_item_id, lot_id, location_id,
    line_number, qty_delta, unit_cost, total_cost, balance_qty_after,
    lot_balance_qty_after, average_cost_before, average_cost_after)
  select v_company, v_operation, v_item, v_lot, v_location,
         1, 1000, 0.0200000000, 20.000000, 1000, 1000, 0, 0.0200000000
  where not exists (
    select 1 from public.stock_movement_lines
    where operation_id = v_operation);
  insert into public.stock_lot_balances(
    company_id, lot_id, stock_item_id, location_id, qty_on_hand, qty_reserved)
  values (v_company, v_lot, v_item, v_location, 1000, 0)
  on conflict (company_id, lot_id) do nothing;
  insert into public.stock_item_balances(
    company_id, stock_item_id, location_id, qty_on_hand, qty_reserved,
    average_unit_cost, total_value, last_movement_at)
  values (v_company, v_item, v_location, 1000, 0, 0.0200000000, 20.000000, now())
  on conflict (company_id, stock_item_id, location_id) do nothing;
end $$;
