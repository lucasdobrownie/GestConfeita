import { getDb } from "@/lib/db/client";
import { aiContext } from "@/lib/context/dev-context";
import {
  bodyWithLimit, handleError, isUuid, json,
} from "@/lib/api-helpers";
import {
  ApiError, aiDraftEditSchema, parseOrThrow,
} from "@/lib/validation";
import {
  editAiDraftCard, getAiDraftCard,
} from "@/lib/repositories/ai-drafts";
export const dynamic = "force-dynamic";
// Cartão do rascunho: ler (criador + owner/admin, RLS) e
// editar conteúdo pendente. Editar não aplica nada.
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = aiContext();
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(await getAiDraftCard(getDb(), ctx, id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function PATCH(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = aiContext();
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(aiDraftEditSchema,
      await bodyWithLimit(req, 32 * 1024));
    const res = json(
      await editAiDraftCard(getDb(), ctx, id, data));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
