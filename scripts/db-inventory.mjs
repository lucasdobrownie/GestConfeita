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
// A trava cobre invariantes que as migrations 001–044 afirmam
// fechar, incluindo os fechamentos da 2.4 (migration 042):
// resíduo destrutivo do auto-expose (F1), defaults abertos de
// qualquer criador (F2), grant direto a service_role/
// authenticator e column ACLs (F8), anon fora do schema app
// (F9), login mínimo (app_server/app_job) sem grant de tabela,
// memberships perigosas e dono dos objetos em app_owner. A
// matriz fina de INSERT/UPDATE/DELETE legítimos continua
// conferida por contagem impressa + testes da 042, não só pelo
// catálogo: grant legítimo e resíduo têm a mesma forma.

import pg from "pg";
import { pathToFileURL } from "node:url";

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

const DESTRUCTIVE = ["TRUNCATE", "REFERENCES", "TRIGGER"];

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
    if (anon.functionsApp.execute > 0) {
      failures.push(
        `anon executa ${anon.functionsApp.execute} função(ões) de app ` +
          "(F9: EXECUTE público fechado na 042)",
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
