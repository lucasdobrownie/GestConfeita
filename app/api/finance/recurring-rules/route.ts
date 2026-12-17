import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeRecurringRuleSchema, parseOrThrow }
  from "@/lib/validation";
import { listRecurringRules, saveRecurringRule }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Regras recorrentes: cadastro owner/admin, leitura de qualquer membro.
export async function GET(req: Request) {
  try { return json(await listRecurringRules(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeRecurringRuleSchema, await body(req));
    return json(await saveRecurringRule(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
