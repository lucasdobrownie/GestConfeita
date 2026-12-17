import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, simulatePricingSchema } from "@/lib/validation";
import { simulateVariantPricing } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await req.json().catch(() => ({}));
    const data = parseOrThrow(simulatePricingSchema, raw ?? {});
    return json(await simulateVariantPricing(getDb(), devContext(), id, data));
  } catch (e) { return handleError(e); }
}
