/**
 * Etapa 3, subetapa 3.1 — ponto único de arquivos: resolve a
 * configuração fail-closed a cada chamada (ambiente pode mudar
 * em teste; nenhum singleton de disco sobrevive a uma troca
 * para preview/production) e devolve o adaptador do modo.
 * development/test explícitos: disco local atrás da trava.
 * preview/production: adaptador do provedor (quarentena
 * 3.4; bytes síncronos recusados), nunca disco.
 */
import { validateStorageConfig, type StorageConfig } from "@/lib/storage/config";
import { LocalStorageAdapter } from "@/lib/storage/local-adapter";
import { ProviderStorageAdapter } from "@/lib/storage/provider-adapter";
import type { QuarantineStorageAdapter } from "@/lib/storage/types";

export function createStorageAdapter(
  config: StorageConfig,
): QuarantineStorageAdapter {
  return config.kind === "local"
    ? new LocalStorageAdapter(config.root)
    : new ProviderStorageAdapter(config);
}

export function getStorage(
  env: NodeJS.ProcessEnv = process.env,
): QuarantineStorageAdapter {
  return createStorageAdapter(validateStorageConfig(env));
}

export { validateStorageConfig } from "@/lib/storage/config";
export type {
  QuarantineStorageAdapter, StorageAdapter, StorageFamily,
} from "@/lib/storage/types";
