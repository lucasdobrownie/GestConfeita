/**
 * Domínio da loja virtual (Fase 9, etapa 1 — plano §2.1, §2.2,
 * §2.6, §3.1, §3.2). Puro e testável: slug/reservados, contraste,
 * pré-requisitos de publicação como pendências acionáveis,
 * disponibilidade segura (sem saldo exato), sobreposição de
 * horário/zona, mínimo/máximo de adicionais e matriz de papéis.
 *
 * Nada aqui promete prazo/capacidade: sob encomenda sem
 * capacidade configurada e sem política explícita é sinalizada
 * como "a confirmar", nunca como disponível garantido.
 */

export const RESERVED_STOREFRONT_SLUGS = [
  "api", "loja", "painel", "admin", "app", "www", "login",
  "cadastro", "conta", "checkout", "carrinho", "produto",
  "produtos", "categoria", "categorias", "encomendas",
  "orcamentos", "clientes", "estoque", "financeiro", "producao",
  "receitas", "precificacao", "relatorios", "agenda", "compras",
  "inventario", "fornecedores", "ingredientes",
  "loja-configuracoes", "static", "assets", "suporte", "ajuda",
  "termos", "privacidade", "gestconfeita", "null", "undefined",
  "public", "auth", "webhook", "webhooks",
] as const;

export const STOREFRONT_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function validateStorefrontSlug(slug: unknown): string | null {
  if (typeof slug !== "string" || !STOREFRONT_SLUG_RE.test(slug)
      || slug.length < 3 || slug.length > 63)
    return "Endereço da loja: use 3 a 63 caracteres, só letras "
      + "minúsculas, números e hífen (ex.: minha-confeitaria).";
  if ((RESERVED_STOREFRONT_SLUGS as readonly string[]).includes(slug))
    return `O endereço “${slug}” é reservado do sistema. `
      + "Escolha outro endereço para a loja.";
  return null;
}

export function isReservedStorefrontSlug(slug: string): boolean {
  return (RESERVED_STOREFRONT_SLUGS as readonly string[]).includes(slug);
}

// ------------------------------------------------------------- contraste
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92
      : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3)
    + 0.0722 * channel(5);
}

/** Razão de contraste WCAG (1..21) entre duas cores #RRGGBB. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export const MIN_CONTRAST_RATIO = 4.5;

export function validateStorefrontColors(
  primaryColor: string, backgroundColor: string,
): string | null {
  const hex = /^#[0-9a-fA-F]{6}$/;
  if (!hex.test(primaryColor) || !hex.test(backgroundColor))
    return "Cores da loja devem estar no formato #RRGGBB.";
  const ratio = contrastRatio(primaryColor, backgroundColor);
  if (ratio < MIN_CONTRAST_RATIO)
    return `Contraste insuficiente entre a cor principal e o `
      + `fundo (${ratio.toFixed(2)}:1; mínimo `
      + `${MIN_CONTRAST_RATIO}:1). Escureça a cor principal ou `
      + `clareie o fundo para o texto ficar legível.`;
  return null;
}

// ------------------------------------------------------------------ Pix
export type PixKeyType =
  "cpf" | "cnpj" | "email" | "telefone" | "aleatoria";

/** Forma da chave Pix conforme o tipo (dígitos verificadores de
 * CPF/CNPJ são conferidos no fluxo de pagamento, etapa 3). */
export function validatePixKey(
  key: string, type: PixKeyType,
): string | null {
  const digits = key.replace(/\D/g, "");
  switch (type) {
    case "cpf":
      return digits.length === 11
        ? null : "Chave Pix CPF deve ter 11 dígitos.";
    case "cnpj":
      return digits.length === 14
        ? null : "Chave Pix CNPJ deve ter 14 dígitos.";
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)
        ? null : "Chave Pix e-mail inválida.";
    case "telefone":
      return digits.length >= 10 && digits.length <= 15
        ? null : "Chave Pix telefone deve ter DDI+DDD+número.";
    case "aleatoria":
      return key.trim().length >= 8
        ? null : "Chave Pix aleatória muito curta.";
  }
}

/** Máscara para member: só os 4 últimos caracteres aparecem. */
export function maskPixKey(key: string | null | undefined): string | null {
  if (!key) return null;
  return key.length <= 4 ? "••••" : `••••${key.slice(-4)}`;
}

// --------------------------------------------------------------- papéis
export type StorefrontRole = "owner" | "admin" | "member" | "viewer";

export interface StorefrontPermissions {
  /** Configurar loja/slug/Pix/horários/zonas e publicar. */
  canConfigure: boolean;
  /** Leitura operacional completa (preços, zonas, Pix mascarado). */
  canReadOperational: boolean;
  /** Pix completo (nunca para member/viewer). */
  canReadPix: boolean;
  /** Valores de política sensíveis (teto pagar na entrega). */
  canReadSensitiveValues: boolean;
}

export function storefrontPermissions(
  role: string,
): StorefrontPermissions {
  const admin = role === "owner" || role === "admin";
  return {
    canConfigure: admin,
    canReadOperational: admin || role === "member",
    canReadPix: admin,
    canReadSensitiveValues: admin,
  };
}

// ------------------------------------------- pré-requisitos de publicação
export type SaleMode = "pronta_entrega" | "sob_encomenda";

export interface PublicationIssue {
  code: string;
  message: string;
  /** Onde resolver (tela/cadastro), para a pendência ser acionável. */
  action: string;
}

