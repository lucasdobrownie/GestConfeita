import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeReverseSettlementSchema, parseOrThrow,
} from "@/lib/validation";
import { reverseFinanceSettlement } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
// Estornar baixa é owner/admin (matriz §2.4): baixa inversa ligada.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(
      financeReverseSettlementSchema, await body(req));
    const result = await reverseFinanceSettlement(
      getDb(), await requireCompanyContext(req), id, data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
