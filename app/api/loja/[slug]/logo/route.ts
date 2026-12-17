import { getDb } from "@/lib/db/client";
import { handleError } from "@/lib/api-helpers";
import { getPublicStorefrontLogo }
  from "@/lib/repositories/storefront-reviews";
export const dynamic = "force-dynamic";
// Logo público só com a loja ligada; caminho de storage nunca sai.
export async function GET(_req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const logo = await getPublicStorefrontLogo(getDb(), slug);
    return new Response(new Uint8Array(logo.bytes), {
      headers: { "content-type": logo.mimeType,
        "cache-control": "no-store" } });
  } catch (e) { return handleError(e); }
}
