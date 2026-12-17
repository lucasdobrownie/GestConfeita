/**
 * Anexos privados de vendas (Fase 5, etapa 3; plano §2.7, §3.4).
 *
 * Referências e comprovantes: imagem JPG/PNG/WebP e PDF, até 10 MB,
 * validados por CONTEÚDO (assinatura do arquivo), nunca só pela
 * extensão ou pelo tipo declarado. O caminho é por empresa e a leitura
 * passa sempre pela rota privada que confere empresa/papel no banco —
 * o arquivo em si nunca ganha URL pública.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { ApiError } from "@/lib/validation";
import { sniffImage } from "@/lib/storage/local";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

export const ATTACHMENT_MIME_TYPES = Object.keys(EXTENSIONS);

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

/**
 * Valida tamanho e conteúdo; o tipo declarado precisa bater com o
 * conteúdo real. Devolve o MIME verdadeiro.
 */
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
  const ext = EXTENSIONS[mimeType] ?? "bin";
  const withoutExt = base.replace(/\.[a-z0-9]{1,8}$/i, "").trim();
  return `${withoutExt || "anexo"}.${ext}`;
}

function root() {
  return resolve(process.env.GESTCONFEITA_STORAGE_DIR
    || join(process.cwd(), "storage-dev"));
}

/**
 * Grava o arquivo em <empresa>/vendas/<dono>/<id-do-dono>/<uuid>.<ext>
 * e devolve o caminho relativo guardado no banco.
 */
export function saveAttachmentFile(
  companyId: string, ownerKind: string, ownerId: string,
  bytes: Uint8Array, mimeType: string,
): string {
  const ext = EXTENSIONS[mimeType];
  if (!ext) {
    throw new ApiError(400, "anexo_tipo_invalido",
      "Tipo de anexo não aceito.");
  }
  const rel = `${companyId}/vendas/${ownerKind}/${ownerId}/`
    + `${randomUUID()}.${ext}`;
  const abs = join(root(), rel);
  mkdirSync(join(root(), companyId, "vendas", ownerKind, ownerId),
    { recursive: true });
  writeFileSync(abs, bytes);
  return rel;
}

export function readAttachmentFile(storagePath: string): Buffer {
  const abs = resolve(join(root(), storagePath));
  if (!abs.startsWith(root() + sep) || !existsSync(abs)) {
    throw new ApiError(404, "arquivo_nao_encontrado",
      "Arquivo do anexo não encontrado.");
  }
  return readFileSync(abs);
}

/** Limpeza de órfão quando o insert no banco falha depois de gravar. */
export function removeAttachmentFile(storagePath: string): void {
  try {
    const abs = resolve(join(root(), storagePath));
    if (abs.startsWith(root() + sep) && existsSync(abs)) unlinkSync(abs);
  } catch {
    // Órfão sem linha no banco é inacessível; limpeza é melhor esforço.
  }
}
