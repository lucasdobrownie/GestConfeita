import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { activatePricingSetting } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await activatePricingSetting(getDb(), devContext(), id)); }
  catch (e) { return handleError(e); }
}
