import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DirectoryBucketStore, DiskSourceStore, FakeBucketStore,
  ProviderBucketStore, expectedFromRows, listAllBuckets,
  planMigration, providerStoreConfigFromEnv, reconcile,
  runMigration, type InventoryRow,
} from "../lib/storage/migration";
import { sha256Hex } from "../lib/storage/validate";
import { getStorage } from "../lib/storage/index";
import {
  buildDestination, loadInventoryJson, parseArgs,
} from "../scripts/storage-cli-shared";

// Etapa 3, subetapa 3.6 — migração e reconciliação de
// arquivos com dados SINTÉTICOS rotulados: hash, idempotência,
// divergências, órfãos dos dois lados, isolamento por
// empresa, nada apagado nem sobrescrito, disco fechado fora
// de dev/test. Migração real ao provedor só o projeto
// descartável prova.

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const png = (n: number) => Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, n, n, n,
]);

function tempRoot(label: string): string {
  return mkdtempSync(join(tmpdir(), `gestconfeita-36-${label}-`));
}
function putDisk(root: string, key: string, bytes: Buffer) {
  const abs = join(root, key);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, bytes);
}
function row(partial: Partial<InventoryRow>): InventoryRow {
  return {
    companyId: A, family: "foto-produto",
    storageBucket: "company-media-private",
    key: `${A}/produtos/p1/foto.png`,
    sizeBytes: png(1).length, mimeType: "image/png",
    source: "product_images:sintetico-1", ...partial,
  };
}

test("inventário: problema relatado, nunca descartado em silêncio", () => {
  const { expected, problems } = expectedFromRows([
    row({}),
    row({ source: "product_images:chave-outra-empresa",
      key: `${B}/produtos/p1/foto.png` }),
    row({ source: "product_images:bucket-errado",
      key: `${A}/produtos/p2/foto.png`,
      storageBucket: "storefront-public" }),
    row({ source: "product_images:duplicada" }),
    row({ source: "desconhecida:1", family: "video",
      key: `${A}/videos/v.mp4` }),
    row({ source: "product_images:travessia",
      key: `${A}/../segredo.png` }),
  ]);
  assert.equal(expected.length, 1);
  assert.deepEqual(problems.map((p) => p.kind).sort(), [
    "bucket_incoerente", "chave_invalida", "chave_invalida",
    "duplicada", "familia_desconhecida",
  ]);
});

test("reconciliação: categorias, órfãos e quarentena por empresa", async () => {
  const diskRoot = tempRoot("disco");
  const destRoot = tempRoot("destino");
  try {
    const okKey = `${A}/produtos/p1/ok.png`;
    const missingKey = `${A}/produtos/p1/faltante.png`;
    const divergentKey = `${B}/produtos/p9/divergente.png`;
    const deletedKey = `${A}/produtos/p1/excluida.png`;
    const quarantineKey = `${A}/quarantine/q1.png`;
    putDisk(diskRoot, okKey, png(1));
    putDisk(diskRoot, missingKey, png(2));
    putDisk(diskRoot, divergentKey, png(3));
    putDisk(diskRoot, deletedKey, png(4));
    putDisk(diskRoot, `${A}/orfao-disco.png`, png(5));
    putDisk(diskRoot, `${A}/quarantine/sem-registro.png`, png(6));

    const dest = new DirectoryBucketStore(destRoot);
    await dest.putIfAbsent("midia-privada", okKey, png(1), "image/png");
    await dest.putIfAbsent(
      "midia-privada", divergentKey, png(99), "image/png");
    await dest.putIfAbsent(
      "midia-privada", quarantineKey, png(7), "image/png");
    await dest.putIfAbsent(
      "anexos-privados", `${B}/vendas/orfao-bucket.pdf`,
      Buffer.from("%PDF-sintetico"), "application/pdf");

    const { expected, problems } = expectedFromRows([
      row({ key: okKey, sizeBytes: png(1).length }),
      row({ key: missingKey, sizeBytes: png(2).length,
        source: "product_images:sintetico-2" }),
      row({ companyId: B, key: divergentKey,
        sizeBytes: png(3).length,
        source: "product_images:sintetico-3" }),
      row({ key: deletedKey, sizeBytes: png(4).length,
        deleted: true, source: "product_images:sintetico-4" }),
    ]);
    const report = reconcile({
      expected, problems,
      quarantine: [{
        companyId: A, bucketKind: "midia-privada",
        key: quarantineKey, status: "emitida",
        expiresAt: "2020-01-01T00:00:00.000Z",
      }],
      diskObjects: new DiskSourceStore(diskRoot).list(),
      bucketObjects: await listAllBuckets(dest),
      now: new Date("2026-12-18T00:00:00.000Z"),
    });
    const status = Object.fromEntries(
      report.files.map((f) => [f.key, f.status]));
    assert.equal(status[okKey], "ok");
    assert.equal(status[missingKey], "faltante_no_bucket");
    assert.equal(status[divergentKey], "divergente_no_bucket");
    assert.equal(status[deletedKey], "linha_excluida");
    assert.equal(report.clean, false);
    assert.equal(report.byCompany[A].ok, 1);
    assert.equal(report.byCompany[B].divergente_no_bucket, 1);
    assert.deepEqual(
      report.orphansDisk.map((o) => [o.key, o.kind]).sort(),
      [
        [`${A}/orfao-disco.png`, "orfao"],
        [`${A}/quarantine/sem-registro.png`,
          "quarentena_sem_registro"],
      ].sort());
    assert.deepEqual(
      report.orphansBucket.map((o) => [o.key, o.kind]).sort(),
      [
        [quarantineKey, "quarentena_conhecida"],
        [`${B}/vendas/orfao-bucket.pdf`, "orfao"],
      ].sort());
    assert.equal(report.quarantine.expiredPending.length, 1);

    // Banco × disco, sem destino conferido.
    const diskOnly = reconcile({
      expected, problems, quarantine: [],
      diskObjects: new DiskSourceStore(diskRoot).list(),
      bucketObjects: null,
    });
    assert.equal(
      diskOnly.files.find((f) => f.key === okKey)?.status,
      "sem_destino_conferido");
  } finally {
    rmSync(diskRoot, { recursive: true, force: true });
    rmSync(destRoot, { recursive: true, force: true });
  }
});

