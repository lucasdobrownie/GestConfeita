/**
 * Etapa 3, subetapa 3.1 — adaptador FALSO, somente para
 * testes, claramente rotulado: memória, sem disco, sem
 * provedor, nunca servido por getStorage() em nenhum modo.
 * Serve para provar a interface e o fluxo sem bucket real.
 */
import { ApiError } from "@/lib/validation";
import {
  assertStorageKey, FAMILY_BUCKET,
  type StorageAdapter, type StorageFamily,
} from "@/lib/storage/types";

export class FakeStorageAdapter implements StorageAdapter {
  readonly kind = "falso-teste" as const;
  readonly objects = new Map<string, Buffer>();

  private id(family: StorageFamily, key: string): string {
    assertStorageKey(key);
    return `${FAMILY_BUCKET[family]}/${key}`;
  }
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
}
