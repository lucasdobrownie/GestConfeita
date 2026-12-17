import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { recipeSchema, parseOrThrow } from "@/lib/validation";
import { listRecipes, saveRecipe } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listRecipes(getDb(), await requireCompanyContext(req), {
      q: p.q, page: p.page, pageSize: p.pageSize,
      status: p.params.get("status") ?? undefined,
      purpose: p.params.get("purpose") ?? undefined,
      productId: p.params.get("productId") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(recipeSchema, await body(req));
    return json(await saveRecipe(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
