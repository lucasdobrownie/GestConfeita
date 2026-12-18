import type { Database, Tx, VerifiedIdentity } from "@/lib/db/client";
import { slugify } from "@/lib/domain/units";
import { Dec } from "@/lib/domain/decimal";
import { convertQtyDec } from "@/lib/domain/recipe-cost";
import { ApiError } from "@/lib/validation";
import { formatDocument, validateDocument } from "@/lib/domain/stock";
import {
  capsOf, markInternal, rereadRowTx, resolveMatrix,
} from "@/lib/repositories/permissions";
export { requireFinancial, requireCosts }
  from "@/lib/repositories/permissions";
import { readStorageFile } from "@/lib/storage/local";

/**
 * Contexto transacional — resolvido SOMENTE no servidor
 * (dev-context hoje, sessão real na Etapa 2); papel e empresa
 * nunca vêm do navegador: o papel é lido de company_members
 * na transação (roleOf) e a empresa do contexto é conferida
 * contra essa associação. Caminho interno: userId do membro.
 * Loja (Fase 9): userId nulo + actorKind 'loja' — ator de sistema
 * explícito, nunca um usuário falso da equipe. roleOf devolve
 * 'loja' nesse caso (escreve o operacional do checkout, nunca
 * passa por requireAdmin).
 */
export interface Ctx {
  userId: string | null;
  companyId: string;
  actorKind?: "membro" | "loja";
  /** Identidade selada da sessão verificada (2.6); quando
   * presente, é ela que afirma as claims da transação. */
  identity?: VerifiedIdentity;
}
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function audit(tx: Tx, ctx: Ctx, action: string, entity: string, entityId: string | null, summary: unknown) {
  // Etapa 1: INSERT direto em audit_logs foi revogado; o registro
  // entra só por app.log_audit (SECURITY DEFINER), que deriva o
  // ator do contexto — membro autenticado ou loja escopada à
  // empresa — e recusa ator de outra empresa.
  const body = ctx.actorKind === "loja"
    ? { ...(summary as Record<string, unknown> ?? {}),
        actorKind: "loja" }
    : summary ?? {};
  await tx.query(
    `select app.log_audit($1, $2, $3, $4, $5::jsonb)`,
    [ctx.companyId, action, entity, entityId,
     JSON.stringify(body)]);
}
export async function roleOf(tx: Tx, ctx: Ctx): Promise<string> {
  // Matriz única (Etapa 1): além do papel, resolve as liberações
  // de analytics_settings uma vez por transação; o shape de saída
  // é filtrado em db.asUser (applyMatrix). Loja: papel "loja",
  // fora da matriz interna.
  return (await resolveMatrix(tx, ctx)).role;
}
export function requireWrite(role: string) { if (role === "viewer") throw new ApiError(403, "somente_leitura"); }
export function requireAdmin(role: string) { if (!["owner", "admin"].includes(role)) throw new ApiError(403, "requer_administrador"); }
function pageParams(q: string, page: number, pageSize: number) {
  return { like: `%${q}%`, limit: pageSize, offset: (page - 1) * pageSize };
}
async function paged<T>(tx: Tx, countSql: string, listSql: string, params: unknown[], page: number, pageSize: number) {
  const total = Number((await tx.query<{ total: string }>(countSql, params)).rows[0]?.total ?? 0);
  const rows = (await tx.query<T>(listSql, [...params, pageSize, (page - 1) * pageSize])).rows;
  return { items: rows, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}
export function mapDbError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/receita_ciclo/.test(msg)) throw new ApiError(400, "receita_ciclo", "Ciclo de receitas: uma receita não pode usar a si mesma como componente, direta ou indiretamente.");
  if (/componente_em_rascunho/.test(msg)) throw new ApiError(400, "componente_em_rascunho", "Componente em rascunho: publique a receita componente antes de publicar esta ficha.");
  if (/versao_imutavel/.test(msg)) throw new ApiError(409, "versao_imutavel", "Versão publicada/arquivada é imutável: edite criando um novo rascunho.");
  if (/snapshot_imutavel/.test(msg)) throw new ApiError(409, "snapshot_imutavel", "Snapshot de custo é imutável.");
  if (/configuracao_imutavel/.test(msg)) throw new ApiError(409, "configuracao_imutavel", "Configuração ativa/arquivada é imutável: clone para um novo rascunho para editar.");
  if (/metodo_pagamento_invalido/.test(msg)) throw new ApiError(400, "metodo_pagamento_invalido", "Método de pagamento inválido para esta configuração/empresa.");
  if (/revisao_encerrada/.test(msg)) throw new ApiError(409, "revisao_encerrada", "Esta revisão de preço já foi encerrada.");
  if (/revisao_invalida/.test(msg)) throw new ApiError(400, "revisao_invalida", "Resolução de revisão inválida.");
  if (/snapshot_incompativel/.test(msg)) throw new ApiError(400, "snapshot_incompativel", "Snapshot incompatível com a variação.");
  if (/registro_imutavel/.test(msg)) throw new ApiError(409, "registro_imutavel", "Registro histórico imutável: correções são registros novos.");
  if (/duplicate key|unique/i.test(msg)) throw new ApiError(409, "registro_duplicado", "Já existe um registro com esse nome/código nesta empresa.");
  if (/unidade_base_em_uso/.test(msg)) throw new ApiError(409, "unidade_base_em_uso", "Unidade base/tipo não muda depois de movimentação de estoque postada.");
  if (/produto_tipo_em_uso/.test(msg)) throw new ApiError(409, "produto_tipo_em_uso", "Tipo do produto não muda depois de movimentação de estoque das variações.");
  if (/suppliers_document_uq/.test(msg)) throw new ApiError(409, "documento_duplicado", "Já existe fornecedor com este CPF/CNPJ nesta empresa.");
  if (/categoria_incompativel/.test(msg)) throw new ApiError(400, "categoria_incompativel", "A categoria escolhida não é do tipo certo para este cadastro.");
  if (/ultimo_proprietario/.test(msg)) throw new ApiError(409, "ultimo_proprietario", "A empresa precisa de ao menos um proprietário.");
  if (/somente_proprietario/.test(msg)) throw new ApiError(403, "somente_proprietario", "Somente o proprietário pode fazer esta alteração.");
  if (/estoque_insuficiente/.test(msg)) throw new ApiError(409, "estoque_insuficiente", "Estoque disponível insuficiente para esta reserva.");
  // Limites novos do SQL (040): rejeição vira mensagem clara,
  // sem contornar a trava no código.
  if (/prazo_invalido/.test(msg)) throw new ApiError(409, "prazo_invalido", "Prazo inválido: a espera de estoque não ressuscita vencida nem passa de 30 dias.");
  if (/reserva_invalida/.test(msg)) throw new ApiError(409, "reserva_invalida", "Reserva inválida: espera da loja tem prazo máximo de 7 dias e precisa estar no futuro.");
  if (/saldo_insuficiente/.test(msg)) throw new ApiError(409, "saldo_insuficiente", "Saldo insuficiente no lote (perda/baixa abaixo do reservado não é permitida).");
  if (/lote_incompativel|lote_bloqueado|lote_invalido/.test(msg)) throw new ApiError(409, "lote_incompativel", "Lote incompatível, bloqueado, em quarentena ou vencido para esta operação.");
  if (/consumo_excede_reserva|estorno_excede_consumido/.test(msg)) throw new ApiError(409, "consumo_excede_reserva", "Quantidade acima do reservado/consumido nesta reserva.");
  if (/auditoria_nao_permitida/.test(msg)) throw new ApiError(403, "auditoria_nao_permitida", "Seu papel não pode registrar esta ação.");
  if (/sem_acesso_a_empresa/.test(msg)) throw new ApiError(403, "sem_acesso_a_empresa", "Sem acesso a esta empresa.");
  if (/contador_(invalido|imutavel)/.test(msg)) throw new ApiError(409, "contador_imutavel", "Contador de numeração não pode ser alterado diretamente.");
  if (/horario_sobreposto/.test(msg)) throw new ApiError(409, "horario_sobreposto", "Horário sobreposto a outra faixa ativa da loja.");
  if (/zona_sobreposta/.test(msg)) throw new ApiError(409, "zona_sobreposta", "Zona de entrega sobreposta a outra zona ativa.");
  if (/foreign key|violates/i.test(msg)) throw new ApiError(400, "vinculo_invalido", "Vínculo inválido ou de outra empresa.");
  throw e;
}

