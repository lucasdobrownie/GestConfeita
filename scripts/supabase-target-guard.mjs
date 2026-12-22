// GestConfeita — trava de alvo Supabase dos scripts do operador
// (Etapa 4, subetapa 4.1: gate do provedor real descartável).
//
// Antes de qualquer conexão, os scripts identificam o projeto
// pelo Project Ref embutido na URL e recusam:
//   * o projeto OFICIAL, sempre, mesmo se declarado como
//     esperado (denylist dura — acidente de copiar/colar a URL
//     de produção no ambiente do gate não conecta);
//   * alvo Supabase remoto sem GESTCONFEITA_EXPECTED_SUPABASE_REF
//     declarado no ambiente do operador (fail-closed: quem roda
//     declara explicitamente em qual projeto quer operar);
//   * ref da URL diferente do declarado (ex.: gate declara o
//     descartável e a URL aponta para outro projeto).
// Alvo local (localhost/socket) e remoto não-Supabase sem ref
// declarado seguem as regras existentes de cada script (TLS,
// pooler). A URL e a senha nunca são impressas nas mensagens.
//
// HOST EFETIVO (correção bloqueante da 4.1): numa URI
// PostgreSQL, os parâmetros da query string têm precedência
// sobre a autoridade — é assim que o `pg`
// (pg-connection-string: config.host/user/port vêm da query e
// só caem para a autoridade se ausentes) e o libpq/psql
// (parâmetros da query substituem os componentes da URI)
// interpretam a conexão. Validar só parsed.hostname deixava
// `db.<descartável>...?host=db.<oficial>...` passar na trava
// e conectar no oficial. Por isso, para postgres:// e
// postgresql://, esta trava:
//   * calcula o destino efetivo (host/user/port da query
//     vencendo a autoridade) e valida o Project Ref DELE;
//   * recusa divergência entre autoridade e destino efetivo
//     (autoridade oficial + host descartável também recusa:
//     qualquer menção ao oficial é denylist, e URI que diz
//     dois destinos é ambígua);
//   * recusa parâmetros que desviam sem validação segura:
//     hostaddr (IP não prova equivalência com o host sem
//     DNS), service/servicefile (arquivo externo define o
//     destino), ssl (ambíguo frente a sslmode), duplicados
//     (primeiro × último diverge entre clientes), variantes
//     de caixa, multi-host (vírgula = failover p/ outro
//     destino) e fragmento (#...);
//   * recusa variáveis PG* do ambiente que mudariam o
//     destino efetivo fora da URI (PGHOST/PGHOSTADDR/
//     PGSERVICE* sempre; PGUSER/PGPORT quando a URI não fixa
//     o componente — `pg` e libpq leem essas variáveis);
//   * devolve host/porta/isLocal/sslmode EFETIVOS para o
//     chamador aplicar TLS e regra do pooler sobre o destino
//     real, não sobre a autoridade.
// Autoridade local + ?host=<remoto> é o único desvio aceito,
// e só porque o destino efetivo passa a ser validado por
// inteiro (ref declarado + TLS no chamador). Socket Unix
// (?host=/caminho) segue local.
//
// TLS E AMBIENTE (auditoria complementar da 4.1): o `pg` lê
// PGSSLMODE quando a URI não fixa ssl (connection-parameters:
// config.ssl indefinido cai para o ambiente) e o libpq/psql
// lê PGSSLMODE/PGSSL*/PGREQUIRESSL como padrão herdado.
// Para alvo REMOTO, a URI validada é a única fonte da
// política de TLS: qualquer PGSSLMODE/PGSSL/PGSSL*/
// PGREQUIRESSL definido no ambiente recusa antes de
// conectar (disable/prefer/allow enfraqueceriam ou criariam
// ambiguidade entre clientes; PGSSLROOTCERT/PGSSLCERT
// trocariam a âncora de confiança). NODE_TLS_REJECT_
// UNAUTHORIZED=0 e NODE_EXTRA_CA_CERTS também recusam em
// alvo remoto (pg/fetch do Node). Na URI, parâmetros ssl*
// além de sslmode (sslcert/sslrootcert/...),
// uselibpqcompat (sslmode=require viraria
// rejectUnauthorized=false no pg) e dbname/password (desvio
// de banco/credencial fora da autoridade) recusam sempre.
//
// Formatos reconhecidos:
//   * API/Storage: https://<ref>.supabase.co
//   * conexão direta: db.<ref>.supabase.co
//   * pooler: usuário <papel>.<ref> em *.pooler.supabase.com
//     (postgres/app_server/app_job — login mínimo da aplicação
//     usa app_server.<ref>; papel fora da lista não identifica)

