/**
 * Financeiro — base (Fase 7, etapa 1; plano fase7 §2–§3, §4 etapa 1).
 *
 * - Contas/categorias são cadastro de owner/admin; lançar título e
 *   baixa é owner/admin/member; estornar e cancelar título é
 *   owner/admin; viewer só lê (matriz §2.4, repetida em RLS/trigger).
 * - Baixa/alocação/transferência são imutáveis e idempotentes por
 *   empresa: retry com a mesma chave devolve o original, mesma chave
 *   com outro conteúdo é conflito. Correção é estorno ligado.
 * - Saldo de conta, status de título e adiantamento são derivados
 *   das views da migração 024 — reconstruíveis, nunca editados.
 * - Etapa 2: lançamentos espelhados das integrações aparecem aqui
 *   com origem/papel, mas não são editáveis/canceláveis/estornáveis
 *   no financeiro — a correção acontece na fonte (encomenda,
 *   recebimento, estoque/produção). Exceções operacionais: ajustar
 *   vencimento/descrição/notas do título de compra e baixar
 *   manualmente o título de compra/crédito do fornecedor.
 */
import { createHash } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import {
  FinanceError, categoryKindsForEntry, categoryKindsForSettlement,
  centsToNumeric, exactCents, forecastCashFlow, fromCents,
  planAllocations, requirePositiveCents, reversalRemainingCents,
  summarizeCashFlow, toCents,
} from "@/lib/domain/finance";
import {
  ApiError, type FinanceAccountInput, type FinanceAllocateAdvanceInput,
  type FinanceCancelEntryInput, type FinanceCategoryInput,
  type FinanceEntryInput, type FinanceEntryUpdateInput,
  type FinanceReverseSettlementInput, type FinanceSettlementInput,
  type FinanceTransferInput,
} from "@/lib/validation";
import {
  audit, requireAdmin, requireWrite, roleOf, type Ctx,
} from "@/lib/repositories";
import { requireFinancial } from "@/lib/repositories/permissions";

export interface FinanceOpts {
  now?: Date;
  /**
   * Somente leitura (assistente de IA, Fase 10 etapa 2): não
   * cria categorias de sistema nem sincroniza nada na leitura.
   * As telas seguem sem a flag, com o comportamento de hoje.
   */
  readOnly?: boolean;
}
const nowOf = (opts?: FinanceOpts) => opts?.now ?? new Date();

const iso = (v: any) => (v === null || v === undefined
  ? null
  : v instanceof Date ? v.toISOString() : String(v));
