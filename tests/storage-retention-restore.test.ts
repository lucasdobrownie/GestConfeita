import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DirectoryBucketStore, FakeBucketStore, ProviderBucketStore,
  expectedFromRows, listAllBuckets, providerStoreConfigFromEnv,
  reconcile, type InventoryRow,
} from "../lib/storage/migration";
import {
  buildBackupManifest, planPurge, retentionPolicyFromEnv,
  runPurge, runRestore, DEFAULT_RETENTION,
} from "../lib/storage/retention";
import { sha256Hex } from "../lib/storage/validate";
import { parseArgs } from "../scripts/storage-cli-shared";

// Etapa 3, subetapa 3.7 — retenção, purga e restauração com
// dados SINTÉTICOS rotulados em diretório descartável: só
// quarentena vencida e órfão confirmado são purgáveis, soft
// delete é só relatório, execução exige registro e re-confere
// hash, restauração banco (manifesto) + arquivos coerente sem
// sobrescrever divergente. Provedor real só o descartável prova.

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = new Date("2026-12-18T12:00:00.000Z");
const png = (n: number) => Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, n, n, n,
]);
const tempRoot = (label: string) =>
  mkdtempSync(join(tmpdir(), `gestconfeita-37-${label}-`));
function row(partial: Partial<InventoryRow>): InventoryRow {
  return {
    companyId: A, family: "foto-produto",
    storageBucket: "company-media-private",
    key: `${A}/produtos/p1/foto.png`,
    sizeBytes: png(1).length, mimeType: "image/png",
    source: "product_images:sintetico-1", ...partial,
  };
}

