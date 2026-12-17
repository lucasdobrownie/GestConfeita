import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionShoppingListCreateSchema,
  productionShoppingListsQuerySchema } from "@/lib/validation";
import { createProductionShoppingList,
  listProductionShoppingLists }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Lista de compras da falta real da produção (sem contar reserva
// duas vezes). Gerar não envia nada a fornecedor.
export async function GET(req: Request) {
  try {
    const params = Object.fromEntries(
      new URL(req.url).searchParams);
    const query = parseOrThrow(
      productionShoppingListsQuerySchema, params);
    return json(await listProductionShoppingLists(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionShoppingListCreateSchema, await body(req));
    const result = await createProductionShoppingList(
      getDb(), await requireCompanyContext(req), data);
    return json(result, result.deduplicated ? 200 : 201);
  } catch (e) { return handleError(e); }
}
