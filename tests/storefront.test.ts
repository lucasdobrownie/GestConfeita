import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database } from "../lib/db/client";
import {
  deleteStorefrontZone, getStorefrontAdmin,
  saveStorefrontAddonGroup, saveStorefrontAddonOption,
  saveStorefrontException, saveStorefrontHour,
  saveStorefrontProductPublication, saveStorefrontSettings,
  saveStorefrontVariantPublication, saveStorefrontZone,
  setStorefrontProductAddonGroups,
} from "../lib/repositories/storefront";
import {
  getPublicCatalog, getPublicProduct, getPublicProductImage,
} from "../lib/repositories/storefront-public";

// Fase 9, etapa 1 — base da loja, publicação e catálogo somente
// leitura (plano §2.1/§2.2/§2.6/§3.1/§3.2, etapa 1/critérios).
// IDs fixos e dados rotulados de teste, nunca dados reais.

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const adminA = "a4444444-4444-4444-8444-444444444444";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const admin = { userId: adminA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
const PIX_KEY = "chave-pix-secreta-teste-9876";

let db: Database;
const ids: Record<string, string> = {};
const code = (e: any) => e?.code;
const issuesOf = (e: any) =>
  (e?.details?.issues ?? []).map((i: any) => i.code);

async function insertOne(sql: string, params: unknown[]) {
  return ((await db.adminQuery(sql, params)).rows[0] as any).id;
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-loja'),
      ('${B}','Empresa B','empresa-b-loja');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${adminA}','admin'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
  `);
  ids.cat = await insertOne(
    `insert into public.categories(company_id,scope,name,slug)
     values ($1,'produto','Bolos','bolos') returning id`, [A]);
  ids.catInactive = await insertOne(
    `insert into public.categories(
       company_id,scope,name,slug,is_active)
     values ($1,'produto','Antigos','antigos',false) returning id`,
    [A]);
  ids.flavor = await insertOne(
    `insert into public.flavors(company_id,name)
     values ($1,'Chocolate') returning id`, [A]);
  ids.flavorInactive = await insertOne(
    `insert into public.flavors(company_id,name,is_active)
     values ($1,'Morango',false) returning id`, [A]);

  const product = async (key: string, name: string, slug: string,
    status: string, type: string, extra = "") => {
    ids[key] = await insertOne(
      `insert into public.products(
         company_id,category_id,name,slug,status,product_type ${extra})
       values ($1,$2,$3,$4,$5,$6) returning id`,
      [A, ids.cat, name, slug, status, type]);
  };
  await product("p1", "Bolo de teste", "bolo-teste", "ativo",
    "produzido");
  await db.adminQuery(
    `update public.products set lead_time_hours=48 where id=$1`,
    [ids.p1]);
  await product("p2", "Rascunho de teste", "rascunho-teste",
    "rascunho", "produzido");
  ids.p3 = await insertOne(
    `insert into public.products(
       company_id,category_id,name,slug,status,lead_time_hours)
     values ($1,$2,'Categoria inativa','categoria-inativa',
             'ativo',24) returning id`, [A, ids.catInactive]);
  await product("p4", "Revenda de teste", "revenda-teste", "ativo",
    "revenda");
  await product("p5", "Produzido sem estoque", "produzido-sem-estoque",
    "ativo", "produzido");
  await db.adminQuery(
    `update public.products set prep_minutes=60 where id=$1`,
    [ids.p5]);
  await product("p6", "Sem ficha nem tempo", "sem-ficha-nem-tempo",
    "ativo", "produzido");
  ids.p7 = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,is_visible_in_store)
     values ($1,'Intenção antiga','intencao-antiga','ativo',true)
     returning id`, [A]);
  ids.p8 = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,is_visible_in_store)
     values ($1,'Intenção rascunho','intencao-rascunho',
             'rascunho',true) returning id`, [A]);

  const variant = async (key: string, productId: string,
    name: string, price: number | null, flavorId: string | null,
    isActive = true) => {
    ids[key] = await insertOne(
      `insert into public.product_variants(
         company_id,product_id,name,price_override,flavor_id,is_active)
       values ($1,$2,$3,$4,$5,$6) returning id`,
      [A, productId, name, price, flavorId, isActive]);
  };
  await variant("v1", ids.p1, "Grande", 40, ids.flavor);
  await variant("v2", ids.p1, "Sem preço", 0, null);
  await variant("v3", ids.p1, "Inativa", 10, null, false);
  await variant("v4", ids.p1, "Sabor inativo", 10,
    ids.flavorInactive);
  await variant("vP2", ids.p2, "Padrão", 10, null);
  await variant("vP3", ids.p3, "Padrão", 10, null);
  await variant("vP4", ids.p4, "Unidade", 15, null);
  await variant("vP5", ids.p5, "Unidade", 20, null);
  await variant("vP6", ids.p6, "Unidade", 30, null);

  // Estoque da revenda: 3 unidades no local padrão (últimas).
  const location = await insertOne(
    `select id from public.stock_locations
      where company_id=$1 and is_default`, [A]);
  ids.location = location;
  const stockItem = await insertOne(
    `select id from public.stock_items
      where company_id=$1 and product_variant_id=$2`, [A, ids.vP4]);
  ids.lot = await insertOne(
    `insert into public.stock_lots(
       company_id,stock_item_id,location_id,lot_code,initial_qty,
       acquisition_unit_cost,status)
     values ($1,$2,$3,'LOTE-TESTE',3,7.50,'ativo') returning id`,
    [A, stockItem, location]);
  await db.adminQuery(
    `insert into public.stock_lot_balances(
       company_id,lot_id,stock_item_id,location_id,
       qty_on_hand,qty_reserved)
     values ($1,$2,$3,$4,3,0)`, [A, ids.lot, stockItem, location]);

  ids.imgP1 = await insertOne(
    `insert into public.product_images(
       company_id,product_id,storage_path,mime_type,size_bytes,
       is_primary)
     values ($1,$2,$3,'image/jpeg',100,true) returning id`,
    [A, ids.p1, `${A}/produtos/${ids.p1}/foto-teste.jpg`]);
  ids.imgP2 = await insertOne(
    `insert into public.product_images(
       company_id,product_id,storage_path,mime_type,size_bytes)
     values ($1,$2,$3,'image/jpeg',100) returning id`,
    [A, ids.p2, `${A}/produtos/${ids.p2}/foto-teste.jpg`]);

  // Empresa B: produto próprio para isolamento.
  ids.pB = await insertOne(
    `insert into public.products(
       company_id,name,slug,status,lead_time_hours)
     values ($1,'Produto B','produto-b','ativo',24) returning id`,
    [B]);
  ids.vB = await insertOne(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Padrão',99) returning id`, [B, ids.pB]);
});
after(async () => { await db.close(); });

