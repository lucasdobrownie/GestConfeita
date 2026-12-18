import { getDb } from "@/lib/db/client";
import { handleError } from "@/lib/api-helpers";
import { getPublicStorefrontLogoDescriptor }
  from "@/lib/repositories/storefront-reviews";
import { issueStorefrontLogo }
  from "@/lib/repositories/storage-downloads";
import { getStorage } from "@/lib/storage";
import { readStorageFile } from "@/lib/storage/local";
export const dynamic = "force-dynamic";
// Logo público só com a loja ligada (3.5): provedor
// redireciona para a URL pública de chave imutável (cache
// longo é do serviço; redirect com cache curto); dev/test
// serve bytes locais. Caminho nunca sai daqui.
export async function GET(_req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    if (getStorage().kind === "provedor") {
      const issued = await issueStorefrontLogo(getDb(), slug);
      return new Response(null, {
        status: 302,
        headers: { location: issued.url,
          "cache-control": "public, max-age=300" },
      });
    }
    const logo = await getPublicStorefrontLogoDescriptor(
      getDb(), slug);
    const bytes = readStorageFile(logo.storagePath);
    return new Response(new Uint8Array(bytes), {
      headers: { "content-type": logo.mimeType,
        "cache-control": "public, max-age=300" } });
  } catch (e) { return handleError(e); }
}
