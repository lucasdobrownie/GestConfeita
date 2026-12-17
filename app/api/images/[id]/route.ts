import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError } from "@/lib/api-helpers";
import { getImage } from "@/lib/repositories";
import { readStorageFile } from "@/lib/storage/local";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const img = await getImage(getDb(), devContext(), id);
    const bytes = readStorageFile(img.storage_path);
    return new Response(new Uint8Array(bytes), { headers: { "content-type": img.mime_type, "cache-control": "private, max-age=60" } });
  } catch (e) { return handleError(e); }
}
