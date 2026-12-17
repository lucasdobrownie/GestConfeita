export async function register() {
  // Valida só a CONFIGURAÇÃO, sem rede (plano A14): modo
  // explícito e fail-closed de preview/production (banco real
  // + Auth real, 2.6) recusam a inicialização se incompletos;
  // a prova de conexão do adaptador pg é preguiçosa.
  const { assertEnvironmentAllowed } = await import("@/lib/db/client");
  assertEnvironmentAllowed();
}
