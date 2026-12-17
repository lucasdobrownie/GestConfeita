import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  deactivateAnalyticsGoal, updateAnalyticsGoal,
} from "@/lib/repositories/analytics";
export const dynamic = "force-dynamic";
// Editar meta; DELETE desativa (soft delete auditado, sem apagar
// histórico de meta já usada em relatório).
export async function PUT(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await updateAnalyticsGoal(
      getDb(), await requireCompanyContext(req), id, await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await deactivateAnalyticsGoal(getDb(), await requireCompanyContext(_req), id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
