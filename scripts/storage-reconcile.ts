/**
 * Etapa 3, subetapa 3.6 — reconciliação banco × disco ×
 * buckets (plano S19/S20): relatório de divergências
 * (faltante, divergente, órfão dos dois lados, quarentena)
 * sem apagar nada automaticamente. Purga/retenção é a 3.7.
 *
 * Uso (operador, fora do ambiente web):
 *   npm run storage:reconcile -- --inventario inv.json \
 *     --disco ./storage-dev [--destino diretorio:/tmp/buckets]
 *   npm run storage:reconcile -- --banco --disco ./storage-dev \
 *     --destino provedor
 *
 * Sem `--destino`, confere banco × disco. Exit 0 limpo,
 * 2 com divergência/órfão/problema, 1 erro de uso/config.
 * O relatório contém chaves de arquivo: documento interno
 * do operador, não publicar.
 */
import { listAllBuckets, reconcile } from "../lib/storage/migration";
import {
  buildDestination, buildSource, emitReport, loadInventory,
  parseArgs,
} from "./storage-cli-shared";

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  const inventory = await loadInventory(opts);
  const source = buildSource(opts);
  const bucketObjects = opts.destination
    ? await listAllBuckets(buildDestination(opts)) : null;
  const report = reconcile({
    expected: inventory.expected,
    problems: inventory.problems,
    quarantine: inventory.quarantine,
    diskObjects: source.list(),
    bucketObjects,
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
