import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database, sealStorefrontScope } from "../lib/db/client";

// Etapa 2, subetapa 2.7 · Frente A (migration 045, achado A1):
// views mascaradas full-shape das 37 tabelas mistas, SELECT
// base de authenticated só nas colunas não sensíveis, helpers
// de capacidade (contatos/valores/viewer/comercial corrigido),
// funções definer de computação/busca e trava de inventário.
// SQL direto sob os papéis reais; PGlite prova a lógica
// sequencial (concorrência é PostgreSQL real, fora da suíte).
// queryAs sem resolveMatrix não passa pela matriz TS: o que se
// mede aqui é o banco, não o scrub de shape da aplicação.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a2222222-2222-4222-8222-222222222222";
const memberA = "a3333333-3333-4333-8333-333333333333";
const viewerA = "a4444444-4444-4444-8444-444444444444";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const HASH = "c".repeat(64);

let db: Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inventory: any;
let customerA: string, supplierA: string, orderManual: string;
let orderLoja: string, variantA: string, versionA: string;
let operationA: string, purchaseA: string, accountA: string;
let productImageA: string, recipeImageA: string;
let proofA: string, referenceA: string, couponA: string;

const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];
const asRows = async (uid: string, sql: string, params?: unknown[]) =>
  (await db.queryAs(uid, sql, params)).rows as any[];
const one = async (uid: string, sql: string, params?: unknown[]) =>
  (await asRows(uid, sql, params))[0];
