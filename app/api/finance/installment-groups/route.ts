import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { listInstallmentGroups }
  from "@/lib/repositories/finance-schedule";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { return json(await listInstallmentGroups(getDb(), await requireCompanyContext(req))); }
  catch (e) { return handleError(e); }
}
