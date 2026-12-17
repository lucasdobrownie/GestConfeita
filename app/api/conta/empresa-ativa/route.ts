import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { requireUser } from "@/lib/auth/require-user";
import { listMemberships } from "@/lib/auth/company-context";
import { getDb } from "@/lib/db/client";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Troca de empresa ativa: o cookie é só preferência; aqui a
// associação é validada antes de gravar, e de novo a cada
// requisição em requireCompanyContext.
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const user = await requireUser();
    const data = await body(req) as Record<string, unknown>;
    const companies = await listMemberships(getDb(), user);
    const chosen = companies.find(
      (c) => c.companyId === String(data.companyId ?? ""));
    if (!chosen) {
      throw new ApiError(403, "sem_associacao",
        "Você não pertence a essa empresa.");
    }
    const res = json({ ok: true, company: chosen });
    res.cookies.set("gestconfeita_company", chosen.companyId, {
      httpOnly: true, sameSite: "lax", path: "/",
      secure: process.env.NODE_ENV === "production",
      maxAge: 60 * 60 * 24 * 365,
    });
    return res;
  } catch (e) { return handleError(e); }
}
