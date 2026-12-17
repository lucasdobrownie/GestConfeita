import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  financeLegacyImportSchema, parseOrThrow,
} from "@/lib/validation";
import { loadLegacyFinanceStaging }
  from "@/lib/migration/staging-finance";
export const dynamic = "force-dynamic";
// Carrega transactions antigas para o staging (owner/admin,
// idempotente por legacy_id; exemplo nunca migra como real).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(
      financeLegacyImportSchema, await body(req));
    return json(await loadLegacyFinanceStaging(
      getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
