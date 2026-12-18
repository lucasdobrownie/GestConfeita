import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../lib/db/client";
import {
  confirmStorefrontProofUpload, confirmUpload, issueUpload,
  issueStorefrontProofUpload, purgeExpiredQuarantine,
  receiveLocalQuarantineContent,
  receiveLocalStorefrontProofContent,
} from "../lib/repositories/storage-uploads";
import { FakeStorageAdapter } from "../lib/storage/fake-adapter";
import { ProviderStorageAdapter }
  from "../lib/storage/provider-adapter";
import {
  saveStorefrontHour, saveStorefrontProductPublication,
  saveStorefrontSettings, saveStorefrontVariantPublication,
  saveStorefrontZone,
} from "../lib/repositories/storefront";
import {
  checkoutStorefrontOrder, createStorefrontQuote,
} from "../lib/repositories/storefront-checkout";

// Etapa 3, subetapa 3.4 — upload via quarentena: emissão
// autorizada, PUT direto, confirmação com validação por
// conteúdo/tamanho/hash antes de promover, idempotência,
// tetos/abuso, purga, isolamento A/B, comprovante da loja e
// provedor contra falso rotulado/fetch injetado. URL assinada
// real e imposição do serviço só o provedor real prova.

process.env.GESTCONFEITA_SEED_DEV = "0";
const storageDir = mkdtempSync(
  join(tmpdir(), "gestconfeita-quarentena-"));
process.env.GESTCONFEITA_STORAGE_DIR = storageDir;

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
const NOW = new Date("2027-06-16T15:00:00.000Z");
const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
const pdf = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n");
const exe = new Uint8Array([0x4d, 0x5a, 1, 2, 3, 4, 5, 6]);

let db: Database;
let seq = 0;
const key = (p = "upload") => `${p}-teste-${++seq}-00000000`;
const ids: Record<string, string> = {};
const adminQ = async (sql: string, params: unknown[] = []) =>
  (await db.adminQuery(sql, params)).rows as any[];
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e.code === code,
    `esperava ${code}`);
};

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-quarentena'),
      ('${B}','Empresa B','empresa-b-quarentena');
    insert into public.profiles(id,display_name) values
      ('${ownerA}','Dona A'),('${adminA}','Admin A'),
      ('${memberA}','Equipe A'),('${viewerA}','Leitora A'),
      ('${ownerB}','Dono B');
    insert into public.company_members(company_id,user_id,role)
    values ('${A}','${ownerA}','owner'),
      ('${A}','${adminA}','admin'),('${A}','${memberA}','member'),
      ('${A}','${viewerA}','viewer'),('${B}','${ownerB}','owner');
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
  ids.recipe = (await adminQ(
    `insert into public.recipes(company_id,name,slug,status)
     values ($1,'Receita','receita','ativa') returning id`,
    [A]))[0].id;
  ids.customer = (await adminQ(
    `insert into public.customers(company_id,name)
     values ($1,'Maria') returning id`, [A]))[0].id;
  await saveStorefrontSettings(db, owner, {
    slug: "loja-quarentena", displayName: "Loja Quarentena",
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
});
after(async () => {
  await db.close();
  rmSync(storageDir, { recursive: true, force: true });
});

test("052: quarentena com FORCE RLS, grants fechados e chave " +
  "sempre no caminho da empresa", async () => {
  const rows = await adminQ(`
    select c.relrowsecurity, c.relforcerowsecurity,
      has_table_privilege('anon',
        'public.storage_upload_quarantine','SELECT') as anon_sel,
      has_table_privilege('authenticated',
        'public.storage_upload_quarantine','SELECT') as auth_sel,
      has_table_privilege('authenticated',
        'public.storage_upload_quarantine','DELETE') as auth_del,
      has_table_privilege('storefront_server',
        'public.storage_upload_quarantine','INSERT') as loja_ins,
      has_table_privilege('app_server',
        'public.storage_upload_quarantine','SELECT') as srv_sel
    from pg_class c
    where c.oid = 'public.storage_upload_quarantine'::regclass`);
  assert.equal(rows[0].relrowsecurity, true);
  assert.equal(rows[0].relforcerowsecurity, true);
  assert.equal(rows[0].anon_sel, false);
  assert.equal(rows[0].auth_sel, true);
  assert.equal(rows[0].auth_del, false);
  assert.equal(rows[0].loja_ins, true);
  assert.equal(rows[0].srv_sel, false);
  await assert.rejects(db.adminQuery(
    `insert into public.storage_upload_quarantine(
       company_id,family,bucket_kind,quarantine_key,
       declared_mime,declared_size,actor_kind,requested_by,
       idempotency_key,request_hash,expires_at)
     values ($1,'logo','midia-privada','outra/quarantine/x.png',
       'image/png',10,'membro',$2,'chave-fora-0001',
       repeat('a',64), now() + interval '1 day')`,
    [A, ownerA]));
});

