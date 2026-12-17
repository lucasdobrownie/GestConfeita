import { NextResponse, type NextRequest } from "next/server";
import { validateAuthConfig } from "@/lib/auth/config";

/**
 * Proxy (Next 16) — plano §2.2: SOMENTE refresh de sessão e
 * redirect de UX. NÃO é fronteira de autorização: cada rota e
 * página revalida via requireUser()/requireCompanyContext().
 * Loja pública, /auth/**, telas de conta públicas e estáticos
 * ficam fora do matcher. APIs internas devolvem 401 JSON da
 * própria rota (matcher as exclui do redirect).
 */
const PUBLIC_PAGES = [
  "/login", "/cadastro", "/recuperar-senha", "/convite",
];

export async function proxy(request: NextRequest) {
  let cfg;
  try {
    cfg = validateAuthConfig();
  } catch {
    // Configuração inválida: deixa a rota falhar fechada com
    // erro explícito; proxy não inventa sessão nem autoriza.
    return NextResponse.next();
  }
  if (cfg.kind === "dev") return NextResponse.next();

  const response = NextResponse.next({ request });
  const { createSupabaseProxyClient } =
    await import("@/lib/auth/supabase");
  const supabase = createSupabaseProxyClient(request, response);
  // getUser valida e dispara o refresh quando necessário;
  // cookies renovados vão na response.
  const { data } = await supabase.auth.getUser();
  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PAGES.some(
    (p) => path === p || path.startsWith(p + "/"));
  if (!data.user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", path);
    return NextResponse.redirect(url);
  }
  if (data.user && (path === "/login" || path === "/cadastro")) {
    const url = request.nextUrl.clone();
    url.pathname = "/painel";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  matcher: [
    "/((?!api|auth|loja|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
