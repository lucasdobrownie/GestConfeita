import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  financeCorrectionSchema, parseOrThrow,
} from "@/lib/validation";
import { correctFinanceSettlement }
  from "@/lib/repositories/finance-reports";
export const dynamic = "force-dynamic";
// Correção de período fechado: estorno datado no período aberto
// referenciando a baixa original (owner/admin).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeCorrectionSchema, await body(req));
    const result = await correctFinanceSettlement(
      getDb(), await requireCompanyContext(req), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
