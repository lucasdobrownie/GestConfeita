// GestConfeita — inventário de privilégios (G9) e trava pós-migração.
//
// Etapa 2, subetapa 2.2. A subetapa 2.1 provou em PostgreSQL real
// descartável que migration pode "passar" (exit 0) deixando
// privilégio de pé: WARNING em revoke sem poder, NOTICE engolido
// de default privileges não aplicados, resíduo do auto-expose do
// provedor. Sucesso de migration ≠ fechamento aplicado. Este
// módulo é a conferência de catálogo que o migrador roda antes
// (fotografia) e depois (trava): invariantes violadas reprovam a
// rodada mesmo com todas as migrations aplicadas.
//
// Uso standalone:  npm run db:inventory
//   (MIGRATION_DATABASE_URL ou DATABASE_URL; nunca imprime a URL)
// Uso pelo migrador: scripts/migrate.mjs importa collect/evaluate.
//
// A trava cobre invariantes que as migrations 001–045 afirmam
// fechar, incluindo os fechamentos da 2.4 (migration 042):
// resíduo destrutivo do auto-expose (F1), defaults abertos de
// qualquer criador (F2), grant direto a service_role/
// authenticator e column ACLs (F8), anon fora do schema app
// (F9), login mínimo (app_server/app_job) sem grant de tabela,
// memberships perigosas e dono dos objetos em app_owner.
// 2.8 (047/048): member_release sem EXECUTE de ator, loja sem
// helpers excedentes/cupom direto/resgate excedente/contador,
// next_* removidas e alocadores sem EXECUTE de aplicação —
// regressão em qualquer um reprova. Helper de identidade
// lendo GUC app.* já reprova acima (043).
// A1 (045): authenticated sem SELECT (tabela ou coluna) em
// nenhuma coluna sensível da lista fechada abaixo e as 37
// views *_operational do conjunto íntegras (security_barrier,
// dono app_owner) — resíduo de grant reaberto reprova. A
// matriz fina de INSERT/UPDATE/DELETE legítimos continua
// conferida por contagem impressa + testes da 042, não só pelo
// catálogo: grant legítimo e resíduo têm a mesma forma.

import pg from "pg";
import { pathToFileURL } from "node:url";
import { assertSupabaseTarget } from "./supabase-target-guard.mjs";

export const APP_ROLES = [
  "anon",
  "authenticated",
  "storefront_server",
  "service_role",
  "authenticator",
  "app_server",
  "app_job",
];

const SERVER_ROLES = ["app_server", "app_job"];

// Exceções sem FORCE RLS (049), uma a uma:
// company_members/analytics_settings são a base dos helpers
// de papel/liberação (policy de dono chamando helper que lê
// a própria tabela recursa); companies/storefront_settings/
// storefront_slug_aliases são resolução de slug/logo e
// criação de empresa pré-contexto. Compensação: dono
// NOLOGIN, app_server sem membership em app_owner e definer
// revisada. Fechar uma exceção exige atualizar esta lista e
// a migration na mesma entrega.
export const FORCE_RLS_EXCEPTIONS = [
  "analytics_settings",
  "companies",
  "company_members",
  "storefront_settings",
  "storefront_slug_aliases",
];

const DESTRUCTIVE = ["TRUNCATE", "REFERENCES", "TRIGGER"];

// 3.3 (050/051): buckets e políticas de arquivo. Conjunto
// coerente é canônico (produção) OU preview- (preview),
// nunca os dois nem meio conjunto; política fora da lista,
// anon, UPDATE/upsert ou SELECT só por bucket reprova.
export const STORAGE_BUCKETS = [
  { id: "storefront-public", public: true, limit: 5242880,
    mimes: ["image/jpeg", "image/png", "image/webp"] },
  { id: "company-media-private", public: false, limit: 5242880,
    mimes: ["image/jpeg", "image/png", "image/webp"] },
  { id: "company-attachments-private", public: false,
    limit: 10485760,
    mimes: ["image/jpeg", "image/png", "image/webp",
            "application/pdf"] },
];
export const STORAGE_POLICIES = [
  "gestconfeita_media_select", "gestconfeita_media_insert",
  "gestconfeita_media_delete",
  "gestconfeita_attachments_select",
  "gestconfeita_attachments_insert",
  "gestconfeita_attachments_delete",
  "gestconfeita_logo_select", "gestconfeita_logo_insert",
  "gestconfeita_logo_delete",
  // 3.5 (053): única política anon — SELECT estreito de
  // foto publicada da vitrine; qualquer outra anon reprova.
  "gestconfeita_vitrine_select",
];

