import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { sessionAccessToken } from "@/lib/auth/access-token";
import { body, handleError, json } from "@/lib/api-helpers";
import { issueUpload } from "@/lib/repositories/storage-uploads";
export const dynamic = "force-dynamic";
// Emissão de upload via quarentena (3.4): servidor autoriza
// empresa/papel/dono/limite/tipo e devolve PUT direto.
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = await body(req);
    const res = json(await issueUpload(getDb(), ctx, data, {
      accessToken: await sessionAccessToken(),
    }), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