test("emissão+confirmação foto de produto: promove, grava " +
  "linha, retry idempotente sem duplicar", async () => {
  const idem = key("foto");
  const issued: any = await issueUpload(db, member, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length,
    originalName: "bolo.png", idempotencyKey: idem,
  }, { now: NOW });
  assert.equal(issued.status, "emitida");
  assert.equal(issued.upload.local, true);
  assert.equal(issued.upload.url,
    `/api/uploads/${issued.uploadId}/content`);
  assert.equal(JSON.stringify(issued).includes("quarantine/"),
    false);
  // Retry da emissão: mesma linha, mesma URL local.
  const again: any = await issueUpload(db, member, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length,
    originalName: "bolo.png", idempotencyKey: idem,
  }, { now: NOW });
  assert.equal(again.uploadId, issued.uploadId);
  // Mesma chave, outro arquivo: conflito.
  await rejects(issueUpload(db, member, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length + 1,
    originalName: "bolo.png", idempotencyKey: idem,
  }, { now: NOW }), "chave_idempotencia_reutilizada");
  // Confirmar antes de enviar: 409, emissão continua válida.
  await rejects(confirmUpload(db, member, issued.uploadId,
    { now: NOW }), "upload_nao_recebido");
  await receiveLocalQuarantineContent(
    db, member, issued.uploadId, png, { now: NOW });
  const confirmed: any = await confirmUpload(
    db, member, issued.uploadId, { now: NOW });
  assert.equal(confirmed.status, "confirmada");
  assert.equal(confirmed.result.mime_type, "image/png");
  const images = await adminQ(
    `select storage_path, storage_bucket
     from public.product_images where company_id=$1`, [A]);
  assert.equal(images.length, 1);
  assert.match(images[0].storage_path,
    new RegExp(`^${A}/produtos/${ids.product}/`));
  assert.equal(images[0].storage_bucket,
    "company-media-private");
  const q = await adminQ(
    `select status, final_key, sha256
     from public.storage_upload_quarantine where id=$1`,
    [issued.uploadId]);
  assert.equal(q[0].status, "confirmada");
  assert.equal(q[0].final_key, images[0].storage_path);
  assert.match(q[0].sha256, /^[0-9a-f]{64}$/);
  // Retry da confirmação e da emissão: resultado, sem duplicar.
  const replay: any = await confirmUpload(
    db, member, issued.uploadId, { now: NOW });
  assert.equal(replay.replayed, true);
  const replayIssue: any = await issueUpload(db, member, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length,
    originalName: "bolo.png", idempotencyKey: idem,
  }, { now: NOW });
  assert.equal(replayIssue.status, "confirmada");
  assert.equal((await adminQ(
    `select count(*)::int n from public.product_images
     where company_id=$1`, [A]))[0].n, 1);
});

