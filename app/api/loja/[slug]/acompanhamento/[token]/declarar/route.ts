import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { bodyWithLimit, clientIp, handleError, json }
  from "@/lib/api-helpers";
import { declareStorefrontPayment }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// "Já paguei" pelo token: declaração do cliente, nunca
// confirmação. Schema estrito; Pix não sai daqui.
export async function POST(req: Request,
  { params }: { params: Promise<{ slug: string; token: string }> }) {
  try {
    assertSameOrigin(req);
    const { slug, token } = await params;
    const res = json(await declareStorefrontPayment(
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
