import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import {
  bodyWithLimit, clientIp, handleError, json,
} from "@/lib/api-helpers";
import {
  issueStorefrontProofUpload,
} from "@/lib/repositories/storage-uploads";
export const dynamic = "force-dynamic";
// Emissão do comprovante via quarentena (3.4), ator loja.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ slug: string; token: string }> },
) {
  try {
    assertSameOrigin(req);
    const { slug, token } = await params;
    const data = await bodyWithLimit(req);
    const res = json(await issueStorefrontProofUpload(
      getDb(), slug, token, data, { ip: clientIp(req) }), 201);
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  } catch (e) {
    const res = handleError(e);
    res.headers.set("cache-control", "no-store");
    return res;
  }
}
