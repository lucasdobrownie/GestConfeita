/**
 * Etapa 3, subetapa 3.6 — base comum dos CLIs do operador
 * de migração/reconciliação de arquivos (plano S19/S9).
 * Roda fora do ambiente web, com credencial própria:
 * inventário do banco pela conexão do migrador
 * (MIGRATION_DATABASE_URL, nunca impressa) ou JSON exportado;
 * destino provedor pelo token de job
 * (GESTCONFEITA_STORAGE_JOB_TOKEN), nunca service_role.
 * Nada aqui apaga arquivo: divergência vira relatório.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DirectoryBucketStore, DiskSourceStore, ProviderBucketStore,
  diskRootExists, expectedFromRows, providerStoreConfigFromEnv,
  type BucketStore, type ExpectedFile, type InventoryProblem,
  type InventoryRow, type QuarantineRef,
} from "../lib/storage/migration";

export interface CliOptions {
  diskRoot: string;
  inventoryJson: string | null;
  useDatabase: boolean;
  companyId: string | null;
  destination: string | null;
  reportPath: string | null;
  execute: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    diskRoot: process.env.GESTCONFEITA_STORAGE_DIR
      || join(process.cwd(), "storage-dev"),
    inventoryJson: null,
    useDatabase: false,
    companyId: null,
    destination: null,
    reportPath: null,
    execute: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value) throw new Error(`GestConfeita: ${arg} exige valor.`);
      return value;
    };
    switch (arg) {
      case "--disco": opts.diskRoot = next(); break;
      case "--inventario": opts.inventoryJson = next(); break;
      case "--banco": opts.useDatabase = true; break;
      case "--empresa": opts.companyId = next(); break;
      case "--destino": opts.destination = next(); break;
      case "--relatorio": opts.reportPath = next(); break;
      case "--executar": opts.execute = true; break;
      case "--dry-run": opts.execute = false; break;
      default:
        throw new Error(`GestConfeita: argumento desconhecido ${arg}.`);
    }
  }
  if (opts.inventoryJson && opts.useDatabase) {
    throw new Error(
      "GestConfeita: use --inventario OU --banco, não os dois.");
  }
  if (!opts.inventoryJson && !opts.useDatabase) {
    throw new Error(
      "GestConfeita: inventário obrigatório: --inventario <json> " +
      "ou --banco (MIGRATION_DATABASE_URL do operador).");
  }
  if (opts.companyId
    && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(opts.companyId)) {
    throw new Error("GestConfeita: --empresa exige UUID válido.");
  }
  return opts;
}

export interface LoadedInventory {
  expected: ExpectedFile[];
  problems: InventoryProblem[];
  quarantine: QuarantineRef[];
}

function fromRows(
  rows: InventoryRow[], quarantine: QuarantineRef[],
  companyId: string | null,
): LoadedInventory {
  const filtered = companyId
    ? rows.filter((r) => r.companyId === companyId) : rows;
  const { expected, problems } = expectedFromRows(filtered);
  return {
    expected, problems,
    quarantine: companyId
      ? quarantine.filter((q) => q.companyId === companyId)
      : quarantine,
  };
}

export function loadInventoryJson(
  path: string, companyId: string | null,
): LoadedInventory {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    arquivos?: InventoryRow[]; quarentena?: QuarantineRef[];
  };
  if (!Array.isArray(parsed.arquivos)) {
    throw new Error(
      "GestConfeita: inventário JSON sem lista `arquivos`.");
  }
  return fromRows(
    parsed.arquivos, parsed.quarentena ?? [], companyId);
}

/**
 * Inventário direto do banco com a conexão do migrador
 * (operador, fora da web): lê as quatro tabelas de arquivo e
 * os registros de quarentena. URL nunca impressa; pooler em
 * modo transação e remoto sem TLS são recusados, como no
 * migrador (2.2).
 */
