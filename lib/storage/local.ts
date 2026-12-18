/**
 * Fotos de produto/receita e logo da loja.
 *
 * Etapa 3, subetapa 3.1: escrita/leitura pela interface única
 * de arquivos (lib/storage/index.ts) — disco só em
 * development/test explícitos, provedor atrás da interface em
 * preview/production, sem fallback. Validação por conteúdo
 * comum em lib/storage/validate.ts, limites preservados.
 */
import { getStorage } from "@/lib/storage/index";
import type { StorageFamily } from "@/lib/storage/types";
import { IMAGE_EXTENSIONS as EXT } from "@/lib/storage/validate";

export {
  MAX_IMAGE_BYTES, sniffImage, validateImage,
} from "@/lib/storage/validate";

function saveImageFile(
  family: StorageFamily, companyId: string, folder: string,
  ownerId: string, bytes: Uint8Array, mimeType: string,
): string {
  const ext = EXT[mimeType];
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
  const rel = `${companyId}/${folder}/${ownerId}/${name}`;
  getStorage().put(family, rel, bytes);
  return rel;
}
export function saveProductImageFile(companyId: string, productId: string, bytes: Uint8Array, mimeType: string): string {
  return saveImageFile("foto-produto", companyId, "produtos", productId, bytes, mimeType);
}
export function saveRecipeImageFile(companyId: string, recipeId: string, bytes: Uint8Array, mimeType: string): string {
  return saveImageFile("foto-receita", companyId, "receitas", recipeId, bytes, mimeType);
}
/** Logo da loja (Fase 9, etapa 4): caminho por empresa. */
export function saveStorefrontLogoFile(companyId: string, bytes: Uint8Array, mimeType: string): string {
  return saveImageFile("logo", companyId, "loja", "logo", bytes, mimeType);
}
export function readStorageFile(storagePath: string): Buffer {
  // Família pelo caminho legado: logo vive em loja/logo, receita
  // em receitas/, o resto é foto de produto. O bucket real só
  // importa no provedor (3.3+); em dev/test é o mesmo disco.
  const family: StorageFamily = storagePath.includes("/loja/logo/")
    ? "logo"
    : storagePath.includes("/receitas/") ? "foto-receita" : "foto-produto";
  return getStorage().get(family, storagePath);
}
