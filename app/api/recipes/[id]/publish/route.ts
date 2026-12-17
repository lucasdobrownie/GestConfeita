import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { publishRecipeSchema, parseOrThrow } from "@/lib/validation";
import { publishRecipe } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await req.json().catch(() => ({}));
    const data = parseOrThrow(publishRecipeSchema, raw ?? {});
    return json(await publishRecipe(getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
