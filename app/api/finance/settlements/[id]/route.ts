import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { getFinanceSettlement } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    return json(await getFinanceSettlement(getDb(), devContext(), id));
  } catch (e) { return handleError(e); }
}
