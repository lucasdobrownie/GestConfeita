import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { safeNextPath, validateAuthConfig } from "@/lib/auth/config";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Login por e-mail/senha no servidor: a sessão nasce em cookie
// httpOnly via @supabase/ssr. Em dev/test não há provedor — a
// identidade sintética atrás da trava já vale, sem fingir login.
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const cfg = validateAuthConfig();
    const data = await body(req) as Record<string, unknown>;
    const next = safeNextPath(String(data.next ?? "/painel"));
    if (cfg.kind === "dev") return json({ ok: true, dev: true, next });
    const { createSupabaseServerClient } = await import("@/lib/auth/supabase");
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.signInWithPassword({
      email: String(data.email ?? ""), password: String(data.password ?? ""),
    });
    if (error) throw new ApiError(401, "credenciais_invalidas",
      "E-mail ou senha inválidos.");
    return json({ ok: true, next });
  } catch (e) { return handleError(e); }
}
