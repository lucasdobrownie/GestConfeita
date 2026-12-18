import { getDb } from "@/lib/db/client";
import { bodyWithLimit, handleError, isUuid, json }
  from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { issueStorefrontBatch }
  from "@/lib/repositories/storage-downloads";
export const dynamic = "force-dynamic";
// Vitrine em lote (3.5): URLs assinadas ~1h só de foto de
// produto publicado/válido da loja; id sem autorização é
// omitido. Sem listagem, sem caminho de storage.
export async function POST(
  req: Request, { params }: { params: Promise<{ slug: string }> },
) {
  try {
    const { slug } = await params;
    const data = await bodyWithLimit(req);
    const ids = Array.isArray(data?.imageIds)
      ? data.imageIds.filter(
          (x: unknown): x is string =>
            typeof x === "string" && isUuid(x))
      : null;
    if (!ids) throw new ApiError(400, "ids_invalidos");
    const items = await issueStorefrontBatch(getDb(), slug, ids);
    const res = json({ items });
    res.headers.set("cache-control", "private, no-store");
    return res;
  } catch (e) { return handleError(e); }
}
