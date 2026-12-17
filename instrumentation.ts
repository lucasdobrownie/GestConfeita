export async function register() {
  const { assertEnvironmentAllowed } = await import("@/lib/db/client");
  assertEnvironmentAllowed(); // sem adaptador PostgreSQL real (Etapa 2), produção recusa iniciar — AUTH_PROVIDER/DATABASE_URL não liberam
}
