import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { getProductionManualOptions }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Produção manual para estoque (Fase 6, etapa 3): variações
// produzidas com ficha principal publicada e estado do item.
export async function GET() {
  try {
    return json(await getProductionManualOptions(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
