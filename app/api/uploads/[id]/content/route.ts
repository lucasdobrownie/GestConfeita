import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  receiveLocalQuarantineContent,
} from "@/lib/repositories/storage-uploads";
import { MAX_ATTACHMENT_BYTES } from "@/lib/storage/validate";
export const dynamic = "force-dynamic";
// PUT direto local (dev/test): no provedor o arquivo vai ao
// Storage pela URL assinada e esta rota recusa. Teto é
// conferido antes de ler o corpo.
export async function PUT(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared)
      && declared > MAX_ATTACHMENT_BYTES) {
      throw new ApiError(413, "payload_muito_grande",
        "Arquivo grande demais.");
    }
    const ctx = await requireCompanyContext(req);
    const { id } = await params;
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new ApiError(413, "payload_muito_grande",
        "Arquivo grande demais.");
    }
    const res = json(await receiveLocalQuarantineContent(
      getDb(), ctx, id, bytes));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