// Lista fechada A1 (migration 045): colunas sensíveis das 37
// tabelas mistas. authenticated NÃO pode ter SELECT nelas na
// base — leitura só pela view *_operational mascarada ou por
// função definer. Espelha o mapa embutido na 045; divergência
// entre os dois é defeito (teste security-a1-views confere).
export const A1_SENSITIVE_COLUMNS = {
  customers: [
    "name", "legal_name", "document", "birthday_month", "birthday_day",
    "birthday_year", "preferences", "dietary_restrictions", "notes",
    "tags", "marketing_consent_at", "marketing_consent_source",
    "legacy_id"
  ],
  customer_contacts: ["value", "normalized_value", "notes"],
  customer_addresses: [
    "label", "zip_code", "street", "number", "complement", "district",
    "city", "state", "reference"
  ],
  suppliers: [
    "phone", "email", "notes", "legal_name", "document",
    "state_registration", "address_street", "address_number",
    "address_complement", "address_district", "address_city",
    "address_state", "address_zip", "payment_terms", "min_order_value",
    "delivery_fee"
  ],
  supplier_contacts: ["name", "phone", "whatsapp", "email"],
  sales_orders: [
    "rejection_notes", "customer_snapshot", "delivery_address_snapshot",
    "settings_snapshot", "terms_snapshot", "subtotal_amount",
    "item_discount_amount", "order_discount_value",
    "order_discount_amount", "order_discount_reason",
    "delivery_fee_amount", "total_amount", "deposit_required_amount",
    "deposit_required_pct_snapshot", "deposit_waiver_reason", "notes",
    "internal_notes", "cancellation_notes", "idempotency_key",
    "payload_hash", "legacy_id"
  ],
  sales_order_items: [
    "customization", "notes", "unit_price", "gross_amount",
    "discount_amount", "net_amount", "price_source",
    "manual_price_reason", "addon_snapshot"
  ],
  sales_order_payments: [
    "amount", "external_reference", "notes", "proof_attachment_id",
    "idempotency_key", "payload_hash", "legacy_id", "fee_amount"
  ],
  sales_order_events: ["reason", "summary", "idempotency_key"],
  stock_item_balances: ["average_unit_cost", "total_value"],
  stock_lots: ["acquisition_unit_cost"],
  stock_movement_lines: [
    "unit_cost", "total_cost", "average_cost_before",
    "average_cost_after"
  ],
  stock_operations: ["idempotency_key", "payload_hash", "reason_notes"],
  recipe_versions: [
    "packaging_cost", "gas_cost", "energy_cost", "labor_rate",
    "markup_pct", "water_cost"
  ],
  product_variants: [
    "price_override", "target_markup_pct", "pricing_payment_method_id"
  ],
  product_variant_price_history: [
    "old_price", "new_price", "pricing_snapshot_id", "reason"
  ],
  purchase_orders: [
    "payment_terms", "freight_amount", "discount_amount",
    "other_costs_amount", "subtotal_amount", "total_amount", "notes",
    "cancel_reason", "idempotency_key", "payload_hash"
  ],
  purchase_order_items: ["package_price", "unit_price", "line_total"],
  goods_receipts: [
    "document_number", "reason", "notes", "freight_amount",
    "discount_amount", "other_costs_amount", "subtotal_amount",
    "total_amount", "idempotency_key", "payload_hash"
  ],
  goods_receipt_items: [
    "unit_price", "goods_amount", "allocated_freight",
    "allocated_discount", "allocated_other_costs",
    "acquisition_total_amount", "acquisition_unit_cost_base"
  ],
  production_outputs: ["unit_cost", "idempotency_key", "payload_hash"],
  production_shopping_lists: [
    "scope", "notes", "idempotency_key", "payload_hash"
  ],
  production_shopping_list_items: [
    "supplier_name_snapshot", "package_price", "unit_price",
    "estimated_amount", "origins"
  ],
  product_images: ["storage_path"],
  recipe_images: ["storage_path"],
  storefront_settings: [
    "logo_storage_path", "whatsapp", "instagram", "pickup_address"
  ],
  storefront_coupons: [
    "code", "value", "max_discount_amount", "min_subtotal_amount"
  ],
  storefront_coupon_redemptions: [
    "contact_hash", "discount_amount", "shipping_discount_amount",
    "idempotency_key"
  ],
  storefront_checkout_quotes: [
    "token_hash", "cart", "cart_hash", "coupon_code", "subtotal_amount",
    "addons_amount", "discount_amount", "shipping_discount_amount",
    "delivery_fee_amount", "total_amount", "deposit_amount", "snapshot"
  ],
  storefront_orders: [
    "tracking_token_hash", "deposit_amount", "proof_attachment_id",
    "settings_snapshot", "idempotency_key", "payload_hash",
    "verification_external_reference", "proof_rejection_reason"
  ],
  storefront_payment_events: [
    "reason", "attachment_id", "payment_id", "idempotency_key",
    "payload_hash", "metadata"
  ],
  storefront_reviews: [
    "moderation_reason", "idempotency_key", "payload_hash"
  ],
  financial_accounts: ["opening_balance", "notes"],
  inventory_count_lines: ["expected_qty"],
  sales_attachments: [
    "storage_path", "original_name", "sha256", "legacy_id",
    "delete_reason"
  ],
  company_sales_settings: [
    "deposit_required_pct", "deposit_min_amount",
    "default_delivery_fee", "discount_limit_pct", "message_templates"
  ],
  storefront_calendar_exceptions: ["internal_reason"],
};

export const A1_OPERATIONAL_VIEWS = Object.keys(
  A1_SENSITIVE_COLUMNS,
).map((t) => `${t}_operational`);