// ---------- Categorias ----------
export async function listCategories(db: Database, ctx: Ctx, o: { q: string; page: number; pageSize: number; scope?: string }) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `company_id=$1 and deleted_at is null and name ilike $2`;
    if (o.scope) { params.push(o.scope); where += ` and scope=$${params.length}`; }
    return paged(tx, `select count(*) total from public.categories where ${where}`,
      `select * from public.categories where ${where} order by scope, sort_order, name limit $3 offset $4`.replace("$3", `$${params.length + 1}`).replace("$4", `$${params.length + 2}`),
      params, o.page, o.pageSize);
  });
}
export async function saveCategory(db: Database, ctx: Ctx, data: any, id?: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      const slug = slugify(data.name);
      let row: any;
      if (id) {
        row = (await tx.query(`update public.categories set scope=$3,name=$4,slug=$5,parent_id=$6,sort_order=$7,is_active=$8 where company_id=$1 and id=$2 and deleted_at is null returning *`,
          [ctx.companyId, id, data.scope, data.name, slug, data.parentId ?? null, data.sortOrder ?? 0, data.isActive ?? true])).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        row = (await tx.query(`insert into public.categories(company_id,scope,name,slug,parent_id,sort_order,is_active) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
          [ctx.companyId, data.scope, data.name, slug, data.parentId ?? null, data.sortOrder ?? 0, data.isActive ?? true])).rows[0];
      }
      await audit(tx, ctx, id ? "update" : "create", "categories", row.id, { name: data.name, scope: data.scope });
      return row;
    });
  } catch (e) { mapDbError(e); }
}
export async function deleteCategory(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const used = await tx.query(`select (select count(*) from public.products where company_id=$1 and category_id=$2 and deleted_at is null) + (select count(*) from public.ingredients where company_id=$1 and category_id=$2 and deleted_at is null) as total`, [ctx.companyId, id]);
    if (Number((used.rows[0] as any).total) > 0) throw new ApiError(409, "categoria_em_uso", "Categoria em uso: desative ou mova os cadastros antes de excluir.");
    const r = await tx.query(`update public.categories set deleted_at=now(), is_active=false where company_id=$1 and id=$2 and deleted_at is null returning id`, [ctx.companyId, id]);
    if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
    await audit(tx, ctx, "delete", "categories", id, {});
    return { ok: true };
  });
}

// ---------- Fornecedores (Fase 4 etapa 1: cadastro completo) ----------
function shapeSupplier(r: any) {
  return {
    ...r,
    document_formatted: formatDocument(r.document),
    documentFormatted: formatDocument(r.document),
    min_order_value: num(r.min_order_value),
    delivery_fee: num(r.delivery_fee),
    items_count: r.items_count === undefined ? undefined : Number(r.items_count),
  };
}
const supplierSelect = `
  select s.*,
    (select count(*) from public.supplier_items si
      where si.company_id = s.company_id and si.supplier_id = s.id
        and si.deleted_at is null) as items_count,
    pc.name as primary_contact_name, pc.phone as primary_contact_phone,
    pc.whatsapp as primary_contact_whatsapp, pc.email as primary_contact_email
  from public.suppliers_operational s
  left join lateral (
    select * from public.supplier_contacts_operational c
    where c.company_id = s.company_id and c.supplier_id = s.id
      and c.deleted_at is null
    order by c.is_primary desc, c.created_at limit 1
  ) pc on true`;

export async function listSuppliers(db: Database, ctx: Ctx, o: { q: string; page: number; pageSize: number }) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const digits = o.q.replace(/\D/g, "");
    // Matriz: busca por documento só para quem vê documento.
    const docSearch = capsOf(tx)?.personalData
      ? `or ($3 <> '' and coalesce(s.document,'') like '%' || $3 || '%')`
      : "or ($3 <> '' and false)";
    const where = `s.company_id=$1 and s.deleted_at is null
      and (s.name ilike $2 or coalesce(s.legal_name,'') ilike $2
           or coalesce(s.trade_name,'') ilike $2
           ${docSearch})`;
    const res = await paged<any>(tx,
      `select count(*) total from public.suppliers_operational s where ${where}`,
      `${supplierSelect} where ${where} order by s.name limit $4 offset $5`,
      [ctx.companyId, `%${o.q}%`, digits], o.page, o.pageSize);
    return { ...res, items: res.items.map(shapeSupplier), role };
  });
}

async function supplierDetailTx(tx: Tx, ctx: Ctx, id: string) {
  const row = (await tx.query(
    `${supplierSelect} where s.company_id=$1 and s.id=$2 and s.deleted_at is null`,
    [ctx.companyId, id])).rows[0] as any;
  if (!row) return null;
  const contacts = (await tx.query(
    `select * from public.supplier_contacts_operational
     where company_id=$1 and supplier_id=$2 and deleted_at is null
     order by is_primary desc, created_at`,
    [ctx.companyId, id])).rows;
  const items = await supplierItemsTx(tx, ctx, id);
  return { ...shapeSupplier(row), contacts, items };
}

export async function getSupplier(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    const role = await roleOf(tx, ctx);
    const detail = await supplierDetailTx(tx, ctx, id);
    if (!detail) throw new ApiError(404, "nao_encontrado");
    return { ...detail, role };
  });
}

export async function saveSupplier(db: Database, ctx: Ctx, data: any, id?: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      // Matriz: member edita fornecedor com documento mascarado;
      // máscara/vazio preserva documento e inscrição gravados.
      // GestConfeita 2.7: preservar é não tocar nas colunas
      // no UPDATE (valor real ilegível na base/view) — nunca
      // regravar a máscara por cima do documento real.
      const preserveDocument = Boolean(id
        && !capsOf(tx)?.personalData
        && (!data.document || String(data.document).includes("*")));
      const preserveStateRegistration = Boolean(id
        && !capsOf(tx)?.personalData && !data.stateRegistration);
      const effectiveStateRegistration =
        data.stateRegistration ?? null;
      // Documento: formato + dígitos verificadores no servidor (domínio).
      const doc = preserveDocument
        ? { valid: true, normalized: null,
            personType: data.personType ?? null, error: undefined }
        : validateDocument(data.document ?? null,
            data.personType ?? null);
      if (!doc.valid)
        throw new ApiError(400, "documento_invalido", doc.error);
      const zipDigits = data.addressZip
        ? String(data.addressZip).replace(/\D/g, "") : null;
      if (zipDigits && zipDigits.length !== 8)
        throw new ApiError(400, "cep_invalido", "CEP deve ter 8 dígitos.");
      if (doc.normalized) {
        // 2.7: busca exata por documento é a função definer
        // da 045 (documento mascarado na view operacional).
        const dupRows = (await tx.query(
          `select * from app.find_suppliers_by_document($1, $2)`,
          [ctx.companyId, doc.normalized])).rows as any[];
        const dup = dupRows.find((r) => r.id !== id);
        if (dup) throw new ApiError(409, "documento_duplicado",
          "Já existe fornecedor com este CPF/CNPJ nesta empresa.");
      }
      const vals = [
        data.name, data.legalName ?? null, data.tradeName ?? null,
        doc.personType, doc.normalized, effectiveStateRegistration,
        data.addressStreet ?? null, data.addressNumber ?? null,
        data.addressComplement ?? null, data.addressDistrict ?? null,
        data.addressCity ?? null,
        data.addressState ? String(data.addressState).toUpperCase() : null,
        zipDigits, data.paymentTerms ?? null, data.leadTimeDays ?? null,
        data.minOrderValue ?? null, data.deliveryFee ?? null,
        data.phone ?? null, data.email || null, data.notes ?? null,
        data.isActive ?? true,
      ];
      const cols = `name,legal_name,trade_name,person_type,document,
        state_registration,address_street,address_number,address_complement,
        address_district,address_city,address_state,address_zip,
        payment_terms,lead_time_days,min_order_value,delivery_fee,
        phone,email,notes,is_active`;
      let row: any;
      if (id) {
        const preserveCols = new Set<string>();
        if (preserveDocument) {
          preserveCols.add("document");
          preserveCols.add("person_type");
        }
        if (preserveStateRegistration)
          preserveCols.add("state_registration");
        const entries = cols.split(",")
          .map((c, i) => ({ c: c.trim(), v: vals[i] }))
          .filter((e) => !preserveCols.has(e.c));
        const sets = entries
          .map((e, i) => `${e.c}=$${i + 3}`).join(",");
        row = (await tx.query(
          `update public.suppliers set ${sets}
           where company_id=$1 and id=$2 and deleted_at is null returning id`,
          [ctx.companyId, id,
            ...entries.map((e) => e.v)])).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        const placeholders = vals.map((_, i) => `$${i + 2}`).join(",");
        row = (await tx.query(
          `insert into public.suppliers(company_id,${cols})
           values ($1,${placeholders}) returning id`,
          [ctx.companyId, ...vals])).rows[0];
      }
      if (data.contacts !== undefined) {
        // Substitui o conjunto de contatos (soft delete + novos), na
        // mesma transação e com auditoria do fornecedor.
        await tx.query(
          `update public.supplier_contacts set deleted_at=now()
           where company_id=$1 and supplier_id=$2 and deleted_at is null`,
          [ctx.companyId, row.id]);
        for (const contact of data.contacts) {
          await tx.query(
            `insert into public.supplier_contacts(
               company_id,supplier_id,name,role_label,phone,whatsapp,email,is_primary)
             values ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [ctx.companyId, row.id, contact.name, contact.roleLabel ?? null,
             contact.phone ?? null, contact.whatsapp ?? null,
             contact.email || null, contact.isPrimary ?? false]);
        }
      }
      await audit(tx, ctx, id ? "update" : "create", "suppliers", row.id,
        { name: data.name,
          hasDocument: Boolean(doc.normalized),
          contacts: data.contacts?.length });
      return supplierDetailTx(tx, ctx, row.id);
    });
  } catch (e) { if (e instanceof ApiError) throw e; mapDbError(e); }
}

