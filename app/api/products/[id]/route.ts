
import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { productSchema, parseOrThrow } from "@/lib/validation";
import { saveProduct, deleteProduct } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; const data = parseOrThrow(productSchema, await body(req)); return json(await saveProduct(getDb(), devContext(), data, id)); }
  catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await deleteProduct(getDb(), devContext(), id)); }
  catch (e) { return handleError(e); }
}
