import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeRecurringRuleSchema, parseOrThrow }
  from "@/lib/validation";
import { listRecurringRules, saveRecurringRule }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Regras recorrentes: cadastro owner/admin, leitura de qualquer membro.
export async function GET() {
  try { return json(await listRecurringRules(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeRecurringRuleSchema, await body(req));
    return json(await saveRecurringRule(getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
