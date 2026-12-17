import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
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
  try { return json(await getCustomer(getDb(), devContext(), await idOf(params))); }
  catch (e) { return handleError(e); }
}
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const id = await idOf(params);
    const data = parseOrThrow(customerSchema, await body(req));
    return json(await saveCustomer(getDb(), devContext(), data, id));
  } catch (e) { return handleError(e); }
}
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try { return json(await deleteCustomer(getDb(), devContext(), await idOf(params))); }
  catch (e) { return handleError(e); }
}
