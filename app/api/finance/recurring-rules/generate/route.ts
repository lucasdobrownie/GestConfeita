import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeRecurringGenerateSchema, parseOrThrow }
  from "@/lib/validation";
import { generateRecurringEntries }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Gera ocorrências idempotentes até o horizonte (quem lança/baixa).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeRecurringGenerateSchema, await body(req));
    return json(await generateRecurringEntries(
      getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
