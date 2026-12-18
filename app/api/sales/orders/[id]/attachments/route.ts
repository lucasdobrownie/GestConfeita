import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { assertLegacyMultipartAllowed, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow, salesAttachmentMetaSchema } from "@/lib/validation";
import { getSalesOrder } from "@/lib/repositories/sales";
import { addSalesAttachment } from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Anexos privados do documento/item/pagamento (referência e
// comprovante, imagem/PDF até 10 MB validados por conteúdo).
// Multipart: file + purpose (+ salesOrderItemId ou paymentId).
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const order = await getSalesOrder(getDb(), await requireCompanyContext(_req), id);
    return json({ items: order.attachments, role: order.role });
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
    const meta = parseOrThrow(salesAttachmentMetaSchema, {
      purpose: String(form.get("purpose") ?? "referencia"),
      salesOrderItemId: form.get("salesOrderItemId")
        ? String(form.get("salesOrderItemId")) : null,
    });
    const paymentId = form.get("paymentId")
      ? String(form.get("paymentId")) : null;
    if (paymentId && !isUuid(paymentId)) {
      throw new ApiError(400, "id_invalido");
    }
    const result = await addSalesAttachment(getDb(), await requireCompanyContext(req), {
      orderId: id, itemId: meta.salesOrderItemId ?? null, paymentId,
    }, {
      purpose: meta.purpose,
      bytes: new Uint8Array(await file.arrayBuffer()),
      declaredType: file.type,
      originalName: file.name,
    });
    return json(result, 201);
  } catch (e) { return handleError(e); }
}
