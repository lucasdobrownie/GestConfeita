import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesStockActionSchema,
} from "@/lib/validation";
import { completeSalesOrderStock }
  from "@/lib/repositories/sales";
export const dynamic = "force-dynamic";
// Estoque da encomenda (Fase 5, etapa 4): completar a reserva quando
// o item chega, sem duplicar a parte já reservada. Parcial só
// owner/admin com motivo; falta continua detalhada na resposta.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(salesStockActionSchema, await body(req));
    return json(await completeSalesOrderStock(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
