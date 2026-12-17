import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { bodyWithLimit, clientIp, handleError, json }
  from "@/lib/api-helpers";
import { submitStorefrontReview }
  from "@/lib/repositories/storefront-reviews";
export const dynamic = "force-dynamic";
// Avaliação pelo token (etapa 4): só pedido entregue, uma por
// pedido, schema estrito + honeypot + limite anti-abuso.
export async function POST(req: Request,
  { params }: { params: Promise<{ slug: string; token: string }> }) {
  try {
    assertSameOrigin(req);
    const { slug, token } = await params;
    const res = json(await submitStorefrontReview(
      getDb(), slug, token, await bodyWithLimit(req),
      { ip: clientIp(req) }), 201);
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  } catch (e) {
    const res = handleError(e);
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  }
}
