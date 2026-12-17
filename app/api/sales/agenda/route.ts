import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { getSalesAgenda } from "@/lib/repositories/sales-notifications";
export const dynamic = "force-dynamic";
// Agenda de entregas/retiradas por dia/semana no fuso da empresa +
// filas de atenção (atrasadas, sinal, saldo, vencendo, aniversário).
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    return json(await getSalesAgenda(getDb(), devContext(), {
      from: params.get("from") ?? undefined,
      to: params.get("to") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
