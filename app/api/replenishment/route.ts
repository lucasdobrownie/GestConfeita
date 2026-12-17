import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, replenishmentQuerySchema } from "@/lib/validation";
import { getReplenishment } from "@/lib/repositories/replenishment";
export const dynamic = "force-dynamic";
// Sugestão de reposição com simulação informada (POST pelo corpo da
// simulação; é leitura/cálculo, nada é gravado).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(replenishmentQuerySchema, await body(req));
    return json(await getReplenishment(getDb(), devContext(), data));
  } catch (e) { return handleError(e); }
}
export async function GET() {
  try {
    return json(await getReplenishment(getDb(), devContext(), {}));
  } catch (e) { return handleError(e); }
}
