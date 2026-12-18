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

/** Chave válida: primeiro segmento é a empresa, sem travessia. */
export function assertStorageKey(key: string): void {
  if (!key || key.startsWith("/") || key.includes("\\")
    || key.split("/").some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`GestConfeita: chave de arquivo inválida (${key}).`);
  }
}
