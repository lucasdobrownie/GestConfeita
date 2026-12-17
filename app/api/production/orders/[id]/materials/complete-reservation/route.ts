import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow,
  productionCompleteReservationSchema } from "@/lib/validation";
import { completeProductionReservation }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Completa a reserva existente (encomenda/própria) com o material
// que chegou; parcial explícito é owner/admin com motivo.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = parseOrThrow(
      productionCompleteReservationSchema, await body(req));
    return json(await completeProductionReservation(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
