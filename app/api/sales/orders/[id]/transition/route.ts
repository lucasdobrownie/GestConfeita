import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesTransitionSchema,
} from "@/lib/validation";
import { transitionSalesOrder } from "@/lib/repositories/sales";
export const dynamic = "force-dynamic";
// Emitir, revisar, aprovar/converter, recusar, expirar, confirmar,
// produção/pronto/entregar e cancelar — máquina de status no servidor,
// com versão esperada e chave de idempotência opcionais.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(salesTransitionSchema, await body(req));
    return json(await transitionSalesOrder(getDb(), await requireCompanyContext(req), id,
      data));
  } catch (e) { return handleError(e); }
}
