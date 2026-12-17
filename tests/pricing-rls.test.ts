import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const productA = "c1111111-1111-4111-8111-111111111111";
const variantA = "c2222222-2222-4222-8222-222222222222";
const productB = "c3333333-3333-4333-8333-333333333333";
const variantB = "c4444444-4444-4444-8444-444444444444";
const recipeA = "d1111111-1111-4111-8111-111111111111";
const versionA = "d2222222-2222-4222-8222-222222222222";
const ingredientA = "e1111111-1111-4111-8111-111111111111";

let db: Database;
let settingV1: string;
let settingV2: string;
let taxItemId: string;
let paymentItemId: string;
let snapshotSimId: string;
let snapshotAplicacaoId: string;

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a'),('${B}','Empresa B','empresa-b');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),('${memberA}','Equipe A'),
      ('${viewerA}','Leitora A'),('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
    insert into public.products(id,company_id,name,slug,status) values
      ('${productA}','${A}','Brownie A','brownie-a','ativo'),
      ('${productB}','${B}','Brownie B','brownie-b','ativo');
    insert into public.product_variants(id,company_id,product_id,name,price_override) values
      ('${variantA}','${A}','${productA}','Lote 15',82.96),
      ('${variantB}','${B}','${productB}','Lote 15',NULL);
    insert into public.recipes(id,company_id,name,slug,status,current_version_number)
      values ('${recipeA}','${A}','Brownie','brownie','ativa',1);
    insert into public.recipe_versions
      (id,company_id,recipe_id,version_number,status,yield_qty,yield_unit_code,
       packaging_cost,gas_cost,energy_cost,labor_minutes,labor_rate,markup_pct)
      values ('${versionA}','${A}','${recipeA}',1,'publicada',15,'un',
              0.69,0.50,0.50,60,19.50,99);
    insert into public.ingredients(id,company_id,name,base_unit_code)
      values ('${ingredientA}','${A}','Chocolate','g');
  `);
});
after(async () => { await db.close(); });

async function insertSetting(user: string, version: number, company = A) {
  const r = await db.queryAs(
    user,
    `insert into public.pricing_settings
       (company_id,version_number,default_markup_pct,default_loss_pct,
        labor_charges_pct,indirect_method,indirect_pct,created_by)
     values ($1,$2,99,5,20,'percentual_producao',10,$3) returning id`,
    [company, version, user],
  );
  return r.rows[0].id as string;
}

test("configuração: owner/admin criam e leem; member/viewer sem custo não", async () => {
  settingV1 = await insertSetting(ownerA, 1);
  const tax = await db.queryAs(
    adminA,
    `insert into public.pricing_setting_items
       (company_id,pricing_setting_id,kind,name,rate_pct)
     values ($1,$2,'imposto','Imposto',6) returning id`,
    [A, settingV1],
  );
  taxItemId = tax.rows[0].id as string;
  const payment = await db.queryAs(
    ownerA,
    `insert into public.pricing_setting_items
       (company_id,pricing_setting_id,kind,name,rate_pct,fixed_fee)
     values ($1,$2,'taxa_pagamento','Cartão',3,0.50) returning id`,
    [A, settingV1],
  );
  paymentItemId = payment.rows[0].id as string;
  await db.queryAs(
    ownerA,
    `update public.pricing_settings set default_payment_method_id=$2
     where company_id=$1 and id=$3`,
    [A, paymentItemId, settingV1],
  );

  await assert.rejects(insertSetting(memberA, 90), /row-level security/i);
  await assert.rejects(insertSetting(viewerA, 91), /row-level security/i);
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct)
       values ($1,$2,'comissao','Marketplace',5)`,
      [A, settingV1],
    ),
    /row-level security/i,
  );
  // pricing_settings carrega markup/custo (038): só
  // owner/admin (ou member liberado) lê; member/viewer sem
  // liberação não veem a linha.
  for (const user of [ownerA, adminA]) {
    const r = await db.queryAs(
      user,
      `select id from public.pricing_settings where id=$1`,
      [settingV1],
    );
    assert.equal(r.rows.length, 1);
  }
  for (const user of [memberA, viewerA]) {
    const r = await db.queryAs(
      user,
      `select id from public.pricing_settings where id=$1`,
      [settingV1],
    );
    assert.equal(r.rows.length, 0);
  }
});

