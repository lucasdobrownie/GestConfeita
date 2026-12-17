import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { listStockLocations } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function GET() {
  try { return json(await listStockLocations(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
