# GestConfeita — Gate 4.1: projeto descartável do provedor real (checklist)

Pré-requisito antes de dado real, cobrança real ou abertura. Projeto
descartável separado do oficial, dado 100% sintético, segredos só em
variável de ambiente/fluxo seguro — nunca chat, nunca Git.

## Antes de migrar
- [ ] Projeto descartável criado (região sa-east-1), nome que deixe claro
      que é descartável; oficial intocado.
- [ ] Inventário de privilégios ANTES: `npm run db:inventory` com
      `MIGRATION_DATABASE_URL` do descartável; guardar a saída.
- [ ] Catálogo `storage` real fotografado e comparado às suposições
      S-1–S-8 (relatório da 3.2); divergência registrada antes da 051.
- [ ] Data API desabilitada e nenhum schema exposto no dashboard
      (espelha `supabase/config.toml`).

## Migração
- [ ] `npm run migrate -- --dry-run` e `--dry-run-apply` limpos.
- [ ] `npm run migrate` até o head esperado; aviso de privilégio é erro.
- [ ] Inventário DEPOIS aprovado pela trava; objeto novo do migrador
      real nascendo fechado.

## Provas (8 itens do plano, seção 3)
- [ ] 1. Inventário antes/depois + catálogo `storage` × S-1–S-8.
- [ ] 2. Data API negada via REST/RPC: anon e JWT member/viewer/owner.
- [ ] 3. JWT real A/B: assinatura, expiração, refresh, remoção com JWT
      válido, isolamento entre empresas.
- [ ] 4. Pooler transacional: contexto sem vazamento, saturação,
      concorrência (roteiro `scripts/pg-real-concurrency/`).
- [ ] 5. E-mails de confirmação/reset, redirect URLs, cookies HTTPS.
- [ ] 6. URL assinada real upload/download (TTL, expiração, cache),
      limite/MIME do serviço, foto 5 MB e anexo 10 MB ponta a ponta.
- [ ] 7. Migração/reconciliação/purga/restauração reais; backup/restore
      do provedor cobrindo objetos, não só metadados.
- [ ] 8. Senhas de `app_server`/`app_job` e credencial de job pelo
      runbook, fora do repositório; emissão e rotação provadas.

## Critério
Cada item provado ou defeito corrigido por migration incremental e
reprovado. Sem isso, beta só com dado sintético. Ao fim, apagar o
projeto descartável ou mantê-lo rotulado sem dado real.

## Preparação segura (antes de autorizar a execução)
- Projeto descartável autorizado: `GestConfeita-Descarte`, ref
  `nvuqamxkdhytfybmuhfo`, sa-east-1. Oficial nunca é alvo.
- Segredos só em arquivo local não versionado (`.env.local`,
  coberto pelo `.gitignore`) ou no ambiente do operador; nunca
  chat, nunca Git. Variáveis e procedimento no relatório
  `gestconfeita-etapa4-1-preparacao-segura-descartavel.md`.
- `GESTCONFEITA_EXPECTED_SUPABASE_REF` declarado com o ref do
  descartável: migrador, inventário e storage CLIs recusam
  antes de conectar qualquer outro ref — e o oficial sempre,
  mesmo declarado (`scripts/supabase-target-guard.mjs`).
- Nada executa sem autorização posterior expressa: inventário,
  dry-run e migração são comandos separados, nessa ordem.

## Proteções implementadas (trava de alvo do operador)

Mesma política nos quatro CLIs do operador — migrador
(`npm run migrate`), inventário (`npm run db:inventory`), Storage
`--banco`/destino provedor e roteiro de concorrência
(`scripts/pg-real-concurrency/run.sh`) — via trava central
`scripts/supabase-target-guard.mjs`, sempre **antes de qualquer
conexão** e sem imprimir URL, senha ou token:

- **Trava de alvo**: o Project Ref é identificado na URL (API,
  conexão direta e pooler) e comparado a
  `GESTCONFEITA_EXPECTED_SUPABASE_REF`; alvo Supabase sem ref
  declarado ou divergente recusa. O projeto oficial
  (`xpbwsekchkjckcqzpasf`) recusa **sempre**, mesmo declarado como
  esperado — recusa absoluta, sem opt-in.
