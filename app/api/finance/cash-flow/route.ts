import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { getFinanceCashFlow } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
// Fluxo realizado por dia + previsto por vencimento (transferência
// neutra). Resultado/competência é a etapa 4.
export async function GET(req: Request) {
  try {
    const u = new URL(req.url);
    const from = u.searchParams.get("from") ?? undefined;
    const to = u.searchParams.get("to") ?? undefined;
    for (const d of [from, to]) {
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        throw new ApiError(400, "dados_invalidos",
          "Data no formato AAAA-MM-DD.");
      }
    }
    if (from && to && to < from) {
      throw new ApiError(400, "dados_invalidos",
        "Fim do período antes do início.");
    }
    return json(await getFinanceCashFlow(
      getDb(), await requireCompanyContext(req), { from, to }));
  } catch (e) { return handleError(e); }
}
