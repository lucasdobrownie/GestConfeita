import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { syncProductionNotifications }
  from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
// Sincronização explícita das notificações internas de produção
// (member+; viewer não dispara). Nenhum envio externo é fingido.
export async function POST(req: Request) {
  try {
    return json(await syncProductionNotifications(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
