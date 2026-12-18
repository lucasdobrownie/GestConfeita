import { getDb } from "@/lib/db/client";
import { handleError } from "@/lib/api-helpers";
import { getPublicProductImage } from "@/lib/repositories/storefront-public";
import { issueStorefrontImage }
  from "@/lib/repositories/storage-downloads";
import { getStorage } from "@/lib/storage";
import { readStorageFile } from "@/lib/storage/local";
export const dynamic = "force-dynamic";
// Foto pública só de produto publicado e válido daquela loja
// (3.5): provedor redireciona para URL assinada ~1h; dev/test
// serve bytes locais. Caminho nunca sai; a rota interna
// /api/images continua privada.
export async function GET(_req: Request,
  { params }: { params: Promise<{ slug: string; imageId: string }> }) {
  try {
    const { slug, imageId } = await params;
    if (getStorage().kind === "provedor") {
      const issued = await issueStorefrontImage(
        getDb(), slug, imageId);
      return new Response(null, {
        status: 302,
        headers: { location: issued.url,
          "cache-control": "private, no-store" },
      });
    }
    const img = await getPublicProductImage(getDb(), slug, imageId);
    const bytes = readStorageFile(img.storagePath);
    return new Response(new Uint8Array(bytes), {
      headers: { "content-type": img.mimeType,
        "cache-control": "no-store" } });
  } catch (e) { return handleError(e); }
}
