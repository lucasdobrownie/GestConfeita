import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionMaterialsQuerySchema }
  from "@/lib/validation";
import { getProductionMaterials }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Materiais consolidados das ordens abertas do dia/período:
// necessário/reservado/pendente/consumido e falta real.
export async function GET(req: Request) {
  try {
    const params = Object.fromEntries(
      new URL(req.url).searchParams);
    const query = parseOrThrow(
      productionMaterialsQuerySchema, params);
    return json(await getProductionMaterials(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
