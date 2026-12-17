import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getLegacyFinanceStatus }
  from "@/lib/migration/staging-finance";
export const dynamic = "force-dynamic";
// Staging da migração antiga: resumo e pendências.
export async function GET(req: Request) {
  try {
    return json(await getLegacyFinanceStatus(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