/** Coleta a fotografia de catálogo relevante (somente leitura). */
export async function collectInventory(client) {
  const q = async (sql, params) => (await client.query(sql, params)).rows;
  const one = async (sql, params) => (await q(sql, params))[0];

  const settings = await one(
    `select current_database() as db, session_user,
       current_setting('server_version') as server_version,
       current_setting('server_version_num')::int as server_version_num,
       current_setting('server_encoding') as encoding,
       current_setting('search_path') as search_path,
       current_setting('timezone') as timezone,
       (select datcollate from pg_database
         where datname = current_database()) as datcollate,
       (select pg_get_userbyid(datdba) from pg_database
         where datname = current_database()) as db_owner,
       (select datacl::text from pg_database
         where datname = current_database()) as datacl`,
  );
  const roles = await q(
    `select rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
       rolcanlogin, rolreplication, rolbypassrls, rolconnlimit, rolconfig
     from pg_roles where rolname !~ '^pg_' order by rolname`,
  );
  const memberships = await q(
    `select r.rolname as role_granted, m.rolname as member,
       am.admin_option, am.inherit_option, am.set_option,
       g.rolname as grantor
     from pg_auth_members am
     join pg_roles r on r.oid = am.roleid
     join pg_roles m on m.oid = am.member
     join pg_roles g on g.oid = am.grantor
     order by 1, 2`,
  );
  const schemas = await q(
    `select nspname, pg_get_userbyid(nspowner) as owner,
       nspacl::text as acl
     from pg_namespace
     where nspname not like 'pg\\_%' and nspname <> 'information_schema'
     order by 1`,
  );
  const extensions = await q(
    `select extname, extversion, pg_get_userbyid(extowner) as owner,
       (select nspname from pg_namespace where oid = extnamespace) as schema
     from pg_extension order by 1`,
  );
  // Defaults decodificados: quem concede o quê para quem.
  const defaultAcl = await q(
    `select pg_get_userbyid(d.defaclrole) as for_role,
       coalesce((select nspname from pg_namespace
                  where oid = d.defaclnamespace), '(global)') as schema,
       d.defaclobjtype as objtype,
       coalesce(r.rolname, 'PUBLIC') as grantee,
       a.privilege_type
     from pg_default_acl d
     cross join lateral aclexplode(d.defaclacl) a
     left join pg_roles r on r.oid = a.grantee
     order by 1, 2, 3, 4, 5`,
  );
  const counts = await one(
    `select
       (select count(*) from pg_class c join pg_namespace n
          on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind = 'r') as tables_public,
       (select count(*) from pg_class c join pg_namespace n
          on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind = 'r'
           and c.relrowsecurity) as tables_rls,
       (select count(*) from pg_class c join pg_namespace n
          on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind = 'r'
           and c.relforcerowsecurity) as tables_force_rls,
       (select count(*) from pg_class c join pg_namespace n
          on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind = 'v') as views_public,
       (select count(*) from pg_proc p join pg_namespace n
          on n.oid = p.pronamespace
         where n.nspname = 'app') as functions_app,
       (select count(*) from pg_proc p join pg_namespace n
          on n.oid = p.pronamespace
         where n.nspname = 'app' and p.prosecdef) as functions_app_definer,
       (select count(*) from pg_policy) as policies_total,
       (select count(*) from pg_trigger where not tgisinternal)
         as triggers_user,
       (select count(*) from pg_attribute a join pg_class c
          on c.oid = a.attrelid
          join pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('public', 'app')
           and a.attacl is not null) as column_acls`,
  );
  const tablesWithoutRls = (
    await q(
      `select c.relname from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
         and not c.relrowsecurity order by 1`,
    )
  ).map((r) => r.relname);

  // Privilégios efetivos por papel da aplicação (inclui PUBLIC e
  // grant por coluna). MAINTAIN só existe no PG17+.
  const maintain = settings.server_version_num >= 170000;
  const privs = maintain ? [...DESTRUCTIVE, "MAINTAIN"] : DESTRUCTIVE;
  const effective = {};
  for (const role of APP_ROLES) {
    const exists = (
      await one(`select exists(select 1 from pg_roles where rolname=$1) e`, [
        role,
      ])
    ).e;
    if (!exists) {
      effective[role] = { exists: false };
      continue;
    }
    const destructive = {};
    for (const priv of privs) {
      destructive[priv] = Number(
        (
          await one(
            `select count(*) n from pg_class c
             join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relkind in ('r','v','m','S')
               and has_table_privilege($1, c.oid, $2)`,
            [role, priv],
          )
        ).n,
      );
    }
    const crud = await one(
      `select
         count(*) filter (where has_table_privilege($1,c.oid,'SELECT')) sel,
         count(*) filter (where has_table_privilege($1,c.oid,'INSERT')) ins,
         count(*) filter (where has_table_privilege($1,c.oid,'UPDATE')) upd,
         count(*) filter (where has_table_privilege($1,c.oid,'DELETE')) del,
         count(*) filter (where c.relkind='r'
           and has_table_privilege($1,c.oid,'SELECT')) sel_base_tables
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r','v')`,
      [role],
    );
    const fn = await one(
      `select
         count(*) filter (where has_function_privilege($1,p.oid,'EXECUTE'))
           exec_app,
         count(*) filter (where p.prorettype = 'pg_catalog.trigger'::regtype
           and has_function_privilege($1,p.oid,'EXECUTE')) exec_trigger
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app'`,
      [role],
    );
    const sch = await one(
      `select
         has_schema_privilege($1,'public','USAGE') public_usage,
         has_schema_privilege($1,'public','CREATE') public_create,
         case when to_regnamespace('app') is null then null
              else has_schema_privilege($1,'app','USAGE') end app_usage,
         case when to_regnamespace('app') is null then null
              else has_schema_privilege($1,'app','CREATE') end app_create,
         has_database_privilege($1,current_database(),'TEMPORARY') db_temp`,
      [role],
    );
    effective[role] = {
      exists: true,
      destructive,
      crud: {
        select: Number(crud.sel),
        insert: Number(crud.ins),
        update: Number(crud.upd),
        delete: Number(crud.del),
        selectBaseTables: Number(crud.sel_base_tables),
      },
      functionsApp: {
        execute: Number(fn.exec_app),
        executeTrigger: Number(fn.exec_trigger),
        // Nomes executáveis (trava nomeia o excedente; anon só
        // pode o helper booleano de escopo público da 049).
        executeNames: (await q(
          `select p.proname from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app'
             and has_function_privilege($1, p.oid, 'EXECUTE')
           order by 1`, [role])).map((r) => r.proname),
      },
      schemaDb: sch,
    };
  }

  const publicSchema = await one(
    `select
       has_schema_privilege('public','public','USAGE') public_usage,
       has_schema_privilege('public','public','CREATE') public_create,
       case when to_regnamespace('app') is null then null
            else has_schema_privilege('public','app','USAGE') end app_usage,
       case when to_regnamespace('app') is null then null
            else has_schema_privilege('public','app','CREATE') end app_create,
       has_database_privilege('public',current_database(),'TEMPORARY')
         db_temp`,
  );

  const definerWithoutSearchPath = (
    await q(
      `select n.nspname || '.' || p.proname as fn
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('app','public') and p.prosecdef
         and (p.proconfig is null
              or not exists (select 1 from unnest(p.proconfig) c
                              where c like 'search_path=%'))
       order by 1`,
    )
  ).map((r) => r.fn);

  const objectOwners = await q(
    `select pg_get_userbyid(c.relowner) as owner, count(*) n
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r','v','m','S')
     group by 1 order by 1`,
  );
  const functionOwners = await q(
    `select pg_get_userbyid(p.proowner) as owner, count(*) n
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app' group by 1 order by 1`,
  );
  const historyGrants = await q(
    `select coalesce(r.rolname,'PUBLIC') grantee, a.privilege_type
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     cross join lateral aclexplode(c.relacl) a
     left join pg_roles r on r.oid = a.grantee
     where n.nspname = 'gestconfeita' and c.relname = 'schema_migrations'`,
  );

  // Identidade por claims (043): helpers de contexto não leem
  // mais os GUCs forjáveis app.*; bootstrap só authenticated.
  const identityHelpers = await q(
    `select p.proname fn, p.prosrc src
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'app'
        and p.proname in ('current_user_id','is_storefront_server',
                          'current_storefront_company',
                          'is_internal_bootstrap')`,
  );
  const bootstrapExecute = await q(
    `select p.proname fn, r.rolname grantee
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       cross join pg_roles r
      where n.nspname = 'app'
        and p.proname in ('create_company','ensure_profile',
                          'accept_company_invite',
                          'list_company_members')
        and r.rolname in ('anon','storefront_server',
                          'app_server','app_job')
        and has_function_privilege(r.rolname, p.oid, 'EXECUTE')`,
  );

  // A1 (045): SELECT sensível de authenticated na base e
  // integridade das views mascaradas. VALUES/unnest com LEFT
  // JOIN: objeto ausente vira linha (falha na trava), não erro
  // de coleta — inventário "antes" continua fotografável.
  const a1Pairs = Object.entries(A1_SENSITIVE_COLUMNS).flatMap(
    ([tbl, cols]) => cols.map((col) => [tbl, col]),
  );
  const a1Values = a1Pairs
    .map((_, i) => `($${2 * i + 1},$${2 * i + 2})`)
    .join(",");
  const authExists = roles.some((r) => r.rolname === "authenticated");
  const a1Sensitive = await q(
    `select s.tbl, s.col,
       (a.attname is not null) as col_exists,
       case when a.attname is null or not $${2 * a1Pairs.length + 1}
              then false
            else has_column_privilege('authenticated', c.oid,
                                      s.col, 'SELECT') end
         as auth_select
     from (values ${a1Values}) s(tbl, col)
     left join pg_namespace n on n.nspname = 'public'
     left join pg_class c on c.relnamespace = n.oid
          and c.relname = s.tbl and c.relkind = 'r'
     left join pg_attribute a on a.attrelid = c.oid
          and a.attname = s.col and a.attnum > 0
          and not a.attisdropped`,
    [...a1Pairs.flat(), authExists],
  );
  const a1Views = await q(
    `select v.view, (c.relname is not null) as view_exists,
       pg_get_userbyid(c.relowner) as owner,
       coalesce(c.reloptions, '{}'::text[])
         @> array['security_barrier=true'] as security_barrier
     from unnest($1::text[]) v(view)
     left join pg_namespace n on n.nspname = 'public'
     left join pg_class c on c.relnamespace = n.oid
          and c.relname = v.view and c.relkind = 'v'`,
    [A1_OPERATIONAL_VIEWS],
  );

  // 2.8 (047/048): fotografia dos fechamentos novos. Objeto
  // ausente vira linha (falha na trava), não erro de coleta.
  const roleExists = (r) => roles.some((x) => x.rolname === r);
  const fnExecute = await q(
    `select s.sig, s.role,
       (f.oid is not null) as fn_exists,
       case when f.oid is null or not s.role_exists then false
            else has_function_privilege(s.role, f.oid, 'EXECUTE')
       end as can_execute
     from (values
       ('app.member_release(uuid,text)','authenticated'),
       ('app.member_release(uuid,text)','storefront_server'),
       ('app.can_read_personal(uuid)','storefront_server'),
       ('app.can_read_commercial(uuid)','storefront_server'),
       ('app.can_write_financial(uuid)','storefront_server'),
       ('app.financial_period_locked(uuid,date)','storefront_server'),
       ('app.financial_category_compatible(uuid,uuid,text[])',
        'storefront_server'),
       ('app.company_timezone(uuid)','storefront_server'),
       ('app.next_sales_document_number(uuid,text,int)',
        'authenticated'),
       ('app.next_sales_document_number(uuid,text,int)',
        'storefront_server'),
       ('app.next_production_order_number(uuid,int)',
        'authenticated'),
       ('app.allocate_document_number(uuid,text,int)',
        'authenticated'),
       ('app.allocate_document_number(uuid,text,int)',
        'storefront_server'),
       ('app.allocate_production_number(uuid,int)',
        'authenticated'),
       ('app.allocate_production_number(uuid,int)',
        'storefront_server'),
       ('app.storefront_evaluate_coupon(uuid,text,text)',
        'storefront_server'),
       ('app.storefront_evaluate_coupon(uuid,text,text)',
        'authenticated')
     ) as v(sig, role)
     cross join lateral (select v.sig, v.role,
       exists (select 1 from pg_roles r where r.rolname = v.role)
         as role_exists) s
     left join lateral (
       select p.oid from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app'
         and ('app.' || p.proname || '(' || coalesce((
                select string_agg(format_type(t, null), ','
                                  order by ord)
                from unnest(p.proargtypes) with ordinality u(t, ord)
              ), '') || ')') = s.sig
       limit 1) f on true`,
  );
  const counterGrants = await q(
    `select c.relname as tbl, r.rolname as role,
       has_table_privilege(r.rolname, c.oid, 'SELECT') as sel,
       has_table_privilege(r.rolname, c.oid, 'INSERT') as ins,
       has_table_privilege(r.rolname, c.oid, 'UPDATE') as upd,
       has_table_privilege(r.rolname, c.oid, 'DELETE') as del
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     cross join pg_roles r
     where n.nspname = 'public'
       and c.relname in ('sales_document_counters',
                         'production_order_counters',
                         'purchase_order_counters')
       and r.rolname in ('anon','authenticated',
                         'storefront_server','service_role',
                         'authenticator','app_server','app_job')`,
  );
  const couponLoja = roleExists("storefront_server")
    ? await one(
        `select
           case when to_regclass('public.storefront_coupons') is null
                then false
                else has_table_privilege('storefront_server',
                  'public.storefront_coupons', 'SELECT') end
             as coupon_select,
           exists (select 1 from pg_policy p
                   join pg_class c on c.oid = p.polrelid
                   join pg_namespace n on n.oid = c.relnamespace
                   where n.nspname = 'public'
                     and c.relname = 'storefront_coupons'
                     and p.polname =
                       'storefront_coupons_storefront_server')
             as coupon_policy,
           (select count(*)::int from pg_attribute at
            join pg_class c on c.oid = at.attrelid
            join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public'
              and c.relname = 'storefront_coupon_redemptions'
              and at.attnum > 0 and not at.attisdropped
              and at.attname not in ('id','company_id',
                'storefront_order_id','sales_order_id','status')
              and has_column_privilege('storefront_server',
                    c.oid, at.attname, 'SELECT'))
             as redemption_excess_columns`,
      )
    : null;
  // Helper GUC: nenhuma função de app lê app.user_id/company_id/
  // actor_kind (identidade é claims desde a 043).
  const gucHelpers = await q(
    `select p.proname as fn
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app'
       and p.prosrc ~ 'app\\.(user_id|company_id|actor_kind)'`,
  );

  // 2.9 (049): FORCE por tabela + policy de dono.
  const forceRls = await q(
    `select c.relname as tbl, c.relforcerowsecurity as forced,
       exists (select 1 from pg_policy p
               where p.polrelid = c.oid
                 and exists (select 1 from pg_roles r
                             where r.oid = any (p.polroles)
                               and r.rolname = 'app_owner'))
         as owner_policy
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
     order by 1`,
  );

  // 3.3 (051): fotografia do schema storage quando existe.
  // Ausente = dev/test sem provedor (warning na trava, nunca
  // sucesso silencioso); presente = buckets/políticas do
  // desenho conferidos na trava.
  const storagePresent = (await one(
    `select exists (select 1 from pg_namespace
                    where nspname = 'storage') as present`,
  )).present;
  let storage = { present: storagePresent, buckets: [],
                  policies: [] };
  if (storagePresent
      && (await one(`select to_regclass('storage.buckets')
                           is not null as ok`)).ok
      && (await one(`select to_regclass('storage.objects')
                           is not null as ok`)).ok) {
    storage = {
      present: true,
      buckets: await q(
        `select id, public, file_size_limit::bigint as limit,
                allowed_mime_types as mimes
         from storage.buckets order by id`),
      policies: await q(
        `select policyname as name, cmd,
                roles::text as roles,
                coalesce(qual, '') as qual,
                coalesce(with_check, '') as with_check
         from pg_policies
         where schemaname = 'storage' and tablename = 'objects'
         order by policyname`),
    };
  }

  return {
    settings,
    roles,
    memberships,
    schemas,
    extensions,
    defaultAcl,
    counts,
    tablesWithoutRls,
    effective,
    publicSchema,
    definerWithoutSearchPath,
    historyGrants,
    objectOwners,
    functionOwners,
    identityHelpers,
    bootstrapExecute,
    a1: { sensitive: a1Sensitive, views: a1Views },
    subetapa28: { fnExecute, counterGrants, couponLoja,
                  gucHelpers },
    forceRls,
    storage,
    maintainChecked: maintain,
  };
}

