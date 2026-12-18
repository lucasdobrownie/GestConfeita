import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { clientIp, handleError, json } from "@/lib/api-helpers";
import {
  confirmStorefrontProofUpload,
} from "@/lib/repositories/storage-uploads";
export const dynamic = "force-dynamic";
// Confirmação do comprovante da loja (3.4): valida, promove
// e vincula ao pedido sem confirmar pagamento.
export async function POST(
  req: Request,
  { params }: { params: Promise<{
    slug: string; token: string; id: string }> },
) {
  try {
    assertSameOrigin(req);
    const { slug, token, id } = await params;
    const res = json(await confirmStorefrontProofUpload(
      getDb(), slug, token, id, { ip: clientIp(req) }));
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  } catch (e) {
    const res = handleError(e);
    res.headers.set("cache-control", "no-store");
    return res;
  }
}