test("papéis: viewer não emite, member não emite logo, " +
  "admin emite logo e confirma no bucket público", async () => {
  await rejects(issueUpload(db, viewer, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length,
    idempotencyKey: key("viewer"),
  }, { now: NOW }), "somente_leitura");
  await rejects(issueUpload(db, member, {
    family: "logo", declaredMime: "image/png",
    declaredSize: png.length, idempotencyKey: key("logo-member"),
  }, { now: NOW }), "requer_administrador");
  const issued: any = await issueUpload(db, admin, {
    family: "logo", declaredMime: "image/png",
    declaredSize: png.length, originalName: "logo.png",
    idempotencyKey: key("logo"),
  }, { now: NOW });
  await receiveLocalQuarantineContent(
    db, admin, issued.uploadId, png, { now: NOW });
  const confirmed: any = await confirmUpload(
    db, admin, issued.uploadId, { now: NOW });
  assert.equal(confirmed.status, "confirmada");
  const settings = await adminQ(
    `select logo_storage_path, storage_bucket
     from public.storefront_settings where company_id=$1`, [A]);
  assert.match(settings[0].logo_storage_path,
    new RegExp(`^${A}/loja/logo/`));
  assert.equal(settings[0].storage_bucket, "storefront-public");
});

test("conteúdo inválido/tamanho divergente: rejeita, apaga " +
  "quarentena e não grava linha", async () => {
  const issued: any = await issueUpload(db, member, {
    family: "foto-receita", target: { recipeId: ids.recipe },
    declaredMime: "image/png", declaredSize: exe.length,
    originalName: "x.png", idempotencyKey: key("exe"),
  }, { now: NOW });
  await receiveLocalQuarantineContent(
    db, member, issued.uploadId, exe, { now: NOW });
  await assert.rejects(confirmUpload(db, member, issued.uploadId,
    { now: NOW }));
  const q = await adminQ(
    `select status from public.storage_upload_quarantine
     where id=$1`, [issued.uploadId]);
  assert.equal(q[0].status, "rejeitada");
  assert.equal((await adminQ(
    `select count(*)::int n from public.recipe_images
     where company_id=$1`, [A]))[0].n, 0);
  // Tipo declarado fora da família e tamanho acima do teto.
  await rejects(issueUpload(db, member, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "application/pdf", declaredSize: 10,
    idempotencyKey: key("pdf-foto"),
  }, { now: NOW }), "tipo_nao_aceito");
  await rejects(issueUpload(db, member, {
    family: "anexo", purpose: "referencia",
    target: { customerId: ids.customer },
    declaredMime: "application/pdf",
    declaredSize: 11 * 1024 * 1024,
    idempotencyKey: key("grande"),
  }, { now: NOW }), "tamanho_invalido");
});

test("anexo referência e comprovante: prefixo por finalidade, " +
  "comprovante de cliente recusado", async () => {
  await rejects(issueUpload(db, member, {
    family: "anexo", purpose: "comprovante",
    target: { customerId: ids.customer },
    declaredMime: "application/pdf", declaredSize: pdf.length,
    idempotencyKey: key("comp-cliente"),
  }, { now: NOW }), "finalidade_invalida");
  const issued: any = await issueUpload(db, member, {
    family: "anexo", purpose: "referencia",
    target: { customerId: ids.customer },
    declaredMime: "application/pdf", declaredSize: pdf.length,
    originalName: "ref.pdf", idempotencyKey: key("ref"),
  }, { now: NOW });
  await receiveLocalQuarantineContent(
    db, member, issued.uploadId, pdf, { now: NOW });
  const confirmed: any = await confirmUpload(
    db, member, issued.uploadId, { now: NOW });
  assert.equal(confirmed.status, "confirmada");
  const rows = await adminQ(
    `select storage_path, purpose, storage_bucket
     from public.sales_attachments where company_id=$1`, [A]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].storage_path,
    new RegExp(`^${A}/vendas/referencia/cliente/`));
  assert.equal(rows[0].storage_bucket,
    "company-attachments-private");
});

test("isolamento A/B: outra empresa não confirma nem recebe " +
  "conteúdo; dono errado não confirma", async () => {
  const issued: any = await issueUpload(db, member, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length,
    idempotencyKey: key("isolamento"),
  }, { now: NOW });
  await rejects(confirmUpload(db, ctxB, issued.uploadId,
    { now: NOW }), "upload_nao_encontrado");
  await rejects(receiveLocalQuarantineContent(
    db, ctxB, issued.uploadId, png, { now: NOW }),
    "upload_nao_encontrado");
  // Outro membro da mesma empresa não é dono nem admin.
  const other = { userId: viewerA, companyId: A };
  await rejects(confirmUpload(db, other, issued.uploadId,
    { now: NOW }), "upload_nao_encontrado");
  // Limpa a pendente para os tetos seguintes.
  await adminQ(
    `update public.storage_upload_quarantine
     set status='expirada' where id=$1`, [issued.uploadId]);
});

