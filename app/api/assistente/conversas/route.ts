import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { bodyWithLimit, handleError, json } from "@/lib/api-helpers";
import {
  ApiError, aiConversationCreateSchema, parseOrThrow,
} from "@/lib/validation";
import {
  createAiConversation, listAiConversations,
} from "@/lib/repositories/ai";
export const dynamic = "force-dynamic";
// Histórico privado do próprio usuário (Fase 10, etapa 1).
export async function GET(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const includeArchived =
      new URL(req.url).searchParams.get("arquivadas") === "1";
    const res = json(await listAiConversations(
      getDb(), ctx, { includeArchived }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    // Corpo vazio = conversa com título padrão; payload grande
    // continua recusado pelo teto.
    const raw = await bodyWithLimit(req, 16 * 1024).catch((e) => {
      if (e instanceof ApiError && e.code === "json_invalido") {
        return {};
      }
      throw e;
    });
    const data = parseOrThrow(aiConversationCreateSchema, raw);
    const res = json(
      await createAiConversation(getDb(), ctx, data), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
