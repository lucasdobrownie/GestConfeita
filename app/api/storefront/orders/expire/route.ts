import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { expireStorefrontOrders }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Expiração do sinal acionável pela equipe (idempotente); a
// leitura da fila/acompanhamento também sincroniza. Sem cron
// externo fingido.
export async function POST(req: Request) {
  try {
    return json(await expireStorefrontOrders(
      getDb(), await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
