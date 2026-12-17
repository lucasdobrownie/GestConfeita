import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { listStockItems } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listStockItems(getDb(), await requireCompanyContext(req), {
      q: p.q, page: p.page, pageSize: p.pageSize,
      kind: p.params.get("kind") ?? undefined,
      onlyAlerts: p.params.get("onlyAlerts") === "true",
      trackStock: p.params.has("trackStock")
        ? p.params.get("trackStock") === "true" : undefined,
    }));
  } catch (e) { return handleError(e); }
}
