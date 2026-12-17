import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, replenishmentDraftsSchema } from "@/lib/validation";
import { createReplenishmentDrafts } from "@/lib/repositories/replenishment";
export const dynamic = "force-dynamic";
// Rascunhos de pedido por fornecedor (nunca enviados automaticamente).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(replenishmentDraftsSchema, await body(req));
    return json(
      await createReplenishmentDrafts(getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
