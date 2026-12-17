import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import {
  bodyWithLimit, handleError, isUuid, json,
} from "@/lib/api-helpers";
import {
  ApiError, aiDraftApplySchema, parseOrThrow,
} from "@/lib/validation";
import { applyAiDraft } from "@/lib/repositories/ai-drafts";
export const dynamic = "force-dynamic";
// Aprovar e aplicar: confirmação explícita da pessoa e
// aplicação pelo fluxo existente da área, que revalida
// permissão/estado/valores. Rascunho desatualizado é
// recusado com os motivos, sem efeito.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireCompanyContext(req);
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(aiDraftApplySchema,
      await bodyWithLimit(req, 16 * 1024));
    const res = json(
      await applyAiDraft(getDb(), ctx, id, data));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
