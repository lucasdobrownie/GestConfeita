import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getProductionGroupingSuggestions }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Sugestões de agrupamento: só demandas realmente iguais (mesma
// grouping_key estrita e data planejada). Agrupar é confirmado
// pela criação da ordem, nunca fusão silenciosa no padrão.
export async function GET(req: Request) {
  try {
    return json(await getProductionGroupingSuggestions(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
