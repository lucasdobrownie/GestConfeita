import { test } from "node:test";
import assert from "node:assert/strict";
import {
  availabilityStatus, contrastRatio, effectiveLeadTimeHours,
  effectiveMaxQty, findHourOverlap, findZoneOverlap, maskPixKey,
  storefrontPermissions, validateAddonGroupConfig,
  validateAddonSelection, validatePixKey, validateStorefrontColors,
  validateStorefrontSlug, variantPublicationIssues,
} from "../lib/domain/storefront";
import {
  parseOrThrow, storefrontPublicCatalogQuerySchema,
  storefrontSettingsSchema,
} from "../lib/validation";

// Fase 9, etapa 1 — domínio puro da loja (plano §2.1/§2.2/§3.1/§3.2).

test("slug: formato, tamanho e palavras reservadas", () => {
  assert.equal(validateStorefrontSlug("minha-confeitaria"), null);
  assert.match(validateStorefrontSlug("Minha Loja")!, /minúsculas/);
  assert.match(validateStorefrontSlug("ab")!, /3 a 63/);
  assert.match(validateStorefrontSlug("api")!, /reservado/);
  assert.match(validateStorefrontSlug("loja")!, /reservado/);
  assert.match(validateStorefrontSlug("admin")!, /reservado/);
  assert.match(validateStorefrontSlug("-loja")!, /minúsculas/);
});

