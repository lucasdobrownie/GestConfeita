import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeInstallmentsSchema, parseOrThrow,
} from "@/lib/validation";
import { renegotiateInstallmentGroup }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
// Renegocia o saldo aberto do grupo (owner/admin, com histórico).
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(financeInstallmentsSchema, await body(req));
    const result = await renegotiateInstallmentGroup(
      getDb(), await requireCompanyContext(req), id, data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