export interface VariantPublicationFacts {
  storeEnabled: boolean;
  productPublished: boolean;
  productStatus: string;
  variantActive: boolean;
  price: number | null;
  categoryActive: boolean | null; // null = sem categoria
  flavorActive: boolean | null; // null = variação sem sabor
  saleMode: SaleMode;
  /** Item de estoque controlando saldo no local de atendimento. */
  stockControlled: boolean;
  /** Ficha técnica publicada vinculada à variação. */
  hasPublishedRecipe: boolean;
  /** Tempo de preparo/antecedência conhecido. */
  hasKnownLeadTime: boolean;
}

/**
 * Pendências que impedem publicar a variação (plano §2.2).
 * Lista vazia = pode publicar. Foto NÃO é pré-requisito.
 */
export function variantPublicationIssues(
  f: VariantPublicationFacts,
): PublicationIssue[] {
  const issues: PublicationIssue[] = [];
  if (!f.storeEnabled)
    issues.push({ code: "loja_desligada",
      message: "A loja está desligada.",
      action: "Ligue a loja nas configurações antes de publicar." });
  if (!f.productPublished)
    issues.push({ code: "produto_nao_publicado",
      message: "O produto ainda não está publicado na loja.",
      action: "Publique o produto nesta tela." });
  if (f.productStatus !== "ativo")
    issues.push({ code: "produto_nao_ativo",
      message: `Produto está “${f.productStatus}”, não ativo.`,
      action: "Ative o produto no cadastro de Produtos." });
  if (!f.variantActive)
    issues.push({ code: "variacao_inativa",
      message: "A variação está inativa.",
      action: "Ative a variação no cadastro do produto." });
  if (f.price === null || !(f.price > 0))
    issues.push({ code: "preco_ausente",
      message: "Variação sem preço de venda maior que zero.",
      action: "Defina o preço na Precificação ou no produto." });
  if (f.categoryActive === false)
    issues.push({ code: "categoria_inativa",
      message: "A categoria do produto está inativa.",
      action: "Reative a categoria ou troque a do produto." });
  if (f.flavorActive === false)
    issues.push({ code: "sabor_inativo",
      message: "O sabor da variação está inativo.",
      action: "Reative o sabor ou troque o da variação." });
  if (f.saleMode === "pronta_entrega" && !f.stockControlled)
    issues.push({ code: "estoque_nao_controlado",
      message: "Pronta entrega exige item de estoque controlando "
        + "saldo no local de atendimento.",
      action: "Ative o controle de saldo da variação em Estoque "
        + "ou troque o modo para sob encomenda." });
  if (f.saleMode === "sob_encomenda"
      && !f.hasPublishedRecipe && !f.hasKnownLeadTime)
    issues.push({ code: "sem_ficha_nem_tempo",
      message: "Sob encomenda exige ficha técnica publicada ou "
        + "tempo de preparo/antecedência conhecido.",
      action: "Publique a ficha da variação em Receitas ou informe "
        + "o tempo de preparo/antecedência do produto." });
  return issues;
}

export interface ProductPublicationFacts {
  storeEnabled: boolean;
  productStatus: string;
  categoryActive: boolean | null;
}

export function productPublicationIssues(
  f: ProductPublicationFacts,
): PublicationIssue[] {
  const issues: PublicationIssue[] = [];
  if (!f.storeEnabled)
    issues.push({ code: "loja_desligada",
      message: "A loja está desligada.",
      action: "Ligue a loja nas configurações antes de publicar." });
  if (f.productStatus !== "ativo")
    issues.push({ code: "produto_nao_ativo",
      message: `Produto está “${f.productStatus}”, não ativo.`,
      action: "Ative o produto no cadastro de Produtos." });
  if (f.categoryActive === false)
    issues.push({ code: "categoria_inativa",
      message: "A categoria do produto está inativa.",
      action: "Reative a categoria ou troque a do produto." });
  return issues;
}

// ------------------------------------------------------- disponibilidade
export type AvailabilityStatus =
  | "disponivel" | "ultimas_unidades" | "esgotado"
  | "sob_encomenda" | "sob_encomenda_a_confirmar";

export const AVAILABILITY_LABELS: Record<AvailabilityStatus, string> = {
  disponivel: "Disponível",
  ultimas_unidades: "Últimas unidades",
  esgotado: "Esgotado",
  sob_encomenda: "Sob encomenda",
  sob_encomenda_a_confirmar: "Sob encomenda — prazo a confirmar",
};

export function availabilityLabel(status: string): string {
  return AVAILABILITY_LABELS[status as AvailabilityStatus] ?? status;
}

/**
 * Disponibilidade segura da vitrine: nunca expõe saldo exato.
 * `availableQty` é fato interno do servidor; a saída é só o estado.
 */
export function availabilityStatus(input: {
  saleMode: SaleMode;
  availableQty: number | null;
  showLowStock: boolean;
  lowStockThreshold: number;
  capacityConfigured: boolean;
  acceptWithoutCapacity: boolean;
}): AvailabilityStatus {
  if (input.saleMode === "pronta_entrega") {
    const qty = input.availableQty ?? 0;
    if (qty <= 0) return "esgotado";
    if (input.showLowStock && qty <= input.lowStockThreshold)
      return "ultimas_unidades";
    return "disponivel";
  }
  return input.capacityConfigured || input.acceptWithoutCapacity
    ? "sob_encomenda"
    : "sob_encomenda_a_confirmar";
}

