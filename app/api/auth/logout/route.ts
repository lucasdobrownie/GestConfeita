import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { validateAuthConfig } from "@/lib/auth/config";
export const dynamic = "force-dynamic";
// Logout por POST com Origin conferida. Escopo local por
// padrão; global só explícito no corpo.
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const cfg = validateAuthConfig();
    const data = await body(req).catch(() => ({})) as Record<string, unknown>;
    if (cfg.kind === "supabase") {
      const { createSupabaseServerClient } = await import("@/lib/auth/supabase");
      const supabase = await createSupabaseServerClient();
      await supabase.auth.signOut({
        scope: data.scope === "global" ? "global" : "local",
      });
    }
    const res = json({ ok: true });
    res.cookies.delete("gestconfeita_company");
    return res;
  } catch (e) { return handleError(e); }
}
