
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { ingredientSchema, parseOrThrow } from "@/lib/validation";
import { saveIngredient, deleteIngredient } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; const data = parseOrThrow(ingredientSchema, await body(req)); return json(await saveIngredient(getDb(), await requireCompanyContext(req), data, id)); }
  catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await deleteIngredient(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
