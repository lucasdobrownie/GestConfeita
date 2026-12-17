import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { discardPricingReview } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await discardPricingReview(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