test("teto de pendentes por ator e purga de vencida", async () => {
  const issuedIds: string[] = [];
  for (let i = 0; i < 10; i++) {
    const issued: any = await issueUpload(db, owner, {
      family: "foto-produto", target: { productId: ids.product },
      declaredMime: "image/png", declaredSize: png.length,
      idempotencyKey: key("teto"),
    }, { now: NOW });
    issuedIds.push(issued.uploadId);
  }
  await rejects(issueUpload(db, owner, {
    family: "foto-produto", target: { productId: ids.product },
    declaredMime: "image/png", declaredSize: png.length,
    idempotencyKey: key("teto-estouro"),
  }, { now: NOW }), "limite_uploads");
  // Vence todas e purga como admin: objeto some, status muda.
  await adminQ(
    `update public.storage_upload_quarantine
     set expires_at = $2 where id = any($1::uuid[])`,
    [issuedIds, new Date(NOW.getTime() - 1000).toISOString()]);
  await receiveLocalQuarantineContent(
    db, owner, issuedIds[0], png,
    { now: new Date(NOW.getTime() - 2000) }).catch(() => null);
  const purged = await purgeExpiredQuarantine(db, admin,
    { now: NOW });
  assert.ok(purged.purged >= 10);
  const rows = await adminQ(
    `select count(*)::int n
     from public.storage_upload_quarantine
     where id = any($1::uuid[]) and status='expirada'`,
    [issuedIds]);
  assert.equal(rows[0].n, 10);
  // Member não purga.
  await rejects(purgeExpiredQuarantine(db, member, { now: NOW }),
    "requer_administrador");
});

test("comprovante da loja via quarentena: emite, envia, " +
  "confirma sem confirmar pagamento; retry não duplica",
  async () => {
    const quote = await createStorefrontQuote(
      db, "loja-quarentena", {
        items: [{ variantId: ids.variant, quantity: 1,
          addonOptionIds: [] }],
        fulfillment: "retirada",
        windowStartAt: "2027-06-17T17:00:00.000Z",
      }, { now: NOW });
    assert.equal(quote.canCheckout, true,
      JSON.stringify(quote.issues));
    const order = await checkoutStorefrontOrder(
      db, "loja-quarentena", {
        quoteToken: quote.quoteToken,
        idempotencyKey: key("checkout"),
        paymentMethod: "pix_manual",
        customer: { name: "Maria Teste",
          whatsapp: "(81) 99999-0001" },
        address: null, privacyAck: true,
      }, { now: NOW });
    const issued: any = await issueStorefrontProofUpload(
      db, "loja-quarentena", order.trackingToken, {
        declaredMime: "application/pdf",
        declaredSize: pdf.length, originalName: "pix.pdf",
        idempotencyKey: key("comprovante-loja"),
      }, { now: NOW });
    assert.equal(issued.status, "emitida");
    await receiveLocalStorefrontProofContent(
      db, "loja-quarentena", order.trackingToken,
      issued.uploadId, pdf, { now: NOW });
    const confirmed: any = await confirmStorefrontProofUpload(
      db, "loja-quarentena", order.trackingToken,
      issued.uploadId, { now: NOW });
    assert.equal(confirmed.status, "confirmada");
    const replay: any = await confirmStorefrontProofUpload(
      db, "loja-quarentena", order.trackingToken,
      issued.uploadId, { now: NOW });
    assert.equal(replay.replayed, true);
    const attachments = await adminQ(
      `select storage_path, purpose
       from public.sales_attachments
       where company_id=$1 and purpose='comprovante'`, [A]);
    assert.equal(attachments.length, 1);
    assert.match(attachments[0].storage_path,
      new RegExp(`^${A}/vendas/comprovante/encomenda/`));
    const so = await adminQ(
      `select payment_state, proof_upload_count
       from public.storefront_orders where company_id=$1`, [A]);
    assert.equal(so[0].proof_upload_count, 1);
    assert.notEqual(so[0].payment_state, "confirmado");
    // Token errado não emite.
    await assert.rejects(issueStorefrontProofUpload(
      db, "loja-quarentena", "token-errado-0000000000", {
        declaredMime: "application/pdf",
        declaredSize: pdf.length,
        idempotencyKey: key("token-errado"),
      }, { now: NOW }));
  });

