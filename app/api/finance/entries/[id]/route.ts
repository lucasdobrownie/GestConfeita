import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeEntryUpdateSchema, parseOrThrow,
} from "@/lib/validation";
import {
  getFinanceEntry, updateFinanceEntry,
} from "@/lib/repositories/finance";
export const dynamic = "force-dynamic";
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    return json(await getFinanceEntry(getDb(), devContext(), id));
  } catch (e) { return handleError(e); }
}
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(financeEntryUpdateSchema, await body(req));
    return json(await updateFinanceEntry(getDb(), devContext(), id, data));
  } catch (e) { return handleError(e); }
}
