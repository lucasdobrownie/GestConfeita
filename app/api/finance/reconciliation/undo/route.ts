import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeReconcileUndoSchema, parseOrThrow }
  from "@/lib/validation";
import { undoReconciliationMatch }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Desfazer é registro novo ligado ao match, com motivo.
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeReconcileUndoSchema, await body(req));
    return json(await undoReconciliationMatch(
      getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
