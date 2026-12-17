/**
 * Domínio puro de relatórios e indicadores (Fase 8, etapas 1–2;
 * plano fase8 §2, §3.8, §4.1, §4.4).
 *
 * Regras que vivem aqui (a interface só apresenta):
 * - Período é intervalo de datas civis inclusivo (YYYY-MM-DD) no fuso
 *   da empresa, resolvido no servidor; o comparativo é a janela
 *   anterior equivalente decorrida, nunca mês parcial contra mês
 *   completo.
 * - Variação percentual só existe com base anterior positiva. Base
 *   zero ou negativa devolve `percent: null` com nota — percentual
 *   inventado (100%, infinito, sinal invertido) não entra.
 * - Denominador zero devolve `null` (não calculado), nunca 0%
 *   silencioso.
 * - Valores sensíveis (financeiro/lucro/margem/custo/receita
 *   detalhada/rankings monetários) são restritos por padrão a
 *   owner/admin; member vê operação e quantidades, com liberação
 *   comercial/financeira opcional em analytics_settings; viewer vê
 *   só o painel operacional resumido, sem nomes de cliente.
 * - Metas têm catálogo fechado (GOAL_METRICS) com direção, unidade,
 *   período de apuração e sensibilidade; meta de teto
 *   (menor_melhor) mostra distância até o limite, sem percentual
 *   invertido.
 */

