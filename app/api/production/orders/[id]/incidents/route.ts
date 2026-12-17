import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, productionIncidentCreateSchema,
  productionIncidentsQuerySchema,
} from "@/lib/validation";
import {
  createProductionIncident, listProductionIncidents,
} from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
// Ocorrências da ordem (Fase 6, etapa 4): perda de material/
// produto, retrabalho com ordem filha, falta, equipamento, atraso.
// Perda comum é member+; retrabalho com material extra é admin.
export async function GET(req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const query = parseOrThrow(productionIncidentsQuerySchema, {
      productionOrderId: id, pageSize: 100,
    });
    return json(await listProductionIncidents(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionIncidentCreateSchema, await body(req));
    return json(await createProductionIncident(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
