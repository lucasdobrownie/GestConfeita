import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { ApiError } from "@/lib/validation";
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
export function sniffImage(bytes: Uint8Array): string | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}
export function validateImage(bytes: Uint8Array, declaredType: string): string {
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw new ApiError(400, "foto_tamanho_invalido", "Foto deve ter até 5 MB.");
  const real = sniffImage(bytes);
  if (!real || real !== declaredType || !TYPES[real]) throw new ApiError(400, "foto_tipo_invalido", "Envie foto JPG, PNG ou WebP válida.");
  return real;
}
function root() { return resolve(process.env.GESTCONFEITA_STORAGE_DIR || join(process.cwd(), "storage-dev")); }
function saveImageFile(companyId: string, folder: string, ownerId: string, bytes: Uint8Array, mimeType: string): string {
  const ext = TYPES[mimeType];
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
  const rel = `${companyId}/${folder}/${ownerId}/${name}`;
  const abs = join(root(), rel);
  mkdirSync(join(root(), companyId, folder, ownerId), { recursive: true });
  writeFileSync(abs, bytes);
  return rel;
}
export function saveProductImageFile(companyId: string, productId: string, bytes: Uint8Array, mimeType: string): string {
  return saveImageFile(companyId, "produtos", productId, bytes, mimeType);
}
export function saveRecipeImageFile(companyId: string, recipeId: string, bytes: Uint8Array, mimeType: string): string {
  return saveImageFile(companyId, "receitas", recipeId, bytes, mimeType);
}
/** Logo da loja (Fase 9, etapa 4): caminho por empresa. */
export function saveStorefrontLogoFile(companyId: string, bytes: Uint8Array, mimeType: string): string {
  return saveImageFile(companyId, "loja", "logo", bytes, mimeType);
}
export function readStorageFile(storagePath: string): Buffer {
  const abs = resolve(join(root(), storagePath));
  if (!abs.startsWith(root() + sep) || !existsSync(abs)) throw new ApiError(404, "arquivo_nao_encontrado");
  return readFileSync(abs);
}
