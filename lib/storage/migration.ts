/**
 * Etapa 3, subetapa 3.6 — migração e reconciliação de
 * arquivos (plano S19): inventário banco × disco × buckets
 * com conferência por hash, subida preservando a mesma chave
 * (`{company_id}/…`), idempotência/reexecução segura e
 * relatório de divergências. NADA é apagado automaticamente
 * e objeto divergente no destino NUNCA é sobrescrito:
 * faltante, divergente e órfão dos dois lados entram no
 * relatório para decisão humana (purga/retenção é a 3.7).
 *
 * Quem opera é job/operador fora do ambiente web (plano S9):
 * credencial própria de job para o Storage e conexão de
 * migrador para ler o inventário do banco. Nenhuma chave
 * service_role é aceita e nenhum token/URL com senha é
 * impresso. O relatório contém chaves de arquivo (dado
 * sensível, 045/046): é documento interno do operador,
 * nunca resposta de API nem log público.
 *
 * Migração real para o provedor (listagem, imposição de
 * limite/MIME, egress do hash, erros do serviço) só se prova
 * em projeto descartável do provedor; aqui o cliente REST é
 * o documentado publicamente e as provas usam disco
 * temporário, destino em diretório e falso rotulado.
 */
import {
  existsSync, mkdirSync, readdirSync, readFileSync,
  statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { sha256Hex } from "@/lib/storage/validate";
import {
  assertStorageKey, FAMILY_BUCKET,
  type StorageBucketKind, type StorageFamily,
} from "@/lib/storage/types";

/** Nome lógico canônico gravado em `storage_bucket` (050). */
export const LOGICAL_BUCKET: Record<StorageBucketKind, string> = {
  "publico": "storefront-public",
  "midia-privada": "company-media-private",
  "anexos-privados": "company-attachments-private",
};
const KIND_BY_LOGICAL: Record<string, StorageBucketKind> =
  Object.fromEntries(Object.entries(LOGICAL_BUCKET)
    .map(([kind, logical]) => [logical, kind as StorageBucketKind]));

export interface ExpectedFile {
  companyId: string;
  family: StorageFamily;
  bucketKind: StorageBucketKind;
  key: string;
  sizeBytes: number | null;
  /** Hash gravado no banco quando existe (anexo/quarentena). */
  sha256: string | null;
  mimeType: string | null;
  /** Linha com soft delete: arquivo é retenção (3.7). */
  deleted: boolean;
  /** Quando o soft delete aconteceu (retenção proposta). */
  deletedAt: string | null;
  /** Finalidade do anexo (referencia/comprovante), se houver. */
  purpose: string | null;
  /** Origem no banco, ex. `product_images:<id>`. */
  source: string;
}

export interface QuarantineRef {
  companyId: string;
  bucketKind: StorageBucketKind;
  key: string;
  status: string;
  expiresAt: string | null;
  updatedAt?: string | null;
}

export interface ObjectInfo {
  /** null = disco local (namespace único, sem bucket). */
  bucketKind: StorageBucketKind | null;
  key: string;
  sizeBytes: number;
  sha256: string;
  modifiedAt?: string | null;
}

/** Linha crua do inventário (banco ou JSON do operador). */
export interface InventoryRow {
  companyId: string;
  family: string;
  storageBucket: string | null;
  key: string;
  sizeBytes?: number | null;
  sha256?: string | null;
  mimeType?: string | null;
  deleted?: boolean;
  deletedAt?: string | null;
  purpose?: string | null;
  source: string;
}

export interface InventoryProblem {
  kind: "chave_invalida" | "bucket_incoerente" | "familia_desconhecida"
    | "duplicada";
  source: string;
  key: string;
  detail: string;
}

const FAMILIES: StorageFamily[] =
  ["foto-produto", "foto-receita", "logo", "anexo"];

/**
 * Converte linhas do banco em inventário esperado, sem
 * descartar problema em silêncio: chave fora do caminho da
 * empresa, bucket incoerente com a família e chave duplicada
 * no mesmo bucket viram problema relatado, não arquivo
 * migrável.
 */
export function expectedFromRows(rows: InventoryRow[]): {
  expected: ExpectedFile[]; problems: InventoryProblem[];
} {
  const expected: ExpectedFile[] = [];
  const problems: InventoryProblem[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!FAMILIES.includes(row.family as StorageFamily)) {
      problems.push({ kind: "familia_desconhecida", source: row.source,
        key: row.key, detail: `família ${row.family}` });
      continue;
    }
    const family = row.family as StorageFamily;
    const bucketKind = FAMILY_BUCKET[family];
    try {
      assertStorageKey(row.key);
      if (!row.key.startsWith(`${row.companyId}/`)) {
        throw new Error("chave fora do caminho da empresa");
      }
    } catch (e) {
      problems.push({ kind: "chave_invalida", source: row.source,
        key: row.key, detail: (e as Error).message });
      continue;
    }
    if (row.storageBucket
      && KIND_BY_LOGICAL[row.storageBucket] !== bucketKind) {
      problems.push({ kind: "bucket_incoerente", source: row.source,
        key: row.key,
        detail: `storage_bucket=${row.storageBucket} não é o bucket ` +
          `da família ${family} (${LOGICAL_BUCKET[bucketKind]})` });
      continue;
    }
    const id = `${bucketKind}/${row.key}`;
    if (seen.has(id)) {
      problems.push({ kind: "duplicada", source: row.source,
        key: row.key, detail: "mesma chave já inventariada no bucket" });
      continue;
    }
    seen.add(id);
    expected.push({
      companyId: row.companyId, family, bucketKind, key: row.key,
      sizeBytes: row.sizeBytes ?? null,
      sha256: row.sha256 ?? null,
      mimeType: row.mimeType ?? null,
      deleted: row.deleted ?? false,
      deletedAt: row.deletedAt ?? null,
      purpose: row.purpose ?? null,
      source: row.source,
    });
  }
  return { expected, problems };
}

