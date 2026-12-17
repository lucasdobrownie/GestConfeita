import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { deleteProductionCapacityDay }
  from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    return json(await deleteProductionCapacityDay(
      getDb(), await requireCompanyContext(_req), id));
  } catch (e) { return handleError(e); }
}
