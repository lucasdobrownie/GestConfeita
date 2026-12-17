import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { getFinanceIntegrationsStatus }
  from "@/lib/repositories/finance-integrations";
export const dynamic = "force-dynamic";
// Financeiro (Fase 7 etapa 2): estado das integrações, regra da
// conta padrão, competência acumulada e pendências visíveis.
export async function GET() {
  try {
    return json(await getFinanceIntegrationsStatus(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
