import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import {
  body, handleError, isUuid, json,
} from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesOrderLimitedEditSchema,
  salesOrderSchema,
} from "@/lib/validation";
import {
  deleteSalesOrder, getSalesOrder, limitedEditSalesOrder,
  updateSalesOrder,
} from "@/lib/repositories/sales";
export const dynamic = "force-dynamic";

function requireUuid(id: string) {
  if (!isUuid(id)) throw new ApiError(400, "id_invalido");
  return id;
}
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    return json(await getSalesOrder(getDb(), await requireCompanyContext(_req),
      requireUuid(id)));
  } catch (e) { return handleError(e); }
}
// PUT = edição completa (rascunho por member; aguardando/confirmado só
// owner/admin). PATCH = edição limitada (observações/horário).
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(salesOrderSchema, await body(req));
    return json(await updateSalesOrder(getDb(), await requireCompanyContext(req),
      requireUuid(id), data));
  } catch (e) { return handleError(e); }
}
export async function PATCH(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(salesOrderLimitedEditSchema,
      await body(req));
    return json(await limitedEditSalesOrder(getDb(), await requireCompanyContext(req),
      requireUuid(id), data));
  } catch (e) { return handleError(e); }
}
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    return json(await deleteSalesOrder(getDb(), await requireCompanyContext(_req),
      requireUuid(id)));
  } catch (e) { return handleError(e); }
}