export type FileStatus =
  | "ok" | "faltante_no_bucket" | "divergente_no_bucket"
  | "faltante_no_disco" | "divergente_no_disco"
  | "linha_excluida" | "sem_destino_conferido";

export interface FileFinding {
  companyId: string;
  family: StorageFamily;
  bucketKind: StorageBucketKind;
  key: string;
  source: string;
  status: FileStatus;
  detail: string;
}

export interface OrphanFinding {
  bucketKind: StorageBucketKind | null;
  key: string;
  sizeBytes: number;
  sha256: string;
  kind: "orfao" | "quarentena_conhecida" | "quarentena_sem_registro";
  detail: string;
}

export interface ReconcileReport {
  generatedAt: string;
  totals: Record<string, number>;
  byCompany: Record<string, Record<string, number>>;
  byFamily: Record<string, Record<string, number>>;
  files: FileFinding[];
  orphansDisk: OrphanFinding[];
  orphansBucket: OrphanFinding[];
  quarantine: {
    refs: number; present: number; missing: number;
    expiredPending: QuarantineRef[];
  };
  problems: InventoryProblem[];
  /** true só sem divergência, órfão nem problema. */
  clean: boolean;
}

function bump(
  bag: Record<string, Record<string, number>>,
  group: string, status: string,
) {
  bag[group] ??= {};
  bag[group][status] = (bag[group][status] ?? 0) + 1;
}

