import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionCapacityDaySchema }
  from "@/lib/validation";
import {
  listProductionCapacityDays, saveProductionCapacityDay,
} from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
// Exceções de calendário (feriado/folga/dia especial): leitura de
// qualquer membro; gravar é owner/admin e reagenda demandas.
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    return json(await listProductionCapacityDays(
      getDb(), await requireCompanyContext(req), {
        from: params.get("from") ?? undefined,
        to: params.get("to") ?? undefined,
      }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionCapacityDaySchema, await body(req));
    return json(await saveProductionCapacityDay(
      getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
