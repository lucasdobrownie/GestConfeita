import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { sessionAccessToken } from "@/lib/auth/access-token";
import { handleError } from "@/lib/api-helpers";
import { getImageDescriptor } from "@/lib/repositories";
import { issueImageDownload }
  from "@/lib/repositories/storage-downloads";
import { getStorage } from "@/lib/storage";
import { readStorageFile } from "@/lib/storage/local";
export const dynamic = "force-dynamic";
// Foto interna (3.5): provedor redireciona para URL assinada
// curta auditada; dev/test serve bytes locais auditados.
// Caminho de storage nunca sai na resposta.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireCompanyContext(_req);
    if (getStorage().kind === "provedor") {
      const issued = await issueImageDownload(getDb(), ctx, id, {
        accessToken: await sessionAccessToken(),
      });
      return new Response(null, {
        status: 302,
        headers: { location: issued.url,
          "cache-control": "private, no-store" },
      });
    }
    const img = await getImageDescriptor(getDb(), ctx, id,
      { auditDownload: true });
    const bytes = readStorageFile(img.storagePath);
    return new Response(new Uint8Array(bytes), { headers: { "content-type": img.mime_type, "cache-control": "private, max-age=60" } });
  } catch (e) { return handleError(e); }
}
