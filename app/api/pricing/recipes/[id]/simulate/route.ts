import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, simulatePricingSchema } from "@/lib/validation";
import { simulateRecipePricing } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await req.json().catch(() => ({}));
    const { versionId, ...rest } = (raw ?? {}) as Record<string, unknown>;
    const data = parseOrThrow(simulatePricingSchema, rest);
    return json(await simulateRecipePricing(getDb(), await requireCompanyContext(req), id, {
      ...data, versionId: typeof versionId === "string" ? versionId : undefined,
    }));
  } catch (e) { return handleError(e); }
}
