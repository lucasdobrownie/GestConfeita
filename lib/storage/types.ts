/**
 * Etapa 3, subetapa 3.1 — interface única de arquivos (plano
 * S18). Repositórios e rotas falam com esta interface; disco
 * local é só o adaptador de development/test explícitos e o
 * provedor real entra atrás dela nas subetapas 3.2–3.5 (bucket,
 * políticas, upload via quarentena, URL assinada). Nenhum
 * caminho de preview/production alcança disco (S17).
 *
 * A chave é sempre o caminho por empresa já imposto por
 * constraint no banco (`{company_id}/…`, S3); `storage_path`
 * continua dado sensível e nunca sai em resposta.
 */

export type StorageFamily =
  | "foto-produto" | "foto-receita" | "logo" | "anexo";

/** Bucket lógico por família (S1); nome real vem da configuração. */
export type StorageBucketKind = "publico" | "midia-privada" | "anexos-privados";

export const FAMILY_BUCKET: Record<StorageFamily, StorageBucketKind> = {
  "foto-produto": "midia-privada",
  "foto-receita": "midia-privada",
  "logo": "publico",
  "anexo": "anexos-privados",
};

export interface StorageAdapter {
  readonly kind: "local" | "provedor" | "falso-teste";
  /** Grava bytes na chave (caminho por empresa) do bucket da família. */
  put(family: StorageFamily, key: string, bytes: Uint8Array): void;
  /** Lê bytes da chave; ausência é 404 arquivo_nao_encontrado. */
  get(family: StorageFamily, key: string): Buffer;
  /** Remove se existir (limpeza de órfão é melhor esforço). */
  remove(family: StorageFamily, key: string): void;
}

/**
 * Etapa 3, subetapa 3.4 — upload via quarentena (plano S10).
 * O servidor autoriza e emite URL assinada de upload para
 * `{empresa}/quarantine/{uuid}.ext`; o navegador envia direto
 * ao Storage (fora da função); a confirmação baixa da
 * quarentena, valida conteúdo/tamanho/hash e só então promove
 * à chave final. Logo usa quarentena na mídia privada — nunca
 * no bucket público antes de validado.
 */
export const QUARANTINE_BUCKET: Record<StorageFamily, StorageBucketKind> = {
  "foto-produto": "midia-privada",
  "foto-receita": "midia-privada",
  "logo": "midia-privada",
  "anexo": "anexos-privados",
};

export interface SignedUpload {
  /** URL para PUT direto do arquivo (capacidade curta). */
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
  /** true quando o PUT é na própria API (disco dev/test). */
  local: boolean;
}

export interface SignedUploadOpts {
  expiresInSeconds: number;
  contentType: string;
  /**
   * Token da sessão verificada do usuário (transporte para o
   * Storage; autorização já foi conferida no servidor e as
   * políticas do bucket conferem de novo). Nunca service_role.
   * Ausente = ator loja (sem sessão): o provedor recusa sem
   * política anon — pendência declarada da 3.4.
   */
  accessToken?: string | null;
  /** Rota local de conteúdo (dev/test) para montar a URL. */
  localUploadPath?: string;
}

/**
 * Etapa 3, subetapa 3.5 — download por URL assinada curta
 * (plano S14–S16). Emissão sempre após checagem empresa/
 * papel/liberação no servidor e auditoria; a URL é portadora
 * e não revogável individualmente — TTL curto é a mitigação.
 * Resposta nunca leva storage_path.
 */
export interface SignedDownload {
  url: string;
  expiresAt: string;
  /** true quando a URL é a rota local de bytes (dev/test). */
  local: boolean;
}

export interface SignedDownloadOpts {
  expiresInSeconds: number;
  /** Token da sessão verificada (transporte); ausente só na
   * vitrine pública, cuja política anon estreita (053) só
   * alcança foto de produto publicado de loja ligada. */
  accessToken?: string | null;
  /** Rota local de bytes (dev/test) para montar a URL. */
  localDownloadPath?: string;
  /** Nome sugerido no download (anexo); nunca caminho. */
  downloadName?: string;
}

export interface QuarantineStorageAdapter extends StorageAdapter {
  createSignedDownload(
    family: StorageFamily, key: string, opts: SignedDownloadOpts,
  ): Promise<SignedDownload>;
  /** URL pública do bucket público (só logo); null fora dele. */
  publicUrl(family: StorageFamily, key: string): string | null;
  createSignedUpload(
    family: StorageFamily, key: string, opts: SignedUploadOpts,
  ): Promise<SignedUpload>;
  download(
    family: StorageFamily, key: string,
    opts?: { accessToken?: string | null; bucket?: StorageBucketKind },
  ): Promise<Buffer>;
  /** Promove quarentena → chave final (mesmo bucket ou cópia). */
  promote(
    family: StorageFamily, fromKey: string, toKey: string,
    bytes: Uint8Array,
    opts?: { accessToken?: string | null; contentType?: string },
  ): Promise<void>;
  removeAsync(
    family: StorageFamily, key: string,
    opts?: { accessToken?: string | null; bucket?: StorageBucketKind },
  ): Promise<void>;
}

/** Chave válida: primeiro segmento é a empresa, sem travessia. */
export function assertStorageKey(key: string): void {
  if (!key || key.startsWith("/") || key.includes("\\")
    || key.split("/").some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`GestConfeita: chave de arquivo inválida (${key}).`);
  }
}
