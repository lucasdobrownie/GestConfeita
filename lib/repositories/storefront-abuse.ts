/**
 * Anti-abuso da loja (Fase 9, etapa 4; plano §2.5, §3.5).
 *
 * Limites por loja/IP/contato e por ação (cotação, checkout,
 * cupom, acompanhamento, comprovante, avaliação), em janela fixa,
 * gravados em storefront_rate_events SOMENTE como hash SHA-256
 * com sal do sistema — IP e telefone brutos nunca são gravados.
 * A contagem acontece em transação própria do servidor da loja,
 * ANTES da ação: tentativa que depois falha (token errado,
 * cupom inválido, honeypot) também conta — senão o rollback da
 * ação apagaria a contagem e a enumeração nunca acumularia.
 * Tentativa recusada por limite não cria pedido/cotação/
 * avaliação. Resposta de limite é genérica (não revela escopo,
 * contagem nem se cupom/token existem).
 *
 * Limpeza idempotente: janelas vencidas são apagadas e cotações
 * ativas vencidas viram 'expirada' (histórico preservado, sem
 * apagar a linha). Roda na sincronização existente — leitura da
 * fila interna e rotina de expiração — sem fingir cron externo;
 * na camada comercial vira job agendado do provedor.
 */
import { createHash } from "node:crypto";
import {
  sealStorefrontScope,
  type Database, type StorefrontScope, type Tx,
} from "@/lib/db/client";
import {
  RATE_LIMIT_MESSAGE, STOREFRONT_RATE_LIMITS, rateWindowStart,
  type StorefrontRateAction, type StorefrontRateScope,
} from "@/lib/domain/storefront";
import { ApiError } from "@/lib/validation";

const sha256 = (v: string) =>
  createHash("sha256").update(v).digest("hex");

/** Hash do IP (nunca o IP bruto). Sem IP, balde único da loja. */
export function ipHashOf(ip: string | null | undefined): string {
  return sha256(`gestconfeita-loja-ip:${ip?.trim() || "desconhecido"}`);
}

/** Mesmo hash de contato do resgate de cupom (etapa 2). */
export function contactHashOf(normalizedWhatsapp: string): string {
  return sha256(`gestconfeita-loja-contato:${normalizedWhatsapp}`);
}

export const storeHashOf = (companyId: string) =>
  sha256(`gestconfeita-loja-loja:${companyId}`);

export interface RateLimitOpts {
  now?: Date;
  /** IP do visitante (só o hash é gravado). */
  ip?: string | null;
  /** WhatsApp normalizado, quando a ação conhece o contato. */
  normalizedWhatsapp?: string | null;
  /** Hash de contato já calculado (ex.: token do pedido). */
  contactHash?: string | null;
}

/**
 * Conta a tentativa nos escopos aplicáveis e recusa com 429
 * genérico se algum teto da janela já foi atingido. A contagem
 * da tentativa recusada também fica registrada (ela aconteceu),
 * mas limitada ao teto+1 para a tabela não virar contador
 * infinito de robô.
 */
export async function assertStorefrontRateLimitTx(
  tx: Tx, companyId: string, action: StorefrontRateAction,
  opts: RateLimitOpts = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const limit = STOREFRONT_RATE_LIMITS[action];
  const windowStart = rateWindowStart(now, limit.windowSeconds);
  const subjects: { scope: StorefrontRateScope; hash: string;
    max: number }[] = [
    { scope: "loja", hash: storeHashOf(companyId),
      max: limit.loja },
    { scope: "ip", hash: ipHashOf(opts.ip), max: limit.ip },
  ];
  const contactHash = opts.contactHash
    ?? (opts.normalizedWhatsapp
      ? contactHashOf(opts.normalizedWhatsapp) : null);
  if (contactHash)
    subjects.push({ scope: "contato", hash: contactHash,
      max: limit.contato });

  for (const subject of subjects) {
    const row = (await tx.query(
      `insert into public.storefront_rate_events(
         company_id, action, scope, subject_hash,
         window_start_at, window_seconds, event_count)
       values ($1,$2,$3,$4,$5,$6,1)
       on conflict (company_id, action, scope, subject_hash,
                    window_start_at, window_seconds)
       do update set event_count = least(
           public.storefront_rate_events.event_count + 1, $7),
         updated_at = now()
       returning event_count`,
      [companyId, action, subject.scope, subject.hash,
        windowStart.toISOString(), limit.windowSeconds,
        subject.max + 1])).rows[0] as any;
    if (Number(row.event_count) > subject.max)
      throw new ApiError(429, "limite_tentativas",
        RATE_LIMIT_MESSAGE);
  }
}

