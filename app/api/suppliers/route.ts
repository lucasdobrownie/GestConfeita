
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { supplierSchema, parseOrThrow } from "@/lib/validation";
import { listSuppliers, saveSupplier } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { const p = paging(req); return json(await listSuppliers(getDb(), await requireCompanyContext(req), { q: p.q, page: p.page, pageSize: p.pageSize  })); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try { const data = parseOrThrow(supplierSchema, await body(req)); return json(await saveSupplier(getDb(), await requireCompanyContext(req), data), 201); }
  catch (e) { return handleError(e); }
}