test("loja nasce desligada/invisível; is_visible vira só intenção",
  async () => {
    const admin0 = await getStorefrontAdmin(db, owner);
    assert.equal(admin0.settings, null);
    assert.equal(admin0.summary.storeEnabled, false);
    assert.ok(admin0.pendencias.some(
      (p: any) => p.code === "sem_configuracao"));
    await assert.rejects(getPublicCatalog(db, "loja-a"),
      (e: any) => code(e) === "loja_nao_encontrada");

    // Reexecutar a 029 (idempotente) faz o backfill da intenção.
    const migration = readFileSync(
      "supabase/migrations/029_storefront_base.sql", "utf8");
    await db.adminExec(migration);
    const rows = (await db.adminQuery(
      `select product_id, is_published, legacy_intent
         from public.storefront_products where company_id=$1`,
      [A])).rows as any[];
    const legacy = rows.find((r) => r.product_id === ids.p7);
    assert.equal(legacy.legacy_intent, true);
    assert.equal(legacy.is_published, false);
    assert.equal(rows.some((r) => r.product_id === ids.p8), false);
    // Intenção não publica: catálogo continua inexistente.
    await assert.rejects(getPublicCatalog(db, "intencao-antiga"),
      (e: any) => code(e) === "loja_nao_encontrada");
  });

