/**
 * Etapa 3, subetapa 3.7 — retenção, purga e restauração
 * (plano S9/S20/S21). Job do operador, fora do ambiente web,
 * com a credencial de job própria da 3.6 — nunca service_role
 * e nunca a sessão da aplicação.
 *
 * Prazos: o usuário ainda NÃO decidiu a retenção das
 * famílias. Os padrões abaixo são conservadores, configuráveis
 * por ambiente do operador e declarados como decisão a validar
 * no relatório da 3.7. Nesta subetapa a purga executável alcança
 * SOMENTE o descartável pelo desenho: quarentena vencida (com
 * graça) e órfão CONFIRMADO pelo operador (confirmação com
 * hash, envelhecida pelo prazo de confirmação e ainda idêntica).
 * Arquivo de linha com soft delete é só relatado com a data
 * proposta — nunca apagado aqui. Simulação é o padrão; executar
 * exige registro de auditoria (quem chama grava cada linha) e o
 * hash é re-conferido imediatamente antes de remover.
 *
 * Restauração: manifesto exportável (inventário do banco +
 * hash de cada objeto) e cópia sem sobrescrever divergente,
 * com conferência de hash e coerência banco × bucket ao final.
 * O backup do banco do provedor não cobre os objetos (só
 * metadados) — manifesto + cópia dos buckets são a outra metade.
 */
import { sha256Hex } from "@/lib/storage/validate";
import {
  assertStorageKey, type StorageBucketKind, type StorageFamily,
} from "@/lib/storage/types";
import type {
  BucketStore, ExpectedFile, ObjectInfo, QuarantineRef,
} from "@/lib/storage/migration";

export interface RetentionPolicy {
  /** Graça após o vencimento da quarentena (h). Padrão 24. */
  quarantineGraceHours: number;
  /** Idade mínima da confirmação de órfão (dias). Padrão 30. */
  orphanConfirmDays: number;
  /** Teto de remoções por execução. Padrão 500. */
  maxPerRun: number;
  /**
   * Retenção PROPOSTA pós soft delete (dias), só relatório
   * nesta subetapa — decisão do usuário pendente.
   */
  softDeletedDays: Record<string, number>;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  quarantineGraceHours: 24,
  orphanConfirmDays: 30,
  maxPerRun: 500,
  softDeletedDays: {
    "foto-produto": 90,
    "foto-receita": 90,
    "logo": 90,
    "anexo-referencia": 90,
    // Comprovante é prova de pagamento: proposta longa.
    "anexo-comprovante": 1825,
    "anexo": 1825,
  },
};

function intEnv(
  env: NodeJS.ProcessEnv, name: string,
  fallback: number, min: number, max: number,
): number {
  const raw = env[name];
  if (raw == null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `GestConfeita: ${name} deve ser inteiro entre ${min} e ${max}.`);
  }
  return value;
}

/** Política do operador por ambiente; inválida recusa (fail-closed). */
export function retentionPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RetentionPolicy {
  const d = DEFAULT_RETENTION;
  return {
    quarantineGraceHours: intEnv(env,
      "GESTCONFEITA_RETENTION_QUARANTINE_GRACE_HOURS",
      d.quarantineGraceHours, 0, 24 * 30),
    orphanConfirmDays: intEnv(env,
      "GESTCONFEITA_RETENTION_ORPHAN_CONFIRM_DAYS",
      d.orphanConfirmDays, 1, 3650),
    maxPerRun: intEnv(env,
      "GESTCONFEITA_RETENTION_MAX_PER_RUN", d.maxPerRun, 1, 100000),
    softDeletedDays: {
      "foto-produto": intEnv(env,
        "GESTCONFEITA_RETENTION_SOFT_DELETED_MEDIA_DAYS",
        d.softDeletedDays["foto-produto"], 1, 36500),
      "foto-receita": intEnv(env,
        "GESTCONFEITA_RETENTION_SOFT_DELETED_MEDIA_DAYS",
        d.softDeletedDays["foto-receita"], 1, 36500),
      "logo": intEnv(env,
        "GESTCONFEITA_RETENTION_SOFT_DELETED_MEDIA_DAYS",
        d.softDeletedDays["logo"], 1, 36500),
      "anexo-referencia": intEnv(env,
        "GESTCONFEITA_RETENTION_SOFT_DELETED_REFERENCE_DAYS",
        d.softDeletedDays["anexo-referencia"], 1, 36500),
      "anexo-comprovante": intEnv(env,
        "GESTCONFEITA_RETENTION_SOFT_DELETED_RECEIPT_DAYS",
        d.softDeletedDays["anexo-comprovante"], 1, 36500),
      "anexo": intEnv(env,
        "GESTCONFEITA_RETENTION_SOFT_DELETED_RECEIPT_DAYS",
        d.softDeletedDays["anexo"], 1, 36500),
    },
  };
}

