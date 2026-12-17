import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesDuplicateSchema,
} from "@/lib/validation";
import { duplicateSalesOrder } from "@/lib/repositories/sales";
export const dynamic = "force-dynamic";
// Reabrir documento terminal é duplicar para novo rascunho de
// orçamento, sem copiar números/aprovação (plano §3.1).
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const raw = await body(req).catch(() => ({}));
    const data = parseOrThrow(salesDuplicateSchema, raw ?? {});
    return json(await duplicateSalesOrder(getDb(), await requireCompanyContext(req), id,
      data), 201);
  } catch (e) { return handleError(e); }
}
