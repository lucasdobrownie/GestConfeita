import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, saveSimulationSchema } from "@/lib/validation";
import { savePricingSimulation } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await req.json().catch(() => ({}));
    const data = parseOrThrow(saveSimulationSchema, raw ?? {});
    return json(await savePricingSimulation(getDb(), devContext(), id, data), 201);
  } catch (e) { return handleError(e); }
}
