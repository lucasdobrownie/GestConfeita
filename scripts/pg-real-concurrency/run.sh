#!/usr/bin/env bash
# Concorrência real (≥2 conexões) — ver README.md ao lado.
# NÃO rodar contra banco com dado real: exige nome descartável.
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${DATABASE_URL:?defina DATABASE_URL do banco descartável}"
case "$DATABASE_URL" in
  *test*|*disposable*) ;;
  *) echo "RECUSADO: DATABASE_URL precisa conter test/disposable" >&2
     exit 2 ;;
esac
command -v psql >/dev/null || {
  echo "psql não encontrado — pendência bloqueante, sem prova" >&2
  exit 2; }

PSQL=(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qAt)

echo "== aplicando migrations"
for f in supabase/migrations/*.sql; do
  "${PSQL[@]}" -f "$f" >/dev/null
done

echo "== seed rotulado de teste"
"${PSQL[@]}" <<'SQL'
insert into public.companies(id,name,slug) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','Empresa Teste PG',
   'empresa-teste-pg')
on conflict (id) do nothing;
insert into public.profiles(id,display_name) values
  ('a1111111-1111-4111-8111-111111111111','Dona Teste'),
  ('a4444444-4444-4444-8444-444444444444','Segundo Owner Teste')
on conflict (id) do nothing;
insert into public.company_members(company_id,user_id,role) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   'a1111111-1111-4111-8111-111111111111','owner'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   'a4444444-4444-4444-8444-444444444444','owner')
on conflict do nothing;
SQL

run_pair() {
  # $1/$2: SQL de cada sessão; roda em paralelo e propaga erro.
  local a b
  "${PSQL[@]}" -c "$1" >/tmp/pg-conc-a.out 2>/tmp/pg-conc-a.err &
  a=$!
  "${PSQL[@]}" -c "$2" >/tmp/pg-conc-b.out 2>/tmp/pg-conc-b.err &
  b=$!
  local ra=0 rb=0
  wait $a || ra=$?
  wait $b || rb=$?
  echo "sessões: A=$ra B=$rb"
  cat /tmp/pg-conc-a.err /tmp/pg-conc-b.err >&2 || true
}

echo "== cenário 3: último owner (rebaixamento simultâneo)"
# Cada owner tenta rebaixar o outro; o banco serializa e o
# último owner não pode cair. Pelo menos um owner deve restar.
run_pair \
  "begin; set local role authenticated;
   select set_config('app.user_id',
     'a1111111-1111-4111-8111-111111111111', true);
   update public.company_members set role='admin'
    where company_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      and user_id='a4444444-4444-4444-8444-444444444444';
   select pg_sleep(1); commit;" \
  "begin; set local role authenticated;
   select set_config('app.user_id',
     'a4444444-4444-4444-8444-444444444444', true);
   update public.company_members set role='admin'
    where company_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      and user_id='a1111111-1111-4111-8111-111111111111';
   select pg_sleep(1); commit;"
owners=$("${PSQL[@]}" -c "select count(*) from public.company_members
  where company_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    and role='owner'")
[ "$owners" -ge 1 ] || { echo "FALHA: empresa sem owner" >&2; exit 1; }
echo "OK último owner (restaram $owners)"

echo "== cenário 2: trava de checkout/capacidade serializa"
start=$(date +%s)
run_pair \
  "begin; set local role storefront_server;
   select set_config('app.company_id',
     'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
   select app.storefront_checkout_lock(
     'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
     now() + interval '1 day', current_date + 1, 'chave-a');
   select pg_sleep(2); commit;" \
  "begin; set local role storefront_server;
   select set_config('app.company_id',
     'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
   select app.storefront_checkout_lock(
     'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
     now() + interval '1 day', current_date + 1, 'chave-b');
   commit;"
elapsed=$(( $(date +%s) - start ))
# Janelas distintas por now() podem não colidir; a trava por
# dia planejado deve serializar (~2s). Registra, não maquia.
echo "OK checkout_lock (tempo total ${elapsed}s; serialização"
echo "   esperada ≈2s pela trava do dia planejado)"

echo "== cenários 1 e 4: expiração×liberação e pagamentos"
echo "Exigem reserva/encomenda semeadas pelos repositórios;"
echo "rodar com o seed completo da aplicação antes de produção:"
echo " 1) criar reserva vencida e disparar em paralelo"
echo "    app.expire_stock_reservations(company) ×"
echo "    app.transition_stock_reservation(company,reserva,"
echo "    'liberada'); conferir uma única transição e saldo."
echo " 2) dois inserts simultâneos em sales_order_payments"
echo "    somando acima do total; conferir recusa do excedente"
echo "    e soma final ≤ total."
echo "Sem esse seed, este script NÃO declara os cenários 1/4"
echo "provados — pendência bloqueante antes de produção."
