import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, productionIncidentResolveSchema,
} from "@/lib/validation";
import { resolveProductionIncident }
  from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
// Resolver ocorrência aberta (falta/equipamento/atraso/outro).
export async function POST(req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionIncidentResolveSchema, await body(req));
    return json(await resolveProductionIncident(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
