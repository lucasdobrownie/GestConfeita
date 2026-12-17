import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, financeStatementLineIgnoreSchema, parseOrThrow,
} from "@/lib/validation";
import { ignoreStatementLine }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(
      financeStatementLineIgnoreSchema, await body(req));
    return json(await ignoreStatementLine(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
