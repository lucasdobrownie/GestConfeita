import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { syncProductionNotifications }
  from "@/lib/repositories/production-incidents";
export const dynamic = "force-dynamic";
// Sincronização explícita das notificações internas de produção
// (member+; viewer não dispara). Nenhum envio externo é fingido.
export async function POST() {
  try {
    return json(await syncProductionNotifications(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