test("política: padrões conservadores e ambiente inválido recusa", () => {
  assert.equal(DEFAULT_RETENTION.quarantineGraceHours, 24);
  assert.equal(DEFAULT_RETENTION.orphanConfirmDays, 30);
  assert.equal(
    DEFAULT_RETENTION.softDeletedDays["anexo-comprovante"], 1825);
  const custom = retentionPolicyFromEnv({
    GESTCONFEITA_RETENTION_ORPHAN_CONFIRM_DAYS: "45",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(custom.orphanConfirmDays, 45);
  assert.throws(() => retentionPolicyFromEnv({
    GESTCONFEITA_RETENTION_ORPHAN_CONFIRM_DAYS: "0",
  } as unknown as NodeJS.ProcessEnv), /entre 1 e/);
  assert.throws(() => retentionPolicyFromEnv({
    GESTCONFEITA_RETENTION_MAX_PER_RUN: "muitos",
  } as unknown as NodeJS.ProcessEnv), /inteiro/);
});

test("plano de purga: só descartável é elegível", async () => {
  const store = new FakeBucketStore();
  const liveKey = `${A}/produtos/p1/viva.png`;
  const deletedKey = `${A}/produtos/p1/excluida.png`;
  const receiptKey = `${A}/vendas/comprovante/recibo.pdf`;
  const expiredKey = `${A}/quarantine/vencida.png`;
  const freshKey = `${A}/quarantine/nova.png`;
  const orphanKey = `${B}/orfao-confirmado.png`;
  const orphanNewKey = `${B}/orfao-recente.png`;
  const orphanChangedKey = `${B}/orfao-mudou.png`;
  const orphanPlainKey = `${B}/orfao-sem-confirmacao.png`;
  for (const [kind, key, bytes] of [
    ["midia-privada", liveKey, png(1)],
    ["midia-privada", deletedKey, png(2)],
    ["anexos-privados", receiptKey, Buffer.from("%PDF-sintetico")],
    ["midia-privada", expiredKey, png(3)],
    ["midia-privada", freshKey, png(4)],
    ["midia-privada", orphanKey, png(5)],
    ["midia-privada", orphanNewKey, png(6)],
    ["midia-privada", orphanChangedKey, png(7)],
    ["midia-privada", orphanPlainKey, png(8)],
  ] as const) {
    await store.putIfAbsent(kind, key, bytes, "image/png");
  }
  const { expected } = expectedFromRows([
    row({ key: liveKey }),
    row({ key: deletedKey, deleted: true,
      deletedAt: "2026-01-01T00:00:00.000Z",
      source: "product_images:excluida" }),
    row({ family: "anexo",
      storageBucket: "company-attachments-private",
      key: receiptKey, purpose: "comprovante", deleted: true,
      deletedAt: "2026-01-01T00:00:00.000Z",
      sizeBytes: 14, mimeType: "application/pdf",
      source: "sales_attachments:comprovante" }),
  ]);
  const plan = planPurge({
    expected,
    quarantine: [
      { companyId: A, bucketKind: "midia-privada", key: expiredKey,
        status: "emitida", expiresAt: "2026-12-15T00:00:00.000Z" },
      { companyId: A, bucketKind: "midia-privada", key: freshKey,
        status: "emitida", expiresAt: "2026-12-19T00:00:00.000Z" },
    ],
    bucketObjects: await listAllBuckets(store),
    confirmations: [
      { bucketKind: "midia-privada", key: orphanKey,
        sha256: sha256Hex(png(5)),
        confirmedAt: "2026-10-01T00:00:00.000Z",
        confirmedBy: "operador-sintetico" },
      { bucketKind: "midia-privada", key: orphanNewKey,
        sha256: sha256Hex(png(6)),
        confirmedAt: "2026-12-10T00:00:00.000Z" },
      { bucketKind: "midia-privada", key: orphanChangedKey,
        sha256: sha256Hex(png(99)),
        confirmedAt: "2026-10-01T00:00:00.000Z" },
      // Confirmar arquivo vigente não o torna purgável.
      { bucketKind: "midia-privada", key: liveKey,
        sha256: sha256Hex(png(1)),
        confirmedAt: "2026-10-01T00:00:00.000Z" },
    ],
    now: NOW,
  });
  const byKey = Object.fromEntries(
    plan.entries.map((e) => [e.key, e]));
  assert.equal(byKey[liveKey], undefined);
  assert.equal(byKey[expiredKey].eligible, true);
  assert.equal(byKey[orphanKey].eligible, true);
  assert.equal(byKey[freshKey].kind, "quarentena_protegida");
  assert.equal(byKey[orphanPlainKey].eligible, false);
  assert.equal(byKey[orphanNewKey].kind, "confirmacao_invalida");
  assert.equal(byKey[orphanChangedKey].kind, "confirmacao_invalida");
  // Soft delete antigo: só relatório com data proposta.
  assert.equal(byKey[deletedKey].eligible, false);
  assert.equal(byKey[deletedKey].proposedPurgeAt,
    "2026-04-01T00:00:00.000Z");
  assert.ok(byKey[receiptKey].proposedPurgeAt! > "2030-01-01");
});

test("purga: simulação não apaga; executar exige registro e re-confere hash", async () => {
  const root = tempRoot("purga");
  try {
    const store = new DirectoryBucketStore(root);
    const expiredKey = `${A}/quarantine/vencida.png`;
    const orphanKey = `${A}/orfao.png`;
    await store.putIfAbsent(
      "midia-privada", expiredKey, png(3), "image/png");
    await store.putIfAbsent(
      "midia-privada", orphanKey, png(5), "image/png");
    const plan = planPurge({
      expected: [],
      quarantine: [{ companyId: A, bucketKind: "midia-privada",
        key: expiredKey, status: "expirada",
        expiresAt: "2026-12-01T00:00:00.000Z" }],
      bucketObjects: await listAllBuckets(store),
      confirmations: [{ bucketKind: "midia-privada", key: orphanKey,
        sha256: sha256Hex(png(5)),
        confirmedAt: "2026-10-01T00:00:00.000Z" }],
      now: NOW,
    });
    const simulated = await runPurge(
      { plan, store, dryRun: true, now: NOW });
    assert.equal(simulated.totals.simulado, 2);
    assert.equal((await listAllBuckets(store)).length, 2);
    await assert.rejects(
      runPurge({ plan, store, dryRun: false, now: NOW }),
      /registro de auditoria/);
    // Conteúdo do órfão muda entre plano e execução: não apaga.
    const orphanPath = join(root, "midia-privada", orphanKey);
    writeFileSync(orphanPath, png(42));
    const auditLines: string[] = [];
    const executed = await runPurge({
      plan, store, dryRun: false, operator: "operador-sintetico",
      audit: (e) => { auditLines.push(JSON.stringify(e)); },
      now: NOW,
    });
    assert.equal(executed.totals.removido, 1);
    assert.equal(executed.totals.hash_mudou, 1);
    assert.equal(executed.clean, false);
    assert.equal(auditLines.length, 2);
    assert.ok(!existsSync(join(root, "midia-privada", expiredKey)));
    assert.ok(existsSync(orphanPath));
    // Reexecução idempotente do que já saiu.
    const again = await runPurge({
      plan, store, dryRun: false, operator: "operador-sintetico",
      audit: () => {}, now: NOW,
    });
    assert.equal(again.totals.ja_ausente, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("purga: teto por execução adia o excedente", async () => {
  const store = new FakeBucketStore();
  const quarantine = [];
  for (let i = 0; i < 3; i++) {
    const key = `${A}/quarantine/q${i}.png`;
    await store.putIfAbsent("midia-privada", key, png(i), "image/png");
    quarantine.push({ companyId: A,
      bucketKind: "midia-privada" as const, key, status: "expirada",
      expiresAt: "2026-12-01T00:00:00.000Z" });
  }
  const plan = planPurge({
    expected: [], quarantine,
    bucketObjects: await listAllBuckets(store),
    policy: { ...DEFAULT_RETENTION, maxPerRun: 2 }, now: NOW,
  });
  const report = await runPurge({
    plan, store, dryRun: false, operator: "op",
    audit: () => {}, now: NOW,
  });
  assert.equal(report.totals.removido, 2);
  assert.equal(report.totals.adiado_teto, 1);
});

test("restauração: manifesto + arquivos coerentes em descartável", async () => {
  const backupRoot = tempRoot("backup");
  const targetRoot = tempRoot("destino");
  try {
    const backup = new DirectoryBucketStore(backupRoot);
    const fotoKey = `${A}/produtos/p1/foto.png`;
    const logoKey = `${A}/loja/logo/logo.png`;
    const anexoKey = `${B}/vendas/referencia/ref.pdf`;
    const deletedKey = `${A}/produtos/p1/excluida.png`;
    await backup.putIfAbsent(
      "midia-privada", fotoKey, png(1), "image/png");
    await backup.putIfAbsent("publico", logoKey, png(2), "image/png");
    await backup.putIfAbsent("anexos-privados", anexoKey,
      Buffer.from("%PDF-sintetico"), "application/pdf");
    await backup.putIfAbsent(
      "midia-privada", deletedKey, png(3), "image/png");
    const { expected } = expectedFromRows([
      row({ key: fotoKey, sha256: sha256Hex(png(1)) }),
      row({ family: "logo", storageBucket: "storefront-public",
        key: logoKey, source: "storefront_settings:logo" }),
      row({ companyId: B, family: "anexo",
        storageBucket: "company-attachments-private", key: anexoKey,
        purpose: "referencia", sizeBytes: 14,
        mimeType: "application/pdf",
        sha256: sha256Hex(Buffer.from("%PDF-sintetico")),
        source: "sales_attachments:ref" }),
      row({ key: deletedKey, deleted: true,
        source: "product_images:excluida" }),
      row({ key: `${A}/produtos/p2/sem-backup.png`,
        source: "product_images:sem-backup" }),
    ]);
    const manifest = buildBackupManifest({
      expected, bucketObjects: await listAllBuckets(backup), now: NOW,
    });
    assert.equal(manifest.totals.presentes, 4);
    assert.equal(manifest.totals.ausentes, 1);

    const target = new DirectoryBucketStore(targetRoot);
    const simulated = await runRestore({
      manifest, source: backup, target, dryRun: true, now: NOW,
    });
    assert.equal(simulated.totals.simulado, 3);
    assert.equal((await listAllBuckets(target)).length, 0);

    const restored = await runRestore({
      manifest, source: backup, target, dryRun: false, now: NOW,
    });
    assert.equal(restored.totals.restaurado, 3);
    assert.equal(restored.totals.sem_origem, 1);
    assert.equal(restored.totals.ignorado_excluido, 1);
    assert.deepEqual(restored.coherence.missing,
      [`midia-privada/${A}/produtos/p2/sem-backup.png`]);

    // Coerência banco (inventário) × destino restaurado.
    const check = reconcile({
      expected: expected.filter((f) => !f.deleted
        && f.key !== `${A}/produtos/p2/sem-backup.png`),
      diskObjects: [],
      bucketObjects: await listAllBuckets(target),
      now: NOW,
    });
    assert.equal(check.clean, true);

    // Reexecução idempotente; divergente nunca sobrescrito.
    const again = await runRestore({
      manifest, source: backup, target, dryRun: false, now: NOW,
    });
    assert.equal(again.totals.ja_presente, 3);
    writeFileSync(join(targetRoot, "midia-privada", fotoKey), png(99));
    const conflict = await runRestore({
      manifest, source: backup, target, dryRun: false, now: NOW,
    });
    assert.equal(conflict.totals.conflito, 1);
    assert.deepEqual(
      readFileSync(join(targetRoot, "midia-privada", fotoKey)), png(99));
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test("provedor: remoção com token de job, sem service_role", async () => {
  const calls: { url: string; method: string; body: string }[] = [];
  const fetchFn = (async (url: string, init: any) => {
    calls.push({ url: String(url), method: init.method,
      body: String(init.body ?? "") });
    assert.ok(!JSON.stringify(init.headers).includes("service_role"));
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;
  const config = providerStoreConfigFromEnv({
    NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "chave-publica-sintetica",
    GESTCONFEITA_STORAGE_JOB_TOKEN: "token-job-sintetico",
    GESTCONFEITA_STORAGE_BUCKET_PUBLIC: "storefront-public",
    GESTCONFEITA_STORAGE_BUCKET_MEDIA: "company-media-private",
    GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS:
      "company-attachments-private",
  } as unknown as NodeJS.ProcessEnv);
  const store = new ProviderBucketStore(config, fetchFn);
  const result = await store.remove(
    "midia-privada", `${A}/quarantine/vencida.png`);
  assert.equal(result, "removido");
  assert.equal(calls[0].method, "DELETE");
  assert.ok(calls[0].url.endsWith(
    "/storage/v1/object/company-media-private"));
  assert.ok(calls[0].body.includes("quarantine/vencida.png"));
});

test("CLI: argumentos da 3.7 e inventário com retenção", () => {
  const opts = parseArgs([
    "--inventario", "inv.json", "--destino", "provedor",
    "--confirmados", "orfaos.json", "--executar",
    "--operador", "op", "--registro", "purga.jsonl",
  ]);
  assert.equal(opts.execute, true);
  assert.equal(opts.operator, "op");
  assert.equal(opts.auditPath, "purga.jsonl");
  const root = tempRoot("cli");
  try {
    const invPath = join(root, "inv.json");
    mkdirSync(dirname(invPath), { recursive: true });
    writeFileSync(invPath, JSON.stringify({
      arquivos: [row({ deleted: true,
        deletedAt: "2026-01-01T00:00:00.000Z" })],
      quarentena: [],
    }));
    assert.ok(existsSync(invPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
