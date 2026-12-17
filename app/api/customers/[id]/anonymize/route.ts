import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, customerAnonymizeSchema, parseOrThrow,
} from "@/lib/validation";
import { anonymizeCustomer } from "@/lib/repositories/customers";
export const dynamic = "force-dynamic";
// Anonimização LGPD (owner/admin, motivo obrigatório, auditada).
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(customerAnonymizeSchema, await body(req));
    return json(await anonymizeCustomer(
      getDb(), await requireCompanyContext(req), id, data.reason));
  } catch (e) { return handleError(e); }
}