export async function deleteSupplier(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    // Em uso (itens, lotes, pedidos ou recebimentos) não exclui: só
    // desativa (§2.5).
    const used = (await tx.query(
      `select
         (select count(*) from public.supplier_items
           where company_id=$1 and supplier_id=$2 and deleted_at is null)
         + (select count(*) from public.stock_lots_operational
             where company_id=$1 and supplier_id=$2)
         + (select count(*) from public.purchase_orders_operational
             where company_id=$1 and supplier_id=$2)
         + (select count(*) from public.goods_receipts_operational
             where company_id=$1 and supplier_id=$2) as total`,
      [ctx.companyId, id])).rows[0] as any;
    if (Number(used.total) > 0)
      throw new ApiError(409, "fornecedor_em_uso",
        "Fornecedor com itens fornecidos, lotes, pedidos ou recebimentos: remova os vínculos ou apenas desative o cadastro.");
    const r = await tx.query(
      `update public.suppliers set deleted_at=now(), is_active=false
       where company_id=$1 and id=$2 and deleted_at is null returning id`,
      [ctx.companyId, id]);
    if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
    await audit(tx, ctx, "delete", "suppliers", id, {});
    return { ok: true };
  });
}

// Itens fornecidos (supplier_items): vínculo fornecedor × item de estoque.
async function supplierItemsTx(tx: Tx, ctx: Ctx, supplierId: string) {
  const rows = (await tx.query(
    `select si.*, s.item_kind, s.base_unit_code,
            i.name as ingredient_name, p.name as product_name,
            v.name as variant_name, v.sku as variant_sku
     from public.supplier_items si
     join public.stock_items s
       on s.company_id = si.company_id and s.id = si.stock_item_id
     left join public.ingredients i
       on i.company_id = s.company_id and i.id = s.ingredient_id
     left join public.product_variants_operational v
       on v.company_id = s.company_id and v.id = s.product_variant_id
     left join public.products p
       on p.company_id = v.company_id and p.id = v.product_id
     where si.company_id=$1 and si.supplier_id=$2 and si.deleted_at is null
     order by si.is_preferred desc,
       coalesce(i.name, p.name), coalesce(v.name,'')`,
    [ctx.companyId, supplierId])).rows as any[];
  return rows.map((r) => ({
    ...r,
    item_name: r.ingredient_name
      ?? (r.variant_name && r.variant_name !== "Padrão"
        ? `${r.product_name} — ${r.variant_name}` : r.product_name),
    purchase_qty: num(r.purchase_qty),
    purchase_price: num(r.purchase_price),
    min_purchase_qty: num(r.min_purchase_qty),
    last_purchase_price: num(r.last_purchase_price),
  }));
}

