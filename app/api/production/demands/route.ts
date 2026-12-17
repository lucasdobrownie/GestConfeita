import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionDemandsQuerySchema }
  from "@/lib/validation";
import { listProductionDemands }
  from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
// Fila de demandas de produção (com restante não alocado),
// ordenada por prioridade e data planejada. Leitura não escreve:
// viewer lê sem disparar sincronização.
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(productionDemandsQuerySchema, {
      q: params.get("q") ?? "",
      page: params.get("page") ?? 1,
      pageSize: params.get("pageSize") ?? 20,
      status: params.get("status") ?? undefined,
      mode: params.get("mode") ?? undefined,
      salesOrderId: params.get("salesOrderId") ?? undefined,
      plannedFrom: params.get("plannedFrom") ?? undefined,
      plannedTo: params.get("plannedTo") ?? undefined,
      onlyCurrent: params.get("onlyCurrent") ?? undefined,
      onlyOpen: params.get("onlyOpen") ?? undefined,
    });
    return json(await listProductionDemands(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
