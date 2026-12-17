
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { productSchema, parseOrThrow } from "@/lib/validation";
import { listProducts, saveProduct } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { const p = paging(req); return json(await listProducts(getDb(), await requireCompanyContext(req), { q: p.q, page: p.page, pageSize: p.pageSize , categoryId: p.params.get("categoryId") ?? undefined, status: p.params.get("status") ?? undefined })); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try { const data = parseOrThrow(productSchema, await body(req)); return json(await saveProduct(getDb(), await requireCompanyContext(req), data), 201); }
  catch (e) { return handleError(e); }
}