test("checks discriminados dos itens por tipo", async () => {
  // Imposto com valor mensal / taxa fixa é inválido
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct,monthly_amount)
       values ($1,$2,'imposto','Errado',6,100)`,
      [A, settingV1],
    ),
    /check constraint/i,
  );
  // Despesa indireta com percentual sobre venda é inválida
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct,monthly_amount)
       values ($1,$2,'despesa_indireta','Aluguel',5,1200)`,
      [A, settingV1],
    ),
    /check constraint/i,
  );
  // Taxa de pagamento sem taxa fixa (informar 0) é inválida
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct)
       values ($1,$2,'taxa_pagamento','Pix',1)`,
      [A, settingV1],
    ),
    /check constraint/i,
  );
  // Nome duplicado no mesmo tipo/versão
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct)
       values ($1,$2,'imposto','imposto',7)`,
      [A, settingV1],
    ),
    /unique|duplicate/i,
  );
  // Método padrão precisa ser taxa_pagamento desta versão
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.pricing_settings set default_payment_method_id=$2
       where company_id=$1 and id=$3`,
      [A, taxItemId, settingV1],
    ),
    /metodo_pagamento_invalido/,
  );
  // Método de rateio sem o campo exigido
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_settings
         (company_id,version_number,indirect_method)
       values ($1,92,'valor_unidade')`,
      [A],
    ),
    /check constraint/i,
  );
});

