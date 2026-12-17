import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError, customerSchema, parseOrThrow } from "@/lib/validation";
import {
  deleteCustomer, getCustomer, saveCustomer,
} from "@/lib/repositories/customers";
export const dynamic = "force-dynamic";
async function idOf(params: Promise<{ id: string }>) {
  const { id } = await params;
  if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
  return id;
}
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try { return json(await getCustomer(getDb(), await requireCompanyContext(_req), await idOf(params))); }
  catch (e) { return handleError(e); }
}
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const id = await idOf(params);
    const data = parseOrThrow(customerSchema, await body(req));
    return json(await saveCustomer(getDb(), await requireCompanyContext(req), data, id));
  } catch (e) { return handleError(e); }
}
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try { return json(await deleteCustomer(getDb(), await requireCompanyContext(_req), await idOf(params))); }
  catch (e) { return handleError(e); }
}
