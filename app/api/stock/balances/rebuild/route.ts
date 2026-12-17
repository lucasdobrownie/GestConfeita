import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { rebuildStockBalances } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function POST() {
  try { return json(await rebuildStockBalances(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
