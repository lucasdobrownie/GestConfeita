export async function register() {
  const { assertEnvironmentAllowed } = await import("@/lib/db/client");
  assertEnvironmentAllowed(); // produção sem autenticação: servidor recusa iniciar
}