/**
 * Limpeza idempotente (empresa ou todas, conforme o chamador):
 * apaga janelas anti-abuso já vencidas (com folga de 1 dia para
 * auditoria operacional) e marca cotações ativas vencidas como
 * expiradas. Rodar duas vezes seguidas não muda nada na segunda.
 */
export async function cleanupStorefrontAbuseTx(
  tx: Tx, now: Date, companyId?: string,
): Promise<{ rateWindowsRemoved: number;
  quotesExpired: number }> {
  const cutoff = new Date(now.getTime() - 24 * 3600_000);
  const removed = (await tx.query(
    `delete from public.storefront_rate_events
     where window_start_at < $1
       and ($2::uuid is null or company_id = $2)
     returning id`,
    [cutoff.toISOString(), companyId ?? null])).rows as any[];
  const expired = (await tx.query(
    `update public.storefront_checkout_quotes
     set status = 'expirada'
     where status = 'ativa' and expires_at <= $1
       and ($2::uuid is null or company_id = $2)
     returning id`,
    [now.toISOString(), companyId ?? null])).rows as any[];
  return { rateWindowsRemoved: removed.length,
    quotesExpired: expired.length };
}

/**
 * Limpeza como servidor da loja, escopada à empresa (Etapa 1:
 * sem contexto de empresa a loja não alcança tabela nenhuma;
 * limpeza multi-empresa é job da camada comercial, não desta
 * transação). Os chamadores internos já passam a própria
 * empresa.
 */
export async function cleanupStorefrontAbuse(
  db: Database, opts: { now?: Date; companyId: string },
) {
  const now = opts.now ?? new Date();
  // Job interno já escopado à empresa conhecida da fila interna
  // (nunca companyId de payload): sela o escopo aqui, sem slug.
  return db.asStorefrontServer(
    sealStorefrontScope(opts.companyId, null), (tx) =>
      cleanupStorefrontAbuseTx(tx, now, opts.companyId));
}

/**
 * Resolve a empresa da loja ligada pelo slug/alias ANTES da
 * transação da loja, pela função pública mínima de resolução
 * (só devolve o id de loja ligada de empresa ativa). Slug
 * desconhecido ou loja desligada devolve null (a ação em si
 * responde o 404 genérico de sempre; sem empresa não há onde
 * contar nem contexto para abrir a transação escopada).
 */
export async function resolveStorefrontScope(
  db: Database, slug: string,
): Promise<StorefrontScope | null> {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)
      || slug.length < 3 || slug.length > 63)
    return null;
  // Resolução de slug é do login mínimo (app_server, 042/F9):
  // anon não tem mais USAGE/EXECUTE no schema app.
  return db.asServer(async (tx) => {
    const row = (await tx.query(
      `select app.storefront_company_id_for_slug($1) as company_id`,
      [slug])).rows[0] as any;
    // Único ponto que sela escopo a partir de slug (2.5).
    return row?.company_id
      ? sealStorefrontScope(row.company_id, slug) : null;
  });
}

/**
 * Conta a tentativa em transação própria (commit mesmo se a ação
 * falhar depois). Sem empresa resolvida, não conta nada.
 */
export async function assertStorefrontRateLimit(
  db: Database, scope: StorefrontScope | null,
  action: StorefrontRateAction, opts: RateLimitOpts = {},
): Promise<void> {
  if (!scope) return;
  await db.asStorefrontServer(scope, (tx) =>
    assertStorefrontRateLimitTx(tx, scope.companyId, action, opts));
}
