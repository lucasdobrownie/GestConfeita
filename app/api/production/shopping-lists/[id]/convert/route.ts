import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow,
  productionShoppingListActionSchema } from "@/lib/validation";
import { actionProductionShoppingList }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Converte a lista em rascunhos de compra por fornecedor (Fase 4,
// origem estruturada, idempotente); nunca envia ao fornecedor.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionShoppingListActionSchema,
      { ...(await body(req)), action: "converter" });
    return json(await actionProductionShoppingList(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
