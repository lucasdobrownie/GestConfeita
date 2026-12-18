import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { clientIp, handleError, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  receiveLocalStorefrontProofContent,
} from "@/lib/repositories/storage-uploads";
import { MAX_ATTACHMENT_BYTES } from "@/lib/storage/validate";
export const dynamic = "force-dynamic";
// PUT direto local do comprovante (dev/test); no provedor o
// arquivo vai ao Storage pela URL assinada.
export async function PUT(
  req: Request,
  { params }: { params: Promise<{
    slug: string; token: string; id: string }> },
) {
  try {
    assertSameOrigin(req);
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared)
      && declared > MAX_ATTACHMENT_BYTES) {
      throw new ApiError(413, "payload_muito_grande",
        "Arquivo grande demais.");
    }
    const { slug, token, id } = await params;
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new ApiError(413, "payload_muito_grande",
        "Arquivo grande demais.");
    }
    const res = json(await receiveLocalStorefrontProofContent(
      getDb(), slug, token, id, bytes, { ip: clientIp(req) }));
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  } catch (e) {
    const res = handleError(e);
    res.headers.set("cache-control", "no-store");
    return res;
  }
}
