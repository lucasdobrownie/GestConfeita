import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertLegacyMultipartAllowed } from "../lib/api-helpers";
import { validateStorageConfig } from "../lib/storage/config";
import { ApiError } from "../lib/validation";

// Prova final 3.8 — defeito achado: 7 rotas multipart legadas
// liam o corpo inteiro na função e, no provedor, caíam em 500
// opaco (só a do pagamento era pendência declarada). Correção:
// recusa clara 410 antes de ler o corpo no provedor, teto de
// content-length em dev/test, sem fallback para disco.

const env = (v: Record<string, string | undefined>) =>
  v as unknown as NodeJS.ProcessEnv;
const PROD = {
  GESTCONFEITA_ENV: "production", NODE_ENV: "production",
  NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "chave-publica-de-teste",
  GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
  GESTCONFEITA_STORAGE_BUCKET_MEDIA: "company-media-private",
  GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS: "company-attachments-private",
};
const req = (len?: number) => new Request("http://local/x", {
  method: "POST",
  headers: len === undefined ? {} : { "content-length": String(len) },
});
const MB = 1024 * 1024;

test("provedor: multipart legado recusa 410 antes de ler o corpo", () => {
  assert.throws(
    () => assertLegacyMultipartAllowed(req(100), 5 * MB, env(PROD)),
    (e: unknown) => e instanceof ApiError && e.status === 410 &&
      e.code === "upload_multipart_legado");
});

test("dev/test: dentro do teto passa; acima recusa 413", () => {
  const dev = env({ NODE_ENV: "test" });
  assertLegacyMultipartAllowed(req(5 * MB), 5 * MB, dev);
  assertLegacyMultipartAllowed(req(), 5 * MB, dev);
  assert.throws(
    () => assertLegacyMultipartAllowed(req(6 * MB), 5 * MB, dev),
    (e: unknown) => e instanceof ApiError && e.status === 413);
});

test("SUPABASE_SECRET_KEY também é recusada como chave mestra", () => {
  assert.throws(
    () => validateStorageConfig(env({ ...PROD, SUPABASE_SECRET_KEY: "x" })),
    /SUPABASE_SECRET_KEY presente/);
});

test("todas as rotas formData() chamam a trava antes de ler", () => {
  const routes = [
    "app/api/products/[id]/images/route.ts",
    "app/api/recipes/[id]/images/route.ts",
    "app/api/storefront/logo/route.ts",
    "app/api/customers/[id]/attachments/route.ts",
    "app/api/sales/orders/[id]/attachments/route.ts",
    "app/api/sales/orders/[id]/payments/route.ts",
    "app/api/loja/[slug]/acompanhamento/[token]/comprovante/route.ts",
  ];
  for (const r of routes) {
    const src = readFileSync(new URL(`../${r}`, import.meta.url), "utf8");
    const guard = src.indexOf("assertLegacyMultipartAllowed(req,");
    const read = src.indexOf("req.formData()");
    assert.ok(guard >= 0 && read > guard, r);
  }
});
