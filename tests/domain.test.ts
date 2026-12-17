import { test } from "node:test";
import assert from "node:assert/strict";
import { convertQty, unitCostBase, slugify } from "../lib/domain/units";
import { unitCost, priceFromMarkupPct, marginPctFromMarkupPct, round2 } from "../lib/domain/pricing";
import { validateImage, sniffImage } from "../lib/storage/local";
import { assertEnvironmentAllowed } from "../lib/db/client";

test("conversões dentro da dimensão", () => {
  assert.equal(convertQty(5, "kg", "g"), 5000);
  assert.equal(convertQty(250, "g", "kg"), 0.25);
  assert.equal(convertQty(1.5, "l", "ml"), 1500);
  assert.equal(convertQty(12, "un", "un"), 12);
});
test("massa↔volume só com densidade", () => {
  assert.throws(() => convertQty(100, "g", "ml"), /densidade_necessaria/);
  assert.ok(Math.abs(convertQty(103, "g", "ml", 1.03) - 100) < 1e-9);
  assert.ok(Math.abs(convertQty(100, "ml", "g", 1.03) - 103) < 1e-9);
  assert.throws(() => convertQty(1, "un", "g"), /conversao_incompativel/);
});
test("custo unitário base a partir da compra (saco/caixa)", () => {
  assert.equal(unitCostBase(25, 5, "kg", "g"), 0.005); // R$ 25 / 5000 g
  assert.equal(unitCostBase(30, 12, "un", "un"), 2.5); // caixa com 12
  assert.equal(unitCostBase(45, 1, "kg", "g"), 0.045);
});
test("regressão brownie: custo unitário e lucro sobre o custo 0–500%", () => {
  const uc = unitCost(41.69, 15);
  assert.equal(round2(uc), 2.78);
  assert.equal(round2(priceFromMarkupPct(uc, 99)), 5.53);
  assert.equal(round2(priceFromMarkupPct(41.69, 99)), 82.96);
  assert.equal(round2(priceFromMarkupPct(uc, 500)), 16.68);
  assert.throws(() => priceFromMarkupPct(uc, 501), /fora_da_faixa/);
  assert.throws(() => priceFromMarkupPct(uc, -1), /fora_da_faixa/);
});
test("markup e margem sobre a venda são indicadores diferentes", () => {
  assert.equal(round2(marginPctFromMarkupPct(99)), 49.75);
  assert.equal(round2(marginPctFromMarkupPct(100)), 50);
});
test("slug", () => {
  assert.equal(slugify("Bolo de Cenoura c/ Chocolate!"), "bolo-de-cenoura-c-chocolate");
});
test("validação de foto por conteúdo real", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  assert.equal(sniffImage(png), "image/png");
  assert.equal(validateImage(png, "image/png"), "image/png");
  assert.throws(() => validateImage(png, "image/jpeg"), (e: any) => e.code === "foto_tipo_invalido");
  assert.throws(() => validateImage(new Uint8Array([1, 2, 3]), "image/png"), (e: any) => e.code === "foto_tipo_invalido");
  assert.throws(() => validateImage(new Uint8Array(5 * 1024 * 1024 + 1), "image/png"), (e: any) => e.code === "foto_tamanho_invalido");
});
test("trava anti-produção: PGlite só em dev/testes, sem adaptador real", () => {
  assert.throws(() => assertEnvironmentAllowed({ NODE_ENV: "production" } as NodeJS.ProcessEnv), /PGlite é exclusivo/);
  // AUTH_PROVIDER=supabase não é prova de conexão: produção
  // continua proibida até o adaptador PostgreSQL real (Etapa 2).
  assert.throws(() => assertEnvironmentAllowed({ NODE_ENV: "production", AUTH_PROVIDER: "supabase" } as NodeJS.ProcessEnv), /PGlite é exclusivo/);
  assert.doesNotThrow(() => assertEnvironmentAllowed({ NODE_ENV: "development" } as NodeJS.ProcessEnv));
});
