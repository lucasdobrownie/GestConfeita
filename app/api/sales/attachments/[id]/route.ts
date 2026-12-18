import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  deleteSalesAttachment, getSalesAttachmentDescriptor,
} from "@/lib/repositories/sales-payments";
import { sessionAccessToken } from "@/lib/auth/access-token";
import { issueAttachmentDownload }
  from "@/lib/repositories/storage-downloads";
import { getStorage } from "@/lib/storage";
import { readAttachmentFile } from "@/lib/storage/attachments";
export const dynamic = "force-dynamic";
// Leitura privada do anexo (3.5): empresa/papel/liberação
// conferidos e emissão auditada; provedor redireciona para
// URL assinada curta, dev/test serve bytes locais. Nunca
// URL pública nem caminho de storage; sem cache.
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const ctx = await requireCompanyContext(_req);
    if (getStorage().kind === "provedor") {
      const issued = await issueAttachmentDownload(
        getDb(), ctx, id,
        { accessToken: await sessionAccessToken() });
      return new Response(null, {
        status: 302,
        headers: { location: issued.url,
          "cache-control": "private, no-store" },
      });
    }
    const file = await getSalesAttachmentDescriptor(
      getDb(), ctx, id, { auditDownload: true });
    return new Response(
      new Uint8Array(readAttachmentFile(file.storagePath)), {
      headers: {
        "content-type": file.mimeType,
        "content-disposition":
          `inline; filename="${file.originalName.replace(/"/g, "")}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      },
    });
  } catch (e) { return handleError(e); }
}
export async function DELETE(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = await body(req).catch(() => ({}));
    return json(await deleteSalesAttachment(getDb(), await requireCompanyContext(req), id,
      typeof data?.reason === "string" ? data.reason : null));
  } catch (e) { return handleError(e); }
}
