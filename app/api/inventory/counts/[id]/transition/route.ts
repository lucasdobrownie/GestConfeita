import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  inventoryCountActionSchema, parseOrThrow,
} from "@/lib/validation";
import { transitionInventoryCount } from "@/lib/repositories/inventory";
export const dynamic = "force-dynamic";
// iniciar/enviar_revisao/voltar_contagem/aprovar (owner/admin)/cancelar.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(inventoryCountActionSchema, await body(req));
    return json(await transitionInventoryCount(
      getDb(), await requireCompanyContext(req), id, data));
  } catch (e) { return handleError(e); }
}
