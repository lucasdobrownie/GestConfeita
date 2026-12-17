import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getAnalyticsReport } from "@/lib/repositories/analytics";
export const dynamic = "force-dynamic";
// Relatórios detalhados (Fase 8): ?section=visao-geral|vendas|
// produtos|clientes|producao|estoque|compras|financeiro|metas,
// mais período/comparação/filtros. Validação e permissão no servidor.
export async function GET(req: Request) {
  try {
    const query = Object.fromEntries(new URL(req.url).searchParams);
    const res = json(await getAnalyticsReport(getDb(), await requireCompanyContext(req), query));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
