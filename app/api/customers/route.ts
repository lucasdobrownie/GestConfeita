import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { ApiError, customerSchema, parseOrThrow } from "@/lib/validation";
import { listCustomers, saveCustomer } from "@/lib/repositories/customers";
import { CUSTOMER_SOURCES, CUSTOMER_STATUSES } from "@/lib/domain/customers";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const p = paging(req);
    const status = p.params.get("status") ?? undefined;
    const source = p.params.get("source") ?? undefined;
    if (status && !(CUSTOMER_STATUSES as readonly string[]).includes(status))
      throw new ApiError(400, "filtro_invalido", "Status de cliente inválido.");
    if (source && !(CUSTOMER_SOURCES as readonly string[]).includes(source))
      throw new ApiError(400, "filtro_invalido", "Origem de cliente inválida.");
    return json(await listCustomers(getDb(), devContext(),
      { q: p.q, page: p.page, pageSize: p.pageSize, status, source }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(customerSchema, await body(req));
    return json(await saveCustomer(getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
