import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionSyncSchema }
  from "@/lib/validation";
import { syncProduction }
  from "@/lib/repositories/production-orders";
export const dynamic = "force-dynamic";
// Sincronização/backfill idempotente de demandas (member+; viewer
// não dispara) + agrupamento automático só se a empresa configurou.
// Repetir não duplica; sem efeito em estoque. É o que a tela
// /producao dispara uma vez ao abrir.
export async function POST(req: Request) {
  try {
    const text = await req.text();
    const data = parseOrThrow(productionSyncSchema,
      text.trim() ? JSON.parse(text) : {});
    return json(await syncProduction(
      getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
