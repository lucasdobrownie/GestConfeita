import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database, sealStorefrontScope } from "../lib/db/client";

// Etapa 2, subetapa 2.7, Frente C (migration 046): escopo de
// escrita da loja provado por SQL direto como storefront_server
// da empresa A — negativos sobre pedido/financeiro/produção
// manuais, forja de evento, moderação, leitura excedente e
// empresa B; positivos mínimos dos caminhos legítimos do
// checkout (cotação, cliente source='loja', encomenda
// origin='loja' + item/evento/financeiro/comprovante).

process.env.GESTCONFEITA_SEED_DEV = "0";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let db: Database;
let customerManual: string, customerLoja: string;
let orderManual: string, orderLoja: string, orderLojaB: string;
let storefrontOrderLoja: string, storefrontOrderManual: string;
let reviewId: string, entryManual: string, quoteId: string;
let rateFresh: string, rateOld: string;

const admin = async (sql: string, params?: unknown[]) =>
  (await db.adminQuery(sql, params)).rows as any[];
const asLojaA = <T>(fn: (tx: any) => Promise<T>) =>
  db.asStorefrontServer(sealStorefrontScope(A, null), fn);

async function rejectsInTx(
  tx: any, sql: string, params: unknown[], pattern: RegExp,
) {
  await tx.query(`savepoint probe_046`);
  try {
    await tx.query(sql, params);
  } catch (e) {
    await tx.query(`rollback to savepoint probe_046`);
    assert.match(String((e as Error).message), pattern);
    return;
  }
  await tx.query(`rollback to savepoint probe_046`);
  assert.fail(`esperava rejeição ${pattern}: ${sql}`);
}

before(async () => {
  db = new Database();
  await db.waitReady();
  await db.adminExec(`
    insert into public.companies(id,name,slug) values
      ('${A}','Empresa A','empresa-a-046'),
      ('${B}','Empresa B','empresa-b-046');
    insert into public.storefront_settings(
      company_id,slug,is_enabled,display_name) values
      ('${A}','loja-a-046',true,'Loja A'),
      ('${B}','loja-b-046',true,'Loja B');
  `);
  customerManual = (await admin(
    `insert into public.customers(company_id,name,document,source)
     values ($1,'Cliente Manual','52998224725','manual')
     returning id`, [A]))[0].id;
  customerLoja = (await admin(
    `insert into public.customers(company_id,name,source)
     values ($1,'Cliente Loja','loja') returning id`, [A]))[0].id;
  const mkOrder = async (
    company: string, customer: string, origin: string,
    channel: string, number: number,
  ) => (await admin(
    `insert into public.sales_orders(
       company_id,customer_id,document_kind,status,origin,
       approval_channel,subtotal_amount,total_amount,
       order_number,order_year)
     values ($1,$2,'encomenda','confirmado',$3,$4,200,200,$5,2026)
     returning id`,
    [company, customer, origin, channel, number]))[0].id;
  orderManual = await mkOrder(A, customerManual, "pedido_rapido",
    "presencial", 4601);
  orderLoja = await mkOrder(A, customerLoja, "loja", "loja", 4602);
  const customerB = (await admin(
    `insert into public.customers(company_id,name,source)
     values ($1,'Cliente B','loja') returning id`, [B]))[0].id;
  orderLojaB = await mkOrder(B, customerB, "loja", "loja", 4603);
  const mkStorefrontOrder = async (salesOrder: string, key: string) =>
    (await admin(
      `insert into public.storefront_orders(
         company_id,sales_order_id,tracking_token_hash,
         tracking_expires_at,payment_method,privacy_ack_at,
         idempotency_key,payload_hash)
       values ($1,$2,$3,now()+interval '30 days','pix_manual',
               now(),$4,$5) returning id`,
      [A, salesOrder, key === 'loja' ? 'a'.repeat(64) : 'b'.repeat(64), `idem-046-${key}-chave-longa`,
       "a".repeat(64)]))[0].id;
  storefrontOrderLoja = await mkStorefrontOrder(orderLoja, "loja");
  // Pedido da loja apontando encomenda manual: forja que a
  // escrita da loja não pode alimentar.
  storefrontOrderManual = await mkStorefrontOrder(orderManual,
    "manual");
  reviewId = (await admin(
    `insert into public.storefront_reviews(
       company_id,sales_order_id,storefront_order_id,rating,
       display_name,status,idempotency_key,payload_hash)
     values ($1,$2,$3,5,'Cliente','pendente','rev-046-chave',$4)
     returning id`,
    [A, orderLoja, storefrontOrderLoja, "b".repeat(64)]))[0].id;
  entryManual = (await admin(
    `insert into public.financial_entries(
       company_id,kind,description,accrual_date,due_date,amount,
       origin,idempotency_key,payload_hash)
     values ($1,'pagar','Aluguel manual',current_date,current_date,
             5000,'manual','entry-046-manual',$2) returning id`,
    [A, "c".repeat(64)]))[0].id;
  quoteId = (await admin(
    `insert into public.storefront_checkout_quotes(
       company_id,token_hash,cart,cart_hash,fulfillment,
       window_start_at,window_end_at,subtotal_amount,
       total_amount,status,expires_at)
     values ($1,$2,'{}'::jsonb,$3,'retirada',
             now(),now()+interval '1 hour',200,200,'ativa',
             now()+interval '15 minutes') returning id`,
    [A, 'c'.repeat(64), 'd'.repeat(64)]))[0].id;
  const mkRate = async (subject: string, when: string) =>
    (await admin(
      `insert into public.storefront_rate_events(
         company_id,action,scope,subject_hash,window_start_at,
         window_seconds,event_count)
       values ($1,'cotacao','ip',$2,${when},3600,1) returning id`,
      [A, subject]))[0].id;
  rateFresh = await mkRate("e".repeat(64), "now()");
  rateOld = await mkRate("f".repeat(64), "now()-interval '2 days'");
});
after(async () => { await db.close(); });

