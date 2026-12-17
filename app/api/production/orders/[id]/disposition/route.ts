import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, productionDispositionSchema,
} from "@/lib/validation";
import { dispositionProductionOrder }
  from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
// Disposição do WIP/produto aproveitável (owner/admin, motivo):
// perda, estoque, retrabalho ou outra demanda, parcial ou completa.
export async function POST(req: Request, { params }: Params) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionDispositionSchema, await body(req));
    return json(await dispositionProductionOrder(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
