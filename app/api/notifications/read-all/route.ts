import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { markAllNotificationsRead } from "@/lib/repositories/sales-notifications";
export const dynamic = "force-dynamic";
export async function POST() {
  try {
    return json(await markAllNotificationsRead(getDb(), devContext()));
  } catch (e) { return handleError(e); }
}
