import { cache } from "react";
import {
  DEV_USER_ID, sealVerifiedIdentity, type VerifiedIdentity,
} from "@/lib/db/client";
import { validateAuthConfig } from "@/lib/auth/config";
import { ApiError } from "@/lib/validation";

/**
 * Ponto único de identidade (plano §2.2): supabase.auth.getUser()
 * valida o token contra o servidor Auth (assinatura, expiração,
 * banimento). getSession() NUNCA autoriza (lê cookie sem
 * validar) e não é usado para autorização em lugar nenhum.
 * Papel e empresa nunca vêm daqui: são resolvidos contra
 * company_members no contexto de empresa.
 *
 * development/test explícitos: identidade sintética atrás da
 * trava (suíte/dev local). preview/production sem sessão
 * válida: 401; sem Auth configurado: erro explícito de
 * configuração, nunca identidade dev.
 */
export interface AuthUser {
  identity: VerifiedIdentity;
  userId: string;
  email: string | null;
  emailConfirmed: boolean;
  /** true somente na identidade sintética dev/test. */
  dev: boolean;
}

type AuthClientLike = {
  auth: {
    getUser(): Promise<{
      data: { user: {
        id: string; email?: string | null;
        email_confirmed_at?: string | null;
        confirmed_at?: string | null;
      } | null };
      error: unknown;
    }>;
  };
};

/** Núcleo testável com provedor falso rotulado (testes). */
export async function requireUserWith(
  client: AuthClientLike,
): Promise<AuthUser> {
  const { data, error } = await client.auth.getUser();
  const user = data?.user;
  if (error || !user?.id) {
    throw new ApiError(401, "nao_autenticado",
      "Sessão inválida ou expirada. Entre novamente.");
  }
  const email = user.email ?? null;
  const emailConfirmed = Boolean(
    user.email_confirmed_at ?? user.confirmed_at);
  return {
    identity: sealVerifiedIdentity(user.id, {
      email: email ?? undefined, emailVerified: emailConfirmed,
    }),
    userId: user.id, email, emailConfirmed, dev: false,
  };
}

export const requireUser = cache(async (): Promise<AuthUser> => {
  const cfg = validateAuthConfig();
  if (cfg.kind === "dev") {
    const userId = process.env.DEV_USER_ID || DEV_USER_ID;
    return {
      identity: sealVerifiedIdentity(userId, {
        email: "dev@gestconfeita.local", emailVerified: true,
      }),
      userId, email: "dev@gestconfeita.local",
      emailConfirmed: true, dev: true,
    };
  }
  const { createSupabaseServerClient } =
    await import("@/lib/auth/supabase");
  return requireUserWith(await createSupabaseServerClient());
});

/** Como requireUser, mas devolve null sem sessão (UI pública). */
export async function optionalUser(): Promise<AuthUser | null> {
  try {
    return await requireUser();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}
