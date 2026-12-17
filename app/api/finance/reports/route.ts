import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import {
  financeReportQuerySchema, parseOrThrow,
} from "@/lib/validation";
import {
  getFinanceReport, getFinanceReportCsv,
} from "@/lib/repositories/finance-reports";
export const dynamic = "force-dynamic";
// Relatórios financeiros (Fase 7 etapa 4): mensal caixa ×
// competência lado a lado, resultado, lucro por encomenda/produto,
// previsto com atrasados e exportação CSV (?format=csv). Mês
// fechado devolve a versão congelada do fechamento.
export async function GET(req: Request) {
  try {
    const u = new URL(req.url);
    const query = parseOrThrow(financeReportQuerySchema, {
      month: u.searchParams.get("month") ?? undefined,
      from: u.searchParams.get("from") ?? undefined,
      to: u.searchParams.get("to") ?? undefined,
    });
    if (u.searchParams.get("format") === "csv") {
      const { csv, fileName } = await getFinanceReportCsv(
        getDb(), await requireCompanyContext(req), query);
      return new Response(csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition":
            `attachment; filename="${fileName}"`,
        },
      });
    }
    return json(await getFinanceReport(getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