test("uma única configuração ativa; ativa/arquivada imutáveis", async () => {
  await db.queryAs(
    ownerA,
    `update public.pricing_settings
     set status='ativa', valid_from=now() where id=$1`,
    [settingV1],
  );
  // Segunda ativa na mesma empresa viola o índice único parcial
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_settings
         (company_id,version_number,status,indirect_method,indirect_pct)
       values ($1,93,'ativa','percentual_producao',10)`,
      [A],
    ),
    /unique|duplicate/i,
  );
  // Member não ativa nem edita configuração (RLS esconde a linha)
  settingV2 = await insertSetting(adminA, 2);
  const updMember = await db.queryAs(
    memberA,
    `update public.pricing_settings set status='ativa' where id=$1 returning id`,
    [settingV2],
  );
  assert.equal(updMember.rows.length, 0);
  // Conteúdo da ativa é imutável, inclusive para owner
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.pricing_settings set default_markup_pct=50 where id=$1`,
      [settingV1],
    ),
    /configuracao_imutavel/,
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct)
       values ($1,$2,'comissao','Tardia',5)`,
      [A, settingV1],
    ),
    /configuracao_imutavel/,
  );
  await assert.rejects(
    db.queryAs(ownerA, `delete from public.pricing_settings where id=$1`, [settingV1]),
    /configuracao_imutavel/,
  );
  // Ativar a v2 arquiva a v1 na mesma transação (fluxo da etapa 2)
  await db.asUser(ownerA, async (tx) => {
    await tx.query(
      `update public.pricing_settings
       set status='arquivada', valid_to=now() where id=$1`,
      [settingV1],
    );
    await tx.query(
      `update public.pricing_settings
       set status='ativa', valid_from=now() where id=$1`,
      [settingV2],
    );
  });
  const active = await db.queryAs(
    ownerA,
    `select id from public.pricing_settings
     where company_id=$1 and status='ativa'`,
    [A],
  );
  assert.deepEqual(active.rows.map((r: any) => r.id), [settingV2]);
  const activeViewer = await db.queryAs(
    viewerA,
    `select id from public.pricing_settings
     where company_id=$1 and status='ativa'`,
    [A],
  );
  assert.equal(activeViewer.rows.length, 0);
  // Arquivada é terminal: não reativa nem edita
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.pricing_settings set status='ativa' where id=$1`,
      [settingV1],
    ),
    /configuracao_imutavel/,
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.pricing_settings set notes='x' where id=$1`,
      [settingV1],
    ),
    /configuracao_imutavel/,
  );
  // Rascunho pode ser excluído (com itens em cascata)
  const draft = await insertSetting(ownerA, 3);
  await db.queryAs(
    ownerA,
    `insert into public.pricing_setting_items
       (company_id,pricing_setting_id,kind,name,rate_pct,fixed_fee)
     values ($1,$2,'taxa_pagamento','Pix',1,0)`,
    [A, draft],
  );
  const del = await db.queryAs(
    ownerA,
    `delete from public.pricing_settings where id=$1 returning id`,
    [draft],
  );
  assert.equal(del.rows.length, 1);
});

test("isolamento entre empresas: leitura, escrita e FK cruzada", async () => {
  const readB = await db.queryAs(
    ownerB,
    `select id from public.pricing_settings where company_id=$1`,
    [A],
  );
  assert.equal(readB.rows.length, 0);
  const updB = await db.queryAs(
    ownerB,
    `update public.pricing_settings set notes='invadida' where id=$1 returning id`,
    [settingV2],
  );
  assert.equal(updB.rows.length, 0);
  await assert.rejects(insertSetting(ownerB, 1, A), /row-level security/i);
  // Item da empresa B apontando para configuração de A: FK composta barra
  await assert.rejects(
    db.queryAs(
      ownerB,
      `insert into public.pricing_setting_items
         (company_id,pricing_setting_id,kind,name,rate_pct)
       values ($1,$2,'imposto','Cruzado',6)`,
      [B, settingV2],
    ),
    /foreign key/i,
  );
  // Snapshot de B apontando para variação de A: FK composta barra
  await assert.rejects(
    db.queryAs(
      ownerB,
      `insert into public.pricing_snapshots
         (company_id,product_variant_id,reason) values ($1,$2,'simulacao_salva')`,
      [B, variantA],
    ),
    /foreign key/i,
  );
});

test("campos novos da ficha/variação com checks e imutabilidade", async () => {
  // Versão publicada antiga: campos novos nascem zerados/nulos
  const v = await db.queryAs(
    ownerA,
    `select water_cost, water_liters, loss_pct, labor_rate
     from public.recipe_versions_operational where id=$1`,
    [versionA],
  );
  assert.equal(Number(v.rows[0].water_cost), 0);
  assert.equal(v.rows[0].water_liters, null);
  assert.equal(v.rows[0].loss_pct, null);
  assert.equal(Number(v.rows[0].labor_rate), 19.5);
  // Publicada continua imutável também nos campos novos
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.recipe_versions set water_cost=0.30 where id=$1`,
      [versionA],
    ),
    /versao_imutavel/,
  );
  // Rascunho novo: água por consumo, perda nula, labor_rate nulo
  const draft = await db.queryAs(
    memberA,
    `insert into public.recipe_versions
       (company_id,recipe_id,version_number,status,yield_qty,yield_unit_code,
        water_liters,energy_kwh,loss_pct,labor_minutes,labor_rate)
     values ($1,$2,2,'rascunho',15,'un',20,2.5,null,60,null) returning id`,
    [A, recipeA],
  );
  assert.ok(draft.rows[0].id);
  // Consumo + valor manual ao mesmo tempo viola a exclusividade
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.recipe_versions
         (company_id,recipe_id,version_number,status,yield_qty,yield_unit_code,
          gas_kg,gas_cost)
       values ($1,$2,3,'rascunho',15,'un',0.4,3.00)`,
      [A, recipeA],
    ),
    /check constraint/i,
  );
  // Perda >= 100 é inválida
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.recipe_versions
         (company_id,recipe_id,version_number,status,yield_qty,yield_unit_code,
          loss_pct)
       values ($1,$2,4,'rascunho',15,'un',100)`,
      [A, recipeA],
    ),
    /check constraint/i,
  );
  // Variação: meta de markup e método de pagamento da precificação
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.product_variants set target_markup_pct=501 where id=$1`,
      [variantA],
    ),
    /check constraint/i,
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.product_variants
       set pricing_payment_method_id=$2 where id=$1`,
      [variantA, taxItemId], // imposto não é método de pagamento
    ),
    /metodo_pagamento_invalido/,
  );
  const ok = await db.queryAs(
    ownerA,
    `update public.product_variants
     set target_markup_pct=99, pricing_payment_method_id=$2
     where id=$1 returning id`,
    [variantA, paymentItemId],
  );
  assert.equal(ok.rows.length, 1);
});

