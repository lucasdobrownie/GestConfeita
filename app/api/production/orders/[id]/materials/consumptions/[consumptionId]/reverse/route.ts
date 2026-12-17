import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow,
  productionReverseMaterialSchema } from "@/lib/validation";
import { reverseProductionConsumption }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Estorno de consumo de material: owner/admin, motivo, operação
// inversa e parcela devolvida à reserva quando aplicável.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string;
    consumptionId: string }> },
) {
  try {
    const { id, consumptionId } = await params;
    if (!isUuid(id) || !isUuid(consumptionId)) {
      throw new ApiError(404, "nao_encontrado");
    }
    const data = parseOrThrow(
      productionReverseMaterialSchema, await body(req));
    return json(await reverseProductionConsumption(
      getDb(), await requireCompanyContext(req), id, consumptionId, data));
  } catch (e) { return handleError(e); }
}
