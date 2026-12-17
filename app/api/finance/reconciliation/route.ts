import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { getReconciliation }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Estado da conciliação: linhas, sugestões, órfãs dos dois lados.
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await getReconciliation(getDb(), devContext(), {
      accountId: p.params.get("accountId") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