/**
 * Avalia as invariantes da trava. Retorna { failures, warnings }:
 * failure reprova a rodada; warning é resíduo conhecido com
 * fechamento mapeado (não é sucesso silencioso — é impresso).
 */
export function evaluateGate(inv) {
  const failures = [];
  const warnings = [];

  for (const table of inv.tablesWithoutRls) {
    if (table === "schema_migrations") {
      warnings.push(
        "public.schema_migrations sem RLS: histórico legado do cliente " +
          "de desenvolvimento; no caminho real o histórico é " +
          "gestconfeita.schema_migrations (fora de public)",
      );
    } else {
      failures.push(`tabela public.${table} sem RLS`);
    }
  }

  for (const role of APP_ROLES) {
    const eff = inv.effective[role];
    if (!eff?.exists) continue;
    for (const [priv, n] of Object.entries(eff.destructive)) {
      if (n > 0) {
        failures.push(
          `${role} tem ${priv} efetivo em ${n} relação(ões) de public ` +
            "(resíduo de auto-expose ou grant indevido)",
        );
      }
    }
    if (eff.schemaDb.public_create) {
      failures.push(`${role} tem CREATE no schema public`);
    }
    if (eff.schemaDb.app_create) {
      failures.push(`${role} tem CREATE no schema app`);
    }
    if (eff.schemaDb.db_temp) {
      failures.push(`${role} tem TEMPORARY no banco (tabela temporária)`);
    }
    if (eff.functionsApp.executeTrigger > 0) {
      failures.push(
        `${role} executa ${eff.functionsApp.executeTrigger} função(ões) ` +
          "de trigger de app (EXECUTE de trigger é proibido)",
      );
    }
  }

  const anon = inv.effective.anon;
  if (anon?.exists) {
    if (anon.crud.insert + anon.crud.update + anon.crud.delete > 0) {
      failures.push(
        `anon tem escrita em public (INSERT ${anon.crud.insert}, ` +
          `UPDATE ${anon.crud.update}, DELETE ${anon.crud.delete})`,
      );
    }
    if (anon.crud.selectBaseTables > 0) {
      failures.push(
        `anon lê ${anon.crud.selectBaseTables} tabela(s) base de public ` +
          "(só views públicas seguras são permitidas)",
      );
    }
    if (anon.schemaDb.app_usage) {
      failures.push(
        "anon mantém USAGE no schema app (F9: resolução pública " +
          "é do app_server desde a migration 042)",
      );
    }
    const anonExtra = (anon.functionsApp.executeNames ?? [])
      .filter((f) => !["owner_public_scope",
        "is_public_storefront_object"].includes(f));
    if (anonExtra.length > 0) {
      failures.push(
        `anon executa ${anonExtra.join(", ")} de app ` +
          "(F9/049: só owner_public_scope, helper booleano da " +
          "policy da vitrine, sem USAGE no schema)",
      );
    }
  }

  for (const role of ["service_role", "authenticator"]) {
    const eff = inv.effective[role];
    if (!eff?.exists) continue;
    const total =
      eff.crud.select + eff.crud.insert + eff.crud.update + eff.crud.delete;
    if (total > 0 || eff.functionsApp.execute > 0) {
      failures.push(
        `${role} tem grant direto (CRUD em ${total} contagem(ns) de ` +
          `relações, EXECUTE em ${eff.functionsApp.execute} função(ões) ` +
          "de app); nenhum dos dois é caminho da aplicação",
      );
    }
    if (eff.schemaDb.public_usage || eff.schemaDb.app_usage) {
      failures.push(`${role} tem USAGE em schema da aplicação`);
    }
  }

  for (const role of SERVER_ROLES) {
    const eff = inv.effective[role];
    if (!eff?.exists) continue;
    const total =
      eff.crud.select + eff.crud.insert + eff.crud.update + eff.crud.delete;
    if (total > 0) {
      failures.push(
        `${role} tem grant direto de tabela em public (CRUD em ` +
          `${total} contagem(ns)); login mínimo só assume papel ` +
          "de ator por SET LOCAL ROLE (042)",
      );
    }
  }

  // Memberships perigosas: nenhum JWT assume loja/servidor/dono;
  // login mínimo não é membro de papel privilegiado nem herda.
  for (const m of inv.memberships ?? []) {
    if (
      m.member === "authenticator" &&
      ["storefront_server", "app_server", "app_job", "app_owner"].includes(
        m.role_granted,
      )
    ) {
      failures.push(
        `authenticator é membro de ${m.role_granted} ` +
          "(JWT assumiria papel interno)",
      );
    }
    if (
      SERVER_ROLES.includes(m.member) &&
      ["app_owner", "service_role", "postgres", "supabase_admin",
       "authenticator"].includes(m.role_granted)
    ) {
      failures.push(
        `${m.member} é membro de ${m.role_granted} ` +
          "(login mínimo privilegiado)",
      );
    }
    if (SERVER_ROLES.includes(m.member) && m.inherit_option) {
      failures.push(
        `${m.member} herda ${m.role_granted} (INHERIT): fora da ` +
          "transação assumida teria o privilégio do ator (042)",
      );
    }
    if (
      m.role_granted === "app_owner" &&
      ["anon", "authenticated", "storefront_server",
       "service_role"].includes(m.member)
    ) {
      failures.push(`${m.member} é membro de app_owner (dono)`);
    }
  }

  // Dono dos objetos: com app_owner existindo (042 aplicada),
  // relação de public e função de app fora dele é objeto novo
  // sem o template da 2.4 (ou resíduo de dono fragmentado).
  const appOwnerExists = (inv.roles ?? []).some(
    (r) => r.rolname === "app_owner",
  );
  if (appOwnerExists) {
    for (const o of inv.objectOwners ?? []) {
      if (o.owner !== "app_owner") {
        failures.push(
          `${o.n} relação(ões) de public com dono ${o.owner} ` +
            "(esperado app_owner desde a 042)",
        );
      }
    }
    for (const o of inv.functionOwners ?? []) {
      if (o.owner !== "app_owner") {
        failures.push(
          `${o.n} função(ões) de app com dono ${o.owner} ` +
            "(esperado app_owner desde a 042)",
        );
      }
    }
  }

  const pub = inv.publicSchema;
  if (pub.public_usage) failures.push("PUBLIC tem USAGE no schema public");
  if (pub.public_create) failures.push("PUBLIC tem CREATE no schema public");
  if (pub.app_usage) failures.push("PUBLIC tem USAGE no schema app");
  if (pub.app_create) failures.push("PUBLIC tem CREATE no schema app");
  if (pub.db_temp) failures.push("PUBLIC tem TEMPORARY no banco");

  // Default privileges: objeto novo de qualquer criador não nasce
  // concedido a papel da aplicação nem a PUBLIC.
  // Auto-concessão (FOR ROLE x -> x) não expõe a terceiros.
  const openDefaults = inv.defaultAcl.filter(
    (d) =>
      d.grantee !== d.for_role &&
      (d.grantee === "PUBLIC" || APP_ROLES.includes(d.grantee)),
  );
  if (openDefaults.length) {
    const summary = [
      ...new Set(
        openDefaults.map(
          (d) => `FOR ROLE ${d.for_role} em ${d.schema} -> ${d.grantee}`,
        ),
      ),
    ];
    failures.push(
      "default privileges abertos (objeto novo nasce concedido): " +
        summary.join("; "),
    );
  }

  if (inv.definerWithoutSearchPath.length) {
    failures.push(
      "SECURITY DEFINER sem search_path próprio: " +
        inv.definerWithoutSearchPath.join(", "),
    );
  }

  // app_owner lê o histórico só para a função de head definer
  // (042); qualquer outro papel da aplicação/servidor, não.
  const historyOpen = inv.historyGrants.filter(
    (g) => g.grantee === "PUBLIC" || APP_ROLES.includes(g.grantee),
  );
  if (historyOpen.length) {
    failures.push(
      "histórico gestconfeita.schema_migrations concedido a: " +
        [...new Set(historyOpen.map((g) => g.grantee))].join(", "),
    );
  }

  for (const h of inv.identityHelpers ?? []) {
    if (/app\.(user_id|company_id|actor_kind)/.test(h.src)) {
      failures.push(
        `helper de identidade app.${h.fn} ainda lê GUC forjável ` +
          "app.* (043: identidade só de claims)");
    }
  }
  const cuid = (inv.identityHelpers ?? [])
    .find((h) => h.fn === "current_user_id");
  if (cuid && !/jwt_claims|request\.jwt\.claims/.test(cuid.src)) {
    failures.push(
      "app.current_user_id não deriva de claims (043)");
  }
  for (const b of inv.bootstrapExecute ?? []) {
    failures.push(
      `bootstrap app.${b.fn} executável por ${b.grantee} ` +
        "(043: só authenticated com claims válidas)");
  }

  // A1 (045): coluna sensível legível direto por authenticated
  // ou view mascarada ausente/aberta reprova a rodada. Fixture
  // antiga sem o bloco a1 não ganha falha nova (compatível).
  for (const s of inv.a1?.sensitive ?? []) {
    if (!s.col_exists) {
      failures.push(
        `coluna sensível A1 ausente no catálogo: ${s.tbl}.${s.col} ` +
          "(mapa da 045 diverge do schema)",
      );
    } else if (s.auth_select) {
      failures.push(
        "authenticated tem SELECT em coluna sensível A1 " +
          `${s.tbl}.${s.col} (045: só via view mascarada/função)`,
      );
    }
  }
  for (const v of inv.a1?.views ?? []) {
    if (!v.view_exists) {
      failures.push(`view A1 ausente: public.${v.view} (045)`);
    } else {
      if (!v.security_barrier) {
        failures.push(
          `view A1 sem security_barrier: public.${v.view} (045)`,
        );
      }
      if (v.owner !== "app_owner") {
        failures.push(
          `view A1 com dono ${v.owner}: public.${v.view} ` +
            "(esperado app_owner, 045)",
        );
      }
    }
  }

  // 2.8 (047/048): regressões dos fechamentos novos.
  const s28 = inv.subetapa28;
  if (s28) {
    for (const f of s28.fnExecute ?? []) {
      const mustNot = !f.sig.startsWith(
        "app.storefront_evaluate_coupon")
        || f.role === "authenticated";
      if (f.sig.startsWith("app.next_") && f.fn_exists) {
        failures.push(
          `${f.sig} voltou a existir (048: contador ` +
            "internalizado, sem função next_*)");
      } else if (mustNot && f.can_execute) {
        failures.push(
          `${f.role} executa ${f.sig} (047/048: fechado)`);
      }
      if (f.sig.startsWith("app.storefront_evaluate_coupon")
          && f.role === "storefront_server"
          && (!f.fn_exists || !f.can_execute)) {
        failures.push(
          "loja sem EXECUTE em app.storefront_evaluate_coupon " +
            "(047: avaliação de cupom é por função)");
      }
    }
    for (const g of s28.counterGrants ?? []) {
      if (g.sel || g.ins || g.upd || g.del) {
        failures.push(
          `${g.role} tem grant em public.${g.tbl} ` +
            "(048: contador sem grant de aplicação)");
      }
    }
    if (s28.couponLoja?.coupon_select) {
      failures.push(
        "loja lê public.storefront_coupons direto " +
          "(047: cupom só por storefront_evaluate_coupon)");
    }
    if (s28.couponLoja?.coupon_policy) {
      failures.push(
        "policy storefront_coupons_storefront_server presente " +
          "(047: leitura de cupom da loja removida)");
    }
    if ((s28.couponLoja?.redemption_excess_columns ?? 0) > 0) {
      failures.push(
        `loja lê ${s28.couponLoja.redemption_excess_columns} ` +
          "coluna(s) excedente(s) de resgate de cupom (047: só " +
          "id/company/storefront_order/sales_order/status)");
    }
    for (const h of s28.gucHelpers ?? []) {
      failures.push(
        `função app.${h.fn} lê GUC forjável app.* ` +
          "(043/2.8: identidade só de claims)");
    }
  }

  // 2.9 (049): FORCE fora das exceções, policy de dono só
  // nas forçadas. schema_migrations de public é histórico
  // legado do cliente dev (warning acima), fora da regra.
  for (const t of inv.forceRls ?? []) {
    if (t.tbl === "schema_migrations") continue;
    const exception = FORCE_RLS_EXCEPTIONS.includes(t.tbl);
    if (!exception && !t.forced) {
      failures.push(
        `public.${t.tbl} sem FORCE ROW LEVEL SECURITY ` +
          "(049: dono não ignora RLS fora das exceções)");
    }
    if (exception && t.forced) {
      failures.push(
        `public.${t.tbl} com FORCE mas na lista de exceções ` +
          "(049: atualizar migration e lista na mesma entrega)");
    }
    if (!exception && t.forced && !t.owner_policy) {
      failures.push(
        `public.${t.tbl} forçada sem policy de dono ` +
          "app_owner (049: definer/view quebraria ou bypass)");
    }
    if (exception && t.owner_policy) {
      failures.push(
        `public.${t.tbl} é exceção sem FORCE mas tem policy ` +
          "de dono app_owner (049: exceção documentada)");
    }
  }

  // 3.3 (051): buckets/políticas de arquivo.
  const st = inv.storage;
  if (!st?.present) {
    warnings.push(
      "schema storage ausente: buckets/políticas da 051 não " +
        "aplicados (dev/test sem provedor); em ambiente real " +
        "do provedor a ausência é divergência a conferir");
  } else {
    const byId = new Map((st.buckets ?? []).map((b) => [b.id, b]));
    const sets = ["", "preview-"].map((prefix) =>
      STORAGE_BUCKETS.map((b) => prefix + b.id));
    const complete = sets.filter((ids) =>
      ids.every((id) => byId.has(id)));
    if (complete.length !== 1) {
      failures.push(
        "buckets de arquivo fora do desenho (051): esperado " +
          "exatamente um conjunto coerente (canônico ou " +
          `preview-), encontrados: ${
            [...byId.keys()].join(", ") || "(nenhum)"}`);
    } else {
      const prefix = complete[0][0].startsWith("preview-")
        ? "preview-" : "";
      for (const want of STORAGE_BUCKETS) {
        const got = byId.get(prefix + want.id);
        const mimes = [...(got.mimes ?? [])].sort();
        if (got.public !== want.public
            || Number(got.limit) !== want.limit
            || JSON.stringify(mimes)
               !== JSON.stringify([...want.mimes].sort())) {
          failures.push(
            `bucket ${prefix + want.id} divergente do desenho ` +
              "(051: público/limite/MIME)");
        }
      }
      for (const id of byId.keys()) {
        if (!complete[0].includes(id)) {
          failures.push(
            `bucket ${id} fora do desenho (051: conjunto ` +
              "único de três buckets)");
        }
      }
    }
    const polNames = (st.policies ?? []).map((p) => p.name);
    for (const name of STORAGE_POLICIES) {
      if (!polNames.includes(name)) {
        failures.push(`política de arquivo ausente: ${name} (051)`);
      }
    }
    for (const pol of st.policies ?? []) {
      if (!STORAGE_POLICIES.includes(pol.name)) {
        failures.push(
          `política residual em storage.objects: ${pol.name} ` +
            "(051: desconhecida pode liberar objeto)");
      }
      if (pol.cmd === "UPDATE" || pol.cmd === "ALL") {
        failures.push(
          `política ${pol.name} com ${pol.cmd} em ` +
            "storage.objects (051: sem upsert)");
      }
      if (/anon/.test(pol.roles ?? "")
          && pol.name !== "gestconfeita_vitrine_select") {
        failures.push(
          `política ${pol.name} para anon em storage.objects ` +
            "(053: só a vitrine estreita pode ser anon)");
      }
      if (pol.name === "gestconfeita_vitrine_select"
          && (pol.cmd !== "SELECT"
              || !/is_public_storefront_object/.test(
                   `${pol.qual ?? ""}`))) {
        failures.push(
          "política da vitrine fora do desenho (053: SELECT " +
            "só de foto publicada de loja ligada)");
      }
      const expr = `${pol.qual ?? ""} ${pol.with_check ?? ""}`;
      if (!/storage_company_id|storage_bucket_kind/.test(expr)
          && pol.name !== "gestconfeita_vitrine_select") {
        failures.push(
          `política ${pol.name} sem escopo de empresa/bucket ` +
            "do desenho (051: nunca só por bucket_id)");
      }
    }
  }

  return { failures, warnings };
}

