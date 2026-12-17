import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, supplierItemSchema } from "@/lib/validation";
import { deleteSupplierItem, saveSupplierItem } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function PUT(req: Request, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    const data = parseOrThrow(supplierItemSchema, await body(req));
    return json(await saveSupplierItem(getDb(), await requireCompanyContext(req), id, data, itemId));
  } catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    return json(await deleteSupplierItem(getDb(), await requireCompanyContext(_req), id, itemId));
  } catch (e) { return handleError(e); }
}