test("snapshots: papéis por motivo e imutabilidade via SQL", async () => {
  // Snapshot carrega custo: member sem liberação não grava
  // simulação (038); owner grava.
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.pricing_snapshots
         (company_id,product_variant_id,reason)
       values ($1,$2,'simulacao_salva')`,
      [A, variantA],
    ),
    /row-level security/i,
  );
  const sim = await db.queryAs(
    ownerA,
    `insert into public.pricing_snapshots
       (company_id,product_variant_id,recipe_id,recipe_version_id,
        pricing_setting_id,payment_method_item_id,reason,is_complete,
        scale_factor,yield_qty,markup_pct,production_cost,indirect_cost,
        full_cost,unit_full_cost,tax_pct,payment_fee_pct,fixed_fee,
        minimum_price,suggested_price,suggested_unit_price,created_by)
     values ($1,$2,$3,$4,$5,$6,'simulacao_salva',true,1,15,99,
             46.968947,4.696895,51.665842,3.444389,6,3,0.50,
             57.325101,113.532995,7.568866,$7) returning id`,
    [A, variantA, recipeA, versionA, settingV1, paymentItemId, ownerA],
  );
  snapshotSimId = sim.rows[0].id as string;

  // Viewer não salva simulação; member não grava aplicação/manual
  await assert.rejects(
    db.queryAs(
      viewerA,
      `insert into public.pricing_snapshots
         (company_id,product_variant_id,reason) values ($1,$2,'simulacao_salva')`,
      [A, variantA],
    ),
    /row-level security/i,
  );
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.pricing_snapshots
         (company_id,product_variant_id,reason,applied_price)
       values ($1,$2,'aplicacao',113.53)`,
      [A, variantA],
    ),
    /row-level security/i,
  );
  const aplicacao = await db.queryAs(
    adminA,
    `insert into public.pricing_snapshots
       (company_id,product_variant_id,reason,current_price_before,
        applied_price,created_by)
     values ($1,$2,'aplicacao',82.96,113.53,$3) returning id`,
    [A, variantA, adminA],
  );
  snapshotAplicacaoId = aplicacao.rows[0].id as string;

  // Método que não é taxa_pagamento / de outra configuração é recusado
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.pricing_snapshots
         (company_id,product_variant_id,pricing_setting_id,
          payment_method_item_id,reason)
       values ($1,$2,$3,$4,'simulacao_salva')`,
      [A, variantA, settingV1, taxItemId],
    ),
    /metodo_pagamento_invalido/,
  );

  // Imutável via SQL, inclusive para owner; B não lê
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.pricing_snapshots set suggested_price=1 where id=$1`,
      [snapshotSimId],
    ),
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `delete from public.pricing_snapshots where id=$1`,
      [snapshotSimId],
    ),
  );
  const readB = await db.queryAs(
    ownerB,
    `select id from public.pricing_snapshots where company_id=$1`,
    [A],
  );
  assert.equal(readB.rows.length, 0);
  const readViewer = await db.queryAs(
    viewerA,
    `select id from public.pricing_snapshots where id=$1`,
    [snapshotSimId],
  );
  assert.equal(readViewer.rows.length, 0);
});

