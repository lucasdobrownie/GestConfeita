import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, isUuid, json } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesMessagePrepareSchema,
} from "@/lib/validation";
import { prepareOrderMessage } from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Mensagem de WhatsApp PREPARADA com link manual (wa.me). O sistema
// não envia nada automaticamente; quem envia é a pessoa.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(salesMessagePrepareSchema, await body(req));
    const result = await prepareOrderMessage(
      getDb(), await requireCompanyContext(req), id, data);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
