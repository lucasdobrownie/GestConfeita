/**
 * Etapa 3, subetapa 3.1 — adaptador do provedor atrás da
 * interface única, ainda SEM bucket real: inventário do
 * Storage em descartável é a 3.2 e buckets/políticas a 3.3.
 * Com configuração válida de preview/production ele é o
 * adaptador servido e recusa operar explicitamente — nunca
 * cai para disco, nunca simula sucesso. Upload via quarentena
 * (3.4) e download por URL assinada (3.5) substituem estes
 * métodos síncronos de bytes pelo fluxo assinado do plano.
 */
import type { StorageConfig } from "@/lib/storage/config";
import {
  assertStorageKey, FAMILY_BUCKET,
  type StorageAdapter, type StorageFamily,
} from "@/lib/storage/types";

export class ProviderStorageAdapter implements StorageAdapter {
  readonly kind = "provedor" as const;
  constructor(
    private readonly config: Extract<StorageConfig, { kind: "provedor" }>,
  ) {}

  private refuse(family: StorageFamily, key: string): never {
    assertStorageKey(key);
    throw new Error(
      `GestConfeita: Storage real ainda não ligado (bucket ` +
      `${this.config.buckets[FAMILY_BUCKET[family]]} configurado, ` +
      "mas buckets/políticas são as subetapas 3.2/3.3 da Etapa 3) " +
      "— operação recusada explicitamente, sem fallback para disco.");
  }

  put(family: StorageFamily, key: string, _bytes: Uint8Array): void {
    this.refuse(family, key);
  }
  get(family: StorageFamily, key: string): Buffer {
    return this.refuse(family, key);
  }
  remove(family: StorageFamily, key: string): void {
    this.refuse(family, key);
  }
}
