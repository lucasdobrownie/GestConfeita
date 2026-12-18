/**
 * Anexos privados de vendas (Fase 5, etapa 3; plano §2.7, §3.4).
 *
 * Referências e comprovantes: imagem JPG/PNG/WebP e PDF, até
 * 10 MB, validados por CONTEÚDO (lib/storage/validate.ts,
 * comum às famílias desde a Etapa 3.1). Escrita/leitura pela
 * interface única de arquivos: disco só em development/test
 * explícitos, provedor atrás da interface em preview/
 * production, sem fallback. O caminho é por empresa e a
 * leitura passa sempre pela rota privada que confere
 * empresa/papel no banco — nunca URL pública.
 */
import { randomUUID } from "node:crypto";
import { ApiError } from "@/lib/validation";
import { getStorage } from "@/lib/storage/index";
import { ATTACHMENT_EXTENSIONS } from "@/lib/storage/validate";

export {
  MAX_ATTACHMENT_BYTES, ATTACHMENT_MIME_TYPES, sniffAttachment,
  validateAttachment, sha256Hex, sanitizeOriginalName,
} from "@/lib/storage/validate";

/**
 * Grava em <empresa>/vendas/<finalidade>/<dono>/<id>/<uuid>.<ext>
 * (S7: prefixo distingue comprovante de referência para a
 * política do bucket; "outro" cai no prefixo de referência,
 * finalidade continua na coluna). Devolve o caminho relativo.
 */
export function attachmentFinalKey(
  companyId: string, purpose: string, ownerKind: string,
  ownerId: string, mimeType: string,
): string {
  const ext = ATTACHMENT_EXTENSIONS[mimeType];
  if (!ext) {
    throw new ApiError(400, "anexo_tipo_invalido",
      "Tipo de anexo não aceito.");
  }
  const segment = purpose === "comprovante"
    ? "comprovante" : "referencia";
  return `${companyId}/vendas/${segment}/${ownerKind}/${ownerId}/`
    + `${randomUUID()}.${ext}`;
}

export function saveAttachmentFile(
  companyId: string, ownerKind: string, ownerId: string,
  bytes: Uint8Array, mimeType: string,
  purpose = "comprovante",
): string {
  const rel = attachmentFinalKey(
    companyId, purpose, ownerKind, ownerId, mimeType);
  getStorage().put("anexo", rel, bytes);
  return rel;
}

export function readAttachmentFile(storagePath: string): Buffer {
  try {
    return getStorage().get("anexo", storagePath);
  } catch (err) {
    if (err instanceof ApiError && err.code === "arquivo_nao_encontrado") {
      throw new ApiError(404, "arquivo_nao_encontrado",
        "Arquivo do anexo não encontrado.");
    }
    throw err;
  }
}

/** Limpeza de órfão quando o insert no banco falha depois de gravar. */
export function removeAttachmentFile(storagePath: string): void {
  try {
    getStorage().remove("anexo", storagePath);
  } catch {
    // Órfão sem linha no banco é inacessível; limpeza é melhor esforço.
  }
}