test("046: loja não cria/altera encomenda manual nem financeira solta",
  async () => {
    await asLojaA(async (tx) => {
      // Insert manual e insert "loja" com canal manual: RLS.
      await rejectsInTx(tx,
        `insert into public.sales_orders(
           company_id,customer_id,document_kind,status,origin,
           approval_channel,total_amount)
         values ($1,$2,'encomenda','confirmado','pedido_rapido',
                 'presencial',100)`,
        [A, customerManual], /row-level security/);
      await rejectsInTx(tx,
        `insert into public.sales_orders(
           company_id,customer_id,document_kind,status,origin,
           approval_channel,total_amount)
         values ($1,$2,'encomenda','confirmado','loja',
                 'presencial',100)`,
        [A, customerLoja], /row-level security/);
      // Update em pedido manual: linha fora do escopo, 0 linhas.
      const upd = await tx.query(
        `update public.sales_orders set status='cancelado'
          where company_id=$1 and id=$2 returning id`,
        [A, orderManual]);
      assert.equal(upd.rows.length, 0);
      // Filho de pedido manual não nasce pela loja.
      await rejectsInTx(tx,
        `insert into public.sales_order_items(
           company_id,sales_order_id,item_kind,name_snapshot,description_snapshot,
           quantity,unit_price,gross_amount,net_amount)
         values ($1,$2,'personalizado','Bolo','Bolo personalizado',1,100,100,100)`,
        // Trigger de vínculo enxerga o pedido manual fora do
        // escopo de leitura da loja e rejeita antes da RLS.
        [A, orderManual], /row-level security|vinculo_invalido/);
      // Financeiro solto e financeiro do pedido manual: RLS.
      await rejectsInTx(tx,
        `insert into public.financial_entries(
           company_id,kind,description,accrual_date,due_date,
           amount,origin,idempotency_key,payload_hash)
         values ($1,'receber','Solto',current_date,current_date,
                 100,'manual','entry-046-solto',$2)`,
        [A, "d".repeat(64)], /row-level security/);
      await rejectsInTx(tx,
        `insert into public.financial_entries(
           company_id,kind,description,accrual_date,due_date,
           amount,origin,sales_order_id,idempotency_key,
           payload_hash)
         values ($1,'receber','Manual',current_date,current_date,
                 100,'encomenda',$2,'entry-046-manual2',$3)`,
        [A, orderManual, "e".repeat(64)], /row-level security/);
      const updEntry = await tx.query(
        `update public.financial_entries set amount=1
          where company_id=$1 and id=$2 returning id`,
        [A, entryManual]);
      assert.equal(updEntry.rows.length, 0);
      // Demanda de produção do pedido manual: RLS.
      await rejectsInTx(tx,
        `insert into public.production_demands(
           company_id,origin,sales_order_id,demand_revision,
           generation_key,source_fingerprint,mode,name_snapshot,
           qty_required)
         values ($1,'encomenda',$2,1,'gen-046-manual','fp-046',
                 'insumos','Bolo',1)`,
        [A, orderManual], /row-level security/);
    });
  });

