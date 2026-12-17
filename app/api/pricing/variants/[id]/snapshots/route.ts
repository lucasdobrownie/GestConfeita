import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { listVariantPricingSnapshots } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const p = paging(req);
    return json(await listVariantPricingSnapshots(getDb(), await requireCompanyContext(req), id, p));
  } catch (e) { return handleError(e); }
}
