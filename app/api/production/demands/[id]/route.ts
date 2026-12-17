import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import { ApiError, parseOrThrow, productionDemandPatchSchema }
  from "@/lib/validation";
import {
  getProductionDemand, patchProductionDemandPriority,
} from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
async function idOf(params: Params["params"]) {
  const { id } = await params;
  if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
  return id;
}
export async function GET(_req: Request, { params }: Params) {
  try {
    return json(await getProductionDemand(
      getDb(), await requireCompanyContext(_req), await idOf(params)));
  } catch (e) { return handleError(e); }
}
// Ajuste manual de prioridade (member+; viewer não escreve).
export async function PATCH(req: Request, { params }: Params) {
  try {
    const data = parseOrThrow(
      productionDemandPatchSchema, await body(req));
    return json(await patchProductionDemandPriority(
      getDb(), await requireCompanyContext(req), await idOf(params), data));
  } catch (e) { return handleError(e); }
}