test("slug reservado/duplicado, contraste e entrada estrita",
  async () => {
    await assert.rejects(saveStorefrontSettings(db, owner,
      { slug: "api", displayName: "Loja A" }),
      (e: any) => code(e) === "slug_reservado");
    await assert.rejects(saveStorefrontSettings(db, owner,
      { slug: "loja-a", displayName: "Loja A",
        primaryColor: "#ffffff", backgroundColor: "#fff8ef" }),
      (e: any) => code(e) === "contraste_insuficiente");
    await assert.rejects(saveStorefrontSettings(db, owner,
      { slug: "loja-a", companyId: B } as any),
      (e: any) => code(e) === "dados_invalidos");
    const created = await saveStorefrontSettings(db, owner, {
      slug: "loja-a", displayName: "Loja A de teste",
      description: "Catálogo de teste",
      whatsapp: "+55 (81) 99999-0000", instagram: "@loja.a.teste",
      pickupAddress: "Rua de Teste, 100",
      pixKey: PIX_KEY, pixKeyType: "aleatoria",
      pixReceiverName: "Loja A Teste",
      maxPayOnDeliveryAmount: 100,
    });
    assert.equal(created.settings!.isEnabled, false);
    assert.equal(created.settings!.whatsapp, "5581999990000");
    assert.equal(created.settings!.instagram, "loja.a.teste");
    assert.equal(created.settings!.pix.key, PIX_KEY);
    // Desligada: invisível mesmo configurada.
    await assert.rejects(getPublicCatalog(db, "loja-a"),
      (e: any) => code(e) === "loja_nao_encontrada");
    // Slug duplicado em outra empresa é recusado.
    await assert.rejects(saveStorefrontSettings(db, ctxB,
      { slug: "loja-a", displayName: "Loja B" }),
      (e: any) => code(e) === "slug_em_uso");
    // Ligar sem nome/endereço de retirada é recusado.
    await assert.rejects(saveStorefrontSettings(db, ctxB, {
      slug: "loja-b", isEnabled: true }),
      (e: any) => code(e) === "loja_sem_nome");
    const enabled = await saveStorefrontSettings(db, admin,
      { isEnabled: true });
    assert.equal(enabled.settings!.isEnabled, true);
    const empty = await getPublicCatalog(db, "loja-a");
    assert.deepEqual(empty.products, []);
  });

test("publicação confere pré-requisitos um a um", async () => {
  // Variação antes do produto publicado.
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.v1, { isPublished: true,
      saleMode: "sob_encomenda" }),
    (e: any) => code(e) === "publicacao_com_pendencia"
      && issuesOf(e).includes("produto_nao_publicado"));
  await saveStorefrontProductPublication(db, owner, ids.p1,
    { isPublished: true, isFeatured: true, minQty: 1, maxQty: 10 });
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.v2, { isPublished: true }),
    (e: any) => issuesOf(e).includes("preco_ausente"));
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.v3, { isPublished: true }),
    (e: any) => issuesOf(e).includes("variacao_inativa"));
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.v4, { isPublished: true }),
    (e: any) => issuesOf(e).includes("sabor_inativo"));
  await assert.rejects(saveStorefrontProductPublication(
    db, owner, ids.p2, { isPublished: true }),
    (e: any) => issuesOf(e).includes("produto_nao_ativo"));
  await assert.rejects(saveStorefrontProductPublication(
    db, owner, ids.p3, { isPublished: true }),
    (e: any) => issuesOf(e).includes("categoria_inativa"));
  // Pronta entrega sem controle de saldo.
  await saveStorefrontProductPublication(db, owner, ids.p5,
    { isPublished: true });
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.vP5, { isPublished: true,
      saleMode: "pronta_entrega" }),
    (e: any) => issuesOf(e).includes("estoque_nao_controlado"));
  // Sob encomenda sem ficha nem tempo.
  await saveStorefrontProductPublication(db, owner, ids.p6,
    { isPublished: true });
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.vP6, { isPublished: true,
      saleMode: "sob_encomenda" }),
    (e: any) => issuesOf(e).includes("sem_ficha_nem_tempo"));
  // Caminhos válidos: sob encomenda com antecedência e pronta
  // entrega com estoque controlado.
  await saveStorefrontVariantPublication(db, owner, ids.v1,
    { isPublished: true, saleMode: "sob_encomenda" });
  await saveStorefrontProductPublication(db, owner, ids.p4,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, ids.vP4,
    { isPublished: true, saleMode: "pronta_entrega" });
  // Teto da variação abaixo do mínimo do produto não publica.
  await saveStorefrontProductPublication(db, owner, ids.p4,
    { isPublished: true, minQty: 5 });
  await assert.rejects(saveStorefrontVariantPublication(
    db, owner, ids.vP4, { isPublished: true,
      saleMode: "pronta_entrega", maxQty: 3 }),
    (e: any) => issuesOf(e).includes("quantidade_incompativel"));
  await saveStorefrontProductPublication(db, owner, ids.p4,
    { isPublished: true, minQty: 1 });
});