export interface OrphanConfirmation {
  bucketKind: StorageBucketKind;
  key: string;
  sha256: string;
  /** Quando o operador confirmou o órfão (ISO). */
  confirmedAt: string;
  confirmedBy?: string;
}

export type PurgeKind =
  | "quarentena_vencida" | "orfao_confirmado"
  | "orfao_sem_confirmacao" | "confirmacao_invalida"
  | "linha_excluida_retencao" | "quarentena_protegida";

export interface PurgeEntry {
  bucketKind: StorageBucketKind;
  key: string;
  companyId: string | null;
  kind: PurgeKind;
  /** Só quarentena vencida e órfão confirmado são elegíveis. */
  eligible: boolean;
  sizeBytes: number;
  sha256: string;
  detail: string;
  /** Data proposta de purga (soft delete), quando conhecida. */
  proposedPurgeAt: string | null;
}

export interface PurgePlan {
  generatedAt: string;
  policy: RetentionPolicy;
  entries: PurgeEntry[];
  totals: Record<string, number>;
  eligibleBytes: number;
}

const DAY = 24 * 60 * 60 * 1000;

function retentionKey(file: ExpectedFile): string {
  return file.family === "anexo"
    ? `anexo-${file.purpose ?? "comprovante"}` : file.family;
}

/**
 * Plano de purga a partir do inventário do banco, dos registros
 * de quarentena, dos objetos atuais e das confirmações do
 * operador. Objeto com linha vigente nunca entra; objeto de
 * linha excluída entra só como relatório de retenção.
 */