/** Teto efetivo por pedido: o menor teto configurado vence. */
export function effectiveMaxQty(
  productMax: number | null, variantMax: number | null,
): number | null {
  if (productMax === null) return variantMax;
  if (variantMax === null) return productMax;
  return Math.min(productMax, variantMax);
}

/** Antecedência efetiva: a maior exigência conhecida vence. */
export function effectiveLeadTimeHours(input: {
  storeMinHours: number;
  productLeadHours: number | null;
  overrideHours: number | null;
}): number {
  return Math.max(input.storeMinHours,
    input.overrideHours ?? input.productLeadHours ?? 0);
}

// ------------------------------------------------------------- horários
export interface StorefrontHourLike {
  id?: string;
  weekday: number;
  opensAt: string; // "HH:MM" ou "HH:MM:SS"
  closesAt: string;
  allowsPickup: boolean;
  allowsDelivery: boolean;
  isActive?: boolean;
}

const toMinutes = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + (m || 0);
};

export function validateHourRange(h: StorefrontHourLike): string | null {
  if (!Number.isInteger(h.weekday) || h.weekday < 0 || h.weekday > 6)
    return "Dia da semana inválido.";
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(h.opensAt)
      || !/^\d{2}:\d{2}(:\d{2})?$/.test(h.closesAt))
    return "Horário deve estar no formato HH:MM.";
  if (toMinutes(h.closesAt) <= toMinutes(h.opensAt))
    return "O fechamento precisa ser depois da abertura "
      + "(faixa que vira a meia-noite não é aceita nesta etapa).";
  if (!h.allowsPickup && !h.allowsDelivery)
    return "A faixa precisa valer para retirada, entrega ou ambas.";
  return null;
}

/** Sobreposição só importa para o mesmo atendimento no mesmo dia. */
export function hoursOverlap(
  a: StorefrontHourLike, b: StorefrontHourLike,
): boolean {
  if (a.weekday !== b.weekday) return false;
  if (a.isActive === false || b.isActive === false) return false;
  const sameService = (a.allowsPickup && b.allowsPickup)
    || (a.allowsDelivery && b.allowsDelivery);
  if (!sameService) return false;
  return toMinutes(a.opensAt) < toMinutes(b.closesAt)
    && toMinutes(b.opensAt) < toMinutes(a.closesAt);
}

export function findHourOverlap(
  candidate: StorefrontHourLike,
  existing: StorefrontHourLike[],
): StorefrontHourLike | null {
  return existing.find((h) => h.id !== candidate.id
    && hoursOverlap(candidate, h)) ?? null;
}

// ---------------------------------------------------------------- zonas
export interface CepRange { start: string; end: string }
export interface DeliveryZoneLike {
  id?: string;
  name: string;
  neighborhoods: string[];
  cepRanges: CepRange[];
  isActive?: boolean;
}

export function normalizeNeighborhood(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().trim().replace(/\s+/g, " ");
}

export function validateCepRanges(ranges: CepRange[]): string | null {
  for (const r of ranges) {
    if (!/^[0-9]{8}$/.test(r.start) || !/^[0-9]{8}$/.test(r.end))
      return "Faixa de CEP deve ter 8 dígitos em cada ponta "
        + "(sem hífen).";
    if (r.start > r.end)
      return "Faixa de CEP começa depois de terminar.";
  }
  return null;
}

/** Zona ambígua: mesmo bairro ou CEP em duas zonas ativas. */
export function zonesOverlap(
  a: DeliveryZoneLike, b: DeliveryZoneLike,
): boolean {
  if (a.isActive === false || b.isActive === false) return false;
  const bairrosB = new Set(b.neighborhoods
    .map(normalizeNeighborhood).filter(Boolean));
  if (a.neighborhoods.some((n) => {
    const norm = normalizeNeighborhood(n);
    return norm !== "" && bairrosB.has(norm);
  })) return true;
  return a.cepRanges.some((r) => b.cepRanges.some((o) =>
    r.start <= o.end && o.start <= r.end));
}

export function findZoneOverlap(
  candidate: DeliveryZoneLike,
  existing: DeliveryZoneLike[],
): DeliveryZoneLike | null {
  return existing.find((z) => z.id !== candidate.id
    && zonesOverlap(candidate, z)) ?? null;
}

// ------------------------------------------------------------ adicionais
export interface AddonGroupLike {
  id: string;
  name: string;
  minChoices: number;
  maxChoices: number;
  isActive: boolean;
  activeOptionCount: number;
}

export function validateAddonGroupConfig(
  g: { minChoices: number; maxChoices: number },
): string | null {
  if (!Number.isInteger(g.minChoices) || g.minChoices < 0
      || g.minChoices > 100)
    return "Mínimo de escolhas do adicional deve ser de 0 a 100.";
  if (!Number.isInteger(g.maxChoices) || g.maxChoices < 1
      || g.maxChoices > 100)
    return "Máximo de escolhas do adicional deve ser de 1 a 100.";
  if (g.minChoices > g.maxChoices)
    return "O mínimo de escolhas não pode passar do máximo.";
  return null;
}

/** Grupo ligado sem opções ativas suficientes é pendência. */
export function addonGroupIssues(g: AddonGroupLike): PublicationIssue[] {
  if (!g.isActive) return [];
  if (g.activeOptionCount < g.minChoices)
    return [{ code: "adicional_sem_opcoes",
      message: `Grupo “${g.name}” exige ${g.minChoices} escolha(s), `
        + `mas só tem ${g.activeOptionCount} opção(ões) ativa(s).`,
      action: "Ative/cadastre opções ou reduza o mínimo do grupo." }];
  return [];
}

