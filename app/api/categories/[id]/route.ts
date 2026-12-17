
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { categorySchema, parseOrThrow } from "@/lib/validation";
import { saveCategory, deleteCategory } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; const data = parseOrThrow(categorySchema, await body(req)); return json(await saveCategory(getDb(), await requireCompanyContext(req), data, id)); }
  catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await deleteCategory(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
