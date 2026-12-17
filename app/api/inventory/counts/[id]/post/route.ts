import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow, postInventoryCountSchema } from "@/lib/validation";
import { postInventoryCount } from "@/lib/repositories/inventory";
export const dynamic = "force-dynamic";
// Postagem aprovada (owner/admin): uma operação ajuste_inventario
// idempotente; movimento durante a contagem devolve linha à revisão.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const data = parseOrThrow(postInventoryCountSchema, await body(req));
    const result: any = await postInventoryCount(
      getDb(), devContext(), id, data);
    return json(result, result?.deduplicated ? 200 : 201);
  } catch (e) { return handleError(e); }
}
