import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// Fase 9, etapa 1 — rotas internas /api/storefront/** e públicas
// /api/loja/[slug]/** com o contexto privado de desenvolvimento
// (owner do seed dev, rotulado como exemplo). A rota pública não
// usa esse contexto: resolve a empresa pelo slug como anon.

process.env.GESTCONFEITA_DB = "memory";
(process.env as Record<string, string>).NODE_ENV = "development";
delete process.env.GESTCONFEITA_SEED_DEV;

let internal: any, catalog: any, product: any, photo: any;
let hours: any, zones: any;
before(async () => {
  internal = await import("../app/api/storefront/route");
  catalog = await import("../app/api/loja/[slug]/catalogo/route");
  product = await import(
    "../app/api/loja/[slug]/produtos/[productSlug]/route");
  photo = await import("../app/api/loja/[slug]/fotos/[imageId]/route");
  hours = await import("../app/api/storefront/hours/route");
  zones = await import("../app/api/storefront/zones/route");
});
after(async () => {
  const { __resetDbForTests } = await import("../lib/db/client");
  await __resetDbForTests();
});

const req = (url: string, body?: unknown, method = "PUT") =>
  new Request(url, {
    method: body ? method : "GET",
    headers: { "content-type": "application/json", origin: new URL(url).origin },
    body: body ? JSON.stringify(body) : undefined,
  });
const ctx = (params: Record<string, string>) =>
  ({ params: Promise.resolve(params) });

test("API da loja: configurar, ligar e ler catálogo público",
  async () => {
    const initial = await (await internal.GET()).json();
    assert.equal(initial.settings, null);
    assert.equal(initial.role, "owner");

    // Campo extra na entrada interna é recusado (estrito).
    const bad = await internal.PUT(req("http://local/api/storefront",
      { slug: "loja-dev-teste", companyId: "outra" }));
    assert.equal(bad.status, 400);

    const saved = await internal.PUT(req(
      "http://local/api/storefront", {
        slug: "loja-dev-teste",
        displayName: "Loja de desenvolvimento (exemplo)",
        pickupAddress: "Endereço de exemplo",
        isEnabled: true,
        pixKey: "pix-exemplo-teste",
        pixKeyType: "aleatoria",
        pixReceiverName: "Exemplo Teste",
      }));
    assert.equal(saved.status, 200);
    const savedJson = await saved.json();
    assert.equal(savedJson.settings.isEnabled, true);

    const hour = await hours.POST(req(
      "http://local/api/storefront/hours",
      { weekday: 1, opensAt: "09:00", closesAt: "18:00" },
      "POST"));
    assert.equal(hour.status, 201);
    const zone = await zones.POST(req(
      "http://local/api/storefront/zones",
      { name: "Centro exemplo", neighborhoods: ["Centro"],
        deliveryFee: 10 }, "POST"));
    assert.equal(zone.status, 201);

    // Catálogo público: seed é rascunho/sem preço, nada publicado.
    const pub = await catalog.GET(
      req("http://local/api/loja/loja-dev-teste/catalogo"),
      ctx({ slug: "loja-dev-teste" }));
    assert.equal(pub.status, 200);
    const pubJson = await pub.json();
    assert.deepEqual(pubJson.products, []);
    assert.equal(pubJson.hours.length, 1);
    assert.equal(pubJson.deliveryZones.length, 1);
    assert.equal(JSON.stringify(pubJson)
      .includes("pix-exemplo-teste"), false);

    // Query pública estrita: preço adulterado é recusado.
    const strict = await catalog.GET(
      req("http://local/api/loja/loja-dev-teste/catalogo?price=0.01"),
      ctx({ slug: "loja-dev-teste" }));
    assert.equal(strict.status, 400);

    // Loja inexistente/desligada e produto/foto não publicados.
    const missing = await catalog.GET(
      req("http://local/api/loja/nao-existe/catalogo"),
      ctx({ slug: "nao-existe" }));
    assert.equal(missing.status, 404);
    const missingProduct = await product.GET(
      req("http://local/api/loja/loja-dev-teste/produtos/x"),
      ctx({ slug: "loja-dev-teste", productSlug: "x" }));
    assert.equal(missingProduct.status, 404);
    const missingPhoto = await photo.GET(
      req("http://local/api/loja/loja-dev-teste/fotos/x"),
      ctx({ slug: "loja-dev-teste",
        imageId: "99999999-9999-4999-8999-999999999999" }));
    assert.equal(missingPhoto.status, 404);
  });
