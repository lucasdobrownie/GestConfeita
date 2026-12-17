import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, pricingReportQuerySchema } from "@/lib/validation";
import { pricingReport, pricingReportCsvExport } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const query = parseOrThrow(pricingReportQuerySchema,
      Object.fromEntries(url.searchParams.entries()));
    if (query.format === "csv") {
      const csv = await pricingReportCsvExport(getDb(), await requireCompanyContext(req), query);
      return new Response(csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="precificacao.csv"',
        },
      });
    }
    return json(await pricingReport(getDb(), await requireCompanyContext(req), query));
  } catch (e) { return handleError(e); }
}
