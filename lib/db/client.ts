import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { applyMatrix } from "@/lib/repositories/permissions";
import { validateAuthConfig } from "@/lib/auth/config";
import { validateStorageConfig } from "@/lib/storage/config";

export const DEV_COMPANY_ID = "11111111-1111-4111-8111-111111111111";
export const DEV_USER_ID = "22222222-2222-4222-8222-222222222222";

/**
 * Etapa 2, subetapa 2.3 — adaptador PostgreSQL atrás da trava.
 *
 * Interface única `Db`/`Tx` com dois adaptadores (plano §2.1):
 *  - `PgliteDatabase` (exportado também como `Database`):
 *    EXCLUSIVO de development/test explícitos, com migrations e
 *    seed no boot — comportamento de desenvolvimento preservado.
 *  - `PgDatabase`: PostgreSQL real via `pg` + Pool, para
 *    Preview/Production. NÃO aplica migration nem seed (quem
 *    migra é scripts/migrate.mjs, subetapa 2.2). Desde a 2.6 é
 *    servido por `getDb()` em preview/production SOMENTE com
 *    Auth real configurado (validateAuthConfig) — sem isso, ou
 *    sem DATABASE_URL válida, recusa explícita sem fallback.
 *
 * Modo explícito por ambiente (A15): GESTCONFEITA_ENV=
 * development|test|preview|production. Sem ele, só
 * NODE_ENV=development|test explícitos resolvem (PGlite);
 * qualquer outro estado falha fechado. Preview/Production
 * validam a configuração do adaptador real (fail-closed A16:
 * sem DATABASE_URL, URL inválida, sem TLS fora de localhost,
 * usuário privilegiado, pool fora da faixa ou variável de
 * desenvolvimento presente = erro explícito). Nunca há
 * fallback para PGlite, seed ou identidade de desenvolvimento.
 *
 * Decisão arquitetural vigente (Etapa 1): banco acessado
 * SOMENTE pelo servidor, schema `app` fora da Data API; os
 * GUCs app.* são contexto interno do servidor, NÃO
 * autenticação (identidade por claims é a subetapa 2.5).
 * Contexto sempre transaction-local (set_config(..., true) +
 * SET LOCAL ROLE, A5), advisory lock só transacional (A6),
 * sem prepared statements nomeados (A4), sem LISTEN/NOTIFY
 * (A7), READ COMMITTED (A11) e retry quase nunca (A12: só
 * antes do BEGIN, uma vez, em falha de conexão).
 */

export type DbMode = "development" | "test" | "preview" | "production";
const DB_MODES: DbMode[] = ["development", "test", "preview", "production"];

const PGLITE_GUARD =
  "o PGlite é exclusivo de desenvolvimento/testes";

export function resolveDbMode(env: NodeJS.ProcessEnv = process.env): DbMode {
  const declared = env.GESTCONFEITA_ENV;
  if (declared !== undefined && declared !== "") {
    if ((DB_MODES as string[]).includes(declared)) return declared as DbMode;
    throw new Error(
      `GestConfeita: GESTCONFEITA_ENV=${declared} desconhecido — ` +
      `valores aceitos: ${DB_MODES.join("|")}. Sem fallback.`,
    );
  }
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv === "development" || nodeEnv === "test") return nodeEnv;
  throw new Error(
    `GestConfeita: NODE_ENV=${nodeEnv || "(ausente/vazio)"} proibido sem ` +
    `GESTCONFEITA_ENV explícito — ${PGLITE_GUARD} e ` +
    "AUTH_PROVIDER=supabase ou DATABASE_URL, sozinhos, não são prova " +
    "de conexão nem liberam produção; sem fallback para o banco de " +
    "desenvolvimento.",
  );
}

/** Usuários de conexão proibidos para a aplicação (A16/A17). */
const FORBIDDEN_DB_USERS = new Set([
  "postgres", "service_role", "supabase_admin", "authenticator",
]);

