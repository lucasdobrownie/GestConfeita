import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeAccountSchema, parseOrThrow } from "@/lib/validation";
import {
  listFinanceAccounts, saveFinanceAccount,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET() {
  try { return json(await listFinanceAccounts(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeAccountSchema, await body(req));
    return json(await saveFinanceAccount(getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
