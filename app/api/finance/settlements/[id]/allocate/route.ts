import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeAllocateAdvanceSchema, parseOrThrow,
} from "@/lib/validation";
import { allocateFinanceAdvance } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
// Aloca adiantamento (sobra de baixa anterior) a um título.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(
      financeAllocateAdvanceSchema, await body(req));
    return json(await allocateFinanceAdvance(
      getDb(), devContext(), id, data));
  } catch (e) { return handleError(e); }
}