function matchesExpected(
  file: ExpectedFile, object: ObjectInfo | undefined,
  disk: ObjectInfo | undefined,
): { ok: boolean; detail: string } {
  if (!object) return { ok: false, detail: "ausente" };
  if (file.sha256 && object.sha256 !== file.sha256) {
    return { ok: false,
      detail: "hash difere do gravado no banco" };
  }
  if (file.sizeBytes != null && object.sizeBytes !== file.sizeBytes) {
    return { ok: false,
      detail: `tamanho ${object.sizeBytes} ≠ banco ${file.sizeBytes}` };
  }
  if (!file.sha256 && disk && object.sha256 !== disk.sha256) {
    return { ok: false, detail: "hash difere do disco de origem" };
  }
  return { ok: true, detail: file.sha256
    ? "hash confere com o banco"
    : disk ? "hash confere com o disco" : "tamanho confere" };
}

/**
 * Reconcilia banco × disco × buckets. `bucketObjects` null =
 * destino não conferido (só banco × disco). Órfão nunca é
 * apagado aqui; quarentena com registro não é órfão.
 */
export function reconcile(input: {
  expected: ExpectedFile[];
  problems?: InventoryProblem[];
  quarantine?: QuarantineRef[];
  diskObjects: ObjectInfo[];
  bucketObjects: ObjectInfo[] | null;
  now?: Date;
}): ReconcileReport {
  const now = input.now ?? new Date();
  const diskByKey = new Map(input.diskObjects.map((o) => [o.key, o]));
  const bucketById = input.bucketObjects
    ? new Map(input.bucketObjects.map(
        (o) => [`${o.bucketKind}/${o.key}`, o]))
    : null;
  const files: FileFinding[] = [];
  const totals: Record<string, number> = {};
  const byCompany: ReconcileReport["byCompany"] = {};
  const byFamily: ReconcileReport["byFamily"] = {};
  const record = (f: FileFinding) => {
    files.push(f);
    totals[f.status] = (totals[f.status] ?? 0) + 1;
    bump(byCompany, f.companyId, f.status);
    bump(byFamily, f.family, f.status);
  };

  for (const file of input.expected) {
    const disk = diskByKey.get(file.key);
    const base = {
      companyId: file.companyId, family: file.family,
      bucketKind: file.bucketKind, key: file.key, source: file.source,
    };
    if (file.deleted) {
      record({ ...base, status: "linha_excluida",
        detail: "soft delete; arquivo é retenção/purga da 3.7, " +
          `disco=${disk ? "presente" : "ausente"}` });
      continue;
    }
    if (bucketById) {
      const object = bucketById.get(`${file.bucketKind}/${file.key}`);
      if (!object) {
        record({ ...base, status: "faltante_no_bucket",
          detail: disk ? "presente no disco, ausente no bucket"
            : "ausente no bucket e no disco" });
        continue;
      }
      const check = matchesExpected(file, object, disk);
      record({ ...base,
        status: check.ok ? "ok" : "divergente_no_bucket",
        detail: check.detail });
      continue;
    }
    if (!disk) {
      record({ ...base, status: "faltante_no_disco",
        detail: "linha sem arquivo no disco de origem" });
      continue;
    }
    const check = matchesExpected(file, disk, undefined);
    record({ ...base,
      status: check.ok ? "sem_destino_conferido"
        : "divergente_no_disco",
      detail: check.ok
        ? "presente no disco; bucket não conferido" : check.detail });
  }

  const expectedKeys = new Set(input.expected.map((f) => f.key));
  const expectedIds = new Set(
    input.expected.map((f) => `${f.bucketKind}/${f.key}`));
  const quarantine = input.quarantine ?? [];
  const quarantineIds = new Set(
    quarantine.map((q) => `${q.bucketKind}/${q.key}`));
  const quarantineKeys = new Set(quarantine.map((q) => q.key));

  const classifyOrphan = (
    object: ObjectInfo, known: boolean,
  ): OrphanFinding => {
    const isQuarantine = object.key.includes("/quarantine/");
    return {
      bucketKind: object.bucketKind, key: object.key,
      sizeBytes: object.sizeBytes, sha256: object.sha256,
      kind: known ? "quarentena_conhecida"
        : isQuarantine ? "quarentena_sem_registro" : "orfao",
      detail: known
        ? "objeto de quarentena com registro (3.4)"
        : isQuarantine
          ? "chave de quarentena sem registro no banco"
          : "objeto sem linha correspondente no banco",
    };
  };
  const orphansDisk = input.diskObjects
    .filter((o) => !expectedKeys.has(o.key))
    .map((o) => classifyOrphan(o, quarantineKeys.has(o.key)));
  const orphansBucket = (input.bucketObjects ?? [])
    .filter((o) => !expectedIds.has(`${o.bucketKind}/${o.key}`))
    .map((o) => classifyOrphan(
      o, quarantineIds.has(`${o.bucketKind}/${o.key}`)));

  const presentIds = new Set([
    ...input.diskObjects.map((o) => o.key),
    ...(input.bucketObjects ?? []).map((o) => o.key),
  ]);
  const expiredPending = quarantine.filter((q) =>
    (q.status === "emitida" || q.status === "confirmando")
    && q.expiresAt != null && new Date(q.expiresAt) <= now);

  const problems = input.problems ?? [];
  const divergent = files.some((f) =>
    f.status !== "ok" && f.status !== "linha_excluida"
    && f.status !== "sem_destino_conferido");
  const realOrphans = [...orphansDisk, ...orphansBucket]
    .some((o) => o.kind !== "quarentena_conhecida");
  return {
    generatedAt: now.toISOString(),
    totals, byCompany, byFamily, files,
    orphansDisk, orphansBucket,
    quarantine: {
      refs: quarantine.length,
      present: quarantine.filter((q) => presentIds.has(q.key)).length,
      missing: quarantine.filter((q) => !presentIds.has(q.key)).length,
      expiredPending,
    },
    problems,
    clean: !divergent && !realOrphans && problems.length === 0,
  };
}

