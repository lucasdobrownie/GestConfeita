import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { bodyWithLimit, clientIp, handleError, json }
  from "@/lib/api-helpers";
import { cancelStorefrontOrderByCustomer }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Cancelamento pelo cliente via token, só antes da confirmação;
// libera espera de estoque, janela e cupom.
export async function POST(req: Request,
  { params }: { params: Promise<{ slug: string; token: string }> }) {
  try {
    assertSameOrigin(req);
    const { slug, token } = await params;
    const res = json(await cancelStorefrontOrderByCustomer(
      getDb(), slug, token, await bodyWithLimit(req),
      { ip: clientIp(req) }));
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  } catch (e) {
    const res = handleError(e);
    res.headers.set("cache-control", "no-store");
    return res;
  }
}
