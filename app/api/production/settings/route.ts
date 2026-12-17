import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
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
export async function GET() {
  try {
    return json(await getProductionSettings(getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const data = parseOrThrow(
      productionSettingsSchema, await body(req));
    return json(await saveProductionSettings(
      getDb(), devContext(), data));
  } catch (e) { return handleError(e); }
}
