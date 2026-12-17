import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, stockPolicySchema } from "@/lib/validation";
import { updateStockPolicy } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(stockPolicySchema, await body(req));
    return json(await updateStockPolicy(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
export const PUT = PATCH;
