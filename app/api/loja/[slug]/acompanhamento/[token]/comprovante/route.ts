import { getDb } from "@/lib/db/client";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { assertLegacyMultipartAllowed, clientIp, handleError, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { uploadStorefrontProof }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Comprovante do cliente (multipart: file + idempotencyKey):
// anexo privado validado por conteúdo/tamanho/tipo, ator loja,
// sem confirmar o pedido.
export async function POST(req: Request,
  { params }: { params: Promise<{ slug: string; token: string }> }) {
  try {
    assertSameOrigin(req);
    const { slug, token } = await params;
    assertLegacyMultipartAllowed(req, 10 * 1024 * 1024);
    const form = await req.formData();
    const file = form.get("file");
    const idempotencyKey = form.get("idempotencyKey");
    if (!(file instanceof File) || file.size === 0
        || typeof idempotencyKey !== "string")
      throw new ApiError(400, "dados_invalidos",
        "Envie o arquivo do comprovante e a chave da tentativa.");
    const res = json(await uploadStorefrontProof(
      getDb(), slug, token, {
        bytes: new Uint8Array(await file.arrayBuffer()),
        declaredType: file.type, originalName: file.name,
      }, idempotencyKey, { ip: clientIp(req) }), 201);
    res.headers.set("cache-control", "no-store");
    res.headers.set("x-robots-tag", "noindex, nofollow");
    return res;
  } catch (e) {
    const res = handleError(e);
    res.headers.set("cache-control", "no-store");
    return res;
  }
}
