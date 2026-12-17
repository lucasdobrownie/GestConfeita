import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeCancelEntrySchema, parseOrThrow,
} from "@/lib/validation";
import { cancelFinanceEntry } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
// Cancelar título é owner/admin (matriz §2.4) e exige motivo.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(financeCancelEntrySchema, await body(req));
    return json(await cancelFinanceEntry(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
