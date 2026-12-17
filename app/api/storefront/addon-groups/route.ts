import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { saveStorefrontAddonGroup } from "@/lib/repositories/storefront";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    const res = json(await saveStorefrontAddonGroup(getDb(), devContext(), await body(req)), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
