import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import {
  bodyWithLimit, handleError, isUuid, json,
} from "@/lib/api-helpers";
import {
  ApiError, aiMessageCreateSchema, parseOrThrow,
} from "@/lib/validation";
import { askAssistant } from "@/lib/repositories/ai";
export const dynamic = "force-dynamic";
// Pergunta numa conversa existente do próprio usuário. Schema
// estrito + teto de payload; empresa/papel/modelo/cota nunca
// vêm do navegador.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireCompanyContext(req);
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const data = parseOrThrow(aiMessageCreateSchema,
      await bodyWithLimit(req, 32 * 1024));
    if (data.conversationId && data.conversationId !== id) {
      throw new ApiError(400, "conversa_divergente");
    }
    const res = json(await askAssistant(getDb(), ctx, {
      question: data.question,
      idempotencyKey: data.idempotencyKey,
      conversationId: id,
    }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
