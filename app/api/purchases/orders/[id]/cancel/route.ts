import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { cancelPurchaseOrderSchema, parseOrThrow } from "@/lib/validation";
import { cancelPurchaseOrder } from "@/lib/repositories/purchases";
export const dynamic = "force-dynamic";
// Sem recebimento: member+. Com parcial: owner/admin cancela o restante.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(cancelPurchaseOrderSchema, await body(req));
    return json(await cancelPurchaseOrder(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
