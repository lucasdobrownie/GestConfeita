import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { syncFinanceSchedule }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Gera recorrências até o horizonte e sincroniza notificações
// internas de vencimento/atraso (sem envio externo).
export async function POST(req: Request) {
  try { return json(await syncFinanceSchedule(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
