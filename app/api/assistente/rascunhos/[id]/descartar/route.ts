import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { discardAiDraftCard }
  from "@/lib/repositories/ai-drafts";
export const dynamic = "force-dynamic";
// Descartar rascunho pendente/aprovado: sem efeito no sistema.
export async function POST(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireCompanyContext(_req);
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(
      await discardAiDraftCard(getDb(), ctx, id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
