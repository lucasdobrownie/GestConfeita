export async function register() {
  // Valida só a CONFIGURAÇÃO, sem rede (plano A14): modo
  // explícito, fail-closed de preview/production e gates
  // pendentes recusam a inicialização; a prova de conexão do
  // adaptador pg é preguiçosa, na primeira utilização.
  const { assertEnvironmentAllowed } = await import("@/lib/db/client");
  assertEnvironmentAllowed();
}
