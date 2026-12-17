import { getDb } from "@/lib/db/client";
import { clientIp, handleError, json } from "@/lib/api-helpers";
import { getStorefrontTrackingWithPayment }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Acompanhamento por token com Pix do próprio pedido e
// expiração sincronizada: mínimo/mascarado,
// sem indexação e sem vazar dado de outro pedido.
export async function GET(req: Request,
  { params }: { params: Promise<{ slug: string; token: string }> }) {
  try {
    const { slug, token } = await params;
    const res = json(await getStorefrontTrackingWithPayment(
      getDb(), slug, token, { ip: clientIp(req) }));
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
