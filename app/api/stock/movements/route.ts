import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { listStockMovements } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listStockMovements(getDb(), await requireCompanyContext(req), {
      page: p.page, pageSize: p.pageSize,
      itemId: p.params.get("itemId") ?? undefined,
      operationId: p.params.get("operationId") ?? undefined,
      kind: p.params.get("kind") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
