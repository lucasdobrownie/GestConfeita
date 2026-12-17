import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { financeSettlementSchema, parseOrThrow } from "@/lib/validation";
import {
  createFinanceSettlement, listFinanceSettlements,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listFinanceSettlements(getDb(), await requireCompanyContext(req), {
      page: p.page, pageSize: p.pageSize,
      accountId: p.params.get("accountId") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeSettlementSchema, await body(req));
    const result = await createFinanceSettlement(
      getDb(), await requireCompanyContext(req), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
