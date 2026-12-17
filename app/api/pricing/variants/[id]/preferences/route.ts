import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, variantPricingPreferencesSchema } from "@/lib/validation";
import { updateVariantPricingPreferences } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(variantPricingPreferencesSchema, await body(req));
    return json(await updateVariantPricingPreferences(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
