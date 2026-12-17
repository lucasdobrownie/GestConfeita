import { DEV_COMPANY_ID, DEV_USER_ID, assertEnvironmentAllowed } from "@/lib/db/client";
/**
 * Contexto sintético SOMENTE de development/test (testes e
 * scripts locais). As rotas internas usam
 * requireCompanyContext() (2.6, sessão verificada); isto aqui
 * nunca é servido em preview/production.
 */
export function devContext() {
  assertEnvironmentAllowed();
  if (process.env.NODE_ENV === "production") throw new Error("contexto_dev_proibido_em_producao");
  return {
    userId: process.env.DEV_USER_ID || DEV_USER_ID,
    companyId: process.env.DEV_COMPANY_ID || DEV_COMPANY_ID,
  };
}

/**
 * Trava do assistente (2.6): mesma fronteira do resto da
 * aplicação — dev/test com identidade sintética atrás da
 * trava; preview/production só com banco real + Auth real
 * configurados (assertEnvironmentAllowed). Identidade de
 * desenvolvimento nunca opera o assistente em produção porque
 * requireUser() nem a produz fora de dev/test.
 */
export function assertAssistantEnvironmentAllowed(
  env: NodeJS.ProcessEnv = process.env,
) {
  assertEnvironmentAllowed(env);
}

export function aiContext() {
  assertAssistantEnvironmentAllowed();
  return devContext();
}
