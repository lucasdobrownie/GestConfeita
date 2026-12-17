import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionCapacityQuerySchema }
  from "@/lib/validation";
import { getProductionCapacityOverview }
  from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
// Carga estimada × capacidade por dia (estimativa rotulada; sem
// capacidade configurada, nenhum percentual é inventado).
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(productionCapacityQuerySchema, {
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
    });
    return json(await getProductionCapacityOverview(
      getDb(), devContext(), query));
  } catch (e) { return handleError(e); }
}
