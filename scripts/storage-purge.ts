/**
 * Etapa 3, subetapa 3.7 — purga programada de arquivos
 * (plano S9/S20): job do operador fora do ambiente web, com a
 * credencial de job própria. Simulação é o padrão; executar
 * exige --operador e --registro (JSONL append, uma linha por
 * objeto, gravada antes de seguir). Só quarentena vencida e
 * órfão confirmado são elegíveis; soft delete é só relatório
 * de retenção proposta (decisão do usuário pendente).
 *
 * Uso:
 *   npm run storage:purge -- --inventario inv.json \
 *     --destino diretorio:/tmp/buckets [--confirmados orfaos.json]
 *   npm run storage:purge -- --banco --destino provedor \
 *     --confirmados orfaos.json --executar \
 *     --operador <identificacao> --registro purga.jsonl
 *
 * Exit 0 limpo, 2 falha/hash mudou, 1 erro de uso/config.
 * Relatório e registro contêm chaves: documento interno.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { listAllBuckets } from "../lib/storage/migration";
import {
  planPurge, retentionPolicyFromEnv, runPurge,
  type OrphanConfirmation,
} from "../lib/storage/retention";
import {
  buildStore, emitReport, loadInventory, parseArgs,
} from "./storage-cli-shared";

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.execute && (!opts.operator || !opts.auditPath)) {
    throw new Error(
      "GestConfeita: --executar exige --operador e --registro " +
      "(auditoria obrigatória); sem eles, só simulação.");
  }
  const inventory = await loadInventory(opts);
  const store = buildStore(opts, opts.destination, "--destino");
  const confirmations: OrphanConfirmation[] = opts.confirmationsJson
    ? JSON.parse(readFileSync(opts.confirmationsJson, "utf8"))
    : [];
  if (!Array.isArray(confirmations)) {
    throw new Error(
      "GestConfeita: --confirmados deve ser lista JSON de órfãos.");
  }
  const plan = planPurge({
    expected: inventory.expected,
    quarantine: inventory.quarantine,
    bucketObjects: await listAllBuckets(store),
    confirmations,
    policy: retentionPolicyFromEnv(),
  });
  const report = await runPurge({
    plan, store, dryRun: !opts.execute,
    operator: opts.operator ?? undefined,
    audit: opts.auditPath
      ? (entry) => appendFileSync(
          opts.auditPath!, JSON.stringify(entry) + "\n")
      : undefined,
  });
  emitReport({ plan, report }, opts.reportPath);
  return report.clean ? 0 : 2;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
