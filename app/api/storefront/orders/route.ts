import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { listStorefrontOrderQueue }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Fila interna de pedidos da loja/verificação do Pix: member+
// decide (Pix mascarado p/ member); viewer só contagens.
export async function GET(req: Request) {
  try {
    const res = json(await listStorefrontOrderQueue(
      getDb(), await requireCompanyContext(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