export async function listSupplierItems(db: Database, ctx: Ctx, supplierId: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const exists = (await tx.query(
      `select id from public.suppliers_operational
       where company_id=$1 and id=$2 and deleted_at is null`,
      [ctx.companyId, supplierId])).rows[0];
    if (!exists) throw new ApiError(404, "nao_encontrado");
    const items = await supplierItemsTx(tx, ctx, supplierId);
    return { items, total: items.length };
  });
}

export async function saveSupplierItem(
  db: Database, ctx: Ctx, supplierId: string, data: any, itemLinkId?: string,
) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      const supplier = (await tx.query(
        `select id, is_active from public.suppliers_operational
         where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, supplierId])).rows[0] as any;
      if (!supplier) throw new ApiError(404, "nao_encontrado");
      const stockItem = (await tx.query(
        `select id from public.stock_items
         where company_id=$1 and id=$2 and deleted_at is null`,
        [ctx.companyId, data.stockItemId])).rows[0];
      if (!stockItem) throw new ApiError(404, "item_nao_encontrado",
        "Item de estoque não encontrado nesta empresa.");
      if (data.isPreferred) {
        // Um preferido por item: desmarca os demais na mesma transação.
        await tx.query(
          `update public.supplier_items set is_preferred=false
           where company_id=$1 and stock_item_id=$2 and is_preferred
             and deleted_at is null
             and ($3::uuid is null or id <> $3)`,
          [ctx.companyId, data.stockItemId, itemLinkId ?? null]);
      }
      const vals = [data.supplierSku ?? null, data.purchaseQty,
        data.purchaseUnitCode, data.purchasePrice,
        data.minPurchaseQty ?? null, data.leadTimeDays ?? null,
        data.isPreferred ?? false];
      let row: any;
      if (itemLinkId) {
        row = (await tx.query(
          `update public.supplier_items
           set stock_item_id=$4, supplier_sku=$5, purchase_qty=$6,
               purchase_unit_code=$7, purchase_price=$8,
               min_purchase_qty=$9, lead_time_days=$10, is_preferred=$11
           where company_id=$1 and supplier_id=$2 and id=$3
             and deleted_at is null returning *`,
          [ctx.companyId, supplierId, itemLinkId, data.stockItemId, ...vals],
        )).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        row = (await tx.query(
          `insert into public.supplier_items(
             company_id,supplier_id,stock_item_id,supplier_sku,purchase_qty,
             purchase_unit_code,purchase_price,min_purchase_qty,
             lead_time_days,is_preferred)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           on conflict (company_id, supplier_id, stock_item_id)
             where deleted_at is null
           do update set supplier_sku=excluded.supplier_sku,
             purchase_qty=excluded.purchase_qty,
             purchase_unit_code=excluded.purchase_unit_code,
             purchase_price=excluded.purchase_price,
             min_purchase_qty=excluded.min_purchase_qty,
             lead_time_days=excluded.lead_time_days,
             is_preferred=excluded.is_preferred
           returning *`,
          [ctx.companyId, supplierId, data.stockItemId, ...vals])).rows[0];
      }
      await audit(tx, ctx, itemLinkId ? "update" : "create",
        "supplier_items", row.id,
        { supplierId, stockItemId: data.stockItemId,
          isPreferred: data.isPreferred ?? false });
      const items = await supplierItemsTx(tx, ctx, supplierId);
      return items.find((i: any) => i.id === row.id) ?? row;
    });
  } catch (e) { if (e instanceof ApiError) throw e; mapDbError(e); }
}

export async function deleteSupplierItem(
  db: Database, ctx: Ctx, supplierId: string, itemLinkId: string,
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    const r = await tx.query(
      `update public.supplier_items
       set deleted_at=now(), is_preferred=false
       where company_id=$1 and supplier_id=$2 and id=$3
         and deleted_at is null returning id`,
      [ctx.companyId, supplierId, itemLinkId]);
    if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
    await audit(tx, ctx, "delete", "supplier_items", itemLinkId, { supplierId });
    return { ok: true };
  });
}

// ---------- Ingredientes ----------
const ingredientSelect = `
  select i.*, c.name as category_name,
    ph.id as price_history_id, ph.unit_cost_base, ph.purchase_qty, ph.purchase_unit_code, ph.purchase_price, ph.supplier_id as price_supplier_id,
    ph.valid_from as price_valid_from, ph.valid_to as price_valid_to, ph.source as price_source,
    ph.notes as price_notes, ph.created_by as price_created_by,
    s.name as supplier_name
  from public.ingredients i
  left join public.categories c on c.company_id=i.company_id and c.id=i.category_id
  left join lateral (select * from public.ingredient_price_history h where h.company_id=i.company_id and h.ingredient_id=i.id and h.deleted_at is null
    and h.valid_from <= now() and (h.valid_to is null or h.valid_to > now())
    order by h.valid_from desc, h.created_at desc limit 1) ph on true
  left join public.suppliers_operational s on s.company_id=i.company_id and s.id=ph.supplier_id`;
function shapeIngredient(r: any) {
  return { ...r, density_g_per_ml: num(r.density_g_per_ml), unit_cost_base: num(r.unit_cost_base), purchase_qty: num(r.purchase_qty), purchase_price: num(r.purchase_price) };
}
export async function listIngredients(db: Database, ctx: Ctx, o: { q: string; page: number; pageSize: number; categoryId?: string; kind?: string }) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `i.company_id=$1 and i.deleted_at is null and i.name ilike $2`;
    if (o.categoryId) { params.push(o.categoryId); where += ` and i.category_id=$${params.length}`; }
    if (o.kind) { params.push(o.kind); where += ` and i.kind=$${params.length}`; }
    const res = await paged<any>(tx, `select count(*) total from public.ingredients i where ${where}`,
      `${ingredientSelect} where ${where} order by i.name limit $${params.length + 1} offset $${params.length + 2}`, params, o.page, o.pageSize);
    return { ...res, items: res.items.map(shapeIngredient) };
  });
}
/** Custo vigente: valid_from <= agora < valid_to, mais recente (Fase 3 §3.4). */
async function currentIngredientPrice(tx: Tx, ctx: Ctx, ingredientId: string) {
  return (await tx.query(
    `select * from public.ingredient_price_history
     where company_id=$1 and ingredient_id=$2 and deleted_at is null
       and valid_from <= now() and (valid_to is null or valid_to > now())
     order by valid_from desc, created_at desc limit 1`,
    [ctx.companyId, ingredientId])).rows[0] as any;
}

export async function saveIngredient(db: Database, ctx: Ctx, data: any, id?: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      const hasQty = data.purchaseQty !== undefined && data.purchaseQty !== null;
      const hasPrice = data.purchasePrice !== undefined && data.purchasePrice !== null;
      if (hasQty !== hasPrice) {
        throw new ApiError(400, "dados_invalidos",
          "purchaseQty/purchasePrice: informe quantidade e preço de compra juntos.");
      }
      if (hasQty && hasPrice && !data.purchaseUnitCode) {
        throw new ApiError(400, "dados_invalidos",
          "purchaseUnitCode: informe a unidade da compra.");
      }
      const hasPurchase = hasQty && hasPrice && !!data.purchaseUnitCode;
      if (data.priceCorrection && !hasPurchase) {
        throw new ApiError(400, "dados_invalidos",
          "Correção de preço exige a compra corrigida (quantidade, unidade e preço).");
      }
      if (data.priceCorrection && data.priceValidFrom) {
        throw new ApiError(400, "dados_invalidos",
          "Correção de preço vale a partir de agora; não combine com priceValidFrom.");
      }
      let existing: any = null;
      if (id) {
        existing = (await tx.query(
          `select * from public.ingredients where company_id=$1 and id=$2 and deleted_at is null`,
          [ctx.companyId, id])).rows[0];
        if (!existing) throw new ApiError(404, "nao_encontrado");
      }
      // Impacto (Fase 3): foto antes/depois das variações que usam o
      // ingrediente (inclusive via componente), sem alterar preço de venda.
      const pricing = id ? await import("@/lib/repositories/pricing") : null;
      const impact = pricing && id
        ? await pricing.captureIngredientImpactTx(tx, ctx, id)
        : null;
      const previousCurrent = id ? await currentIngredientPrice(tx, ctx, id) : null;
      if (data.priceCorrection) {
        if (!previousCurrent || previousCurrent.id !== data.priceCorrection.supersedesId) {
          throw new ApiError(400, "correcao_invalida",
            "Correção só pode substituir o preço vigente atual deste ingrediente.");
        }
      }

      let row: any;
      const vals = [data.categoryId ?? null, data.name, data.kind, data.baseUnitCode, data.densityGPerMl ?? null, data.notes ?? null, data.isActive ?? true];
      if (id) {
        row = (await tx.query(`update public.ingredients set category_id=$3,name=$4,kind=$5,base_unit_code=$6,density_g_per_ml=$7,notes=$8,is_active=$9 where company_id=$1 and id=$2 and deleted_at is null returning *`, [ctx.companyId, id, ...vals])).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        row = (await tx.query(`insert into public.ingredients(company_id,category_id,name,kind,base_unit_code,density_g_per_ml,notes,is_active) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`, [ctx.companyId, ...vals])).rows[0];
      }

      let priceHistoryId: string | null = null;
      let priceHistoryInserted = false;
      let pricingReviewsCreated = 0;
      if (hasPurchase) {
        let costDec: Dec;
        try {
          const qtyBase = convertQtyDec(data.purchaseQty, data.purchaseUnitCode,
            data.baseUnitCode, data.densityGPerMl ?? null);
          if (!qtyBase.isPositive()) throw new Error("compra_invalida");
          costDec = Dec.from(data.purchasePrice).div(qtyBase);
        } catch {
          throw new ApiError(400, "conversao_invalida", "Conversão inválida: entre massa e volume, informe a densidade (g/ml).");
        }
        // numeric(14,6): compara/grava já na precisão persistida.
        const unitCostBase = costDec.format(6);
        // supplierId ausente mantém o fornecedor do preço vigente.
        const effectiveSupplierId = data.supplierId === undefined
          ? (previousCurrent?.supplier_id ?? null)
          : (data.supplierId ?? null);
        const purchaseUnchanged = !!previousCurrent
          && (previousCurrent.supplier_id ?? null) === effectiveSupplierId
          && Dec.from(String(previousCurrent.purchase_qty)).equals(data.purchaseQty)
          && previousCurrent.purchase_unit_code === data.purchaseUnitCode
          && Dec.from(String(previousCurrent.purchase_price)).equals(data.purchasePrice)
          && Dec.from(String(previousCurrent.unit_cost_base)).equals(unitCostBase);
        if (data.priceCorrection && purchaseUnchanged) {
          throw new ApiError(400, "correcao_sem_mudanca",
            "A correção está igual ao preço vigente: nada para corrigir.");
        }
        if (!purchaseUnchanged) {
          if (effectiveSupplierId) {
            // Fase 4: vínculo generalizado em supplier_items (item de
            // estoque do ingrediente, criado por trigger/servidor).
            const stockItemId = (await tx.query<{ id: string }>(
              `select app.ensure_stock_item_for_ingredient($1,$2) as id`,
              [ctx.companyId, row.id])).rows[0].id;
            await tx.query(
              `update public.supplier_items set is_preferred=false
               where company_id=$1 and stock_item_id=$2 and is_preferred
                 and deleted_at is null and supplier_id <> $3`,
              [ctx.companyId, stockItemId, effectiveSupplierId]);
            await tx.query(`insert into public.supplier_items(company_id,supplier_id,stock_item_id,purchase_qty,purchase_unit_code,purchase_price,is_preferred)
              values ($1,$2,$3,$4,$5,$6,true)
              on conflict (company_id, supplier_id, stock_item_id) where deleted_at is null
              do update set purchase_qty=excluded.purchase_qty,purchase_unit_code=excluded.purchase_unit_code,purchase_price=excluded.purchase_price,is_preferred=true`,
              [ctx.companyId, effectiveSupplierId, stockItemId, data.purchaseQty, data.purchaseUnitCode, data.purchasePrice]);
          }
          const inserted = (await tx.query(
            `insert into public.ingredient_price_history(company_id,ingredient_id,supplier_id,purchase_qty,purchase_unit_code,purchase_price,unit_cost_base,source,valid_from,notes,created_by,supersedes_id)
             values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9::timestamptz, now()),$10,$11,$12) returning id`,
            [ctx.companyId, row.id, effectiveSupplierId, data.purchaseQty,
             data.purchaseUnitCode, data.purchasePrice, unitCostBase,
             data.priceCorrection ? "correcao" : "cadastro",
             data.priceValidFrom ?? null,
             data.priceCorrection ? data.priceCorrection.reason : (data.priceNotes ?? null),
             ctx.userId,
             data.priceCorrection ? data.priceCorrection.supersedesId : null])).rows[0] as any;
          priceHistoryId = inserted.id;
          priceHistoryInserted = true;
          if (data.priceCorrection) {
            // Correção encerra a vigência do registro substituído (único
            // update permitido no histórico; nada é editado/apagado).
            await tx.query(
              `update public.ingredient_price_history set valid_to=now()
               where company_id=$1 and id=$2 and valid_to is null`,
              [ctx.companyId, data.priceCorrection.supersedesId]);
          }
          const newCurrent = await currentIngredientPrice(tx, ctx, row.id);
          const becameCurrent = newCurrent?.id === priceHistoryId;
          const costChanged = !previousCurrent
            || !Dec.from(String(previousCurrent.unit_cost_base)).equals(unitCostBase);
          if (pricing && impact && becameCurrent && costChanged) {
            pricingReviewsCreated = await pricing.generatePricingReviewsTx(tx, ctx, {
              triggerKind: "preco_ingrediente",
              triggerRefId: priceHistoryId as string,
              before: impact.before,
              variantIds: impact.variantIds,
            });
          }
        }
      }
      // Mudança de unidade base/densidade também muda o custo atual das fichas.
      const conversionChanged = !!existing && (
        existing.base_unit_code !== data.baseUnitCode
        || String(existing.density_g_per_ml ?? "") !== String(data.densityGPerMl ?? ""));
      if (pricing && impact && pricingReviewsCreated === 0 && conversionChanged) {
        pricingReviewsCreated = await pricing.generatePricingReviewsTx(tx, ctx, {
          triggerKind: "preco_ingrediente",
          triggerRefId: crypto.randomUUID(),
          before: impact.before,
          variantIds: impact.variantIds,
        });
      }
      await audit(tx, ctx, id ? "update" : "create", "ingredients", row.id,
        { name: data.name, priceHistoryId, priceHistoryInserted,
          correction: !!data.priceCorrection, pricingReviewsCreated });
      const full = (await tx.query(`${ingredientSelect} where i.company_id=$1 and i.id=$2`, [ctx.companyId, row.id])).rows[0];
      return { ...shapeIngredient(full), priceHistoryInserted, priceHistoryId, pricingReviewsCreated };
    });
  } catch (e) { if (e instanceof ApiError) throw e; mapDbError(e); }
}
export async function deleteIngredient(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    // Fase 2: ingrediente em ficha (rascunho/publicada) não exclui — desative.
    const used = await tx.query(`select count(*) total from public.recipe_items i
      join public.recipe_sections s on s.company_id=i.company_id and s.id=i.section_id
      join public.recipe_versions_operational v on v.company_id=s.company_id and v.id=s.recipe_version_id
      where i.company_id=$1 and i.ingredient_id=$2 and v.status in ('rascunho','publicada')`, [ctx.companyId, id]);
    if (Number((used.rows[0] as any).total) > 0) throw new ApiError(409, "ingrediente_em_uso", "Ingrediente usado em ficha técnica (rascunho ou publicada): remova das fichas ou apenas desative o cadastro.");
    // Fase 4: movimentação de estoque ou vínculo com fornecedor também
    // impede excluir (histórico/livro-razão preservados) — desative.
    const stockUsed = await tx.query(`select
      (select count(*) from public.stock_items s
        join public.stock_movement_lines_operational l
          on l.company_id=s.company_id and l.stock_item_id=s.id
        where s.company_id=$1 and s.ingredient_id=$2)
      + (select count(*) from public.stock_items s
          join public.supplier_items si
            on si.company_id=s.company_id and si.stock_item_id=s.id
          where s.company_id=$1 and s.ingredient_id=$2
            and si.deleted_at is null) as total`, [ctx.companyId, id]);
    if (Number((stockUsed.rows[0] as any).total) > 0) throw new ApiError(409, "ingrediente_em_uso", "Ingrediente com movimentação de estoque ou item fornecido vinculado: apenas desative o cadastro.");
    const r = await tx.query(`update public.ingredients set deleted_at=now(), is_active=false where company_id=$1 and id=$2 and deleted_at is null returning id`, [ctx.companyId, id]);
    if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
    await audit(tx, ctx, "delete", "ingredients", id, {});
    return { ok: true };
  });
}

// ---------- Produtos ----------
async function ensureFlavor(tx: Tx, ctx: Ctx, name: string): Promise<string> {
  const found = await tx.query<{ id: string }>(`select id from public.flavors where company_id=$1 and lower(name)=lower($2) and deleted_at is null`, [ctx.companyId, name]);
  if (found.rows.length) return found.rows[0].id;
  return (await tx.query<{ id: string }>(`insert into public.flavors(company_id,name) values ($1,$2) returning id`, [ctx.companyId, name])).rows[0].id;
}
async function productDetail(tx: Tx, ctx: Ctx, id: string) {
  const p = (await tx.query(`select p.*, c.name as category_name from public.products p left join public.categories c on c.company_id=p.company_id and c.id=p.category_id where p.company_id=$1 and p.id=$2 and p.deleted_at is null`, [ctx.companyId, id])).rows[0] as any;
  if (!p) return null;
  const flavors = (await tx.query(`select f.id, f.name from public.product_flavors pf join public.flavors f on f.company_id=pf.company_id and f.id=pf.flavor_id where pf.company_id=$1 and pf.product_id=$2 order by f.name`, [ctx.companyId, id])).rows;
  const variants = (await tx.query(`select v.*, f.name as flavor_name from public.product_variants_operational v left join public.flavors f on f.company_id=v.company_id and f.id=v.flavor_id where v.company_id=$1 and v.product_id=$2 and v.deleted_at is null order by v.sort_order, v.name`, [ctx.companyId, id])).rows
    .map((v: any) => ({ ...v, net_weight_g: num(v.net_weight_g), yield_qty: num(v.yield_qty), price_override: num(v.price_override),
      target_markup_pct: num(v.target_markup_pct), targetMarkupPct: num(v.target_markup_pct),
      pricingPaymentMethodId: v.pricing_payment_method_id ?? null }));
  const images = (await tx.query(`select id, alt_text, mime_type, size_bytes, sort_order, is_primary from public.product_images_operational where company_id=$1 and product_id=$2 and deleted_at is null order by sort_order, created_at`, [ctx.companyId, id])).rows;
  return { ...p, net_weight_g: num(p.net_weight_g), yield_qty: num(p.yield_qty), flavors, variants, images };
}
export async function listProducts(db: Database, ctx: Ctx, o: { q: string; page: number; pageSize: number; categoryId?: string; status?: string }) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    const params: unknown[] = [ctx.companyId, `%${o.q}%`];
    let where = `p.company_id=$1 and p.deleted_at is null and p.name ilike $2`;
    if (o.categoryId) { params.push(o.categoryId); where += ` and p.category_id=$${params.length}`; }
    if (o.status) { params.push(o.status); where += ` and p.status=$${params.length}`; }
    const res = await paged<any>(tx, `select count(*) total from public.products p where ${where}`,
      `select p.id from public.products p where ${where} order by p.sort_order, p.name limit $${params.length + 1} offset $${params.length + 2}`, params, o.page, o.pageSize);
    const items = [];
    for (const r of res.items) items.push(await productDetail(tx, ctx, r.id));
    return { ...res, items };
  });
}
export async function saveProduct(db: Database, ctx: Ctx, data: any, id?: string) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      const role = await roleOf(tx, ctx);
      requireWrite(role);
      const slug = slugify(data.name);
      const vals = [data.categoryId ?? null, data.name, slug, data.description ?? null, data.status, data.productType, data.netWeightG ?? null, data.yieldQty ?? null, data.yieldUnit ?? null, data.prepMinutes ?? null, data.leadTimeHours ?? null, data.isVisibleInStore ?? false];
      let row: any;
      if (id) {
        row = (await tx.query(`update public.products set category_id=$3,name=$4,slug=$5,description=$6,status=$7,product_type=$8,net_weight_g=$9,yield_qty=$10,yield_unit=$11,prep_minutes=$12,lead_time_hours=$13,is_visible_in_store=$14 where company_id=$1 and id=$2 and deleted_at is null returning *`, [ctx.companyId, id, ...vals])).rows[0];
        if (!row) throw new ApiError(404, "nao_encontrado");
      } else {
        row = (await tx.query(`insert into public.products(company_id,category_id,name,slug,description,status,product_type,net_weight_g,yield_qty,yield_unit,prep_minutes,lead_time_hours,is_visible_in_store) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`, [ctx.companyId, ...vals])).rows[0];
      }
      // Sabores reutilizáveis
      await tx.query(`delete from public.product_flavors where company_id=$1 and product_id=$2`, [ctx.companyId, row.id]);
      for (const name of [...new Set<string>(data.flavors ?? [])]) {
        const fid = await ensureFlavor(tx, ctx, name);
        await tx.query(`insert into public.product_flavors(company_id,product_id,flavor_id) values ($1,$2,$3) on conflict do nothing`, [ctx.companyId, row.id, fid]);
      }
      // Variações: sempre ao menos a padrão.
      // Fase 3: preço pelo cadastro é fluxo manual auditado — só owner/admin
      // muda price_override (member/viewer não), e toda mudança permitida
      // grava histórico de preço + auditoria na mesma transação. Campo
      // ausente mantém o preço atual; enviar o mesmo preço não é mudança.
      const variants = data.variants?.length ? data.variants : [{ name: "Padrão", isActive: true }];
      const existingVariants = new Map<string, any>();
      if (id) {
        for (const ev of (await tx.query(
          `select id, price_override from public.product_variants_operational
           where company_id=$1 and product_id=$2`, [ctx.companyId, row.id])).rows as any[]) {
          existingVariants.set(ev.id, ev);
        }
      }
      const keepIds: string[] = [];
      for (const [i, v] of variants.entries()) {
        const existingVariant = v.id ? existingVariants.get(v.id) : undefined;
        if (v.id && !existingVariant) throw new ApiError(400, "variacao_invalida");
        const oldPrice = existingVariant ? num(existingVariant.price_override) : null;
        const desiredPrice = v.priceOverride === undefined ? oldPrice : v.priceOverride;
        const priceChanged = (oldPrice === null) !== (desiredPrice === null)
          || (oldPrice !== null && desiredPrice !== null
            && !Dec.from(String(oldPrice)).equals(desiredPrice));
        if (priceChanged) {
          if (!["owner", "admin"].includes(role)) {
            throw new ApiError(403, "preco_requer_administrador",
              "Alterar preço exige owner/admin: use o fluxo de precificação (aplicar preço ou preço manual com motivo).");
          }
          if (desiredPrice === null) {
            throw new ApiError(409, "remocao_preco_nao_suportada",
              "Remover o preço pelo cadastro não é suportado (o histórico exige o novo preço): defina um novo preço ou desative a variação.");
          }
        }
        const flavorId = v.flavorName ? await ensureFlavor(tx, ctx, v.flavorName) : null;
        const vv = [v.sku || null, v.name, flavorId, v.sizeLabel ?? null, v.netWeightG ?? null, v.yieldQty ?? null, desiredPrice, v.isActive ?? true, i];
        let vr: any;
        if (v.id) {
          vr = (await tx.query(`update public.product_variants set sku=$4,name=$5,flavor_id=$6,size_label=$7,net_weight_g=$8,yield_qty=$9,price_override=$10,is_active=$11,sort_order=$12,deleted_at=null where company_id=$1 and product_id=$2 and id=$3 returning id`, [ctx.companyId, row.id, v.id, ...vv])).rows[0];
          if (!vr) throw new ApiError(400, "variacao_invalida");
        } else {
          vr = (await tx.query(`insert into public.product_variants(company_id,product_id,sku,name,flavor_id,size_label,net_weight_g,yield_qty,price_override,is_active,sort_order) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`, [ctx.companyId, row.id, ...vv])).rows[0];
        }
        if (priceChanged) {
          const reason = v.priceChangeReason
            ?? (existingVariant
              ? "Alteração no cadastro do produto"
              : "Preço inicial no cadastro do produto");
          await tx.query(
            `insert into public.product_variant_price_history
               (company_id, product_variant_id, old_price, new_price, source, reason, created_by)
             values ($1,$2,$3,$4,'manual',$5,$6)`,
            [ctx.companyId, vr.id, oldPrice, desiredPrice, reason, ctx.userId]);
          await audit(tx, ctx, "manual_price", "product_variants", vr.id,
            { productId: row.id, oldPrice, newPrice: desiredPrice, reason, via: "cadastro_produto" });
        }
        keepIds.push(vr.id);
      }
      const removingWithStock = await tx.query(`select count(*) total
        from public.product_variants_operational v
        join public.stock_items s
          on s.company_id=v.company_id and s.product_variant_id=v.id
        join public.stock_movement_lines_operational l
          on l.company_id=s.company_id and l.stock_item_id=s.id
        where v.company_id=$1 and v.product_id=$2 and v.deleted_at is null
          and not (v.id = any($3::uuid[]))`, [ctx.companyId, row.id, keepIds]);
      if (Number((removingWithStock.rows[0] as any).total) > 0)
        throw new ApiError(409, "variacao_em_uso",
          "Variação com movimentação de estoque não pode ser removida: apenas desative a variação.");
      await tx.query(`update public.product_variants set deleted_at=now(), is_active=false where company_id=$1 and product_id=$2 and deleted_at is null and not (id = any($3::uuid[]))`, [ctx.companyId, row.id, keepIds]);
      await audit(tx, ctx, id ? "update" : "create", "products", row.id, { name: data.name, status: data.status });
      return productDetail(tx, ctx, row.id);
    });
  } catch (e) { if (e instanceof ApiError) throw e; mapDbError(e); }
}
export async function deleteProduct(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    requireAdmin(await roleOf(tx, ctx));
    // Fase 2: produto com variação vinculada a ficha não exclui.
    const used = await tx.query(`select count(*) total from public.product_variant_recipes l
      join public.product_variants_operational v on v.company_id=l.company_id and v.id=l.product_variant_id
      where l.company_id=$1 and v.product_id=$2 and l.deleted_at is null`, [ctx.companyId, id]);
    if (Number((used.rows[0] as any).total) > 0) throw new ApiError(409, "produto_em_uso", "Produto com ficha técnica vinculada a uma variação: desvincule a receita antes de excluir.");
    const stockUsed = await tx.query(`select count(*) total
      from public.product_variants_operational v
      join public.stock_items s
        on s.company_id=v.company_id and s.product_variant_id=v.id
      join public.stock_movement_lines_operational l
        on l.company_id=s.company_id and l.stock_item_id=s.id
      where v.company_id=$1 and v.product_id=$2`, [ctx.companyId, id]);
    if (Number((stockUsed.rows[0] as any).total) > 0) throw new ApiError(409, "produto_em_uso", "Produto com movimentação de estoque em variação: apenas desative o cadastro.");
    const r = await tx.query(`update public.products set deleted_at=now(), status='inativo', is_visible_in_store=false where company_id=$1 and id=$2 and deleted_at is null returning id`, [ctx.companyId, id]);
    if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
    await audit(tx, ctx, "delete", "products", id, {});
    return { ok: true };
  });
}
export async function getProduct(db: Database, ctx: Ctx, id: string) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => { await roleOf(tx, ctx); const p = await productDetail(tx, ctx, id); if (!p) throw new ApiError(404, "nao_encontrado"); return p; });
}
export async function addProductImage(db: Database, ctx: Ctx, productId: string, img: { storagePath: string; altText?: string; mimeType: string; sizeBytes: number }) {
  try {
    return await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      requireWrite(await roleOf(tx, ctx));
      const exists = await tx.query(`select id from public.products where company_id=$1 and id=$2 and deleted_at is null`, [ctx.companyId, productId]);
      if (!exists.rows.length) throw new ApiError(404, "nao_encontrado");
      // 3.4: confirmação idempotente — mesmo caminho já
      // vinculado devolve a linha, sem duplicar.
      const priorId = (await tx.query(
        `select app.find_file_row_by_storage_path($1,$2,$3) as id`,
        [ctx.companyId, "product", img.storagePath])).rows[0] as any;
      const prior = priorId?.id ? { id: priorId.id } : null;
      if (prior) {
        const row = await rereadRowTx(
          tx, ctx, "product_images", prior.id);
        const { storage_path: _p, ...safe } = row;
        return safe;
      }
      const count = Number((await tx.query<{ total: string }>(`select count(*) total from public.product_images_operational where company_id=$1 and product_id=$2 and deleted_at is null`, [ctx.companyId, productId])).rows[0].total);
      const inserted = (await tx.query(`insert into public.product_images(company_id,product_id,storage_path,alt_text,mime_type,size_bytes,sort_order,is_primary) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [ctx.companyId, productId, img.storagePath, img.altText ?? null, img.mimeType, img.sizeBytes, count, count === 0])).rows[0] as any;
      // 2.7: relê pela view operacional, sem caminho de
      // storage no shape retornado.
      const row = await rereadRowTx(
        tx, ctx, "product_images", inserted.id);
      await audit(tx, ctx, "create", "product_images", row.id, { productId });
      const { storage_path: _storagePath, ...safeRow } = row;
      return safeRow;
    });
  } catch (e) { if (e instanceof ApiError) throw e; mapDbError(e); }
}
/**
 * 3.5: descritor autorizado da foto interna (empresa/papel
 * conferidos, caminho só para o servidor assinar). Com
 * auditDownload, a emissão fica auditada na mesma transação
 * (ação download; viewer só foto operacional, 053).
 */
