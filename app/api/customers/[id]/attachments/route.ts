import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { assertLegacyMultipartAllowed, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  addSalesAttachment, listCustomerAttachments,
} from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Anexos privados do cliente (referência/outro), mesma validação por
// conteúdo e leitura pela rota privada de anexos.
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    return json(await listCustomerAttachments(getDb(), await requireCompanyContext(_req), id));
  } catch (e) { return handleError(e); }
}
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    assertLegacyMultipartAllowed(req, 10 * 1024 * 1024);
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new ApiError(400, "anexo_ausente", "Envie um arquivo.");
    }
    const purpose = String(form.get("purpose") ?? "outro");
    if (!["referencia", "outro"].includes(purpose)) {
      throw new ApiError(400, "finalidade_invalida",
        "Anexo de cliente é referência ou outro.");
    }
    const result = await addSalesAttachment(getDb(), await requireCompanyContext(req),
      { customerId: id }, {
        purpose,
        bytes: new Uint8Array(await file.arrayBuffer()),
        declaredType: file.type,
        originalName: file.name,
      });
    return json(result, 201);
  } catch (e) { return handleError(e); }
}
