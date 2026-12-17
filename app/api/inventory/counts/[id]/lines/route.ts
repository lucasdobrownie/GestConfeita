import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { inventoryCountLinesSchema, parseOrThrow } from "@/lib/validation";
import { updateInventoryCountLines } from "@/lib/repositories/inventory";
export const dynamic = "force-dynamic";
// Contagem/recontagem/motivo das linhas (member+; cega oculta esperado).
export async function PATCH(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(inventoryCountLinesSchema, await body(req));
    return json(await updateInventoryCountLines(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
