import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, purchaseOrderSchema } from "@/lib/validation";
import {
  getPurchaseOrder, savePurchaseOrder,
} from "@/lib/repositories/purchases";
export const dynamic = "force-dynamic";
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    return json(await getPurchaseOrder(getDb(), await requireCompanyContext(_req), id));
  } catch (e) { return handleError(e); }
}
// Edição só de rascunho (servidor recusa fora dele).
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(purchaseOrderSchema, await body(req));
    return json(await savePurchaseOrder(getDb(), await requireCompanyContext(req), data, id));
  } catch (e) { return handleError(e); }
}