// CA pública do Supabase (prod-ca-2021.crt, válida até 2031).
// DATABASE_CA_CERT sobrescreve.
const SUPABASE_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----`;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export interface PgDbConfig {
  connectionString: string;
  /** ssl do node-pg; false só em localhost (descartável local). */
  ssl: false | { rejectUnauthorized: true; ca?: string };
  poolMax: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  /** Head mínimo de migrations esperado (gestconfeita.schema_migrations). */
  expectedMigrationHead: number;
}

/**
 * Head de migrations que o adaptador exige antes de servir
 * qualquer transação (A16). Atualizar a cada migration nova
 * que a aplicação passar a depender.
 */
// 2.7: views operacionais mascaradas (045) + loja mínima
// complementar (046); o código lê pelas views/definer.
// 2.8: definer/reserva/auditoria/cupom (047) + contadores
// internalizados por trigger (048).
// 2.9: FORCE RLS seletivo com policies de dono (049).
// 3.3: metadados de arquivo (050) + buckets/políticas (051).
// 3.4: registro de upload via quarentena (052).
// 3.5: auditoria de download + vitrine anon estreita (053).
export const EXPECTED_MIGRATION_HEAD = 53;

export function validatePgConfig(env: NodeJS.ProcessEnv = process.env): PgDbConfig {
  for (const key of ["DEV_USER_ID", "DEV_COMPANY_ID", "GESTCONFEITA_SEED_DEV"]) {
    if (env[key] !== undefined && env[key] !== "") {
      throw new Error(
        `GestConfeita: ${key} presente em preview/production — variável ` +
        "de desenvolvimento não é ignorada, é recusada (sem identidade " +
        "dev nem seed fora de development/test).",
      );
    }
  }
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "GestConfeita: DATABASE_URL ausente em preview/production — " +
      "sem fallback para PGlite.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("GestConfeita: DATABASE_URL inválida (não é uma URL).");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `GestConfeita: DATABASE_URL com protocolo ${parsed.protocol} — ` +
      "esperado postgres:// ou postgresql://.",
    );
  }
  const user = decodeURIComponent(parsed.username || "");
  // Supavisor usa usuario.<project-ref>; o papel é o prefixo.
  const role = user.split(".")[0];
  const postgresLogin = role === "postgres" && env.GESTCONFEITA_DB_LOGIN_POSTGRES === "1";
  if (!role || (FORBIDDEN_DB_USERS.has(role) && !postgresLogin)) {
    throw new Error(
      `GestConfeita: DATABASE_URL com usuário privilegiado/ausente ` +
      `(${role || "(vazio)"}) — a aplicação conecta como papel mínimo ` +
      "(migration 042), nunca postgres/service_role.",
    );
  }
  const host = parsed.hostname;
  const sslmode = parsed.searchParams.get("sslmode");
  let ssl: PgDbConfig["ssl"];
  if (LOCAL_HOSTS.has(host)) {
    ssl = false;
  } else if (sslmode === "require" || sslmode === "verify-ca" || sslmode === "verify-full") {
    // TLS com verificação (A8): rejectUnauthorized nunca false.
    // DATABASE_CA_CERT (PEM) permite pinar a CA do provedor.
    ssl = { rejectUnauthorized: true, ca: env.DATABASE_CA_CERT || SUPABASE_ROOT_CA };
  } else {
    throw new Error(
      "GestConfeita: DATABASE_URL remota sem TLS verificado — " +
      "exige sslmode=require|verify-ca|verify-full fora de localhost.",
    );
  }
  let poolMax = 3;
  if (env.GESTCONFEITA_DB_POOL_MAX !== undefined && env.GESTCONFEITA_DB_POOL_MAX !== "") {
    poolMax = Number(env.GESTCONFEITA_DB_POOL_MAX);
    if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 5) {
      throw new Error(
        "GestConfeita: GESTCONFEITA_DB_POOL_MAX fora da faixa 1–5 " +
        `(recebido: ${env.GESTCONFEITA_DB_POOL_MAX}).`,
      );
    }
  }
  return {
    // sslmode na URI vence a opção ssl do pg e descarta a CA:
    // removido aqui, TLS verificado vem de ssl:{ca} abaixo.
    connectionString: (() => { const u = new URL(url); u.searchParams.delete("sslmode"); return u.toString(); })(),
    ssl,
    poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    expectedMigrationHead: EXPECTED_MIGRATION_HEAD,
  };
}

// Subetapa 2.6: o gate de Auth fechou — preview/production
// servem pelo adaptador pg SOMENTE com DATABASE_URL válida
// (papel mínimo, TLS) E Auth real configurado. Faltando
// qualquer peça, a recusa continua explícita e sem fallback
// para PGlite, seed ou identidade de desenvolvimento.

/**
 * Trava de ambiente: chamada no construtor do PGlite, em toda
 * chamada de getDb() e na inicialização do servidor
 * (instrumentation, sem rede — A14). Nunca no import do módulo:
 * `next build` roda com NODE_ENV=production sem instanciar o
 * banco (rotas force-dynamic) e continua passando.
 */
export function assertEnvironmentAllowed(env: NodeJS.ProcessEnv = process.env) {
  const mode = resolveDbMode(env);
  if (mode === "development" || mode === "test") {
    // PGlite exige NODE_ENV explícito correspondente, mesmo com
    // GESTCONFEITA_ENV declarado (trava da Etapa 1 preservada).
    if (env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
      throw new Error(
        `GestConfeita: modo ${mode} com NODE_ENV=` +
        `${env.NODE_ENV || "(ausente/vazio)"} — ${PGLITE_GUARD} e ` +
        "exige NODE_ENV=development|test explícito. Sem fallback.",
      );
    }
    validateStorageConfig(env);
    return;
  }
  // preview/production: banco real + Auth real + Storage real
  // configurado (Etapa 3.1), fail-closed.
  validatePgConfig(env);
  const auth = validateAuthConfig(env);
  if (auth.kind !== "supabase") {
    throw new Error(
      `GestConfeita: modo ${mode} sem Auth real configurado — ` +
      "sem fallback para identidade de desenvolvimento.");
  }
  validateStorageConfig(env);
}

export type QueryResult<T = Record<string, unknown>> = { rows: T[] };
export interface Tx { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>; }

/** Perfis de timeout por transação (A10), teto no adaptador. */
export type TxProfile = "interativo" | "relatorio" | "lote";
export const TX_PROFILES: Record<TxProfile, {
  statementTimeoutMs: number; lockTimeoutMs: number; idleInTxTimeoutMs: number;
}> = {
  interativo: { statementTimeoutMs: 5_000, lockTimeoutMs: 2_000, idleInTxTimeoutMs: 10_000 },
  relatorio: { statementTimeoutMs: 30_000, lockTimeoutMs: 5_000, idleInTxTimeoutMs: 30_000 },
  lote: { statementTimeoutMs: 120_000, lockTimeoutMs: 10_000, idleInTxTimeoutMs: 60_000 },
};
export interface TxOptions { profile?: TxProfile; }

export class GestconfeitaDbError extends Error {
  readonly code: string;
  readonly sqlstate?: string;
  constructor(code: string, message: string, sqlstate?: string) {
    super(message);
    this.name = "GestconfeitaDbError";
    this.code = code;
    this.sqlstate = sqlstate;
  }
}

/**
 * Contrato de shapes (A13): numeric/int8 como string,
 * timestamptz/date como Date, jsonb objeto, arrays JS, null.
 * O PGlite devolve int8 como bigint; normalizamos nos dois
 * adaptadores para o JSON da API não mudar com o driver.
 * Parâmetros: undefined → null (o pg rejeita undefined),
 * bigint → string.
 */
function normalizeValue(v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}
function normalizeRows<T>(rows: T[]): T[] {
  for (const row of rows as Record<string, unknown>[]) {
    for (const k of Object.keys(row)) row[k] = normalizeValue(row[k]);
  }
  return rows;
}
function normalizeParams(params?: unknown[]): unknown[] | undefined {
  return params?.map((p) => (p === undefined ? null : normalizeValue(p)));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Identidade verificada (2.5): tipo selado que só o servidor
 * produz — na 2.6, a partir da sessão validada (getUser());
 * até lá, identidade sintética de development/test atrás da
 * trava. O banco deriva o usuário das claims afirmadas por
 * transação a partir deste objeto (migration 043); papel e
 * empresa nunca vêm daqui, vêm de company_members.
 */
const identitySeal = Symbol("gestconfeita.verifiedIdentity");
export interface VerifiedIdentity {
  readonly [identitySeal]: true;
  readonly userId: string;
  readonly email?: string;
  /** E-mail confirmado segundo o provedor, conferido no
   * servidor via getUser() (2.6) — nunca do navegador. */
  readonly emailVerified?: boolean;
}
export function sealVerifiedIdentity(
  userId: string, opts?: { email?: string; emailVerified?: boolean },
): VerifiedIdentity {
  if (!UUID_RE.test(userId ?? "")) {
    throw new Error("sealVerifiedIdentity exige userId resolvido no servidor");
  }
  return { [identitySeal]: true, userId, email: opts?.email,
           emailVerified: opts?.emailVerified === true };
}
function isVerifiedIdentity(v: unknown): v is VerifiedIdentity {
  return typeof v === "object" && v !== null
    && (v as VerifiedIdentity)[identitySeal] === true;
}

/**
 * Escopo da loja (2.5): tipo selado produzido SOMENTE pelo
 * resolvedor de slug no servidor (ou por job interno já
 * escopado a uma empresa conhecida). asStorefrontServer não
 * aceita UUID cru de parâmetro de rota/payload.
 */
const scopeSeal = Symbol("gestconfeita.storefrontScope");
export interface StorefrontScope {
  readonly [scopeSeal]: true;
  readonly companyId: string;
  readonly slug: string | null;
}
export function sealStorefrontScope(
  companyId: string, slug: string | null,
): StorefrontScope {
  if (!UUID_RE.test(companyId ?? "")) {
    throw new Error("sealStorefrontScope exige companyId resolvido pelo slug");
  }
  return { [scopeSeal]: true, companyId, slug };
}
function assertStorefrontScope(v: unknown): StorefrontScope {
  if (typeof v !== "object" || v === null
      || (v as StorefrontScope)[scopeSeal] !== true
      || !UUID_RE.test((v as StorefrontScope).companyId ?? "")) {
    throw new Error(
      "asStorefrontServer exige escopo selado do resolvedor de slug; " +
      "UUID cru não é credencial");
  }
  return v as StorefrontScope;
}

export interface Db {
  asUser<T>(identity: VerifiedIdentity | string | null, fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
  queryAs<T = Record<string, unknown>>(identity: VerifiedIdentity | string, sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  asAnon<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
  /**
   * Transação do login mínimo do servidor (app_server, migration
   * 042): sem grant de tabela, só EXECUTE nas funções fechadas de
   * resolução pública (slug/imagem/logo) e head. É o caminho que
   * substitui o EXECUTE que anon tinha no schema app (F9).
   */
  asServer<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
  queryAsAnon<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  asStorefrontServer<T>(scope: StorefrontScope, fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
  waitReady(): Promise<void>;
  close(): Promise<void>;
  /**
   * Somente setup/testes/migração local — nunca exposto em rota.
   * Fora da interface de produção (A1): o adaptador pg recusa.
   */
  adminExec(sql: string): Promise<unknown>;
  adminQuery<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

/** Tipo histórico dos repositórios = interface única. */
export type Database = Db;

/**
 * Contexto do ator afirmado pelo servidor por transação (2.5,
 * migration 043): claims transaction-local no formato do
 * provedor + SET LOCAL ROLE coerente. Os GUCs app.* da Etapa 1
 * são zerados e não são mais lidos por helper nenhum — forjá-
 * los não concede identidade, empresa nem ator. A prova da
 * identidade é a validação no servidor (2.6: sessão Auth) +
 * cliente nunca executando SQL; claims em GUC, sozinhas, não
 * são prova criptográfica (resíduo SQLi declarado no plano).
 */
type ActorContext = {
  role: "authenticated" | "anon" | "app_server" | "storefront_server";
  claims: Record<string, unknown>;
};

function memberContext(
  identity: VerifiedIdentity | string | null,
): ActorContext {
  const userId = isVerifiedIdentity(identity)
    ? identity.userId : identity;
  if (!userId || !UUID_RE.test(userId)) {
    throw new Error("asUser exige usuário interno resolvido no servidor; a loja usa asStorefrontServer");
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    role: "authenticated",
    claims: {
      sub: userId, role: "authenticated", aud: "authenticated",
      iat: now, exp: now + 3600, aal: "aal1",
      ...(isVerifiedIdentity(identity) && identity.email
        ? { email: identity.email,
            email_verified: identity.emailVerified === true } : {}),
    },
  };
}
function storefrontContext(scope: StorefrontScope): ActorContext {
  const { companyId } = assertStorefrontScope(scope);
  const now = Math.floor(Date.now() / 1000);
  return {
    role: "storefront_server",
    claims: {
      role: "storefront_server", actor_kind: "loja",
      company_id: companyId, iat: now, exp: now + 900,
    },
  };
}
function anonContext(): ActorContext {
  const now = Math.floor(Date.now() / 1000);
  return { role: "anon",
    claims: { role: "anon", aud: "anon", iat: now, exp: now + 900 } };
}
function serverContext(): ActorContext {
  const now = Math.floor(Date.now() / 1000);
  return { role: "app_server",
    claims: { role: "app_server", iat: now, exp: now + 900 } };
}

async function setActorContext(tx: Tx, ctx: ActorContext) {
  await tx.query(
    `select set_config('request.jwt.claims', $1, true),
            set_config('app.user_id', '', true),
            set_config('app.actor_kind', '', true),
            set_config('app.company_id', '', true)`,
    [JSON.stringify(ctx.claims)]);
  await tx.query(`set local role ${ctx.role}`);
}

/** Adaptador PGlite — development/test explícitos, boot com migrations+seed. */
export class PgliteDatabase implements Db {
  readonly pg: PGlite;
  private ready: Promise<void>;
  constructor(dataDir?: string) {
    // Trava ANTES de criar diretório/instanciar o PGlite.
    assertEnvironmentAllowed();
    if (dataDir) mkdirSync(dataDir, { recursive: true });
    this.pg = dataDir ? new PGlite(dataDir) : new PGlite();
    this.ready = this.init();
  }
  private async init() {
    // Boot com migrations é EXCLUSIVO do PGlite de
    // desenvolvimento/teste. No PostgreSQL real quem migra é
    // scripts/migrate.mjs (2.2), fora do boot; o adaptador pg
    // não aplica nada e exige o head esperado.
    const dir = join(process.cwd(), "supabase", "migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    await this.pg.exec(`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
    for (const file of files) {
      const done = await this.pg.query(`select 1 from public.schema_migrations where name=$1`, [file]);
      if (done.rows.length) continue;
      await this.pg.exec(readFileSync(join(dir, file), "utf8"));
      await this.pg.query(`insert into public.schema_migrations(name) values ($1)`, [file]);
    }
    if ((process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") && process.env.GESTCONFEITA_SEED_DEV !== "0") {
      const seedPath = join(process.cwd(), "supabase", "seed-dev.sql");
      if (existsSync(seedPath)) await this.pg.exec(readFileSync(seedPath, "utf8"));
    }
  }
  async waitReady() { await this.ready; }
  private async transact<T>(
    ctx: ActorContext, fn: (tx: Tx) => Promise<T>, matrix: boolean,
  ): Promise<T> {
    await this.ready;
    return this.pg.transaction(async (tx) => {
      const wrapped: Tx = {
        query: async (sql, params) => {
          const r = await tx.query(sql, normalizeParams(params) as never[]);
          return { rows: normalizeRows(r.rows as Record<string, unknown>[]) } as QueryResult<never>;
        },
      };
      await setActorContext(wrapped, ctx);
      const result = await fn(wrapped);
      // Matriz única de leitura (Etapa 1) dentro da transação.
      return matrix ? applyMatrix(wrapped, result) : result;
    });
  }
  async asUser<T>(identity: VerifiedIdentity | string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.transact(memberContext(identity), fn, true);
  }
  async queryAs<T = Record<string, unknown>>(identity: VerifiedIdentity | string, sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.asUser(identity, (tx) => tx.query<T>(sql, params));
  }
  async asAnon<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.transact(anonContext(), fn, false);
  }
  async queryAsAnon<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.asAnon((tx) => tx.query<T>(sql, params));
  }
  async asServer<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.transact(serverContext(), fn, false);
  }
  async asStorefrontServer<T>(scope: StorefrontScope, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.transact(storefrontContext(scope), fn, false);
  }
  async adminExec(sql: string) { await this.ready; return this.pg.exec(sql); }
  async adminQuery<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    await this.ready;
    const r = await this.pg.query(sql, normalizeParams(params) as never[]);
    return { rows: normalizeRows(r.rows as Record<string, unknown>[]) } as QueryResult<T>;
  }
  async close() { await this.pg.close(); }
}

