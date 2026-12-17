import { DEV_COMPANY_ID, DEV_USER_ID, assertEnvironmentAllowed } from "@/lib/db/client";
/**
 * Contexto privado de desenvolvimento (Fase 1, sem login comercial).
 * A empresa NUNCA vem do navegador: é resolvida no servidor.
 * Na fase comercial, isto é substituído pela sessão Supabase Auth.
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
 * Trava anti-produção da rota de IA (Fase 10, plano §1.3/§2.5):
 * sem sessão real, sem assistente fora do ambiente privado —
 * mesmo que a autenticação comercial seja configurada depois,
 * a identidade de desenvolvimento nunca opera o assistente em
 * produção. A troca pela sessão real é um ponto único aqui.
 */
export function assertAssistantEnvironmentAllowed(
  env: NodeJS.ProcessEnv = process.env,
) {
  assertEnvironmentAllowed(env);
  if (env.NODE_ENV === "production") {
    throw new Error("assistente_proibido_em_producao_sem_sessao_real");
  }
}

export function aiContext() {
  assertAssistantEnvironmentAllowed();
  return devContext();
}
