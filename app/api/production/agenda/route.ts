import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionAgendaQuerySchema }
  from "@/lib/validation";
import { getProductionAgenda }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Agenda de produção do dia/semana (mobile-first): ordens,
// atrasadas, sem data, demandas não alocadas, sugestões de
// agrupamento, responsáveis e carga × capacidade. Leitura não
// escreve; a sincronização/backfill é o POST /sync explícito.
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const query = parseOrThrow(productionAgendaQuerySchema, {
      date: params.get("date") ?? undefined,
      view: params.get("view") ?? undefined,
      status: params.get("status") ?? undefined,
      assigneeUserId: params.get("assigneeUserId") ?? undefined,
    });
    return json(await getProductionAgenda(
      getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