const dateStr = (v: any) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const num = (v: any) => (v === null || v === undefined ? null : Number(v));

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) =>
    `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
export const payloadHash = (value: unknown) =>
  createHash("sha256").update(stableStringify(value)).digest("hex");

export function mapFinanceDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  if (e instanceof FinanceError) throw new ApiError(400, e.code, e.message);
  const msg = e instanceof Error ? e.message : String(e);
  const table: Array<[RegExp, number, string, string]> = [
    [/requer_administrador/, 403, "requer_administrador",
      "Ação restrita a owner/admin."],
    [/requer_proprietario/, 403, "requer_proprietario",
      "Ação restrita ao owner."],
    [/row-level security/, 403, "sem_permissao",
      "Seu papel não permite esta ação no financeiro."],
    [/periodo_sobreposto|periodo_ja_fechado/, 409,
      "periodo_ja_fechado",
      "Período já fechado: reabra (owner, com motivo) para fechar de novo."],
    [/periodo_nao_e_mes/, 400, "periodo_nao_e_mes",
      "Fechamento é de mês cheio (AAAA-MM)."],
    [/periodo_fechado/, 409, "periodo_fechado",
      "Período fechado: corrija com estorno no período aberto."],
    [/conta_inativa/, 409, "conta_inativa",
      "Conta inativa não recebe lançamento novo."],
    [/conta_sistema_protegida/, 409, "conta_sistema_protegida",
      "Conta de sistema das integrações é protegida."],
    [/lancamento_espelhado/, 409, "lancamento_espelhado",
      "Lançamento espelhado da integração: corrija na origem."],
    [/categoria_sistema_protegida/, 409, "categoria_sistema_protegida",
      "Categoria do sistema é protegida: não renomeia nem desativa."],
    [/categoria_inativa/, 400, "categoria_inativa",
      "Categoria inativa não recebe lançamento novo."],
    [/categoria_incompativel/, 400, "categoria_incompativel",
      "Categoria incompatível com o tipo do lançamento."],
    [/categoria_em_uso/, 409, "categoria_em_uso",
      "Categoria em uso: o tipo não muda depois de lançamentos."],
    [/categoria_ciclo/, 400, "categoria_ciclo",
      "Categoria não pode ser ancestral de si mesma."],
    [/titulo_com_baixa/, 409, "titulo_com_baixa",
      "Título com baixa não muda valor/vencimento nem cancela: "
      + "estorne a baixa ou lance um título complementar."],
    [/titulo_cancelado/, 409, "titulo_cancelado",
      "Título cancelado não recebe baixa nem edição."],
    [/alocacao_maior_que_titulo/, 409, "alocacao_maior_que_titulo",
      "Alocação maior que o saldo aberto do título."],
    [/alocacao_maior_que_baixa/, 409, "alocacao_maior_que_baixa",
      "Soma das alocações maior que o valor da baixa."],
    [/alocacao_incompativel/, 400, "alocacao_incompativel",
      "Direção da baixa incompatível com o tipo do título."],
    [/transferencia_sem_alocacao/, 400, "transferencia_sem_alocacao",
      "Transferência entre contas não quita título."],
    [/transferencia_invalida/, 400, "transferencia_invalida",
      "Transferência inválida entre as contas."],
    [/estorno_maior_que_original/, 409, "estorno_maior_que_original",
      "Estorno maior que o restante da baixa original."],
    [/estorno_maior_que_alocado/, 409, "estorno_maior_que_alocado",
      "Estorno maior que o alocado ao título."],
    [/estorno_vinculo_invalido/, 400, "estorno_vinculo_invalido",
      "Estorno deve apontar para baixa da mesma conta, direção oposta."],
    [/saldo_inicial_imutavel/, 409, "saldo_inicial_imutavel",
      "Saldo/data de abertura não mudam depois de lançamentos."],
    [/registro_imutavel/, 409, "registro_imutavel",
      "Registro financeiro imutável: correção é estorno/cancelamento."],
    [/parcela_grupo_ativo/, 409, "parcela_grupo_ativo",
      "Parcela de grupo ativo não cancela sozinha: renegocie o grupo."],
    [/parcela_valor_imutavel|parcelas_maior_que_total|parcela_invalida/,
      409, "parcela_invalida",
      "Parcela inválida ou valor de parcela imutável fora da "
      + "renegociação."],
    [/recorrencia_pausada/, 409, "recorrencia_pausada",
      "Regra recorrente pausada/encerrada não gera ocorrência."],
    [/recorrencia_em_uso/, 409, "recorrencia_em_uso",
      "Estrutura da recorrência não muda depois da primeira "
      + "ocorrência gerada."],
    [/recorrencia_variavel_sem_estimativa/, 400,
      "recorrencia_variavel_sem_estimativa",
      "Valor variável exige estimativa para a previsão."],
    [/transicao_invalida/, 409, "transicao_invalida",
      "Transição de status inválida para este registro."],
    [/ja_conciliado/, 409, "ja_conciliado",
      "Linha ou baixa já conciliada: desfaça a conciliação antes."],
    [/conciliacao_conta_divergente/, 409,
      "conciliacao_conta_divergente",
      "Linha do extrato e baixa são de contas diferentes."],
    [/conciliacao_valor_divergente/, 409,
      "conciliacao_valor_divergente",
      "Valor da linha difere do valor com sinal da baixa."],
    [/linha_ignorada/, 409, "linha_ignorada",
      "Linha ignorada não concilia: desfaça o ignorar antes."],
    [/conciliacao_invalida/, 409, "conciliacao_invalida",
      "Conciliação inválida ou já desfeita."],
    [/previsao_nao_retorna|previsao_sem_recorrencia/, 409,
      "previsao_invalida",
      "Previsão só nasce de recorrência variável e não volta "
      + "depois de confirmada."],
    [/duplicate key|unique/i, 409, "registro_duplicado",
      "Já existe registro com esse nome/chave nesta empresa."],
    [/foreign key|violates/i, 400, "vinculo_invalido",
      "Vínculo inválido ou de outra empresa."],
  ];
  for (const [re, status, code, message] of table) {
    if (re.test(msg)) throw new ApiError(status, code, message);
  }
  throw e;
}

export function centsOf(value: number, positive = true): number {
  try {
    return positive ? requirePositiveCents(value) : exactCents(value);
  } catch (e) {
    if (e instanceof FinanceError) throw new ApiError(400, e.code, e.message);
    throw e;
  }
}

/** Hoje no fuso da operação (Recife), para vencendo hoje/atrasados. */
export function financeToday(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Recife", year: "numeric", month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export async function ensureCategoriesTx(tx: Tx, ctx: Ctx) {
  await tx.query(
    `select app.ensure_financial_system_categories($1)`, [ctx.companyId]);
}

// --------------------------------------------------------------- shapes
function shapeAccount(r: any) {
  return {
    id: r.id, name: r.name, kind: r.kind,
    openingBalance: num(r.opening_balance),
    openingBalanceCents: toCents(String(r.opening_balance ?? 0)),
    openingDate: dateStr(r.opening_date),
    isActive: r.is_active, notes: r.notes,
    isDefault: r.is_default ?? false,
    isSystem: r.is_system ?? false,
    balance: r.balance === undefined ? undefined : num(r.balance),
    balanceCents: r.balance === undefined
      ? undefined : toCents(String(r.balance ?? 0)),
    totalInCents: r.total_in === undefined
      ? undefined : toCents(String(r.total_in ?? 0)),
    totalOutCents: r.total_out === undefined
      ? undefined : toCents(String(r.total_out ?? 0)),
    settlementsCount: r.settlements_count === undefined
      ? undefined : Number(r.settlements_count),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}
function shapeCategory(r: any) {
  return {
    id: r.id, parentId: r.parent_id, kind: r.kind, name: r.name,
    systemKey: r.system_key, isSystem: r.is_system,
    isActive: r.is_active, sortOrder: r.sort_order,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}
export function shapeEntry(r: any) {
  const amountCents = toCents(String(r.amount));
  const allocatedCents = r.allocated_amount === undefined
    ? 0 : toCents(String(r.allocated_amount));
  const openCents = r.open_amount === undefined
    ? amountCents - allocatedCents : toCents(String(r.open_amount));
  return {
    id: r.id, kind: r.kind, description: r.description,
    categoryId: r.category_id, categoryName: r.category_name ?? null,
    customerId: r.customer_id, customerName: r.customer_name ?? null,
    supplierId: r.supplier_id, supplierName: r.supplier_name ?? null,
    counterpartyName: r.counterparty_name,
    accrualDate: dateStr(r.accrual_date), dueDate: dateStr(r.due_date),
    amount: fromCents(amountCents), amountCents,
    allocatedCents, openCents,
    status: r.derived_status
      ?? (r.cancelled_at ? "cancelado" : "aberto"),
    origin: r.origin,
    integrationRole: r.integration_role ?? null,
    // Parcela de título espelhado herda o vínculo da fonte sem
    // papel próprio: continua espelhada para edição/cancelamento.
    mirrored: !!r.integration_role
      || (!!r.installment_group_id
        && (!!r.sales_order_id || !!r.goods_receipt_id)),
    goodsReceiptId: r.goods_receipt_id ?? null,
    installmentGroupId: r.installment_group_id,
    installmentNumber: r.installment_number,
    recurringRuleId: r.recurring_rule_id,
    occurrenceKey: r.occurrence_key ?? null,
    isEstimate: r.is_estimate ?? false,
    salesOrderId: r.sales_order_id,
    purchaseOrderId: r.purchase_order_id,
    notes: r.notes,
    cancelledAt: iso(r.cancelled_at),
    cancellationReason: r.cancellation_reason,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}
export function shapeSettlement(r: any) {
  const amountCents = toCents(String(r.amount));
  return {
    id: r.id, accountId: r.account_id,
    accountName: r.account_name ?? null,
    direction: r.direction, settlementKind: r.settlement_kind,
    amount: fromCents(amountCents), amountCents,
    settledAt: iso(r.settled_at), method: r.method,
    description: r.description,
    categoryId: r.category_id, categoryName: r.category_name ?? null,
    customerId: r.customer_id, customerName: r.customer_name ?? null,
    supplierId: r.supplier_id, supplierName: r.supplier_name ?? null,
    counterpartyName: r.counterparty_name,
    externalReference: r.external_reference,
    integrationRole: r.integration_role ?? null,
    mirrored: !!r.integration_role,
    salesOrderPaymentId: r.sales_order_payment_id ?? null,
    reversalOfId: r.reversal_of_id, reversalReason: r.reversal_reason,
    allocatedCents: r.allocated_amount === undefined
      ? undefined : toCents(String(r.allocated_amount)),
    reversedCents: r.reversed_amount === undefined
      ? undefined : toCents(String(r.reversed_amount)),
    advanceCents: r.advance_amount === undefined
      ? undefined : toCents(String(r.advance_amount)),
    notes: r.notes, createdAt: iso(r.created_at),
    allocations: r.allocations ?? undefined,
  };
}

export const ENTRY_SELECT = `
  select e.*, b.allocated_amount, b.open_amount, b.derived_status,
    c.name as category_name, cu.name as customer_name,
    su.name as supplier_name
  from public.financial_entries e
  join public.financial_entry_balances b
    on b.company_id = e.company_id and b.entry_id = e.id
  left join public.financial_categories c
    on c.company_id = e.company_id and c.id = e.category_id
  left join public.customers_operational cu
    on cu.company_id = e.company_id and cu.id = e.customer_id
  left join public.suppliers_operational su
    on su.company_id = e.company_id and su.id = e.supplier_id`;
export const SETTLEMENT_SELECT = `
  select s.*, b.allocated_amount, b.reversed_amount, b.advance_amount,
    a.name as account_name, c.name as category_name,
    cu.name as customer_name, su.name as supplier_name
  from public.financial_settlements s
  join public.financial_settlement_balances b
    on b.company_id = s.company_id and b.settlement_id = s.id
  join public.financial_accounts_operational a
    on a.company_id = s.company_id and a.id = s.account_id
  left join public.financial_categories c
    on c.company_id = s.company_id and c.id = s.category_id
  left join public.customers_operational cu
    on cu.company_id = s.company_id and cu.id = s.customer_id
  left join public.suppliers_operational su
    on su.company_id = s.company_id and su.id = s.supplier_id`;

export async function entryTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `${ENTRY_SELECT} where e.company_id=$1 and e.id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  return row ? shapeEntry(row) : null;
}
export async function settlementTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `${SETTLEMENT_SELECT} where s.company_id=$1 and s.id=$2`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) return null;
  const allocations = (await tx.query(
    `select al.entry_id, al.amount, e.description, e.kind
     from public.financial_settlement_allocations al
     join public.financial_entries e
       on e.company_id = al.company_id and e.id = al.entry_id
     where al.company_id=$1 and al.settlement_id=$2
     order by e.due_date, e.created_at`,
    [ctx.companyId, id])).rows as any[];
  return shapeSettlement({
    ...row,
    allocations: allocations.map((a) => ({
      entryId: a.entry_id, description: a.description, kind: a.kind,
      amountCents: toCents(String(a.amount)),
      amount: fromCents(toCents(String(a.amount))),
    })),
  });
}

