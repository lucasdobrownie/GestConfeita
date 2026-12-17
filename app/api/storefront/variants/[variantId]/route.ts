import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { saveStorefrontVariantPublication } from "@/lib/repositories/storefront";
export const dynamic = "force-dynamic";
export async function PUT(req: Request,
  { params }: { params: Promise<{ variantId: string }> }) {
  try {
    const { variantId } = await params;
    const res = json(await saveStorefrontVariantPublication(
      getDb(), await requireCompanyContext(req), variantId, await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
