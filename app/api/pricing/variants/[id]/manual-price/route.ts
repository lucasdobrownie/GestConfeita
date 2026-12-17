import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { manualPriceSchema, parseOrThrow } from "@/lib/validation";
import { manualVariantPrice } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(manualPriceSchema, await body(req));
    return json(await manualVariantPrice(getDb(), devContext(), id, data));
  } catch (e) { return handleError(e); }
}
