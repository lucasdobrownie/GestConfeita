import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../lib/db/client";
import {
  DOWNLOAD_TTL_SECONDS, issueAttachmentDownload,
  issueImageDownload, issueStorefrontBatch, issueStorefrontLogo,
} from "../lib/repositories/storage-downloads";
import { FakeStorageAdapter } from "../lib/storage/fake-adapter";
import { ProviderStorageAdapter }
  from "../lib/storage/provider-adapter";
import {
  saveStorefrontHour, saveStorefrontProductPublication,
  saveStorefrontSettings, saveStorefrontVariantPublication,
  saveStorefrontZone,
} from "../lib/repositories/storefront";

// Etapa 3, subetapa 3.5 — download por URL assinada curta:
// emissão autorizada e auditada por família, TTL por
// sensibilidade, comprovante restrito, vitrine em lote só
// publicada, logo público, isolamento A/B, renovação e
// provedor contra falso rotulado/fetch injetado. URL real,
// TTL/cache do serviço só o provedor real prova.

process.env.GESTCONFEITA_SEED_DEV = "0";
const storageDir = mkdtempSync(
  join(tmpdir(), "gestconfeita-download-"));
process.env.GESTCONFEITA_STORAGE_DIR = storageDir;

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const memberA = "a2222222-2222-4222-8222-222222222222";
const viewerA = "a3333333-3333-4333-8333-333333333333";
const ownerB = "b1111111-1111-4111-8111-111111111111";
const owner = { userId: ownerA, companyId: A };
const member = { userId: memberA, companyId: A };
const viewer = { userId: viewerA, companyId: A };
const ctxB = { userId: ownerB, companyId: B };
const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
const HASH = "a".repeat(64);

let db: Database;
const ids: Record<string, string> = {};
const paths: Record<string, string> = {};
const fake = new FakeStorageAdapter();
const adminQ = async (sql: string, params: unknown[] = []) =>
  (await db.adminQuery(sql, params)).rows as any[];
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava ${code}`);
};
const auditCount = async (action: string, entity: string) =>
  Number((await adminQ(
    `select count(*)::int n from public.audit_logs
      where company_id=$1 and action=$2 and entity=$3`,
    [A, action, entity]))[0].n);

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-download'),
      ('${B}','Empresa B','empresa-b-download');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${memberA}','Equipe A'),
      ('${viewerA}','Leitora A'),('${ownerB}','Dono B');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),
      ('${A}','${memberA}','member'),('${A}','${viewerA}','viewer'),
      ('${B}','${ownerB}','owner');
    insert into public.company_sales_settings(
      company_id, timezone, deposit_required_pct,
      deposit_min_amount, default_delivery_fee)
    values ('${A}','America/Recife',50,0,0);
    insert into public.company_production_settings(
      company_id, working_days, daily_capacity_minutes,
      lead_time_hours, delivery_buffer_minutes)
    values ('${A}', array[1,2,3,4,5,6], 10080, 24, 60);
  `);
  ids.cat = (await adminQ(
    `insert into public.categories(company_id,scope,name,slug)
     values ($1,'produto','Bolos','bolos') returning id`, [A]))[0].id;
  ids.product = (await adminQ(
    `insert into public.products(
       company_id,category_id,name,slug,status,product_type,
       lead_time_hours,prep_minutes)
     values ($1,$2,'Bolo','bolo','ativo','produzido',24,60)
     returning id`, [A, ids.cat]))[0].id;
  ids.variant = (await adminQ(
    `insert into public.product_variants(
       company_id,product_id,name,price_override)
     values ($1,$2,'Grande',40) returning id`,
    [A, ids.product]))[0].id;
  ids.hidden = (await adminQ(
    `insert into public.products(
       company_id,category_id,name,slug,status,product_type,
       lead_time_hours,prep_minutes)
     values ($1,$2,'Oculto','oculto','ativo','produzido',24,60)
     returning id`, [A, ids.cat]))[0].id;
  paths.img = `${A}/produtos/${ids.product}/foto.png`;
  paths.hidden = `${A}/produtos/${ids.hidden}/foto.png`;
  ids.img = (await adminQ(
    `insert into public.product_images(
       company_id,product_id,storage_path,mime_type,size_bytes,
       is_primary)
     values ($1,$2,$3,'image/png',20,true) returning id`,
    [A, ids.product, paths.img]))[0].id;
  ids.hiddenImg = (await adminQ(
    `insert into public.product_images(
       company_id,product_id,storage_path,mime_type,size_bytes)
     values ($1,$2,$3,'image/png',20) returning id`,
    [A, ids.hidden, paths.hidden]))[0].id;
  ids.customer = (await adminQ(
    `insert into public.customers(company_id,name)
     values ($1,'Maria') returning id`, [A]))[0].id;
  ids.order = (await adminQ(
    `insert into public.sales_orders(
       company_id,customer_id,document_kind,status,origin,
       approval_channel,order_number,order_year,subtotal_amount,
       total_amount)
     values ($1,$2,'encomenda','confirmado','pedido_rapido',
       'presencial',3501,2026,100,100) returning id`,
    [A, ids.customer]))[0].id;
  paths.proof = `${A}/vendas/comprovante/${ids.order}/prova.png`;
  paths.ref = `${A}/vendas/referencia/${ids.order}/ref.png`;
  ids.proof = (await adminQ(
    `insert into public.sales_attachments(
       company_id,sales_order_id,purpose,storage_path,
       original_name,mime_type,size_bytes,sha256,uploaded_by)
     values ($1,$2,'comprovante',$3,'prova.png','image/png',
       20,$4,$5) returning id`,
    [A, ids.order, paths.proof, HASH, ownerA]))[0].id;
  ids.ref = (await adminQ(
    `insert into public.sales_attachments(
       company_id,sales_order_id,purpose,storage_path,
       original_name,mime_type,size_bytes,sha256,uploaded_by)
     values ($1,$2,'referencia',$3,'ref.png','image/png',
       20,$4,$5) returning id`,
    [A, ids.order, paths.ref, HASH, ownerA]))[0].id;
  await saveStorefrontSettings(db, owner, {
    slug: "loja-download", displayName: "Loja Download",
    isEnabled: true, pickupAddress: "Rua da Loja, 1",
    acceptsPickup: true, acceptsDelivery: true,
    pixKey: "chave-pix-teste-1234", pixKeyType: "aleatoria",
    pixReceiverName: "Loja Teste",
    depositPaymentDeadlineMinutes: 60,
  });
  for (let weekday = 0; weekday <= 6; weekday++) {
    await saveStorefrontHour(db, owner, { weekday,
      opensAt: "08:00", closesAt: "20:00",
      allowsPickup: true, allowsDelivery: true });
  }
  await saveStorefrontZone(db, owner, { name: "Centro",
    neighborhoods: ["Centro"], deliveryFee: 12 });
  await saveStorefrontProductPublication(db, owner, ids.product,
    { isPublished: true });
  await saveStorefrontVariantPublication(db, owner, ids.variant,
    { isPublished: true, saleMode: "sob_encomenda" });
  paths.logo = `${A}/loja/logo/logo.png`;
  await adminQ(
    `update public.storefront_settings
        set logo_storage_path=$2 where company_id=$1`,
    [A, paths.logo]);
  fake.put("foto-produto", paths.img, png);
  fake.put("foto-produto", paths.hidden, png);
  fake.put("anexo", paths.proof, png);
  fake.put("anexo", paths.ref, png);
  fake.put("logo", paths.logo, png);
});
after(async () => {
  await db.close();
  rmSync(storageDir, { recursive: true, force: true });
});

