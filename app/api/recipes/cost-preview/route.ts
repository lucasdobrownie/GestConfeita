import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { recipePreviewSchema, parseOrThrow } from "@/lib/validation";
import { previewRecipeCost } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(recipePreviewSchema, await body(req));
    return json(await previewRecipeCost(getDb(), devContext(), data));
  } catch (e) { return handleError(e); }
}
