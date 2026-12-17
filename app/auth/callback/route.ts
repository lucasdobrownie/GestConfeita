import { NextResponse } from "next/server";
import { safeNextPath, validateAuthConfig } from "@/lib/auth/config";
export const dynamic = "force-dynamic";
// Callback PKCE de confirmação/reset: troca o code por sessão
// em cookie httpOnly. `next` só path interno (anti
// open-redirect). Redirect URLs precisam estar allowlistadas
// no provedor (documentado no README).
export async function GET(req: Request) {
  const url = new URL(req.url);
  const next = safeNextPath(url.searchParams.get("next"));
  const code = url.searchParams.get("code");
  const cfg = validateAuthConfig();
  if (cfg.kind === "supabase" && code) {
    const { createSupabaseServerClient } =
      await import("@/lib/auth/supabase");
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) {
      return NextResponse.redirect(
        new URL("/login?erro=link_invalido", url.origin));
    }
  }
  return NextResponse.redirect(new URL(next, url.origin));
}