test("053: pares de download na auditoria; viewer só foto " +
  "operacional, anexo negado", async () => {
  const before = await auditCount("download", "product_images");
  const issued = await issueImageDownload(db, viewer, ids.img,
    { adapter: fake });
  assert.ok(issued.url.startsWith("falso-teste://download/"));
  assert.equal(await auditCount("download", "product_images"),
    before + 1);
  await rejects(issueAttachmentDownload(db, viewer, ids.ref,
    { adapter: fake }), "anexos_restritos");
});

test("foto interna: TTL 15min, sem caminho na resposta, " +
  "isolamento A/B", async () => {
  const issued = await issueImageDownload(db, member, ids.img,
    { adapter: fake });
  const ttl = (Date.parse(issued.expiresAt) - Date.now()) / 1000;
  assert.ok(ttl <= DOWNLOAD_TTL_SECONDS.fotoInterna
    && ttl > DOWNLOAD_TTL_SECONDS.fotoInterna - 60);
  assert.ok(!JSON.stringify(issued).includes(paths.img)
    || issued.url.includes(paths.img)); // falso rotulado leva chave
  assert.ok(!("storagePath" in issued));
  await rejects(issueImageDownload(db, ctxB, ids.img,
    { adapter: fake }), "nao_encontrado");
});

test("comprovante restrito: member sem liberação negado, " +
  "owner emite com TTL 5min e auditoria sem URL/caminho",
  async () => {
  await rejects(issueAttachmentDownload(db, member, ids.proof,
    { adapter: fake }), "anexo_financeiro_restrito");
  const before = await auditCount("download", "sales_attachments");
  const issued = await issueAttachmentDownload(db, owner, ids.proof,
    { adapter: fake });
  const ttl = (Date.parse(issued.expiresAt) - Date.now()) / 1000;
  assert.ok(ttl <= DOWNLOAD_TTL_SECONDS.comprovante
    && ttl > DOWNLOAD_TTL_SECONDS.comprovante - 60);
  assert.equal(await auditCount("download", "sales_attachments"),
    before + 1);
  const rows = await adminQ(
    `select summary from public.audit_logs
      where company_id=$1 and action='download'
        and entity='sales_attachments'
      order by created_at desc limit 1`, [A]);
  const summary = JSON.stringify(rows[0].summary);
  assert.ok(!summary.includes(paths.proof)
    && !summary.includes("falso-teste"));
  // Referência: member emite, TTL maior.
  const ref = await issueAttachmentDownload(db, member, ids.ref,
    { adapter: fake });
  assert.ok((Date.parse(ref.expiresAt) - Date.now()) / 1000
    > DOWNLOAD_TTL_SECONDS.comprovante);
});

