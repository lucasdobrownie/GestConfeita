import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { revokeStorefrontTrackingToken } from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Revogação do token de acompanhamento (owner/admin).
export async function POST(_req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(await revokeStorefrontTrackingToken(getDb(), await requireCompanyContext(_req), id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
