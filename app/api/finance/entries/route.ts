import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { financeEntrySchema, parseOrThrow } from "@/lib/validation";
import {
  createFinanceEntry, listFinanceEntries,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listFinanceEntries(getDb(), devContext(), {
      q: p.q, page: p.page, pageSize: p.pageSize,
      kind: p.params.get("kind") ?? undefined,
      status: p.params.get("status") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeEntrySchema, await body(req));
    const result = await createFinanceEntry(getDb(), devContext(), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
