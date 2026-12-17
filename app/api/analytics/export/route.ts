import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError } from "@/lib/api-helpers";
import { getAnalyticsCsv } from "@/lib/repositories/analytics";
export const dynamic = "force-dynamic";
// CSV brasileiro da mesma consulta da tela (mesmos filtros, período,
// fuso e permissões). Download direto, sem cache.
export async function GET(req: Request) {
  try {
    const query = Object.fromEntries(new URL(req.url).searchParams);
    const { csv, fileName } = await getAnalyticsCsv(getDb(), await requireCompanyContext(req), query);
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${fileName}"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) { return handleError(e); }
}
