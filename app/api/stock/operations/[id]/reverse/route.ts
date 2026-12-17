import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, reverseStockOperationSchema } from "@/lib/validation";
import { reverseStockOperation } from "@/lib/repositories/stock";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(reverseStockOperationSchema, await body(req));
    const result = await reverseStockOperation(getDb(), await requireCompanyContext(req), id, data);
    return json(result, result.deduplicated ? 200 : 201);
  } catch (e) { return handleError(e); }
}
