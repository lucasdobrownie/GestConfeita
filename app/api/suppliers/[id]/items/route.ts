import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, supplierItemSchema } from "@/lib/validation";
import { listSupplierItems, saveSupplierItem } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await listSupplierItems(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(supplierItemSchema, await body(req));
    return json(await saveSupplierItem(getDb(), await requireCompanyContext(req), id, data), 201);
  } catch (e) { return handleError(e); }
}
