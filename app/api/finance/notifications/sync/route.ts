import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { syncFinanceSchedule }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Gera recorrências até o horizonte e sincroniza notificações
// internas de vencimento/atraso (sem envio externo).
export async function POST() {
  try { return json(await syncFinanceSchedule(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
