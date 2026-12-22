import { requireUser, type AuthUser } from "@/lib/auth/require-user";
import { ApiError } from "@/lib/validation";

/**
 * Autorização de administrador da plataforma (servidor).
 *
 * Separada dos papéis de empresa (owner/admin/member/viewer).
 * Identidade vem só da sessão Supabase Auth validada no
 * servidor (requireUser/getUser). Nenhuma alegação do navegador
 * (isPlatformAdmin, userId, aprovação) é aceita como prova.
 * A lista de administradores é configuração do servidor
 * (variável de ambiente), nunca do cliente; sem configuração,
 * ninguém é administrador da plataforma.
 */
const SEAL = Symbol("platform-admin");
export interface PlatformAdminIdentity {
  userId: string;
  email: string | null;
  readonly [SEAL]: true;
}
export function isSealedPlatformAdmin(
  v: unknown,
): v is PlatformAdminIdentity {
  return typeof v === "object" && v !== null &&
    (v as Record<symbol, unknown>)[SEAL] === true;
}

export function isPlatformAdminUser(
  user: Pick<AuthUser, "userId" | "dev">,
  configuredIds: string | undefined =
    process.env.GESTCONFEITA_PLATFORM_ADMIN_IDS,
): boolean {
  if (user.dev) return false;
  if (!configuredIds) return false;
  return configuredIds.split(",").map((s) => s.trim())
    .filter(Boolean).includes(user.userId);
}

export async function requirePlatformAdmin(
  getUser: () => Promise<AuthUser> = requireUser,
  configuredIds?: string,
): Promise<PlatformAdminIdentity> {
  const user = await getUser(); // 401 se não autenticado
  if (!isPlatformAdminUser(user, configuredIds)) {
    throw new ApiError(403, "sem_permissao",
      "Somente administrador da plataforma.");
  }
  return { userId: user.userId, email: user.email, [SEAL]: true };
}
