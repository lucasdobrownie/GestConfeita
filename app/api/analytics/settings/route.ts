import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  getAnalyticsSettings, updateAnalyticsSettings,
} from "@/lib/repositories/analytics";
export const dynamic = "force-dynamic";
// Configurações de indicadores (janelas e liberação de valores
// sensíveis para member/viewer). Escrita só owner/admin no servidor.
export async function GET(req: Request) {
  try {
    const res = json(await getAnalyticsSettings(getDb(), await requireCompanyContext(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const res = json(await updateAnalyticsSettings(
      getDb(), await requireCompanyContext(req), await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
