#!/usr/bin/env bash
# GestConfeita — prova de concorrência em PostgreSQL real
# (duas conexões psql por cenário). Ver README.md ao lado.
#
# Regras deste roteiro:
#   * Só roda em banco DESCARTÁVEL e vazio, com confirmação
#     explícita (GESTCONFEITA_PG_DISPOSABLE=1) e nome contendo
#     test/disposable. Host remoto exige ainda
#     GESTCONFEITA_PG_ALLOW_REMOTE=1. Nome/host com prod/
#     production/producao é recusado sempre.
#   * Nunca apaga banco (sem DROP DATABASE) e nunca imprime a
#     DATABASE_URL (pode conter senha).
#   * Contexto de ator é afirmado DENTRO da transação e ANTES
#     de assumir o papel, igual ao servidor (claims, 043; os
#     GUCs app.* são zerados e ignorados):
#       membro: request.jwt.claims={sub,role:authenticated,
#               aud:authenticated,exp} -> set local role authenticated
#       loja:   request.jwt.claims={role:storefront_server,
#               actor_kind:loja,company_id,exp}
#               -> set local role storefront_server
#     Cada sessão confere o próprio contexto no banco
#     (CONTEXTO_OK) antes de operar.
#   * O código de saída de TODA sessão é verificado. Falha
#     inesperada aborta o roteiro na hora (exit != 0), sem OK.
#     Quando a falha de uma sessão é o resultado esperado do
#     cenário, o roteiro exige exit != 0 E o erro específico
#     esperado no stderr daquela sessão — nada é mascarado.
#   * OK de cenário só depois de conferir o estado final no
#     banco (status/contagens/saldos/somas ou, no checkout,
#     os timestamps do relógio do banco). Sem isso, sem OK.
#   * A sessão A segura a trava (pg_sleep) e a B entra 1s
#     depois e bloqueia nela: a ordem do vencedor é
#     determinística. Se a sincronização inverter, o roteiro
#     FALHA explicitamente (não declara sucesso) e deve ser
#     repetido num banco descartável novo.
set -uo pipefail

cd "$(dirname "$0")/../.." || {
  echo "FALHA: não foi possível entrar na raiz do projeto" >&2
  exit 2
}

# ---- constantes do seed rotulado descartável -----------------
COMPANY_ID='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
OWNER_COMPANY_ID='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
OWNER1_ID='a1111111-1111-4111-8111-111111111111'
MEMBER_ID='a3333333-3333-4333-8333-333333333333'
OWNER2_ID='a4444444-4444-4444-8444-444444444444'
INGREDIENT_ID='c1111111-1111-4111-8111-111111111111'
LOCATION_ID='c2222222-2222-4222-8222-222222222222'
STOCK_ITEM_ID='c3333333-3333-4333-8333-333333333333'
LOT_ID='c4444444-4444-4444-8444-444444444444'
RESERVATION_ID='c5555555-5555-4555-8555-555555555555'
CUSTOMER_ID='d1111111-1111-4111-8111-111111111111'
SALES_ORDER_ID='d2222222-2222-4222-8222-222222222222'
PAYMENT_A_ID='d3333333-3333-4333-8333-333333333333'
PAYMENT_B_ID='d4444444-4444-4444-8444-444444444444'
HOLD_SECONDS=3
B_DELAY_SECONDS=1

fail() {
  echo "FALHA: $*" >&2
  echo "Sem prova de concorrência: nenhum cenário acima do" >&2
  echo "ponto da falha pode ser dado como comprovado." >&2
  exit 1
}

refuse() {
  echo "RECUSADO: $*" >&2
  echo "Nada foi executado no banco; sem prova de concorrência." >&2
  exit 2
}

if [ "$#" -gt 0 ]; then
  case "$1" in
    -h|--help)
      echo "Uso: GESTCONFEITA_PG_DISPOSABLE=1 \\"
      echo "  DATABASE_URL=postgres://postgres@localhost/gestconfeita_test_concurrency \\"
      echo "  bash scripts/pg-real-concurrency/run.sh"
      echo "Ver README.md ao lado (banco descartável e vazio)."
      exit 0
      ;;
    *)
      refuse "argumento desconhecido: $1 (ver --help)"
      ;;
  esac
fi

# ---- validação do alvo descartável (antes de conectar) -------
if [ -z "${DATABASE_URL:-}" ]; then
  refuse "DATABASE_URL não definida. Defina a URL de um banco
PostgreSQL real, descartável e vazio (nome com test/disposable)
e GESTCONFEITA_PG_DISPOSABLE=1. Sem isso não há prova."
fi
if [ "${GESTCONFEITA_PG_DISPOSABLE:-}" != "1" ]; then
  refuse "confirmação explícita ausente: defina
