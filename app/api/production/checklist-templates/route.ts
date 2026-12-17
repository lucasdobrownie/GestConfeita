import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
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
export async function GET() {
  try {
    return json(await listProductionChecklistTemplates(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionChecklistTemplateSchema, await body(req));
    return json(await saveProductionChecklistTemplate(
      getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
