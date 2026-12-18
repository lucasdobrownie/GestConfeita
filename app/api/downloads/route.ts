import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { sessionAccessToken } from "@/lib/auth/access-token";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  issueAttachmentDownload, issueImageDownload,
} from "@/lib/repositories/storage-downloads";
export const dynamic = "force-dynamic";
// Emissão/renovação de URL assinada curta (3.5): servidor
// confere empresa/papel/liberação e audita antes de assinar.
// Resposta nunca leva storage_path; sem cache (S15).
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = await body(req);
    const id = typeof data?.id === "string" ? data.id : "";
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const opts = { accessToken: await sessionAccessToken() };
    const issued = data?.kind === "anexo"
      ? await issueAttachmentDownload(getDb(), ctx, id, opts)
      : data?.kind === "imagem"
        ? await issueImageDownload(getDb(), ctx, id, opts)
        : (() => { throw new ApiError(400, "tipo_invalido"); })();
    const res = json({
      url: issued.url, expiresAt: issued.expiresAt,
      mimeType: issued.mimeType, fileName: issued.fileName ?? null,
    });
    res.headers.set("cache-control", "private, no-store");
    return res;
  } catch (e) { return handleError(e); }
}
