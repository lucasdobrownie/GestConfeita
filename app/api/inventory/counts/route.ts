import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import {
  inventoryCountCreateSchema, parseOrThrow,
} from "@/lib/validation";
import {
  createInventoryCount, listInventoryCounts,
} from "@/lib/repositories/inventory";
export const dynamic = "force-dynamic";
// Inventário (etapa 3): sessões de contagem com escopo e esperado
// congelado. Empresa resolvida no servidor.
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listInventoryCounts(getDb(), await requireCompanyContext(req), {
      page: p.page, pageSize: p.pageSize,
      status: p.params.get("status") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(inventoryCountCreateSchema, await body(req));
    return json(
      await createInventoryCount(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
