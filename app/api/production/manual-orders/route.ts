import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionManualOrderSchema }
  from "@/lib/validation";
import { createProductionManualOrder }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Cria produção manual para estoque com reserva própria dos
// insumos; concluir entra o produto acabado (etapa 3).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionManualOrderSchema, await body(req));
    const result = await createProductionManualOrder(
      getDb(), await requireCompanyContext(req), data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
