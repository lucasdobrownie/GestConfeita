import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionChecklistTemplateSchema }
  from "@/lib/validation";
import {
  listProductionChecklistTemplates,
  saveProductionChecklistTemplate,
} from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
// Modelos de checklist (cadastro da etapa 1; a cópia snapshot para
// a ordem é da etapa 2): leitura de membro, escrita owner/admin.
export async function GET(req: Request) {
  try {
    return json(await listProductionChecklistTemplates(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionChecklistTemplateSchema, await body(req));
    return json(await saveProductionChecklistTemplate(
      getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
