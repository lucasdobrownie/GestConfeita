import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { saveStorefrontProductPublication } from "@/lib/repositories/storefront";
export const dynamic = "force-dynamic";
export async function PUT(req: Request,
  { params }: { params: Promise<{ productId: string }> }) {
  try {
    const { productId } = await params;
    const res = json(await saveStorefrontProductPublication(
      getDb(), await requireCompanyContext(req), productId, await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
