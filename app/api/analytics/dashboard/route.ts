import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getAnalyticsDashboard } from "@/lib/repositories/analytics";
export const dynamic = "force-dynamic";
// Painel inicial (Fase 8): atenção agora + indicadores do período.
// A query inteira vai ao orquestrador (period/from/to/compare e
// filtros); permissão e valores sensíveis são filtrados no servidor.
export async function GET(req: Request) {
  try {
    const query = Object.fromEntries(new URL(req.url).searchParams);
    const res = json(await getAnalyticsDashboard(getDb(), await requireCompanyContext(req), query));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