/**
 * Conferência de seleção de adicionais (base do checkout da
 * etapa 2): IDs desconhecidos, duplicados e fora do mínimo/
 * máximo são recusados; preço nunca vem da seleção.
 */
export function validateAddonSelection(
  groups: { id: string; name: string; minChoices: number;
            maxChoices: number; optionIds: string[] }[],
  selectedOptionIds: string[],
): string | null {
  const selected = new Set<string>();
  for (const id of selectedOptionIds) {
    if (selected.has(id))
      return "Adicional repetido na seleção.";
    selected.add(id);
  }
  const known = new Set(groups.flatMap((g) => g.optionIds));
  for (const id of selected)
    if (!known.has(id))
      return "Adicional desconhecido para este produto.";
  for (const g of groups) {
    const count = g.optionIds.filter((id) => selected.has(id)).length;
    if (count < g.minChoices)
      return `Escolha pelo menos ${g.minChoices} opção(ões) `
        + `em “${g.name}”.`;
    if (count > g.maxChoices)
      return `Escolha no máximo ${g.maxChoices} opção(ões) `
        + `em “${g.name}”.`;
  }
  return null;
}

// ============================================================ etapa 2
// Carrinho, cotação, cupom, janela, pagamento manual e
// acompanhamento (plano §2.3, §2.4, §3.2–§3.6). Dinheiro sempre
// em centavos inteiros; preço/desconto/taxa/total são do servidor.

// ------------------------------------------------------------ cupons
export const COUPON_TYPES = [
  "percentual", "valor_fixo", "frete_gratis",
] as const;
export type CouponType = (typeof COUPON_TYPES)[number];
export const COUPON_SCOPES = [
  "tudo", "categoria", "produto", "variacao",
] as const;
export type CouponScope = (typeof COUPON_SCOPES)[number];

/** Código normalizado: maiúsculas, sem espaço; 3–40 caracteres. */
export function normalizeCouponCode(raw: string): string | null {
  const code = raw.trim().toUpperCase().replace(/\s+/g, "");
  return /^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(code) ? code : null;
}

export interface CouponLike {
  couponType: CouponType;
  /** percentual: %; valor_fixo: centavos; frete_gratis: 0. */
  value: number;
  maxDiscountCents: number | null;
  minSubtotalCents: number;
  scopeType: CouponScope;
  scopeCategoryId: string | null;
  scopeProductId: string | null;
  scopeVariantId: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
  isActive: boolean;
}

export function validateCouponConfig(c: {
  couponType: CouponType; value: number;
  maxDiscountCents: number | null; minSubtotalCents: number;
  scopeType: CouponScope; scopeCategoryId: string | null;
  scopeProductId: string | null; scopeVariantId: string | null;
  startsAt: Date | null; endsAt: Date | null;
  maxUsesTotal: number | null; maxUsesPerCustomer: number | null;
}): string | null {
  if (c.couponType === "percentual"
      && !(c.value > 0 && c.value <= 100))
    return "Cupom percentual precisa ficar entre 0 e 100%.";
  if (c.couponType === "valor_fixo" && !(c.value > 0))
    return "Cupom de valor fixo precisa de valor maior que zero.";
  if (c.couponType === "frete_gratis" && c.value !== 0)
    return "Cupom de frete grátis não tem valor de desconto.";
  if (c.maxDiscountCents !== null && c.couponType !== "percentual")
    return "Teto de desconto só vale para cupom percentual.";
  if (c.maxDiscountCents !== null && c.maxDiscountCents < 0)
    return "Teto de desconto não pode ser negativo.";
  if (c.minSubtotalCents < 0)
    return "Subtotal mínimo do cupom não pode ser negativo.";
  const targets = [c.scopeCategoryId, c.scopeProductId,
    c.scopeVariantId].filter(Boolean).length;
  if (c.scopeType === "tudo" && targets !== 0)
    return "Cupom para tudo não tem alvo de escopo.";
  if (c.scopeType === "categoria" && !c.scopeCategoryId)
    return "Cupom por categoria exige a categoria alvo.";
  if (c.scopeType === "produto" && !c.scopeProductId)
    return "Cupom por produto exige o produto alvo.";
  if (c.scopeType === "variacao" && !c.scopeVariantId)
    return "Cupom por variação exige a variação alvo.";
  if (targets > 1)
    return "Cupom tem um único alvo de escopo.";
  if (c.startsAt && c.endsAt && c.endsAt <= c.startsAt)
    return "Validade do cupom termina antes de começar.";
  if (c.maxUsesTotal !== null && c.maxUsesTotal < 1)
    return "Limite total de usos do cupom deve ser pelo menos 1.";
  if (c.maxUsesPerCustomer !== null && c.maxUsesPerCustomer < 1)
    return "Limite por cliente do cupom deve ser pelo menos 1.";
  return null;
}

/** Linha do carrinho já precificada pelo servidor (centavos). */
export interface PricedLineLike {
  productId: string;
  variantId: string;
  categoryId: string | null;
  /** Item + adicionais da linha, em centavos. */
  lineTotalCents: number;
}

export function couponEligibleCents(
  coupon: Pick<CouponLike, "scopeType" | "scopeCategoryId"
    | "scopeProductId" | "scopeVariantId">,
  lines: PricedLineLike[],
): number {
  return lines
    .filter((l) => coupon.scopeType === "tudo"
      || (coupon.scopeType === "categoria"
        && l.categoryId === coupon.scopeCategoryId)
      || (coupon.scopeType === "produto"
        && l.productId === coupon.scopeProductId)
      || (coupon.scopeType === "variacao"
        && l.variantId === coupon.scopeVariantId))
    .reduce((s, l) => s + l.lineTotalCents, 0);
}

