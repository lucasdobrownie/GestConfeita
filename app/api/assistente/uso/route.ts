import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { getAiUsage } from "@/lib/repositories/ai";
export const dynamic = "force-dynamic";
// Uso/cota do período: só owner/admin (repositório), sem
// prompt nem texto de conversa.
export async function GET(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const res = json(await getAiUsage(getDb(), ctx));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
