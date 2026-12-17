import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { listVariantPricingSnapshots } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const p = paging(req);
    return json(await listVariantPricingSnapshots(getDb(), devContext(), id, p));
  } catch (e) { return handleError(e); }
}
