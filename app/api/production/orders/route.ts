import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  parseOrThrow, productionOrderCreateSchema,
  productionOrdersQuerySchema,
} from "@/lib/validation";
import {
  createProductionOrders, listProductionOrders,
} from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Ordens de produção (Fase 6, etapa 2): listar e criar ordem
// individual, agrupada só entre itens realmente iguais ou dividida
// em fornadas. Criação idempotente por chave; sem efeito em estoque.
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(productionOrdersQuerySchema, {
      q: params.get("q") ?? "",
      page: params.get("page") ?? 1,
      pageSize: params.get("pageSize") ?? 20,
      status: params.get("status") ?? undefined,
      assigneeUserId: params.get("assigneeUserId") ?? undefined,
      plannedFrom: params.get("plannedFrom") ?? undefined,
      plannedTo: params.get("plannedTo") ?? undefined,
      onlyOpen: params.get("onlyOpen") ?? undefined,
      onlyUnassigned: params.get("onlyUnassigned") ?? undefined,
    });
    return json(await listProductionOrders(
      getDb(), devContext(), query));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionOrderCreateSchema, await body(req));
    const result = await createProductionOrders(
      getDb(), devContext(), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