export interface CouponDiscount {
  discountCents: number;
  shippingDiscountCents: number;
}

/**
 * Desconto do cupom em centavos: percentual sobre o elegível com
 * teto, valor fixo limitado ao elegível, frete grátis zera a taxa
 * (desconto de documento continua zero — a taxa é que some).
 */
export function computeCouponDiscount(
  coupon: Pick<CouponLike, "couponType" | "value"
    | "maxDiscountCents">,
  eligibleCents: number,
  deliveryFeeCents: number,
): CouponDiscount {
  if (coupon.couponType === "frete_gratis")
    return { discountCents: 0,
      shippingDiscountCents: Math.max(0, deliveryFeeCents) };
  if (eligibleCents <= 0)
    return { discountCents: 0, shippingDiscountCents: 0 };
  let discount = coupon.couponType === "percentual"
    ? Math.round(eligibleCents * coupon.value / 100)
    : Math.round(coupon.value);
  if (coupon.maxDiscountCents !== null)
    discount = Math.min(discount, coupon.maxDiscountCents);
  discount = Math.min(discount, eligibleCents);
  return { discountCents: Math.max(0, discount),
    shippingDiscountCents: 0 };
}

/** Vigência do cupom no instante dado (início inclusivo, fim exclusivo). */
export function couponValidityIssue(
  coupon: Pick<CouponLike, "isActive" | "startsAt" | "endsAt">,
  now: Date,
): "cupom_inativo" | "cupom_nao_comecou" | "cupom_vencido" | null {
  if (!coupon.isActive) return "cupom_inativo";
  if (coupon.startsAt && now < coupon.startsAt)
    return "cupom_nao_comecou";
  if (coupon.endsAt && now >= coupon.endsAt) return "cupom_vencido";
  return null;
}

// ------------------------------------------------------------ janelas
export interface StorefrontWindow {
  /** Início/fim como instantes UTC (ISO). */
  startAt: string;
  endAt: string;
  /** Dia local AAAA-MM-DD no fuso da loja. */
  dateKey: string;
  /** HH:MM local do início/fim, para exibição. */
  startTime: string;
  endTime: string;
}

export interface WindowDayRule {
  /** Faixas do dia já resolvidas (horário semanal ou exceção). */
  ranges: { opensAt: string; closesAt: string }[];
  closed: boolean;
  publicMessage: string | null;
  maxOrders: number | null;
}

/**
 * Faixas de atendimento de um dia: exceção fechada fecha;
 * exceção com horário próprio substitui o semanal; sem exceção
 * vale o horário semanal do dia da semana (0=domingo).
 */
export function windowDayRule(input: {
  weekday: number;
  fulfillment: "retirada" | "entrega";
  hours: StorefrontHourLike[];
  exception: {
    kind: string; opensAt: string | null; closesAt: string | null;
    allowsPickup: boolean; allowsDelivery: boolean;
    maxOrders: number | null; publicMessage: string | null;
  } | null;
}): WindowDayRule {
  const allows = (h: { allowsPickup: boolean;
    allowsDelivery: boolean }) =>
    input.fulfillment === "retirada"
      ? h.allowsPickup : h.allowsDelivery;
  const ex = input.exception;
  if (ex) {
    if (ex.kind === "fechado" || !allows(ex)
        || !ex.opensAt || !ex.closesAt)
      return { ranges: [], closed: true,
        publicMessage: ex.publicMessage, maxOrders: ex.maxOrders };
    return { ranges: [{ opensAt: ex.opensAt.slice(0, 5),
        closesAt: ex.closesAt.slice(0, 5) }],
      closed: false, publicMessage: ex.publicMessage,
      maxOrders: ex.maxOrders };
  }
  const ranges = input.hours
    .filter((h) => h.weekday === input.weekday
      && h.isActive !== false && allows(h))
    .map((h) => ({ opensAt: h.opensAt.slice(0, 5),
      closesAt: h.closesAt.slice(0, 5) }))
    .sort((a, b) => a.opensAt.localeCompare(b.opensAt));
  return { ranges, closed: ranges.length === 0,
    publicMessage: null, maxOrders: null };
}

