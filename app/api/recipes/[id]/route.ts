import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { recipeSchema, parseOrThrow } from "@/lib/validation";
import { getRecipe, saveRecipe, deleteRecipe } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await getRecipe(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(recipeSchema, await body(req));
    return json(await saveRecipe(getDb(), await requireCompanyContext(req), data, id));
  } catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await deleteRecipe(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