test("046: forja de evento/moderação/pagamento e escrita revogada",
  async () => {
    await asLojaA(async (tx) => {
      // Evento de pagamento p/ pedido manual e evento com
      // storefront_order da loja mas sales_order manual.
      await rejectsInTx(tx,
        `insert into public.storefront_payment_events(
           company_id,storefront_order_id,sales_order_id,
           event_type,actor_kind,idempotency_key)
         values ($1,$2,$3,'declarado','cliente','evt-046-a')`,
        [A, storefrontOrderManual, orderManual],
        /row-level security/);
      await rejectsInTx(tx,
        `insert into public.storefront_payment_events(
           company_id,storefront_order_id,sales_order_id,
           event_type,actor_kind,idempotency_key)
         values ($1,$2,$3,'declarado','cliente','evt-046-b')`,
        [A, storefrontOrderLoja, orderManual],
        /row-level security/);
      // Moderar avaliação: grant de update revogado.
      await rejectsInTx(tx,
        `update public.storefront_reviews set status='aprovada'
          where company_id=$1 and id=$2`,
        [A, reviewId], /permission denied/);
      // Pagamento é da equipe: insert/update revogados.
      await rejectsInTx(tx,
        `insert into public.sales_order_payments(
           company_id,sales_order_id,kind,amount,method,
           idempotency_key,payload_hash,created_by)
         values ($1,$2,'sinal',100,'pix','pay-046',$3,$4)`,
        [A, orderLoja, "f".repeat(64),
         "a1111111-1111-4111-8111-111111111111"],
        /permission denied/);
      // Notificação direta, item/evento/anexo/contato: revogado.
      await rejectsInTx(tx,
        `insert into public.internal_notifications(
           company_id,type,title,dedup_key)
         values ($1,'loja_pedido_novo','Oi','notif-046')`,
        [A], /permission denied/);
      await rejectsInTx(tx,
        `update public.sales_order_items set quantity=9
          where company_id=$1`,
        [A], /permission denied/);
      await rejectsInTx(tx,
        `update public.customer_contacts set value='x'
          where company_id=$1`,
        [A], /permission denied/);
      await rejectsInTx(tx,
        `update public.sales_attachments set purpose='referencia'
          where company_id=$1`,
        [A], /permission denied/);
      // Anexo que não é comprovante de pedido da loja: RLS.
      await rejectsInTx(tx,
        `insert into public.sales_attachments(
           company_id,sales_order_id,purpose,storage_path,
           original_name,mime_type,size_bytes,sha256)
         values ($1,$2,'referencia',$4 || '/ref.pdf','ref.pdf',
                 'application/pdf',100,$3)`,
        [A, orderLoja, "a".repeat(64), A], /row-level security/);
      await rejectsInTx(tx,
        `insert into public.sales_attachments(
           company_id,sales_order_id,purpose,storage_path,
           original_name,mime_type,size_bytes,sha256)
         values ($1,$2,'comprovante',$4 || '/proof.pdf','proof.pdf',
                 'application/pdf',100,$3)`,
        [A, orderManual, "a".repeat(64), A], /row-level security/);
      // Cliente manual não nasce pela loja; nome não se altera.
      await rejectsInTx(tx,
        `insert into public.customers(company_id,name,source)
         values ($1,'Forjado','manual')`,
        [A], /row-level security/);
      await rejectsInTx(tx,
        `update public.customers set name='Trocado'
          where company_id=$1 and id=$2`,
        [A, customerLoja], /permission denied/);
      // Cotação: total não se altera pela loja.
      await rejectsInTx(tx,
        `update public.storefront_checkout_quotes
            set total_amount=1 where company_id=$1 and id=$2`,
        [A, quoteId], /permission denied/);
    });
  });