// ----------------------------------------------------------------
// Lojas de objetos para migração (origem disco; destino bucket)
// ----------------------------------------------------------------

export interface BucketStore {
  readonly kind: string;
  list(bucketKind: StorageBucketKind): Promise<ObjectInfo[]>;
  get(bucketKind: StorageBucketKind, key: string): Promise<Buffer>;
  /** Cria sem sobrescrever; existente devolve "ja-existe". */
  putIfAbsent(
    bucketKind: StorageBucketKind, key: string,
    bytes: Uint8Array, contentType: string,
  ): Promise<"criado" | "ja-existe">;
  /**
   * Remove UM objeto (3.7): só a purga auditada chama, após
   * re-conferir o hash; ausente devolve "ja-ausente".
   */
  remove(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<"removido" | "ja-ausente">;
}

function safeJoin(root: string, key: string): string {
  assertStorageKey(key);
  const abs = resolve(join(root, key));
  if (!abs.startsWith(resolve(root) + sep)) {
    throw new Error(`GestConfeita: chave fora da raiz (${key}).`);
  }
  return abs;
}

function walkDisk(root: string): ObjectInfo[] {
  if (!existsSync(root)) return [];
  const out: ObjectInfo[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile()) {
        const bytes = readFileSync(join(dir, entry.name));
        out.push({ bucketKind: null, key: rel,
          sizeBytes: bytes.length, sha256: sha256Hex(bytes),
          modifiedAt: statSync(join(dir, entry.name))
            .mtime.toISOString() });
      }
    }
  };
  walk(root, "");
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** Origem: disco local de development/test (somente leitura). */
export class DiskSourceStore {
  readonly kind = "disco-origem" as const;
  constructor(private readonly root: string) {}
  list(): ObjectInfo[] { return walkDisk(this.root); }
  get(key: string): Buffer {
    return readFileSync(safeJoin(this.root, key));
  }
}

/**
 * Destino em diretório (`{raiz}/{bucket}/{chave}`): prova
 * local rotulada do procedimento, sem provedor. Nunca apaga
 * nem sobrescreve (`wx`).
 */
