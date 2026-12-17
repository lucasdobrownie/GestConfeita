import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json, paging } from "@/lib/api-helpers";
import { listNotifications } from "@/lib/repositories/sales-notifications";
export const dynamic = "force-dynamic";
// Notificações internas deduplicadas da empresa (sincronizadas na
// leitura por quem pode escrever; viewer só lê).
export async function GET(req: Request) {
  try {
    const p = paging(req);
    return json(await listNotifications(getDb(), await requireCompanyContext(req), {
      unreadOnly: p.params.get("unread") === "1",
      page: p.page, pageSize: p.pageSize,
    }));
  } catch (e) { return handleError(e); }
}