test("adicionais com preço próprio, vínculo e mínimo/máximo",
  async () => {
    await assert.rejects(saveStorefrontAddonGroup(db, owner,
      { name: "Inválido", minChoices: 2, maxChoices: 1 }),
      (e: any) => code(e) === "adicional_invalido");
    const group = await saveStorefrontAddonGroup(db, owner,
      { name: "Extras", minChoices: 1, maxChoices: 2 });
    ids.group = group.id;
    await saveStorefrontAddonOption(db, owner, group.id,
      { name: "Embalagem de presente", price: 5,
        linkedVariantId: ids.vP4 });
    await saveStorefrontAddonOption(db, owner, group.id,
      { name: "Cartão", price: 0 });
    // Vínculo com variação de outra empresa é recusado.
    await assert.rejects(saveStorefrontAddonOption(
      db, owner, group.id,
      { name: "Cruzado", price: 1, linkedVariantId: ids.vB }),
      (e: any) => code(e) === "vinculo_invalido");
    // Grupo insatisfazível (mínimo 2, uma opção): pendência
    // interna e fora da vitrine.
    const group2 = await saveStorefrontAddonGroup(db, owner,
      { name: "Incompleto", minChoices: 2, maxChoices: 2 });
    await saveStorefrontAddonOption(db, owner, group2.id,
      { name: "Única", price: 1 });
    await setStorefrontProductAddonGroups(db, owner, ids.p1,
      { groupIds: [group.id, group2.id] });
    const adminView = await getStorefrontAdmin(db, owner);
    assert.ok(adminView.pendencias.some(
      (p: any) => p.code === "adicional_sem_opcoes"));
  });

test("catálogo público: só publicado/válido, sem dado sensível",
  async () => {
    const catalog = await getPublicCatalog(db, "loja-a");
    assert.equal(catalog.store.displayName, "Loja A de teste");
    assert.deepEqual(catalog.products.map((p: any) => p.slug),
      ["bolo-teste", "revenda-teste"]);
    const bolo = catalog.products[0];
    assert.equal(bolo.variants.length, 1);
    assert.equal(bolo.variants[0].price, 40);
    assert.equal(bolo.variants[0].availabilityStatus,
      "sob_encomenda_a_confirmar");
    assert.equal(bolo.variants[0].leadTimeHours, 48);
    assert.equal(bolo.images.length, 1);
    assert.equal(bolo.addonGroups.length, 1);
    assert.equal(bolo.addonGroups[0].name, "Extras");
    assert.deepEqual(bolo.addonGroups[0].options
      .map((o: any) => [o.name, o.price]),
      [["Cartão", 0], ["Embalagem de presente", 5]]);
    const revenda = catalog.products[1];
    assert.equal(revenda.variants[0].availabilityStatus,
      "ultimas_unidades");
    assert.equal(revenda.images.length, 0);
    const json = JSON.stringify(catalog);
    for (const forbidden of [PIX_KEY, "pix", "custo", "margem",
      "availableQty", "qty_on_hand", "qty_reserved",
      "storage_path", "company_id", "customer"])
      assert.equal(json.toLowerCase().includes(
        forbidden.toLowerCase()), false,
        `catálogo vazou ${forbidden}`);
    // Busca/categoria e query estrita.
    const found = await getPublicCatalog(db, "loja-a",
      { q: "revenda" });
    assert.deepEqual(found.products.map((p: any) => p.slug),
      ["revenda-teste"]);
    const byCategory = await getPublicCatalog(db, "loja-a",
      { categoria: "bolos" });
    assert.equal(byCategory.products.length, 2);
    await assert.rejects(getPublicCatalog(db, "loja-a",
      { price: 0.01 } as any),
      (e: any) => code(e) === "dados_invalidos");
    const detail = await getPublicProduct(
      db, "loja-a", "bolo-teste");
    assert.equal(detail.product.title, "Bolo de teste");
    await assert.rejects(getPublicProduct(
      db, "loja-a", "rascunho-teste"),
      (e: any) => code(e) === "produto_nao_encontrado");
    // Foto publicada ok; foto de não publicado é negada.
    const img = await getPublicProductImage(db, "loja-a", ids.imgP1);
    assert.equal(img.mimeType, "image/jpeg");
    await assert.rejects(getPublicProductImage(
      db, "loja-a", ids.imgP2),
      (e: any) => code(e) === "foto_nao_encontrada");
  });