export class DirectoryBucketStore implements BucketStore {
  readonly kind = "diretorio-teste" as const;
  constructor(private readonly root: string) {}
  async list(bucketKind: StorageBucketKind): Promise<ObjectInfo[]> {
    return walkDisk(join(this.root, bucketKind))
      .map((o) => ({ ...o, bucketKind }));
  }
  async get(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<Buffer> {
    return readFileSync(safeJoin(join(this.root, bucketKind), key));
  }
  async putIfAbsent(
    bucketKind: StorageBucketKind, key: string,
    bytes: Uint8Array, _contentType: string,
  ): Promise<"criado" | "ja-existe"> {
    const abs = safeJoin(join(this.root, bucketKind), key);
    if (existsSync(abs)) return "ja-existe";
    mkdirSync(dirname(abs), { recursive: true });
    try {
      writeFileSync(abs, bytes, { flag: "wx" });
      return "criado";
    } catch (e: any) {
      if (e?.code === "EEXIST") return "ja-existe";
      throw e;
    }
  }
  async remove(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<"removido" | "ja-ausente"> {
    const abs = safeJoin(join(this.root, bucketKind), key);
    if (!existsSync(abs)) return "ja-ausente";
    unlinkSync(abs);
    return "removido";
  }
}

/** Destino falso em memória, rotulado, só para testes. */
export class FakeBucketStore implements BucketStore {
  readonly kind = "falso-teste" as const;
  readonly objects = new Map<string, Buffer>();
  private id(bucketKind: StorageBucketKind, key: string) {
    assertStorageKey(key);
    return `${bucketKind}/${key}`;
  }
  async list(bucketKind: StorageBucketKind): Promise<ObjectInfo[]> {
    return [...this.objects.entries()]
      .filter(([id]) => id.startsWith(`${bucketKind}/`))
      .map(([id, bytes]) => ({
        bucketKind, key: id.slice(bucketKind.length + 1),
        sizeBytes: bytes.length, sha256: sha256Hex(bytes),
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }
  async get(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<Buffer> {
    const found = this.objects.get(this.id(bucketKind, key));
    if (!found) throw new Error(`arquivo_nao_encontrado: ${key}`);
    return Buffer.from(found);
  }
  async putIfAbsent(
    bucketKind: StorageBucketKind, key: string,
    bytes: Uint8Array, _contentType: string,
  ): Promise<"criado" | "ja-existe"> {
    const id = this.id(bucketKind, key);
    if (this.objects.has(id)) return "ja-existe";
    this.objects.set(id, Buffer.from(bytes));
    return "criado";
  }
  async remove(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<"removido" | "ja-ausente"> {
    return this.objects.delete(this.id(bucketKind, key))
      ? "removido" : "ja-ausente";
  }
}

export interface ProviderStoreConfig {
  url: string;
  anonKey: string;
  buckets: Record<StorageBucketKind, string>;
  /** Credencial de job (S9), fora do ambiente web. */
  jobToken: string;
}

/**
 * Configuração do destino provedor a partir do ambiente do
 * OPERADOR (não da aplicação): exige URL, chave pública, os
 * três buckets nomeados e o token de job; recusa chave
 * service_role e bucket único legado, como a aplicação.
 */
export function providerStoreConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ProviderStoreConfig {
  for (const key of [
    "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_KEY",
    "SUPABASE_SECRET_KEY",
    "SERVICE_ROLE_KEY",
  ]) {
    if (env[key]) {
      throw new Error(
        `GestConfeita: ${key} presente — migração usa credencial ` +
        "de job própria (GESTCONFEITA_STORAGE_JOB_TOKEN), nunca " +
        "chave service_role.");
    }
  }
  if (env.SUPABASE_STORAGE_BUCKET) {
    throw new Error(
      "GestConfeita: SUPABASE_STORAGE_BUCKET (bucket único) não " +
      "é aceito — desenho de três buckets (S1).");
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const jobToken = env.GESTCONFEITA_STORAGE_JOB_TOKEN;
  const buckets = {
    "publico": env.GESTCONFEITA_STORAGE_BUCKET_PUBLIC,
    "midia-privada": env.GESTCONFEITA_STORAGE_BUCKET_MEDIA,
    "anexos-privados": env.GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS,
  } as Record<StorageBucketKind, string | undefined>;
  const missing = [
    ...(!url ? ["NEXT_PUBLIC_SUPABASE_URL"] : []),
    ...(!anonKey ? ["NEXT_PUBLIC_SUPABASE_ANON_KEY"] : []),
    ...(!jobToken ? ["GESTCONFEITA_STORAGE_JOB_TOKEN"] : []),
    ...Object.entries(buckets)
      .filter(([, v]) => !v).map(([k]) => `bucket ${k}`),
  ];
  if (missing.length) {
    throw new Error(
      "GestConfeita: destino provedor incompleto, faltando: " +
      missing.join(", ") + ". Sem fallback.");
  }
  if (new Set(Object.values(buckets)).size !== 3) {
    throw new Error(
      "GestConfeita: os três buckets precisam ser distintos (S1).");
  }
  let parsed: URL;
  try { parsed = new URL(url!); } catch {
    throw new Error("GestConfeita: NEXT_PUBLIC_SUPABASE_URL inválida.");
  }
  const local = ["localhost", "127.0.0.1", "::1"]
    .includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !local) {
    throw new Error(
      "GestConfeita: NEXT_PUBLIC_SUPABASE_URL remota exige https.");
  }
  return {
    url: url!, anonKey: anonKey!, jobToken: jobToken!,
    buckets: buckets as Record<StorageBucketKind, string>,
  };
}

/**
 * Destino provedor via REST documentado, com token de job.
 * Listagem pagina e desce prefixos; hash é conferido
 * baixando o objeto (egress real a dimensionar no provedor
 * descartável). Upload sempre `x-upsert: false`.
 */
export class ProviderBucketStore implements BucketStore {
  readonly kind = "provedor" as const;
  constructor(
    private readonly config: ProviderStoreConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}
  private base(): string {
    return `${this.config.url.replace(/\/$/, "")}/storage/v1`;
  }
  private headers(extra: Record<string, string> = {}): HeadersInit {
    return {
      apikey: this.config.anonKey,
      authorization: `Bearer ${this.config.jobToken}`,
      ...extra,
    };
  }
  private async ok(res: Response, what: string): Promise<Response> {
    if (res.ok) return res;
    throw new Error(
      `GestConfeita: Storage recusou ${what} (HTTP ${res.status}).`);
  }
  async list(bucketKind: StorageBucketKind): Promise<ObjectInfo[]> {
    const bucket = this.config.buckets[bucketKind];
    const keys: string[] = [];
    const walk = async (prefix: string): Promise<void> => {
      const limit = 1000;
      for (let offset = 0; ; offset += limit) {
        const res = await this.ok(await this.fetchFn(
          `${this.base()}/object/list/${bucket}`, {
            method: "POST",
            headers: this.headers(
              { "content-type": "application/json" }),
            body: JSON.stringify({
              prefix, limit, offset,
              sortBy: { column: "name", order: "asc" },
            }),
          }), "listar objetos");
        const entries = await res.json() as {
          name: string; id: string | null;
        }[];
        for (const entry of entries) {
          const key = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.id == null) await walk(key);
          else keys.push(key);
        }
        if (entries.length < limit) break;
      }
    };
    await walk("");
    const out: ObjectInfo[] = [];
    for (const key of keys.sort()) {
      const bytes = await this.get(bucketKind, key);
      out.push({ bucketKind, key, sizeBytes: bytes.length,
        sha256: sha256Hex(bytes) });
    }
    return out;
  }
  async get(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<Buffer> {
    assertStorageKey(key);
    const bucket = this.config.buckets[bucketKind];
    const res = await this.ok(await this.fetchFn(
      `${this.base()}/object/${bucket}/${key}`,
      { headers: this.headers() }), "baixar objeto");
    return Buffer.from(await res.arrayBuffer());
  }
  async putIfAbsent(
    bucketKind: StorageBucketKind, key: string,
    bytes: Uint8Array, contentType: string,
  ): Promise<"criado" | "ja-existe"> {
    assertStorageKey(key);
    const bucket = this.config.buckets[bucketKind];
    const res = await this.fetchFn(
      `${this.base()}/object/${bucket}/${key}`, {
        method: "POST",
        headers: this.headers({
          "content-type": contentType, "x-upsert": "false",
        }),
        body: Buffer.from(bytes),
      });
    if (res.ok) return "criado";
    if (res.status === 409 || res.status === 400) {
      // Duplicado com upsert desligado: quem decide é a
      // conferência de hash de quem chamou, nunca sobrescrever.
      const body = await res.text().catch(() => "");
      if (/duplicate|already exists/i.test(body)) return "ja-existe";
    }
    throw new Error(
      "GestConfeita: Storage recusou subir objeto " +
      `(HTTP ${res.status}).`);
  }

  async remove(
    bucketKind: StorageBucketKind, key: string,
  ): Promise<"removido" | "ja-ausente"> {
    assertStorageKey(key);
    const bucket = this.config.buckets[bucketKind];
    const res = await this.fetchFn(
      `${this.base()}/object/${bucket}`, {
        method: "DELETE",
        headers: this.headers(
          { "content-type": "application/json" }),
        body: JSON.stringify({ prefixes: [key] }),
      });
    if (res.ok) return "removido";
    if (res.status === 404) return "ja-ausente";
    throw new Error(
      "GestConfeita: Storage recusou remover objeto " +
      `(HTTP ${res.status}).`);
  }
}

// ----------------------------------------------------------------
// Plano e execução da migração
// ----------------------------------------------------------------

export type MigrationAction =
  | "copiar" | "ja_presente" | "conflito_destino"
  | "conflito_origem" | "sem_origem" | "linha_excluida";

export interface MigrationPlanEntry {
  file: ExpectedFile;
  action: MigrationAction;
  detail: string;
}

export function planMigration(input: {
  expected: ExpectedFile[];
  diskObjects: ObjectInfo[];
  bucketObjects: ObjectInfo[];
}): MigrationPlanEntry[] {
  const diskByKey = new Map(input.diskObjects.map((o) => [o.key, o]));
  const bucketById = new Map(input.bucketObjects.map(
    (o) => [`${o.bucketKind}/${o.key}`, o]));
  return input.expected.map((file) => {
    if (file.deleted) {
      return { file, action: "linha_excluida" as const,
        detail: "soft delete não migra; retenção é a 3.7" };
    }
    const disk = diskByKey.get(file.key);
    const dest = bucketById.get(`${file.bucketKind}/${file.key}`);
    if (dest) {
      const check = matchesExpected(file, dest, disk);
      return check.ok
        ? { file, action: "ja_presente" as const,
            detail: `destino já confere (${check.detail})` }
        : { file, action: "conflito_destino" as const,
            detail: `destino diverge (${check.detail}); ` +
              "nunca sobrescrever — decisão humana" };
    }
    if (!disk) {
      return { file, action: "sem_origem" as const,
        detail: "ausente no disco e no bucket" };
    }
    const origin = matchesExpected(file, disk, undefined);
    if (!origin.ok) {
      return { file, action: "conflito_origem" as const,
        detail: `disco diverge do banco (${origin.detail}); ` +
          "não subir arquivo que não confere" };
    }
    return { file, action: "copiar" as const,
      detail: "subir preservando a chave, conferindo hash" };
  });
}

export interface MigrationResultEntry {
  companyId: string;
  family: StorageFamily;
  bucketKind: StorageBucketKind;
  key: string;
  action: MigrationAction;
  outcome: "copiado" | "simulado" | "ignorado" | "conflito"
    | "sem_origem" | "falhou";
  detail: string;
}

export interface MigrationReport {
  generatedAt: string;
  dryRun: boolean;
  totals: Record<string, number>;
  entries: MigrationResultEntry[];
  /** true sem conflito, sem origem e sem falha. */
  clean: boolean;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", pdf: "application/pdf",
};

/**
 * Executa o plano: copia preservando a chave, confere o hash
 * no destino depois de subir e nunca apaga nem sobrescreve.
 * Reexecução segura: o que já confere vira `ja_presente`.
 */
export async function runMigration(input: {
  plan: MigrationPlanEntry[];
  source: DiskSourceStore;
  destination: BucketStore;
  dryRun: boolean;
  now?: Date;
}): Promise<MigrationReport> {
  const entries: MigrationResultEntry[] = [];
  for (const step of input.plan) {
    const { file } = step;
    const base = {
      companyId: file.companyId, family: file.family,
      bucketKind: file.bucketKind, key: file.key,
      action: step.action,
    };
    if (step.action === "ja_presente"
      || step.action === "linha_excluida") {
      entries.push({ ...base, outcome: "ignorado",
        detail: step.detail });
      continue;
    }
    if (step.action === "conflito_destino"
      || step.action === "conflito_origem") {
      entries.push({ ...base, outcome: "conflito",
        detail: step.detail });
      continue;
    }
    if (step.action === "sem_origem") {
      entries.push({ ...base, outcome: "sem_origem",
        detail: step.detail });
      continue;
    }
    if (input.dryRun) {
      entries.push({ ...base, outcome: "simulado",
        detail: "dry-run: nada foi copiado" });
      continue;
    }
    try {
      const bytes = input.source.get(file.key);
      const sourceHash = sha256Hex(bytes);
      const ext = file.key.split(".").pop()?.toLowerCase() ?? "";
      const created = await input.destination.putIfAbsent(
        file.bucketKind, file.key, bytes,
        file.mimeType ?? MIME_BY_EXT[ext]
          ?? "application/octet-stream");
      const landed = await input.destination.get(
        file.bucketKind, file.key);
      const landedHash = sha256Hex(landed);
      if (landedHash !== sourceHash) {
        entries.push({ ...base, outcome: "conflito",
          detail: created === "ja-existe"
            ? "destino já existia com outro conteúdo; " +
              "nada foi sobrescrito"
            : "hash no destino difere da origem após subir" });
        continue;
      }
      entries.push({ ...base,
        outcome: created === "criado" ? "copiado" : "ignorado",
        detail: created === "criado"
          ? "copiado e hash conferido no destino"
          : "já existia idêntico no destino (corrida/reexecução)" });
    } catch (e) {
      entries.push({ ...base, outcome: "falhou",
        detail: (e as Error).message });
    }
  }
  const totals: Record<string, number> = {};
  for (const entry of entries) {
    totals[entry.outcome] = (totals[entry.outcome] ?? 0) + 1;
  }
  return {
    generatedAt: (input.now ?? new Date()).toISOString(),
    dryRun: input.dryRun, totals, entries,
    clean: entries.every((e) =>
      e.outcome === "copiado" || e.outcome === "ignorado"
      || e.outcome === "simulado"),
  };
}

/** Lista todos os buckets do destino (três kinds). */
export async function listAllBuckets(
  store: BucketStore,
): Promise<ObjectInfo[]> {
  const kinds: StorageBucketKind[] =
    ["publico", "midia-privada", "anexos-privados"];
  const out: ObjectInfo[] = [];
  for (const kind of kinds) out.push(...await store.list(kind));
  return out;
}

/** Tamanho em disco de um diretório de origem (relatório). */
export function diskRootExists(root: string): boolean {
  return existsSync(root) && statSync(root).isDirectory();
}