test("046: leitura excedente e colunas sensíveis fora da loja",
  async () => {
    await asLojaA(async (tx) => {
      for (const sql of [
        `select id from public.recipe_versions limit 1`,
        `select company_id from public.sales_document_counters
          limit 1`,
        `select entry_id from public.financial_entry_balances
          limit 1`,
        `select settlement_id
           from public.financial_settlement_balances limit 1`,
        `select id from public.production_capacity_days limit 1`,
        `select id from public.production_checklist_templates
          limit 1`,
        `select document from public.customers limit 1`,
        `select notes from public.customers limit 1`,
        `select internal_notes from public.sales_orders limit 1`,
        `select target_markup_pct from public.product_variants
          limit 1`,
        `select storage_path from public.product_images limit 1`,
        `select logo_storage_path from public.storefront_settings
          limit 1`,
        `select fee_amount from public.sales_order_payments
          limit 1`,
        `select storage_path from public.sales_attachments
          limit 1`,
      ]) {
        await rejectsInTx(tx, sql, [], /permission denied/);
      }
      // Coluna permitida continua legível no escopo.
      const rows = (await tx.query(
        `select id, name, source from public.customers
          where company_id=$1 and id=$2`,
        [A, customerLoja])).rows as any[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0].source, "loja");
    });
  });

test("046: rate event vigente não apaga; vencido apaga",
  async () => {
    await asLojaA(async (tx) => {
      const fresh = await tx.query(
        `delete from public.storefront_rate_events
          where company_id=$1 and id=$2 returning id`,
        [A, rateFresh]);
      assert.equal(fresh.rows.length, 0);
      const old = await tx.query(
        `delete from public.storefront_rate_events
          where company_id=$1 and id=$2 returning id`,
        [A, rateOld]);
      assert.equal(old.rows.length, 1);
    });
  });

test("046: loja A não escreve na empresa B", async () => {
    await asLojaA(async (tx) => {
      await rejectsInTx(tx,
        `insert into public.customers(company_id,name,source)
         values ($1,'Invasor','loja')`,
        [B], /row-level security/);
      await rejectsInTx(tx,
        `insert into public.storefront_checkout_quotes(
           company_id,token_hash,cart,cart_hash,fulfillment,
           window_start_at,window_end_at,subtotal_amount,
           total_amount,status,expires_at)
         values ($1,$2,'{}'::jsonb,$3,'retirada',
                 now(),now()+interval '1 hour',1,1,'ativa',
                 now()+interval '15 minutes')`,
        [B, '1'.repeat(64), '2'.repeat(64)], /row-level security/);
      const upd = await tx.query(
        `update public.sales_orders set status='cancelado'
          where company_id=$1 and id=$2 returning id`,
        [B, orderLojaB]);
      assert.equal(upd.rows.length, 0);
    });
  });

