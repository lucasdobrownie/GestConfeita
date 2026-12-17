import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { getProductionOrderMaterials }
  from "@/lib/repositories/production-materials";
export const dynamic = "force-dynamic";
// Materiais, consumos e saídas da ordem (leitura de qualquer
// membro; viewer não escreve nas ações filhas).
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    return json(await getProductionOrderMaterials(
      getDb(), devContext(), id));
  } catch (e) { return handleError(e); }
}