test("histórico de preço da variação: só owner/admin, imutável, com motivo", async () => {
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.product_variant_price_history
         (company_id,product_variant_id,old_price,new_price,source,reason)
       values ($1,$2,82.96,90,'manual','ajuste')`,
      [A, variantA],
    ),
    /row-level security/i,
  );
  // Manual sem motivo é recusado
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.product_variant_price_history
         (company_id,product_variant_id,old_price,new_price,source)
       values ($1,$2,82.96,90,'manual')`,
      [A, variantA],
    ),
    /check constraint/i,
  );
  // Aplicação do sugerido sem snapshot é recusada
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.product_variant_price_history
         (company_id,product_variant_id,old_price,new_price,source)
       values ($1,$2,82.96,113.53,'aplicacao_sugerido')`,
      [A, variantA],
    ),
    /check constraint/i,
  );
  // Snapshot de outra variação é recusado
  const otherVariant = await db.adminQuery(
    `insert into public.product_variants(company_id,product_id,name)
     values ($1,$2,'Outra') returning id`,
    [A, productA],
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.product_variant_price_history
         (company_id,product_variant_id,old_price,new_price,source,
          pricing_snapshot_id)
       values ($1,$2,10,113.53,'aplicacao_sugerido',$3)`,
      [A, otherVariant.rows[0].id, snapshotAplicacaoId],
    ),
    /snapshot_incompativel/,
  );
  const ok = await db.queryAs(
    ownerA,
    `insert into public.product_variant_price_history
       (company_id,product_variant_id,old_price,new_price,source,
        pricing_snapshot_id,created_by)
     values ($1,$2,82.96,113.53,'aplicacao_sugerido',$3,$4) returning id`,
    [A, variantA, snapshotAplicacaoId, ownerA],
  );
  assert.ok(ok.rows[0].id);
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.product_variant_price_history set new_price=1
       where id=$1`,
      [ok.rows[0].id],
    ),
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `delete from public.product_variant_price_history where id=$1`,
      [ok.rows[0].id],
    ),
  );
  const readB = await db.queryAs(
    ownerB,
    `select id from public.product_variant_price_history where company_id=$1`,
    [A],
  );
  assert.equal(readB.rows.length, 0);
});

test("revisões: unicidade por evento, papéis e resolução terminal", async () => {
  const review = await db.queryAs(
    memberA,
    `insert into public.pricing_reviews
       (company_id,product_variant_id,trigger_kind,trigger_ref_id,
        full_cost_before,full_cost_after,suggested_before,suggested_after,
        current_price,estimated_profit_after,created_by)
     values ($1,$2,'configuracao',$3,41.69,51.665842,82.96,113.532995,
             82.96,23.327758,$4) returning id`,
    [A, variantA, settingV2, memberA],
  );
  const reviewId = review.rows[0].id as string;
  // Mesmo evento + variação não duplica
  await assert.rejects(
    db.queryAs(
      memberA,
      `insert into public.pricing_reviews
         (company_id,product_variant_id,trigger_kind,trigger_ref_id)
       values ($1,$2,'configuracao',$3)`,
      [A, variantA, settingV2],
    ),
    /unique|duplicate/i,
  );
  // Viewer não cria nem resolve
  await assert.rejects(
    db.queryAs(
      viewerA,
      `insert into public.pricing_reviews
         (company_id,product_variant_id,trigger_kind,trigger_ref_id)
       values ($1,$2,'preco_ingrediente',$3)`,
      [A, variantA, ingredientA],
    ),
    /row-level security/i,
  );
  const updViewer = await db.queryAs(
    viewerA,
    `update public.pricing_reviews set status='revisada'
     where id=$1 returning id`,
    [reviewId],
  );
  assert.equal(updViewer.rows.length, 0);
  // Member sem liberação de custo não resolve (038/041);
  // owner resolve e reviewed_by/at são preenchidos.
  const updMember = await db.queryAs(
    memberA,
    `update public.pricing_reviews set status='revisada'
     where id=$1 returning id`,
    [reviewId],
  );
  assert.equal(updMember.rows.length, 0);
  const resolved = await db.queryAs(
    ownerA,
    `update public.pricing_reviews set status='revisada'
     where id=$1 returning status, reviewed_by, reviewed_at`,
    [reviewId],
  );
  assert.equal(resolved.rows[0].status, "revisada");
  assert.equal(resolved.rows[0].reviewed_by, ownerA);
  assert.ok(resolved.rows[0].reviewed_at);
  // Resolução é terminal e valores antes/depois são imutáveis
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.pricing_reviews set status='descartada' where id=$1`,
      [reviewId],
    ),
    /revisao_encerrada/,
  );
  await assert.rejects(
    db.queryAs(ownerA, `delete from public.pricing_reviews where id=$1`, [reviewId]),
  );
  const readB = await db.queryAs(
    ownerB,
    `select id from public.pricing_reviews where company_id=$1`,
    [A],
  );
  assert.equal(readB.rows.length, 0);
});

