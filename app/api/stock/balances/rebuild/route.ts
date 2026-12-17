import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { rebuildStockBalances } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try { return json(await rebuildStockBalances(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