test("migração: preserva chave, confere hash, idempotente, sem apagar", async () => {
  const diskRoot = tempRoot("migra-disco");
  const destRoot = tempRoot("migra-destino");
  try {
    const fotoA = `${A}/produtos/p1/foto.png`;
    const fotoB = `${B}/produtos/p1/foto.png`;
    const logoA = `${A}/loja/logo/logo.png`;
    const anexoA = `${A}/vendas/comprovante/pedido/o1/comp.png`;
    const excluida = `${A}/produtos/p1/excluida.png`;
    const semOrigem = `${A}/produtos/p1/sem-origem.png`;
    const origemDivergente =
      `${A}/vendas/comprovante/pedido/o2/comp.png`;
    const destinoDivergente = `${B}/produtos/p2/foto.png`;
    putDisk(diskRoot, fotoA, png(1));
    putDisk(diskRoot, fotoB, png(2));
    putDisk(diskRoot, logoA, png(3));
    putDisk(diskRoot, anexoA, png(4));
    putDisk(diskRoot, excluida, png(5));
    putDisk(diskRoot, origemDivergente, png(6));
    putDisk(diskRoot, destinoDivergente, png(7));
    putDisk(diskRoot, `${A}/orfao.png`, png(8));

    const dest = new DirectoryBucketStore(destRoot);
    await dest.putIfAbsent(
      "midia-privada", destinoDivergente, png(70), "image/png");
    await dest.putIfAbsent(
      "anexos-privados", `${B}/orfao-bucket.png`, png(9),
      "image/png");

    const { expected } = expectedFromRows([
      row({ key: fotoA }),
      row({ companyId: B, key: fotoB, sizeBytes: png(2).length,
        source: "product_images:sintetico-b" }),
      row({ family: "logo", key: logoA,
        storageBucket: "storefront-public",
        sizeBytes: png(3).length,
        source: `storefront_settings:${A}` }),
      row({ family: "anexo", key: anexoA,
        storageBucket: "company-attachments-private",
        sizeBytes: png(4).length, sha256: sha256Hex(png(4)),
        source: "sales_attachments:sintetico-1" }),
      row({ key: excluida, deleted: true,
        sizeBytes: png(5).length,
        source: "product_images:sintetico-excluida" }),
      row({ key: semOrigem, source: "product_images:sem-origem" }),
      row({ family: "anexo", key: origemDivergente,
        storageBucket: "company-attachments-private",
        sizeBytes: png(6).length, sha256: sha256Hex(png(60)),
        source: "sales_attachments:origem-divergente" }),
      row({ companyId: B, key: destinoDivergente,
        sizeBytes: png(7).length,
        source: "product_images:destino-divergente" }),
    ]);
    const source = new DiskSourceStore(diskRoot);
    const makePlan = async () => planMigration({
      expected, diskObjects: source.list(),
      bucketObjects: await listAllBuckets(dest),
    });

    // Dry-run não copia nada.
    const dry = await runMigration({
      plan: await makePlan(), source, destination: dest,
      dryRun: true,
    });
    assert.equal(dry.totals.simulado, 4);
    assert.equal(existsSync(
      join(destRoot, "midia-privada", fotoA)), false);

    const first = await runMigration({
      plan: await makePlan(), source, destination: dest,
      dryRun: false,
    });
    assert.equal(first.totals.copiado, 4);
    assert.equal(first.totals.conflito, 2);
    assert.equal(first.totals.sem_origem, 1);
    assert.equal(first.clean, false);
    // Chave preservada, bucket por família, hash idêntico.
    assert.equal(sha256Hex(readFileSync(
      join(destRoot, "midia-privada", fotoA))), sha256Hex(png(1)));
    assert.equal(sha256Hex(readFileSync(
      join(destRoot, "publico", logoA))), sha256Hex(png(3)));
    assert.equal(sha256Hex(readFileSync(
      join(destRoot, "anexos-privados", anexoA))),
      sha256Hex(png(4)));
    // Isolamento: mesmo nome, empresas distintas, bytes distintos.
    assert.equal(sha256Hex(readFileSync(
      join(destRoot, "midia-privada", fotoB))), sha256Hex(png(2)));
    // Divergente no destino NÃO foi sobrescrito; excluída não
    // migrou; órfãos dos dois lados continuam onde estavam.
    assert.equal(sha256Hex(readFileSync(
      join(destRoot, "midia-privada", destinoDivergente))),
      sha256Hex(png(70)));
    assert.equal(existsSync(
      join(destRoot, "midia-privada", excluida)), false);
    assert.equal(existsSync(join(diskRoot, `${A}/orfao.png`)), true);
    assert.equal(existsSync(join(
      destRoot, "anexos-privados", `${B}/orfao-bucket.png`)), true);
    assert.equal(existsSync(join(diskRoot, fotoA)), true);

    // Reexecução segura: nada copia de novo.
    const second = await runMigration({
      plan: await makePlan(), source, destination: dest,
      dryRun: false,
    });
    assert.equal(second.totals.copiado ?? 0, 0);
    assert.equal(second.totals.ignorado, 5);
    assert.equal(second.totals.conflito, 2);
  } finally {
    rmSync(diskRoot, { recursive: true, force: true });
    rmSync(destRoot, { recursive: true, force: true });
  }
});

