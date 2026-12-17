import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { applyMatrix } from "@/lib/repositories/permissions";

export const DEV_COMPANY_ID = "11111111-1111-4111-8111-111111111111";
export const DEV_USER_ID = "22222222-2222-4222-8222-222222222222";

/**
 * Trava de ambiente do banco (Frente 1 — bloqueio de banco
 * incorreto em produção).
 *
 * O único adaptador existente nesta etapa é o PGlite, banco
 * EXCLUSIVO de desenvolvimento e testes. Ainda NÃO existe
 * adaptador PostgreSQL real (é a Etapa 2); portanto qualquer
 * ambiente que não declare explicitamente
 * NODE_ENV=development ou NODE_ENV=test — ausente, vazio,
 * production, staging ou qualquer valor desconhecido — falha
 * explicitamente aqui, antes de
 * qualquer instanciação. AUTH_PROVIDER=supabase e/ou
 * DATABASE_URL presentes NÃO são prova de conexão com banco
 * real e NÃO liberam produção: sem adaptador, não há fallback
 * silencioso para o PGlite nem banco de desenvolvimento
 * rodando em produção. Quando o adaptador real existir, esta
 * trava é o ponto único a rever (com prova de conexão, não
 * só variável de ambiente).
 *
 * A trava fica na instanciação (construtor de Database e
 * getDb) e na inicialização do servidor (instrumentation),
 * nunca no import do módulo: `next build` roda com
 * NODE_ENV=production, mas nenhuma rota/página que consulta
 * o banco é pré-renderizada (todas `force-dynamic`), então o
 * build não instancia Database/getDb e continua passando,
 * enquanto o runtime em produção recusa iniciar/usar o banco.
 */
export function assertEnvironmentAllowed(env: NodeJS.ProcessEnv = process.env) {
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv === "development" || nodeEnv === "test") return;
  throw new Error(
    `GestConfeita: NODE_ENV=${nodeEnv || "(ausente/vazio)"} proibido nesta etapa — ` +
    "o PGlite é exclusivo de desenvolvimento/testes e ainda não existe " +
    "adaptador PostgreSQL real (Etapa 2). AUTH_PROVIDER=supabase ou " +
    "DATABASE_URL, sozinhos, não são prova de conexão nem liberam " +
    "produção; sem fallback para o banco de desenvolvimento.",
  );
}

export type QueryResult<T = Record<string, unknown>> = { rows: T[] };
export interface Tx { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>; }

/**
 * Decisão arquitetural (correção da Etapa 1, migrations
 * 038–041): o banco é acessado SOMENTE pelo servidor da
 * aplicação, por conexão direta; o schema `app` e as tabelas
 * ficam fora da Data API/exposição pública. Os GUCs
 * app.user_id/app.actor_kind/app.company_id são contexto
 * interno do servidor, NÃO autenticação — quem tem sessão SQL
 * direta pode redefini-los. Identidade real (auth.uid()/claims
 * assinadas) é a Etapa 2; até lá o servidor resolve usuário e
 * empresa fora do navegador (sessão futura/dev-context) e o
 * papel/empresa nunca vêm de payload do cliente: `asUser`
 * recebe só o userId já resolvido no servidor e a associação
 * empresa+papel é conferida no banco (roleOf/RLS) a cada
 * transação; `asStorefrontServer` só é chamado com a empresa
 * resolvida pelo slug da loja ligada (função pública de
 * resolução + revalidação dentro da transação), nunca com
 * companyId vindo do navegador. Exceção interna documentada:
 * limpeza anti-abuso da fila (storefront-abuse) usa a empresa
 * do contexto interno já conferido como membro — ver guarda
 * em listStorefrontOrderQueue.
 */
