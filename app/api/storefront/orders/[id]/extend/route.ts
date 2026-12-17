import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { extendStorefrontDeadline } from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Prorrogação do prazo do sinal (member+), registrada.
export async function POST(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(await extendStorefrontDeadline(getDb(), devContext(), id, await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
