import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { validateAuthConfig } from "@/lib/auth/config";
export const dynamic = "force-dynamic";
// Recuperação de senha: resposta SEMPRE genérica (sem oráculo
// de existência de conta), mesmo se o provedor recusar.
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const cfg = validateAuthConfig();
    const data = await body(req) as Record<string, unknown>;
    if (cfg.kind === "supabase") {
      const origin = new URL(req.url).origin;
      const { createSupabaseServerClient } = await import("@/lib/auth/supabase");
      const supabase = await createSupabaseServerClient();
      await supabase.auth.resetPasswordForEmail(
        String(data.email ?? "").trim().toLowerCase(),
        { redirectTo: `${origin}/auth/callback?next=/conta/senha` },
      ).catch(() => null);
    }
    return json({ ok: true,
      message: "Se o e-mail tiver conta, enviaremos as instruções." });
  } catch (e) { return handleError(e); }
}
