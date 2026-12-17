import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { getStockOperation } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await getStockOperation(getDb(), devContext(), id)); }
  catch (e) { return handleError(e); }
}
