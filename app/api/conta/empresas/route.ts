import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { requireUser } from "@/lib/auth/require-user";
import { getDb } from "@/lib/db/client";
import { accountOverview, createCompany }
  from "@/lib/repositories/account";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    return json(await accountOverview(getDb(), await requireUser()));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const user = await requireUser();
    const data = await body(req) as Record<string, unknown>;
    const created = await createCompany(getDb(), user, {
      name: String(data.name ?? ""),
      slug: data.slug ? String(data.slug) : undefined,
    });
    const res = json(created, 201);
    res.cookies.set("gestconfeita_company", created.companyId, {
      httpOnly: true, sameSite: "lax", path: "/",
      secure: process.env.NODE_ENV === "production",
      maxAge: 60 * 60 * 24 * 365,
    });
    return res;
  } catch (e) { return handleError(e); }
}
