import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import {
  parseOrThrow, productionIncidentsQuerySchema,
} from "@/lib/validation";
import { listProductionIncidents }
  from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
// Ocorrências de produção por tipo/status/período (leitura).
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(productionIncidentsQuerySchema, {
      kind: params.get("kind") ?? undefined,
      status: params.get("status") ?? undefined,
      productionOrderId:
        params.get("productionOrderId") ?? undefined,
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
      page: params.get("page") ?? undefined,
      pageSize: params.get("pageSize") ?? undefined,
    });
    return json(await listProductionIncidents(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
