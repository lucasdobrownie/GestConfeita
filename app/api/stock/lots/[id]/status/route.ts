import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { lotStatusSchema, parseOrThrow } from "@/lib/validation";
import { setStockLotStatus } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(lotStatusSchema, await body(req));
    return json(await setStockLotStatus(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
export const PUT = PATCH;
