import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { deleteProductionMemberCapacity }
  from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const { userId } = await params;
    if (!isUuid(userId)) throw new ApiError(404, "nao_encontrado");
    return json(await deleteProductionMemberCapacity(
      getDb(), devContext(), userId));
  } catch (e) { return handleError(e); }
}
