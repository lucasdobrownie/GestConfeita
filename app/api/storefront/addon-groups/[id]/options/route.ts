import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { saveStorefrontAddonOption } from "@/lib/repositories/storefront";
export const dynamic = "force-dynamic";
export async function POST(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await saveStorefrontAddonOption(
      getDb(), devContext(), id, await body(req)), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
