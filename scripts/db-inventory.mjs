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
// A trava cobre invariantes que as migrations 001–041 afirmam
// fechar. O que ela NÃO fecha sozinha (registrado, não fingido):
//   * resíduo de escrita de `authenticated` fora da matriz
//     (F1 da 2.1: INSERT/UPDATE/DELETE a mais por auto-expose) —
//     sem uma matriz esperada de grants (migration 042, subetapa
//     2.4) não há como distinguir grant legítimo de resíduo só
//     pelo catálogo; o inventário imprime as contagens para diff
//     e a trava pega a parte detectável (TRUNCATE/REFERENCES/
//     TRIGGER/MAINTAIN, defaults abertos, TEMP, schema).
//   * `anon` com USAGE no schema `app` (F9) — aviso, fecha na 2.4.

import pg from "pg";
import { pathToFileURL } from "node:url";

export const APP_ROLES = [
  "anon",
  "authenticated",
  "storefront_server",
  "service_role",
  "authenticator",
];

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

  const historyGrants = await q(
    `select coalesce(r.rolname,'PUBLIC') grantee, a.privilege_type
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     cross join lateral aclexplode(c.relacl) a
     left join pg_roles r on r.oid = a.grantee
     where n.nspname = 'gestconfeita' and c.relname = 'schema_migrations'`,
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
      warnings.push(
        "anon mantém USAGE no schema app (3 funções públicas); " +
          "fechamento mapeado para a subetapa 2.4 (F9)",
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

  const historyOpen = inv.historyGrants.filter(
    (g) => g.grantee === "PUBLIC" || APP_ROLES.includes(g.grantee),
  );
  if (historyOpen.length) {
    failures.push(
      "histórico gestconfeita.schema_migrations concedido a: " +
        [...new Set(historyOpen.map((g) => g.grantee))].join(", "),
    );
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