test("contraste WCAG: par legível passa, par apagado é recusado", () => {
  assert.ok(contrastRatio("#3b2416", "#fff8ef") > 4.5);
  assert.ok(contrastRatio("#ffffff", "#fff8ef") < 4.5);
  assert.equal(
    validateStorefrontColors("#3b2416", "#fff8ef"), null);
  assert.match(
    validateStorefrontColors("#ffffff", "#fff8ef")!,
    /Contraste insuficiente/);
  assert.match(validateStorefrontColors("marrom", "#fff8ef")!,
    /#RRGGBB/);
});

test("máscara de Pix e matriz de papéis", () => {
  assert.equal(maskPixKey("chave-secreta-1234"), "••••1234");
  assert.equal(maskPixKey("abc"), "••••");
  assert.equal(maskPixKey(null), null);
  assert.deepEqual(storefrontPermissions("owner"), {
    canConfigure: true, canReadOperational: true,
    canReadPix: true, canReadSensitiveValues: true });
  assert.deepEqual(storefrontPermissions("admin"),
    storefrontPermissions("owner"));
  assert.deepEqual(storefrontPermissions("member"), {
    canConfigure: false, canReadOperational: true,
    canReadPix: false, canReadSensitiveValues: false });
  assert.deepEqual(storefrontPermissions("viewer"), {
    canConfigure: false, canReadOperational: false,
    canReadPix: false, canReadSensitiveValues: false });
});

const baseFacts = {
  storeEnabled: true, productPublished: true,
  productStatus: "ativo", variantActive: true, price: 40,
  categoryActive: true, flavorActive: true,
  saleMode: "sob_encomenda" as const, stockControlled: false,
  hasPublishedRecipe: true, hasKnownLeadTime: false,
};

test("chave Pix conferida pela forma do tipo", () => {
  assert.equal(validatePixKey("12345678901", "cpf"), null);
  assert.match(validatePixKey("123", "cpf")!, /11 dígitos/);
  assert.equal(validatePixKey("12345678000199", "cnpj"), null);
  assert.equal(validatePixKey("loja@exemplo.com", "email"), null);
  assert.match(validatePixKey("loja@", "email")!, /inválida/);
  assert.equal(validatePixKey("+5581999990000", "telefone"), null);
  assert.equal(validatePixKey("chave-aleatoria-123", "aleatoria"),
    null);
});

test("pré-requisitos de publicação viram pendências acionáveis", () => {
  assert.deepEqual(variantPublicationIssues(baseFacts), []);
  const codes = (patch: any) =>
    variantPublicationIssues({ ...baseFacts, ...patch })
      .map((i) => i.code);
  assert.deepEqual(codes({ storeEnabled: false }), ["loja_desligada"]);
  assert.deepEqual(codes({ productPublished: false }),
    ["produto_nao_publicado"]);
  assert.deepEqual(codes({ productStatus: "rascunho" }),
    ["produto_nao_ativo"]);
  assert.deepEqual(codes({ variantActive: false }),
    ["variacao_inativa"]);
  assert.deepEqual(codes({ price: 0 }), ["preco_ausente"]);
  assert.deepEqual(codes({ price: null }), ["preco_ausente"]);
  assert.deepEqual(codes({ categoryActive: false }),
    ["categoria_inativa"]);
  assert.deepEqual(codes({ categoryActive: null }), []);
  assert.deepEqual(codes({ flavorActive: false }),
    ["sabor_inativo"]);
  assert.deepEqual(codes({ flavorActive: null }), []);
  // Pronta entrega sem controle de saldo não publica.
  assert.deepEqual(codes({ saleMode: "pronta_entrega" }),
    ["estoque_nao_controlado"]);
  assert.deepEqual(codes({ saleMode: "pronta_entrega",
    stockControlled: true }), []);
  // Sob encomenda: ficha publicada OU tempo conhecido.
  assert.deepEqual(codes({ hasPublishedRecipe: false }),
    ["sem_ficha_nem_tempo"]);
  assert.deepEqual(codes({ hasPublishedRecipe: false,
    hasKnownLeadTime: true }), []);
  for (const issue of variantPublicationIssues(
    { ...baseFacts, storeEnabled: false, price: null }))
    assert.ok(issue.action.length > 0);
});

test("disponibilidade segura sem saldo exato nem promessa indevida", () => {
  const pronta = (qty: number, show = true, threshold = 5) =>
    availabilityStatus({ saleMode: "pronta_entrega",
      availableQty: qty, showLowStock: show,
      lowStockThreshold: threshold, capacityConfigured: false,
      acceptWithoutCapacity: false });
  assert.equal(pronta(0), "esgotado");
  assert.equal(pronta(-2), "esgotado");
  assert.equal(pronta(3), "ultimas_unidades");
  assert.equal(pronta(5), "ultimas_unidades");
  assert.equal(pronta(6), "disponivel");
  assert.equal(pronta(3, false), "disponivel");
  const sob = (capacity: boolean, accept: boolean) =>
    availabilityStatus({ saleMode: "sob_encomenda",
      availableQty: null, showLowStock: true,
      lowStockThreshold: 5, capacityConfigured: capacity,
      acceptWithoutCapacity: accept });
  assert.equal(sob(true, false), "sob_encomenda");
  assert.equal(sob(false, true), "sob_encomenda");
  assert.equal(sob(false, false), "sob_encomenda_a_confirmar");
});

test("teto e antecedência efetivos", () => {
  assert.equal(effectiveMaxQty(null, null), null);
  assert.equal(effectiveMaxQty(10, null), 10);
  assert.equal(effectiveMaxQty(null, 4), 4);
  assert.equal(effectiveMaxQty(10, 4), 4);
  assert.equal(effectiveLeadTimeHours({ storeMinHours: 24,
    productLeadHours: 48, overrideHours: null }), 48);
  assert.equal(effectiveLeadTimeHours({ storeMinHours: 24,
    productLeadHours: 48, overrideHours: 12 }), 24);
  assert.equal(effectiveLeadTimeHours({ storeMinHours: 0,
    productLeadHours: null, overrideHours: null }), 0);
});

test("horário sobreposto só para o mesmo atendimento", () => {
  const a = { id: "1", weekday: 1, opensAt: "09:00",
    closesAt: "18:00", allowsPickup: true, allowsDelivery: false };
  const overlap = { id: "2", weekday: 1, opensAt: "17:00",
    closesAt: "20:00", allowsPickup: true, allowsDelivery: true };
  const otherService = { ...overlap, allowsPickup: false };
  const otherDay = { ...overlap, weekday: 2 };
  const adjacent = { ...overlap, opensAt: "18:00" };
  assert.ok(findHourOverlap(a, [overlap]));
  assert.equal(findHourOverlap(a, [otherService]), null);
  assert.equal(findHourOverlap(a, [otherDay]), null);
  assert.equal(findHourOverlap(a, [adjacent]), null);
  assert.equal(findHourOverlap(a, [{ ...overlap, isActive: false }]),
    null);
});

test("zona sobreposta por bairro normalizado ou CEP", () => {
  const a = { id: "1", name: "Centro",
    neighborhoods: ["São José"], cepRanges: [] };
  assert.ok(findZoneOverlap(a, [{ id: "2", name: "Outra",
    neighborhoods: ["sao jose"], cepRanges: [] }]));
  assert.equal(findZoneOverlap(a, [{ id: "2", name: "Outra",
    neighborhoods: ["Boa Viagem"], cepRanges: [] }]), null);
  const cep = { id: "1", name: "CEP", neighborhoods: [],
    cepRanges: [{ start: "50000000", end: "50099999" }] };
  assert.ok(findZoneOverlap(cep, [{ id: "2", name: "Outra",
    neighborhoods: [],
    cepRanges: [{ start: "50050000", end: "50100000" }] }]));
  assert.equal(findZoneOverlap(cep, [{ id: "2", name: "Outra",
    neighborhoods: [],
    cepRanges: [{ start: "50100000", end: "50199999" }] }]), null);
});

test("adicionais: configuração e seleção mínimo/máximo", () => {
  assert.equal(validateAddonGroupConfig(
    { minChoices: 0, maxChoices: 1 }), null);
  assert.match(validateAddonGroupConfig(
    { minChoices: 2, maxChoices: 1 })!, /mínimo/);
  const groups = [
    { id: "g1", name: "Cobertura", minChoices: 1, maxChoices: 2,
      optionIds: ["a", "b", "c"] },
    { id: "g2", name: "Embalagem", minChoices: 0, maxChoices: 1,
      optionIds: ["d", "e"] },
  ];
  assert.equal(validateAddonSelection(groups, ["a"]), null);
  assert.equal(validateAddonSelection(groups, ["a", "b", "d"]), null);
  assert.match(validateAddonSelection(groups, [])!,
    /pelo menos 1/);
  assert.match(validateAddonSelection(groups, ["a", "b", "c"])!,
    /no máximo 2/);
  assert.match(validateAddonSelection(groups, ["a", "d", "e"])!,
    /no máximo 1/);
  assert.match(validateAddonSelection(groups, ["a", "a"])!,
    /repetido/);
  assert.match(validateAddonSelection(groups, ["x"])!,
    /desconhecido/);
});

test("schemas estritos recusam campo extra público e interno", () => {
  assert.throws(() => parseOrThrow(
    storefrontPublicCatalogQuerySchema,
    { q: "bolo", price: 0.01 }), /dados_invalidos|Unrecognized/);
  assert.throws(() => parseOrThrow(
    storefrontPublicCatalogQuerySchema,
    { companyId: "x" }));
  assert.deepEqual(parseOrThrow(
    storefrontPublicCatalogQuerySchema, {}),
    { q: "", categoria: "" });
  assert.throws(() => parseOrThrow(storefrontSettingsSchema,
    { slug: "minha-loja", companyId: "outra" }));
  assert.throws(() => parseOrThrow(storefrontSettingsSchema,
    { slug: "minha-loja", role: "owner" }));
});
