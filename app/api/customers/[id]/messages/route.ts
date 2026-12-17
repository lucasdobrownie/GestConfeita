import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesMessagePrepareSchema,
} from "@/lib/validation";
import { prepareCustomerMessage } from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Mensagem preparada para o cliente (ex.: aniversário, com
// consentimento de marketing). Link manual, sem envio automático.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(salesMessagePrepareSchema, await body(req));
    const result = await prepareCustomerMessage(
      getDb(), await requireCompanyContext(req), id, data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
