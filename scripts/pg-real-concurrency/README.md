# Concorrência em PostgreSQL real (pendência bloqueante)

O banco embutido de desenvolvimento/testes é **uma conexão só** e
não prova concorrência entre conexões. Este roteiro é a prova
exigida antes de produção: duas sessões `psql` reais por cenário,
contra um PostgreSQL real **descartável e vazio**.

**Estado honesto:** os 4 cenários automatizados foram executados
em PostgreSQL real descartável local (embedded-postgres, com shim
mínimo de `psql` em Node — cada invocação é uma conexão real nova;
o SQL, as travas e os erros são do servidor) nas subetapas 2.1 e
2.2 da Etapa 2, com exit 0 e estado final conferido. Desde a 2.2
as migrations são aplicadas pelo migrador oficial
(`scripts/migrate.mjs`), o mesmo caminho do deploy. O item 5
(checkout completo) continua manual/pendente, e pooler/Auth/Data
API seguem não provados por este roteiro.

## Tabela de estado por cenário

| # | Cenário | Tipo | Estado de execução | Resultado comprovado |
|---|---|---|---|---|
| 1 | Expiração × liberação da mesma reserva vencida | Automatizado (`run.sh`) | Executado em PG real descartável (2.1 e 2.2) | Passou, exit 0, estado conferido |
| 2 | Trava de checkout/capacidade da loja (`app.storefront_checkout_lock`) | Automatizado (`run.sh`), só a trava | Executado em PG real descartável (2.1 e 2.2) | Passou, exit 0, estado conferido |
| 3 | Último owner (dois owners se rebaixando ao mesmo tempo) | Automatizado (`run.sh`) | Executado em PG real descartável (2.1 e 2.2) | Passou, exit 0, estado conferido |
| 4 | Pagamentos concorrentes na mesma encomenda | Automatizado (`run.sh`) | Executado em PG real descartável (2.1 e 2.2) | Passou, exit 0, estado conferido |
| 5 | Checkout completo: contagem de janela/capacidade do repositório após a trava, sem overbooking | Manual / pendente (não automatizado aqui) | Ainda não executado | Nenhum |

O cenário 2 prova que a trava advisory serializa duas sessões da
loja na mesma janela/dia. Ele **não** prova sozinho que o fluxo
completo de checkout não faz overbooking: quem conta janela e
capacidade depois de tomar a trava é o repositório, e esse fluxo
de ponta a ponta (item 5) continua pendente de prova própria.
Da mesma forma, os cenários 1, 3 e 4 provam as funções/triggers
do banco sob concorrência real; não substituem teste do fluxo
completo da aplicação.

## Como rodar (banco descartável e vazio)

Pré-requisitos:

- PostgreSQL real descartável, **novo e vazio a cada execução**
  (o roteiro recusa banco que já tenha empresas; não reaproveita
  nem limpa banco com dados e **nunca apaga banco** — descartar o
  banco depois é decisão manual de quem opera, fora do roteiro).
- `psql` no PATH e `node` no PATH (o migrador é Node, com a
  dependência `pg` do projeto instalada).
- Conexão administrativa desse banco descartável como usuário
  `postgres` (ou superusuário dele): o bootstrap interno das
  migrations exige isso, além de aplicar as migrations e assumir
  os papéis da aplicação (`SET LOCAL ROLE authenticated` /
  `storefront_server`). O roteiro faz esse pré-voo e falha
  explicitamente se não der.
- Nome do banco contendo `test` ou `disposable` como token
  (ex.: `gestconfeita_test_concurrency`).

```bash
createdb gestconfeita_test_concurrency
GESTCONFEITA_PG_DISPOSABLE=1 \
DATABASE_URL=postgres://postgres@localhost/gestconfeita_test_concurrency \
  bash scripts/pg-real-concurrency/run.sh
```

Travas de alvo (todas verificadas antes de conectar; qualquer
recusa sai com código 2 e sem executar nada no banco):

- Sem `DATABASE_URL` ou sem `GESTCONFEITA_PG_DISPOSABLE=1`:
  recusado. A confirmação explícita é sempre exigida.
- Nome do banco sem `test`/`disposable`: recusado.
- Nome ou host sugerindo produção (`prod`/`production`/
  `producao`): recusado sempre.
- Host que não é local (parece remoto): recusado sem a segunda
  confirmação `GESTCONFEITA_PG_ALLOW_REMOTE=1`, além das demais.
  Mesmo com ela, o alvo precisa ser descartável e vazio.
