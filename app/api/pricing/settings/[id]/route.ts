import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, pricingSettingSchema } from "@/lib/validation";
import { getPricingSetting, updatePricingSetting } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await getPricingSetting(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(pricingSettingSchema, await body(req));
    return json(await updatePricingSetting(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