/** Inícios de janela dentro das faixas, de intervalo em intervalo. */
export function windowStartsForRanges(
  ranges: { opensAt: string; closesAt: string }[],
  intervalMinutes: number,
): { startTime: string; endTime: string }[] {
  const out: { startTime: string; endTime: string }[] = [];
  const fmt = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:`
    + `${String(m % 60).padStart(2, "0")}`;
  for (const r of ranges) {
    const open = toMinutes(r.opensAt);
    const close = toMinutes(r.closesAt);
    for (let start = open; start + intervalMinutes <= close;
      start += intervalMinutes)
      out.push({ startTime: fmt(start),
        endTime: fmt(start + intervalMinutes) });
  }
  return out;
}

// ------------------------------------------------- pagamento manual
export const STOREFRONT_PAYMENT_METHODS = [
  "pix_manual", "na_retirada", "na_entrega",
] as const;
export type StorefrontPaymentMethod =
  (typeof STOREFRONT_PAYMENT_METHODS)[number];

export const PAYMENT_METHOD_LABEL: Record<
  StorefrontPaymentMethod, string> = {
  pix_manual: "Pix (sinal)",
  na_retirada: "Pagar na retirada",
  na_entrega: "Pagar na entrega",
};

export interface PaymentPolicy {
  acceptsPayOnPickup: boolean;
  acceptsPayOnDelivery: boolean;
  /** Teto em centavos; null = sem teto definido pela loja. */
  maxPayOnDeliveryCents: number | null;
  pixConfigured: boolean;
}

/**
 * Métodos oferecidos para este pedido (plano §3.4): Pix só com
 * chave configurada; pagar na retirada/entrega só dentro da
 * política e do valor máximo. Nenhum método finge aprovação.
 */
export function availablePaymentMethods(input: {
  fulfillment: "retirada" | "entrega";
  totalCents: number;
  policy: PaymentPolicy;
}): StorefrontPaymentMethod[] {
  const methods: StorefrontPaymentMethod[] = [];
  if (input.policy.pixConfigured) methods.push("pix_manual");
  if (input.fulfillment === "retirada"
      && input.policy.acceptsPayOnPickup)
    methods.push("na_retirada");
  if (input.fulfillment === "entrega"
      && input.policy.acceptsPayOnDelivery
      && (input.policy.maxPayOnDeliveryCents === null
        || input.totalCents
          <= input.policy.maxPayOnDeliveryCents))
    methods.push("na_entrega");
  return methods;
}

/**
 * Estado inicial coerente: com sinal exigido, aguarda o sinal
 * (Pix manual ou saldo na entrega/retirada depois do sinal);
 * sem sinal, confirma na criação.
 */
export function initialOrderState(input: {
  paymentMethod: StorefrontPaymentMethod;
  depositCents: number;
}): { orderStatus: "aguardando_sinal" | "confirmado";
     paymentState: string; confirmNow: boolean } {
  if (input.depositCents > 0)
    return { orderStatus: "aguardando_sinal",
      paymentState: "aguardando_pagamento", confirmNow: false };
  return { orderStatus: "confirmado",
    paymentState: input.paymentMethod === "pix_manual"
      ? "sem_sinal_exigido" : "aguardando_pagamento",
    confirmNow: true };
}

// ---------------------------------------------------- acompanhamento
export const TRACKING_STATUS_LABEL: Record<string, string> = {
  aguardando_sinal: "Aguardando sinal",
  confirmado: "Confirmado",
  em_producao: "Em produção",
  pronto: "Pronto",
  entregue: "Entregue",
  cancelado: "Cancelado",
};

export function trackingStatusLabel(status: string): string {
  return TRACKING_STATUS_LABEL[status] ?? "Em andamento";
}

/** Primeiro nome + inicial, para a tela mínima de acompanhamento. */
export function displayFirstName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "Cliente";
  return parts.length === 1 ? parts[0]
    : `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

/**
 * Endereço mascarado o bastante para reconhecer sem expor o
 * cadastro: rua sem número completo, bairro e cidade.
 */
export function maskDeliveryAddress(snapshot: {
  street?: string | null; number?: string | null;
  district?: string | null; city?: string | null;
  state?: string | null;
} | null | undefined): string | null {
  if (!snapshot) return null;
  const parts: string[] = [];
  if (snapshot.street)
    parts.push(snapshot.number
      ? `${snapshot.street}, nº •••` : snapshot.street);
  if (snapshot.district) parts.push(snapshot.district);
  if (snapshot.city)
    parts.push(snapshot.state
      ? `${snapshot.city}/${snapshot.state}` : snapshot.city);
  return parts.length ? parts.join(" · ") : null;
}

// ------------------------------------- pagamento manual (etapa 3)
export const STOREFRONT_PAYMENT_STATES = [
  "aguardando_pagamento", "comprovante_enviado", "em_verificacao",
  "confirmado_manual", "sem_sinal_exigido", "expirado", "cancelado",
] as const;
export type StorefrontPaymentState =
  (typeof STOREFRONT_PAYMENT_STATES)[number];

export const PAYMENT_STATE_LABEL: Record<string, string> = {
  aguardando_pagamento: "Aguardando pagamento do sinal",
  comprovante_enviado: "Comprovante enviado — aguardando a loja conferir",
  em_verificacao: "Pagamento declarado — aguardando a loja conferir",
  confirmado_manual: "Sinal confirmado pela loja",
  sem_sinal_exigido: "Sem sinal exigido",
  expirado: "Prazo do sinal vencido — pedido cancelado",
  cancelado: "Pedido cancelado",
};
export function paymentStateLabel(state: string): string {
  return PAYMENT_STATE_LABEL[state] ?? "Em andamento";
}

/** Limites básicos por pedido (anti-abuso completo: etapa 4). */
export const MAX_PAYMENT_DECLARATIONS = 5;
export const MAX_PROOF_UPLOADS = 5;
/** Piso de prazo devolvido quando a loja recusa o comprovante. */
export const PROOF_REJECTION_MIN_GRACE_MINUTES = 30;

export interface ManualPaymentFacts {
  paymentMethod: string;
  paymentState: string;
  orderStatus: string;
  depositCents: number;
  deadlineAt: Date | null;
  proofSubmittedAt: Date | null;
  now: Date;
}

/** Pix só existe para sinal pendente dentro do prazo (ou pausado). */
export function pixVisibleForOrder(f: ManualPaymentFacts): boolean {
  // Sinal pendente paga via Pix mesmo quando o SALDO é na
  // retirada/entrega (plano §3.4.2); sem sinal, não há Pix.
  return f.depositCents > 0
    && f.orderStatus === "aguardando_sinal"
    && ["aguardando_pagamento", "em_verificacao"]
      .includes(f.paymentState)
    && (f.deadlineAt === null
      || f.deadlineAt.getTime() > f.now.getTime());
}

export function canDeclareOrUploadProof(
  f: ManualPaymentFacts,
): boolean {
  return f.orderStatus === "aguardando_sinal"
    && f.depositCents > 0
    && ["aguardando_pagamento", "em_verificacao",
      "comprovante_enviado"].includes(f.paymentState)
    && (f.deadlineAt === null
      || f.deadlineAt.getTime() > f.now.getTime()
      // Comprovante já dentro do prazo pode ser trocado enquanto
      // a loja não decide (a expiração está pausada).
      || (f.paymentState === "comprovante_enviado"
        && f.proofSubmittedAt !== null
        && f.deadlineAt !== null
        && f.proofSubmittedAt.getTime()
          <= f.deadlineAt.getTime()));
}

/**
 * Expiração do sinal (plano §3.4.3): vencido sem pagamento
 * registrado cancela. Comprovante enviado DENTRO do prazo pausa
 * até a equipe decidir; declaração "já paguei" sem comprovante
 * NÃO pausa (senão qualquer clique travaria estoque/janela).
 */
export function depositExpired(f: ManualPaymentFacts): boolean {
  if (f.orderStatus !== "aguardando_sinal" || f.depositCents <= 0
      || !f.deadlineAt
      || f.deadlineAt.getTime() > f.now.getTime())
    return false;
  if (f.paymentState === "comprovante_enviado"
      && f.proofSubmittedAt
      && f.proofSubmittedAt.getTime() <= f.deadlineAt.getTime())
    return false;
  return ["aguardando_pagamento", "em_verificacao",
    "comprovante_enviado"].includes(f.paymentState);
}

/**
 * Recusa do comprovante devolve o prazo RESTANTE que existia
 * quando o comprovante foi enviado (deadline − envio), com piso
 * de 30 minutos a partir da recusa para o cliente conseguir
 * pagar de novo; a equipe também pode cancelar na recusa, com
 * motivo (regra explícita da etapa 3).
 */
export function proofRejectionDeadline(input: {
  deadlineAt: Date | null;
  proofSubmittedAt: Date | null;
  now: Date;
}): Date {
  const remainingMs = input.deadlineAt && input.proofSubmittedAt
    ? Math.max(0, input.deadlineAt.getTime()
        - input.proofSubmittedAt.getTime())
    : 0;
  const graceMs = PROOF_REJECTION_MIN_GRACE_MINUTES * 60_000;
  return new Date(input.now.getTime()
    + Math.max(remainingMs, graceMs));
}

/** Cliente cancela pelo token só antes da confirmação. */
export function canCustomerCancel(orderStatus: string): boolean {
  return orderStatus === "aguardando_sinal";
}

// ------------------------------------------- gateway (não configurado)
/**
 * Interface do provedor de pagamento online (plano §3.4.5).
 * Nesta fase NÃO há gateway: toda operação responde
 * "não configurado" e nenhum estado de pagamento online é
 * simulado. A camada comercial pluga um provedor real aqui.
 */
export interface PaymentGatewayCharge {
  chargeId: string;
  status: string;
}
export type PaymentGatewayResult<T> =
  | { configured: false; code: "gateway_nao_configurado";
      message: string }
  | { configured: true; value: T };
export interface PaymentGatewayProvider {
  readonly configured: boolean;
  createCharge(input: {
    companyId: string; salesOrderId: string; amountCents: number;
    method: string; idempotencyKey: string;
  }): Promise<PaymentGatewayResult<PaymentGatewayCharge>>;
  getCharge(chargeId: string):
    Promise<PaymentGatewayResult<PaymentGatewayCharge>>;
  validateWebhook(input: {
    headers: Record<string, string>; body: string;
  }): Promise<PaymentGatewayResult<{ eventType: string }>>;
}
const gatewayNotConfigured = <T,>(): PaymentGatewayResult<T> => ({
  configured: false, code: "gateway_nao_configurado",
  message: "Pagamento online não está configurado. "
    + "Use Pix manual ou pague na retirada/entrega.",
});
export const notConfiguredPaymentGateway: PaymentGatewayProvider = {
  configured: false,
  async createCharge() { return gatewayNotConfigured(); },
  async getCharge() { return gatewayNotConfigured(); },
  async validateWebhook() { return gatewayNotConfigured(); },
};
export function paymentGatewayStatus(
  provider: PaymentGatewayProvider = notConfiguredPaymentGateway,
) {
  return provider.configured
    ? { configured: true as const }
    : { configured: false as const,
        code: "gateway_nao_configurado" as const,
        message: "Pagamento online não configurado nesta fase; "
          + "nenhum pagamento online é simulado." };
}

// ------------------------------------------------ compartilhamento
/**
 * Mensagem pronta de compartilhamento montada no servidor com
 * nome, preço vigente e link (plano §3.5.2). Quem envia é a
 * pessoa: WhatsApp ganha link de compartilhamento; Instagram não
 * tem envio web — a mensagem é para copiar e colar.
 */
export function buildShareMessage(input: {
  storeName: string;
  productTitle?: string | null;
  priceLabel?: string | null;
  url: string;
}): { text: string; whatsappUrl: string; instagramText: string } {
  const lines = input.productTitle
    ? [`Olha este produto da ${input.storeName}:`,
       input.productTitle
         + (input.priceLabel ? ` — ${input.priceLabel}` : ""),
       input.url]
    : [`Conheça a loja ${input.storeName}:`, input.url];
  const text = lines.join("\n");
  return {
    text,
    whatsappUrl: `https://wa.me/?text=${encodeURIComponent(text)}`,
    instagramText: text,
  };
}

// ------------------------------------- avaliações (etapa 4)
export const STOREFRONT_REVIEW_STATUSES = [
  "pendente", "aprovada", "recusada", "oculta",
] as const;
export type StorefrontReviewStatus =
  (typeof STOREFRONT_REVIEW_STATUSES)[number];
export const REVIEW_STATUS_LABEL: Record<string, string> = {
  pendente: "Aguardando moderação",
  aprovada: "Aprovada e visível na loja",
  recusada: "Recusada",
  oculta: "Oculta da loja",
};
export function reviewStatusLabel(status: string): string {
  return REVIEW_STATUS_LABEL[status] ?? "Em moderação";
}

/** Avaliação só de pedido entregue, com avaliações ligadas. */
export function canReviewOrder(input: {
  orderStatus: string; reviewsEnabled: boolean;
  alreadyReviewed: boolean;
}): boolean {
  return input.reviewsEnabled
    && input.orderStatus === "entregue"
    && !input.alreadyReviewed;
}

/**
 * Estado inicial: moderação obrigatória (padrão) entra pendente;
 * sem moderação, aprovada direto — mas só quando owner/admin
 * desligou a moderação na configuração, nunca por padrão.
 */
export function initialReviewStatus(
  moderationRequired: boolean,
): StorefrontReviewStatus {
  return moderationRequired ? "pendente" : "aprovada";
}

/**
 * Média pública: só aprovadas, sempre com a contagem. Sem
 * avaliação aprovada, média é null — a tela não exibe nota
 * inventada nem "5,0" de fachada.
 */
export function reviewAverage(
  ratings: number[],
): { average: number | null; count: number } {
  const valid = ratings.filter(
    (r) => Number.isInteger(r) && r >= 1 && r <= 5);
  if (!valid.length) return { average: null, count: 0 };
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
  return { average: Math.round(avg * 100) / 100,
    count: valid.length };
}

/** "4,5 de 5 · 12 avaliações" — média nunca sem contagem. */
export function reviewSummaryLabel(input: {
  average: number | null; count: number;
}): string | null {
  if (input.average === null || input.count <= 0) return null;
  const avg = input.average.toLocaleString("pt-BR",
    { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${avg} de 5 · ${input.count} `
    + (input.count === 1 ? "avaliação" : "avaliações");
}

// ------------------------------------- anti-abuso (etapa 4)
export const STOREFRONT_RATE_ACTIONS = [
  "cotacao", "checkout", "cupom", "acompanhamento",
  "comprovante", "avaliacao",
] as const;
export type StorefrontRateAction =
  (typeof STOREFRONT_RATE_ACTIONS)[number];
export type StorefrontRateScope = "loja" | "ip" | "contato";

export interface StorefrontRateLimit {
  windowSeconds: number;
  /** Teto por loja na janela (protege a loja inteira). */
  loja: number;
  /** Teto por IP (hash) na janela. */
  ip: number;
  /** Teto por contato (hash), quando o contato é conhecido. */
  contato: number;
}

/**
 * Limites generosos para uso legítimo (família no mesmo Wi-Fi,
 * cliente recalculando o carrinho) e apertados o bastante para
 * varredura de cupom/token e spam de checkout/avaliação.
 * Acompanhamento é leitura do próprio pedido: teto alto por IP,
 * porque o token já é a credencial.
 */
export const STOREFRONT_RATE_LIMITS: Record<
  StorefrontRateAction, StorefrontRateLimit> = {
  cotacao: { windowSeconds: 3600, loja: 1200, ip: 240,
    contato: 120 },
  checkout: { windowSeconds: 3600, loja: 300, ip: 40,
    contato: 15 },
  cupom: { windowSeconds: 3600, loja: 600, ip: 90, contato: 30 },
  acompanhamento: { windowSeconds: 3600, loja: 3000, ip: 600,
    contato: 300 },
  comprovante: { windowSeconds: 3600, loja: 300, ip: 30,
    contato: 15 },
  avaliacao: { windowSeconds: 3600, loja: 300, ip: 20,
    contato: 10 },
};

/** Início da janela fixa que contém `now`. */
export function rateWindowStart(
  now: Date, windowSeconds: number,
): Date {
  const ms = windowSeconds * 1000;
  return new Date(Math.floor(now.getTime() / ms) * ms);
}

/** Mensagem única de limite: não revela escopo nem contagem. */
export const RATE_LIMIT_MESSAGE =
  "Muitas tentativas em pouco tempo. Aguarde alguns minutos "
  + "e tente de novo.";

/**
 * Campo-armadilha (honeypot): humano não vê nem preenche; robô
 * que preenche tudo é recusado com erro genérico, sem dizer o
 * motivo. Ausente/vazio é o caminho legítimo.
 */
export function honeypotTriggered(
  value: string | null | undefined,
): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** Tetos do carrinho/pedido (além dos por produto/variação). */
export const MAX_CART_LINES = 50;
export const MAX_CART_TOTAL_QTY = 1000;
export const MAX_ORDER_TOTAL_CENTS = 50_000_000; // R$ 500.000,00
/** Tamanho máximo do corpo JSON das rotas públicas. */
export const MAX_PUBLIC_JSON_BYTES = 64 * 1024;
