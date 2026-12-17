import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";
import { saveCategory, saveProduct, saveIngredient, listProducts, deleteProduct } from "../lib/repositories";

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
let db: Database;
let catA: string, prodA: string;

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values ('${A}','Empresa A','empresa-a'),('${B}','Empresa B','empresa-b');
    insert into public.profiles(id,display_name) values ('${ownerA}','Dona A'),('${memberA}','Equipe A'),('${viewerA}','Leitora A'),('${ownerB}','Dona B');
    insert into public.company_members(company_id,user_id,role) values
      ('${A}','${ownerA}','owner'),('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),('${B}','${ownerB}','owner');
  `);
});
after(async () => { await db.close(); });

test("empresa A cria categoria, ingrediente e produto; B não enxerga nada de A", async () => {
  const cat = await saveCategory(db, { userId: ownerA, companyId: A }, { scope: "produto", name: "Brownies", sortOrder: 0, isActive: true });
  catA = cat.id;
  await saveIngredient(db, { userId: memberA, companyId: A }, { name: "Chocolate", kind: "ingrediente", baseUnitCode: "g", purchaseQty: 5, purchaseUnitCode: "kg", purchasePrice: 225, isActive: true });
  const prod = await saveProduct(db, { userId: ownerA, companyId: A }, { name: "Brownie A", categoryId: catA, status: "ativo", productType: "produzido", flavors: ["Brigadeiro"], variants: [{ name: "Padrão", priceOverride: 15, isActive: true }] });
  prodA = prod.id;
  assert.equal(prod.variants.length, 1);
  const listB = await listProducts(db, { userId: ownerB, companyId: B }, { q: "", page: 1, pageSize: 20 });
  assert.equal(listB.total, 0);
  // Leitura direta por ID conhecido, como usuário de B: RLS esconde
  const direct = await db.queryAs(ownerB, `select * from public.products where id=$1`, [prodA]);
  assert.equal(direct.rows.length, 0);
});

test("acesso cruzado de escrita falha (update/delete/insert em outra empresa)", async () => {
  const upd = await db.queryAs(ownerB, `update public.products set name='invadido' where id=$1 returning id`, [prodA]);
  assert.equal(upd.rows.length, 0);
  await assert.rejects(
    db.queryAs(ownerB, `insert into public.products(company_id,name,slug) values ($1,'X','x')`, [A]),
    /row-level security/i);
  await assert.rejects(deleteProduct(db, { userId: ownerB, companyId: B }, prodA), (e: any) => e.code === "nao_encontrado");
});

test("FK composta impede ligar produto de B em categoria de A", async () => {
  // Categoria-mãe de outra empresa: FK composta barra
  await assert.rejects(
    db.queryAs(ownerB, `insert into public.categories(company_id,scope,name,slug,parent_id) values ($1,'produto','Filha','filha',$2)`, [B, catA]),
    /foreign key/i);
  // E produto de B apontando para categoria de A também é barrado
  await assert.rejects(
    db.queryAs(ownerB, `insert into public.products(company_id,category_id,name,slug) values ($1,$2,'Y','y')`, [B, catA]));
});

test("papéis: viewer não escreve, member não exclui, owner exclui (soft)", async () => {
  await assert.rejects(
    saveCategory(db, { userId: viewerA, companyId: A }, { scope: "produto", name: "Bolos", sortOrder: 0, isActive: true }),
    (e: any) => e.code === "somente_leitura");
  await assert.rejects(deleteProduct(db, { userId: memberA, companyId: A }, prodA), (e: any) => e.code === "requer_administrador");
  // Soft delete direto via SQL como member também é barrado pela política de update
  await assert.rejects(
    db.queryAs(memberA, `update public.products set deleted_at=now() where id=$1 returning id`, [prodA]),
    /row-level security/i);
  const ok = await deleteProduct(db, { userId: ownerA, companyId: A }, prodA);
  assert.equal(ok.ok, true);
  const listA = await listProducts(db, { userId: ownerA, companyId: A }, { q: "", page: 1, pageSize: 20 });
  assert.equal(listA.total, 0);
});

test("unicidade por empresa: mesmo nome em empresas diferentes ok, duplicado na mesma falha", async () => {
  await saveCategory(db, { userId: ownerB, companyId: B }, { scope: "produto", name: "Brownies", sortOrder: 0, isActive: true });
  await assert.rejects(
    saveCategory(db, { userId: ownerA, companyId: A }, { scope: "produto", name: "brownies", sortOrder: 0, isActive: true }),
    (e: any) => e.code === "registro_duplicado");
});

test("categoria de escopo errado é recusada", async () => {
  const catIng = await saveCategory(db, { userId: ownerA, companyId: A }, { scope: "ingrediente", name: "Secos", sortOrder: 0, isActive: true });
  await assert.rejects(
    saveProduct(db, { userId: ownerA, companyId: A }, { name: "Bolo", categoryId: catIng.id, status: "rascunho", productType: "produzido", flavors: [], variants: [{ name: "Padrão", isActive: true }] }),
    (e: any) => e.code === "categoria_incompativel");
});