/** Projeto oficial: scripts do operador nunca conectam nele. */
export const FORBIDDEN_SUPABASE_REF = "xpbwsekchkjckcqzpasf";

const REF_RE = /^[a-z0-9]{20}$/;

/** Exceção restrita: só dry-run-rollback no workflow oficial. */
export function officialDryRunRollbackAuthorized(env = process.env, mode = "") {
  return env.GITHUB_ACTIONS === "true"
    && (env.GITHUB_WORKFLOW_REF || "").includes(".github/workflows/dry-run-rollback-oficial.yml@")
    && env.GITHUB_REF_NAME === "desenvolvimento"
    && env.GESTCONFEITA_GITHUB_ENVIRONMENT === "gestconfeita-oficial-dry-run"
    && env.GESTCONFEITA_DRY_RUN_CONFIRMATION === "CONFIRM_OFFICIAL_DRY_RUN_ROLLBACK"
    && mode === "dry-run-apply";
}


function normalizeHost(host) {
  let h = (host || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1); // FQDN com ponto final
  return h;
}

function isLocalHost(host) {
  return (
    host === "" ||
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.startsWith("/") // socket Unix
  );
}

function refFromHostUser(host, user) {
  let m = /^([a-z0-9]{20})\.supabase\.co$/.exec(host);
  if (m) return m[1];
  m = /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(host);
  if (m) return m[1];
  if (host.endsWith(".pooler.supabase.com")) {
    m = /^(?:postgres|app_server|app_job)\.([a-z0-9]{20})$/.exec(user || "");
    if (m) return m[1];
    return "pooler-sem-ref"; // pooler Supabase sem ref legível
  }
  return null;
}

/** Extrai o Project Ref de uma URL já parseada, ou null. */
export function supabaseRefFromUrl(parsed) {
  const host = normalizeHost(parsed.hostname || "");
  let user = "";
  try {
    user = decodeURIComponent(parsed.username || "");
  } catch {
    user = parsed.username || "";
  }
  return refFromHostUser(host, user);
}

function refuse(message) {
  throw new Error(`RECUSADO: ${message} Nada foi conectado.`);
}

/**
 * Destino efetivo de uma URI PostgreSQL, como `pg` e
 * libpq/psql o interpretam, ou recusa de URI ambígua.
 * Não imprime URL nem credencial.
 */
