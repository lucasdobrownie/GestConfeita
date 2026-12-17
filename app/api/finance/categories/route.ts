import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { financeCategorySchema, parseOrThrow } from "@/lib/validation";
import {
  listFinanceCategories, saveFinanceCategory,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { return json(await listFinanceCategories(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(financeCategorySchema, await body(req));
    return json(await saveFinanceCategory(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
