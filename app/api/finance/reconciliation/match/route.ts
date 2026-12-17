import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeReconcileMatchSchema, parseOrThrow }
  from "@/lib/validation";
import { confirmReconciliationMatch }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Confirmação humana do par linha ↔ baixa.
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeReconcileMatchSchema, await body(req));
    return json(await confirmReconciliationMatch(
      getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
