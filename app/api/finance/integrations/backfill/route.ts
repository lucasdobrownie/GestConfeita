import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeBackfillSchema, parseOrThrow }
  from "@/lib/validation";
import { runFinanceBackfill }
  from "@/lib/repositories/finance-integrations";
export const dynamic = "force-dynamic";
// Backfill conferido das Fases 4–6 (owner/admin): integra o
// histórico sem tocar nos lançamentos operacionais; repetir com a
// mesma chave devolve o relatório, repetir sem chave não duplica.
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeBackfillSchema, await body(req));
    const result = await runFinanceBackfill(
      getDb(), await requireCompanyContext(req), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
