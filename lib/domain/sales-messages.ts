/**
 * Modelos de mensagem de WhatsApp (Fase 5, etapa 3; plano §2.7, §3.7).
 *
 * O sistema PREPARA a mensagem e abre o link wa.me; quem envia é a
 * pessoa. Nenhum envio automático é declarado em nenhum lugar.
 * Modelos da empresa (company_sales_settings.message_templates)
 * substituem os padrões abaixo por chave; variáveis desconhecidas são
 * erro claro, nunca texto quebrado enviado ao cliente.
 */

export const MESSAGE_TEMPLATE_KEYS = [
  "orcamento", "sinal_pendente", "confirmacao", "pronto",
  "entrega", "saldo_pendente", "aniversario",
] as const;
export type MessageTemplateKey = (typeof MESSAGE_TEMPLATE_KEYS)[number];

export const MESSAGE_TEMPLATE_LABEL: Record<MessageTemplateKey, string> = {
  orcamento: "Orçamento enviado",
  sinal_pendente: "Lembrete de sinal",
  confirmacao: "Encomenda confirmada",
  pronto: "Pedido pronto",
  entrega: "Entrega/retirada",
  saldo_pendente: "Lembrete de saldo",
  aniversario: "Aniversário (exige consentimento)",
};

/** Variáveis aceitas nos modelos: {nome}, {numero}, {total} etc. */
export const MESSAGE_VARIABLES = [
  "nome", "numero", "total", "sinal", "saldo", "data", "validade",
] as const;

export const DEFAULT_MESSAGE_TEMPLATES:
  Record<MessageTemplateKey, string> = {
  orcamento:
    "Olá, {nome}! Seu orçamento {numero} ficou em {total} e vale "
    + "até {validade}. Qualquer dúvida, é só chamar por aqui.",
  sinal_pendente:
    "Olá, {nome}! Para confirmarmos sua encomenda {numero}, falta "
    + "o sinal de {sinal}. Assim que fizer, me manda o comprovante "
    + "por aqui, por favor.",
  confirmacao:
    "Olá, {nome}! Sua encomenda {numero} está confirmada para "
    + "{data}. O saldo restante é de {saldo}. Obrigado(a) pela "
    + "confiança!",
  pronto:
    "Olá, {nome}! Sua encomenda {numero} está pronta. "
    + "Saldo restante: {saldo}.",
  entrega:
    "Olá, {nome}! Passando para lembrar da sua encomenda {numero} "
    + "em {data}. Saldo restante: {saldo}.",
  saldo_pendente:
    "Olá, {nome}! Ficou um saldo de {saldo} da encomenda {numero}. "
    + "Quando puder, me avisa como prefere acertar.",
  aniversario:
    "Olá, {nome}! Feliz aniversário! Que seu dia seja tão doce "
    + "quanto você merece.",
};

export class MessageTemplateError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency", currency: "BRL",
  });
}

export function formatDateTimeTz(
  value: Date | string | null | undefined, timeZone: string,
): string {
  if (!value) return "a combinar";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone, day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  }).format(new Date(value));
}

export function formatDateTz(
  value: Date | string | null | undefined, timeZone: string,
): string {
  if (!value) return "a combinar";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone, day: "2-digit", month: "2-digit", year: "numeric",
  }).format(new Date(value));
}

/**
 * Renderiza o modelo (da empresa ou padrão) com as variáveis do
 * documento/cliente. Variável fora da lista conhecida é erro.
 */
export function renderMessageTemplate(
  templateKey: string,
  companyTemplates: Record<string, string>,
  variables: Partial<Record<(typeof MESSAGE_VARIABLES)[number], string>>,
): string {
  const template = companyTemplates[templateKey]
    ?? (DEFAULT_MESSAGE_TEMPLATES as Record<string, string>)[templateKey];
  if (!template) {
    throw new MessageTemplateError("modelo_mensagem_invalido",
      `Modelo de mensagem desconhecido: ${templateKey}.`);
  }
  const unknown = [...template.matchAll(/\{([a-z_]+)\}/g)]
    .map((m) => m[1])
    .filter((name) =>
      !(MESSAGE_VARIABLES as readonly string[]).includes(name));
  if (unknown.length) {
    throw new MessageTemplateError("modelo_mensagem_variavel_invalida",
      `Variável desconhecida no modelo: {${unknown[0]}}. `
      + `Aceitas: ${MESSAGE_VARIABLES.map((v) => `{${v}}`).join(", ")}.`);
  }
  return template.replace(/\{([a-z_]+)\}/g, (_whole, name: string) =>
    variables[name as (typeof MESSAGE_VARIABLES)[number]] ?? "");
}

/** Link manual do WhatsApp. Abrir não prova envio. */
export function whatsappUrl(phoneNormalized: string, text: string): string {
  return `https://wa.me/${phoneNormalized}?text=${encodeURIComponent(text)}`;
}
