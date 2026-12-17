import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  parseOrThrow, purchaseOrderTransitionSchema,
} from "@/lib/validation";
import { transitionPurchaseOrder } from "@/lib/repositories/purchases";
export const dynamic = "force-dynamic";
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(purchaseOrderTransitionSchema, await body(req));
    return json(await transitionPurchaseOrder(
      getDb(), await requireCompanyContext(req), id, data.action));
  } catch (e) { return handleError(e); }
}