export async function loadInventoryDatabase(
  env: NodeJS.ProcessEnv, companyId: string | null,
): Promise<LoadedInventory> {
  const url = env.MIGRATION_DATABASE_URL;
  if (!url) {
    throw new Error(
      "GestConfeita: MIGRATION_DATABASE_URL ausente — inventário " +
      "do banco usa a conexão do migrador/operador, fora do " +
      "ambiente da aplicação.");
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch {
    throw new Error("GestConfeita: MIGRATION_DATABASE_URL inválida.");
  }
  if (parsed.port === "6543") {
    throw new Error(
      "GestConfeita: pooler em modo transação (6543) recusado; " +
      "use conexão direta/session do migrador.");
  }
  const local = ["localhost", "127.0.0.1", "::1"]
    .includes(parsed.hostname);
  const sslmode = parsed.searchParams.get("sslmode");
  if (!local && !["require", "verify-ca", "verify-full"]
    .includes(sslmode ?? "")) {
    throw new Error(
      "GestConfeita: banco remoto exige sslmode=require|verify-*.");
  }
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const where = companyId ? "where company_id = $1" : "";
    const params = companyId ? [companyId] : [];
    const rows: InventoryRow[] = [];
    const collect = async (
      sql: string, family: string, table: string,
    ) => {
      const result = await client.query(sql, params);
      for (const r of result.rows) {
        rows.push({
          companyId: r.company_id, family,
          storageBucket: r.storage_bucket, key: r.storage_path,
          sizeBytes: r.size_bytes, sha256: r.sha256 ?? null,
          mimeType: r.mime_type ?? null,
          deleted: r.deleted_at != null,
          source: `${table}:${r.id ?? r.company_id}`,
        });
      }
    };
    await collect(
      `select id, company_id, storage_path, storage_bucket,
              mime_type, size_bytes, deleted_at
         from public.product_images ${where}`,
      "foto-produto", "product_images");
    await collect(
      `select id, company_id, storage_path, storage_bucket,
              mime_type, size_bytes, deleted_at
         from public.recipe_images ${where}`,
      "foto-receita", "recipe_images");
    await collect(
      `select id, company_id, storage_path, storage_bucket,
              mime_type, size_bytes, sha256, deleted_at
         from public.sales_attachments ${where}`,
      "anexo", "sales_attachments");
    await collect(
      `select company_id, logo_storage_path as storage_path,
              storage_bucket, null::text as mime_type,
              null::int as size_bytes, null::timestamptz as deleted_at
         from public.storefront_settings
        where logo_storage_path is not null
          ${companyId ? "and company_id = $1" : ""}`,
      "logo", "storefront_settings");
    const q = await client.query(
      `select company_id, bucket_kind, quarantine_key, status,
              expires_at
         from public.storage_upload_quarantine ${where}`, params);
    const quarantine: QuarantineRef[] = q.rows.map((r: any) => ({
      companyId: r.company_id, bucketKind: r.bucket_kind,
      key: r.quarantine_key, status: r.status,
      expiresAt: r.expires_at
        ? new Date(r.expires_at).toISOString() : null,
    }));
    return fromRows(rows, quarantine, null);
  } finally {
    await client.end();
  }
}

export async function loadInventory(
  opts: CliOptions, env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedInventory> {
  return opts.inventoryJson
    ? loadInventoryJson(opts.inventoryJson, opts.companyId)
    : loadInventoryDatabase(env, opts.companyId);
}

export function buildSource(opts: CliOptions): DiskSourceStore {
  if (!diskRootExists(opts.diskRoot)) {
    throw new Error(
      `GestConfeita: disco de origem não encontrado: ` +
      `${opts.diskRoot} (use --disco).`);
  }
  return new DiskSourceStore(resolve(opts.diskRoot));
}

/**
 * Destino: `diretorio:<caminho>` (prova local rotulada) ou
 * `provedor` (token de job do operador). Diretório dentro do
 * disco de origem, ou contendo-o, é recusado.
 */
export function buildDestination(
  opts: CliOptions, env: NodeJS.ProcessEnv = process.env,
): BucketStore {
  if (!opts.destination) {
    throw new Error(
      "GestConfeita: --destino obrigatório " +
      "(diretorio:<caminho> ou provedor).");
  }
  if (opts.destination === "provedor") {
    return new ProviderBucketStore(providerStoreConfigFromEnv(env));
  }
  if (opts.destination.startsWith("diretorio:")) {
    const root = resolve(opts.destination.slice("diretorio:".length));
    const disk = resolve(opts.diskRoot);
    if (root === disk || root.startsWith(disk + "/")
      || disk.startsWith(root + "/")) {
      throw new Error(
        "GestConfeita: destino em diretório não pode ficar " +
        "dentro do disco de origem nem contê-lo.");
    }
    return new DirectoryBucketStore(root);
  }
  throw new Error(
    `GestConfeita: --destino desconhecido: ${opts.destination}.`);
}

export function emitReport(
  report: unknown, reportPath: string | null,
): void {
  const json = JSON.stringify(report, null, 2);
  if (reportPath) writeFileSync(reportPath, json + "\n");
  console.log(json);
}
