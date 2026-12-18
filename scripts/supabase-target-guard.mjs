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
// Formatos reconhecidos:
//   * API/Storage: https://<ref>.supabase.co
//   * conexão direta: db.<ref>.supabase.co
//   * pooler: usuário postgres.<ref> em *.pooler.supabase.com

/** Projeto oficial: scripts do operador nunca conectam nele. */
export const FORBIDDEN_SUPABASE_REF = "xpbwsekchkjckcqzpasf";

const REF_RE = /^[a-z0-9]{20}$/;

/** Extrai o Project Ref de uma URL já parseada, ou null. */
export function supabaseRefFromUrl(parsed) {
  const host = (parsed.hostname || "").toLowerCase();
  let m = /^([a-z0-9]{20})\.supabase\.co$/.exec(host);
  if (m) return m[1];
  m = /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(host);
  if (m) return m[1];
  if (host.endsWith(".pooler.supabase.com")) {
    const user = decodeURIComponent(parsed.username || "");
    m = /^postgres\.([a-z0-9]{20})$/.exec(user);
    if (m) return m[1];
    return "pooler-sem-ref"; // pooler Supabase sem ref legível
  }
  return null;
}

/**
 * Confere o alvo antes de conectar. `parsed` é a URL já
 * validada pelo script chamador; `env` é o ambiente do
 * operador. Lança Error com recusa clara (sem URL/senha).
 */
export function assertSupabaseTarget(parsed, env = process.env) {
  const ref = supabaseRefFromUrl(parsed);
  const expected = (env.GESTCONFEITA_EXPECTED_SUPABASE_REF || "")
    .trim()
    .toLowerCase();
  if (expected && !REF_RE.test(expected)) {
    throw new Error(
      "RECUSADO: GESTCONFEITA_EXPECTED_SUPABASE_REF fora do " +
        "formato de Project Ref (20 caracteres). Nada foi conectado.",
    );
  }
  if (expected === FORBIDDEN_SUPABASE_REF) {
    throw new Error(
      "RECUSADO: o projeto oficial nunca é alvo dos scripts do " +
        "operador, mesmo declarado como esperado. Nada foi conectado.",
    );
  }
  if (ref === FORBIDDEN_SUPABASE_REF) {
    throw new Error(
      "RECUSADO: a URL aponta para o projeto oficial. Scripts " +
        "do operador só rodam no projeto declarado (gate: o " +
        "descartável). Nada foi conectado.",
    );
  }
  if (ref === "pooler-sem-ref") {
    throw new Error(
      "RECUSADO: pooler Supabase sem Project Ref legível no " +
        "usuário (esperado postgres.<ref>); alvo não identificável " +
        "não conecta. Nada foi conectado.",
    );
  }
  if (ref && !expected) {
    throw new Error(
      "RECUSADO: alvo Supabase remoto sem " +
        "GESTCONFEITA_EXPECTED_SUPABASE_REF declarado. Declare " +
        "explicitamente o projeto esperado (gate: o descartável) " +
        "no ambiente do operador. Nada foi conectado.",
    );
  }
  if (ref && expected && ref !== expected) {
    throw new Error(
      "RECUSADO: o Project Ref da URL difere do declarado em " +
        "GESTCONFEITA_EXPECTED_SUPABASE_REF. Confira o ambiente " +
        "antes de qualquer conexão. Nada foi conectado.",
    );
  }
  if (!ref && expected) {
    const host = (parsed.hostname || "").toLowerCase();
    const isLocal =
      host === "" ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".localhost");
    if (!isLocal) {
      throw new Error(
        "RECUSADO: GESTCONFEITA_EXPECTED_SUPABASE_REF declarado, " +
          "mas a URL remota não é identificável como esse projeto " +
          "Supabase. Nada foi conectado.",
      );
    }
  }
  return { ref, expected: expected || null };
}
