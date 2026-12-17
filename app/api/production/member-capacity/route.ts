import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, productionMemberCapacitySchema }
  from "@/lib/validation";
import {
  listProductionMemberCapacity, saveProductionMemberCapacity,
} from "@/lib/repositories/production";
export const dynamic = "force-dynamic";
// Capacidade opcional por membro da empresa (sem dado trabalhista):
// leitura de qualquer membro; gravar é owner/admin.
export async function GET(req: Request) {
  try {
    return json(await listProductionMemberCapacity(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      productionMemberCapacitySchema, await body(req));
    return json(await saveProductionMemberCapacity(
      getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