GESTCONFEITA_PG_DISPOSABLE=1 somente se o alvo for um banco
descartável, vazio e sem nenhum dado real."
fi

# Só aceita URI postgres:// ou postgresql:// — outro formato
# (conninfo por palavras-chave) não dá para validar com
# segurança aqui, então é recusado em vez de adivinhado.
if ! [[ "$DATABASE_URL" =~ ^postgres(ql)?://([^/]*)/([^/?#]+) ]]; then
  refuse "DATABASE_URL fora do formato postgres://host/banco;
não foi possível validar o alvo descartável."
fi
authority="${BASH_REMATCH[2]}"
db_name="${BASH_REMATCH[3]}"
db_name_lower="$(printf '%s' "$db_name" | tr '[:upper:]' '[:lower:]')"

if ! [[ "$db_name_lower" =~ (^|[^a-z])(test|disposable)([^a-z]|$) ]]; then
  refuse "nome do banco '$db_name' não contém test/disposable
como token (ex.: gestconfeita_test_concurrency)."
fi
if [[ "$db_name_lower" =~ (^|[^a-z])(prod|production|producao)([^a-z]|$) ]]; then
  refuse "nome do banco '$db_name' sugere produção."
fi

# Host efetivo: parâmetro ?host=... (socket local ou remoto)
# tem precedência sobre o host da autoridade da URI.
host_part="${authority##*@}"
case "$host_part" in
  \[*\]*)
    host_part="${host_part#\[}"
    host_part="${host_part%%\]*}"
    ;;
  *)
    host_part="${host_part%%:*}"
    ;;
esac
query_host=""
case "$DATABASE_URL" in
  *\?*)
    query_string="${DATABASE_URL#*\?}"
    query_string="${query_string%%#*}"
    old_ifs="$IFS"
    IFS='&'
    # shellcheck disable=SC2086
    set -- $query_string
    IFS="$old_ifs"
    for pair in "$@"; do
      case "$pair" in
        host=*) query_host="${pair#host=}" ;;
      esac
    done
    ;;
esac
effective_host="${query_host:-$host_part}"
effective_host_lower="$(printf '%s' "$effective_host" \
  | tr '[:upper:]' '[:lower:]')"

if [[ "$effective_host_lower" =~ (^|[^a-z])(prod|production|producao)([^a-z]|$) ]]; then
  refuse "host do alvo sugere produção/remoto sensível."
fi

