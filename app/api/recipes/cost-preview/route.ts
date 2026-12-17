import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { recipePreviewSchema, parseOrThrow } from "@/lib/validation";
import { previewRecipeCost } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(recipePreviewSchema, await body(req));
    return json(await previewRecipeCost(getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
