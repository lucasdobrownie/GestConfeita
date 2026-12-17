import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getFinanceOverview } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
// Financeiro (Fase 7 etapa 1): saldos derivados, vencendo hoje,
// atrasados, adiantamentos e fluxo previsto.
export async function GET(req: Request) {
  try { return json(await getFinanceOverview(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
