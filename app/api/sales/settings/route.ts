import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, salesSettingsSchema } from "@/lib/validation";
import {
  getSalesSettings, saveSalesSettings,
} from "@/lib/repositories/customers";
export const dynamic = "force-dynamic";
// Configurações de venda da empresa (plano §2.1): leitura de qualquer
// membro; alterar é owner/admin e auditado.
export async function GET(req: Request) {
  try { return json(await getSalesSettings(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const data = parseOrThrow(salesSettingsSchema, await body(req));
    return json(await saveSalesSettings(getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
