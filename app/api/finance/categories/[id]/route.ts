import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeCategorySchema, parseOrThrow,
} from "@/lib/validation";
import { saveFinanceCategory } from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(financeCategorySchema, await body(req));
    return json(await saveFinanceCategory(getDb(), devContext(), data, id));
  } catch (e) { return handleError(e); }
}