export async function getImageDescriptor(
  db: Database, ctx: Ctx, imageId: string,
  opts?: { auditDownload?: boolean },
) {
  return db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
    await roleOf(tx, ctx);
    // Foto de produto OU de ficha técnica (Fase 2), sempre da empresa do contexto.
    const row = (await tx.query(
      `select *, 'produto' as image_kind from public.product_images_operational where company_id=$1 and id=$2 and deleted_at is null
       union all
       select *, 'receita' as image_kind from public.recipe_images_operational where company_id=$1 and id=$2 and deleted_at is null
       limit 1`, [ctx.companyId, imageId])).rows[0] as any;
    if (!row) throw new ApiError(404, "nao_encontrado");
    // Matriz: caminho interno de storage não sai para
    // member/viewer; a rota usa os bytes lidos aqui. Foto de
    // produto/ficha é operacional (viewer também consulta).
    // GestConfeita 2.7: o caminho real vem só da função
    // definer da 045 (view operacional mascara storage_path).
    const pathRow = (await tx.query(
      `select app.image_storage_path($1, $2, $3) as storage_path`,
      [ctx.companyId,
       row.image_kind === "produto" ? "product" : "recipe",
       imageId])).rows[0] as any;
    if (!pathRow?.storage_path)
      throw new ApiError(404, "nao_encontrado");
    const { storage_path: _storagePath, ...safeRow } = row;
    if (opts?.auditDownload) {
      await audit(tx, ctx, "download",
        row.image_kind === "produto"
          ? "product_images" : "recipe_images",
        imageId, { familia: row.image_kind });
    }
    // Descritor é uso interno do servidor (assinar/ler
    // bytes): caminho não é shape de API (markInternal).
    return markInternal({ ...safeRow,
      family: (row.image_kind === "produto"
        ? "foto-produto" : "foto-receita") as
        "foto-produto" | "foto-receita",
      storagePath: pathRow.storage_path as string });
  });
}
export async function getImage(db: Database, ctx: Ctx, imageId: string) {
  const d = await getImageDescriptor(db, ctx, imageId);
  const { storagePath, family: _family, ...safeRow } = d;
  return { ...safeRow, bytes: readStorageFile(storagePath) };
}
