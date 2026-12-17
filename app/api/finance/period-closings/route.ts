import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  financeClosePeriodSchema, parseOrThrow,
} from "@/lib/validation";
import {
  closeFinancePeriod, listFinancePeriodClosings,
} from "@/lib/repositories/finance-reports";
export const dynamic = "force-dynamic";
// Fechamento de período (owner/admin fecha; reabrir é só owner).
export async function GET(req: Request) {
  try {
    return json(await listFinancePeriodClosings(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeClosePeriodSchema, await body(req));
    const result = await closeFinancePeriod(
      getDb(), await requireCompanyContext(req), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
