/**
 * Etapa 2, subetapa 2.6 — configuração de Auth, fail-closed.
 *
 * development/test explícitos: identidade sintética atrás da
 * trava de ambiente (a suíte e o dev local continuam sem
 * provedor). preview/production: Supabase Auth real é
 * obrigatório — URL + chave pública; sem configuração, erro
 * explícito, NUNCA fallback para identidade dev. Nenhuma chave
 * service_role no ambiente da aplicação (plano §2.2): presença
 * dela é recusada, não ignorada.
 */
export type AuthConfig =
  | { kind: "dev" }
  | { kind: "supabase"; url: string; anonKey: string };

const MODES = ["development", "test", "preview", "production"];

export function resolveAuthMode(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const declared = env.GESTCONFEITA_ENV;
  if (declared) {
    if (!MODES.includes(declared)) {
      throw new Error(
        `GestConfeita: GESTCONFEITA_ENV=${declared} desconhecido. Sem fallback.`);
    }
    return declared;
  }
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
    return env.NODE_ENV;
  }
  throw new Error(
    "GestConfeita: ambiente sem modo explícito — Auth real exige " +
    "GESTCONFEITA_ENV=preview|production e configuração completa; " +
    "identidade de desenvolvimento não é fallback.");
}

export function validateAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): AuthConfig {
  for (const key of [
    "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_KEY",
    "SUPABASE_SECRET_KEY",
    "SERVICE_ROLE_KEY",
  ]) {
    if (env[key]) {
      throw new Error(
        `GestConfeita: ${key} presente no ambiente da aplicação — ` +
        "chave service_role (BYPASSRLS) é proibida aqui; convites " +
        "são próprios e o servidor usa o login mínimo app_server.");
    }
  }
  if (env.AUTH_PROVIDER && env.AUTH_PROVIDER !== "supabase") {
    throw new Error(
      `GestConfeita: AUTH_PROVIDER=${env.AUTH_PROVIDER} não suportado.`);
  }
  const mode = resolveAuthMode(env);
  if (mode === "development" || mode === "test") {
    if (env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
      throw new Error(
        "GestConfeita: identidade dev/test exige NODE_ENV=" +
        "development|test explícito. Sem fallback.");
    }
    return { kind: "dev" };
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error(
      "GestConfeita: NEXT_PUBLIC_SUPABASE_URL/" +
      "NEXT_PUBLIC_SUPABASE_ANON_KEY ausentes em " + mode +
      " — Auth real é obrigatório; sem fallback para identidade dev.");
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch {
    throw new Error("GestConfeita: NEXT_PUBLIC_SUPABASE_URL inválida.");
  }
  const local = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !local) {
    throw new Error(
      "GestConfeita: NEXT_PUBLIC_SUPABASE_URL remota exige https.");
  }
  return { kind: "supabase", url, anonKey };
}

/** Path interno seguro para redirects pós-Auth (anti open-redirect). */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")
      || next.includes("\\") || /[\u0000-\u001f]/.test(next)) {
    return "/painel";
  }
  return next;
}
