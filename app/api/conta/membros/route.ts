import { body, handleError, json } from "@/lib/api-helpers";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { getDb } from "@/lib/db/client";
import { changeMemberRole, listMembers, removeMember }
  from "@/lib/repositories/account";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    return json(await listMembers(getDb(),
      await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = await body(req) as Record<string, unknown>;
    return json(await changeMemberRole(getDb(), ctx, {
      userId: String(data.userId ?? ""), role: String(data.role ?? ""),
    }));
  } catch (e) { return handleError(e); }
}
export async function DELETE(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const userId = new URL(req.url).searchParams.get("userId") ?? "";
    return json(await removeMember(getDb(), ctx, userId));
  } catch (e) { return handleError(e); }
}