export function effectivePostgresTarget(parsed, env = process.env, mode = "") {
  if (parsed.hash) {
    refuse(
      "URI PostgreSQL com fragmento (#...) é ambígua entre " +
        "clientes e não é aceita pelos scripts do operador.",
    );
  }
  const params = [...parsed.searchParams.entries()];
  const seen = new Set();
  for (const [key] of params) {
    if (seen.has(key)) {
      refuse(
        `parâmetro '${key}' duplicado na URI PostgreSQL: ` +
          "clientes divergem entre o primeiro e o último " +
          "valor, então o destino não é validável.",
      );
    }
    seen.add(key);
  }
  const get = (key) => {
    const v = parsed.searchParams.get(key);
    return v === null ? null : v;
  };
  // Variantes de caixa e parâmetros de desvio sem validação
  // segura: recusados em qualquer forma.
  for (const [key] of params) {
    const lower = key.toLowerCase();
    if (lower !== key &&
        ["host", "hostaddr", "port", "user", "service",
         "servicefile", "ssl", "sslmode"].includes(lower)) {
      refuse(
        `parâmetro '${key}' fora da caixa canônica na URI ` +
          "PostgreSQL: interpretação divergente entre clientes.",
      );
    }
  }
  if (get("hostaddr") !== null) {
    refuse(
      "parâmetro hostaddr na URI PostgreSQL desvia a conexão " +
        "para um IP cuja equivalência com o host validado não " +
        "é demonstrável sem DNS; URI ambígua não conecta.",
    );
  }
  for (const key of ["service", "servicefile"]) {
    if (get(key) !== null) {
      refuse(
        `parâmetro ${key} na URI PostgreSQL define o destino ` +
          "em arquivo externo, fora da URI validada.",
      );
    }
  }
  if (get("ssl") !== null) {
    refuse(
      "parâmetro ssl na URI PostgreSQL é ambíguo frente a " +
        "sslmode entre clientes; use só sslmode.",
    );
  }
  // Parâmetros que enfraquecem/trocam o TLS ou desviam
  // banco/credencial fora da autoridade validada.
  for (const [key] of params) {
    const lower = key.toLowerCase();
    if (lower.startsWith("ssl") && lower !== "sslmode") {
      refuse(
        `parâmetro ${key} na URI PostgreSQL altera o TLS ` +
          "validado (certificado/âncora de confiança fora da " +
          "política); use só sslmode=require/verify-*.",
      );
    }
    if (lower === "uselibpqcompat") {
      refuse(
        "parâmetro uselibpqcompat na URI PostgreSQL " +
          "enfraquece o sslmode no pg (require viraria sem " +
          "verificação de certificado); não é aceito.",
      );
    }
    if (lower === "dbname" || lower === "password") {
      refuse(
        `parâmetro ${key} na URI PostgreSQL desvia ` +
          "banco/credencial para fora da autoridade validada.",
      );
    }
  }

  const authorityHost = normalizeHost(parsed.hostname || "");
  let authorityUser = "";
  try {
    authorityUser = decodeURIComponent(parsed.username || "");
  } catch {
    refuse("usuário da URI PostgreSQL com codificação inválida.");
  }
  const authorityPort = parsed.port || "";

  const queryHost = get("host");
  const queryUser = get("user");
  const queryPort = get("port");
  for (const [key, value] of [["host", queryHost],
                              ["user", queryUser],
                              ["port", queryPort]]) {
    if (value !== null && value.trim() === "") {
      refuse(
        `parâmetro ${key} vazio na URI PostgreSQL: clientes ` +
          "divergem entre ignorar e usar o padrão do ambiente.",
      );
    }
  }
  let effectiveHost = authorityHost;
  if (queryHost !== null) {
    if (/[\s,]/.test(queryHost)) {
      refuse(
        "parâmetro host com espaço ou vírgula (multi-host/" +
          "failover) pode desviar para outro destino; URI " +
          "ambígua não conecta.",
      );
    }
    effectiveHost = normalizeHost(queryHost);
  }
  if (/[\s,]/.test(authorityHost)) {
    refuse("host da autoridade com espaço ou vírgula (multi-host).");
  }
  const effectiveUser = queryUser !== null ? queryUser : authorityUser;
  let effectivePort = authorityPort;
  if (queryPort !== null) {
    if (!/^\d+$/.test(queryPort)) {
      refuse("parâmetro port não numérico na URI PostgreSQL.");
    }
    if (authorityPort && authorityPort !== queryPort) {
      refuse(
        "parâmetro port diverge da porta da autoridade: a " +
          "URI declara dois destinos e não é validável.",
      );
    }
    effectivePort = queryPort;
  }

  // Variáveis PG* que mudariam o destino fora da URI.
  for (const key of ["PGHOST", "PGHOSTADDR", "PGSERVICE",
                     "PGSERVICEFILE"]) {
    if ((env[key] || "").trim() !== "") {
      refuse(
        `${key} definido no ambiente pode desviar o destino ` +
          "efetivo para fora da URI validada; limpe o ambiente " +
          "do operador antes de rodar.",
      );
    }
  }
  if ((env.PGUSER || "").trim() !== "" && !effectiveUser) {
    refuse(
      "PGUSER definido no ambiente e URI sem usuário: o " +
        "usuário efetivo (e o ref do pooler) viria do ambiente.",
    );
  }
  if ((env.PGPORT || "").trim() !== "" && !effectivePort) {
    refuse(
      "PGPORT definido no ambiente e URI sem porta: a porta " +
        "efetiva viria do ambiente, fora da URI validada.",
    );
  }
  const uriDatabase = (parsed.pathname || "").replace(/^\//, "");
  if ((env.PGDATABASE || "").trim() !== "" && !uriDatabase) {
    refuse(
      "PGDATABASE definido no ambiente e URI sem banco: o " +
        "banco efetivo viria do ambiente, fora da URI validada.",
    );
  }
  if ((env.PGPASSWORD || "").trim() !== "" && !parsed.password) {
    refuse(
      "PGPASSWORD definido no ambiente e URI sem senha: a " +
        "credencial efetiva viria do ambiente herdado.",
    );
  }

  // TLS herdado do ambiente não enfraquece alvo remoto: a
  // URI validada (sslmode) é a única fonte da política.
  if (!isLocalHost(effectiveHost)) {
    for (const key of Object.keys(env)) {
      if ((key === "PGSSLMODE" || key === "PGREQUIRESSL" ||
           key.startsWith("PGSSL")) &&
          (env[key] || "").trim() !== "") {
        refuse(
          `${key} definido no ambiente pode enfraquecer ou ` +
            "trocar o TLS do alvo remoto (disable/prefer/" +
            "âncora de confiança herdada); limpe o ambiente " +
            "do operador — o sslmode da URI validada manda.",
        );
      }
    }
    if (["0", "false"].includes(
          (env.NODE_TLS_REJECT_UNAUTHORIZED || "").trim()
            .toLowerCase())) {
      refuse(
        "NODE_TLS_REJECT_UNAUTHORIZED desligando a " +
          "verificação de certificado enfraquece o TLS do " +
          "alvo remoto; limpe o ambiente do operador.",
      );
    }
    if ((env.NODE_EXTRA_CA_CERTS || "").trim() !== "") {
      refuse(
        "NODE_EXTRA_CA_CERTS definido no ambiente troca a " +
          "âncora de confiança do TLS do alvo remoto; limpe " +
          "o ambiente do operador.",
      );
    }
  }

  const refAuthority = refFromHostUser(authorityHost, authorityUser);
  const refEffective = refFromHostUser(effectiveHost, effectiveUser);

  if ((refAuthority === FORBIDDEN_SUPABASE_REF ||
      refEffective === FORBIDDEN_SUPABASE_REF) &&
      !officialDryRunRollbackAuthorized(env, mode)) {
    refuse(
      "a URI aponta para o projeto oficial (autoridade ou " +
        "host efetivo). Scripts do operador só rodam no " +
        "projeto declarado (gate: o descartável).",
    );
  }
  if (queryHost !== null && effectiveHost !== authorityHost) {
    // Único desvio aceito: autoridade local/socket/ausente
    // para o destino efetivo, validado por inteiro abaixo.
    // Qualquer autoridade remota divergente é ambiguidade.
    if (!isLocalHost(authorityHost)) {
      refuse(
        "parâmetro host diverge do host da autoridade: o " +
          "destino efetivo não é o declarado na URI e a " +
          "divergência não é aceita pelos scripts do operador.",
      );
    }
  }
  if (queryUser !== null && authorityUser &&
      queryUser !== authorityUser &&
      (refAuthority || refEffective ||
       effectiveHost.endsWith(".pooler.supabase.com"))) {
    refuse(
      "parâmetro user diverge do usuário da autoridade num " +
        "alvo Supabase/pooler: o Project Ref efetivo não é " +
        "o declarado na URI.",
    );
  }
  if (refAuthority && refEffective &&
      refAuthority !== refEffective) {
    refuse(
      "Project Ref da autoridade difere do host efetivo; " +
        "URI ambígua não conecta.",
    );
  }

  return {
    ref: refEffective,
    effectiveHost,
    effectivePort,
    effectiveUser,
    isLocal: isLocalHost(effectiveHost),
    sslmode: get("sslmode") || "",
  };
}

/**
 * Confere o alvo antes de conectar. `parsed` é a URL já
 * validada pelo script chamador; `env` é o ambiente do
 * operador. Lança Error com recusa clara (sem URL/senha).
 * Devolve também o destino efetivo para o chamador aplicar
 * TLS/pooler sobre ele.
 */
export function assertSupabaseTarget(parsed, env = process.env, mode = "") {
  const expected = (env.GESTCONFEITA_EXPECTED_SUPABASE_REF || "")
    .trim()
    .toLowerCase();
  if (expected && !REF_RE.test(expected)) {
    refuse(
      "GESTCONFEITA_EXPECTED_SUPABASE_REF fora do formato " +
        "de Project Ref (20 caracteres).",
    );
  }
  if (expected === FORBIDDEN_SUPABASE_REF &&
      !officialDryRunRollbackAuthorized(env, mode)) {
    refuse(
      "o projeto oficial nunca é alvo dos scripts do " +
        "operador, mesmo declarado como esperado.",
    );
  }

  // Alvo HTTPS remoto (API/Storage via fetch do Node): o
  // ambiente não pode desligar a verificação de certificado
  // nem trocar a âncora de confiança.
  if (parsed.protocol === "https:" &&
      !isLocalHost(normalizeHost(parsed.hostname || ""))) {
    if (["0", "false"].includes(
          (env.NODE_TLS_REJECT_UNAUTHORIZED || "").trim()
            .toLowerCase())) {
      refuse(
        "NODE_TLS_REJECT_UNAUTHORIZED desligando a " +
          "verificação de certificado enfraquece o TLS do " +
          "alvo remoto; limpe o ambiente do operador.",
      );
    }
    if ((env.NODE_EXTRA_CA_CERTS || "").trim() !== "") {
      refuse(
        "NODE_EXTRA_CA_CERTS definido no ambiente troca a " +
          "âncora de confiança do TLS do alvo remoto; limpe " +
          "o ambiente do operador.",
      );
    }
  }

  const isPostgres = ["postgres:", "postgresql:"]
    .includes(parsed.protocol);
  const target = isPostgres
    ? effectivePostgresTarget(parsed, env, mode)
    : {
        ref: supabaseRefFromUrl(parsed),
        effectiveHost: normalizeHost(parsed.hostname || ""),
        effectivePort: parsed.port || "",
        effectiveUser: "",
        isLocal: isLocalHost(normalizeHost(parsed.hostname || "")),
        sslmode: "",
      };
  const ref = target.ref;

  if (ref === FORBIDDEN_SUPABASE_REF &&
      !officialDryRunRollbackAuthorized(env, mode)) {
    refuse(
      "a URL aponta para o projeto oficial. Scripts do " +
        "operador só rodam no projeto declarado (gate: o " +
        "descartável).",
    );
  }
  if (ref === "pooler-sem-ref") {
    refuse(
      "pooler Supabase sem Project Ref legível no usuário " +
        "efetivo (esperado <papel>.<ref>); alvo não " +
        "identificável não conecta.",
    );
  }
  if (ref && !expected) {
    refuse(
      "alvo Supabase remoto sem " +
        "GESTCONFEITA_EXPECTED_SUPABASE_REF declarado. Declare " +
        "explicitamente o projeto esperado (gate: o " +
        "descartável) no ambiente do operador.",
    );
  }
  if (ref && expected && ref !== expected) {
    refuse(
      "o Project Ref do destino efetivo difere do declarado " +
        "em GESTCONFEITA_EXPECTED_SUPABASE_REF. Confira o " +
        "ambiente antes de qualquer conexão.",
    );
  }
  if (!ref && expected && !target.isLocal) {
    refuse(
      "GESTCONFEITA_EXPECTED_SUPABASE_REF declarado, mas o " +
        "destino efetivo remoto não é identificável como " +
        "esse projeto Supabase.",
    );
  }
  return { ...target, expected: expected || null };
}

/**
 * TLS explícito para o cliente `pg` a partir do alvo já
 * validado: sslmode forte na URI vira verificação de
 * certificado explícita (nunca herdada de PGSSLMODE, que a
 * trava recusa em alvo remoto). Sem sslmode forte, devolve
 * undefined e o chamador já recusou remoto sem TLS (salvo
 * opt-in explícito do migrador, sem ambiente herdado).
 */
export function explicitPgSsl(target) {
  return ["require", "verify-ca", "verify-full"]
    .includes(target?.sslmode || "")
    ? { rejectUnauthorized: true }
    : undefined;
}
