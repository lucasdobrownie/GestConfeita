/**
 * Camada de aplicação da matriz única de leitura (Etapa 1).
 *
 * `resolveMatrix` é chamado por `roleOf` (lib/repositories.ts) em
 * toda transação interna: lê o papel de `company_members` e as
 * liberações de `analytics_settings` uma única vez por contexto
 * e guarda as capacidades associadas à transação. Ao fim de
 * `db.asUser`, o shape retornado passa por `applyMatrix`, que
 * omite/mascara os campos fora da matriz — a regra vale no
 * backend e no JSON, nunca só na tela, e cobre leitura e retorno
 * de escrita operacional (editar não é caminho para ler o que a
 * matriz esconde).
 *
 * Ator loja (`actorKind: "loja"`) e rotas públicas não passam por
 * aqui: usam `asStorefrontServer`/`asAnon`, com shapes públicos
 * próprios e escopo no banco (frente SQL).
 *
 * Negações explícitas (403) para superfícies cuja existência já
 * é sensível (financeiro, CSV financeiro, download de
 * comprovante, exportação LGPD) usam os `require*` abaixo.
 */
import type { Tx } from "@/lib/db/client";
import {
  permissionsFor, scrubShape,
  type Capabilities, type ReleaseSettings,
} from "@/lib/domain/permissions";
import { ApiError } from "@/lib/validation";
import type { Ctx } from "@/lib/repositories";

export interface MatrixContext {
  role: string;
  settings: ReleaseSettings;
  caps: Capabilities;
}

const byTx = new WeakMap<Tx, MatrixContext>();

/**
 * Papel + liberações do contexto, resolvidos uma vez por
 * transação. Sem associação à empresa: 403 (como `roleOf` sempre
 * fez). Loja devolve papel "loja" sem capacidades internas e sem
 * consultar membros/settings.
 */
export async function resolveMatrix(
  tx: Tx, ctx: Ctx,
): Promise<MatrixContext> {
  const cached = byTx.get(tx);
  if (cached) return cached;
  let matrix: MatrixContext;
  if (ctx.actorKind === "loja") {
    matrix = {
      role: "loja",
      settings: {
        memberCommercial: false, memberFinancial: false,
        viewerOperational: false,
      },
      caps: permissionsFor("loja"),
    };
  } else {
    const r = await tx.query<{ role: string }>(
      `select role from public.company_members
       where company_id=$1 and user_id=$2`,
      [ctx.companyId, ctx.userId]);
    if (!r.rows.length) {
      throw new ApiError(403, "sem_acesso_a_empresa");
    }
    const role = r.rows[0].role;
    const s = (await tx.query(
      `select member_commercial, member_financial,
              viewer_operational
       from public.analytics_settings where company_id=$1`,
      [ctx.companyId])).rows[0] as any;
    const settings: ReleaseSettings = {
      memberCommercial: s?.member_commercial ?? false,
      memberFinancial: s?.member_financial ?? false,
      viewerOperational: s?.viewer_operational ?? true,
    };
    matrix = { role, settings, caps: permissionsFor(role, settings) };
  }
  byTx.set(tx, matrix);
  return matrix;
}

/** Matriz já resolvida nesta transação (após `roleOf`). */
export function matrixOf(tx: Tx): MatrixContext | null {
  return byTx.get(tx) ?? null;
}

export function capsOf(tx: Tx): Capabilities | null {
  return byTx.get(tx)?.caps ?? null;
}

/**
 * Aplica a matriz ao shape de saída da transação interna. Sem
 * matriz resolvida (função que não chamou `roleOf`, ex.: leitura
 * pública ou setup) ou ator loja, devolve o shape intacto.
 */
const INTERNAL = Symbol("matrix-internal");

/**
 * Marca resultado de uso programático interno (não é shape de
 * API): ex.: pré-leitura da verificação Pix da loja, que precisa
 * do vínculo do comprovante para registrar o pagamento. Nunca
 * usar em retorno de rota/repositório exposto.
 */
export function markInternal<T>(result: T): T {
  if (result && typeof result === "object") {
    Object.defineProperty(result, INTERNAL, { value: true });
  }
  return result;
}

