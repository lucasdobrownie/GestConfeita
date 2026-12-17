
import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { supplierSchema, parseOrThrow } from "@/lib/validation";
import { listSuppliers, saveSupplier } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { const p = paging(req); return json(await listSuppliers(getDb(), devContext(), { q: p.q, page: p.page, pageSize: p.pageSize  })); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try { const data = parseOrThrow(supplierSchema, await body(req)); return json(await saveSupplier(getDb(), devContext(), data), 201); }
  catch (e) { return handleError(e); }
}
