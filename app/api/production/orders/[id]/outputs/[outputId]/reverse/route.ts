import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow,
  productionReverseMaterialSchema } from "@/lib/validation";
import { reverseProductionOutput }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Estorno da entrada de produto acabado: owner/admin com motivo;
// produto já consumido/reservado bloqueia no livro-razão.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; outputId: string }> },
) {
  try {
    const { id, outputId } = await params;
    if (!isUuid(id) || !isUuid(outputId)) {
      throw new ApiError(404, "nao_encontrado");
    }
    const data = parseOrThrow(
      productionReverseMaterialSchema, await body(req));
    return json(await reverseProductionOutput(
      getDb(), await requireCompanyContext(req), id, outputId, data));
  } catch (e) { return handleError(e); }
}
