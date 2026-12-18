/**
 * Etapa 3, subetapa 3.1 — validação por conteúdo comum às
 * famílias de arquivo, fora de qualquer adaptador (plano S12/
 * S18): a mesma regra vale no disco de development/test e no
 * provedor real. Assinatura real do arquivo, tipo declarado
 * precisa bater com o conteúdo, limites atuais preservados
 * (foto/logo 5 MB JPG/PNG/WebP; anexo/comprovante 10 MB +PDF).
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { ApiError } from "@/lib/validation";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
};
export const ATTACHMENT_EXTENSIONS: Record<string, string> = {
  ...IMAGE_EXTENSIONS, "application/pdf": "pdf",
};
export const ATTACHMENT_MIME_TYPES = Object.keys(ATTACHMENT_EXTENSIONS);

export function sniffImage(bytes: Uint8Array): string | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export function validateImage(bytes: Uint8Array, declaredType: string): string {
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw new ApiError(400, "foto_tamanho_invalido", "Foto deve ter até 5 MB.");
  const real = sniffImage(bytes);
  if (!real || real !== declaredType || !IMAGE_EXTENSIONS[real]) throw new ApiError(400, "foto_tipo_invalido", "Envie foto JPG, PNG ou WebP válida.");
  return real;
}

/** Tipo real pelo conteúdo, ou null se não for imagem/PDF válido. */
export function sniffAttachment(bytes: Uint8Array): string | null {
  const image = sniffImage(bytes);
  if (image === "image/png") {
    // Assinatura PNG completa (8 bytes), não só os 4 primeiros.
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return sig.every((b, i) => bytes[i] === b) ? image : null;
  }
  if (image) return image;
  // PDF: cabeçalho %PDF-x.y e marcador %%EOF no fim do arquivo.
  if (bytes.length > 8
    && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-"
    && /^\d\.\d/.test(String.fromCharCode(...bytes.slice(5, 8)))) {
    const tail = String.fromCharCode(
      ...bytes.slice(Math.max(0, bytes.length - 1024)));
    if (tail.includes("%%EOF")) return "application/pdf";
  }
  return null;
}

export function validateAttachment(
  bytes: Uint8Array, declaredType: string,
): string {
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(400, "anexo_tamanho_invalido",
      "Anexo deve ter até 10 MB.");
  }
  const real = sniffAttachment(bytes);
  if (!real || real !== declaredType) {
    throw new ApiError(400, "anexo_tipo_invalido",
      "Envie imagem JPG, PNG ou WebP, ou PDF válido. "
      + "O conteúdo do arquivo não confere com o tipo informado.");
  }
  return real;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Nome original seguro para exibição/download (sem caminho). */
export function sanitizeOriginalName(
  name: string, mimeType: string,
): string {
  const base = basename(name || "anexo")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .trim()
    .slice(0, 140);
  const ext = ATTACHMENT_EXTENSIONS[mimeType] ?? "bin";
  const withoutExt = base.replace(/\.[a-z0-9]{1,8}$/i, "").trim();
  return `${withoutExt || "anexo"}.${ext}`;
}
