import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeReopenPeriodSchema, parseOrThrow,
} from "@/lib/validation";
import { reopenFinancePeriod }
  from "@/lib/repositories/finance-reports";
export const dynamic = "force-dynamic";
// Reabertura só do owner, com motivo e auditoria.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      financeReopenPeriodSchema, await body(req));
    return json(await reopenFinancePeriod(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
