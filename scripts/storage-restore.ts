/**
 * Etapa 3, subetapa 3.7 — manifesto de backup e restauração
 * de arquivos (plano S21). O backup do banco do provedor não
 * cobre os objetos; o manifesto (inventário + hash) e a cópia
 * dos buckets são a outra metade do corte.
 *
 * Gerar manifesto:
 *   npm run storage:restore -- --inventario inv.json \
 *     --destino diretorio:/tmp/buckets --relatorio manifesto.json
 * Restaurar (simulação por padrão; --executar copia):
 *   npm run storage:restore -- --inventario inv.json \
 *     --manifesto manifesto.json \
 *     --origem diretorio:/backup/buckets \
 *     --destino diretorio:/tmp/buckets-novos [--executar]
 *
 * Nunca sobrescreve objeto divergente; hash conferido na
 * origem e no destino; coerência manifesto × destino ao final.
 * Exit 0 limpo, 2 conflito/ausência, 1 erro de uso/config.
 */
import { readFileSync } from "node:fs";
import { listAllBuckets } from "../lib/storage/migration";
import {
  buildBackupManifest, runRestore, type BackupManifest,
} from "../lib/storage/retention";
import {
  buildStore, emitReport, loadInventory,
  parseArgs,
} from "./storage-cli-shared";

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  const inventory = await loadInventory(opts);
  if (!opts.manifestJson) {
    // Modo manifesto: fotografia banco × buckets atuais.
    const store = buildStore(opts, opts.destination, "--destino");
    const manifest = buildBackupManifest({
      expected: inventory.expected,
      bucketObjects: await listAllBuckets(store),
    });
    emitReport(manifest, opts.reportPath);
    return manifest.totals.ausentes === 0 ? 0 : 2;
  }
  const manifest = JSON.parse(
    readFileSync(opts.manifestJson, "utf8")) as BackupManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error("GestConfeita: manifesto inválido.");
  }
  const source = buildStore(opts, opts.source, "--origem");
  const target = buildStore(opts, opts.destination, "--destino");
  const report = await runRestore({
    manifest, source, target, dryRun: !opts.execute,
    includeDeleted: opts.includeDeleted,
  });
  emitReport(report, opts.reportPath);
  return report.clean ? 0 : 2;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
