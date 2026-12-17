import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { expireStorefrontOrders }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Expiração do sinal acionável pela equipe (idempotente); a
// leitura da fila/acompanhamento também sincroniza. Sem cron
// externo fingido.
export async function POST() {
  try {
    return json(await expireStorefrontOrders(
      getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
