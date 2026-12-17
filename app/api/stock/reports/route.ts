import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, stockReportQuerySchema } from "@/lib/validation";
import {
  stockReport, stockReportCsvExport,
} from "@/lib/repositories/stock-reports";
export const dynamic = "force-dynamic";
// Relatórios de estoque (JSON ou CSV ?format=csv), mesmos valores.
export async function GET(req: Request) {
  try {
    const u = new URL(req.url);
    const query = parseOrThrow(stockReportQuerySchema, {
      kind: u.searchParams.get("kind") ?? undefined,
      from: u.searchParams.get("from") ?? undefined,
      to: u.searchParams.get("to") ?? undefined,
      stockItemId: u.searchParams.get("stockItemId") ?? undefined,
      lotId: u.searchParams.get("lotId") ?? undefined,
      days: u.searchParams.get("days") ?? undefined,
      format: u.searchParams.get("format") ?? undefined,
    });
    const opts = {
      kind: query.kind, from: query.from, to: query.to,
      stockItemId: query.stockItemId, lotId: query.lotId,
      days: query.days,
    };
    if (query.format === "csv") {
      const csv = await stockReportCsvExport(getDb(), await requireCompanyContext(req), opts);
      return new Response(csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition":
            `attachment; filename="estoque-${query.kind}.csv"`,
        },
      });
    }
    return json(await stockReport(getDb(), await requireCompanyContext(req), opts));
  } catch (e) { return handleError(e); }
}