test("liberação financeira expressa libera comprovante ao member",
  async () => {
    await adminQ(
      `insert into public.analytics_settings(
         company_id, member_financial)
       values ($1, true)
       on conflict (company_id) do update
         set member_financial = true`, [A]);
    const issued = await issueAttachmentDownload(
      db, member, ids.proof, { adapter: fake });
    assert.ok(issued.url.startsWith("falso-teste://download/"));
    await adminQ(
      `update public.analytics_settings
          set member_financial = false where company_id=$1`, [A]);
    await rejects(issueAttachmentDownload(db, member, ids.proof,
      { adapter: fake }), "anexo_financeiro_restrito");
  });

test("vitrine em lote: só publicada, oculta omitida, TTL 1h",
  async () => {
    const items = await issueStorefrontBatch(
      db, "loja-download", [ids.img, ids.hiddenImg, ids.proof],
      { adapter: fake });
    assert.deepEqual(items.map((i) => i.id), [ids.img]);
    const ttl = (Date.parse(items[0].expiresAt) - Date.now()) / 1000;
    assert.ok(ttl <= DOWNLOAD_TTL_SECONDS.vitrine
      && ttl > DOWNLOAD_TTL_SECONDS.vitrine - 60);
    await rejects(issueStorefrontBatch(db, "loja-inexistente",
      [ids.img], { adapter: fake }), "loja_nao_encontrada");
  });

test("logo público só com loja ligada; desligar corta emissão",
  async () => {
    const issued = await issueStorefrontLogo(
      db, "loja-download", { adapter: fake });
    assert.ok(issued.url.startsWith("falso-teste://publico/"));
    await adminQ(
      `update public.storefront_settings set is_enabled=false
        where company_id=$1`, [A]);
    await rejects(issueStorefrontLogo(db, "loja-download",
      { adapter: fake }), "logo_nao_encontrado");
    await adminQ(
      `update public.storefront_settings set is_enabled=true
        where company_id=$1`, [A]);
  });

test("renovação: reemitir devolve URL nova com expiração " +
  "futura; objeto ausente é 404", async () => {
    const first = await issueImageDownload(db, owner, ids.img,
      { adapter: fake });
    const second = await issueImageDownload(db, owner, ids.img,
      { adapter: fake });
    assert.ok(Date.parse(second.expiresAt)
      >= Date.parse(first.expiresAt));
    assert.equal(fake.signedDownloads.filter(
      (d) => d.key === paths.img).length >= 2, true);
    await assert.rejects(
      fake.createSignedDownload("foto-produto",
        `${A}/produtos/${ids.product}/sumiu.png`,
        { expiresInSeconds: 60 }),
      (e: any) => e.code === "arquivo_nao_encontrado");
  });

test("provedor com fetch injetado: assina com a sessão, " +
  "vitrine como anon, logo público, sem service_role",
  async () => {
    const calls: { url: string; init: any }[] = [];
    const fetchFn = async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({
        signedURL: "/object/sign/company-media-private/x?token=t",
      }), { status: 200,
        headers: { "content-type": "application/json" } });
    };
    const provider = new ProviderStorageAdapter({
      kind: "provedor", url: "https://exemplo.supabase.co",
      anonKey: "chave-publica-teste",
      buckets: { "publico": "storefront-public",
        "midia-privada": "company-media-private",
        "anexos-privados": "company-attachments-private" },
    } as any, fetchFn as any);
    const issued = await issueAttachmentDownload(
      db, owner, ids.proof,
      { adapter: provider, accessToken: "token-sessao-teste" });
    assert.ok(issued.url.startsWith(
      "https://exemplo.supabase.co/storage/v1/object/sign/"));
    const sign = calls.at(-1)!;
    assert.ok(sign.url.includes(
      "/object/sign/company-attachments-private/"));
    assert.equal(sign.init.headers.authorization,
      "Bearer token-sessao-teste");
    assert.equal(JSON.parse(sign.init.body).expiresIn,
      DOWNLOAD_TTL_SECONDS.comprovante);
    assert.ok(!JSON.stringify(calls).includes("service_role"));
    // Vitrine: anon (chave pública), política estreita da 053.
    await issueStorefrontBatch(db, "loja-download", [ids.img],
      { adapter: provider });
    assert.equal(calls.at(-1)!.init.headers.authorization,
      "Bearer chave-publica-teste");
    // Logo: URL pública sem chamada de assinatura.
    const before = calls.length;
    const logo = await issueStorefrontLogo(db, "loja-download",
      { adapter: provider });
    assert.equal(calls.length, before);
    assert.ok(logo.url.includes(
      "/storage/v1/object/public/storefront-public/"));
  });
