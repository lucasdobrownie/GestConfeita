
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { supplierSchema, parseOrThrow } from "@/lib/validation";
import { saveSupplier, deleteSupplier, getSupplier } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await getSupplier(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; const data = parseOrThrow(supplierSchema, await body(req)); return json(await saveSupplier(getDb(), await requireCompanyContext(req), data, id)); }
  catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await deleteSupplier(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
