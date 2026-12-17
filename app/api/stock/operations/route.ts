import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { manualStockOperationSchema, parseOrThrow } from "@/lib/validation";
import { postStockOperation } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
// Operações manuais da etapa 1. Compra/recebimento (etapa 2) e
// inventário (etapa 3) terão rotas próprias sobre a mesma postagem.
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(manualStockOperationSchema, await body(req));
    const result = await postStockOperation(getDb(), devContext(), data);
    return json(result, result.deduplicated ? 200 : 201);
  } catch (e) { return handleError(e); }
}
