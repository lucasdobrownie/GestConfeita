import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, pricingReviewsQuerySchema } from "@/lib/validation";
import { listPricingReviews } from "@/lib/repositories/pricing";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const query = parseOrThrow(pricingReviewsQuerySchema,
      Object.fromEntries(url.searchParams.entries()));
    return json(await listPricingReviews(getDb(), devContext(), query));
  } catch (e) { return handleError(e); }
}
