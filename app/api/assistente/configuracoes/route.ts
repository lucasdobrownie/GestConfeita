import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { bodyWithLimit, handleError, json } from "@/lib/api-helpers";
import { aiSettingsSchema, parseOrThrow } from "@/lib/validation";
import {
  getAiSettings, updateAiSettings,
} from "@/lib/repositories/ai";
export const dynamic = "force-dynamic";
// Configurações do assistente (Fase 10, etapa 1). Schema
// estrito: cliente não manda modelo/cota de plano/empresa/
// papel. Escrita só owner/admin no servidor; trava
// identidade verificada em requireCompanyContext.
export async function GET(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const res = json(await getAiSettings(getDb(), ctx));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = parseOrThrow(aiSettingsSchema,
      await bodyWithLimit(req, 16 * 1024));
    const res = json(await updateAiSettings(getDb(), ctx, data));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
