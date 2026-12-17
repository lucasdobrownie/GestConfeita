import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { cancelStorefrontOrderInternal } from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Cancelamento interno: pós-confirmação owner/admin com acerto/disposição.
export async function POST(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(await cancelStorefrontOrderInternal(getDb(), await requireCompanyContext(req), id, await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