test("destino falso rotulado e provedor com fetch injetado", async () => {
  const fake = new FakeBucketStore();
  assert.equal(fake.kind, "falso-teste");
  assert.equal(await fake.putIfAbsent(
    "midia-privada", `${A}/produtos/p1/f.png`, png(1),
    "image/png"), "criado");
  assert.equal(await fake.putIfAbsent(
    "midia-privada", `${A}/produtos/p1/f.png`, png(2),
    "image/png"), "ja-existe");
  assert.equal(sha256Hex(await fake.get(
    "midia-privada", `${A}/produtos/p1/f.png`)), sha256Hex(png(1)));

  const calls: { url: string; init: any }[] = [];
  const objects = new Map<string, Buffer>([
    [`${A}/produtos/p1/f.png`, png(1)],
  ]);
  const fetchFn = async (url: any, init: any = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u.includes("/object/list/")) {
      const { prefix } = JSON.parse(init.body);
      if (!prefix) {
        return Response.json([{ name: A, id: null }]);
      }
      if (prefix === A) {
        return Response.json([{ name: "produtos", id: null }]);
      }
      if (prefix === `${A}/produtos`) {
        return Response.json([{ name: "p1", id: null }]);
      }
      return Response.json([{ name: "f.png", id: "obj-1" }]);
    }
    if (init.method === "POST" && u.includes("/object/")) {
      const key = u.split("/object/")[1].split("/").slice(1).join("/");
      if (objects.has(key)) {
        return new Response(
          JSON.stringify({ message: "The resource already exists" }),
          { status: 400 });
      }
      objects.set(key, Buffer.from(init.body));
      return Response.json({ Key: key });
    }
    const key = u.split("/object/")[1].split("/").slice(1).join("/");
    const bytes = objects.get(key);
    return bytes
      ? new Response(new Uint8Array(bytes))
      : new Response("not found", { status: 404 });
  };
  const store = new ProviderBucketStore({
    url: "https://projeto-descartavel.exemplo",
    anonKey: "chave-publica-sintetica",
    buckets: {
      "publico": "storefront-public",
      "midia-privada": "company-media-private",
      "anexos-privados": "company-attachments-private",
    },
    jobToken: "token-de-job-sintetico",
  }, fetchFn as typeof fetch);
  const listed = await store.list("midia-privada");
  assert.deepEqual(listed.map((o) => o.key),
    [`${A}/produtos/p1/f.png`]);
  assert.equal(listed[0].sha256, sha256Hex(png(1)));
  assert.equal(await store.putIfAbsent(
    "midia-privada", `${A}/produtos/p1/f.png`, png(2),
    "image/png"), "ja-existe");
  assert.equal(await store.putIfAbsent(
    "midia-privada", `${A}/produtos/p1/nova.png`, png(3),
    "image/png"), "criado");
  const upload = calls.find((c) => c.init.method === "POST"
    && c.url.includes("/object/company-media-private/"));
  assert.equal(upload?.init.headers["x-upsert"], "false");
  assert.equal(upload?.init.headers.authorization,
    "Bearer token-de-job-sintetico");
  assert.ok(!JSON.stringify(calls).includes("service_role"));
});

