import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { getLegacyFinanceStatus }
  from "@/lib/migration/staging-finance";
export const dynamic = "force-dynamic";
// Staging da migração antiga: resumo e pendências.
export async function GET() {
  try {
    return json(await getLegacyFinanceStatus(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
