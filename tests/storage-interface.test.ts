import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateStorageConfig } from "../lib/storage/config";
import { createStorageAdapter, getStorage } from "../lib/storage/index";
import { FakeStorageAdapter } from "../lib/storage/fake-adapter";
import {
  MAX_ATTACHMENT_BYTES, MAX_IMAGE_BYTES,
  validateAttachment, validateImage,
} from "../lib/storage/validate";

// Etapa 3, subetapa 3.1 — interface única de arquivos e
// fail-closed por modo (plano S17/S18): disco só em
// development/test explícitos; preview/production exigem os
// três buckets nomeados e recusam disco/chave mestra/bucket
// único, sem fallback. Adaptador falso é só de teste.

const env = (v: Record<string, string | undefined>) =>
  v as unknown as NodeJS.ProcessEnv;

const VALID_PROD = {
  GESTCONFEITA_ENV: "production", NODE_ENV: "production",
  NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "chave-publica-de-teste",
  GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
  GESTCONFEITA_STORAGE_BUCKET_MEDIA: "company-media-private",
  GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS: "company-attachments-private",
};
const VALID_PREVIEW = {
  ...VALID_PROD, GESTCONFEITA_ENV: "preview",
  GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "preview-storefront-public",
  GESTCONFEITA_STORAGE_BUCKET_MEDIA: "preview-company-media-private",
  GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS: "preview-company-attachments-private",
};

test("development/test explícitos resolvem disco local atrás da trava", () => {
  const dev = validateStorageConfig(env({ NODE_ENV: "development" }));
  assert.equal(dev.kind, "local");
  const tst = validateStorageConfig(env({
    GESTCONFEITA_ENV: "test", NODE_ENV: "test",
    GESTCONFEITA_STORAGE_DIR: "/tmp/gestconfeita-teste-storage",
  }));
  assert.equal(tst.kind, "local");
  if (tst.kind === "local") assert.match(tst.root, /gestconfeita-teste-storage$/);
});

test("sem modo explícito, disco é recusado (sem fallback)", () => {
  for (const v of [{}, { NODE_ENV: "" }, { NODE_ENV: "production" },
    { NODE_ENV: "staging" }, { GESTCONFEITA_ENV: "staging" },
    { GESTCONFEITA_ENV: "development" }]) {
    assert.throws(() => validateStorageConfig(env(v)), /Sem fallback|proibido|desconhecido/);
  }
});

test("preview/production válidos resolvem o provedor, nunca disco", () => {
  const prod = validateStorageConfig(env(VALID_PROD));
  assert.equal(prod.kind, "provedor");
  const prev = validateStorageConfig(env(VALID_PREVIEW));
  assert.equal(prev.kind, "provedor");
  assert.equal(getStorage(env(VALID_PROD)).kind, "provedor");
});

test("preview/production incompletos ou com disco recusam explicitamente", () => {
  assert.throws(() => validateStorageConfig(env({
    GESTCONFEITA_ENV: "production", NODE_ENV: "production",
  })), /Storage real é obrigatório; sem fallback para disco/);
  assert.throws(() => validateStorageConfig(env({
    ...VALID_PROD, GESTCONFEITA_STORAGE_DIR: "./storage-dev",
  })), /variável de disco não é ignorada, é recusada/);
  const { GESTCONFEITA_STORAGE_BUCKET_MEDIA: _omit, ...semMedia } = VALID_PROD;
  assert.throws(() => validateStorageConfig(env(semMedia)),
    /GESTCONFEITA_STORAGE_BUCKET_MEDIA ausente/);
  assert.throws(() => validateStorageConfig(env({
    ...VALID_PROD, GESTCONFEITA_STORAGE_BUCKET_MEDIA: "storefront-public",
  })), /três buckets precisam ser distintos/);
  assert.throws(() => validateStorageConfig(env({
    ...VALID_PREVIEW, GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
  })), /sem "preview" no nome/);
  assert.throws(() => validateStorageConfig(env({
    ...VALID_PROD, GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "preview-storefront-public",
  })), /parece bucket de outro ambiente/);
});

test("chave mestra e bucket único legado são recusados em qualquer modo", () => {
  assert.throws(() => validateStorageConfig(env({
    NODE_ENV: "test", SUPABASE_SERVICE_ROLE_KEY: "x",
  })), /chave service_role é proibida/);
  assert.throws(() => validateStorageConfig(env({
    ...VALID_PROD, SUPABASE_STORAGE_BUCKET: "arquivos",
  })), /bucket único.*não é mais aceito/);
});

