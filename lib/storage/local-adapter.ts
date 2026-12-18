/**
 * Etapa 3, subetapa 3.1 — adaptador local de arquivos:
 * EXCLUSIVO de development/test explícitos (a configuração
 * fail-closed de config.ts é quem decide; este adaptador nunca
 * é construído fora da trava). Preserva o comportamento atual
 * do disco: mesma raiz, mesmo caminho por empresa, mesma
 * proteção contra travessia e mesmo 404.
 */
import {
  existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { ApiError } from "@/lib/validation";
import {
  assertStorageKey, type QuarantineStorageAdapter,
  type SignedDownload, type SignedDownloadOpts,
  type SignedUpload, type SignedUploadOpts, type StorageFamily,
} from "@/lib/storage/types";

export class LocalStorageAdapter implements QuarantineStorageAdapter {
  readonly kind = "local" as const;
  constructor(private readonly root: string) {}

  private abs(key: string): string {
    assertStorageKey(key);
    const abs = resolve(join(this.root, key));
    if (!abs.startsWith(this.root + sep)) {
      throw new ApiError(404, "arquivo_nao_encontrado");
    }
    return abs;
  }

  put(_family: StorageFamily, key: string, bytes: Uint8Array): void {
    const abs = this.abs(key);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  }

  get(_family: StorageFamily, key: string): Buffer {
    const abs = this.abs(key);
    if (!existsSync(abs)) throw new ApiError(404, "arquivo_nao_encontrado");
    return readFileSync(abs);
  }

  /**
   * 3.4: em dev/test o "upload direto" é PUT na rota local de
   * conteúdo (atrás da trava de modo); fora daqui disco não
   * existe. A URL carrega só o id da emissão, nunca a chave.
   */
  async createSignedUpload(
    _family: StorageFamily, key: string, opts: SignedUploadOpts,
  ): Promise<SignedUpload> {
    assertStorageKey(key);
    if (!opts.localUploadPath) {
      throw new Error(
        "GestConfeita: upload local exige a rota de conteúdo " +
        "da emissão (dev/test).");
    }
    return {
      url: opts.localUploadPath, method: "PUT",
      headers: { "content-type": opts.contentType },
      expiresAt: new Date(
        Date.now() + opts.expiresInSeconds * 1000).toISOString(),
      local: true,
    };
  }
  /** 3.5: dev/test a "URL assinada" é a rota local de bytes
   * atrás da trava; expiração é informativa para a interface
   * renovar — quem autoriza continua sendo a rota. */
  async createSignedDownload(
    _family: StorageFamily, key: string, opts: SignedDownloadOpts,
  ): Promise<SignedDownload> {
    assertStorageKey(key);
    if (!opts.localDownloadPath) {
      throw new Error(
        "GestConfeita: download local exige a rota de bytes " +
        "do arquivo (dev/test).");
    }
    return {
      url: opts.localDownloadPath,
      expiresAt: new Date(
        Date.now() + opts.expiresInSeconds * 1000).toISOString(),
      local: true,
    };
  }
  publicUrl(): string | null { return null; }
  async download(
    family: StorageFamily, key: string,
  ): Promise<Buffer> {
    return this.get(family, key);
  }
  async promote(
    family: StorageFamily, fromKey: string, toKey: string,
    bytes: Uint8Array,
  ): Promise<void> {
    this.put(family, toKey, bytes);
    this.remove(family, fromKey);
  }
  async removeAsync(
    family: StorageFamily, key: string,
  ): Promise<void> {
    this.remove(family, key);
  }

  remove(_family: StorageFamily, key: string): void {
    try {
      const abs = this.abs(key);
      if (existsSync(abs)) unlinkSync(abs);
    } catch {
      // Órfão sem linha no banco é inacessível; limpeza é melhor esforço.
    }
  }
}
