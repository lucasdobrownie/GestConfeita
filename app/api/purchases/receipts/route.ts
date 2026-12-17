import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { goodsReceiptSchema, parseOrThrow } from "@/lib/validation";
import {
  createGoodsReceipt, listGoodsReceipts,
} from "@/lib/repositories/purchases";
export const dynamic = "force-dynamic";
// Recebimento parcial/total/avulso: rateio, conversão, lote, custo
// médio, histórico fonte compra e revisão de precificação no servidor.
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listGoodsReceipts(getDb(), await requireCompanyContext(req), {
      q: p.q, page: p.page, pageSize: p.pageSize,
      purchaseOrderId: p.params.get("purchaseOrderId") ?? undefined,
      supplierId: p.params.get("supplierId") ?? undefined,
      status: p.params.get("status") ?? undefined,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(goodsReceiptSchema, await body(req));
    const result = await createGoodsReceipt(getDb(), await requireCompanyContext(req), data);
    return json(result, result.deduplicated ? 200 : 201);
  } catch (e) { return handleError(e); }
}
