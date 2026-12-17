import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import {
  parseOrThrow, productionReportsQuerySchema,
} from "@/lib/validation";
import { getProductionReports }
  from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
// Relatório operacional da produção: hoje, atrasadas, bloqueadas,
// concluídas, perdas e carga/capacidade. Sem financeiro (Fase 7)
// nem indicadores gerenciais históricos (Fase 8).
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(productionReportsQuerySchema, {
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
    });
    return json(await getProductionReports(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