export class Database {
  readonly pg: PGlite;
  private ready: Promise<void>;
  constructor(dataDir?: string) {
    // Trava ANTES de criar diretório/instanciar o PGlite:
    // em produção nada é criado nem aberto (ver
    // assertEnvironmentAllowed).
    assertEnvironmentAllowed();
    if (dataDir) mkdirSync(dataDir, { recursive: true });
    this.pg = dataDir ? new PGlite(dataDir) : new PGlite();
    this.ready = this.init();
  }
  private async init() {
    // Boot com migrations é EXCLUSIVO do PGlite de
    // desenvolvimento/teste (trava acima). No PostgreSQL real
    // quem migra é scripts/migrate.mjs (subetapa 2.2: checksum,
    // lock, transação por arquivo, aviso de privilégio como
    // erro, trava de inventário), fora do boot e com credencial
    // própria — o adaptador real (subetapa 2.3) não aplica nada.
    // O histórico daqui (public.schema_migrations, só nome) é
    // local de desenvolvimento; o real é
    // gestconfeita.schema_migrations, fora de public.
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
  /** Executa como papel authenticated com contexto de usuário — RLS vale de verdade. */
  async asUser<T>(userId: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!userId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
      throw new Error("asUser exige usuário interno resolvido no servidor; a loja usa asStorefrontServer");
    }
    await this.ready;
    return this.pg.transaction(async (tx) => {
      await tx.query(`select set_config('app.user_id', $1, true)`, [userId]);
      await tx.query(`select set_config('app.actor_kind', 'membro', true)`);
      await tx.query(`select set_config('app.company_id', '', true)`);
      await tx.exec(`set local role authenticated`);
      const wrapped: Tx = { query: async (sql, params) => (await tx.query(sql, params as never[])) as QueryResult<never> };
      // Matriz única de leitura (Etapa 1): o shape que sai da
      // transação interna já vem omitido/mascarado conforme o
      // papel + liberações resolvidos por roleOf nesta transação.
      return applyMatrix(wrapped, await fn(wrapped));
    });
  }
  async queryAs<T = Record<string, unknown>>(userId: string, sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.asUser(userId, (tx) => tx.query<T>(sql, params));
  }
  /**
   * Executa como papel anon (visitante da loja, Fase 9): somente
   * leitura nas views públicas seguras; tabelas base são negadas
   * no banco. A empresa da loja vem do slug resolvido no servidor,
   * nunca do navegador nem do contexto de desenvolvimento.
   */
  async asAnon<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    await this.ready;
    return this.pg.transaction(async (tx) => {
      await tx.query(`select set_config('app.user_id', '', true)`);
      await tx.query(`select set_config('app.actor_kind', '', true)`);
      await tx.query(`select set_config('app.company_id', '', true)`);
      await tx.exec(`set local role anon`);
      const wrapped: Tx = { query: async (sql, params) => (await tx.query(sql, params as never[])) as QueryResult<never> };
      return fn(wrapped);
    });
  }
  async queryAsAnon<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.asAnon((tx) => tx.query<T>(sql, params));
  }
  /**
   * Transação do servidor da loja (Fase 9, etapa 2; escopo no
   * banco na Etapa 1): escrita do visitante
   * (cotação/checkout/acompanhamento) como papel
   * `storefront_server` com ator explícito `loja` E empresa do
   * contexto (`app.company_id`), setada antes de assumir o
   * papel. A empresa é resolvida pelo slug no servidor (função
   * pública de resolução), nunca pelo navegador nem pelo
   * contexto de desenvolvimento; nenhum usuário falso da equipe
   * é assumido (app.user_id fica vazio). Sem companyId válido
   * não há transação da loja: as policies exigem o contexto.
   * Na camada comercial, isto vira a chave de servidor/RPC
   * protegida com as mesmas claims por transação.
   */
  async asStorefrontServer<T>(
    companyId: string, fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        .test(companyId ?? "")) {
      throw new Error(
        "asStorefrontServer exige companyId resolvido pelo slug");
    }
    await this.ready;
    return this.pg.transaction(async (tx) => {
      await tx.query(`select set_config('app.user_id', '', true)`);
      await tx.query(
        `select set_config('app.actor_kind', 'loja', true)`);
      await tx.query(
        `select set_config('app.company_id', $1, true)`,
        [companyId]);
      await tx.exec(`set local role storefront_server`);
      const wrapped: Tx = { query: async (sql, params) => (await tx.query(sql, params as never[])) as QueryResult<never> };
      return fn(wrapped);
    });
  }
  /** Somente setup/testes/migração local — nunca exposto em rota. */
  async adminExec(sql: string) { await this.ready; return this.pg.exec(sql); }
  async adminQuery<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    await this.ready; return (await this.pg.query(sql, params as never[])) as QueryResult<T>;
  }
  async close() { await this.pg.close(); }
}

// Singleton em globalThis: no dev o Next pode duplicar módulos entre
// rotas/páginas; sem isso cada cópia abriria um banco em memória
// separado (página da loja não veria o que a API gravou).
const globalDb = globalThis as { __gestconfeitaDb?: Database | null };
export function getDb(): Database {
  // Trava em toda chamada, antes até de devolver o singleton:
  // um banco de desenvolvimento já aberto nunca é servido se o
  // ambiente passar a ser produção.
  assertEnvironmentAllowed();
  if (!globalDb.__gestconfeitaDb) {
    const dir = process.env.GESTCONFEITA_DB === "memory" ? undefined : (process.env.GESTCONFEITA_DB_DIR || join(process.cwd(), "data", "pglite"));
    globalDb.__gestconfeitaDb = new Database(dir);
  }
  return globalDb.__gestconfeitaDb;
}
export async function __resetDbForTests() { if (globalDb.__gestconfeitaDb) { await globalDb.__gestconfeitaDb.close().catch(() => {}); globalDb.__gestconfeitaDb = null; } }
