import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { bodyWithLimit, clientIp, handleError, json }
  from "@/lib/api-helpers";
import { checkoutStorefrontOrder }
  from "@/lib/repositories/storefront-checkout";
export const dynamic = "force-dynamic";
// Checkout transacional: revalida a cotação; mudança devolve
// nova cotação para reconfirmação (409), sem criar pedido.
export async function POST(req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    assertSameOrigin(req);
    const { slug } = await params;
    const res = json(await checkoutStorefrontOrder(
      getDb(), slug, await bodyWithLimit(req),
      { ip: clientIp(req) }), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
