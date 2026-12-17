import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { requireUser } from "@/lib/auth/require-user";
import { getDb } from "@/lib/db/client";
import { acceptInvite } from "@/lib/repositories/account";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const user = await requireUser();
    const data = await body(req) as Record<string, unknown>;
    const accepted = await acceptInvite(
      getDb(), user, String(data.token ?? ""));
    const res = json(accepted);
    res.cookies.set("gestconfeita_company", accepted.companyId, {
      httpOnly: true, sameSite: "lax", path: "/",
      secure: process.env.NODE_ENV === "production",
      maxAge: 60 * 60 * 24 * 365,
    });
    return res;
  } catch (e) { return handleError(e); }
}
