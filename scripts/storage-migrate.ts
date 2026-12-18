/**
 * Etapa 3, subetapa 3.6 — migração de arquivos do disco
 * local para os buckets, preservando as chaves (plano S19).
 *
 * Uso (operador, fora do ambiente web):
 *   npm run storage:migrate -- --inventario inv.json \
 *     --disco ./storage-dev --destino diretorio:/tmp/buckets
 *   npm run storage:migrate -- --banco --disco ./storage-dev \
 *     --destino provedor --executar
 *
 * Sem `--executar` é dry-run (nada é copiado). Copiar nunca
 * sobrescreve objeto divergente e nada é apagado dos dois
 * lados; conflito/faltante sai no relatório com exit 2.
 * Reexecução segura: o que já confere é ignorado.
 */
import {
  listAllBuckets, planMigration, runMigration,
} from "../lib/storage/migration";
import {
  buildDestination, buildSource, emitReport, loadInventory,
  parseArgs,
} from "./storage-cli-shared";

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  const inventory = await loadInventory(opts);
  const source = buildSource(opts);
  const destination = buildDestination(opts);
  const plan = planMigration({
    expected: inventory.expected,
    diskObjects: source.list(),
    bucketObjects: await listAllBuckets(destination),
  });
  const report = await runMigration({
    plan, source, destination, dryRun: !opts.execute,
  });
  emitReport({
    ...report,
    problems: inventory.problems,
    destination: destination.kind,
  }, opts.reportPath);
  return report.clean && inventory.problems.length === 0 ? 0 : 2;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
