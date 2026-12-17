import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, pricingSettingSchema } from "@/lib/validation";
import { createPricingSetting, listPricingSettings } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET() {
  try { return json(await listPricingSettings(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(pricingSettingSchema, await body(req));
    return json(await createPricingSetting(getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
