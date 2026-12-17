import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { getReconciliation }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Estado da conciliação: linhas, sugestões, órfãs dos dois lados.
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await getReconciliation(getDb(), await requireCompanyContext(req), {
      accountId: p.params.get("accountId") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
