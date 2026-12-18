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
