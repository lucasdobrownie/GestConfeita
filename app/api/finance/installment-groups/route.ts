import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { handleError, json } from "@/lib/api-helpers";
import { listInstallmentGroups }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
export async function GET() {
  try { return json(await listInstallmentGroups(getDb(), devContext())); }
  catch (e) { return handleError(e); }
}
