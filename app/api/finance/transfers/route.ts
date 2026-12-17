import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { financeTransferSchema, parseOrThrow } from "@/lib/validation";
import {
  createFinanceTransfer, listFinanceTransfers,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listFinanceTransfers(getDb(), devContext(), {
      page: p.page, pageSize: p.pageSize,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeTransferSchema, await body(req));
    const result = await createFinanceTransfer(
      getDb(), devContext(), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