test("configuração do operador recusa chave mestra e incompleto", () => {
  const complete = {
    NEXT_PUBLIC_SUPABASE_URL: "https://projeto-descartavel.exemplo",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "chave-publica-sintetica",
    GESTCONFEITA_STORAGE_JOB_TOKEN: "token-de-job-sintetico",
    GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
    GESTCONFEITA_STORAGE_BUCKET_MEDIA: "company-media-private",
    GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS:
      "company-attachments-private",
  } as unknown as NodeJS.ProcessEnv;
  assert.equal(
    providerStoreConfigFromEnv(complete).jobToken,
    "token-de-job-sintetico");
  assert.throws(() => providerStoreConfigFromEnv({
    ...complete, SUPABASE_SERVICE_ROLE_KEY: "proibida",
  }), /service_role/);
  const { GESTCONFEITA_STORAGE_JOB_TOKEN: _omit, ...semToken } =
    complete;
  assert.throws(
    () => providerStoreConfigFromEnv(semToken as NodeJS.ProcessEnv),
    /JOB_TOKEN/);
  assert.throws(() => providerStoreConfigFromEnv({
    ...complete,
    GESTCONFEITA_STORAGE_BUCKET_MEDIA: "storefront-public",
  }), /distintos/);
});

test("CLI: argumentos, inventário JSON filtrado e guardas", () => {
  assert.throws(() => parseArgs([]), /inventário obrigatório/);
  assert.throws(
    () => parseArgs(["--inventario", "x.json", "--banco"]),
    /não os dois/);
  assert.throws(
    () => parseArgs(["--inventario", "x.json", "--empresa", "abc"]),
    /UUID/);
  const root = tempRoot("cli");
  try {
    const inventoryPath = join(root, "inventario.json");
    writeFileSync(inventoryPath, JSON.stringify({
      arquivos: [
        row({}),
        row({ companyId: B, key: `${B}/produtos/p1/foto.png`,
          source: "product_images:sintetico-b" }),
      ],
      quarentena: [{
        companyId: A, bucketKind: "midia-privada",
        key: `${A}/quarantine/q.png`, status: "emitida",
        expiresAt: null,
      }],
    }));
    const loaded = loadInventoryJson(inventoryPath, A);
    assert.equal(loaded.expected.length, 1);
    assert.equal(loaded.expected[0].companyId, A);
    assert.equal(loaded.quarantine.length, 1);

    const disk = join(root, "disco");
    mkdirSync(disk, { recursive: true });
    const opts = parseArgs([
      "--inventario", inventoryPath, "--disco", disk,
      "--destino", `diretorio:${join(disk, "dentro")}`,
    ]);
    assert.throws(() => buildDestination(opts), /dentro do disco/);
    const ok = parseArgs([
      "--inventario", inventoryPath, "--disco", disk,
      "--destino", `diretorio:${join(root, "buckets")}`,
    ]);
    assert.equal(buildDestination(ok).kind, "diretorio-teste");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("disco fechado fora de dev/test (confirmação da 3.6)", () => {
  const prod = {
    GESTCONFEITA_ENV: "production", NODE_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: "https://projeto-descartavel.exemplo",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "chave-publica-sintetica",
    GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
    GESTCONFEITA_STORAGE_BUCKET_MEDIA: "company-media-private",
    GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS:
      "company-attachments-private",
  } as NodeJS.ProcessEnv;
  const storage = getStorage(prod);
  assert.equal(storage.kind, "provedor");
  assert.throws(
    () => storage.put("foto-produto", `${A}/produtos/p1/f.png`,
      png(1)), /sem fallback para disco/);
  assert.throws(() => getStorage({
    ...prod, GESTCONFEITA_STORAGE_DIR: "./storage-dev",
  }), /variável de disco/);
  assert.throws(() => getStorage({
    NODE_ENV: "production",
  } as NodeJS.ProcessEnv), /proibido|explícito/);
  assert.equal(getStorage({
    NODE_ENV: "test", GESTCONFEITA_STORAGE_DIR: "/tmp/gc-36",
  } as NodeJS.ProcessEnv).kind, "local");
});
