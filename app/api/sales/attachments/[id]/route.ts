import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  deleteSalesAttachment, getSalesAttachmentFile,
} from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Leitura privada do anexo: empresa/papel conferidos no banco antes
// de ler o arquivo. Nunca URL pública; sem cache compartilhado.
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const file = await getSalesAttachmentFile(getDb(), await requireCompanyContext(_req), id);
    return new Response(new Uint8Array(file.bytes), {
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
