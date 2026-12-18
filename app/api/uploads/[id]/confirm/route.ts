import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { sessionAccessToken } from "@/lib/auth/access-token";
import { handleError, json } from "@/lib/api-helpers";
import { confirmUpload } from "@/lib/repositories/storage-uploads";
export const dynamic = "force-dynamic";
// Confirmação (3.4): valida conteúdo/tamanho/hash da
// quarentena, promove e só então grava a linha.
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireCompanyContext(req);
    const { id } = await params;
    const res = json(await confirmUpload(getDb(), ctx, id, {
      accessToken: await sessionAccessToken(),
    }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