/** Resumo humano da fotografia (sem URL, sem segredo). */
export function formatInventory(inv, label) {
  const s = inv.settings;
  const lines = [
    `== inventário de privilégios (${label})`,
    `  banco=${s.db} session_user=${s.session_user} ` +
      `server=${s.server_version} encoding=${s.encoding} ` +
      `collate=${s.datcollate} timezone=${s.timezone} ` +
      `search_path=${s.search_path}`,
    `  tabelas public=${inv.counts.tables_public} ` +
      `(RLS ${inv.counts.tables_rls}, FORCE ${inv.counts.tables_force_rls}) ` +
      `views=${inv.counts.views_public} funções app=` +
      `${inv.counts.functions_app} (definer ` +
      `${inv.counts.functions_app_definer}) policies=` +
      `${inv.counts.policies_total} triggers=${inv.counts.triggers_user} ` +
      `column ACLs=${inv.counts.column_acls}`,
    `  papéis: ${inv.roles.map((r) => r.rolname).join(", ") || "(nenhum)"}`,
    `  schemas: ${inv.schemas
      .map((x) => `${x.nspname} (dono ${x.owner})`)
      .join(", ")}`,
    inv.storage?.present
      ? `  storage: buckets=${inv.storage.buckets
          .map((b) => b.id).join(", ") || "(nenhum)"} ` +
        `políticas=${inv.storage.policies.length}`
      : "  storage: schema ausente (dev/test sem provedor)",
  ];
  for (const role of APP_ROLES) {
    const eff = inv.effective[role];
    if (!eff?.exists) {
      lines.push(`  ${role}: não existe`);
      continue;
    }
    const dest = Object.entries(eff.destructive)
      .filter(([, n]) => n > 0)
      .map(([p, n]) => `${p}=${n}`)
      .join(" ");
    lines.push(
      `  ${role}: SELECT=${eff.crud.select} INSERT=${eff.crud.insert} ` +
        `UPDATE=${eff.crud.update} DELETE=${eff.crud.delete} ` +
        `EXECUTE app=${eff.functionsApp.execute}` +
        (dest ? ` | destrutivos: ${dest}` : " | destrutivos: nenhum"),
    );
  }
  const openDefaults = inv.defaultAcl.filter(
    (d) =>
      d.grantee !== d.for_role &&
      (d.grantee === "PUBLIC" || APP_ROLES.includes(d.grantee)),
  );
  lines.push(
    `  default privileges abertos p/ aplicação/PUBLIC: ` +
      `${openDefaults.length} concessão(ões)` +
      (openDefaults.length
        ? " (" +
          [
            ...new Set(
              openDefaults.map(
                (d) => `FOR ROLE ${d.for_role}/${d.schema}->${d.grantee}`,
              ),
            ),
          ].join("; ") +
          ")"
        : ""),
  );
  if (inv.a1) {
    const sensOpen = inv.a1.sensitive.filter(
      (s) => s.auth_select,
    ).length;
    const viewsOk = inv.a1.views.filter(
      (v) =>
        v.view_exists && v.security_barrier &&
        v.owner === "app_owner",
    ).length;
    lines.push(
      `  A1 (045): SELECT sensível p/ authenticated em ` +
        `${sensOpen}/${inv.a1.sensitive.length} coluna(s); ` +
        `views operacionais íntegras ` +
        `${viewsOk}/${inv.a1.views.length}`,
    );
  }
  if (inv.subetapa28) {
    const open = (inv.subetapa28.fnExecute ?? []).filter(
      (f) => f.can_execute
        && (!f.sig.startsWith("app.storefront_evaluate_coupon")
            || f.role === "authenticated")).length;
    const counters = (inv.subetapa28.counterGrants ?? []).filter(
      (g) => g.sel || g.ins || g.upd || g.del).length;
    lines.push(
      `  2.8 (047/048): EXECUTE fechado aberto em ${open} ` +
        `par(es), grants de contador ${counters}, loja lê ` +
        `cupom=${inv.subetapa28.couponLoja?.coupon_select ?? "?"}, ` +
        "helpers GUC=" +
        `${(inv.subetapa28.gucHelpers ?? []).length}`,
    );
  }
  return lines.join("\n");
}

