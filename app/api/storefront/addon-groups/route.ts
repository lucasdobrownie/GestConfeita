import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { saveStorefrontAddonGroup } from "@/lib/repositories/storefront";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    const res = json(await saveStorefrontAddonGroup(getDb(), await requireCompanyContext(req), await body(req)), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