- **Host efetivo**: `pg` (pg-connection-string) e libpq/`psql` dão
  precedência aos parâmetros da query (`host`/`user`/`port`) sobre a
  autoridade da URI. A trava calcula o destino **efetivo** como os
  clientes o interpretam e valida o ref dele; divergência
  autoridade × efetivo recusa (qualquer menção ao oficial é
  denylist, nos dois sentidos) e `hostaddr`, `service`/`servicefile`,
  `ssl`, duplicados, variantes de caixa, multi-host e fragmento
  recusam por ambiguidade. Único desvio aceito: autoridade local +
  `?host=<remoto>`, com o efetivo validado por inteiro e TLS/pooler
  aplicados sobre host/porta efetivos.
- **Variáveis `PG*`**: `PGHOST`/`PGHOSTADDR`/`PGSERVICE`/
  `PGSERVICEFILE` recusam sempre; `PGUSER`/`PGPORT`/`PGDATABASE`/
  `PGPASSWORD` sem o componente fixado na URI recusam (com o
  componente na URI, a precedência segura da URI é preservada).
- **TLS obrigatório e não enfraquecível**: alvo remoto exige
  `sslmode` forte na URI; qualquer `PGSSLMODE`/`PGSSL`/`PGSSL*`/
  `PGREQUIRESSL` herdado recusa (`disable`/`prefer` enfraqueceriam,
  `PGSSLROOTCERT`/`PGSSLCERT` trocariam a âncora, e
  `PGSSLMODE=require` não substitui o `sslmode` da URI validada);
  `NODE_TLS_REJECT_UNAUTHORIZED=0/false` e `NODE_EXTRA_CA_CERTS`
  recusam, inclusive no alvo HTTPS; na URI, parâmetros `ssl*` além
  de `sslmode`, `uselibpqcompat`, `dbname` e `password` recusam
  sempre. O TLS do cliente `pg` é explícito a partir do alvo
  validado (`explicitPgSsl`, `rejectUnauthorized: true`), nunca
  herdado; o roteiro de concorrência saneia o ambiente `PG*` e de
  TLS do Node antes do `psql`/migrador filho. O opt-in inseguro
  explícito do migrador não reabilita ambiente herdado.
- Pooler transacional (6543) recusado para migração/inventário;
  `service_role`/chave mestra recusados como credencial do
  operador; trava anti-produção da aplicação preservada.

## Ambiente do operador no gate (HOME isolado e certificados)

- **HOME isolado obrigatório**: rodar os comandos do gate com um
  `HOME` limpo e isolado (diretório temporário vazio, só para o
  gate), para o libpq/`psql` não ler arquivos herdados fora do
  ambiente — `~/.postgresql/root.crt`, `~/.pg_service.conf`,
  `~/.pgpass` — que poderiam trocar a âncora de confiança ou o
  destino sem passar pela trava. `PGSERVICE`/`PGSERVICEFILE`
  definidos já recusam; o arquivo padrão sem a variável é o
  resíduo que o HOME isolado fecha.
- **`SSL_CERT_FILE`/`SSL_CERT_DIR`**: verificar antes de qualquer
  comando remoto se estão definidas no ambiente do operador e
  registrar o resultado; se definidas, limpar (unset) para o
  processo do gate, salvo decisão registrada em contrário. Não
  são variáveis PostgreSQL e a trava não as recusa (o ambiente de
  execução atual as define para o egress), mas o OpenSSL do `psql`
  as usa como fonte de âncoras — limpar preserva a validação de
  certificados TLS contra as âncoras padrão do sistema, sem
  enfraquecer a verificação. Nunca usar isso para desligar
  verificação: `sslmode` forte na URI e `rejectUnauthorized: true`
  continuam obrigatórios.

## Estado das provas e limites

- **Todos os testes da trava são locais, sem conexão real ao
  Supabase** (descartável ou oficial): processos filhos reais dos
  quatro CLIs com senhas fictícias, recusas comprovadas antes de
  qualquer tentativa de conexão. Nada aqui prova o provedor real.
- Limites/pendências: a conexão da aplicação (`lib/db/client.ts`,
  TLS explícito) não é CLI do operador e ficou fora do escopo da
  trava; arquivos herdados do libpq e `SSL_CERT_FILE`/`SSL_CERT_DIR`
  dependem do procedimento acima (HOME isolado + verificação/
  limpeza), não de recusa automática; o gate real (inventário,
  dry-run, migração e as 8 provas) segue aguardando revisão e
  autorização expressa.
