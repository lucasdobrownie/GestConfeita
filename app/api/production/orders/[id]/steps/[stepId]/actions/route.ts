import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, productionStepActionSchema,
} from "@/lib/validation";
import { actionProductionStep }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string; stepId: string }> };
// Checklist executável: iniciar/pausar/retomar/concluir/ignorar/
// bloquear/desbloquear/atribuir, com tempos registrados. Ignorar
// etapa obrigatória é owner/admin com motivo.
export async function POST(req: Request, { params }: Params) {
  try {
    const { id, stepId } = await params;
    if (!isUuid(id) || !isUuid(stepId)) {
      throw new ApiError(404, "nao_encontrado");
    }
    const data = parseOrThrow(
      productionStepActionSchema, await body(req));
    return json(await actionProductionStep(
      getDb(), await requireCompanyContext(req), id, stepId, data));
  } catch (e) { return handleError(e); }
}
