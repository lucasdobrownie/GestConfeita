import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeRecurringRuleSchema, parseOrThrow,
} from "@/lib/validation";
import { saveRecurringRule }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Edita/pausa/encerra regra (owner/admin); títulos gerados permanecem.
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(financeRecurringRuleSchema, await body(req));
    return json(await saveRecurringRule(getDb(), await requireCompanyContext(req), data, id));
  } catch (e) { return handleError(e); }
}