export function planPurge(input: {
  expected: ExpectedFile[];
  quarantine: QuarantineRef[];
  bucketObjects: ObjectInfo[];
  confirmations?: OrphanConfirmation[];
  policy?: RetentionPolicy;
  now?: Date;
}): PurgePlan {
  const now = input.now ?? new Date();
  const policy = input.policy ?? DEFAULT_RETENTION;
  const id = (b: StorageBucketKind, k: string) => `${b}/${k}`;
  const live = new Map<string, ExpectedFile>();
  const deleted = new Map<string, ExpectedFile>();
  for (const f of input.expected) {
    (f.deleted ? deleted : live).set(id(f.bucketKind, f.key), f);
  }
  const quarantineById = new Map(input.quarantine.map(
    (q) => [id(q.bucketKind, q.key), q]));
  const confirmById = new Map((input.confirmations ?? []).map(
    (c) => [id(c.bucketKind, c.key), c]));
  const entries: PurgeEntry[] = [];

  for (const object of input.bucketObjects) {
    if (!object.bucketKind) continue;
    const objectId = id(object.bucketKind, object.key);
    if (live.has(objectId)) continue; // vigente: protegido, fora do plano
    const companyId = object.key.split("/")[0] ?? null;
    const base = {
      bucketKind: object.bucketKind, key: object.key, companyId,
      sizeBytes: object.sizeBytes, sha256: object.sha256,
      proposedPurgeAt: null as string | null,
    };
    const softDeleted = deleted.get(objectId);
    if (softDeleted) {
      const days = policy.softDeletedDays[retentionKey(softDeleted)]
        ?? 90;
      const proposed = softDeleted.deletedAt
        ? new Date(new Date(softDeleted.deletedAt).getTime()
            + days * DAY).toISOString()
        : null;
      entries.push({ ...base, kind: "linha_excluida_retencao",
        eligible: false, proposedPurgeAt: proposed,
        detail: `soft delete (${softDeleted.source}); retenção ` +
          `proposta de ${days} dias aguardando decisão do ` +
          "usuário — não purgado nesta subetapa" });
      continue;
    }
    const ref = quarantineById.get(objectId);
    if (ref) {
      const expired = ref.expiresAt != null
        && new Date(ref.expiresAt).getTime()
          + policy.quarantineGraceHours * 60 * 60 * 1000
          <= now.getTime();
      const discardable = ["emitida", "confirmando", "rejeitada",
        "expirada"].includes(ref.status);
      if (expired && discardable) {
        entries.push({ ...base, kind: "quarentena_vencida",
          eligible: true,
          detail: `quarentena ${ref.status} vencida em ` +
            `${ref.expiresAt} + graça de ` +
            `${policy.quarantineGraceHours}h` });
      } else {
        entries.push({ ...base, kind: "quarentena_protegida",
          eligible: false,
          detail: `quarentena ${ref.status} dentro do prazo ` +
            "ou já confirmada — não purgar" });
      }
      continue;
    }
    // Órfão (inclui chave de quarentena sem registro).
    const confirmation = confirmById.get(objectId);
    if (!confirmation) {
      entries.push({ ...base, kind: "orfao_sem_confirmacao",
        eligible: false,
        detail: "órfão sem confirmação do operador — relatório " +
          "antes de apagar (S20)" });
      continue;
    }
    const confirmedAt = new Date(confirmation.confirmedAt).getTime();
    if (confirmation.sha256 !== object.sha256) {
      entries.push({ ...base, kind: "confirmacao_invalida",
        eligible: false,
        detail: "hash mudou desde a confirmação — reconfirmar" });
    } else if (!Number.isFinite(confirmedAt)
      || confirmedAt + policy.orphanConfirmDays * DAY > now.getTime()) {
      entries.push({ ...base, kind: "confirmacao_invalida",
        eligible: false,
        detail: `confirmação com menos de ` +
          `${policy.orphanConfirmDays} dias — aguardar` });
    } else {
      entries.push({ ...base, kind: "orfao_confirmado",
        eligible: true,
        detail: `órfão confirmado em ${confirmation.confirmedAt}` +
          (confirmation.confirmedBy
            ? ` por ${confirmation.confirmedBy}` : "") +
          ", hash idêntico" });
    }
  }

  const totals: Record<string, number> = {};
  for (const e of entries) totals[e.kind] = (totals[e.kind] ?? 0) + 1;
  return {
    generatedAt: now.toISOString(), policy, entries, totals,
    eligibleBytes: entries.filter((e) => e.eligible)
      .reduce((sum, e) => sum + e.sizeBytes, 0),
  };
}

export interface PurgeAuditEntry {
  at: string;
  operator: string;
  bucketKind: StorageBucketKind;
  key: string;
  kind: PurgeKind;
  sha256: string;
  sizeBytes: number;
  outcome: "removido" | "ja_ausente" | "simulado" | "adiado_teto"
    | "hash_mudou" | "falhou";
  detail: string;
}

export interface PurgeReport {
  generatedAt: string;
  dryRun: boolean;
  totals: Record<string, number>;
  audit: PurgeAuditEntry[];
  clean: boolean;
}

/**
 * Executa o plano. Simulação por padrão. Executar exige
 * `audit` (registro persistente de quem chama) e operador
 * identificado; cada remoção re-conferir o hash do objeto
 * imediatamente antes — mudou, não apaga. Teto por execução
 * adia o excedente para a próxima rodada.
 */
