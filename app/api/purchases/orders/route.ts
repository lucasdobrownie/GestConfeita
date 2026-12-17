import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { parseOrThrow, purchaseOrderSchema } from "@/lib/validation";
import {
  listPurchaseOrders, savePurchaseOrder,
} from "@/lib/repositories/purchases";
export const dynamic = "force-dynamic";
// Pedidos de compra: totais recalculados no servidor; pagamento não
// gera conta a pagar nesta fase (condições são snapshot informativo).
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listPurchaseOrders(getDb(), devContext(), {
      q: p.q, page: p.page, pageSize: p.pageSize,
      status: p.params.get("status") ?? undefined,
      supplierId: p.params.get("supplierId") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(purchaseOrderSchema, await body(req));
    return json(await savePurchaseOrder(getDb(), devContext(), data), 201);
  } catch (e) { return handleError(e); }
}