- `DATABASE_URL` fora do formato `postgres://host/banco`:
  recusada, porque o alvo não dá para validar com segurança.
- A `DATABASE_URL` nunca é impressa (pode conter senha).

## O que o roteiro faz

1. Valida o alvo (acima) e a presença do `psql`.
2. Recusa banco não vazio; aplica as migrations pelo migrador
   oficial (`scripts/migrate.mjs`: checksum, lock, transação por
   arquivo, aviso de privilégio como erro, trava de inventário),
   verificando o exit dele e o histórico registrado; confere
   papéis e funções de concorrência e faz o pré-voo de
   `SET LOCAL ROLE`. Alvo que simula o provedor sem poder sobre
   os defaults reprova no migrador (fechamento da subetapa 2.4) e
   o roteiro para sem cenário comprovado.
3. Aplica o seed rotulado descartável, **só com SQL** (sem
   depender dos repositórios): empresa principal com dois owners
   e um membro, ingrediente/local/item/lote com saldo de 100 em
   mãos e 10 reservados, reserva ativa vencida de 10, cliente e
   encomenda confirmada de R$ 100 sem pagamentos; mais uma
   empresa separada, com os mesmos dois owners, para o cenário
   de governança não contaminar os demais. As pré-condições são
   conferidas no banco antes dos pares.
4. Roda os quatro cenários, cada um com duas sessões `psql`
   concorrentes. A sessão A opera primeiro e segura a transação
   aberta (`pg_sleep`); a sessão B entra 1 segundo depois e
   bloqueia na trava. Assim o vencedor é determinístico — e se a
   sincronização inverter numa máquina lenta, o roteiro **falha
   explicitamente** em vez de declarar sucesso; repita num banco
   descartável novo.

### Contexto de ator em cada sessão

As claims são afirmadas **dentro da transação e antes de assumir
o papel**, igual ao servidor (migration 043; os GUCs `app.*`
são zerados e ignorados), e cada sessão confere o próprio
contexto no banco (`CONTEXTO_OK`) antes de operar:

| Ator | Claims (antes do papel) | Papel assumido |
|---|---|---|
| Membro | `request.jwt.claims={sub, role:authenticated, aud:authenticated, exp}` | `authenticated` |
| Loja | `request.jwt.claims={role:storefront_server, actor_kind:loja, company_id, exp}` | `storefront_server` |

Cenários 1, 3 e 4 usam contexto de membro; o cenário 2 usa
contexto de loja nas duas sessões.

### Resultado esperado de cada par (exit codes verificados)

O código de saída de **toda** sessão é verificado e as saídas
(stdout/stderr) são impressas. Falha inesperada aborta o roteiro
na hora, com código diferente de zero e sem `OK`. Quando a falha
de uma sessão é o resultado esperado, o roteiro exige exit
diferente de zero **e** o erro específico no stderr daquela
sessão — a falha não é mascarada nem tratada como sucesso.

| # | Sessão A (vence) | Sessão B | Estado final conferido no banco |
|---|---|---|---|
| 1 | Membro expira a reserva vencida (`expired: 1`), exit 0 | Owner tenta liberar a mesma reserva: exit ≠ 0 com `reserva_nao_ativa` | Status `expirada`; reservado do item e do lote 10 → 0 (uma vez só); em mãos segue 100; 1 transição auditada |
| 2 | Loja toma a trava da janela/dia e segura, exit 0 | Loja toma a mesma trava (outra chave de idempotência): exit 0, só após A soltar | Timestamps do relógio do banco provam que B esperou e adquiriu após A soltar; sem deadlock |
| 3 | Owner 1 se rebaixa a admin, exit 0 | Owner 2 tenta se rebaixar: exit ≠ 0 com `ultimo_proprietario` | Exatamente 1 owner restante (owner 2); owner 1 vira admin; 1 mudança de papel auditada |
| 4 | Owner lança sinal de R$ 70 (total R$ 100), exit 0 | Membro lança outros R$ 70: exit ≠ 0 com `pagamento_maior_que_saldo` | 1 pagamento; soma dos sinais R$ 70 ≤ total R$ 100; pagamento de B ausente |

`OK` de cenário só é impresso **depois** dessas conferências no
banco. O resumo final com exit 0 só sai se os quatro cenários
passarem assim. Qualquer divergência é bloqueio de produção,
não ajuste de teste — e mesmo com exit 0, isto prova estes
cenários neste alvo descartável; não é, sozinho, liberação de
produção (o item 5 da tabela e os demais gates continuam).
