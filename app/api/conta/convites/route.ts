import { body, handleError, json } from "@/lib/api-helpers";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { getDb } from "@/lib/db/client";
import { createInvite, listInvites, revokeInvite }
  from "@/lib/repositories/account";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    return json(await listInvites(getDb(),
      await requireCompanyContext(req)));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const data = await body(req) as Record<string, unknown>;
    return json(await createInvite(getDb(), ctx, {
      email: String(data.email ?? ""), role: String(data.role ?? ""),
    }), 201);
  } catch (e) { return handleError(e); }
}
export async function DELETE(req: Request) {
  try {
    const ctx = await requireCompanyContext(req);
    const id = new URL(req.url).searchParams.get("id") ?? "";
    return json(await revokeInvite(getDb(), ctx, id));
  } catch (e) { return handleError(e); }
}
