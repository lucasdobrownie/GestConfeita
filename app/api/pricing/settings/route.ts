import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, pricingSettingSchema } from "@/lib/validation";
import { createPricingSetting, listPricingSettings } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { return json(await listPricingSettings(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(pricingSettingSchema, await body(req));
    return json(await createPricingSetting(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
