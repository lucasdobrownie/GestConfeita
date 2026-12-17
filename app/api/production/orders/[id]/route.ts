import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, productionOrderPatchSchema,
} from "@/lib/validation";
import {
  getProductionOrder, patchProductionOrder,
} from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
async function idOf(params: Params["params"]) {
  const { id } = await params;
  if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
  return id;
}
// Detalhe da ordem: alocações/encomendas, checklist snapshot,
// ficha/instruções e histórico. Leitura não escreve.
export async function GET(_req: Request, { params }: Params) {
  try {
    return json(await getProductionOrder(
      getDb(), devContext(), await idOf(params)));
  } catch (e) { return handleError(e); }
}
// Reagendar, atribuir responsável entre membros e prioridade.
export async function PATCH(req: Request, { params }: Params) {
  try {
    const data = parseOrThrow(
      productionOrderPatchSchema, await body(req));
    return json(await patchProductionOrder(
      getDb(), devContext(), await idOf(params), data));
  } catch (e) { return handleError(e); }
}