/**
 * Fonte de leitura GestConfeita 2.7 (migrations 045/046): membro
 * interno lê a view full-shape `<tabela>_operational`, mascarada
 * por ator no banco (a base perdeu SELECT nas colunas sensíveis
 * para `authenticated`); a loja lê a base escopada do checkout
 * (sem grant na maioria das views). Só para helpers
 * transacionais compartilhados entre os dois atores — leitura
 * só-interna usa a view direto no SQL. `table` é sempre literal
 * interno do código, nunca entrada do navegador.
 */
export function readSource(ctx: Ctx, table: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(table))
    throw new Error(`GestConfeita: tabela inválida ${table}`);
  // Loja tem grant em 8 views operacionais (045) e nelas lê
  // full-shape escopado; nas demais tabelas, base escopada.
  const lojaViews = new Set([
    "sales_orders", "sales_order_items", "sales_order_payments",
    "sales_order_events", "product_variants", "recipe_versions",
    "stock_item_balances", "stock_lots",
  ]);
  return ctx.actorKind === "loja" && !lojaViews.has(table)
    ? `public.${table}` : `public.${table}_operational`;
}

/**
 * Trava a linha base por id (2.7): `for update` não funciona na
 * view mascarada, então trava-se só o id na base (coluna não
 * sensível) e relê-se a linha pela view operacional na mesma
 * transação. Devolve false se a linha não existe na empresa.
 */
export async function lockBaseRowTx(
  tx: Tx, ctx: Ctx, table: string, id: string,
): Promise<boolean> {
  if (!/^[a-z][a-z0-9_]*$/.test(table))
    throw new Error(`GestConfeita: tabela inválida ${table}`);
  const row = (await tx.query(
    `select id from public.${table}
     where company_id = $1 and id = $2 for update`,
    [ctx.companyId, id])).rows[0];
  return Boolean(row);
}

/**
 * Relê a linha recém-escrita pela fonte do ator (2.7): escrita
 * na base devolve só `returning id` (sem SELECT sensível) e a
 * linha completa volta mascarada pela view operacional — ou
 * pela base escopada, no ator loja.
 */
export async function rereadRowTx(
  tx: Tx, ctx: Ctx, table: string, id: string,
): Promise<any> {
  return (await tx.query(
    `select * from ${readSource(ctx, table)}
     where company_id = $1 and id = $2`,
    [ctx.companyId, id])).rows[0] as any;
}

export function applyMatrix<T>(tx: Tx, result: T): T {
  const matrix = byTx.get(tx);
  if (!matrix || matrix.role === "loja") return result;
  if (result && typeof result === "object"
    && (result as any)[INTERNAL]) return result;
  return scrubShape(matrix.caps, result);
}

// ---------------------------------------------------------- negações

function deny(code: string, message: string): never {
  throw new ApiError(403, code, message);
}

export function requireFinancial(tx: Tx) {
  if (!capsOf(tx)?.financial) {
    deny("financeiro_restrito",
      "Financeiro restrito a owner/admin ou member com liberação "
      + "financeira expressa.");
  }
}

export function requireCommercial(tx: Tx) {
  if (!capsOf(tx)?.commercial) {
    deny("comercial_restrito",
      "Dados comerciais agregados restritos a owner/admin ou "
      + "member com liberação comercial expressa.");
  }
}

export function requireCosts(tx: Tx) {
  if (!capsOf(tx)?.costs) {
    deny("custos_restritos",
      "Custos, margem e precificação restritos a owner/admin ou "
      + "member com liberação financeira expressa.");
  }
}

export function requirePersonalData(tx: Tx) {
  if (!capsOf(tx)?.personalData) {
    deny("dados_pessoais_restritos",
      "Documentos e dados pessoais restritos a owner/admin.");
  }
}

export function requireAttachments(tx: Tx) {
  if (!capsOf(tx)?.attachments) {
    deny("anexos_restritos",
      "Anexos restritos à equipe operacional (member para cima).");
  }
}

export function requireFinancialAttachments(tx: Tx) {
  if (!capsOf(tx)?.financialAttachments) {
    deny("anexo_financeiro_restrito",
      "Comprovante restrito a owner/admin ou member com "
      + "liberação financeira expressa.");
  }
}
