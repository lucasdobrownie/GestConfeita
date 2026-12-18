/**
 * Etapa 3, subetapa 3.1 — adaptador FALSO, somente para
 * testes, claramente rotulado: memória, sem disco, sem
 * provedor, nunca servido por getStorage() em nenhum modo.
 * Serve para provar a interface e o fluxo sem bucket real.
 */
import { ApiError } from "@/lib/validation";
import {
  assertStorageKey, FAMILY_BUCKET, QUARANTINE_BUCKET,
  type QuarantineStorageAdapter, type SignedDownload,
  type SignedDownloadOpts, type SignedUpload,
  type SignedUploadOpts, type StorageBucketKind,
  type StorageFamily,
} from "@/lib/storage/types";

export class FakeStorageAdapter implements QuarantineStorageAdapter {
  readonly kind = "falso-teste" as const;
  readonly objects = new Map<string, Buffer>();

  private id(
    family: StorageFamily, key: string,
    bucket?: StorageBucketKind,
  ): string {
    assertStorageKey(key);
    return `${bucket ?? FAMILY_BUCKET[family]}/${key}`;
  }
  /** URLs assinadas emitidas (prova de emissão nos testes). */
  readonly signedUploads: { family: StorageFamily; key: string }[] = [];
  /** URLs de download emitidas (prova de emissão nos testes). */
  readonly signedDownloads:
    { family: StorageFamily; key: string; expiresInSeconds: number }[] = [];
  put(family: StorageFamily, key: string, bytes: Uint8Array): void {
    this.objects.set(this.id(family, key), Buffer.from(bytes));
  }
  get(family: StorageFamily, key: string): Buffer {
    const found = this.objects.get(this.id(family, key));
    if (!found) throw new ApiError(404, "arquivo_nao_encontrado");
    return Buffer.from(found);
  }
  remove(family: StorageFamily, key: string): void {
    this.objects.delete(this.id(family, key));
  }

  /** 3.4: upload assinado falso, rotulado; PUT simulado via put. */
  async createSignedUpload(
    family: StorageFamily, key: string, opts: SignedUploadOpts,
  ): Promise<SignedUpload> {
    assertStorageKey(key);
    this.signedUploads.push({ family, key });
    return {
      url: `falso-teste://upload/${QUARANTINE_BUCKET[family]}/${key}`,
      method: "PUT",
      headers: { "content-type": opts.contentType },
      expiresAt: new Date(
        Date.now() + opts.expiresInSeconds * 1000).toISOString(),
      local: false,
    };
  }
  /** 3.5: download assinado falso, rotulado; objeto precisa
   * existir no falso, como o serviço exigiria. */
  async createSignedDownload(
    family: StorageFamily, key: string, opts: SignedDownloadOpts,
  ): Promise<SignedDownload> {
    assertStorageKey(key);
    if (!this.objects.has(this.id(family, key))) {
      throw new ApiError(404, "arquivo_nao_encontrado");
    }
    this.signedDownloads.push({
      family, key, expiresInSeconds: opts.expiresInSeconds });
    return {
      url: `falso-teste://download/${FAMILY_BUCKET[family]}/${key}` +
        `?exp=${Math.floor(Date.now() / 1000) + opts.expiresInSeconds}`,
      expiresAt: new Date(
        Date.now() + opts.expiresInSeconds * 1000).toISOString(),
      local: false,
    };
  }
  publicUrl(family: StorageFamily, key: string): string | null {
    assertStorageKey(key);
    return FAMILY_BUCKET[family] === "publico"
      ? `falso-teste://publico/${key}` : null;
  }
  async download(
    family: StorageFamily, key: string,
    opts?: { bucket?: StorageBucketKind },
  ): Promise<Buffer> {
    const found = this.objects.get(this.id(family, key, opts?.bucket));
    if (!found) throw new ApiError(404, "arquivo_nao_encontrado");
    return Buffer.from(found);
  }
  async promote(
    family: StorageFamily, fromKey: string, toKey: string,
    bytes: Uint8Array,
  ): Promise<void> {
    this.put(family, toKey, bytes);
    this.objects.delete(
      this.id(family, fromKey, QUARANTINE_BUCKET[family]));
  }
  async removeAsync(
    family: StorageFamily, key: string,
    opts?: { bucket?: StorageBucketKind },
  ): Promise<void> {
    this.objects.delete(this.id(family, key, opts?.bucket));
  }
}