export function formatGate(gate, label) {
  const lines = [`== trava de inventário (${label})`];
  for (const w of gate.warnings) lines.push(`  AVISO: ${w}`);
  for (const f of gate.failures) lines.push(`  FALHA: ${f}`);
  lines.push(
    gate.failures.length
      ? `  TRAVA REPROVADA: ${gate.failures.length} invariante(s) violada(s)`
      : "  TRAVA APROVADA: nenhuma invariante violada",
  );
  return lines.join("\n");
}

// Standalone: só inventário + trava, sem aplicar nada.
async function main() {
  const url =
    process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || "";
  if (!url) {
    console.error(
      "RECUSADO: defina MIGRATION_DATABASE_URL (preferencial, conexão " +
        "direta/session) ou DATABASE_URL. A URL nunca é impressa.",
    );
    process.exit(2);
  }
  // 4.1: mesmo alvo conferido pelo Project Ref do migrador,
  // antes de conectar (oficial sempre recusado; TLS exigido
  // em alvo remoto, como no migrador).
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    console.error("RECUSADO: URL de inventário inválida.");
    process.exit(2);
  }
  try {
    assertSupabaseTarget(parsed, process.env);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const host = (parsed.hostname || "").toLowerCase();
  const isLocal =
    host === "" || host === "localhost" || host === "127.0.0.1" ||
    host === "::1" || host.endsWith(".localhost");
  const sslmode = parsed.searchParams.get("sslmode") || "";
  if (
    !isLocal &&
    !["require", "verify-ca", "verify-full"].includes(sslmode)
  ) {
    console.error(
      "RECUSADO: alvo remoto sem sslmode=require/verify-*: " +
        "inventário não conecta sem TLS.",
    );
    process.exit(2);
  }
  const client = new pg.Client({
    connectionString: url,
    application_name: "gestconfeita-db-inventory",
  });
  await client.connect();
  try {
    const inv = await collectInventory(client);
    console.log(formatInventory(inv, "standalone"));
    const gate = evaluateGate(inv);
    console.log(formatGate(gate, "standalone"));
    process.exitCode = gate.failures.length ? 1 : 0;
  } finally {
    await client.end().catch(() => {});
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(`FALHA no inventário: ${err.message}`);
    process.exit(1);
  });
}
