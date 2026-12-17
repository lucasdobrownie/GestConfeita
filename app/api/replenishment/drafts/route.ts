import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, replenishmentDraftsSchema } from "@/lib/validation";
import { createReplenishmentDrafts } from "@/lib/repositories/replenishment";
export const dynamic = "force-dynamic";
// Rascunhos de pedido por fornecedor (nunca enviados automaticamente).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(replenishmentDraftsSchema, await body(req));
    return json(
      await createReplenishmentDrafts(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
