import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { sessionAccessToken } from "@/lib/auth/access-token";
import { handleError, json } from "@/lib/api-helpers";
import {
  purgeExpiredQuarantine,
} from "@/lib/repositories/storage-uploads";
export const dynamic = "force-dynamic";
// Purga manual de quarentena vencida da empresa (owner/admin).
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const res = json(await purgeExpiredQuarantine(
      getDb(), ctx, {
        accessToken: await sessionAccessToken(),
      }));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
