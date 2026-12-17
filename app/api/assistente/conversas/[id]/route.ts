import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, isUuid, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  deleteAiConversation, getAiConversation,
} from "@/lib/repositories/ai";
export const dynamic = "force-dynamic";
// Conversa do próprio usuário: colega/outra empresa recebe o
// mesmo 404 de conversa inexistente.
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireCompanyContext(_req);
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(await getAiConversation(getDb(), ctx, id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireCompanyContext(_req);
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const res = json(await deleteAiConversation(getDb(), ctx, id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
