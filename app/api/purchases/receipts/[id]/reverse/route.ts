import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, reverseGoodsReceiptSchema } from "@/lib/validation";
import { reverseGoodsReceipt } from "@/lib/repositories/purchases";
export const dynamic = "force-dynamic";
// Estorno de recebimento: owner/admin, motivo, saldo do lote.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(reverseGoodsReceiptSchema, await body(req));
    const result = await reverseGoodsReceipt(getDb(), await requireCompanyContext(req), id, data);
    return json(result, result.deduplicated ? 200 : 201);
  } catch (e) { return handleError(e); }
}
