import { createBrowserClient, createServerClient } from "@supabase/ssr";
import type { NextRequest, NextResponse } from "next/server";
import { validateAuthConfig } from "@/lib/auth/config";

/**
 * Três fábricas (plano §2.2): servidor (cookies do Next),
 * proxy (refresh de sessão) e navegador (SÓ fluxos de Auth na
 * UI — o navegador nunca usa Data API para dados; leitura e
 * escrita seguem via app/api/** → servidor → pg direto).
 * Chave pública apenas; service_role não existe aqui.
 */

function supabaseConfig() {
  const cfg = validateAuthConfig();
  if (cfg.kind !== "supabase") {
    throw new Error(
      "GestConfeita: cliente Supabase Auth pedido fora de " +
      "preview/production configurados.");
  }
  return cfg;
}

export async function createSupabaseServerClient() {
  const { url, anonKey } = supabaseConfig();
  const { cookies } = await import("next/headers");
  const cookieStore = await cookies();
  return createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) {
            cookieStore.set(name, value, {
              ...options, httpOnly: true, sameSite: "lax",
              secure: process.env.NODE_ENV === "production",
              path: "/",
            });
          }
        } catch {
          // Server Component sem permissão de escrita de cookie:
          // o refresh é responsabilidade do proxy; a rota que
          // precisa gravar sessão usa route handler.
        }
      },
    },
  });
}

export function createSupabaseProxyClient(
  request: NextRequest, response: NextResponse,
) {
  const { url, anonKey } = supabaseConfig();
  return createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value, options } of cookiesToSet) {
          request.cookies.set(name, value);
          response.cookies.set(name, value, {
            ...options, httpOnly: true, sameSite: "lax",
            secure: process.env.NODE_ENV === "production",
            path: "/",
          });
        }
      },
    },
  });
}

/** Navegador: somente Auth (login/cadastro/reset na UI). */
export function createSupabaseBrowserClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error("Auth não configurado neste ambiente.");
  }
  return createBrowserClient(url, anonKey);
}
