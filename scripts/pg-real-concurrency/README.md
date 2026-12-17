# Concorrência em PostgreSQL real (pendência bloqueante)

PGlite é **uma conexão só** e não prova concorrência entre
conexões. Este roteiro é a prova exigida antes de produção e
**ainda não foi executado** no ambiente de desenvolvimento
(sem binários `postgres`/`psql`/`initdb`, sem Docker/Podman —
verificado em 17/12/2026).

## Como rodar (banco descartável)

Requer PostgreSQL real descartável e `psql` no PATH. O nome do
banco precisa conter `test` ou `disposable` (trava do script).

```bash
createdb gestconfeita_test_concurrency
DATABASE_URL=postgres://postgres@localhost/gestconfeita_test_concurrency \
  bash scripts/pg-real-concurrency/run.sh
dropdb gestconfeita_test_concurrency
```

O script aplica `supabase/migrations/*.sql` em ordem, semeia
dados rotulados de teste e roda, com **duas sessões `psql`
paralelas** por cenário:

1. **Expiração × liberação** da mesma reserva vencida
   (seed completo da aplicação, instruções no fim do script):
   exatamente uma transição vence; saldo reservado volta uma vez.
2. **Checkout/capacidade**: duas sessões da loja tomam
   `app.storefront_checkout_lock` da mesma janela/dia; a
   segunda espera a primeira commitar (serialização), sem
   deadlock.
3. **Último owner**: dois owners tentam rebaixar um ao outro
   ao mesmo tempo; ao final resta pelo menos um owner.
4. **Pagamentos concorrentes** na mesma encomenda (idem):
   soma dos sinais nunca passa do total; excedente recusado.

Saída esperada: `OK` por cenário e código de saída 0. Qualquer
divergência é bloqueio de produção, não ajuste de teste.
