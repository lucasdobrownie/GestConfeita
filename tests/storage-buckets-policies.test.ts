import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../lib/db/client";

// Etapa 3, subetapa 3.3 (migrations 050/051): metadados de
// bucket por família e helpers de política. No PGlite não há
// schema storage: a 051 é no-op documentado (buckets/
// políticas provados em PostgreSQL real descartável com
// schema simulado, fora da suíte — relatório da subetapa).
// Aqui: defaults/check da 050, helpers puros, EXECUTE fechado
// e trava de inventário sobre buckets/políticas (unidade).

process.env.GESTCONFEITA_SEED_DEV = "0";
let db: Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inventory: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];

before(async () => {
  db = new Database();
  await db.waitReady();
  inventory = await import("../scripts/db-inventory.mjs" as string);
});
after(async () => { await db.close(); });

test("050: storage_bucket com default por família e check fechado", async () => {
  const rows = await admin(`
    select table_name, column_default, is_nullable
    from information_schema.columns
    where table_schema = 'public' and column_name = 'storage_bucket'
      and table_name not like '%\_operational'
    order by table_name`);
  assert.deepEqual(rows.map((r) => r.table_name), [
    "product_images", "recipe_images", "sales_attachments",
    "storefront_settings",
  ]);
  for (const r of rows) assert.equal(r.is_nullable, "NO");
  assert.match(rows[0].column_default, /company-media-private/);
  assert.match(rows[2].column_default, /company-attachments-private/);
  assert.match(rows[3].column_default, /storefront-public/);
  const checks = await admin(`
    select count(*)::int as n from pg_constraint
    where pg_get_constraintdef(oid) like '%storage_bucket =%'`);
  assert.equal(checks[0].n, 4);
});

test("051 sem schema storage: no-op, helpers puros corretos", async () => {
  const absent = await admin(
    `select to_regnamespace('storage') is null as absent`);
  assert.equal(absent[0].absent, true);
  const rows = await admin(`
    select app.storage_company_id(
             'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/produtos/x.jpg')
             as empresa,
           app.storage_company_id('sem-uuid/produtos/x.jpg')
             as invalida,
           app.storage_company_id(null) as nula,
           app.storage_bucket_kind('company-media-private')
             as midia,
           app.storage_bucket_kind('preview-company-media-private')
             as midia_preview,
           app.storage_bucket_kind('bucket-qualquer') as outro`);
  assert.equal(rows[0].empresa,
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(rows[0].invalida, null);
  assert.equal(rows[0].nula, null);
  assert.equal(rows[0].midia, "midia-privada");
  assert.equal(rows[0].midia_preview, "midia-privada");
  assert.equal(rows[0].outro, null);
});

test("051: helpers só authenticated executa", async () => {
  const rows = await admin(`
    select r.rolname,
      has_function_privilege(r.rolname,
        'app.storage_company_id(text)', 'EXECUTE') as company_id,
      has_function_privilege(r.rolname,
        'app.storage_bucket_kind(text)', 'EXECUTE') as bucket_kind
    from pg_roles r
    where r.rolname in ('anon', 'authenticated',
      'storefront_server', 'app_server', 'app_job')
    order by r.rolname`);
  for (const r of rows) {
    const expected = r.rolname === "authenticated";
    assert.equal(r.company_id, expected, r.rolname);
    assert.equal(r.bucket_kind, expected, r.rolname);
  }
});

// Trava de inventário (unidade): fotografia mínima válida +
// storage variando. evaluateGate lê vários campos; o objeto
// abaixo espelha o formato de collectInventory no essencial
// para o trecho de storage não gerar falha espúria — as
// demais invariantes são cobertas pelos testes existentes
// com inventário real coletado.
function gateWithStorage(storage: unknown) {
  const inv = {
    tablesWithoutRls: [], effective: {}, publicSchema: {},
    definerWithoutSearchPath: [], historyGrants: [],
    objectOwners: [], functionOwners: [], identityHelpers: [],
    bootstrapExecute: [], memberships: [], defaultAcl: [],
    a1: { sensitive: [], views: [] },
    subetapa28: { fnExecute: [], counterGrants: [],
                  couponLoja: {}, gucHelpers: [] },
    forceRls: [], storage,
  };
  return inventory.evaluateGate(inv);
}
const goodBuckets = (prefix = "") =>
  inventory.STORAGE_BUCKETS.map((b: any) => ({
    id: prefix + b.id, public: b.public, limit: b.limit,
    mimes: [...b.mimes],
  }));
const goodPolicies = () =>
  inventory.STORAGE_POLICIES.map((name: string) => name
    === "gestconfeita_vitrine_select"
    // 3.5 (053): única anon, SELECT estreito da vitrine.
    ? { name, cmd: "SELECT", roles: "{anon}",
        qual: "app.storage_bucket_kind(bucket_id) = "
          + "'midia-privada' and "
          + "app.is_public_storefront_object(name)",
        with_check: "" }
    : { name, cmd: name.endsWith("_select") ? "SELECT"
          : name.endsWith("_insert") ? "INSERT" : "DELETE",
        roles: "{authenticated}",
        qual: "app.storage_bucket_kind(bucket_id) is not null",
        with_check: "" });

test("trava: storage ausente é warning declarado, não sucesso", () => {
  const gate = gateWithStorage(
    { present: false, buckets: [], policies: [] });
  assert.ok(gate.warnings.some(
    (w: string) => /schema storage ausente/.test(w)));
  assert.ok(!gate.failures.some(
    (f: string) => /storage|bucket/i.test(f)));
});

test("trava: conjunto canônico e preview coerentes passam", () => {
  for (const prefix of ["", "preview-"]) {
    const gate = gateWithStorage({
      present: true, buckets: goodBuckets(prefix),
      policies: goodPolicies(),
    });
    assert.deepEqual(
      gate.failures.filter((f: string) => /storage|bucket|política/i.test(f)),
      [], prefix);
  }
});

test("trava: divergência, residual, anon e upsert reprovam", () => {
  const divergent = goodBuckets();
  divergent[1] = { ...divergent[1], public: true };
  let gate = gateWithStorage({
    present: true, buckets: divergent, policies: goodPolicies(),
  });
  assert.ok(gate.failures.some(
    (f: string) => /bucket company-media-private divergente/.test(f)));

  const mixed = [...goodBuckets(), ...goodBuckets("preview-")];
  gate = gateWithStorage({
    present: true, buckets: mixed, policies: goodPolicies(),
  });
  assert.ok(gate.failures.some(
    (f: string) => /conjunto coerente|fora do desenho/.test(f)));

  const residual = [...goodPolicies(), {
    name: "politica_aberta", cmd: "SELECT", roles: "{anon}",
    qual: "true", with_check: "",
  }, {
    name: "gestconfeita_media_update", cmd: "UPDATE",
    roles: "{authenticated}",
    qual: "app.storage_bucket_kind(bucket_id) is not null",
    with_check: "",
  }];
  gate = gateWithStorage({
    present: true, buckets: goodBuckets(), policies: residual,
  });
  assert.ok(gate.failures.some(
    (f: string) => /política residual/.test(f)));
  assert.ok(gate.failures.some(
    (f: string) => /para anon/.test(f)));
  assert.ok(gate.failures.some(
    (f: string) => /sem upsert/.test(f)));
  assert.ok(gate.failures.some(
    (f: string) => /sem escopo/.test(f)));
});
