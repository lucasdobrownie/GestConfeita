import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { unignoreStatementLine }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
export async function POST(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    return json(await unignoreStatementLine(getDb(), await requireCompanyContext(_req), id));
  } catch (e) { return handleError(e); }
}