export async function checkCategoryTx(
  tx: Tx, ctx: Ctx, categoryId: string | null | undefined,
  kinds: string[],
) {
  if (!categoryId) return;
  const cat = (await tx.query(
    `select kind, is_active from public.financial_categories
     where company_id=$1 and id=$2`,
    [ctx.companyId, categoryId])).rows[0] as any;
  if (!cat) throw new ApiError(400, "vinculo_invalido",
    "Categoria não encontrada nesta empresa.");
  if (!cat.is_active) throw new ApiError(400, "categoria_inativa",
    "Categoria inativa não recebe lançamento novo.");
  if (!kinds.includes(cat.kind)) {
    throw new ApiError(400, "categoria_incompativel",
      "Categoria incompatível com o tipo do lançamento.");
  }
}

// ------------------------------------------------------ contas/categorias
export async function listFinanceAccounts(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      const rows = (await tx.query(
        `select a.*, b.balance, b.total_in, b.total_out,
           b.settlements_count
         from public.financial_accounts_operational a
         join public.financial_account_balances b
           on b.company_id = a.company_id and b.account_id = a.id
         where a.company_id=$1
         order by a.is_active desc, a.name`,
        [ctx.companyId])).rows as any[];
      return { role, items: rows.map(shapeAccount) };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function saveFinanceAccount(
  db: Database, ctx: Ctx, input: FinanceAccountInput, id?: string,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const openingCents = centsOf(input.openingBalance ?? 0, false);
      const openingDate = input.openingDate
        ?? financeToday(nowOf(opts));
      const isActive = input.isActive ?? true;
      let row: any;
      if (id) {
        const current = (await tx.query(
          `select * from public.financial_accounts_operational
           where company_id=$1 and id=$2`,
          [ctx.companyId, id])).rows[0] as any;
        if (!current) throw new ApiError(404, "nao_encontrado");
        if (current.is_system) {
          throw new ApiError(409, "conta_sistema_protegida",
            "Conta \"A definir (integrações)\" é de sistema: "
            + "transfira o saldo para a conta real, sem renomear "
            + "nem desativar.");
        }
        const isDefault = input.isDefault ?? current.is_default;
        if (isDefault && !isActive) {
          throw new ApiError(409, "conta_padrao_inativa",
            "Conta padrão das integrações precisa estar ativa.");
        }
        if (isDefault) {
          await tx.query(
            `update public.financial_accounts set is_default=false
             where company_id=$1 and is_default and id<>$2`,
            [ctx.companyId, id]);
        }
        row = (await tx.query(
          `update public.financial_accounts
           set name=$3, kind=$4, opening_balance=$5, opening_date=$6,
             is_active=$7, is_default=$8, notes=$9
           where company_id=$1 and id=$2 returning id, is_default`,
          [ctx.companyId, id, input.name.trim(), input.kind,
            centsToNumeric(openingCents), openingDate,
            isActive, isDefault, input.notes ?? null])).rows[0];
      } else {
        const isDefault = input.isDefault ?? false;
        if (isDefault && !isActive) {
          throw new ApiError(409, "conta_padrao_inativa",
            "Conta padrão das integrações precisa estar ativa.");
        }
        if (isDefault) {
          await tx.query(
            `update public.financial_accounts set is_default=false
             where company_id=$1 and is_default`,
            [ctx.companyId]);
        }
        row = (await tx.query(
          `insert into public.financial_accounts(
             company_id, name, kind, opening_balance, opening_date,
             is_active, is_default, notes, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, is_default`,
          [ctx.companyId, input.name.trim(), input.kind,
            centsToNumeric(openingCents), openingDate,
            isActive, isDefault, input.notes ?? null,
            ctx.userId])).rows[0];
      }
      await audit(tx, ctx, id ? "update" : "create",
        "financial_accounts", row.id, {
          name: input.name, kind: input.kind,
          isDefault: row.is_default,
        });
      const withBalance = (await tx.query(
        `select a.*, b.balance, b.total_in, b.total_out,
           b.settlements_count
         from public.financial_accounts_operational a
         join public.financial_account_balances b
           on b.company_id = a.company_id and b.account_id = a.id
         where a.company_id=$1 and a.id=$2`,
        [ctx.companyId, row.id])).rows[0] as any;
      return shapeAccount(withBalance);
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function listFinanceCategories(db: Database, ctx: Ctx) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      // Viewer lê sem semear (ensure exige writer no banco).
      if (role !== "viewer") await ensureCategoriesTx(tx, ctx);
      const rows = (await tx.query(
        `select * from public.financial_categories
         where company_id=$1
         order by kind, sort_order, name`,
        [ctx.companyId])).rows as any[];
      return { role, items: rows.map(shapeCategory) };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function saveFinanceCategory(
  db: Database, ctx: Ctx, input: FinanceCategoryInput, id?: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      await ensureCategoriesTx(tx, ctx);
      let row: any;
      if (id) {
        row = (await tx.query(
          `update public.financial_categories
           set name=$3, kind=$4, parent_id=$5, sort_order=$6,
             is_active=$7
           where company_id=$1 and id=$2 returning *`,
          [ctx.companyId, id, input.name.trim(), input.kind,
            input.parentId ?? null, input.sortOrder ?? 0,
            input.isActive ?? true])).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        row = (await tx.query(
          `insert into public.financial_categories(
             company_id, parent_id, kind, name, sort_order, is_active,
             created_by)
           values ($1,$2,$3,$4,$5,$6,$7) returning *`,
          [ctx.companyId, input.parentId ?? null, input.kind,
            input.name.trim(), input.sortOrder ?? 0,
            input.isActive ?? true, ctx.userId])).rows[0];
      }
      await audit(tx, ctx, id ? "update" : "create",
        "financial_categories", row.id,
        { name: input.name, kind: input.kind });
      return shapeCategory(row);
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ------------------------------------------------------------ títulos
export async function listFinanceEntries(
  db: Database, ctx: Ctx,
  o: { kind?: string; status?: string; q?: string;
    page?: number; pageSize?: number } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      const page = o.page ?? 1;
      const pageSize = o.pageSize ?? 50;
      const params: unknown[] = [ctx.companyId, `%${o.q ?? ""}%`];
      let where = `e.company_id=$1
        and (e.description ilike $2
          or coalesce(e.counterparty_name,'') ilike $2
          or coalesce(cu.name,'') ilike $2
          or coalesce(su.name,'') ilike $2)`;
      if (o.kind) { params.push(o.kind); where += ` and e.kind=$${params.length}`; }
      if (o.status) {
        params.push(o.status);
        where += ` and b.derived_status=$${params.length}`;
      }
      const total = Number((await tx.query(
        `select count(*) as total
         from public.financial_entries e
         join public.financial_entry_balances b
           on b.company_id = e.company_id and b.entry_id = e.id
         left join public.customers_operational cu
           on cu.company_id = e.company_id and cu.id = e.customer_id
         left join public.suppliers_operational su
           on su.company_id = e.company_id and su.id = e.supplier_id
         where ${where}`, params)).rows[0]?.total ?? 0);
      const rows = (await tx.query(
        `${ENTRY_SELECT} where ${where}
         order by e.due_date, e.created_at
         limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, pageSize, (page - 1) * pageSize])).rows as any[];
      return {
        role, items: rows.map(shapeEntry), total, page, pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function getFinanceEntry(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      const entry = await entryTx(tx, ctx, id);
      if (!entry) throw new ApiError(404, "nao_encontrado");
      const allocations = (await tx.query(
        `select al.amount, s.id as settlement_id, s.direction,
           s.settlement_kind, s.settled_at, s.method,
           a.name as account_name
         from public.financial_settlement_allocations al
         join public.financial_settlements s
           on s.company_id = al.company_id and s.id = al.settlement_id
         join public.financial_accounts_operational a
           on a.company_id = s.company_id and a.id = s.account_id
         where al.company_id=$1 and al.entry_id=$2
         order by s.settled_at, s.created_at`,
        [ctx.companyId, id])).rows as any[];
      return {
        role, ...entry,
        allocations: allocations.map((a) => ({
          settlementId: a.settlement_id, direction: a.direction,
          settlementKind: a.settlement_kind,
          settledAt: iso(a.settled_at), method: a.method,
          accountName: a.account_name,
          amountCents: toCents(String(a.amount)),
          amount: fromCents(toCents(String(a.amount))),
        })),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function createFinanceEntry(
  db: Database, ctx: Ctx, input: FinanceEntryInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // título/baixa manual: liberação financeira ou owner/admin
      await ensureCategoriesTx(tx, ctx);
      const amountCents = centsOf(input.amount);
      const hash = payloadHash({
        kind: input.kind, description: input.description.trim(),
        categoryId: input.categoryId ?? null,
        customerId: input.customerId ?? null,
        supplierId: input.supplierId ?? null,
        counterpartyName: input.counterpartyName ?? null,
        accrualDate: input.accrualDate, dueDate: input.dueDate,
        amountCents, notes: input.notes ?? null,
      });
      const existing = (await tx.query(
        `select id, payload_hash from public.financial_entries
         where company_id=$1 and idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return { entry: await entryTx(tx, ctx, existing.id),
          replayed: true };
      }
      await checkCategoryTx(tx, ctx, input.categoryId,
        categoryKindsForEntry(input.kind));
      const row = (await tx.query(
        `insert into public.financial_entries(
           company_id, kind, description, category_id, customer_id,
           supplier_id, counterparty_name, accrual_date, due_date,
           amount, origin, notes, idempotency_key, payload_hash,
           created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual',$11,$12,$13,$14)
         returning id`,
        [ctx.companyId, input.kind, input.description.trim(),
          input.categoryId ?? null, input.customerId ?? null,
          input.supplierId ?? null, input.counterpartyName ?? null,
          input.accrualDate, input.dueDate,
          centsToNumeric(amountCents), input.notes ?? null,
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "create", "financial_entries", row.id, {
        kind: input.kind, amountCents, dueDate: input.dueDate,
      });
      return { entry: await entryTx(tx, ctx, row.id), replayed: false };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function updateFinanceEntry(
  db: Database, ctx: Ctx, id: string, input: FinanceEntryUpdateInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // título/baixa manual: liberação financeira ou owner/admin
      const current = await entryTx(tx, ctx, id);
      if (!current) throw new ApiError(404, "nao_encontrado");
      if (current.status === "cancelado") {
        throw new ApiError(409, "titulo_cancelado",
          "Título cancelado não recebe edição.");
      }
      if (current.integrationRole
        && current.integrationRole !== "compra_titulo") {
        throw new ApiError(409, "lancamento_espelhado",
          "Título espelhado da integração não é editável no "
          + "financeiro: corrija na origem (encomenda/compra).");
      }
      const mirroredOrderParcel = !!current.installmentGroupId
        && !!current.salesOrderId;
      if (mirroredOrderParcel) {
        throw new ApiError(409, "lancamento_espelhado",
          "Parcela de encomenda não é editável no financeiro: "
          + "pagamento entra pela encomenda e renegociação é pelo "
          + "grupo de parcelas.");
      }
      const mirroredPurchaseParcel = !!current.installmentGroupId
        && !!current.goodsReceiptId;
      const next = {
        description: input.description?.trim() ?? current.description,
        categoryId: input.categoryId !== undefined
          ? input.categoryId : current.categoryId,
        customerId: input.customerId !== undefined
          ? input.customerId : current.customerId,
        supplierId: input.supplierId !== undefined
          ? input.supplierId : current.supplierId,
        counterpartyName: input.counterpartyName !== undefined
          ? input.counterpartyName : current.counterpartyName,
        accrualDate: input.accrualDate ?? current.accrualDate,
        dueDate: input.dueDate ?? current.dueDate,
        amountCents: input.amount !== undefined
          ? centsOf(input.amount) : current.amountCents,
        notes: input.notes !== undefined ? input.notes : current.notes,
      };
      if (next.customerId && next.supplierId) {
        throw new ApiError(400, "dados_invalidos",
          "Título é de cliente ou de fornecedor, não dos dois.");
      }
      if ((current.integrationRole === "compra_titulo"
          || mirroredPurchaseParcel)
        && (next.amountCents !== current.amountCents
          || next.accrualDate !== current.accrualDate
          || next.categoryId !== current.categoryId
          || next.customerId !== current.customerId
          || next.supplierId !== current.supplierId
          || next.counterpartyName !== current.counterpartyName)) {
        throw new ApiError(409, "lancamento_espelhado",
          "Título de compra espelhado só aceita ajustar "
          + "vencimento, descrição e notas no financeiro.");
      }
      // Previsão de recorrência variável: valor/vencimento editáveis
      // antes do vencimento; depois, só junto da confirmação do
      // valor real (isEstimate=false), nunca como previsão eterna.
      const confirmingEstimate = current.isEstimate
        && input.isEstimate === false;
      if (input.isEstimate === true && !current.isEstimate) {
        throw new ApiError(409, "previsao_invalida",
          "Título confirmado não volta a ser previsão.");
      }
      if (current.isEstimate
        && (next.amountCents !== current.amountCents
          || next.dueDate !== current.dueDate)
        && financeToday(nowOf(opts)) > current.dueDate!
        && !confirmingEstimate) {
        throw new ApiError(409, "previsao_vencida",
          "Previsão vencida só muda junto da confirmação do valor "
          + "real (confirmar previsão).");
      }
      const coreChanged = next.amountCents !== current.amountCents
        || next.dueDate !== current.dueDate
        || next.accrualDate !== current.accrualDate
        || next.categoryId !== current.categoryId
        || next.customerId !== current.customerId
        || next.supplierId !== current.supplierId;
      if (coreChanged && current.allocatedCents !== 0
        && current.integrationRole !== "compra_titulo") {
        throw new ApiError(409, "titulo_com_baixa",
          "Título com baixa não muda valor/vencimento/categoria: "
          + "estorne a baixa ou lance um título complementar.");
      }
      await checkCategoryTx(tx, ctx, next.categoryId,
        categoryKindsForEntry(current.kind as "receber" | "pagar"));
      await tx.query(
        `update public.financial_entries
         set description=$3, category_id=$4, customer_id=$5,
           supplier_id=$6, counterparty_name=$7, accrual_date=$8,
           due_date=$9, amount=$10, notes=$11, is_estimate=$12
         where company_id=$1 and id=$2`,
        [ctx.companyId, id, next.description, next.categoryId,
          next.customerId, next.supplierId, next.counterpartyName,
          next.accrualDate, next.dueDate,
          centsToNumeric(next.amountCents), next.notes,
          confirmingEstimate ? false : current.isEstimate]);
      await audit(tx, ctx, "update", "financial_entries", id, {
        amountCents: next.amountCents, dueDate: next.dueDate,
      });
      return entryTx(tx, ctx, id);
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function cancelFinanceEntry(
  db: Database, ctx: Ctx, id: string,
  input: FinanceCancelEntryInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const current = await entryTx(tx, ctx, id);
      if (!current) throw new ApiError(404, "nao_encontrado");
      if (current.status === "cancelado") {
        throw new ApiError(409, "titulo_cancelado",
          "Título já está cancelado.");
      }
      if (current.integrationRole) {
        throw new ApiError(409, "lancamento_espelhado",
          "Título espelhado não cancela no financeiro: cancele/"
          + "estorne na origem.");
      }
      if (current.installmentGroupId) {
        throw new ApiError(409, "parcela_grupo_ativo",
          "Parcela não cancela sozinha: renegocie o grupo de "
          + "parcelas (histórico fica registrado).");
      }
      if (current.allocatedCents !== 0) {
        throw new ApiError(409, "titulo_com_baixa",
          "Título com baixa não cancela: estorne a baixa primeiro.");
      }
      await tx.query(
        `update public.financial_entries
         set cancelled_at=$3, cancelled_by=$4, cancellation_reason=$5
         where company_id=$1 and id=$2 and cancelled_at is null`,
        [ctx.companyId, id, nowOf(opts).toISOString(), ctx.userId,
          input.reason.trim()]);
      await audit(tx, ctx, "cancel", "financial_entries", id, {
        reason: input.reason.trim(),
      });
      return entryTx(tx, ctx, id);
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ------------------------------------------------------------- baixas
export async function listFinanceSettlements(
  db: Database, ctx: Ctx,
  o: { accountId?: string; page?: number; pageSize?: number } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      const page = o.page ?? 1;
      const pageSize = o.pageSize ?? 50;
      const params: unknown[] = [ctx.companyId];
      let where = `s.company_id=$1`;
      if (o.accountId) {
        params.push(o.accountId);
        where += ` and s.account_id=$${params.length}`;
      }
      const total = Number((await tx.query(
        `select count(*) as total from public.financial_settlements s
         where ${where}`, params)).rows[0]?.total ?? 0);
      const rows = (await tx.query(
        `${SETTLEMENT_SELECT} where ${where}
         order by s.settled_at desc, s.created_at desc
         limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, pageSize, (page - 1) * pageSize])).rows as any[];
      return {
        role, items: rows.map(shapeSettlement), total, page, pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function getFinanceSettlement(
  db: Database, ctx: Ctx, id: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      const settlement = await settlementTx(tx, ctx, id);
      if (!settlement) throw new ApiError(404, "nao_encontrado");
      return { role, ...settlement };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function createFinanceSettlement(
  db: Database, ctx: Ctx, input: FinanceSettlementInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // título/baixa manual: liberação financeira ou owner/admin
      await ensureCategoriesTx(tx, ctx);
      const amountCents = centsOf(input.amount);
      const allocations = (input.allocations ?? []).map((a) => ({
        entryId: a.entryId, amountCents: centsOf(a.amount),
      })).sort((a, b) => a.entryId.localeCompare(b.entryId));
      const settledAt = input.settledAt
        ? new Date(input.settledAt) : nowOf(opts);
      if (settledAt.getTime() > nowOf(opts).getTime() + 24 * 3600 * 1000) {
        throw new ApiError(400, "baixa_data_futura",
          "Data da baixa não pode ser futura: título a vencer é o "
          + "previsto, baixa é dinheiro realizado.");
      }
      const hash = payloadHash({
        accountId: input.accountId, direction: input.direction,
        amountCents,
        settledAt: input.settledAt ?? null, method: input.method,
        description: input.description ?? null,
        categoryId: input.categoryId ?? null,
        customerId: input.customerId ?? null,
        supplierId: input.supplierId ?? null,
        counterpartyName: input.counterpartyName ?? null,
        externalReference: input.externalReference ?? null,
        notes: input.notes ?? null, allocations,
      });
      const existing = (await tx.query(
        `select id, payload_hash from public.financial_settlements
         where company_id=$1 and idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return { settlement: await settlementTx(tx, ctx, existing.id),
          replayed: true };
      }
      const account = (await tx.query(
        `select is_active from public.financial_accounts_operational
         where company_id=$1 and id=$2`,
        [ctx.companyId, input.accountId])).rows[0] as any;
      if (!account) throw new ApiError(400, "vinculo_invalido",
        "Conta não encontrada nesta empresa.");
      if (!account.is_active) throw new ApiError(409, "conta_inativa",
        "Conta inativa não recebe lançamento novo.");
      await checkCategoryTx(tx, ctx, input.categoryId,
        categoryKindsForSettlement(input.direction));
      // Valida alocações no domínio antes de gravar (trigger repete).
      let advanceCents = amountCents;
      if (allocations.length) {
        const ids = allocations.map((a) => a.entryId);
        const entryRows = (await tx.query(
          `${ENTRY_SELECT} where e.company_id=$1 and e.id = any($2::uuid[])`,
          [ctx.companyId, ids])).rows as any[];
        const entries = entryRows.map((r) => {
          const s = shapeEntry(r);
          return {
            id: s.id, kind: s.kind as "receber" | "pagar",
            amountCents: s.amountCents,
            allocatedCents: s.allocatedCents,
            cancelled: s.status === "cancelado",
          };
        });
        const mirroredBlocked = entryRows.some((r) =>
          ["encomenda_titulo", "encomenda_reembolso",
            "taxa_pagamento"].includes(r.integration_role)
          || (!!r.installment_group_id && !!r.sales_order_id));
        if (mirroredBlocked) {
          throw new ApiError(409, "lancamento_espelhado",
            "Pagamento/reembolso de encomenda só entra pela "
            + "encomenda (Fase 5), nunca como baixa manual.");
        }
        try {
          advanceCents = planAllocations({
            direction: input.direction, settlementCents: amountCents,
            allocations, entries,
          }).advanceCents;
        } catch (e) {
          if (e instanceof FinanceError) {
            throw new ApiError(409, e.code, e.message);
          }
          throw e;
        }
      }
      const row = (await tx.query(
        `insert into public.financial_settlements(
           company_id, account_id, direction, settlement_kind, amount,
           settled_at, method, description, category_id, customer_id,
           supplier_id, counterparty_name, external_reference, notes,
           idempotency_key, payload_hash, created_by)
         values ($1,$2,$3,'normal',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
           $14,$15,$16)
         returning id`,
        [ctx.companyId, input.accountId, input.direction,
          centsToNumeric(amountCents), settledAt.toISOString(),
          input.method, input.description ?? null,
          input.categoryId ?? null, input.customerId ?? null,
          input.supplierId ?? null, input.counterpartyName ?? null,
          input.externalReference ?? null, input.notes ?? null,
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      for (const a of allocations) {
        await tx.query(
          `insert into public.financial_settlement_allocations(
             company_id, settlement_id, entry_id, amount, created_by)
           values ($1,$2,$3,$4,$5)`,
          [ctx.companyId, row.id, a.entryId,
            centsToNumeric(a.amountCents), ctx.userId]);
      }
      await audit(tx, ctx, "create", "financial_settlements", row.id, {
        direction: input.direction, amountCents, advanceCents,
        allocations: allocations.length,
      });
      return { settlement: await settlementTx(tx, ctx, row.id),
        replayed: false };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Estorna uma baixa (total ou parcial): baixa inversa ligada à
 * original, espelhando as alocações proporcionalmente ao valor
 * estornado — alocações inteiras primeiro na ordem de vencimento,
 * resíduo na última. Transferência estorna as duas pernas.
 */
export async function reverseFinanceSettlement(
  db: Database, ctx: Ctx, id: string,
  input: FinanceReverseSettlementInput, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireAdmin(role);
      const original = await settlementTx(tx, ctx, id);
      if (!original) throw new ApiError(404, "nao_encontrado");
      if (original.settlementKind === "estorno") {
        throw new ApiError(409, "estorno_de_estorno",
          "Estorno não se estorna: lance uma nova baixa.");
      }
      if (original.integrationRole) {
        throw new ApiError(409, "lancamento_espelhado",
          "Baixa espelhada não estorna no financeiro: estorne o "
          + "pagamento na encomenda.");
      }
      // Transferência: estorna o par inteiro, uma única vez.
      if (original.settlementKind === "transferencia") {
        return reverseTransferTx(tx, ctx, original, input, opts);
      }
      const settledAt = input.settledAt
        ? new Date(input.settledAt) : nowOf(opts);
      // Hash usa o valor pedido (null = restante): no retry o
      // restante já mudou, mas o conteúdo pedido é o mesmo.
      const hash = payloadHash({
        reversalOfId: id,
        amountCents: input.amount !== undefined
          ? centsOf(input.amount) : null,
        reason: input.reason.trim(),
        settledAt: input.settledAt ?? null,
      });
      const existing = (await tx.query(
        `select id, payload_hash from public.financial_settlements
         where company_id=$1 and idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return { settlement: await settlementTx(tx, ctx, existing.id),
          replayed: true };
      }
      const remaining = reversalRemainingCents(
        original.amountCents, original.reversedCents ?? 0);
      const amountCents = input.amount !== undefined
        ? centsOf(input.amount) : remaining;
      if (amountCents <= 0 || amountCents > remaining) {
        throw new ApiError(409, "estorno_maior_que_original",
          "Estorno maior que o restante da baixa original.");
      }
      const reversal = await insertReversalTx(tx, ctx, {
        original, amountCents, reason: input.reason.trim(),
        settledAt, idempotencyKey: input.idempotencyKey, hash,
      });
      await audit(tx, ctx, "reverse", "financial_settlements",
        reversal.id, { reversalOfId: id, amountCents });
      return { settlement: await settlementTx(tx, ctx, reversal.id),
        replayed: false };
    });
  } catch (e) { mapFinanceDbError(e); }
}

export async function insertReversalTx(
  tx: Tx, ctx: Ctx,
  o: {
    original: any; amountCents: number; reason: string;
    settledAt: Date; idempotencyKey: string; hash: string;
  },
) {
  const { original } = o;
  const row = (await tx.query(
    `insert into public.financial_settlements(
       company_id, account_id, direction, settlement_kind, amount,
       settled_at, method, description, category_id, customer_id,
       supplier_id, counterparty_name, reversal_of_id, reversal_reason,
       idempotency_key, payload_hash, created_by)
     values ($1,$2,$3,'estorno',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
       $14,$15,$16)
     returning id`,
    [ctx.companyId, original.accountId,
      original.direction === "entrada" ? "saida" : "entrada",
      centsToNumeric(o.amountCents), o.settledAt.toISOString(),
      original.method,
      `Estorno: ${original.description ?? "baixa"}`.slice(0, 200),
      original.categoryId, original.customerId, original.supplierId,
      original.counterpartyName, original.id, o.reason,
      o.idempotencyKey, o.hash, ctx.userId])).rows[0] as any;
  // Espelha alocações: quanto do estorno corresponde a títulos (o
  // resto é adiantamento devolvido). Alocado líquido original limita.
  const allocations = (original.allocations ?? []) as any[];
  const alreadyReversedAlloc = (await tx.query(
    `select al.entry_id, coalesce(sum(al.amount),0) as total
     from public.financial_settlement_allocations al
     join public.financial_settlements r
       on r.company_id = al.company_id and r.id = al.settlement_id
     where al.company_id=$1 and r.reversal_of_id=$2
     group by al.entry_id`,
    [ctx.companyId, original.id])).rows as any[];
  const reversedByEntry = new Map(alreadyReversedAlloc.map((r) => [
    r.entry_id, toCents(String(r.total))]));
  const advanceNet = original.advanceCents ?? 0;
  let toAllocate = Math.max(o.amountCents - advanceNet, 0);
  // Estorno parcial primeiro consome o adiantamento (dinheiro sem
  // título volta sem reabrir título); o excedente reabre títulos.
  for (const a of allocations) {
    if (toAllocate <= 0) break;
    const available = a.amountCents
      - (reversedByEntry.get(a.entryId) ?? 0);
    const amount = Math.min(available, toAllocate);
    if (amount <= 0) continue;
    await tx.query(
      `insert into public.financial_settlement_allocations(
         company_id, settlement_id, entry_id, amount, created_by)
       values ($1,$2,$3,$4,$5)`,
      [ctx.companyId, row.id, a.entryId, centsToNumeric(amount),
        ctx.userId]);
    toAllocate -= amount;
  }
  return row;
}

async function reverseTransferTx(
  tx: Tx, ctx: Ctx, original: any,
  input: FinanceReverseSettlementInput, opts?: FinanceOpts,
) {
  const transfer = (await tx.query(
    `select * from public.financial_transfers
     where company_id=$1
       and (out_settlement_id=$2 or in_settlement_id=$2)`,
    [ctx.companyId, original.id])).rows[0] as any;
  if (!transfer) throw new ApiError(409, "transferencia_invalida",
    "Perna de transferência sem transferência correspondente.");
  if (input.amount !== undefined
    && centsOf(input.amount) !== toCents(String(transfer.amount))) {
    throw new ApiError(409, "estorno_transferencia_total",
      "Transferência só estorna inteira, as duas pernas juntas.");
  }
  const settledAt = input.settledAt
    ? new Date(input.settledAt) : nowOf(opts);
  const hash = payloadHash({
    reversalOfTransferId: transfer.id, reason: input.reason.trim(),
    settledAt: input.settledAt ?? null,
  });
  const existing = (await tx.query(
    `select id, payload_hash from public.financial_settlements
     where company_id=$1 and idempotency_key=$2`,
    [ctx.companyId, input.idempotencyKey])).rows[0] as any;
  if (existing) {
    if (existing.payload_hash !== hash) {
      throw new ApiError(409, "chave_idempotencia_reutilizada",
        "Chave de idempotência já usada com outro conteúdo.");
    }
    return { settlement: await settlementTx(tx, ctx, existing.id),
      replayed: true };
  }
  const legs = [];
  for (const legId of [transfer.out_settlement_id,
    transfer.in_settlement_id]) {
    const leg = await settlementTx(tx, ctx, legId);
    if (!leg || (leg.reversedCents ?? 0) > 0) {
      throw new ApiError(409, "transferencia_ja_estornada",
        "Transferência já estornada.");
    }
    legs.push(leg);
  }
  const created = [];
  for (const [i, leg] of legs.entries()) {
    const reversal = await insertReversalTx(tx, ctx, {
      original: leg, amountCents: leg.amountCents,
      reason: input.reason.trim(), settledAt,
      idempotencyKey: i === 0
        ? input.idempotencyKey
        : `${input.idempotencyKey}:perna2`.slice(0, 200),
      hash,
    });
    created.push(reversal.id);
  }
  await audit(tx, ctx, "reverse", "financial_transfers", transfer.id, {
    reason: input.reason.trim(),
  });
  return { settlement: await settlementTx(tx, ctx, created[0]),
    replayed: false, transferId: transfer.id };
}

/**
 * Aloca adiantamento já recebido/pago (sobra de uma baixa anterior)
 * a um título, sem novo movimento de caixa.
 */
export async function allocateFinanceAdvance(
  db: Database, ctx: Ctx, settlementId: string,
  input: FinanceAllocateAdvanceInput,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // título/baixa manual: liberação financeira ou owner/admin
      const settlement = await settlementTx(tx, ctx, settlementId);
      if (!settlement) throw new ApiError(404, "nao_encontrado");
      if (settlement.settlementKind !== "normal") {
        throw new ApiError(409, "adiantamento_invalido",
          "Só baixa normal tem adiantamento alocável.");
      }
      if (settlement.integrationRole) {
        throw new ApiError(409, "lancamento_espelhado",
          "Adiantamento espelhado de encomenda é alocado pela "
          + "própria integração, não manualmente.");
      }
      const amountCents = centsOf(input.amount);
      if (amountCents > (settlement.advanceCents ?? 0)) {
        throw new ApiError(409, "adiantamento_insuficiente",
          "Valor maior que o adiantamento disponível nesta baixa.");
      }
      const entry = await entryTx(tx, ctx, input.entryId);
      if (!entry) throw new ApiError(404, "nao_encontrado");
      if ((entry.integrationRole
          && entry.integrationRole !== "compra_titulo"
          && entry.integrationRole !== "compra_credito")
        || (entry.installmentGroupId && entry.salesOrderId)) {
        throw new ApiError(409, "lancamento_espelhado",
          "Título espelhado de encomenda não recebe alocação manual.");
      }
      try {
        planAllocations({
          direction: settlement.direction as "entrada" | "saida",
          settlementCents: amountCents,
          allocations: [{ entryId: entry.id, amountCents }],
          entries: [{
            id: entry.id, kind: entry.kind as "receber" | "pagar",
            amountCents: entry.amountCents,
            allocatedCents: entry.allocatedCents,
            cancelled: entry.status === "cancelado",
          }],
        });
      } catch (e) {
        if (e instanceof FinanceError) {
          throw new ApiError(409, e.code, e.message);
        }
        throw e;
      }
      const existingAlloc = (await tx.query(
        `select id from public.financial_settlement_allocations
         where company_id=$1 and settlement_id=$2 and entry_id=$3`,
        [ctx.companyId, settlementId, input.entryId])).rows[0];
      if (existingAlloc) {
        throw new ApiError(409, "alocacao_duplicada",
          "Esta baixa já tem alocação para o título; use uma nova "
          + "baixa ou aloque o adiantamento a outro título.");
      }
      await tx.query(
        `insert into public.financial_settlement_allocations(
           company_id, settlement_id, entry_id, amount, created_by)
         values ($1,$2,$3,$4,$5)`,
        [ctx.companyId, settlementId, input.entryId,
          centsToNumeric(amountCents), ctx.userId]);
      await audit(tx, ctx, "allocate_advance",
        "financial_settlements", settlementId, {
          entryId: input.entryId, amountCents,
        });
      return {
        settlement: await settlementTx(tx, ctx, settlementId),
        entry: await entryTx(tx, ctx, input.entryId),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ------------------------------------------------------- transferências
export async function createFinanceTransfer(
  db: Database, ctx: Ctx, input: FinanceTransferInput,
  opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      requireFinancial(tx); // título/baixa manual: liberação financeira ou owner/admin
      const amountCents = centsOf(input.amount);
      const transferredAt = input.transferredAt
        ? new Date(input.transferredAt) : nowOf(opts);
      if (transferredAt.getTime()
        > nowOf(opts).getTime() + 24 * 3600 * 1000) {
        throw new ApiError(400, "baixa_data_futura",
          "Data da transferência não pode ser futura.");
      }
      const hash = payloadHash({
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId, amountCents,
        transferredAt: input.transferredAt ?? null,
        description: input.description ?? null,
      });
      const existing = (await tx.query(
        `select * from public.financial_transfers
         where company_id=$1 and idempotency_key=$2`,
        [ctx.companyId, input.idempotencyKey])).rows[0] as any;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new ApiError(409, "chave_idempotencia_reutilizada",
            "Chave de idempotência já usada com outro conteúdo.");
        }
        return { transfer: shapeTransfer(existing), replayed: true };
      }
      const accounts = (await tx.query(
        `select id, is_active from public.financial_accounts_operational
         where company_id=$1 and id = any($2::uuid[])`,
        [ctx.companyId,
          [input.fromAccountId, input.toAccountId]])).rows as any[];
      if (accounts.length !== 2) {
        throw new ApiError(400, "vinculo_invalido",
          "Conta não encontrada nesta empresa.");
      }
      if (accounts.some((a) => !a.is_active)) {
        throw new ApiError(409, "conta_inativa",
          "Conta inativa não recebe transferência.");
      }
      const description = input.description ?? "Transferência entre contas";
      const legs: string[] = [];
      for (const leg of [
        { accountId: input.fromAccountId, direction: "saida",
          suffix: ":saida" },
        { accountId: input.toAccountId, direction: "entrada",
          suffix: ":entrada" },
      ]) {
        const row = (await tx.query(
          `insert into public.financial_settlements(
             company_id, account_id, direction, settlement_kind, amount,
             settled_at, method, description, idempotency_key,
             payload_hash, created_by)
           values ($1,$2,$3,'transferencia',$4,$5,'transferencia',$6,
             $7,$8,$9)
           returning id`,
          [ctx.companyId, leg.accountId, leg.direction,
            centsToNumeric(amountCents), transferredAt.toISOString(),
            description,
            `${input.idempotencyKey}${leg.suffix}`.slice(0, 200),
            hash, ctx.userId])).rows[0] as any;
        legs.push(row.id);
      }
      const transfer = (await tx.query(
        `insert into public.financial_transfers(
           company_id, from_account_id, to_account_id,
           out_settlement_id, in_settlement_id, amount, transferred_at,
           description, idempotency_key, payload_hash, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
        [ctx.companyId, input.fromAccountId, input.toAccountId,
          legs[0], legs[1], centsToNumeric(amountCents),
          transferredAt.toISOString(), input.description ?? null,
          input.idempotencyKey, hash, ctx.userId])).rows[0] as any;
      await audit(tx, ctx, "create", "financial_transfers", transfer.id, {
        amountCents, fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
      });
      return { transfer: shapeTransfer(transfer), replayed: false };
    });
  } catch (e) { mapFinanceDbError(e); }
}

function shapeTransfer(r: any) {
  const amountCents = toCents(String(r.amount));
  return {
    id: r.id, fromAccountId: r.from_account_id,
    toAccountId: r.to_account_id,
    fromAccountName: r.from_account_name ?? null,
    toAccountName: r.to_account_name ?? null,
    outSettlementId: r.out_settlement_id,
    inSettlementId: r.in_settlement_id,
    amount: fromCents(amountCents), amountCents,
    transferredAt: iso(r.transferred_at), description: r.description,
    createdAt: iso(r.created_at),
  };
}

export async function listFinanceTransfers(
  db: Database, ctx: Ctx, o: { page?: number; pageSize?: number } = {},
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      const page = o.page ?? 1;
      const pageSize = o.pageSize ?? 50;
      const total = Number((await tx.query(
        `select count(*) as total from public.financial_transfers
         where company_id=$1`, [ctx.companyId])).rows[0]?.total ?? 0);
      const rows = (await tx.query(
        `select t.*, fa.name as from_account_name,
           ta.name as to_account_name
         from public.financial_transfers t
         join public.financial_accounts_operational fa
           on fa.company_id = t.company_id and fa.id = t.from_account_id
         join public.financial_accounts_operational ta
           on ta.company_id = t.company_id and ta.id = t.to_account_id
         where t.company_id=$1
         order by t.transferred_at desc, t.created_at desc
         limit $2 offset $3`,
        [ctx.companyId, pageSize, (page - 1) * pageSize])).rows as any[];
      return {
        role, items: rows.map(shapeTransfer), total, page, pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

// ------------------------------------------------- visão geral e fluxo
export async function getFinanceOverview(
  db: Database, ctx: Ctx, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      await ensureCategoriesTx(tx, ctx);
      // Etapa 3: quem pode escrever dispara a geração idempotente
      // das recorrências até o horizonte e a sincronização das
      // notificações de vencimento/atraso (mesmo padrão das
      // notificações internas; viewer só lê).
      if (role !== "viewer") {
        const { syncFinanceScheduleTx } =
          await import("@/lib/repositories/finance-schedule");
        await syncFinanceScheduleTx(tx, ctx, nowOf(opts));
      }
      const today = financeToday(nowOf(opts));
      const accounts = (await tx.query(
        `select a.*, b.balance, b.total_in, b.total_out,
           b.settlements_count
         from public.financial_accounts_operational a
         join public.financial_account_balances b
           on b.company_id = a.company_id and b.account_id = a.id
         where a.company_id=$1
         order by a.is_active desc, a.name`,
        [ctx.companyId])).rows as any[];
      const categories = (await tx.query(
        `select * from public.financial_categories
         where company_id=$1 order by kind, sort_order, name`,
        [ctx.companyId])).rows as any[];
      const openRows = (await tx.query(
        `${ENTRY_SELECT}
         where e.company_id=$1 and e.cancelled_at is null
           and b.open_amount > 0
         order by e.due_date, e.created_at`,
        [ctx.companyId])).rows as any[];
      const openEntries = openRows.map(shapeEntry);
      const shapedAccounts = accounts.map(shapeAccount);
      const balanceCents = shapedAccounts
        .filter((a) => a.isActive)
        .reduce((acc, a) => acc + (a.balanceCents ?? 0), 0);
      const forecast = forecastCashFlow({
        balanceCents, today,
        entries: openEntries.map((e) => ({
          kind: e.kind as "receber" | "pagar",
          dueDate: e.dueDate!, openCents: e.openCents,
        })),
      });
      const advanceRows = (await tx.query(
        `${SETTLEMENT_SELECT}
         where s.company_id=$1 and s.settlement_kind='normal'
           and b.advance_amount > 0
         order by s.settled_at, s.created_at`,
        [ctx.companyId])).rows as any[];
      const recentRows = (await tx.query(
        `${SETTLEMENT_SELECT} where s.company_id=$1
         order by s.settled_at desc, s.created_at desc limit 30`,
        [ctx.companyId])).rows as any[];
      return {
        role, today,
        accounts: shapedAccounts,
        categories: categories.map(shapeCategory),
        openEntries,
        overdueEntries: openEntries.filter((e) => e.dueDate! < today),
        dueTodayEntries: openEntries.filter((e) => e.dueDate === today),
        advances: advanceRows.map(shapeSettlement),
        recentSettlements: recentRows.map(shapeSettlement),
        forecast,
        totals: {
          balanceCents,
          receivableOpenCents: openEntries
            .filter((e) => e.kind === "receber")
            .reduce((a, e) => a + e.openCents, 0),
          payableOpenCents: openEntries
            .filter((e) => e.kind === "pagar")
            .reduce((a, e) => a + e.openCents, 0),
          advanceInCents: advanceRows
            .filter((r) => r.direction === "entrada")
            .reduce((a, r) => a + toCents(String(r.advance_amount)), 0),
          advanceOutCents: advanceRows
            .filter((r) => r.direction === "saida")
            .reduce((a, r) => a + toCents(String(r.advance_amount)), 0),
        },
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

/**
 * Fluxo de caixa realizado (por dia, no período) e previsto
 * (vencimentos futuros sobre o saldo). Transferência é neutra.
 * Relatório de resultado/competência é a etapa 4.
 */
export async function getFinanceCashFlow(
  db: Database, ctx: Ctx,
  o: { from?: string; to?: string } = {}, opts?: FinanceOpts,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireFinancial(tx); // matriz: caixa/títulos só com liberação
      const today = financeToday(nowOf(opts));
      const params: unknown[] = [ctx.companyId];
      let where = `company_id=$1`;
      if (o.from) {
        params.push(o.from);
        where += ` and (settled_at at time zone 'America/Recife')::date
          >= $${params.length}::date`;
      }
      if (o.to) {
        params.push(o.to);
        where += ` and (settled_at at time zone 'America/Recife')::date
          <= $${params.length}::date`;
      }
      const rows = (await tx.query(
        `select direction, settlement_kind, amount,
           (settled_at at time zone 'America/Recife')::date as day
         from public.financial_settlements
         where ${where}
         order by settled_at, created_at`, params)).rows as any[];
      const settlements = rows.map((r) => ({
        direction: r.direction as "entrada" | "saida",
        settlementKind: r.settlement_kind as
          "normal" | "estorno" | "transferencia",
        amountCents: toCents(String(r.amount)),
        day: dateStr(r.day)!,
      }));
      const byDay = new Map<string, typeof settlements>();
      for (const s of settlements) {
        const list = byDay.get(s.day) ?? [];
        list.push(s);
        byDay.set(s.day, list);
      }
      const realized = [...byDay.keys()].sort().map((day) => ({
        date: day, ...summarizeCashFlow(byDay.get(day)!),
      }));
      const overview = await getFinanceOverviewTx(tx, ctx, today);
      return {
        role, today, from: o.from ?? null, to: o.to ?? null,
        realized,
        realizedTotals: summarizeCashFlow(settlements),
        balanceCents: overview.balanceCents,
        forecast: overview.forecast,
      };
    });
  } catch (e) { mapFinanceDbError(e); }
}

async function getFinanceOverviewTx(tx: Tx, ctx: Ctx, today: string) {
  const balanceRow = (await tx.query(
    `select coalesce(sum(b.balance),0) as balance
     from public.financial_accounts_operational a
     join public.financial_account_balances b
       on b.company_id = a.company_id and b.account_id = a.id
     where a.company_id=$1 and a.is_active`,
    [ctx.companyId])).rows[0] as any;
  const balanceCents = toCents(String(balanceRow.balance));
  const openRows = (await tx.query(
    `select e.kind, e.due_date, b.open_amount
     from public.financial_entries e
     join public.financial_entry_balances b
       on b.company_id = e.company_id and b.entry_id = e.id
     where e.company_id=$1 and e.cancelled_at is null
       and b.open_amount > 0`,
    [ctx.companyId])).rows as any[];
  return {
    balanceCents,
    forecast: forecastCashFlow({
      balanceCents, today,
      entries: openRows.map((r) => ({
        kind: r.kind as "receber" | "pagar",
        dueDate: dateStr(r.due_date)!,
        openCents: toCents(String(r.open_amount)),
      })),
    }),
  };
}
