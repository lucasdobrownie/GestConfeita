import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow,
  productionShoppingListActionSchema } from "@/lib/validation";
import { actionProductionShoppingList,
  getProductionShoppingList }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Detalhe e ações da lista: revisar, descartar ou converter em
// rascunhos de compra por fornecedor (nunca enviados).
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    return json(await getProductionShoppingList(
      getDb(), await requireCompanyContext(_req), id));
  } catch (e) { return handleError(e); }
}
export async function PATCH(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionShoppingListActionSchema, await body(req));
    return json(await actionProductionShoppingList(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
