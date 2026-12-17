import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, productionOrderActionSchema,
} from "@/lib/validation";
import { actionProductionOrder }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
// Executar a ordem: iniciar/pausar/retomar/bloquear/desbloquear/
// cancelar/desagrupar e concluir (parcial ou final) com quantidade
// boa/perdida por alocação. Sem baixa de material nesta etapa.
export async function POST(req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionOrderActionSchema, await body(req));
    return json(await actionProductionOrder(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
