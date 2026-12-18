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
  assertStorageKey, type StorageAdapter, type StorageFamily,
} from "@/lib/storage/types";

export class LocalStorageAdapter implements StorageAdapter {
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

  remove(_family: StorageFamily, key: string): void {
    try {
      const abs = this.abs(key);
      if (existsSync(abs)) unlinkSync(abs);
    } catch {
      // Órfão sem linha no banco é inacessível; limpeza é melhor esforço.
    }
  }
}