export async function runPurge(input: {
  plan: PurgePlan;
  store: BucketStore;
  dryRun: boolean;
  operator?: string;
  audit?: (entry: PurgeAuditEntry) => void | Promise<void>;
  now?: Date;
}): Promise<PurgeReport> {
  const now = input.now ?? new Date();
  if (!input.dryRun && (!input.audit || !input.operator)) {
    throw new Error(
      "GestConfeita: purga executada exige operador identificado " +
      "e registro de auditoria — sem registro, só simulação.");
  }
  const audit: PurgeAuditEntry[] = [];
  let removed = 0;
  for (const entry of input.plan.entries.filter((e) => e.eligible)) {
    const base = {
      at: now.toISOString(), operator: input.operator ?? "simulacao",
      bucketKind: entry.bucketKind, key: entry.key,
      kind: entry.kind, sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
    };
    let record: PurgeAuditEntry;
    if (input.dryRun) {
      record = { ...base, outcome: "simulado",
        detail: "dry-run: nada foi removido" };
    } else if (removed >= input.plan.policy.maxPerRun) {
      record = { ...base, outcome: "adiado_teto",
        detail: `teto de ${input.plan.policy.maxPerRun} por ` +
          "execução — próxima rodada" };
    } else {
      try {
        const bytes = await input.store.get(
          entry.bucketKind, entry.key);
        if (sha256Hex(bytes) !== entry.sha256) {
          record = { ...base, outcome: "hash_mudou",
            detail: "conteúdo mudou desde o plano — não removido" };
        } else {
          const result = await input.store.remove(
            entry.bucketKind, entry.key);
          if (result === "removido") removed++;
          record = { ...base,
            outcome: result === "removido" ? "removido" : "ja_ausente",
            detail: result === "removido"
              ? "removido após re-conferência de hash"
              : "já ausente (reexecução idempotente)" };
        }
      } catch (e) {
        const message = (e as Error).message;
        record = { ...base,
          outcome: /nao_encontrado|não encontrado|ENOENT|no such file/i.test(message)
            ? "ja_ausente" : "falhou",
          detail: message };
      }
    }
    audit.push(record);
    if (!input.dryRun) await input.audit!(record);
  }
  const totals: Record<string, number> = {};
  for (const a of audit) totals[a.outcome] = (totals[a.outcome] ?? 0) + 1;
  return {
    generatedAt: now.toISOString(), dryRun: input.dryRun,
    totals, audit,
    clean: audit.every((a) => a.outcome !== "falhou"
      && a.outcome !== "hash_mudou"),
  };
}

// ----------------------------------------------------------------
// Manifesto de backup e restauração (S21)
// ----------------------------------------------------------------

export interface BackupManifestFile {
  companyId: string;
  family: StorageFamily;
  bucketKind: StorageBucketKind;
  key: string;
  sizeBytes: number | null;
  sha256: string | null;
  source: string;
  deleted: boolean;
  /** Objeto presente e conferindo no momento do manifesto. */
  presentInBackup: boolean;
}

export interface BackupManifest {
  version: 1;
  generatedAt: string;
  files: BackupManifestFile[];
  totals: Record<string, number>;
}

/**
 * Manifesto exportável do corte banco + arquivos: cada linha
 * do inventário com o hash do objeto quando presente. Linha
 * sem objeto entra marcada — manifesto não finge completude.
 */
export function buildBackupManifest(input: {
  expected: ExpectedFile[];
  bucketObjects: ObjectInfo[];
  now?: Date;
}): BackupManifest {
  const byId = new Map(input.bucketObjects.map(
    (o) => [`${o.bucketKind}/${o.key}`, o]));
  const files = input.expected.map((f) => {
    const object = byId.get(`${f.bucketKind}/${f.key}`);
    const present = !!object
      && (!f.sha256 || object.sha256 === f.sha256)
      && (f.sizeBytes == null || object.sizeBytes === f.sizeBytes);
    return {
      companyId: f.companyId, family: f.family,
      bucketKind: f.bucketKind, key: f.key,
      sizeBytes: object?.sizeBytes ?? f.sizeBytes,
      sha256: object?.sha256 ?? f.sha256,
      source: f.source, deleted: f.deleted,
      presentInBackup: present,
    };
  });
  const totals: Record<string, number> = {
    arquivos: files.length,
    presentes: files.filter((f) => f.presentInBackup).length,
    ausentes: files.filter((f) => !f.presentInBackup).length,
  };
  return {
    version: 1,
    generatedAt: (input.now ?? new Date()).toISOString(),
    files, totals,
  };
}

export interface RestoreEntry {
  bucketKind: StorageBucketKind;
  key: string;
  outcome: "restaurado" | "ja_presente" | "simulado" | "conflito"
    | "sem_origem" | "hash_origem_divergente" | "ignorado_excluido"
    | "falhou";
  detail: string;
}

export interface RestoreReport {
  generatedAt: string;
  dryRun: boolean;
  totals: Record<string, number>;
  entries: RestoreEntry[];
  /** Coerência final: manifesto vigente × destino. */
  coherence: { expected: number; present: number; missing: string[] };
  clean: boolean;
}