test("adaptador do provedor recusa operar até 3.2/3.3, sem cair para disco", () => {
  const adapter = createStorageAdapter(validateStorageConfig(env(VALID_PROD)));
  assert.throws(
    () => adapter.put("foto-produto", "empresa/produtos/p/f.jpg", new Uint8Array([1])),
    /Storage real ainda não ligado.*sem fallback para disco/);
  assert.throws(
    () => adapter.get("anexo", "empresa/vendas/encomenda/o/a.pdf"),
    /Storage real ainda não ligado/);
});

test("adaptador local grava, lê, remove e barra travessia", () => {
  const dir = mkdtempSync(join(tmpdir(), "gestconfeita-storage-31-"));
  try {
    const adapter = getStorage(env({
      NODE_ENV: "test", GESTCONFEITA_STORAGE_DIR: dir,
    }));
    assert.equal(adapter.kind, "local");
    adapter.put("foto-produto", "empresa-a/produtos/p1/f.jpg",
      new Uint8Array([0xff, 0xd8, 0xff, 0x00]));
    assert.deepEqual(
      [...adapter.get("foto-produto", "empresa-a/produtos/p1/f.jpg")],
      [0xff, 0xd8, 0xff, 0x00]);
    assert.throws(
      () => adapter.get("foto-produto", "empresa-a/produtos/p1/nao.jpg"),
      /arquivo_nao_encontrado/);
    assert.throws(
      () => adapter.put("anexo", "../fora.pdf", new Uint8Array([1])),
      /chave de arquivo inválida/);
    adapter.remove("foto-produto", "empresa-a/produtos/p1/f.jpg");
    assert.throws(
      () => adapter.get("foto-produto", "empresa-a/produtos/p1/f.jpg"),
      /arquivo_nao_encontrado/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adaptador falso de teste é rotulado e isola por bucket lógico", () => {
  const fake = new FakeStorageAdapter();
  assert.equal(fake.kind, "falso-teste");
  fake.put("logo", "empresa-a/loja/logo/l.png", new Uint8Array([1, 2]));
  fake.put("anexo", "empresa-a/loja/logo/l.png", new Uint8Array([3]));
  assert.deepEqual([...fake.get("logo", "empresa-a/loja/logo/l.png")], [1, 2]);
  assert.deepEqual([...fake.get("anexo", "empresa-a/loja/logo/l.png")], [3]);
  fake.remove("logo", "empresa-a/loja/logo/l.png");
  assert.throws(() => fake.get("logo", "empresa-a/loja/logo/l.png"),
    /arquivo_nao_encontrado/);
});

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const PDF = new TextEncoder().encode("%PDF-1.7\nconteudo\n%%EOF");

test("validação por conteúdo comum: tipo real precisa bater com o declarado", () => {
  assert.equal(validateImage(JPEG, "image/jpeg"), "image/jpeg");
  assert.equal(validateImage(PNG, "image/png"), "image/png");
  assert.throws(() => validateImage(JPEG, "image/png"), /Envie foto JPG/);
  assert.throws(() => validateImage(PDF, "application/pdf"), /Envie foto JPG/);
  assert.equal(validateAttachment(PDF, "application/pdf"), "application/pdf");
  assert.equal(validateAttachment(JPEG, "image/jpeg"), "image/jpeg");
  assert.throws(() => validateAttachment(PDF, "image/jpeg"),
    /Envie imagem JPG/);
  // PNG truncado (só 4 bytes da assinatura) não passa como anexo.
  assert.throws(
    () => validateAttachment(PNG.slice(0, 6), "image/png"),
    /Envie imagem JPG/);
});

test("limites atuais preservados: foto/logo 5 MB, anexo 10 MB", () => {
  assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_ATTACHMENT_BYTES, 10 * 1024 * 1024);
  const grande = new Uint8Array(MAX_IMAGE_BYTES + 1);
  grande.set(JPEG);
  assert.throws(() => validateImage(grande, "image/jpeg"),
    /Foto deve ter até 5 MB/);
  assert.equal(validateAttachment(grande, "image/jpeg"), "image/jpeg");
  const enorme = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
  enorme.set(PDF);
  assert.throws(() => validateAttachment(enorme, "application/pdf"),
    /Anexo deve ter até 10 MB/);
  assert.throws(() => validateImage(new Uint8Array(0), "image/jpeg"),
    /Foto deve ter até 5 MB/);
});
