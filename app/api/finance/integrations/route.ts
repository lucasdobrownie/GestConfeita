import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getFinanceIntegrationsStatus }
  from "@/lib/repositories/finance-integrations";
export const dynamic = "force-dynamic";
// Financeiro (Fase 7 etapa 2): estado das integrações, regra da
// conta padrão, competência acumulada e pendências visíveis.
export async function GET(req: Request) {
  try {
    return json(await getFinanceIntegrationsStatus(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