test("histórico de ingrediente endurecido: vigência, correção, imutável", async () => {
  const first = await db.queryAs(
    memberA,
    `insert into public.ingredient_price_history
       (company_id,ingredient_id,purchase_qty,purchase_unit_code,
        purchase_price,unit_cost_base,source,valid_from,created_by)
     values ($1,$2,1000,'g',45,0.045,'compra',now() - interval '1 day',$3)
     returning id`,
    [A, ingredientA, memberA],
  );
  const firstId = first.rows[0].id as string;
  // Viewer não registra preço
  await assert.rejects(
    db.queryAs(
      viewerA,
      `insert into public.ingredient_price_history
         (company_id,ingredient_id,purchase_qty,purchase_unit_code,
          purchase_price,unit_cost_base)
       values ($1,$2,1000,'g',50,0.05)`,
      [A, ingredientA],
    ),
    /row-level security/i,
  );
  // Correção: registro novo apontando para o corrigido + encerra vigência
  const correction = await db.queryAs(
    memberA,
    `insert into public.ingredient_price_history
       (company_id,ingredient_id,purchase_qty,purchase_unit_code,
        purchase_price,unit_cost_base,source,notes,supersedes_id,created_by)
     values ($1,$2,1000,'g',44,0.044,'correcao','preço digitado errado',$3,$4)
     returning id`,
    [A, ingredientA, firstId, memberA],
  );
  assert.ok(correction.rows[0].id);
  const closed = await db.queryAs(
    memberA,
    `update public.ingredient_price_history set valid_to=now()
     where id=$1 returning valid_to`,
    [firstId],
  );
  assert.ok(closed.rows[0].valid_to);
  // Nada além de encerrar a vigência pode mudar; apagar é proibido
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.ingredient_price_history set purchase_price=1 where id=$1`,
      [firstId],
    ),
    /registro_imutavel/,
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `update public.ingredient_price_history
       set valid_to=now() + interval '1 day' where id=$1`,
      [firstId],
    ),
    /registro_imutavel/,
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `delete from public.ingredient_price_history where id=$1`,
      [firstId],
    ),
  );
  // Fonte inválida e vigência invertida são recusadas
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.ingredient_price_history
         (company_id,ingredient_id,purchase_qty,purchase_unit_code,
          purchase_price,unit_cost_base,source)
       values ($1,$2,1000,'g',44,0.044,'palpite')`,
      [A, ingredientA],
    ),
    /check constraint/i,
  );
  await assert.rejects(
    db.queryAs(
      ownerA,
      `insert into public.ingredient_price_history
         (company_id,ingredient_id,purchase_qty,purchase_unit_code,
          purchase_price,unit_cost_base,valid_from,valid_to)
       values ($1,$2,1000,'g',44,0.044,now(),now() - interval '1 hour')`,
      [A, ingredientA],
    ),
    /check constraint/i,
  );
  // Supersedes cruzado (outra empresa) é barrado pela FK composta
  const ingredientB = await db.adminQuery(
    `insert into public.ingredients(company_id,name,base_unit_code)
     values ($1,'Farinha B','g') returning id`,
    [B],
  );
  await assert.rejects(
    db.queryAs(
      ownerB,
      `insert into public.ingredient_price_history
         (company_id,ingredient_id,purchase_qty,purchase_unit_code,
          purchase_price,unit_cost_base,source,supersedes_id)
       values ($1,$2,1000,'g',5,0.005,'correcao',$3)`,
      [B, ingredientB.rows[0].id, firstId],
    ),
    /foreign key/i,
  );
});
