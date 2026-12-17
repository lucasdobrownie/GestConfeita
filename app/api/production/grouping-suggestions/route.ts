import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { getProductionGroupingSuggestions }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Sugestões de agrupamento: só demandas realmente iguais (mesma
// grouping_key estrita e data planejada). Agrupar é confirmado
// pela criação da ordem, nunca fusão silenciosa no padrão.
export async function GET() {
  try {
    return json(await getProductionGroupingSuggestions(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