test("horários, exceções e zonas com sobreposição recusada",
  async () => {
    await saveStorefrontHour(db, owner, { weekday: 1,
      opensAt: "09:00", closesAt: "18:00",
      allowsPickup: true, allowsDelivery: true });
    await assert.rejects(saveStorefrontHour(db, owner,
      { weekday: 1, opensAt: "17:00", closesAt: "20:00",
        allowsPickup: true, allowsDelivery: false }),
      (e: any) => code(e) === "horario_sobreposto");
    await assert.rejects(saveStorefrontHour(db, owner,
      { weekday: 2, opensAt: "18:00", closesAt: "09:00" }),
      (e: any) => code(e) === "horario_invalido");
    // Mesmo horário, atendimentos diferentes: permitido.
    await saveStorefrontHour(db, owner, { weekday: 2,
      opensAt: "09:00", closesAt: "12:00",
      allowsPickup: true, allowsDelivery: false });
    await saveStorefrontHour(db, owner, { weekday: 2,
      opensAt: "10:00", closesAt: "13:00",
      allowsPickup: false, allowsDelivery: true });
    await saveStorefrontException(db, owner, {
      exceptionDate: "2099-12-25", kind: "fechado",
      publicMessage: "Feriado", internalReason: "motivo interno" });
    await assert.rejects(saveStorefrontException(db, owner, {
      exceptionDate: "2099-12-25", kind: "fechado" }),
      (e: any) => code(e) === "registro_duplicado");

    const zone = await saveStorefrontZone(db, owner, {
      name: "Centro", neighborhoods: ["São José"],
      deliveryFee: 10, minOrderAmount: 30,
      freeShippingFrom: 100 });
    await assert.rejects(saveStorefrontZone(db, owner, {
      name: "Outra", neighborhoods: ["sao jose"],
      deliveryFee: 5 }),
      (e: any) => code(e) === "zona_sobreposta");
    await saveStorefrontZone(db, owner, {
      name: "CEP norte",
      cepRanges: [{ start: "50000000", end: "50099999" }],
      deliveryFee: 12 });
    await assert.rejects(saveStorefrontZone(db, owner, {
      name: "CEP cruzado",
      cepRanges: [{ start: "50050000", end: "50100000" }],
      deliveryFee: 5 }),
      (e: any) => code(e) === "zona_sobreposta");
    await assert.rejects(saveStorefrontZone(db, owner, {
      name: "Sem cobertura", deliveryFee: 5 }),
      (e: any) => code(e) === "zona_sem_cobertura");
    await deleteStorefrontZone(db, owner, zone.id);
    // Excluída libera o bairro para nova zona.
    await saveStorefrontZone(db, owner, {
      name: "Centro novo", neighborhoods: ["São José"],
      deliveryFee: 9 });

    const catalog = await getPublicCatalog(db, "loja-a");
    assert.equal(catalog.hours.length, 3);
    assert.equal(catalog.deliveryZones.length, 2);
    assert.equal(JSON.stringify(catalog)
      .includes("motivo interno"), false);
  });

