import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  createAnalyticsGoal, listAnalyticsGoals,
} from "@/lib/repositories/analytics";
export const dynamic = "force-dynamic";
// Metas configuráveis (Fase 8). Criação só owner/admin no servidor;
// sem meta padrão inventada.
export async function GET(req: Request) {
  try {
    const res = json(await listAnalyticsGoals(getDb(), await requireCompanyContext(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const res = json(await createAnalyticsGoal(
      getDb(), await requireCompanyContext(req), await body(req)), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
