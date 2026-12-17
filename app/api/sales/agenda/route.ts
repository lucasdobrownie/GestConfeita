import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getSalesAgenda } from "@/lib/repositories/sales-notifications";
export const dynamic = "force-dynamic";
// Agenda de entregas/retiradas por dia/semana no fuso da empresa +
// filas de atenção (atrasadas, sinal, saldo, vencendo, aniversário).
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    return json(await getSalesAgenda(getDb(), await requireCompanyContext(req), {
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