/**
 * Restaura os arquivos do manifesto de uma origem (cópia dos
 * buckets) para o destino, sem sobrescrever objeto divergente
 * e conferindo hash na origem e no destino. Linha excluída só
 * restaura com `includeDeleted`. Simulação por padrão.
 */
export async function runRestore(input: {
  manifest: BackupManifest;
  source: BucketStore;
  target: BucketStore;
  dryRun: boolean;
  includeDeleted?: boolean;
  now?: Date;
}): Promise<RestoreReport> {
  const now = input.now ?? new Date();
  const entries: RestoreEntry[] = [];
  for (const file of input.manifest.files) {
    assertStorageKey(file.key);
    const base = { bucketKind: file.bucketKind, key: file.key };
    if (file.deleted && !input.includeDeleted) {
      entries.push({ ...base, outcome: "ignorado_excluido",
        detail: "soft delete: fora da restauração padrão" });
      continue;
    }
    let targetBytes: Buffer | null = null;
    try {
      targetBytes = await input.target.get(file.bucketKind, file.key);
    } catch { targetBytes = null; }
    if (targetBytes) {
      const hash = sha256Hex(targetBytes);
      entries.push(!file.sha256 || hash === file.sha256
        ? { ...base, outcome: "ja_presente",
            detail: "destino já confere com o manifesto" }
        : { ...base, outcome: "conflito",
            detail: "destino diverge do manifesto; nunca sobrescrever" });
      continue;
    }
    let sourceBytes: Buffer;
    try {
      sourceBytes = await input.source.get(file.bucketKind, file.key);
    } catch {
      entries.push({ ...base, outcome: "sem_origem",
        detail: "ausente na cópia de backup" });
      continue;
    }
    if (file.sha256 && sha256Hex(sourceBytes) !== file.sha256) {
      entries.push({ ...base, outcome: "hash_origem_divergente",
        detail: "cópia diverge do hash do manifesto; não restaurar" });
      continue;
    }
    if (input.dryRun) {
      entries.push({ ...base, outcome: "simulado",
        detail: "dry-run: nada foi copiado" });
      continue;
    }
    try {
      const ext = file.key.split(".").pop()?.toLowerCase() ?? "";
      const mime = ext === "pdf" ? "application/pdf"
        : ext === "png" ? "image/png"
        : ext === "webp" ? "image/webp" : "image/jpeg";
      const created = await input.target.putIfAbsent(
        file.bucketKind, file.key, sourceBytes, mime);
      const landed = await input.target.get(file.bucketKind, file.key);
      if (sha256Hex(landed) !== sha256Hex(sourceBytes)) {
        entries.push({ ...base, outcome: "conflito",
          detail: "hash no destino difere da origem após copiar" });
        continue;
      }
      entries.push({ ...base,
        outcome: created === "criado" ? "restaurado" : "ja_presente",
        detail: "restaurado e hash conferido no destino" });
    } catch (e) {
      entries.push({ ...base, outcome: "falhou",
        detail: (e as Error).message });
    }
  }
  // Coerência final banco (manifesto) × destino.
  const vigentes = input.manifest.files.filter(
    (f) => !f.deleted || input.includeDeleted);
  const missing: string[] = [];
  if (!input.dryRun) {
    for (const file of vigentes) {
      try {
        const bytes = await input.target.get(
          file.bucketKind, file.key);
        if (file.sha256 && sha256Hex(bytes) !== file.sha256) {
          missing.push(`${file.bucketKind}/${file.key} (hash)`);
        }
      } catch {
        missing.push(`${file.bucketKind}/${file.key}`);
      }
    }
  }
  const totals: Record<string, number> = {};
  for (const e of entries) totals[e.outcome] = (totals[e.outcome] ?? 0) + 1;
  return {
    generatedAt: now.toISOString(), dryRun: input.dryRun,
    totals, entries,
    coherence: {
      expected: vigentes.length,
      present: vigentes.length - missing.length,
      missing,
    },
    clean: entries.every((e) => !["conflito", "sem_origem",
      "hash_origem_divergente", "falhou"].includes(e.outcome))
      && missing.length === 0,
  };
}
