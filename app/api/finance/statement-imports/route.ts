import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { financeStatementImportSchema, parseOrThrow }
  from "@/lib/validation";
import { importStatement, listStatementImports }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Importa extrato OFX/CSV: linhas com hash anti-duplicidade,
// nenhuma linha altera saldo sozinha.
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listStatementImports(
      getDb(), await requireCompanyContext(req), p.params.get("accountId") ?? undefined));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeStatementImportSchema, await body(req));
    const result = await importStatement(getDb(), await requireCompanyContext(req), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
