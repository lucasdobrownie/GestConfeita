import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, replenishmentQuerySchema } from "@/lib/validation";
import { getReplenishment } from "@/lib/repositories/replenishment";
export const dynamic = "force-dynamic";
// Sugestão de reposição com simulação informada (POST pelo corpo da
// simulação; é leitura/cálculo, nada é gravado).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(replenishmentQuerySchema, await body(req));
    return json(await getReplenishment(getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
export async function GET(req: Request) {
  try {
    return json(await getReplenishment(getDb(), await requireCompanyContext(req), {}));
  } catch (e) { return handleError(e); }
}
