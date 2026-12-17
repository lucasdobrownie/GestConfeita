import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { validateAuthConfig } from "@/lib/auth/config";
import { requireUser } from "@/lib/auth/require-user";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Troca de senha autenticada (inclusive vinda do reset): após
// trocar, encerra as OUTRAS sessões (plano §2.2).
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const cfg = validateAuthConfig();
    await requireUser();
    const data = await body(req) as Record<string, unknown>;
    const password = String(data.password ?? "");
    if (password.length < 8) {
      throw new ApiError(400, "senha_curta",
        "A senha precisa de pelo menos 8 caracteres.");
    }
    if (cfg.kind === "dev") {
      throw new ApiError(409, "auth_dev",
        "Troca de senha real só existe com Auth configurado.");
    }
    const { createSupabaseServerClient } = await import("@/lib/auth/supabase");
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw new ApiError(400, "senha_recusada",
      "Não foi possível trocar a senha.");
    await supabase.auth.signOut({ scope: "others" }).catch(() => null);
    return json({ ok: true });
  } catch (e) { return handleError(e); }
}