test("papéis: member mascarado, viewer resumo, escrita só admin",
  async () => {
    const memberView = await getStorefrontAdmin(db, member);
    assert.equal(memberView.settings!.pix.configured, true);
    assert.equal(memberView.settings!.pix.key, null);
    assert.equal(memberView.settings!.pix.masked, "••••9876");
    // Matriz: teto financeiro omitido sem liberação (não null).
    assert.equal(memberView.settings!.maxPayOnDeliveryAmount, undefined);
    assert.ok(memberView.products[0].variants[0].price !== null);
    const viewerView = await getStorefrontAdmin(db, viewer);
    assert.equal(viewerView.settings!.pix.configured, false);
    assert.equal(viewerView.settings!.pix.key, null);
    assert.equal(viewerView.settings!.whatsapp, undefined);
    assert.equal(viewerView.settings!.maxPayOnDeliveryAmount, undefined);
    assert.equal(viewerView.zones[0].deliveryFee, undefined);
    const viewerBolo = viewerView.products
      .find((p: any) => p.id === ids.p1);
    assert.equal(viewerBolo!.variants[0].price, undefined);
    assert.equal(JSON.stringify(viewerView).includes(PIX_KEY),
      false);
    assert.equal(JSON.stringify(memberView).includes(PIX_KEY),
      false);

    await assert.rejects(saveStorefrontSettings(db, member,
      { displayName: "Invadido" }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(saveStorefrontSettings(db, viewer,
      { isEnabled: false }),
      (e: any) => code(e) === "requer_administrador");
    await assert.rejects(saveStorefrontVariantPublication(
      db, member, ids.v1, { isPublished: false }),
      (e: any) => code(e) === "requer_administrador");
    // SQL direto: member/viewer não leem a tabela privada nem
    // escrevem configuração (RLS).
    assert.equal((await db.queryAs(memberA,
      `select * from public.storefront_private_settings
        where company_id=$1`, [A])).rows.length, 0);
    assert.equal((await db.queryAs(viewerA,
      `select * from public.storefront_private_settings
        where company_id=$1`, [A])).rows.length, 0);
    assert.equal((await db.queryAs(ownerA,
      `select * from public.storefront_private_settings
        where company_id=$1`, [A])).rows.length, 1);
    const upd = await db.queryAs(memberA,
      `update public.storefront_settings
          set display_name='invadido' where company_id=$1
        returning company_id`, [A]);
    assert.equal(upd.rows.length, 0);
    await assert.rejects(db.queryAs(viewerA,
      `insert into public.storefront_hours(
         company_id,weekday,opens_at,closes_at)
       values ($1,3,'09:00','18:00')`, [A]),
      /row-level security/);
    // Auditoria existe e nunca leva a chave Pix.
    const auditRows = (await db.adminQuery(
      `select action, entity, summary::text as summary
         from public.audit_logs where company_id=$1
          and entity like 'storefront%'`, [A])).rows as any[];
    assert.ok(auditRows.length >= 8);
    assert.equal(auditRows.some(
      (r) => r.summary.includes(PIX_KEY)), false);
  });

test("isolamento entre empresas e alias de slug", async () => {
    await saveStorefrontSettings(db, ctxB, {
      slug: "loja-b", displayName: "Loja B de teste",
      pickupAddress: "Rua B, 200", isEnabled: true });
    await saveStorefrontProductPublication(db, ctxB, ids.pB,
      { isPublished: true });
    await saveStorefrontVariantPublication(db, ctxB, ids.vB,
      { isPublished: true, saleMode: "sob_encomenda" });
    const catalogB = await getPublicCatalog(db, "loja-b");
    assert.deepEqual(catalogB.products.map((p: any) => p.slug),
      ["produto-b"]);
    const catalogA = await getPublicCatalog(db, "loja-a");
    assert.equal(catalogA.products.some(
      (p: any) => p.slug === "produto-b"), false);
    // Foto de A pelo slug de B é negada.
    await assert.rejects(getPublicProductImage(
      db, "loja-b", ids.imgP1),
      (e: any) => code(e) === "foto_nao_encontrada");
    // Interno de B não vê produtos/configuração de A.
    const adminB = await getStorefrontAdmin(db, ctxB);
    assert.equal(adminB.products.some(
      (p: any) => p.id === ids.p1), false);
    assert.equal(adminB.settings!.slug, "loja-b");

    // Troca de slug: antigo redireciona e não pode ser tomado.
    await saveStorefrontSettings(db, owner, { slug: "loja-a-nova" });
    const viaAlias = await getPublicCatalog(db, "loja-a");
    assert.equal(viaAlias.canonicalSlug, "loja-a-nova");
    assert.equal(viaAlias.redirectedFrom, "loja-a");
    await assert.rejects(saveStorefrontSettings(db, ctxB,
      { slug: "loja-a" }),
      (e: any) => code(e) === "slug_em_uso");
    // Retomar o próprio alias funciona.
    await saveStorefrontSettings(db, owner, { slug: "loja-a" });
    const back = await getPublicCatalog(db, "loja-a-nova");
    assert.equal(back.canonicalSlug, "loja-a");
  });

test("anon por SQL: só views públicas, sem base nem sensível",
  async () => {
    const catalog = await db.queryAsAnon(
      `select storefront_slug, title, price, availability_status
         from public.public_storefront_catalog
        where storefront_slug='loja-a' order by title`);
    assert.equal(catalog.rows.length, 2);
    const stores = await db.queryAsAnon(
      `select slug from public.public_storefronts order by slug`);
    assert.deepEqual(stores.rows.map((r: any) => r.slug),
      ["loja-a", "loja-b"]);
    for (const table of ["storefront_settings",
      "storefront_private_settings", "storefront_products",
      "storefront_variants", "products", "product_variants",
      "stock_lot_balances", "customers", "audit_logs",
      "storefront_valid_variants"]) {
      await assert.rejects(
        db.queryAsAnon(`select * from public.${table} limit 1`),
        /permission denied/i, `anon leu ${table}`);
    }
    await assert.rejects(db.queryAsAnon(
      `insert into public.public_storefronts(slug) values ('x')`),
      /permission denied|cannot insert/i);
    await assert.rejects(db.queryAsAnon(
      `update public.public_storefront_catalog set price=0`),
      /permission denied|cannot update/i);
    // Colunas das views públicas não têm Pix/custo/margem/saldo.
    const cols = (await db.adminQuery(
      `select table_name, column_name
         from information_schema.columns
        where table_schema='public'
          and table_name like 'public_storefront%'`)).rows as any[];
    assert.ok(cols.length > 20);
    for (const c of cols)
      assert.equal(
        /pix|cost|margem|margin|qty_on_hand|qty_reserved|available_qty|stock_qty|saldo|storage_path/
          .test(c.column_name), false,
        `coluna sensível ${c.table_name}.${c.column_name}`);
  });

test("disponibilidade acompanha saldo/validade sem expor número",
  async () => {
    const statusOf = async () => {
      const catalog = await getPublicCatalog(db, "loja-a");
      return catalog.products
        .find((p: any) => p.slug === "revenda-teste")
        .variants[0].availabilityStatus;
    };
    assert.equal(await statusOf(), "ultimas_unidades");
    await db.adminQuery(
      `update public.stock_lot_balances set qty_on_hand=10
        where lot_id=$1`, [ids.lot]);
    assert.equal(await statusOf(), "disponivel");
    await db.adminQuery(
      `update public.stock_lot_balances
          set qty_on_hand=10, qty_reserved=10 where lot_id=$1`,
      [ids.lot]);
    assert.equal(await statusOf(), "esgotado");
    await db.adminQuery(
      `update public.stock_lot_balances
          set qty_on_hand=10, qty_reserved=0 where lot_id=$1`,
      [ids.lot]);
    // Lote em quarentena não conta como disponível.
    await db.adminQuery(
      `update public.stock_lots set status='quarentena'
        where id=$1`, [ids.lot]);
    assert.equal(await statusOf(), "esgotado");
    await db.adminQuery(
      `update public.stock_lots set status='ativo' where id=$1`,
      [ids.lot]);
    assert.equal(await statusOf(), "disponivel");
    // Lote vencido também não conta: zera o válido e deixa só
    // um lote vencido com saldo.
    const stockItem = await insertOne(
      `select stock_item_id as id from public.stock_lot_balances
        where lot_id=$1`, [ids.lot]);
    const expiredLot = await insertOne(
      `insert into public.stock_lots(
         company_id,stock_item_id,location_id,lot_code,
         expires_at,initial_qty,acquisition_unit_cost,status)
       values ($1,$2,$3,'LOTE-VENCIDO',current_date-1,10,7.50,
               'ativo') returning id`,
      [A, stockItem, ids.location]);
    await db.adminQuery(
      `insert into public.stock_lot_balances(
         company_id,lot_id,stock_item_id,location_id,
         qty_on_hand,qty_reserved)
       values ($1,$2,$3,$4,10,0)`,
      [A, expiredLot, stockItem, ids.location]);
    await db.adminQuery(
      `update public.stock_lot_balances set qty_on_hand=0
        where lot_id=$1`, [ids.lot]);
    assert.equal(await statusOf(), "esgotado");
    await db.adminQuery(
      `update public.stock_lot_balances set qty_on_hand=10
        where lot_id=$1`, [ids.lot]);
    assert.equal(await statusOf(), "disponivel");
    // Produto inativado some da vitrine mesmo publicado.
    await db.adminQuery(
      `update public.products set status='inativo' where id=$1`,
      [ids.p1]);
    const catalog = await getPublicCatalog(db, "loja-a");
    assert.deepEqual(catalog.products.map((p: any) => p.slug),
      ["revenda-teste"]);
    await assert.rejects(getPublicProductImage(
      db, "loja-a", ids.imgP1),
      (e: any) => code(e) === "foto_nao_encontrada");
    await db.adminQuery(
      `update public.products set status='ativo' where id=$1`,
      [ids.p1]);
  });

test("sob encomenda: capacidade/política mudam a sinalização",
  async () => {
    const statusOf = async () => {
      const catalog = await getPublicCatalog(db, "loja-a");
      return catalog.products
        .find((p: any) => p.slug === "bolo-teste")
        .variants[0].availabilityStatus;
    };
    assert.equal(await statusOf(), "sob_encomenda_a_confirmar");
    await saveStorefrontSettings(db, owner,
      { acceptMadeToOrderWithoutCapacity: true });
    assert.equal(await statusOf(), "sob_encomenda");
    await saveStorefrontSettings(db, owner,
      { acceptMadeToOrderWithoutCapacity: false });
    await db.adminQuery(
      `insert into public.company_production_settings(
         company_id, daily_capacity_minutes) values ($1,480)
       on conflict (company_id) do update
         set daily_capacity_minutes=480`, [A]);
    assert.equal(await statusOf(), "sob_encomenda");
    await db.adminQuery(
      `update public.company_production_settings
          set daily_capacity_minutes=null where company_id=$1`, [A]);
    assert.equal(await statusOf(), "sob_encomenda_a_confirmar");
  });

test("ficha publicada habilita sob encomenda sem tempo conhecido",
  async () => {
    const recipeId = await insertOne(
      `insert into public.recipes(
         company_id,name,slug,status,current_version_number)
       values ($1,'Ficha teste','ficha-teste','ativa',1)
       returning id`, [A]);
    const versionId = await insertOne(
      `insert into public.recipe_versions(
         company_id,recipe_id,version_number,status,yield_qty,
         yield_unit_code)
       values ($1,$2,1,'rascunho',1,'un') returning id`,
      [A, recipeId]);
    await db.adminQuery(
      `update public.recipe_versions
          set status='publicada', published_at=now() where id=$1`,
      [versionId]);
    await db.adminQuery(
      `insert into public.product_variant_recipes(
         company_id,product_variant_id,recipe_id,is_primary)
       values ($1,$2,$3,true)`, [A, ids.vP6, recipeId]);
    await saveStorefrontVariantPublication(db, owner, ids.vP6,
      { isPublished: true, saleMode: "sob_encomenda" });
    const catalog = await getPublicCatalog(db, "loja-a");
    assert.ok(catalog.products.some(
      (p: any) => p.slug === "sem-ficha-nem-tempo"));
    await saveStorefrontVariantPublication(db, owner, ids.vP6,
      { isPublished: false, saleMode: "sob_encomenda" });
  });

test("desligar a loja tira o catálogo do ar sem apagar cadastro",
  async () => {
    await saveStorefrontSettings(db, owner, { isEnabled: false });
    await assert.rejects(getPublicCatalog(db, "loja-a"),
      (e: any) => code(e) === "loja_nao_encontrada");
    const anonRows = await db.queryAsAnon(
      `select * from public.public_storefront_catalog
        where storefront_slug='loja-a'`);
    assert.equal(anonRows.rows.length, 0);
    const adminView = await getStorefrontAdmin(db, owner);
    assert.equal(adminView.summary.publishedProducts, 4);
    await saveStorefrontSettings(db, owner, { isEnabled: true });
    const catalog = await getPublicCatalog(db, "loja-a");
    assert.equal(catalog.products.length, 2);
  });
