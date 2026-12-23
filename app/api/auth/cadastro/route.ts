import { body, handleError, json } from "@/lib/api-helpers";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { validateAuthConfig } from "@/lib/auth/config";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Cadastro com confirmação de e-mail (provedor). Resposta não
// revela se o e-mail já existe além do que o provedor devolve.
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const cfg = validateAuthConfig();
    const data = await body(req) as Record<string, unknown>;
    const email = String(data.email ?? "").trim().toLowerCase();
    const password = String(data.password ?? "");
    if (!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email) || password.length < 8) {
      throw new ApiError(400, "cadastro_invalido",
        "Informe um e-mail válido e senha com pelo menos 8 caracteres.");
    }
    if (cfg.kind === "dev") {
      throw new ApiError(409, "auth_dev",
        "Cadastro real só existe com Auth configurado (preview/production).");
    }
    // Nunca derivar o redirect de req.url: em proxies/serverless ele
    // pode refletir a origem interna (localhost). Use o domínio público oficial.
    const siteUrl = "https://gestconfeita.vercel.app";
    const { createSupabaseServerClient } = await import("@/lib/auth/supabase");
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.signUp({
      email, password,
      options: { emailRedirectTo: `${siteUrl}/auth/callback?next=/conta` },
    });
    if (error) throw new ApiError(400, "cadastro_recusado",
      "Não foi possível concluir o cadastro. Confira os dados.");
    return json({ ok: true, confirmacao: "verifique_seu_email" }, 201);
  } catch (e) { return handleError(e); }
}
