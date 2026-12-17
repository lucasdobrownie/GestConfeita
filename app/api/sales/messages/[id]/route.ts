import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesMessageStateSchema,
} from "@/lib/validation";
import { updateMessageState } from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Estado do registro manual: aberta_no_whatsapp (link aberto, não
// prova envio) e marcada_enviada (confirmação da pessoa).
export async function PATCH(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(salesMessageStateSchema, await body(req));
    return json(await updateMessageState(
      getDb(), await requireCompanyContext(req), id, data.state));
  } catch (e) { return handleError(e); }
}