/** Nome histórico: construtor do adaptador de desenvolvimento. */
export const Database = PgliteDatabase;

// Parsers fixados (A13): numeric(1700)/int8(20) string —
// padrão do pg, declarado; timestamptz(1184)/date(1082) Date,
// igual ao PGlite. Sem parser customizado de sessão.
const pgTypes = {
  getTypeParser(oid: number, format?: string) {
    if (oid === 1700 || oid === 20) return (v: string) => v;
    return pg.types.getTypeParser(oid, format as never);
  },
};

/**
 * Adaptador PostgreSQL real (A2/A9): Pool singleton preguiçoso
 * por instância, pequeno (1–5, padrão 3), checkout com prazo,
 * cliente com erro no meio da transação descartado. Construído
 * só com configuração explícita validada. A primeira utilização prova a
 * conexão: papel de login sem super/BYPASSRLS e head de
 * migrations >= esperado — variável presente não é prova (A16).
 */
export class PgDatabase implements Db {
  private pool: pg.Pool | null = null;
  private proof: Promise<void> | null = null;
  constructor(private readonly config: PgDbConfig) {}
  static fromEnv(env: NodeJS.ProcessEnv = process.env): PgDatabase {
    return new PgDatabase(validatePgConfig(env));
  }
  private getPool(): pg.Pool {
    if (!this.pool) {
      this.pool = new pg.Pool({
        connectionString: this.config.connectionString,
        ssl: this.config.ssl,
        max: this.config.poolMax,
        idleTimeoutMillis: this.config.idleTimeoutMillis,
        connectionTimeoutMillis: this.config.connectionTimeoutMillis,
        maxLifetimeSeconds: 300,
        types: pgTypes,
        // Sem prepared statements nomeados (A4): o adaptador só
        // usa query(text, values), nunca { name }.
      });
      this.pool.on("error", (err) => {
        // Cliente ocioso com erro não derruba o processo (A9);
        // a próxima utilização falha fechada se o banco caiu.
        console.error("GestConfeita: erro em cliente ocioso do pool:", err.message);
      });
    }
    return this.pool;
  }
  private async connect(): Promise<pg.PoolClient> {
    // Retry quase nunca (A12): uma vez, só antes do BEGIN e só
    // em falha de conexão — nunca após escrita.
    try {
      return await this.getPool().connect();
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (!["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "57P03"].includes(code)) {
        throw this.classify(err, "checkout do pool");
      }
      return this.getPool().connect().catch((e) => { throw this.classify(e, "checkout do pool"); });
    }
  }
  private classify(err: unknown, where: string): Error {
    const e = err as { code?: string; message?: string };
    const sqlstate = e.code && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined;
    if (/timeout (expired|exceeded)/i.test(e.message ?? "")) {
      return new GestconfeitaDbError(
        "pool_checkout_timeout",
        `GestConfeita: pool saturado — nenhuma conexão livre em ` +
        `${this.config.connectionTimeoutMillis}ms (${where}). ` +
        "Erro explícito, sem troca de identidade nem fallback.",
      );
    }
    if (sqlstate === "57014") {
      return new GestconfeitaDbError("statement_timeout",
        `GestConfeita: statement_timeout atingido (${where}).`, sqlstate);
    }
    if (sqlstate === "55P03") {
      return new GestconfeitaDbError("lock_timeout",
        `GestConfeita: lock_timeout atingido (${where}).`, sqlstate);
    }
    if (sqlstate === "40P01") {
      return new GestconfeitaDbError("deadlock",
        `GestConfeita: deadlock detectado (${where}); sem retry automático.`, sqlstate);
    }
    return err instanceof Error ? err : new Error(String(err));
  }
  /** Prova preguiçosa e cacheada (só o sucesso) — A14/A16. */
  async waitReady(): Promise<void> {
    if (!this.proof) {
      this.proof = (async () => {
        const client = await this.connect();
        try {
          const attrs = await client.query(
            `select rolsuper, rolbypassrls from pg_roles where rolname = session_user`,
          );
          const row = attrs.rows[0];
          if (!row || ((row.rolsuper || row.rolbypassrls) && process.env.GESTCONFEITA_DB_LOGIN_POSTGRES !== "1")) {
            throw new GestconfeitaDbError(
              "privileged_login",
              "GestConfeita: papel de login privilegiado " +
              "(superusuário/BYPASSRLS) recusado — a aplicação " +
              "conecta como papel mínimo app_server (migration 042).",
            );
          }
          // Head pela função definer da 042: o login mínimo não
          // tem grant de leitura no histórico (achado da 2.3).
          const head = await client.query(
            `select app.migration_head() as head`,
          ).catch(() => null);
          const current = head?.rows[0]?.head ?? 0;
          if (current < this.config.expectedMigrationHead) {
            throw new GestconfeitaDbError(
              "migrations_behind",
              `GestConfeita: migrations atrás do esperado ` +
              `(head ${current} < ${this.config.expectedMigrationHead}) — ` +
              "rode o migrador (scripts/migrate.mjs) antes; a " +
              "aplicação não migra no boot nem usa fallback.",
            );
          }
        } finally {
          client.release();
        }
      })().catch((err) => { this.proof = null; throw err; });
    }
    return this.proof;
  }
  private async transact<T>(
    ctx: ActorContext, fn: (tx: Tx) => Promise<T>, matrix: boolean, opts?: TxOptions,
  ): Promise<T> {
    await this.waitReady();
    const profile = TX_PROFILES[opts?.profile ?? "interativo"];
    const client = await this.connect();
    let began = false;
    try {
      await client.query("begin");
      began = true;
      // Timeouts e parâmetros pinados por transação (A10/A18),
      // só SET LOCAL — contexto morre com a transação (A5).
      await client.query(
        `select set_config('statement_timeout', $1, true),
                set_config('lock_timeout', $2, true),
                set_config('idle_in_transaction_session_timeout', $3, true),
                set_config('timezone', 'UTC', true)`,
        [`${profile.statementTimeoutMs}ms`, `${profile.lockTimeoutMs}ms`,
         `${profile.idleInTxTimeoutMs}ms`],
      );
      const wrapped: Tx = {
        query: async (sql, params) => {
          try {
            const r = await client.query(sql, normalizeParams(params) as never[]);
            return { rows: normalizeRows(r.rows as Record<string, unknown>[]) } as QueryResult<never>;
          } catch (err) {
            throw this.classify(err, "transação");
          }
        },
      };
      await setActorContext(wrapped, ctx);
      const result = await fn(wrapped);
      const out = matrix ? await applyMatrix(wrapped, result) : result;
      await client.query("commit");
      client.release();
      return out;
    } catch (err) {
      if (began) {
        // Rollback; se nem o rollback passar, descarta o cliente
        // (release(err)) — nunca devolve conexão suja ao pool.
        try {
          await client.query("rollback");
          client.release();
        } catch {
          client.release(err instanceof Error ? err : new Error(String(err)));
        }
      } else {
        client.release(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  }
  async asUser<T>(identity: VerifiedIdentity | string | null, fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return this.transact(memberContext(identity), fn, true, opts);
  }
  async queryAs<T = Record<string, unknown>>(identity: VerifiedIdentity | string, sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.asUser(identity, (tx) => tx.query<T>(sql, params));
  }
  async asAnon<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return this.transact(anonContext(), fn, false, opts);
  }
  async queryAsAnon<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.asAnon((tx) => tx.query<T>(sql, params));
  }
  async asServer<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
    // No adaptador real o login já é app_server; SET LOCAL ROLE
    // app_server mantém o mesmo contexto dos dois adaptadores e
    // garante que a transação não herda papel de ator anterior.
    return this.transact(serverContext(), fn, false, opts);
  }
  async asStorefrontServer<T>(scope: StorefrontScope, fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return this.transact(storefrontContext(scope), fn, false, opts);
  }
  async adminExec(_sql: string): Promise<never> {
    throw new GestconfeitaDbError(
      "admin_forbidden",
      "GestConfeita: adminExec não existe no adaptador PostgreSQL " +
      "real (A1) — DDL/setup é do migrador, fora da aplicação.",
    );
  }
  async adminQuery<T = Record<string, unknown>>(_sql: string, _params?: unknown[]): Promise<QueryResult<T>> {
    throw new GestconfeitaDbError(
      "admin_forbidden",
      "GestConfeita: adminQuery não existe no adaptador PostgreSQL " +
      "real (A1) — acesso só pelas transações com ator.",
    );
  }
  async close() {
    if (this.pool) { await this.pool.end(); this.pool = null; this.proof = null; }
  }
}

// Singleton em globalThis: no dev o Next pode duplicar módulos entre
// rotas/páginas; sem isso cada cópia abriria um banco em memória
// separado (página da loja não veria o que a API gravou).
const globalDb = globalThis as { __gestconfeitaDb?: Db | null };
export function getDb(): Db {
  // Trava em toda chamada, antes até de devolver o singleton:
  // banco de desenvolvimento nunca é servido fora de dev/test.
  // preview/production (2.6): adaptador pg com configuração
  // validada + Auth real; qualquer falta recusa sem fallback.
  assertEnvironmentAllowed();
  if (!globalDb.__gestconfeitaDb) {
    const mode = resolveDbMode();
    if (mode === "preview" || mode === "production") {
      globalDb.__gestconfeitaDb = PgDatabase.fromEnv();
    } else {
      const dir = process.env.GESTCONFEITA_DB === "memory" ? undefined : (process.env.GESTCONFEITA_DB_DIR || join(process.cwd(), "data", "pglite"));
      globalDb.__gestconfeitaDb = new PgliteDatabase(dir);
    }
  }
  return globalDb.__gestconfeitaDb;
}
export async function __resetDbForTests() { if (globalDb.__gestconfeitaDb) { await globalDb.__gestconfeitaDb.close().catch(() => {}); globalDb.__gestconfeitaDb = null; } }
