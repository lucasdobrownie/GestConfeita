import { getDb } from "@/lib/db/client";
import { handleError, json } from "@/lib/api-helpers";
import { getPublicProduct } from "@/lib/repositories/storefront-public";
export const dynamic = "force-dynamic";
export async function GET(_req: Request,
  { params }: { params: Promise<{ slug: string; productSlug: string }> }) {
  try {
    const { slug, productSlug } = await params;
    const res = json(await getPublicProduct(getDb(), slug, productSlug));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
