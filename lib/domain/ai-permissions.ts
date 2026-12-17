/**
 * Matriz de permissão do assistente (Fase 10, etapa 1; plano
 * fase10 §3.1), construída sobre `analyticsPermissions` da
 * Fase 8 — a mesma decisão do usuário: financeiro/margem/custo
 * restritos a owner/admin, com liberação opcional para member.
 *
 * A permissão é resolvida no servidor a cada chamada, antes da
 * consulta e antes de qualquer envio ao provedor. Ferramenta
 * fora da permissão nem é anunciada ao modelo (etapa 2), e
 * inferência indireta (agregado do qual o valor se deriva)
 * conta como vazamento: a sensibilidade é da ferramenta/campo,
 * não da palavra usada na pergunta.
 */
import {
  analyticsPermissions,
  type AnalyticsSettings,
} from "@/lib/domain/analytics";

export type AiSensitivity =
  | "operacional"
  | "comercial"
  | "financeiro"
  | "nomes_cliente"
  | "pii";

export const AI_SENSITIVITIES: AiSensitivity[] = [
  "operacional", "comercial", "financeiro", "nomes_cliente", "pii",
];

export interface AiPermissions {
  /** Filas, status, quantidades e agenda operacionais. */
  operacional: boolean;
  /** Faturamento, ticket e valores de venda. */
  comercial: boolean;
  /** Caixa, lucro, margem, custo e contas. */
  financeiro: boolean;
  /** Nome de cliente (nunca documento/contato por padrão). */
  nomesCliente: boolean;
  /**
   * PII restrita (contato/endereço): só owner/admin e só quando
   * a pergunta exige e a ferramenta declara. Documento, Pix
   * completo, token e comprovante: nunca, para papel nenhum.
   */
  pii: boolean;
  /** Configurar o assistente (ligar, modo teste, cotas). */
  canConfigure: boolean;
  /** Usar o assistente (perguntar e ter histórico próprio). */
  canUseAssistant: boolean;
  /** Criar/editar rascunho (viewer é somente leitura no chat). */
  canCreateDrafts: boolean;
}

/**
 * owner/admin: tudo. member: operacional + nomes, comercial/
 * financeiro só com a liberação da Fase 8. viewer: só
 * operacional resumido, sem nomes nem valores (e nada, se o
 * operacional do viewer estiver desligado). Sem associação ou
 * papel desconhecido: nada (fecha por padrão).
 */
export function aiPermissions(
  role: string,
  analyticsSettings?: Partial<AnalyticsSettings> | null,
): AiPermissions {
  const base = analyticsPermissions(role, analyticsSettings);
  const isAdmin = role === "owner" || role === "admin";
  return {
    operacional: base.operational,
    comercial: base.commercial,
    financeiro: base.financial,
    nomesCliente: base.customerNames,
    pii: isAdmin,
    canConfigure: base.canConfigure,
    canUseAssistant: base.operational,
    canCreateDrafts: isAdmin || role === "member",
  };
}

export function canSeeSensitivity(
  permissions: AiPermissions, sensitivity: AiSensitivity,
): boolean {
  switch (sensitivity) {
    case "operacional": return permissions.operacional;
    case "comercial": return permissions.comercial;
    case "financeiro": return permissions.financeiro;
    case "nomes_cliente": return permissions.nomesCliente;
    case "pii": return permissions.pii;
  }
}

/** Ordem crescente de sensibilidade (mascaramento retroativo). */
const SENSITIVITY_RANK: Record<AiSensitivity, number> = {
  operacional: 0,
  nomes_cliente: 1,
  comercial: 2,
  financeiro: 3,
  pii: 4,
};

export function sensitivityRank(sensitivity: AiSensitivity): number {
  return SENSITIVITY_RANK[sensitivity];
}

export function isAiSensitivity(
  value: unknown,
): value is AiSensitivity {
  return typeof value === "string"
    && (AI_SENSITIVITIES as string[]).includes(value);
}

export interface AiSuggestedQuestion {
  text: string;
  sensitivity: AiSensitivity;
}

/**
 * Perguntas sugeridas por papel (base da etapa 1): sugestão
 * comercial/financeira só aparece para quem pode ver o bloco —
 * a tela não oferece o que o servidor recusaria.
 */
export function aiSuggestedQuestions(
  permissions: AiPermissions,
): AiSuggestedQuestion[] {
  if (!permissions.canUseAssistant) return [];
  const questions: AiSuggestedQuestion[] = [
    { text: "O que produzir hoje?", sensitivity: "operacional" },
    { text: "O que está atrasado?", sensitivity: "operacional" },
    { text: "Ajuda: como uso as encomendas?",
      sensitivity: "operacional" },
  ];
  // Viewer fica no operacional resumido; estoque detalhado e
  // nomes são de member para cima.
  if (permissions.nomesCliente) {
    questions.push(
      { text: "Como está o estoque?", sensitivity: "operacional" },
      { text: "Quais clientes fazem aniversário neste mês?",
        sensitivity: "nomes_cliente" },
    );
  }
  if (permissions.comercial) {
    questions.push(
      { text: "Quanto vendi no mês?", sensitivity: "comercial" });
  }
  if (permissions.financeiro) {
    questions.push(
      { text: "Quanto lucrei no mês?", sensitivity: "financeiro" },
      { text: "O que está vencendo?", sensitivity: "financeiro" },
    );
  }
  return questions.filter((q) =>
    canSeeSensitivity(permissions, q.sensitivity));
}