export class AnalyticsError extends Error {
  readonly status = 400;
  constructor(public code: string, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- período

export type AnalyticsPeriodKey =
  | "hoje" | "7dias" | "mes" | "mes_anterior" | "personalizado";

export interface AnalyticsPeriod {
  key: AnalyticsPeriodKey;
  label: string;
  /** Data civil inicial inclusiva (YYYY-MM-DD) no fuso da empresa. */
  from: string;
  /** Data civil final inclusiva (YYYY-MM-DD) no fuso da empresa. */
  to: string;
  /** Janela anterior equivalente, ou null se comparação desligada. */
  comparison: { from: string; to: string; label: string } | null;
}

export interface AnalyticsPeriodInput {
  period?: AnalyticsPeriodKey;
  from?: string | null;
  to?: string | null;
  /** Padrão: ligado. `false` desliga o comparativo. */
  compare?: boolean;
}

/** Teto do relatório detalhado (plano §2.1/§4.3). */
export const ANALYTICS_MAX_PERIOD_DAYS = 366;

const DAY_MS = 86_400_000;

function parseDate(value: string, field: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (!m) {
    throw new AnalyticsError("periodo_invalido",
      `${field} deve ser uma data no formato AAAA-MM-DD.`);
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1
    || back.getUTCDate() !== d) {
    throw new AnalyticsError("periodo_invalido",
      `${field} não é uma data válida.`);
  }
  return ms;
}

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-`
    + pad(d.getUTCDate());
}

const addDays = (ms: number, days: number) => ms + days * DAY_MS;

/** Último dia do mês (ano, mês 1–12) como timestamp UTC de meia-noite. */
function monthEndMs(year: number, month: number): number {
  return Date.UTC(year, month, 0);
}

function monthStartMs(year: number, month: number): number {
  return Date.UTC(year, month - 1, 1);
}

/** Mês deslocado de `delta` meses a partir de (ano, mês 1–12). */
function shiftMonth(year: number, month: number, delta: number) {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

/**
 * Resolve o período pedido contra `today` (data civil de hoje no fuso
 * da empresa, YYYY-MM-DD). Sem `period`, o padrão do painel é o mês
 * atual até hoje; `from`/`to` sem `period` significam personalizado.
 *
 * Comparativo equivalente (plano §2.2):
 * - hoje → ontem;
 * - 7dias → os 7 dias anteriores;
 * - mes (1º até hoje) → mês anterior do dia 1 até o mesmo dia,
 *   limitado ao fim daquele mês (31/03 compara com fevereiro inteiro);
 * - mes_anterior (mês completo) → mês anterior a ele, completo;
 * - personalizado → período imediatamente anterior de mesma duração.
 */
export function resolveAnalyticsPeriod(
  input: AnalyticsPeriodInput, today: string,
): AnalyticsPeriod {
  const todayMs = parseDate(today, "hoje");
  const key: AnalyticsPeriodKey = input.period
    ?? ((input.from || input.to) ? "personalizado" : "mes");
  const compare = input.compare !== false;
  const todayDate = new Date(todayMs);
  const year = todayDate.getUTCFullYear();
  const month = todayDate.getUTCMonth() + 1;
  const day = todayDate.getUTCDate();

  let fromMs: number;
  let toMs: number;
  let label: string;
  let compFromMs = 0;
  let compToMs = 0;
  let compLabel = "";

  switch (key) {
    case "hoje":
      fromMs = toMs = todayMs;
      label = "Hoje";
      compFromMs = compToMs = addDays(todayMs, -1);
      compLabel = "Ontem";
      break;
    case "7dias":
      toMs = todayMs;
      fromMs = addDays(todayMs, -6);
      label = "Últimos 7 dias";
      compToMs = addDays(fromMs, -1);
      compFromMs = addDays(compToMs, -6);
      compLabel = "7 dias anteriores";
      break;
    case "mes": {
      fromMs = monthStartMs(year, month);
      toMs = todayMs;
      label = "Mês atual";
      const prev = shiftMonth(year, month, -1);
      compFromMs = monthStartMs(prev.year, prev.month);
      const prevEnd = monthEndMs(prev.year, prev.month);
      compToMs = Math.min(
        Date.UTC(prev.year, prev.month - 1, day), prevEnd);
      compLabel = "Mês anterior até o mesmo dia";
      break;
    }
    case "mes_anterior": {
      const prev = shiftMonth(year, month, -1);
      fromMs = monthStartMs(prev.year, prev.month);
      toMs = monthEndMs(prev.year, prev.month);
      label = "Mês anterior";
      const before = shiftMonth(year, month, -2);
      compFromMs = monthStartMs(before.year, before.month);
      compToMs = monthEndMs(before.year, before.month);
      compLabel = "Mês anterior ao anterior";
      break;
    }
    case "personalizado": {
      if (!input.from || !input.to) {
        throw new AnalyticsError("periodo_invalido",
          "Período personalizado exige data inicial e final.");
      }
      fromMs = parseDate(input.from, "data inicial");
      toMs = parseDate(input.to, "data final");
      if (fromMs > toMs) {
        throw new AnalyticsError("periodo_invalido",
          "Data inicial não pode ser depois da data final.");
      }
      if (toMs > todayMs) {
        throw new AnalyticsError("periodo_invalido",
          "Período não pode terminar no futuro.");
      }
      label = "Personalizado";
      const durationDays = Math.round((toMs - fromMs) / DAY_MS) + 1;
      compToMs = addDays(fromMs, -1);
      compFromMs = addDays(compToMs, -(durationDays - 1));
      compLabel = "Período anterior de mesma duração";
      break;
    }
    default:
      throw new AnalyticsError("periodo_invalido",
        `Período desconhecido: ${String(key)}.`);
  }

  const days = Math.round((toMs - fromMs) / DAY_MS) + 1;
  if (days > ANALYTICS_MAX_PERIOD_DAYS) {
    throw new AnalyticsError("periodo_muito_longo",
      `Período de no máximo ${ANALYTICS_MAX_PERIOD_DAYS} dias `
      + "para relatório detalhado.");
  }

  return {
    key,
    label,
    from: fmtDate(fromMs),
    to: fmtDate(toMs),
    comparison: compare
      ? { from: fmtDate(compFromMs), to: fmtDate(compToMs),
          label: compLabel }
      : null,
  };
}

// ------------------------------------------------------- variação e razão

export interface Variation {
  /** Diferença absoluta (atual − anterior), sempre presente. */
  delta: number;
  /**
   * Variação em pontos percentuais (12.5 = +12,5%), só com base
   * anterior positiva; caso contrário null com nota explicando.
   */
  percent: number | null;
  note: string | null;
}

function requireFinite(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AnalyticsError("valor_invalido",
      `${field} deve ser um número finito.`);
  }
  return value;
}

/** Variação honesta entre período atual e comparativo (plano §2.2). */
export function variation(current: number, previous: number): Variation {
  requireFinite(current, "valor atual");
  requireFinite(previous, "valor anterior");
  const delta = current - previous;
  if (previous === 0 && current === 0) {
    return { delta: 0, percent: null,
      note: "sem movimento nos dois períodos" };
  }
  if (previous === 0) {
    return { delta, percent: null,
      note: current > 0
        ? "novo no período, sem base no período anterior"
        : "sem base no período anterior" };
  }
  if (previous < 0) {
    return { delta, percent: null, note: "base anterior negativa" };
  }
  return { delta, percent: (delta / previous) * 100, note: null };
}

/**
 * Razão como fração (0.25 = 25%). Denominador zero devolve null
 * (não calculado), nunca 0 silencioso (plano §2.3).
 */
export function ratio(
  numerator: number, denominator: number,
): number | null {
  requireFinite(numerator, "numerador");
  requireFinite(denominator, "denominador");
  if (denominator === 0) return null;
  return numerator / denominator;
}

// ------------------------------------------------------------ permissões

export type AnalyticsRole = "owner" | "admin" | "member" | "viewer";

export interface AnalyticsSettings {
  /** Janela de recorrência de cliente, em dias (padrão 90). */
  recurrenceWindowDays: number;
  /** Sem compra há mais de X dias = inativo (padrão 90). */
  inactivityWindowDays: number;
  /** Sem saída relevante há X dias = item parado (padrão 90). */
  staleStockWindowDays: number;
  /** Antecedência do alerta de aniversário, em dias (padrão 30). */
  birthdayNoticeDays: number;
  /** Libera faturamento/ticket/receita para member (padrão não). */
  memberCommercial: boolean;
  /** Libera caixa/lucro/margem/custo para member (padrão não). */
  memberFinancial: boolean;
  /** Viewer vê o painel operacional resumido (padrão sim). */
  viewerOperational: boolean;
}

export const DEFAULT_ANALYTICS_SETTINGS: AnalyticsSettings = {
  recurrenceWindowDays: 90,
  inactivityWindowDays: 90,
  staleStockWindowDays: 90,
  birthdayNoticeDays: 30,
  memberCommercial: false,
  memberFinancial: false,
  viewerOperational: true,
};

/** Erro de validação das configurações, ou null se válidas. */
export function validateAnalyticsSettings(
  settings: AnalyticsSettings,
): string | null {
  const windows: [keyof AnalyticsSettings, string][] = [
    ["recurrenceWindowDays", "janela de recorrência"],
    ["inactivityWindowDays", "janela de inatividade"],
    ["staleStockWindowDays", "janela de item parado"],
  ];
  for (const [field, label] of windows) {
    const value = settings[field];
    if (!Number.isInteger(value) || (value as number) < 1
      || (value as number) > 730) {
      return `A ${label} deve ser um número inteiro de dias `
        + "entre 1 e 730.";
    }
  }
  if (!Number.isInteger(settings.birthdayNoticeDays)
    || settings.birthdayNoticeDays < 0
    || settings.birthdayNoticeDays > 365) {
    return "A antecedência de aniversário deve ser um número "
      + "inteiro de dias entre 0 e 365.";
  }
  for (const field of ["memberCommercial", "memberFinancial",
    "viewerOperational"] as const) {
    if (typeof settings[field] !== "boolean") {
      return "As liberações de leitura devem ser sim ou não.";
    }
  }
  return null;
}

export interface AnalyticsPermissions {
  /** Filas, status e quantidades operacionais. */
  operational: boolean;
  /** Faturamento, ticket e receita por produto/categoria/cliente. */
  commercial: boolean;
  /** Caixa, contas, lucro, margem, custo e gasto por fornecedor. */
  financial: boolean;
  /** Nome de cliente em listas/rankings (nunca documento/contato). */
  customerNames: boolean;
  /** Configurar metas, limiares e liberações de leitura. */
  canConfigure: boolean;
}

/**
 * Matriz de permissão de leitura (plano §4.4, decisão do usuário):
 * owner/admin veem tudo e configuram; member vê operação,
 * quantidades e nomes de cliente, com comercial/financeiro só se
 * liberado nas configurações; viewer vê só o operacional resumido
 * (se habilitado), sem valores sensíveis e sem nomes. Papel
 * desconhecido não vê nada (fecha por padrão).
 */
export function analyticsPermissions(
  role: string,
  settings?: Partial<AnalyticsSettings> | null,
): AnalyticsPermissions {
  const memberCommercial = settings?.memberCommercial
    ?? DEFAULT_ANALYTICS_SETTINGS.memberCommercial;
  const memberFinancial = settings?.memberFinancial
    ?? DEFAULT_ANALYTICS_SETTINGS.memberFinancial;
  const viewerOperational = settings?.viewerOperational
    ?? DEFAULT_ANALYTICS_SETTINGS.viewerOperational;
  switch (role) {
    case "owner":
    case "admin":
      return { operational: true, commercial: true, financial: true,
        customerNames: true, canConfigure: true };
    case "member":
      return { operational: true, commercial: memberCommercial,
        financial: memberFinancial, customerNames: true,
        canConfigure: false };
    case "viewer":
      return { operational: viewerOperational, commercial: false,
        financial: false, customerNames: false, canConfigure: false };
    default:
      return { operational: false, commercial: false, financial: false,
        customerNames: false, canConfigure: false };
  }
}

// ------------------------------------------------------------------ metas

export type GoalMetricKey =
  | "faturamento_mensal"
  | "encomendas_entregues_mes"
  | "ticket_medio_mensal"
  | "margem_contribuicao_pct"
  | "lucro_mensal"
  | "perda_producao_pct_max"
  | "rupturas_max"
  | "caixa_minimo"
  | "clientes_recorrentes_90d";

export type GoalDirection = "maior_melhor" | "menor_melhor";
export type GoalPeriodKind = "mensal" | "janela_movel";
/** Bloco de permissão que enxerga a meta e o realizado dela. */
export type GoalSensitivity = "operational" | "commercial" | "financial";

export interface GoalMetricDefinition {
  key: GoalMetricKey;
  label: string;
  direction: GoalDirection;
  /** Unidade do alvo/realizado: reais, percentual, contagem... */
  unit: "reais" | "percentual" | "encomendas" | "ocorrencias"
    | "clientes";
  periodKinds: GoalPeriodKind[];
  sensitivity: GoalSensitivity;
  /** Alvo precisa ser inteiro (contagens). */
  integer: boolean;
  /** Alvo zero é aceito (ex.: teto de perda zero, caixa mínimo zero). */
  allowZeroTarget: boolean;
  /** Teto do alvo quando a unidade é percentual. */
  maxTarget: number | null;
}

/** Catálogo fechado de metas (plano §3.8/§4.1), sem valor padrão. */
export const GOAL_METRICS: Record<GoalMetricKey, GoalMetricDefinition> = {
  faturamento_mensal: {
    key: "faturamento_mensal", label: "Faturamento entregue mensal",
    direction: "maior_melhor", unit: "reais",
    periodKinds: ["mensal"], sensitivity: "commercial",
    integer: false, allowZeroTarget: false, maxTarget: null,
  },
  encomendas_entregues_mes: {
    key: "encomendas_entregues_mes",
    label: "Encomendas entregues no mês",
    direction: "maior_melhor", unit: "encomendas",
    periodKinds: ["mensal"], sensitivity: "operational",
    integer: true, allowZeroTarget: false, maxTarget: null,
  },
  ticket_medio_mensal: {
    key: "ticket_medio_mensal", label: "Ticket médio entregue mensal",
    direction: "maior_melhor", unit: "reais",
    periodKinds: ["mensal"], sensitivity: "commercial",
    integer: false, allowZeroTarget: false, maxTarget: null,
  },
  margem_contribuicao_pct: {
    key: "margem_contribuicao_pct",
    label: "Margem de contribuição mensal",
    direction: "maior_melhor", unit: "percentual",
    periodKinds: ["mensal"], sensitivity: "financial",
    integer: false, allowZeroTarget: false, maxTarget: 100,
  },
  lucro_mensal: {
    key: "lucro_mensal", label: "Lucro mensal",
    direction: "maior_melhor", unit: "reais",
    periodKinds: ["mensal"], sensitivity: "financial",
    integer: false, allowZeroTarget: true, maxTarget: null,
  },
  perda_producao_pct_max: {
    key: "perda_producao_pct_max",
    label: "Perda de produção máxima",
    direction: "menor_melhor", unit: "percentual",
    periodKinds: ["mensal"], sensitivity: "operational",
    integer: false, allowZeroTarget: true, maxTarget: 100,
  },
  rupturas_max: {
    key: "rupturas_max", label: "Rupturas máximas",
    direction: "menor_melhor", unit: "ocorrencias",
    periodKinds: ["janela_movel"], sensitivity: "operational",
    integer: true, allowZeroTarget: true, maxTarget: null,
  },
  caixa_minimo: {
    key: "caixa_minimo", label: "Saldo mínimo de caixa",
    direction: "maior_melhor", unit: "reais",
    periodKinds: ["janela_movel"], sensitivity: "financial",
    integer: false, allowZeroTarget: true, maxTarget: null,
  },
  clientes_recorrentes_90d: {
    key: "clientes_recorrentes_90d",
    label: "Clientes recorrentes na janela",
    direction: "maior_melhor", unit: "clientes",
    periodKinds: ["janela_movel"], sensitivity: "operational",
    integer: true, allowZeroTarget: false, maxTarget: null,
  },
};

export const GOAL_METRIC_KEYS = Object.keys(GOAL_METRICS) as GoalMetricKey[];

export function isGoalMetricKey(value: unknown): value is GoalMetricKey {
  return typeof value === "string" && value in GOAL_METRICS;
}

export function goalMetricDefinition(
  metric: GoalMetricKey | string,
): GoalMetricDefinition {
  if (!isGoalMetricKey(metric)) {
    throw new AnalyticsError("meta_metrica_invalida",
      `Métrica de meta desconhecida: ${String(metric)}.`);
  }
  return GOAL_METRICS[metric];
}

/** Erro de validação do alvo da meta, ou null se válido. */
export function validateGoalTarget(
  metric: GoalMetricKey | string, target: number,
): string | null {
  const def = goalMetricDefinition(metric);
  if (typeof target !== "number" || !Number.isFinite(target)) {
    return "O valor-alvo da meta deve ser um número.";
  }
  if (def.integer && !Number.isInteger(target)) {
    return `O alvo de “${def.label}” deve ser um número inteiro.`;
  }
  if (target < 0 || (target === 0 && !def.allowZeroTarget)) {
    return def.allowZeroTarget
      ? `O alvo de “${def.label}” não pode ser negativo.`
      : `O alvo de “${def.label}” deve ser maior que zero.`;
  }
  if (def.maxTarget !== null && target > def.maxTarget) {
    return `O alvo de “${def.label}” deve ser de no máximo `
      + `${def.maxTarget}%.`;
  }
  return null;
}

export type GoalState =
  | "sem_meta" | "sem_base" | "abaixo_do_ritmo" | "no_ritmo"
  | "atingida" | "acima_do_limite";

export interface GoalProgress {
  /**
   * Fração do alvo (0.5 = 50%). Em meta maior_melhor é o quanto já
   * foi atingido (pode passar de 1); em meta de teto é o quanto do
   * limite já foi consumido. Null sem meta, sem realizado ou com
   * alvo zero (sem base para percentual).
   */
  progress: number | null;
  state: GoalState;
  /**
   * Referência linear de ritmo: alvo × fração decorrida do período
   * (meta de teto: o próprio limite, que vale o período inteiro).
   * É referência, não previsão. Null sem meta.
   */
  paceTarget: number | null;
  /**
   * Distância até o alvo/limite (alvo − realizado): positivo falta
   * (ou sobra folga, no teto); negativo passou. Null sem meta ou
   * sem realizado.
   */
  remaining: number | null;
}

/**
 * Progresso de uma meta (plano §3.8). `target` null = sem meta;
 * `actual` null = realizado não calculado (dado incompleto), nunca
 * tratado como zero. `elapsedFraction` é a fração decorrida do
 * período de apuração (0–1, limitada ao intervalo).
 */
export function goalProgress(
  metric: GoalMetricKey | string,
  target: number | null,
  actual: number | null,
  elapsedFraction: number,
): GoalProgress {
  const def = goalMetricDefinition(metric);
  requireFinite(elapsedFraction, "fração decorrida");
  const elapsed = Math.min(1, Math.max(0, elapsedFraction));
  if (target === null || target === undefined) {
    return { progress: null, state: "sem_meta", paceTarget: null,
      remaining: null };
  }
  const targetError = validateGoalTarget(def.key, target);
  if (targetError) {
    throw new AnalyticsError("meta_alvo_invalido", targetError);
  }
  const paceTarget = def.direction === "menor_melhor"
    ? target
    : target * elapsed;
  if (actual === null || actual === undefined) {
    return { progress: null, state: "sem_base", paceTarget,
      remaining: null };
  }
  requireFinite(actual, "realizado");
  const progress = target > 0 ? actual / target : null;
  const remaining = target - actual;
  let state: GoalState;
  if (def.direction === "menor_melhor") {
    state = actual > target
      ? "acima_do_limite"
      : elapsed >= 1 ? "atingida" : "no_ritmo";
  } else if (actual >= target) {
    state = "atingida";
  } else {
    state = actual >= paceTarget ? "no_ritmo" : "abaixo_do_ritmo";
  }
  return { progress, state, paceTarget, remaining };
}
