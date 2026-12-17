import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionSettingsSchema }
  from "@/lib/validation";
import {
  getProductionSettings, saveProductionSettings,
} from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
// Configurações de produção (Fase 6, etapa 1): leitura de qualquer
// membro; alterar é owner/admin, auditado e reagenda as demandas
// vigentes. Capacidade null = não configurada, nunca inventada.
export async function GET(req: Request) {
  try {
    return json(await getProductionSettings(getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const data = parseOrThrow(
      productionSettingsSchema, await body(req));
    return json(await saveProductionSettings(
      getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
