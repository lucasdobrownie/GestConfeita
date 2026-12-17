import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, parseOrThrow, productionPostOutputSchema }
  from "@/lib/validation";
import { postProductionOutputToStock }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Posta a entrada pendente do produto acabado após ativação do
// controle de saldo da variação; repetir não duplica.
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
      productionPostOutputSchema, await body(req));
    return json(await postProductionOutputToStock(
      getDb(), await requireCompanyContext(req), id, outputId, data));
  } catch (e) { return handleError(e); }
}