is_local=0
case "$effective_host_lower" in
  ""|localhost|127.0.0.1|::1|*.localhost)
    is_local=1
    ;;
  /*|%2f*)
    # Socket Unix local (?host=/caminho ou %2Fcaminho).
    is_local=1
    ;;
esac
if [ "$is_local" -ne 1 ] \
  && [ "${GESTCONFEITA_PG_ALLOW_REMOTE:-}" != "1" ]; then
  refuse "host não é local (parece remoto). Além de
GESTCONFEITA_PG_DISPOSABLE=1 e nome test/disposable, um alvo
remoto descartável exige GESTCONFEITA_PG_ALLOW_REMOTE=1."
fi

# 4.1: mesma trava de alvo dos demais CLIs do operador, antes
# de qualquer psql/migrador — oficial sempre recusado, ref
# divergente/sem declaração também, e remoto sem TLS recusado.
guard_err="$(node --input-type=module -e '
import { assertSupabaseTarget } from "./scripts/supabase-target-guard.mjs";
try {
  const parsed = new URL(process.env.DATABASE_URL);
  // Host EFETIVO: ?host= vence a autoridade no libpq/psql;
  // a trava valida esse destino (e recusa hostaddr/desvios).
  const target = assertSupabaseTarget(parsed, process.env);
  const isLocal = target.isLocal;
  const sslmode = target.sslmode;
  if (!isLocal && !["require", "verify-ca", "verify-full"].includes(sslmode)) {
    throw new Error(
      "RECUSADO: alvo remoto sem sslmode=require/verify-*: " +
      "roteiro de concorrência não conecta sem TLS. " +
      "Nada foi conectado.");
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
' 2>&1)" || refuse "$guard_err"

# Defesa em profundidade: psql/libpq e o migrador filho não
# herdam destino/TLS do ambiente — a URI validada acima é a
# única fonte (a trava já recusou PG* conflitante em alvo
# remoto; aqui o ambiente é saneado também para alvo local).
unset PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGUSER \
  PGPORT PGDATABASE PGPASSWORD PGSSLMODE PGSSL PGSSLCERT \
  PGSSLKEY PGSSLROOTCERT PGSSLCRL PGSSLCRLDIR PGSSLSNI \
  PGSSLNEGOTIATION PGREQUIRESSL NODE_TLS_REJECT_UNAUTHORIZED \
  NODE_EXTRA_CA_CERTS

if ! command -v psql >/dev/null 2>&1; then
  refuse "psql não encontrado no PATH. Sem PostgreSQL real e
psql não há prova de concorrência entre conexões (pendência
bloqueante antes de produção)."
fi

migrations_dir="supabase/migrations"
[ -d "$migrations_dir" ] \
  || fail "diretório de migrations não encontrado: $migrations_dir"
for prefix in 038 039 040 041; do
  found=0
  for f in "$migrations_dir"/"$prefix"_*.sql; do
    [ -e "$f" ] && found=1
  done
  [ "$found" -eq 1 ] \
    || fail "migration $prefix não encontrada em $migrations_dir"
done

if [ "$is_local" -eq 1 ]; then
  echo "Alvo validado: banco '$db_name' (host local), descartável"
  echo "confirmado por GESTCONFEITA_PG_DISPOSABLE=1."
else
  echo "Alvo validado: banco '$db_name' (host remoto), descartável"
  echo "confirmado por GESTCONFEITA_PG_DISPOSABLE=1 e"
  echo "GESTCONFEITA_PG_ALLOW_REMOTE=1."
fi
echo "Este roteiro nunca apaga banco e exige banco vazio."

tmpdir="$(mktemp -d)" || fail "mktemp falhou"
trap 'rm -rf "$tmpdir"' EXIT

PSQL=(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -qAt -P pager=off)

# Consulta escalar de verificação (sessão administrativa do
# banco descartável, sem papel da aplicação assumido).
scalar() {
  local sql="$1" out rc
  out="$("${PSQL[@]}" -c "$sql" 2>"$tmpdir/scalar.err")"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "--- stderr da consulta de verificação ---" >&2
    cat "$tmpdir/scalar.err" >&2
    fail "consulta de verificação falhou (exit $rc): $sql"
  fi
  printf '%s' "$out"
}

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" != "$expected" ]; then
    fail "$label: esperado '$expected', obtido '$actual'"
  fi
  echo "  verificado no banco: $label = $actual"
}

# Executa um arquivo SQL fora dos pares (seed/pré-voo) e exige
# exit 0; qualquer falha aborta na hora, mostrando a saída.
run_sql_checked() {
  local label="$1" file="$2" rc
  "${PSQL[@]}" -f "$file" >"$tmpdir/step.out" 2>"$tmpdir/step.err"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "--- stdout ($label) ---" >&2
    cat "$tmpdir/step.out" >&2
    echo "--- stderr ($label) ---" >&2
    cat "$tmpdir/step.err" >&2
    fail "$label falhou (exit $rc)"
  fi
}

# ---- banco precisa estar vazio (novo a cada execução) --------
companies_table="$(scalar \
  "select coalesce(to_regclass('public.companies')::text, '')")" \
  || fail "não foi possível inspecionar o banco alvo"
if [ -n "$companies_table" ]; then
  existing="$(scalar "select count(*) from public.companies")" \
    || fail "não foi possível contar empresas do alvo"
  if [ "$existing" != "0" ]; then
    refuse "banco já tem $existing empresa(s); o roteiro exige
um banco descartável NOVO e vazio a cada execução (não
reaproveita nem limpa banco com dados)."
  fi
fi

# ---- migrations pelo migrador oficial (subetapa 2.2) ----------
# Mesmo caminho do deploy: scripts/migrate.mjs com checksum,
# lock, transação por arquivo, WARNING/NOTICE de privilégio como
# erro e trava de inventário pós-migração. Se o migrador reprovar
# (ex.: alvo que simula o provedor sem poder sobre os defaults —
# fechamento da subetapa 2.4), o roteiro para aqui, sem cenário
# dado como comprovado.
echo "== aplicando migrations pelo migrador (scripts/migrate.mjs)"
command -v node >/dev/null 2>&1 \
  || refuse "node não encontrado no PATH (o migrador é Node)."
MIGRATION_DATABASE_URL="$DATABASE_URL" \
  node scripts/migrate.mjs >"$tmpdir/migrator.out" \
  2>"$tmpdir/migrator.err"
rc=$?
cat "$tmpdir/migrator.out"
if [ "$rc" -ne 0 ]; then
  echo "--- stderr do migrador ---" >&2
  cat "$tmpdir/migrator.err" >&2
  fail "migrador falhou (exit $rc); nenhum cenário comprovado"
fi
migration_count="$(scalar \
  "select count(*) from gestconfeita.schema_migrations")" \
  || fail "não foi possível conferir o histórico do migrador"
echo "  $migration_count migrations registradas no histórico"

roles_found="$(scalar "select count(*) from pg_roles
  where rolname in ('authenticated', 'storefront_server', 'anon')")" \
  || fail "não foi possível conferir papéis"
assert_eq "papéis da aplicação existentes" "3" "$roles_found"
functions_found="$(scalar "select count(distinct proname)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'app' and p.proname in (
    'storefront_checkout_lock', 'expire_stock_reservations',
    'transition_stock_reservation')")" \
  || fail "não foi possível conferir funções"
assert_eq "funções de concorrência existentes" "3" "$functions_found"

# Pré-voo: a conexão administrativa precisa conseguir assumir
# os papéis da aplicação (SET LOCAL ROLE), senão as sessões
# falhariam por privilégio, não por concorrência.
cat >"$tmpdir/preflight.sql" <<'SQL'
begin;
set local role authenticated;
rollback;
begin;
set local role storefront_server;
rollback;
SQL
run_sql_checked "pré-voo de SET LOCAL ROLE" "$tmpdir/preflight.sql"
echo "  verificado: conexão assume authenticated e storefront_server"

# ---- seed rotulado descartável (só SQL, sem repositórios) ----
# Empresa principal (reserva/checkout/pagamentos) + empresa
# separada para governança de owner (não contamina os demais
# cenários). Saldo: 100 em mãos, 10 reservados, reserva ativa
# vencida de 10. Encomenda confirmada de R$ 100, sem pagamentos.
cat >"$tmpdir/seed.sql" <<SQL
begin;
insert into public.companies(id, name, slug) values
  ('$COMPANY_ID', 'Empresa Teste PG Concorrencia',
   'empresa-teste-pg-concorrencia'),
  ('$OWNER_COMPANY_ID', 'Empresa Teste PG Owner',
   'empresa-teste-pg-owner');
insert into public.profiles(id, display_name) values
  ('$OWNER1_ID', 'Owner Um Teste PG'),
  ('$MEMBER_ID', 'Membro Teste PG'),
  ('$OWNER2_ID', 'Owner Dois Teste PG');
insert into public.company_members(company_id, user_id, role)
values
  ('$COMPANY_ID', '$OWNER1_ID', 'owner'),
  ('$COMPANY_ID', '$MEMBER_ID', 'member'),
  ('$COMPANY_ID', '$OWNER2_ID', 'owner'),
  ('$OWNER_COMPANY_ID', '$OWNER1_ID', 'owner'),
  ('$OWNER_COMPANY_ID', '$OWNER2_ID', 'owner');
insert into public.ingredients(
  id, company_id, name, kind, base_unit_code)
values ('$INGREDIENT_ID', '$COMPANY_ID',
  'Ingrediente Teste PG Concorrencia', 'ingrediente', 'g');
-- A empresa já nasce com local padrão 'Principal' (trigger);
-- o local do seed é adicional, com id fixo para conferência.
insert into public.stock_locations(id, company_id, name, is_default)
values ('$LOCATION_ID', '$COMPANY_ID',
  'Local Teste PG Concorrencia', false);
-- O ingrediente já nasce com item de estoque (trigger); só
-- fixa o id dele para as conferências do roteiro.
update public.stock_items set id = '$STOCK_ITEM_ID'
 where company_id = '$COMPANY_ID'
   and ingredient_id = '$INGREDIENT_ID';
insert into public.stock_lots(
  id, company_id, stock_item_id, location_id, lot_code,
  initial_qty, acquisition_unit_cost, status, expires_at)
values ('$LOT_ID', '$COMPANY_ID', '$STOCK_ITEM_ID',
  '$LOCATION_ID', 'LOTE-TESTE-PG', 100, 1, 'ativo',
  date '2099-01-01');
insert into public.stock_lot_balances(
  company_id, lot_id, stock_item_id, location_id,
  qty_on_hand, qty_reserved)
values ('$COMPANY_ID', '$LOT_ID', '$STOCK_ITEM_ID',
  '$LOCATION_ID', 100, 10);
insert into public.stock_item_balances(
  company_id, stock_item_id, location_id,
  qty_on_hand, qty_reserved, average_unit_cost, total_value)
values ('$COMPANY_ID', '$STOCK_ITEM_ID', '$LOCATION_ID',
  100, 10, 1, 100);
insert into public.customers(id, company_id, name, source)
values ('$CUSTOMER_ID', '$COMPANY_ID',
  'Cliente Teste PG Concorrencia', 'manual');
insert into public.sales_orders(
  id, company_id, customer_id, document_kind, status, origin,
  order_number, order_year, subtotal_amount, total_amount,
  created_by)
values ('$SALES_ORDER_ID', '$COMPANY_ID', '$CUSTOMER_ID',
  'encomenda', 'confirmado', 'pedido_rapido', 9001, 2099,
  100, 100, '$OWNER1_ID');
insert into public.stock_reservations(
  id, company_id, status, source_type, source_id, source_kind,
  idempotency_key, payload_hash, expires_at, created_by)
values ('$RESERVATION_ID', '$COMPANY_ID', 'ativa', 'encomenda',
  '$SALES_ORDER_ID', 'produtos', 'pg-conc-reserva-1',
  'teste-pg-concorrencia', now() - interval '1 hour',
  '$OWNER1_ID');
insert into public.stock_reservation_lines(
  company_id, reservation_id, stock_item_id, lot_id,
  location_id, qty_reserved, qty_consumed)
values ('$COMPANY_ID', '$RESERVATION_ID', '$STOCK_ITEM_ID',
  '$LOT_ID', '$LOCATION_ID', 10, 0);
commit;
SQL
run_sql_checked "seed rotulado descartável" "$tmpdir/seed.sql"
echo "== seed descartável aplicado; conferindo pré-condições"
assert_eq "owners na empresa principal" "2" "$(scalar \
  "select count(*) from public.company_members
    where company_id = '$COMPANY_ID' and role = 'owner'")"
assert_eq "owners na empresa de governança" "2" "$(scalar \
  "select count(*) from public.company_members
    where company_id = '$OWNER_COMPANY_ID' and role = 'owner'")"
assert_eq "status inicial da reserva" "ativa" "$(scalar \
  "select status from public.stock_reservations
    where company_id = '$COMPANY_ID' and id = '$RESERVATION_ID'")"
assert_eq "reservado inicial no item" "10.000000" "$(scalar \
  "select qty_reserved::text from public.stock_item_balances
    where company_id = '$COMPANY_ID'
      and stock_item_id = '$STOCK_ITEM_ID'
      and location_id = '$LOCATION_ID'")"
assert_eq "pagamentos iniciais da encomenda" "0" "$(scalar \
  "select count(*) from public.sales_order_payments
    where company_id = '$COMPANY_ID'
      and sales_order_id = '$SALES_ORDER_ID'")"
assert_eq "total da encomenda" "100.00" "$(scalar \
  "select total_amount::text from public.sales_orders
    where company_id = '$COMPANY_ID' and id = '$SALES_ORDER_ID'")"

# ---- par concorrente com exit codes sempre verificados -------
# $1 rótulo, $2 arquivo A, $3 arquivo B,
# $4 erro esperado da sessão B (vazio = B deve ter exit 0),
# $5 padrão obrigatório no stdout de A (vazio = nenhum).
# A entra primeiro e segura a trava; B entra depois e bloqueia.
PAIR_A_OUT=""
PAIR_B_OUT=""
run_pair() {
  local label="$1" file_a="$2" file_b="$3"
  local expected_b_error="$4" expected_a_pattern="$5"
  local pid_a pid_b rc_a rc_b
  PAIR_A_OUT="$tmpdir/pair-a.out"
  PAIR_B_OUT="$tmpdir/pair-b.out"

  PGAPPNAME="gestconfeita-pg-conc-a" "${PSQL[@]}" -f "$file_a" \
    >"$PAIR_A_OUT" 2>"$tmpdir/pair-a.err" &
  pid_a=$!
  sleep "$B_DELAY_SECONDS"
  PGAPPNAME="gestconfeita-pg-conc-b" "${PSQL[@]}" -f "$file_b" \
    >"$PAIR_B_OUT" 2>"$tmpdir/pair-b.err" &
  pid_b=$!

  rc_a=0
  wait "$pid_a" || rc_a=$?
  rc_b=0
  wait "$pid_b" || rc_b=$?

  echo "  sessão A: exit $rc_a"
  echo "  --- stdout A ---"
  cat "$PAIR_A_OUT"
  echo "  --- stderr A ---"
  cat "$tmpdir/pair-a.err"
  echo "  sessão B: exit $rc_b"
  echo "  --- stdout B ---"
  cat "$PAIR_B_OUT"
  echo "  --- stderr B ---"
  cat "$tmpdir/pair-b.err"

  # Contexto conferido dentro de cada sessão, no banco.
  if ! grep -qx 'CONTEXTO_OK' "$PAIR_A_OUT"; then
    fail "$label: sessão A sem CONTEXTO_OK (contexto de ator
não comprovado); ver saída acima"
  fi
  if ! grep -qx 'CONTEXTO_OK' "$PAIR_B_OUT"; then
    fail "$label: sessão B sem CONTEXTO_OK (contexto de ator
não comprovado); ver saída acima"
  fi
  if grep -qx 'CONTEXTO_INVALIDO' "$PAIR_A_OUT" \
    || grep -qx 'CONTEXTO_INVALIDO' "$PAIR_B_OUT"; then
    fail "$label: contexto de ator inválido numa sessão"
  fi

  if [ "$rc_a" -ne 0 ]; then
    fail "$label: sessão A (vencedora esperada) falhou com
exit $rc_a; ver stderr A acima"
  fi
  if [ -n "$expected_a_pattern" ] \
    && ! grep -q "$expected_a_pattern" "$PAIR_A_OUT"; then
    fail "$label: stdout de A sem o marcador esperado
'$expected_a_pattern'"
  fi

  if [ -z "$expected_b_error" ]; then
    if [ "$rc_b" -ne 0 ]; then
      fail "$label: sessão B devia ter exit 0, teve exit $rc_b;
ver stderr B acima"
    fi
  else
    if [ "$rc_b" -eq 0 ]; then
      fail "$label: sessão B devia falhar com
'$expected_b_error', mas teve exit 0"
    fi
    if ! grep -qF "$expected_b_error" "$tmpdir/pair-b.err"; then
      fail "$label: sessão B falhou (exit $rc_b) sem o erro
esperado '$expected_b_error'; ver stderr B acima"
    fi
    echo "  falha esperada de B comprovada: exit $rc_b com"
    echo "  '$expected_b_error' no stderr"
  fi
}

# Contextos reutilizados (texto SQL; claims antes do papel).
member_context() {
  local user_id="$1"
  cat <<SQL
begin;
select set_config('request.jwt.claims',
  jsonb_build_object('sub', '$user_id',
    'role', 'authenticated', 'aud', 'authenticated',
    'iat', extract(epoch from now())::bigint,
    'exp', extract(epoch from now())::bigint + 3600)::text,
  true);
select set_config('app.user_id', '', true);
select set_config('app.actor_kind', '', true);
select set_config('app.company_id', '', true);
set local role authenticated;
set local lock_timeout = '15s';
set local statement_timeout = '30s';
select case when current_setting('role', true) = 'authenticated'
  and app.current_user_id() = '$user_id'::uuid
  then 'CONTEXTO_OK' else 'CONTEXTO_INVALIDO' end;
SQL
}

storefront_context() {
  cat <<SQL
begin;
select set_config('request.jwt.claims',
  jsonb_build_object('role', 'storefront_server',
    'actor_kind', 'loja', 'company_id', '$COMPANY_ID',
    'iat', extract(epoch from now())::bigint,
    'exp', extract(epoch from now())::bigint + 900)::text,
  true);
select set_config('app.user_id', '', true);
select set_config('app.actor_kind', '', true);
select set_config('app.company_id', '', true);
set local role storefront_server;
set local lock_timeout = '15s';
set local statement_timeout = '30s';
select case when current_setting('role', true) = 'storefront_server'
  and app.is_storefront_for('$COMPANY_ID'::uuid)
  and app.current_user_id() is null
  then 'CONTEXTO_OK' else 'CONTEXTO_INVALIDO' end;
SQL
}

# ---- cenário 1: expiração × liberação da mesma reserva -------
# A (membro) expira a reserva vencida e segura a transação;
# B (owner) tenta liberar a mesma reserva e bloqueia na trava
# do item/reserva. Depois do commit de A, B enxerga a reserva
# já expirada e deve falhar com reserva_nao_ativa. O saldo
# reservado volta exatamente uma vez (10 -> 0, mãos intactas).
echo "== cenário 1: expiração x liberação da mesma reserva"
{
  member_context "$MEMBER_ID"
  cat <<SQL
select app.expire_stock_reservations('$COMPANY_ID'::uuid);
select pg_sleep($HOLD_SECONDS);
commit;
SQL
} >"$tmpdir/c1-a.sql"
{
  member_context "$OWNER1_ID"
  cat <<SQL
select app.transition_stock_reservation(
  '$COMPANY_ID'::uuid, '$RESERVATION_ID'::uuid, 'liberada');
commit;
SQL
} >"$tmpdir/c1-b.sql"
run_pair "cenário 1 (expiração x liberação)" \
  "$tmpdir/c1-a.sql" "$tmpdir/c1-b.sql" \
  "reserva_nao_ativa" '"expired": 1'
assert_eq "status final da reserva" "expirada" "$(scalar \
  "select status from public.stock_reservations
    where company_id = '$COMPANY_ID' and id = '$RESERVATION_ID'")"
assert_eq "reservado final no item" "0.000000" "$(scalar \
  "select qty_reserved::text from public.stock_item_balances
    where company_id = '$COMPANY_ID'
      and stock_item_id = '$STOCK_ITEM_ID'
      and location_id = '$LOCATION_ID'")"
assert_eq "em mãos final no item" "100.000000" "$(scalar \
  "select qty_on_hand::text from public.stock_item_balances
    where company_id = '$COMPANY_ID'
      and stock_item_id = '$STOCK_ITEM_ID'
      and location_id = '$LOCATION_ID'")"
assert_eq "reservado final no lote" "0.000000" "$(scalar \
  "select qty_reserved::text from public.stock_lot_balances
    where company_id = '$COMPANY_ID' and lot_id = '$LOT_ID'")"
assert_eq "transições auditadas da reserva" "1" "$(scalar \
  "select count(*) from public.audit_logs
    where company_id = '$COMPANY_ID'
      and action = 'transition_stock_reservation'
      and entity_id = '$RESERVATION_ID'")"
echo "OK cenário 1: uma única transição (expirada), saldo"
echo "   reservado liberado uma vez, B recusada com"
echo "   reserva_nao_ativa."

# ---- cenário 2: trava de checkout/capacidade serializa -------
# Duas sessões da LOJA, mesma janela/dia planejado, chaves de
# idempotência distintas (a serialização provada é a da
# janela/capacidade, não a da idempotência). A segura a trava;
# B só adquire depois do commit de A — provado pelos
# timestamps do relógio do banco emitidos nas sessões.
# Escopo honesto: prova a trava advisory; a contagem de
# janela/capacidade do repositório após a trava é fluxo
# completo à parte (ver README, item manual/pendente).
echo "== cenário 2: trava de checkout da loja serializa"
{
  storefront_context
  cat <<SQL
select app.storefront_checkout_lock(
  '$COMPANY_ID'::uuid, '2099-01-02T12:00:00Z'::timestamptz,
  date '2099-01-02', 'pg-conc-checkout-a');
select 'A_LOCKED=' || extract(epoch from clock_timestamp())::numeric(20,3)::text;
select pg_sleep($HOLD_SECONDS);
select 'A_RELEASING=' || extract(epoch from clock_timestamp())::numeric(20,3)::text;
commit;
SQL
} >"$tmpdir/c2-a.sql"
{
  storefront_context
  cat <<SQL
select 'B_TRYING=' || extract(epoch from clock_timestamp())::numeric(20,3)::text;
select app.storefront_checkout_lock(
  '$COMPANY_ID'::uuid, '2099-01-02T12:00:00Z'::timestamptz,
  date '2099-01-02', 'pg-conc-checkout-b');
select 'B_ACQUIRED=' || extract(epoch from clock_timestamp())::numeric(20,3)::text;
commit;
SQL
} >"$tmpdir/c2-b.sql"
run_pair "cenário 2 (trava de checkout)" \
  "$tmpdir/c2-a.sql" "$tmpdir/c2-b.sql" "" "A_RELEASING="

marker_value() {
  local file="$1" marker="$2" value
  value="$(grep "^$marker=" "$file" | tail -n 1 | cut -d= -f2)"
  if ! [[ "$value" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    fail "cenário 2: marcador $marker ausente/inválido ('$value')"
  fi
  printf '%s' "$value"
}
a_releasing="$(marker_value "$PAIR_A_OUT" "A_RELEASING")" \
  || fail "marcador A_RELEASING inválido"
b_trying="$(marker_value "$PAIR_B_OUT" "B_TRYING")" \
  || fail "marcador B_TRYING inválido"
b_acquired="$(marker_value "$PAIR_B_OUT" "B_ACQUIRED")" \
  || fail "marcador B_ACQUIRED inválido"
# B esperou de verdade (>= 0,8s) e só adquiriu quando A estava
# soltando (tolerância de 0,25s para o commit logo após o
# marcador A_RELEASING).
if ! awk -v bt="$b_trying" -v ba="$b_acquired" \
  -v ar="$a_releasing" \
  'BEGIN { exit !((ba - bt) >= 0.8 && ba >= (ar - 0.25)) }'; then
  fail "cenário 2: timestamps do banco não provam espera de B
(B_TRYING=$b_trying B_ACQUIRED=$b_acquired A_RELEASING=$a_releasing)"
fi
echo "  verificado pelos timestamps do banco: B esperou e só"
echo "  adquiriu a trava após A soltar (B_TRYING=$b_trying,"
echo "  B_ACQUIRED=$b_acquired, A_RELEASING=$a_releasing)"
echo "OK cenário 2: trava de checkout serializou as duas"
echo "   sessões da loja, sem deadlock e sem erro."

# ---- cenário 3: último owner não cai -------------------------
# Empresa separada com dois owners. Cada um tenta rebaixar a
# SI MESMO a admin ao mesmo tempo: A vence (2 -> 1 owner) e
# segura; B bloqueia na trava de governança e, ao prosseguir,
# é o último owner e deve falhar com ultimo_proprietario.
echo "== cenário 3: último owner (rebaixamento simultâneo)"
{
  member_context "$OWNER1_ID"
  cat <<SQL
update public.company_members set role = 'admin'
 where company_id = '$OWNER_COMPANY_ID'
   and user_id = '$OWNER1_ID'
 returning user_id;
select pg_sleep($HOLD_SECONDS);
commit;
SQL
} >"$tmpdir/c3-a.sql"
{
  member_context "$OWNER2_ID"
  cat <<SQL
update public.company_members set role = 'admin'
 where company_id = '$OWNER_COMPANY_ID'
   and user_id = '$OWNER2_ID'
 returning user_id;
commit;
SQL
} >"$tmpdir/c3-b.sql"
run_pair "cenário 3 (último owner)" \
  "$tmpdir/c3-a.sql" "$tmpdir/c3-b.sql" \
  "ultimo_proprietario" "$OWNER1_ID"
assert_eq "owners finais na empresa de governança" "1" "$(scalar \
  "select count(*) from public.company_members
    where company_id = '$OWNER_COMPANY_ID' and role = 'owner'")"
assert_eq "papel final do owner 1" "admin" "$(scalar \
  "select role from public.company_members
    where company_id = '$OWNER_COMPANY_ID'
      and user_id = '$OWNER1_ID'")"
assert_eq "papel final do owner 2" "owner" "$(scalar \
  "select role from public.company_members
    where company_id = '$OWNER_COMPANY_ID'
      and user_id = '$OWNER2_ID'")"
assert_eq "mudanças de papel auditadas" "1" "$(scalar \
  "select count(*) from public.audit_logs
    where company_id = '$OWNER_COMPANY_ID'
      and action = 'member_role_changed'")"
echo "OK cenário 3: restou exatamente um owner; o segundo"
echo "   rebaixamento foi recusado com ultimo_proprietario."

# ---- cenário 4: pagamentos concorrentes na mesma encomenda ---
# Total R$ 100. A lança sinal de R$ 70 e segura a transação
# (o trigger trava a linha da encomenda); B lança outros
# R$ 70, bloqueia na trava e, após o commit de A, deve ser
# recusada com pagamento_maior_que_saldo. Soma final: R$ 70.
echo "== cenário 4: pagamentos concorrentes na mesma encomenda"
{
  member_context "$OWNER1_ID"
  cat <<SQL
insert into public.sales_order_payments(
  id, company_id, sales_order_id, kind, amount, method,
  idempotency_key, payload_hash, created_by)
values ('$PAYMENT_A_ID', '$COMPANY_ID', '$SALES_ORDER_ID',
  'sinal', 70, 'pix', 'pg-conc-pagamento-a',
  'teste-pg-concorrencia', '$OWNER1_ID')
 returning id;
select pg_sleep($HOLD_SECONDS);
commit;
SQL
} >"$tmpdir/c4-a.sql"
{
  member_context "$MEMBER_ID"
  cat <<SQL
insert into public.sales_order_payments(
  id, company_id, sales_order_id, kind, amount, method,
  idempotency_key, payload_hash, created_by)
values ('$PAYMENT_B_ID', '$COMPANY_ID', '$SALES_ORDER_ID',
  'sinal', 70, 'pix', 'pg-conc-pagamento-b',
  'teste-pg-concorrencia', '$MEMBER_ID')
 returning id;
commit;
SQL
} >"$tmpdir/c4-b.sql"
run_pair "cenário 4 (pagamentos concorrentes)" \
  "$tmpdir/c4-a.sql" "$tmpdir/c4-b.sql" \
  "pagamento_maior_que_saldo" "$PAYMENT_A_ID"
assert_eq "pagamentos finais da encomenda" "1" "$(scalar \
  "select count(*) from public.sales_order_payments
    where company_id = '$COMPANY_ID'
      and sales_order_id = '$SALES_ORDER_ID'")"
assert_eq "soma final dos sinais" "70.00" "$(scalar \
  "select coalesce(sum(amount), 0)::text
     from public.sales_order_payments
    where company_id = '$COMPANY_ID'
      and sales_order_id = '$SALES_ORDER_ID'
      and kind in ('sinal', 'saldo', 'parcial')")"
assert_eq "soma dentro do total da encomenda" "true" "$(scalar \
  "select (coalesce((select sum(amount)
      from public.sales_order_payments
     where company_id = '$COMPANY_ID'
       and sales_order_id = '$SALES_ORDER_ID'
       and kind in ('sinal', 'saldo', 'parcial')), 0)
    <= (select total_amount from public.sales_orders
         where company_id = '$COMPANY_ID'
           and id = '$SALES_ORDER_ID'))::text")"
assert_eq "pagamento de B ausente" "0" "$(scalar \
  "select count(*) from public.sales_order_payments
    where company_id = '$COMPANY_ID' and id = '$PAYMENT_B_ID'")"
echo "OK cenário 4: um sinal de R\$ 70 entrou; o excedente foi"
echo "   recusado com pagamento_maior_que_saldo e a soma final"
echo "   (R\$ 70) ficou dentro do total (R\$ 100)."

echo "== resumo"
echo "OK: 4 cenários automatizados executados neste banco"
echo "descartável, cada um com exit codes verificados e estado"
echo "final conferido no banco. Isto prova estes cenários"
echo "neste alvo; não é, sozinho, liberação de produção."
exit 0
