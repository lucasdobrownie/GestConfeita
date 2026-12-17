
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { categorySchema, parseOrThrow } from "@/lib/validation";
import { listCategories, saveCategory } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { const p = paging(req); return json(await listCategories(getDb(), await requireCompanyContext(req), { q: p.q, page: p.page, pageSize: p.pageSize , scope: p.params.get("scope") ?? undefined })); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try { const data = parseOrThrow(categorySchema, await body(req)); return json(await saveCategory(getDb(), await requireCompanyContext(req), data), 201); }
  catch (e) { return handleError(e); }
}
