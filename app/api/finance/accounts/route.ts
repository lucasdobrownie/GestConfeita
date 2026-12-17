import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeAccountSchema, parseOrThrow } from "@/lib/validation";
import {
  listFinanceAccounts, saveFinanceAccount,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { return json(await listFinanceAccounts(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeAccountSchema, await body(req));
    return json(await saveFinanceAccount(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
