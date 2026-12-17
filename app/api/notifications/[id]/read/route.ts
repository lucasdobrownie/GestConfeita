import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, notificationReadSchema, parseOrThrow,
} from "@/lib/validation";
import { markNotificationRead } from "@/lib/repositories/sales-notifications";
export const dynamic = "force-dynamic";
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(notificationReadSchema,
      await body(req).catch(() => ({})));
    return json(await markNotificationRead(
      getDb(), await requireCompanyContext(req), id, data.read));
  } catch (e) { return handleError(e); }
}
