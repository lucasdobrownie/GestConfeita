import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, isUuid, json }
  from "@/lib/api-helpers";
import { ApiError, parseOrThrow,
  productionChecklistTemplateSchema } from "@/lib/validation";
import {
  deleteProductionChecklistTemplate,
  getProductionChecklistTemplate,
  saveProductionChecklistTemplate,
} from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
async function idOf(params: Params["params"]) {
  const { id } = await params;
  if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
  return id;
}
export async function GET(_req: Request, { params }: Params) {
  try {
    return json(await getProductionChecklistTemplate(
      getDb(), devContext(), await idOf(params)));
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request, { params }: Params) {
  try {
    const data = parseOrThrow(
      productionChecklistTemplateSchema, await body(req));
    return json(await saveProductionChecklistTemplate(
      getDb(), devContext(), data, await idOf(params)));
  } catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request, { params }: Params) {
  try {
    return json(await deleteProductionChecklistTemplate(
      getDb(), devContext(), await idOf(params)));
  } catch (e) { return handleError(e); }
}
