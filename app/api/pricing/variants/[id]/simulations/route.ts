import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, saveSimulationSchema } from "@/lib/validation";
import { savePricingSimulation } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await req.json().catch(() => ({}));
    const data = parseOrThrow(saveSimulationSchema, raw ?? {});
    return json(await savePricingSimulation(getDb(), await requireCompanyContext(req), id, data), 201);
  } catch (e) { return handleError(e); }
}
