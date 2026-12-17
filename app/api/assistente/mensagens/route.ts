import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { bodyWithLimit, handleError, json } from "@/lib/api-helpers";
import { aiMessageCreateSchema, parseOrThrow } from "@/lib/validation";
import { askAssistant } from "@/lib/repositories/ai";
export const dynamic = "force-dynamic";
// Pergunta ao assistente, criando a conversa se nenhuma for
// indicada (Fase 10, etapa 1). Schema estrito + teto de
// payload; identidade verificada em requireCompanyContext.
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = parseOrThrow(aiMessageCreateSchema,
      await bodyWithLimit(req, 32 * 1024));
    const res = json(await askAssistant(getDb(), ctx, {
      question: data.question,
      idempotencyKey: data.idempotencyKey,
      conversationId: data.conversationId ?? null,
    }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
