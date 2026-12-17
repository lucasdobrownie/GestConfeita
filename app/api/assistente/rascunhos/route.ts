import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { bodyWithLimit, handleError, json }
  from "@/lib/api-helpers";
import {
  ApiError, aiDraftGenerateSchema, parseOrThrow,
} from "@/lib/validation";
import {
  generateAiDraft, listAiDraftCards,
} from "@/lib/repositories/ai-drafts";
export const dynamic = "force-dynamic";
// Rascunhos do assistente (Fase 10, etapa 3): gerar nasce
// pendente a partir da fonte real e não aplica nada; listar
// mostra o cartão com fonte, estado e desatualização. Schema
// estrito + teto de payload; trava anti-produção em await requireCompanyContext(req).
const STATUSES = [
  "pendente", "aprovado", "descartado", "aplicado", "expirado",
];
export async function GET(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const status = new URL(req.url).searchParams.get("status");
    if (status !== null && !STATUSES.includes(status)) {
      throw new ApiError(400, "filtro_invalido",
        "Estado de rascunho desconhecido.");
    }
    const res = json(await listAiDraftCards(
      getDb(), ctx, { status: (status ?? undefined) as any }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = parseOrThrow(aiDraftGenerateSchema,
      await bodyWithLimit(req, 16 * 1024));
    const result = await generateAiDraft(getDb(), ctx, data);
    const res = json(result, result.replayed ? 200 : 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