async function setReleases(patch: string) {
  await db.adminExec(
    `update public.analytics_settings set ${patch}
      where company_id = '${A}'`);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  inventory = await import("../scripts/db-inventory.mjs" as string);
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-a1'),
      ('${B}','Empresa B','empresa-b-a1');
    insert into public.profiles(id,display_name,email) values
      ('${ownerA}','Dona A','dona-a@example.com'),
      ('${adminA}','Admin A','admin-a@example.com'),
      ('${memberA}','Equipe A','equipe-a@example.com'),
      ('${viewerA}','Leitora A','leitora-a@example.com'),
      ('${ownerB}','Dona B','dona-b@example.com');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
           ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
           ('${B}','${ownerB}','owner');
    insert into public.analytics_settings(company_id) values ('${A}');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name,whatsapp,
      logo_storage_path)
    values ('${A}','loja-a-a1',true,'Loja A','5511999998888',
            '${A}/logo.png'),
           ('${B}','loja-b-a1',true,'Loja B',null,null);
  `);
  customerA = (await admin(
    `insert into public.customers(
       company_id,name,legal_name,document,source,birthday_month,
       birthday_day,birthday_year,notes,tags,legacy_id)
     values ($1,'Cliente A','Cliente A LTDA','52998224725','manual',
             5,10,1990,'nota interna',array['vip'],'leg-1')
     returning id`, [A]))[0].id;
  await admin(
    `insert into public.customers(company_id,name,document,source)
     values ($1,'Cliente B','39053344705','manual')`, [B]);
  await admin(
    `insert into public.customer_contacts(
       company_id,customer_id,kind,value,normalized_value,is_primary)
     values ($1,$2,'whatsapp','11999998888','5511999998888',true)`,
    [A, customerA]);
  await admin(
    `insert into public.customer_addresses(
       company_id,customer_id,label,street,number,city,state,is_default)
     values ($1,$2,'Casa','Rua das Flores','10','Recife','PE',true)`,
    [A, customerA]);
  supplierA = (await admin(
    `insert into public.suppliers(
       company_id,name,phone,email,legal_name,document,
       state_registration,address_city,payment_terms,
       min_order_value,delivery_fee)
     values ($1,'Fornecedor A','8133334444','f@example.com',
             'Fornecedor A LTDA','11222333000181','123456','Recife',
             '30 dias',100,15) returning id`, [A]))[0].id;
  await admin(
    `insert into public.supplier_contacts(
       company_id,supplier_id,name,phone,is_primary)
     values ($1,$2,'Contato F','81988887777',true)`, [A, supplierA]);

  const productA = (await admin(
    `insert into public.products(company_id,name,slug,status)
     values ($1,'Brownie A','brownie-a-a1','ativo') returning id`,
    [A]))[0].id;
  variantA = (await admin(
    `insert into public.product_variants(
       company_id,product_id,name,price_override,target_markup_pct)
     values ($1,$2,'Lote 15',82.96,99) returning id`,
    [A, productA]))[0].id;
  const recipeA = (await admin(
    `insert into public.recipes(
       company_id,name,slug,status,current_version_number)
     values ($1,'Brownie','brownie-a1','ativa',1) returning id`,
    [A]))[0].id;
  versionA = (await admin(
    `insert into public.recipe_versions(
       company_id,recipe_id,version_number,status,yield_qty,
       yield_unit_code,packaging_cost,gas_cost,energy_cost,
       water_cost,labor_minutes,labor_rate,markup_pct)
     values ($1,$2,1,'publicada',15,'un',0.69,0.50,0.50,0.10,
             60,19.50,99) returning id`, [A, recipeA]))[0].id;
  productImageA = (await admin(
    `insert into public.product_images(
       company_id,product_id,storage_path,mime_type,size_bytes,
       is_primary)
     values ($1,$2,$3,'image/jpeg',100,true) returning id`,
    [A, productA, `${A}/produtos/foto.jpg`]))[0].id;
  recipeImageA = (await admin(
    `insert into public.recipe_images(
       company_id,recipe_id,storage_path,mime_type,size_bytes,
       is_primary)
     values ($1,$2,$3,'image/jpeg',100,true) returning id`,
    [A, recipeA, `${A}/receitas/foto.jpg`]))[0].id;

  const ingredientA = (await admin(
    `insert into public.ingredients(company_id,name,base_unit_code)
     values ($1,'Chocolate A1','g') returning id`, [A]))[0].id;
  const itemA = (await admin(
    `select id from public.stock_items
      where company_id=$1 and ingredient_id=$2`,
    [A, ingredientA]))[0].id;
  const locationA = (await admin(
    `select id from public.stock_locations
      where company_id=$1 and is_default`, [A]))[0].id;
  const lotA = (await admin(
    `insert into public.stock_lots(
       company_id,stock_item_id,location_id,initial_qty,status,
       acquisition_unit_cost)
     values ($1,$2,$3,100,'ativo',2.5) returning id`,
    [A, itemA, locationA]))[0].id;
  await admin(
    `insert into public.stock_lot_balances(
       company_id,lot_id,stock_item_id,location_id,qty_on_hand,
       qty_reserved) values ($1,$2,$3,$4,100,0)`,
    [A, lotA, itemA, locationA]);
  await admin(
    `insert into public.stock_item_balances(
       company_id,stock_item_id,location_id,qty_on_hand,
       qty_reserved,average_unit_cost,total_value)
     values ($1,$2,$3,100,0,2.5,250)`, [A, itemA, locationA]);
  operationA = (await admin(
    `insert into public.stock_operations(
       company_id,operation_kind,status,idempotency_key,
       payload_hash,reason_notes,occurred_at)
     values ($1,'entrada_manual','postada','a1-operacao-0001',$2,
             'compra inicial',now()) returning id`, [A, HASH]))[0].id;
  await admin(
    `insert into public.stock_movement_lines(
       company_id,operation_id,stock_item_id,lot_id,location_id,
       qty_delta,unit_cost,total_cost,balance_qty_after,
       lot_balance_qty_after,average_cost_before,average_cost_after)
     values ($1,$2,$3,$4,$5,100,2.5,250,100,100,0,2.5)`,
    [A, operationA, itemA, lotA, locationA]);

  const mkOrder = async (origin: string, total: number,
                         num: number) => (await admin(
    `insert into public.sales_orders(
       company_id,customer_id,document_kind,status,origin,
       approval_channel,subtotal_amount,total_amount,order_number,
       order_year,customer_snapshot,notes,idempotency_key,
       payload_hash)
     values ($1,$2,'encomenda','confirmado',$3,$4,$5,$5,$6,2026,
             '{"name":"Cliente A"}'::jsonb,'nota do pedido',
             $7,$8) returning id`,
    [A, customerA, origin, origin === "loja" ? "loja" : null,
     total, num, `a1-pedido-${num}-chave`, HASH]))[0].id;
  orderManual = await mkOrder("pedido_rapido", 200, 8001);
  orderLoja = await mkOrder("loja", 150, 8002);
  for (const oid of [orderManual, orderLoja]) {
    await admin(
      `insert into public.sales_order_items(
         company_id,sales_order_id,item_kind,product_id,
         product_variant_id,name_snapshot,commercial_unit,quantity,
         unit_price,gross_amount,discount_amount,net_amount,
         customization)
       values ($1,$2,'catalogo',$3,$4,'Brownie','un',2,100,200,0,
               200,'sem nozes')`,
      [A, oid, productA, variantA]);
  }
  await admin(
    `insert into public.sales_order_payments(
       company_id,sales_order_id,kind,amount,method,paid_at,
       external_reference,fee_amount,idempotency_key,payload_hash,
       created_by)
     values ($1,$2,'sinal',100,'cartao_credito',now(),'ext-123',3.5,
             'a1-pagamento-0001',$3,$4)`,
    [A, orderManual, HASH, ownerA]);
  await admin(
    `insert into public.sales_order_events(
       company_id,sales_order_id,event_type,reason,summary,
       idempotency_key)
     values ($1,$2,'confirmado','cliente confirmou',
             '{"total":200}'::jsonb,'a1-evento-0001')`,
    [A, orderManual]);
  const att = async (purpose: string, name: string) =>
    (await admin(
      `insert into public.sales_attachments(
         company_id,sales_order_id,purpose,storage_path,
         original_name,mime_type,size_bytes,sha256,uploaded_by)
       values ($1,$2,$3,$4,$5,'application/pdf',100,$6,$7)
       returning id`,
      [A, orderManual, purpose, `${A}/${name}`, name, HASH,
       ownerA]))[0].id;
  proofA = await att("comprovante", "proof.pdf");
  referenceA = await att("referencia", "ref.pdf");

  purchaseA = (await admin(
    `insert into public.purchase_orders(
       company_id,supplier_id,order_number,status,freight_amount,
       subtotal_amount,total_amount,notes)
     values ($1,$2,1,'rascunho',20,250,270,'comprar chocolate')
     returning id`, [A, supplierA]))[0].id;
  await admin(
    `insert into public.purchase_order_items(
       company_id,purchase_order_id,stock_item_id,line_number,
       ordered_qty,purchase_unit_code,package_price,unit_price,
       line_total)
     values ($1,$2,$3,1,100,'g',250,2.5,250)`,
    [A, purchaseA, itemA]);
  accountA = (await admin(
    `insert into public.financial_accounts(
       company_id,name,kind,opening_balance,opening_date,notes)
     values ($1,'Caixa A','caixa',1000,current_date,'nota caixa')
     returning id`, [A]))[0].id;
  couponA = (await admin(
    `insert into public.storefront_coupons(
       company_id,code,coupon_type,value,min_subtotal_amount)
     values ($1,'BEMVINDO10','percentual',10,50) returning id`,
    [A]))[0].id;
});
after(async () => { await db.close(); });

test("catálogo: shape idêntico, barrier/dono, grants fechados",
  async () => {
    const tables = Object.keys(inventory.A1_SENSITIVE_COLUMNS);
    assert.equal(tables.length, 37);
    const pairs = Object.values(inventory.A1_SENSITIVE_COLUMNS)
      .flat().length;
    assert.equal(pairs, 208);
    // Shape da view = shape da base (nome e ordem), gerado.
    const shapes = await admin(
      `select c.relname,
              array_agg(a.attname order by a.attnum) cols
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid
              and a.attnum > 0 and not a.attisdropped
        where n.nspname = 'public'
        group by c.relname`);
    const byName = new Map(shapes.map((r) => [r.relname, r.cols]));
    for (const t of tables) {
      assert.deepEqual(byName.get(`${t}_operational`),
        byName.get(t), `shape ${t}`);
    }
    // Trava de inventário sobre o catálogo real: sem falha A1.
    const inv = await inventory.collectInventory({
      query: (sql: string, params?: unknown[]) =>
        db.adminQuery(sql, params),
    });
    assert.equal(inv.a1.sensitive.length, 208);
    assert.ok(inv.a1.sensitive.every(
      (s: any) => s.col_exists && !s.auth_select));
    assert.equal(inv.a1.views.length, 37);
    assert.ok(inv.a1.views.every(
      (v: any) => v.view_exists && v.security_barrier
        && v.owner === "app_owner"));
    const gate = inventory.evaluateGate(inv);
    assert.deepEqual(
      gate.failures.filter((f: string) => f.includes("A1")), []);
    // A trava reprova resíduo simulado (grant reaberto/view aberta).
    const dirty = structuredClone(inv);
    dirty.a1.sensitive[0].auth_select = true;
    dirty.a1.views[0].security_barrier = false;
    const dirtyGate = inventory.evaluateGate(dirty);
    assert.ok(dirtyGate.failures.some(
      (f: string) => f.includes("coluna sensível A1")));
    assert.ok(dirtyGate.failures.some(
      (f: string) => f.includes("sem security_barrier")));
    // Loja só nas 8 views listadas; anon em nenhuma.
    const lojaViews = await admin(
      `select v from unnest($1::text[]) v
        where has_table_privilege('storefront_server',
                ('public.' || v)::regclass, 'SELECT')
        order by 1`, [inventory.A1_OPERATIONAL_VIEWS]);
    assert.deepEqual(lojaViews.map((r) => r.v), [
      "product_variants_operational",
      "recipe_versions_operational",
      "sales_order_events_operational",
      "sales_order_items_operational",
      "sales_order_payments_operational",
      "sales_orders_operational",
      "stock_item_balances_operational",
      "stock_lots_operational",
    ]);
    const anonViews = await admin(
      `select count(*)::int n from unnest($1::text[]) v
        where has_table_privilege('anon',
                ('public.' || v)::regclass, 'SELECT')`,
      [inventory.A1_OPERATIONAL_VIEWS]);
    assert.equal(anonViews[0].n, 0);
  });

test("base direta: sensível negado p/ todos, não sensível lê",
  async () => {
    for (const uid of [ownerA, adminA, memberA, viewerA]) {
      await assert.rejects(db.queryAs(uid,
        `select document from public.customers where id = $1`,
        [customerA]), /permission denied/);
      await assert.rejects(db.queryAs(uid,
        `select total_amount from public.sales_orders
          where id = $1`, [orderManual]), /permission denied/);
      await assert.rejects(db.queryAs(uid,
        `select average_unit_cost from public.stock_item_balances
          where company_id = $1`, [A]), /permission denied/);
      // Oráculo de WHERE em coluna sensível também fecha.
      await assert.rejects(db.queryAs(uid,
        `select id from public.customers
          where document = '52998224725'`), /permission denied/);
    }
    const r = await one(memberA,
      `select id, status, person_type from public.customers
        where id = $1`, [customerA]);
    assert.equal(r.status, "ativo");
    // Outra empresa não vaza pela base nem pela view.
    assert.equal((await asRows(memberA,
      `select id from public.customers_operational
        where company_id = $1`, [B])).length, 0);
    assert.equal((await asRows(ownerB,
      `select id from public.customers_operational
        where company_id = $1`, [A])).length, 0);
  });

test("view mascarada por papel: member/viewer/admin/owner",
  async () => {
    const cust = (uid: string) => one(uid,
      `select name, document, birthday_year, legacy_id, notes
         from public.customers_operational where id = $1`,
      [customerA]);
    const member = await cust(memberA);
    assert.equal(member.name, "Cliente A"); // contacts: writer lê
    assert.equal(member.document, "***.***.247-**"); // mascarado
    assert.equal(member.birthday_year, null); // personal
    assert.equal(member.legacy_id, null); // admin-only (migração)
    assert.equal(member.notes, "nota interna");
    const viewer = await cust(viewerA);
    assert.equal(viewer.name, null); // sem contatos/nomes
    assert.equal(viewer.document, "***.***.247-**"); // só máscara
    assert.equal(viewer.birthday_year, null);
    assert.equal(viewer.notes, null);
    for (const uid of [ownerA, adminA]) {
      const r = await cust(uid);
      assert.equal(r.document, "52998224725"); // personal integral
      assert.equal(r.birthday_year, 1990);
      assert.equal(r.legacy_id, "leg-1"); // admin lê (migração)
    }
    // Contato/endereço: member lê, viewer NULL.
    const contact = (uid: string) => one(uid,
      `select value from public.customer_contacts_operational
        where company_id = $1`, [A]);
    assert.equal((await contact(memberA)).value, "11999998888");
    assert.equal((await contact(viewerA)).value, null);
    // Fornecedor: documento mascarado p/ member, integral admin;
    // termos de pagamento são order (member lê, viewer não).
    const sup = (uid: string) => one(uid,
      `select document, phone, payment_terms, state_registration
         from public.suppliers_operational where id = $1`,
      [supplierA]);
    const supMember = await sup(memberA);
    assert.equal(supMember.document, "**.***.***/0001-**");
    assert.equal(supMember.phone, "8133334444");
    assert.equal(supMember.payment_terms, "30 dias");
    assert.equal(supMember.state_registration, null);
    assert.equal((await sup(adminA)).document, "11222333000181");
    assert.equal((await sup(viewerA)).phone, null);
    assert.equal((await sup(viewerA)).payment_terms, null);
  });

test("valores/custos/financeiro/admin/never na view",
  async () => {
    const order = (uid: string) => one(uid,
      `select total_amount, notes, customer_snapshot,
              idempotency_key
         from public.sales_orders_operational where id = $1`,
      [orderManual]);
    const member = await order(memberA);
    assert.equal(Number(member.total_amount), 200); // order: member
    assert.equal(member.notes, "nota do pedido");
    assert.equal(member.customer_snapshot.name, "Cliente A");
    assert.ok(member.idempotency_key); // order: replay do writer
    const viewer = await order(viewerA);
    assert.equal(viewer.total_amount, null);
    assert.equal(viewer.notes, null);
    assert.equal(viewer.customer_snapshot, null);
    assert.equal(viewer.idempotency_key, null);
    assert.ok((await order(ownerA)).idempotency_key);
    // Pagamento: amount é order, fee é financial.
    const pay = (uid: string) => one(uid,
      `select amount, fee_amount, external_reference
         from public.sales_order_payments_operational
        where company_id = $1`, [A]);
    assert.equal(Number((await pay(memberA)).amount), 100);
    assert.equal((await pay(memberA)).fee_amount, null);
    assert.equal(Number((await pay(adminA)).fee_amount), 3.5);
    assert.equal((await pay(viewerA)).amount, null);
    // Custos: saldo, ficha e variante mascarados p/ member.
    const bal = (uid: string) => one(uid,
      `select qty_on_hand, average_unit_cost, total_value
         from public.stock_item_balances_operational
        where company_id = $1`, [A]);
    assert.equal(Number((await bal(memberA)).qty_on_hand), 100);
    assert.equal((await bal(memberA)).average_unit_cost, null);
    assert.equal(Number((await bal(adminA)).average_unit_cost), 2.5);
    const ver = (uid: string) => one(uid,
      `select markup_pct, packaging_cost, labor_rate, yield_qty
         from public.recipe_versions_operational where id = $1`,
      [versionA]);
    assert.equal((await ver(memberA)).markup_pct, null);
    assert.equal(Number((await ver(adminA)).markup_pct), 99);
    const variant = (uid: string) => one(uid,
      `select price_override, target_markup_pct
         from public.product_variants_operational where id = $1`,
      [variantA]);
    assert.equal(Number((await variant(memberA)).price_override),
      82.96); // order
    assert.equal((await variant(memberA)).target_markup_pct, null);
    // Financeiro e admin: conta e storage_path.
    const acc = (uid: string) => one(uid,
      `select opening_balance, notes
         from public.financial_accounts_operational where id = $1`,
      [accountA]);
    assert.equal((await acc(memberA)).opening_balance, null);
    assert.equal((await acc(memberA)).notes, "nota caixa"); // order
    assert.equal(Number((await acc(adminA)).opening_balance), 1000);
    const img = (uid: string) => one(uid,
      `select storage_path from public.product_images_operational
        where id = $1`, [productImageA]);
    assert.equal((await img(memberA)).storage_path, null);
    assert.match((await img(adminA)).storage_path, /foto\.jpg$/);
    // Exceção writer-ou-loja: viewer 0 linhas no cupom.
    assert.equal((await asRows(viewerA,
      `select id from public.storefront_coupons_operational
        where company_id = $1`, [A])).length, 0);
    const coupon = await one(memberA,
      `select code, value from public.storefront_coupons_operational
        where id = $1`, [couponA]);
    assert.equal(coupon.code, "BEMVINDO10");
  });

test("liberações: member+financeira lê custo, comercial não",
  async () => {
    await setReleases("member_financial = true");
    try {
      const bal = await one(memberA,
        `select average_unit_cost
           from public.stock_item_balances_operational
          where company_id = $1`, [A]);
      assert.equal(Number(bal.average_unit_cost), 2.5);
      const caps = await one(memberA,
        `select app.can_read_financial($1) fin,
                app.can_read_costs($1) costs,
                app.can_read_commercial($1) commercial,
                app.can_read_personal($1) personal`, [A]);
      assert.equal(caps.fin, true);
      assert.equal(caps.costs, true);
      // 045: liberação financeira NÃO libera comercial (matriz TS).
      assert.equal(caps.commercial, false);
      assert.equal(caps.personal, false);
      const cust = await one(memberA,
        `select document from public.customers_operational
          where id = $1`, [customerA]);
      assert.equal(cust.document, "***.***.247-**");
    } finally {
      await setReleases("member_financial = false");
    }
    await setReleases("member_commercial = true");
    try {
      const caps = await one(memberA,
        `select app.can_read_commercial($1) commercial`, [A]);
      assert.equal(caps.commercial, true);
    } finally {
      await setReleases("member_commercial = false");
    }
  });

test("viewer_operational desligado: viewer sem linhas",
  async () => {
    assert.equal((await asRows(viewerA,
      `select id from public.customers_operational
        where company_id = $1`, [A])).length, 1);
    await setReleases("viewer_operational = false");
    try {
      assert.equal((await asRows(viewerA,
        `select id from public.customers_operational
          where company_id = $1`, [A])).length, 0);
      assert.equal((await asRows(viewerA,
        `select id from public.sales_orders_operational
          where company_id = $1`, [A])).length, 0);
      // Writer não é afetado pela liberação do viewer.
      assert.equal((await asRows(memberA,
        `select id from public.customers_operational
          where company_id = $1`, [A])).length, 1);
    } finally {
      await setReleases("viewer_operational = true");
    }
  });

test("loja: escopo origin='loja', sem custo/documento", async () => {
    await db.asStorefrontServer(
      sealStorefrontScope(A, "loja-a-a1"), async (tx) => {
        const orders = (await tx.query(
          `select id, total_amount, notes
             from public.sales_orders_operational
            where company_id = $1 order by order_number`,
          [A])).rows as any[];
        // Só o pedido da loja; o manual não aparece.
        assert.deepEqual(orders.map((r) => r.id), [orderLoja]);
        assert.equal(Number(orders[0].total_amount), 150);
        const items = (await tx.query(
          `select sales_order_id, unit_price, customization
             from public.sales_order_items_operational
            where company_id = $1`, [A])).rows as any[];
        assert.deepEqual(items.map((r) => r.sales_order_id),
          [orderLoja]);
        assert.equal(Number(items[0].unit_price), 100);
        const variant = (await tx.query(
          `select price_override, target_markup_pct
             from public.product_variants_operational
            where id = $1`, [variantA])).rows[0] as any;
        assert.equal(Number(variant.price_override), 82.96);
        assert.equal(variant.target_markup_pct, null); // costs
        const bal = (await tx.query(
          `select qty_on_hand, average_unit_cost
             from public.stock_item_balances_operational
            where company_id = $1`, [A])).rows[0] as any;
        assert.equal(Number(bal.qty_on_hand), 100);
        assert.equal(bal.average_unit_cost, null);
        const ver = (await tx.query(
          `select markup_pct, yield_qty
             from public.recipe_versions_operational
            where id = $1`, [versionA])).rows[0] as any;
        assert.equal(ver.markup_pct, null);
        // Outra empresa: 0 linhas mesmo pedindo direto.
        const other = (await tx.query(
          `select id from public.sales_orders_operational
            where company_id = $1`, [B])).rows;
        assert.equal(other.length, 0);
        // Views não listadas: permission denied.
        await tx.query(`savepoint a1_loja`);
        await assert.rejects(tx.query(
          `select id from public.customers_operational
            where company_id = $1`, [A]), /permission denied/);
        await tx.query(`rollback to savepoint a1_loja`);
        await tx.query(`savepoint a1_loja2`);
        await assert.rejects(tx.query(
          `select id from public.storefront_coupons_operational
            where company_id = $1`, [A]), /permission denied/);
        await tx.query(`rollback to savepoint a1_loja2`);
      });
  });

test("anon negado em view e base do conjunto", async () => {
    await db.asAnon(async (tx) => {
      for (const sql of [
        `select id from public.customers_operational limit 1`,
        `select id from public.sales_orders_operational limit 1`,
        `select id from public.customers limit 1`,
        `select app.mask_document('52998224725')`,
      ]) {
        await tx.query(`savepoint a1_anon`);
        await assert.rejects(tx.query(sql), /permission denied/);
        await tx.query(`rollback to savepoint a1_anon`);
      }
    });
  });

test("escrita member continua: insert/update returning id",
  async () => {
    const created = await one(memberA,
      `insert into public.customers(company_id,name,document,source)
       values ($1,'Cliente Novo','39053344705','manual')
       returning id`, [A]);
    assert.ok(created.id);
    const updated = await one(memberA,
      `update public.customers set notes = 'atualizado'
        where id = $1 returning id`, [created.id]);
    assert.equal(updated.id, created.id);
    // RETURNING sensível fecha (sem SELECT na coluna).
    await assert.rejects(db.queryAs(memberA,
      `update public.customers set notes = 'x'
        where id = $1 returning document`, [created.id]),
      /permission denied/);
    // Viewer não escreve (restritivas existentes).
    await assert.rejects(db.queryAs(viewerA,
      `insert into public.customers(company_id,name,source)
       values ($1,'Cliente Viewer','manual') returning id`, [A]),
      /permission denied|row-level security/);
    await admin(`delete from public.customers where id = $1`,
      [created.id]);
  });

test("funções definer: computação, busca e storage_path",
  async () => {
    // Custo direto: 0,69+0,50+0,50 + 60/60×19,50 = 21,19.
    const cost = await one(memberA,
      `select app.production_batch_direct_cost($1,$2) v`,
      [A, versionA]);
    assert.equal(Number(cost.v), 21.19);
    await assert.rejects(db.queryAs(viewerA,
      `select app.production_batch_direct_cost($1,$2)`,
      [A, versionA]), /sem_acesso_a_empresa/);
    await assert.rejects(db.queryAs(ownerB,
      `select app.production_batch_direct_cost($1,$2)`,
      [A, versionA]), /sem_acesso_a_empresa/);
    // Preços do pedido de compra p/ writer; viewer negado.
    const prices = await asRows(memberA,
      `select package_price, unit_price, line_total
         from app.purchase_order_item_prices($1,$2)`,
      [A, purchaseA]);
    assert.equal(prices.length, 1);
    assert.equal(Number(prices[0].line_total), 250);
    await assert.rejects(db.queryAs(viewerA,
      `select * from app.purchase_order_item_prices($1,$2)`,
      [A, purchaseA]), /sem_acesso_a_empresa/);
    // Custo total do movimento: writer e loja; viewer não.
    const total = await one(memberA,
      `select app.stock_movement_total_cost($1,$2) v`,
      [A, operationA]);
    assert.equal(Number(total.v), 250);
    await db.asStorefrontServer(
      sealStorefrontScope(A, "loja-a-a1"), async (tx) => {
        const r = (await tx.query(
          `select app.stock_movement_total_cost($1,$2) v`,
          [A, operationA])).rows[0] as any;
        assert.equal(Number(r.v), 250);
        await tx.query(`savepoint a1_fn`);
        await assert.rejects(tx.query(
          `select app.stock_movement_total_cost($1,$2)`,
          [B, operationA]), /sem_acesso_a_empresa/);
        await tx.query(`rollback to savepoint a1_fn`);
        // Demais funções: loja sem EXECUTE.
        await tx.query(`savepoint a1_fn2`);
        await assert.rejects(tx.query(
          `select app.find_customers_by_document($1,'52998224725')`,
          [A]), /permission denied/);
        await tx.query(`rollback to savepoint a1_fn2`);
      });
    await assert.rejects(db.queryAs(viewerA,
      `select app.stock_movement_total_cost($1,$2)`,
      [A, operationA]), /sem_acesso_a_empresa/);
    // Busca por documento: máscara, aceita formatado.
    const found = await asRows(memberA,
      `select id, name, status, document_masked
         from app.find_customers_by_document($1,'529.982.247-25')`,
      [A]);
    assert.equal(found.length, 1);
    assert.equal(found[0].id, customerA);
    assert.equal(found[0].document_masked, "***.***.247-**");
    const foundSup = await asRows(memberA,
      `select id, status, document_masked
         from app.find_suppliers_by_document($1,'11222333000181')`,
      [A]);
    assert.equal(foundSup.length, 1);
    assert.equal(foundSup[0].status, "ativo");
    assert.equal(foundSup[0].document_masked,
      "**.***.***/0001-**");
    await assert.rejects(db.queryAs(viewerA,
      `select * from app.find_customers_by_document($1,'52998224725')`,
      [A]), /sem_acesso_a_empresa/);
    // storage_path de imagem: writer e viewer operacional sim
    // (serve a imagem sem expor no shape), tipo inválido não.
    const imgPath = await one(memberA,
      `select app.image_storage_path($1,'product',$2) v`,
      [A, productImageA]);
    assert.match(imgPath.v, /foto\.jpg$/);
    const recipePath = await one(memberA,
      `select app.image_storage_path($1,'recipe',$2) v`,
      [A, recipeImageA]);
    assert.match(recipePath.v, /foto\.jpg$/);
    const viewerPath = await one(viewerA,
      `select app.image_storage_path($1,'product',$2) v`,
      [A, productImageA]);
    assert.match(viewerPath.v, /foto\.jpg$/);
    await assert.rejects(db.queryAs(memberA,
      `select app.image_storage_path($1,'outro',$2)`,
      [A, productImageA]), /tipo_invalido/);
    // Anexo: referência é do writer; comprovante é financeiro.
    const ref = await one(memberA,
      `select app.sales_attachment_storage_path($1,$2) v`,
      [A, referenceA]);
    assert.match(ref.v, /ref\.pdf$/);
    await assert.rejects(db.queryAs(memberA,
      `select app.sales_attachment_storage_path($1,$2)`,
      [A, proofA]), /sem_acesso_a_empresa/);
    const proofAdmin = await one(adminA,
      `select app.sales_attachment_storage_path($1,$2) v`,
      [A, proofA]);
    assert.match(proofAdmin.v, /proof\.pdf$/);
    await assert.rejects(db.queryAs(viewerA,
      `select app.sales_attachment_storage_path($1,$2)`,
      [A, referenceA]), /sem_acesso_a_empresa/);
    await setReleases("member_financial = true");
    try {
      const proofMember = await one(memberA,
        `select app.sales_attachment_storage_path($1,$2) v`,
        [A, proofA]);
      assert.match(proofMember.v, /proof\.pdf$/);
    } finally {
      await setReleases("member_financial = false");
    }
  });

test("helpers e máscara: capacidades por ator", async () => {
    const caps = async (uid: string) => one(uid,
      `select app.can_read_contacts($1) contacts,
              app.can_read_order_values($1) order_values,
              app.viewer_operational_allowed($1) viewer_op,
              app.mask_document('52998224725') cpf,
              app.mask_document('11222333000181') cnpj,
              app.mask_document('123') generic,
              app.mask_document(null) empty`, [A]);
    const member = await caps(memberA);
    assert.equal(member.contacts, true);
    assert.equal(member.order_values, true);
    assert.equal(member.cpf, "***.***.247-**");
    assert.equal(member.cnpj, "**.***.***/0001-**");
    assert.equal(member.generic, "***");
    assert.equal(member.empty, null);
    const viewer = await caps(viewerA);
    assert.equal(viewer.contacts, false);
    assert.equal(viewer.order_values, false);
    assert.equal(viewer.viewer_op, true);
    const other = await one(ownerB,
      `select app.can_read_contacts($1) contacts,
              app.can_read_order_values($1) order_values`, [A]);
    assert.equal(other.contacts, false);
    assert.equal(other.order_values, false);
  });
