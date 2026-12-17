import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, salesSettingsSchema } from "@/lib/validation";
import {
  getSalesSettings, saveSalesSettings,
} from "@/lib/repositories/customers";
export const dynamic = "force-dynamic";
// Configurações de venda da empresa (plano §2.1): leitura de qualquer
// membro; alterar é owner/admin e auditado.
export async function GET() {
  try { return json(await getSalesSettings(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const data = parseOrThrow(salesSettingsSchema, await body(req));
    return json(await saveSalesSettings(getDb(), devContext(), data));
  } catch (e) { return handleError(e); }
}
