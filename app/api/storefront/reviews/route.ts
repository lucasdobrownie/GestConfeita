import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { listStorefrontReviews }
  from "@/lib/repositories/storefront-reviews";
export const dynamic = "force-dynamic";
// Fila de moderação de avaliações: member+ vê e modera;
// viewer só contagens, sem texto/nome/motivo.
export async function GET() {
  try {
    const res = json(await listStorefrontReviews(
      getDb(), devContext()));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
