import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getProductionManualOptions }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Produção manual para estoque (Fase 6, etapa 3): variações
// produzidas com ficha principal publicada e estado do item.
export async function GET(req: Request) {
  try {
    return json(await getProductionManualOptions(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