test("046: escrita legítima escopada continua funcionando",
  async () => {
    await asLojaA(async (tx) => {
      // Cotação nasce e muda só de status.
      const quote = (await tx.query(
        `insert into public.storefront_checkout_quotes(
           company_id,token_hash,cart,cart_hash,fulfillment,
           window_start_at,window_end_at,subtotal_amount,
           total_amount,status,expires_at)
         values ($1,$2,'{}'::jsonb,$3,'retirada',
                 now(),now()+interval '1 hour',200,200,'ativa',
                 now()+interval '15 minutes') returning id`,
        [A, '3'.repeat(64), '4'.repeat(64)])).rows[0];
      assert.ok(quote.id);
      // Cliente da loja nasce; consentimento atualiza.
      const customer = (await tx.query(
        `insert into public.customers(
           company_id,name,status,source,privacy_notice_ack_at)
         values ($1,'Nova Cliente','ativo','loja',now())
         returning id`, [A])).rows[0];
      const consent = await tx.query(
        `update public.customers
            set marketing_consent_at=now(),
                marketing_consent_source='loja_checkout'
          where company_id=$1 and id=$2 returning id`,
        [A, customer.id]);
      assert.equal(consent.rows.length, 1);
      // Contato/endereço de cliente da empresa (inclusive o
      // manual achado pelo contato exato no checkout).
      await tx.query(
        `insert into public.customer_contacts(
           company_id,customer_id,kind,value,normalized_value,
           is_primary,can_message)
         values ($1,$2,'whatsapp','81999990000','5581999990000',
                 true,true)`,
        [A, customerManual]);
      // Encomenda da loja + item + evento + financeiro.
      const order = (await tx.query(
        `insert into public.sales_orders(
           company_id,customer_id,document_kind,status,origin,
           approval_channel,subtotal_amount,total_amount,
           order_number,order_year)
         values ($1,$2,'encomenda','confirmado','loja','loja',
                 200,200,4604,2026) returning id`,
        [A, customer.id])).rows[0];
      await tx.query(
        `insert into public.sales_order_items(
           company_id,sales_order_id,item_kind,name_snapshot,description_snapshot,
           quantity,unit_price,gross_amount,net_amount)
         values ($1,$2,'personalizado','Bolo','Bolo personalizado',1,200,200,200)`,
        [A, order.id]);
      await tx.query(
        `insert into public.sales_order_events(
           company_id,sales_order_id,event_type,summary)
         values ($1,$2,'loja_pedido_criado','{}'::jsonb)`,
        [A, order.id]);
      const entry = (await tx.query(
        `insert into public.financial_entries(
           company_id,kind,description,accrual_date,due_date,
           amount,origin,sales_order_id,integration_role,
           idempotency_key,payload_hash)
         values ($1,'receber','Título loja',current_date,
                 current_date,200,'encomenda',$2,
                 'encomenda_titulo','entry-046-loja',$3)
         returning id`,
        [A, order.id, "1".repeat(64)])).rows[0];
      const entryUpd = await tx.query(
        `update public.financial_entries set amount=200
          where company_id=$1 and id=$2 returning id`,
        [A, entry.id]);
      assert.equal(entryUpd.rows.length, 1);
      // Pedido da loja + evento de pagamento + comprovante.
      const so = (await tx.query(
        `insert into public.storefront_orders(
           company_id,sales_order_id,tracking_token_hash,
           tracking_expires_at,payment_method,privacy_ack_at,
           idempotency_key,payload_hash)
         values ($1,$2,$3,now()+interval '30 days',
                 'pix_manual',now(),'idem-046-ok-chave-longa',$4)
         returning id`,
        [A, order.id, "5".repeat(64), "2".repeat(64)])).rows[0];
      await tx.query(
        `insert into public.storefront_payment_events(
           company_id,storefront_order_id,sales_order_id,
           event_type,actor_kind,idempotency_key)
         values ($1,$2,$3,'declarado','cliente','evt-046-ok')`,
        [A, so.id, order.id]);
      await tx.query(
        `insert into public.sales_attachments(
           company_id,sales_order_id,purpose,storage_path,
           original_name,mime_type,size_bytes,sha256,origin)
         values ($1,$2,'comprovante',$4 || '/proof-ok.pdf','proof.pdf',
                 'application/pdf',100,$3,'loja')`,
        [A, order.id, "3".repeat(64), A]);
      // Cotação consumida pelo pedido criado.
      const consumed = await tx.query(
        `update public.storefront_checkout_quotes
            set status='consumida', consumed_storefront_order_id=$3
          where company_id=$1 and id=$2 returning id`,
        [A, quote.id, so.id]);
      assert.equal(consumed.rows.length, 1);
      // Update da própria encomenda da loja (cancelamento).
      const cancelled = await tx.query(
        `update public.sales_orders
            set status='cancelado', version=version+1,
                cancelled_at=now(), cancellation_reason_code='outro'
          where company_id=$1 and id=$2 returning id`,
        [A, order.id]);
      assert.equal(cancelled.rows.length, 1);
    });
  });
