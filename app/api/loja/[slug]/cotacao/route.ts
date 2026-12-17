import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { bodyWithLimit, clientIp, handleError, json }
  from "@/lib/api-helpers";
import { createStorefrontQuote }
  from "@/lib/repositories/storefront-checkout";
export const dynamic = "force-dynamic";
// Cotação do servidor (Fase 9, etapa 2): entrada estrita só com
// IDs/qtd/opções; preço/cupom/zona/sinal recalculados aqui.
export async function POST(req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertSameOrigin(req);
    const { slug } = await params;
    const res = json(await createStorefrontQuote(
      getDb(), slug, await bodyWithLimit(req),
      { ip: clientIp(req) }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
