import { getDb } from "@/lib/db/client";
import { handleError, json } from "@/lib/api-helpers";
import { getPublicCatalog } from "@/lib/repositories/storefront-public";
export const dynamic = "force-dynamic";
// Catálogo público somente leitura (Fase 9, etapa 1). Slug é
// resolvido no servidor; query estrita (campo extra é recusado).
export async function GET(req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    const res = json(await getPublicCatalog(getDb(), slug, query));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
