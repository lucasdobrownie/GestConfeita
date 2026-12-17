import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError } from "@/lib/api-helpers";
import { getImage } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const img = await getImage(getDb(), await requireCompanyContext(_req), id);
    const bytes = img.bytes;
    return new Response(new Uint8Array(bytes), { headers: { "content-type": img.mime_type, "cache-control": "private, max-age=60" } });
  } catch (e) { return handleError(e); }
}