test("provedor com fetch injetado: emissão assinada, download, " +
  "promoção e remoção; sem sessão recusa sem chave mestra",
  async () => {
    const calls: { url: string; init: any }[] = [];
    const fakeFetch = async (url: string, init: any = {}) => {
      calls.push({ url, init });
      if (url.includes("/object/upload/sign/")) {
        return new Response(JSON.stringify({
          url: "/object/upload/sign/company-media-private/x" +
            "?token=assinado",
        }), { status: 200 });
      }
      if (!init.method || init.method === "GET") {
        return new Response(Buffer.from(png), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const provider = new ProviderStorageAdapter({
      url: "https://projeto-descartavel.exemplo",
      kind: "provedor", mode: "preview",
      anonKey: "chave-publica-teste",
      buckets: {
        publico: "company-media-private",
        "midia-privada": "company-media-private",
        "anexos-privados": "company-attachments-private",
      } as any,
    } as any, fakeFetch as any);
    const keyQ = `${A}/quarantine/teste.png`;
    await assert.rejects(provider.createSignedUpload(
      "foto-produto", keyQ, {
        expiresInSeconds: 900, contentType: "image/png",
        accessToken: null, localUploadPath: "/api/uploads/x/content",
      }), (e: any) => e.code === "upload_sem_sessao");
    const signed = await provider.createSignedUpload(
      "foto-produto", keyQ, {
        expiresInSeconds: 900, contentType: "image/png",
        accessToken: "token-sessao-usuario",
        localUploadPath: "/api/uploads/x/content",
      });
    assert.match(signed.url, /token=assinado/);
    assert.equal(signed.method, "PUT");
    assert.equal(signed.local, false);
    const signCall = calls.at(-1)!;
    assert.equal(
      signCall.init.headers.authorization,
      "Bearer token-sessao-usuario");
    assert.equal(JSON.stringify(calls).includes("service_role"),
      false);
    const bytes = await provider.download("foto-produto", keyQ, {
      accessToken: "token-sessao-usuario",
      bucket: "midia-privada",
    });
    assert.deepEqual([...bytes], [...png]);
    await provider.promote(
      "foto-produto", keyQ, `${A}/produtos/p/final.png`, bytes,
      { accessToken: "token-sessao-usuario",
        contentType: "image/png" });
    assert.ok(calls.some((c) => c.url.endsWith("/object/move")));
    await provider.removeAsync("foto-produto", keyQ, {
      accessToken: "token-sessao-usuario",
      bucket: "midia-privada",
    });
    assert.ok(calls.some((c) => c.init.method === "DELETE"));
  });

test("falso rotulado: fluxo completo atrás da interface " +
  "sem tocar disco", async () => {
    const fake = new FakeStorageAdapter();
    const issued: any = await issueUpload(db, member, {
      family: "foto-receita", target: { recipeId: ids.recipe },
      declaredMime: "image/png", declaredSize: png.length,
      originalName: "receita.png", idempotencyKey: key("falso"),
    }, { now: NOW, adapter: fake });
    assert.match(issued.upload.url, /^falso-teste:\/\//);
    const qKey = fake.signedUploads[0].key;
    assert.match(qKey, new RegExp(`^${A}/quarantine/`));
    fake.put("foto-receita", qKey, png);
    const confirmed: any = await confirmUpload(
      db, member, issued.uploadId, { now: NOW, adapter: fake });
    assert.equal(confirmed.status, "confirmada");
    assert.throws(() => fake.get("foto-receita", qKey),
      (e: any) => e.code === "arquivo_nao_encontrado");
    const rows = await adminQ(
      `select storage_path from public.recipe_images
       where company_id=$1`, [A]);
    assert.equal(rows.length, 1);
    assert.ok(fake.get("foto-receita", rows[0].storage_path));
  });
