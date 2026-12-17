# GestConfeita — Inventário técnico de segurança da Etapa 2

> **Natureza deste documento:** inventário preciso e acionável do que a Etapa 2
> (identidade real + PostgreSQL real) terá que resolver. **Não implementa Auth,
> não implementa a Etapa 2, não cria conta Supabase/Vercel, não faz deploy.**
> Cada item traz: estado atual com evidência (arquivo/migration/função),
> o que muda, como comprovar e critério de aceite. **PGlite não comprova**
> nenhuma garantia que dependa de JWT, Data API, pooler, papéis do provedor
> ou concorrência entre conexões — onde isso vale, está dito por item.
>
> Base: migrations 001–041, auditoria complementar da Etapa 1 (achados C1,
> A1–A7) e relatório de correção da Etapa 1 (migrations 038–041), mais sonda
> de catálogo em PGlite descartável pós-041 executada para este inventário
> (17/12/2026). Números de catálogo abaixo são desse estado; em PostgreSQL
> real eles precisam ser remedidos (item 8).

## 0. Estado atual em números (catálogo pós-041, PGlite)

| Objeto | Estado |
|---|---|
| Tabelas em `public` | 120, RLS habilitada em 120/120, **FORCE RLS em 0** |
| Views em `public` | 25 (14 públicas da loja `security_barrier` como dono; 5 operacionais `security_barrier`; 4 financeiras `security_invoker`; demais da loja) |
| Policies | 846 (419 permissivas, 427 restritivas) |
| Funções em `app` | 150; **88 SECURITY DEFINER** (29 delas de trigger); dono de tudo: `postgres` |
| EXECUTE em `app` | `anon` 3 · `authenticated` 51 (44 definer, **0 de trigger**) · `storefront_server` 41 (35 definer, 0 de trigger) · PUBLIC 0 |
| Grants de tabela (`public`) | `anon` SELECT em 14 (só views públicas) · `authenticated` SELECT 127, INSERT 101, UPDATE 98, DELETE 70 · `storefront_server` SELECT 70, INSERT 27, UPDATE 26, DELETE 1 (`storefront_rate_events`) |
| Papéis | `postgres` (login, superusuário local, BYPASSRLS, dono) · `authenticated`/`anon`/`storefront_server` (NOLOGIN, sem bypass, sem memberships entre si) · **`app_server`, `service_role`, `authenticator` não existem** nas migrations |
| Schemas | `public` dono `pg_database_owner`, USAGE p/ anon/authenticated/storefront_server, PUBLIC revogado · `app` dono `postgres`, USAGE p/ os três papéis, sem CREATE p/ papel de aplicação |
| Default privileges | fechados p/ função/tabela/sequência nova (global + `FOR ROLE` dos papéis da aplicação, migration 038) — **no PGlite**; provedor real difere (item 8) |
| Identidade | GUCs `app.user_id`/`app.actor_kind`/`app.company_id` setados pelo servidor; **nenhum `auth.uid()` no repositório**; `profiles.id` sem FK para `auth.users` |

Decisão arquitetural vigente (cabeçalho da migration 038, README,
`lib/db/client.ts`): banco acessado **somente pelo servidor** por conexão
direta; schema `app` fora da Data API; `public` não exposto a JWT de usuário;
`service_role` não é o caminho do servidor. A Etapa 2 não revoga essa
decisão por padrão — ela a torna verdadeira com identidade verificada. Expor
`public`/`app` à Data API continua exigindo decisão contrária implementada e
auditada, depois de fechados os gates da seção 14.

---

## 1. GUCs de identidade → identidade verificada de claims assinadas (C1)

### Estado atual (evidência)

- Quem seta os GUCs hoje é só o servidor, sempre transaction-local
  (`set_config(..., true)`) **antes** do `set local role`:
  - `Database.asUser` (`lib/db/client.ts`): `app.user_id=<uuid resolvido no
    servidor>`, `app.actor_kind='membro'`, `app.company_id=''` →
    `set local role authenticated`.
  - `Database.asAnon`: os três GUCs vazios → `set local role anon`.
  - `Database.asStorefrontServer`: `app.user_id=''`,
    `app.actor_kind='loja'`, `app.company_id=<empresa do slug>` →
    `set local role storefront_server`.
- Quem lê: `app.current_user_id()` (migration 038) só devolve o GUC quando
  `role='authenticated'` **e** `app.actor_kind='membro'`;
  `app.is_storefront_server()`/`app.current_storefront_company()`/
  `app.is_storefront_for()` exigem `role='storefront_server'` + `actor_kind='loja'`.
  Sobre eles assentam `app.is_company_member()`, `app.has_company_role()`,
  `app.actor_role()`, `app.is_writer()`, `app.is_company_admin()`,
  `app.member_release()`, `app.can_read_financial/commercial/costs/personal()`
  e, transitivamente, as 846 policies e as checagens internas das funções
  definer.
- A identidade que alimenta `asUser` hoje é fixa de desenvolvimento
  (`lib/context/dev-context.ts`: `DEV_USER_ID`/`DEV_COMPANY_ID` ou constantes
  de `lib/db/client.ts`), nunca vinda do navegador. Não há sessão, cookie,
  JWT, `auth.uid()`, trigger de signup nem pre-request no repositório.
- **Forja demonstrada** (auditoria complementar §6/§10-C1; reconfirmada na
  correção da Etapa 1): quem executa SQL na sessão redefine os GUCs —
  viewer de A forjou `app.user_id` do owner de B e leu o financeiro de B;
  loja de A forjou `app.company_id` de B e leu o Pix de B. A 038 fechou o
  cruzamento entre atores (GUC de usuário ignorado em transação de loja e
  vice-versa), mas **dentro do mesmo papel a forja continua possível por
  desenho**. É o achado C1, crítico condicional: hoje não há superfície de
  cliente que controle GUC; Data API/RPC/SQLi/conexão privilegiada a criam.

### O que a Etapa 2 resolve

1. `app.current_user_id()` passa a derivar de **claims assinadas**
   (`auth.uid()` no Supabase, ou equivalente verificado pelo servidor com
   assinatura conferida), nunca de GUC livre. O corpo troca; os chamadores
   (policies/helpers) não mudam — esse é o ponto único desenhado desde a 001.
2. Definir o canal das claims conforme o caminho de conexão (item 2):
   - **Conexão direta do servidor** (desenho vigente): o servidor valida o
     JWT da sessão (assinatura, `exp`, `aud`, emissor) e injeta as claims na
     transação de forma que o papel assumido **não consiga reescrevê-las**
     (ex.: GUC `request.jwt.claims` só é aceitável se o papel de login não
     puder ser assumido pelo cliente e nenhum SQL do cliente rodar na
     sessão — registrar por que isso vale, ou usar função definer de
     entrada que fixa a identidade). Se o cliente nunca executa SQL, o risco
     residual é SQLi na aplicação; a defesa é papel mínimo (item 2) +
     parametrização, não o GUC.
   - **Data API/PostgREST** (só se a decisão mudar): `auth.uid()` nativo,
     pre-request se precisar traduzir claims, e os itens 3–5 viram
     pré-requisito, não melhoria.
3. `app.actor_kind`/`app.company_id` da loja: a loja não tem usuário Auth.
   Manter como contexto de servidor **somente** se `storefront_server` for
   inalcançável por cliente (sem grant ao `authenticator`, sem JWT que o
   assuma — item 2) e a empresa continuar resolvida pelo slug no servidor,
   com revalidação dentro da transação. Alternativa a avaliar: claims
   assinadas próprias da loja (token de curta duração emitido pelo servidor
   após resolver o slug), para `current_storefront_company()` também não
   depender de GUC livre.
4. `profiles.id` → FK para `auth.users(id)` (ou tabela de vínculo explícita),
   trigger/fluxo de criação de perfil no signup, e migração dos UUIDs de
   desenvolvimento/seed. Sem isso, `company_members.user_id` aponta para
   identidade que o provedor não conhece.
5. Remover `dev-context` do caminho de produção (a trava atual já o proíbe;
   item 13) e garantir que nenhum fallback silencioso para identidade fixa
   exista quando a sessão faltar/expirar: sem claims válidas = `anon` ou
   erro, nunca membro.

### Como comprovar (PGlite não prova)

- Em PostgreSQL/Supabase real descartável, com JWTs reais emitidos pelo Auth
  de teste: usuário A não lê B mesmo adulterando payload/header; JWT
  expirado/adulterado/ de outro projeto é recusado; `set_config` manual de
  `app.user_id` dentro da transação **não** muda `app.current_user_id()`
  (teste de forja do C1 invertido: deve falhar).
- Sessão da loja: forjar `app.company_id` de outra empresa não abre Pix/
  clientes/pedidos dela (ou o papel é inalcançável e isso é provado no
  catálogo de memberships).
- Aceite: os dois testes de forja da auditoria complementar passam a ser
  negados, registrados como teste automatizado contra o banco real.

## 2. Papel mínimo de conexão do servidor

### Estado atual

- Hoje o processo conecta como dono/superusuário do PGlite (`postgres`
  local) e assume `authenticated`/`anon`/`storefront_server` por
  `set local role`. Um `reset role` — ou qualquer SQLi — devolve o banco
  inteiro. Não existe papel de login mínimo: `app_server` não existe;
  `authenticated` (001), `anon` (029) e `storefront_server` (030) são
  NOLOGIN, sem BYPASSRLS e sem memberships entre si (sonda §0).
- No provedor, `anon`/`authenticated`/`service_role`/`authenticator` já
  existem com atributos e memberships próprios; `service_role` tem
  BYPASSRLS. A 038 revoga grants de `service_role` **se o papel existir**,
  mas não controla seus atributos nem quem pode assumi-lo.

### O que a Etapa 2 resolve

1. Criar o papel de login do servidor (nome a fixar, ex. `app_server`):
   LOGIN, **sem** superusuário, sem BYPASSRLS, sem CREATEROLE/CREATEDB/
   REPLICATION, sem dono de objeto algum. Memberships: apenas as
   necessárias para `SET ROLE` para `authenticated`, `anon` e
   `storefront_server` (membro **sem** INHERIT de privilégios de tabela —
   privilégio só via papel assumido na transação; avaliar `SET` vs
   `INHERIT` conforme a versão do PG do provedor).
2. `storefront_server` continua NOLOGIN e **sem grant ao `authenticator`**:
   nenhum JWT de cliente pode assumi-lo. Se um dia a loja for via Data API,
   isso muda por decisão registrada + claims assinadas da loja (item 1.3).
3. `anon`/`authenticated` do provedor: conferir atributos (NOLOGIN, sem
   bypass), memberships (quem é membro de quem; `authenticator` assume os
   dois via JWT — é assim que a Data API funciona) e garantir que nenhum
   deles é membro de `storefront_server`/`app_server` nem dono de objeto.
4. `service_role`: não usar no servidor (decisão vigente). Inventariar
   grants/atributos no projeto real e manter revogados os grants nas
   tabelas/funções da aplicação; a chave `service_role` não entra no
   ambiente da aplicação (só, se indispensável, em job administrativo
   separado e auditado).
5. Papel migrador separado do papel da aplicação: migrations rodam com o
   dono; a aplicação nunca conecta como dono. Registrar qual papel é dono
   de cada schema/tabela/função no provedor (item 8) — dono tem bypass de
   RLS salvo FORCE (item 6).
6. Credencial do `app_server`: segredo só no servidor, rotação definida,
   nunca `NEXT_PUBLIC_*`; `.env.example` hoje só lista nomes — manter assim.

### Como comprovar

- Catálogo do banco real: `pg_roles` (atributos), `pg_auth_members`
  (memberships), donos em `pg_class`/`pg_proc`/`pg_namespace`.
- Conectado como `app_server`: `reset role` não concede nada além do papel
  mínimo; tentar ler tabela sem assumir papel = permission denied; tentar
  `set role postgres/service_role` = negado; tentar DDL = negado.
- Aceite: SQLi hipotética na aplicação fica limitada ao papel assumido na
  transação (membro/loja/anon), nunca ao banco inteiro.

## 3. Isolamento do banco da Data API/PostgREST

### Estado atual

- Não há configuração de Data API no repositório (sem `supabase/config.toml`
  versionado com schemas expostos). "Schema `app` fora da Data API" é hoje
  **decisão registrada** (038/README), não propriedade verificável do
  schema: quem decide é a configuração do PostgREST do provedor
  (schemas expostos), que não existe neste repositório.
- Grants que a exposição encontraria (sonda §0): `app` com USAGE para
  anon/authenticated/storefront_server; `anon` executa 3 funções definer
  (`storefront_company_id_for_slug`, `public_storefront_image`,
  `public_storefront_logo` — devolvem `company_id`/`storage_path`);
  `authenticated` executa 51 funções e tem SELECT em 127 relações de
  `public` (policies seguram a linha, não a coluna — item 4);
  `anon` lê as 14 views públicas da loja.

### O que aconteceria se exposto hoje (sem fechar os gates)

- `public` exposto + JWT de funcionário: leitura direta das tabelas mistas
  do item 4 (documento, total, custos) sem passar pelo scrub da matriz —
  é o resíduo A1 virando vazamento prático.
- `app` exposto: RPC para as 51 funções de `authenticated` e as 3 de
  `anon` (incl. `storage_path` de imagem/logo a anon); funções definer
  viram superfície de API com a checagem interna como única barreira.
- `storefront_server` exposto via JWT customizado sem claims assinadas:
  contexto de loja forjável por `company_id` (C1 na loja).

### O que a Etapa 2 resolve

1. Versionar a configuração de exposição (schemas expostos = nenhum, ou só
   o decidido) e tratá-la como código revisável; conferir no projeto real
   que `app` **não** está exposto e que `public` só está se a decisão mudar.
2. Se `public` for exposto um dia: antes, itens 1, 4, 5, 8 fechados e
   teste com JWT real de member/viewer lendo via REST (item 10).
3. Manter USAGE de `app` só para os papéis que precisam executar as funções
   pelo servidor; reavaliar se `anon` precisa de USAGE/EXECUTE quando a
   resolução de slug/imagem passar a ser só chamada pelo servidor.

### Como comprovar

- Projeto real descartável: listar schemas expostos na configuração do
  provedor; chamar a Data API com chave anon e com JWT de member/viewer e
  registrar o que responde (esperado hoje: nada de `app`; `public` só o
  decidido). PGlite não tem PostgREST — não prova nada aqui.

## 4. Fechamento das colunas sensíveis das tabelas mistas (resíduo A1)

### Estado atual

A correção da Etapa 1 fechou no banco (policy restritiva por papel +
liberação) financeiro manual, precificação/markup em tabelas próprias, Pix
integral, comprovante e metas. **Resíduo demonstrado**: tabelas "mistas" —
operacionais na leitura, mas com coluna sensível — continuam legíveis na
base por qualquer membro (member sem liberação e viewer), porque a policy
permissiva é `is_company_member` e não há restritiva de matriz nelas; as
views `*_operational` (038/041) existem e o código migrou leituras onde
viável, mas a base não fechou. O scrub da matriz
(`lib/domain/permissions.ts` + `lib/repositories/permissions.ts`) protege o
shape entregue pela aplicação, não o SQL direto.

### Inventário das tabelas mistas (sonda pós-041: SELECT de `authenticated`,
sem policy restritiva de matriz; coluna sensível entre parênteses)

**Dados pessoais (`personalData`/`contacts` — owner/admin na matriz):**
- `customers` (`document` CPF/CNPJ em claro — resíduo nomeado; restritiva
  existente é só da loja) · `suppliers` (`document`, `email`, `phone`,
  `address_*`) · `supplier_contacts` (`email`, `phone`) ·
  `sales_orders` (`delivery_address_snapshot`) — contatos/endereços de
  cliente em `customer_contacts`/`customer_addresses` têm restritiva só da
  loja; conferir leitura de member/viewer na base.

**Comercial (`commercial` — member só com liberação, viewer nunca):**
- `sales_orders` (`subtotal_amount`, `total_amount` — resíduo nomeado,
  `item_discount_amount`, `order_discount_amount`, `delivery_fee_amount`,
  `deposit_required_amount`) · `sales_order_items` (`unit_price`,
  `gross_amount`, `net_amount`, `discount_amount`) ·
  `sales_order_payments` (`amount`, `fee_amount`) ·
  `purchase_orders`/`purchase_order_items` (totais, frete, desconto,
  `package_price`, `unit_price`) · `goods_receipts`/`goods_receipt_items`
  (totais, frete, `acquisition_*`, `allocated_other_costs`) ·
  `storefront_checkout_quotes` (valores + `token_hash`) ·
  `storefront_orders` (`deposit_amount`, `tracking_token_hash`) ·
  `storefront_coupons`/`storefront_coupon_redemptions` (valores de cupom).

**Custo/margem (`costs`/`financial` — member só com liberação financeira):**
- `stock_item_balances` (`average_unit_cost`, `total_value` — resíduo
  nomeado) · `stock_lots` (`acquisition_unit_cost` — resíduo nomeado) ·
  `stock_movement_lines` (`unit_cost`, `total_cost`,
  `average_cost_before/after`) · `recipe_versions` (`packaging_cost`,
  `gas_cost`, `energy_cost`, `water_cost`, `markup_pct`) ·
  `product_variants` (`price_override`, `target_markup_pct`) ·
  `product_variant_price_history` (`old_price`, `new_price`) ·
  `production_outputs` (`unit_cost`) ·
  `production_shopping_list_items` (`estimated_amount`, `package_price`,
  `unit_price`) · `supplier_items` já tem restritiva de matriz (fechada) ·
  `ingredient_price_history` idem (fechada).

**Metadados internos (baixo, mas inventariar):**
- `product_images`/`recipe_images` (`storage_path`) · `ai_settings`
  (cotas), `ai_quota_reservations` (tokens) · `analytics_settings`
  (liberações legíveis por membro) · `company_members` (papéis) ·
  `audit_logs` (resumos legíveis por membro — decidir se viewer lê
  auditoria) · `financial_categories` (nomes).

Nota de método: grant de SELECT ≠ linha visível — tabelas financeiras têm
grant mas restritiva de matriz bloqueia member/viewer (provado na Etapa 1).
A lista acima é só onde **não** há restritiva de matriz; a Etapa 2 deve
regerar esta lista do catálogo real e classificar cada coluna contra a
matriz, sem confiar nesta fotografia.

### O que a Etapa 2 resolve (escolher por tabela, registrar a escolha)

1. **Revogar SELECT direto na base** de `authenticated`/`storefront_server`
   nas tabelas mistas e completar a migração das leituras para views
   operacionais/funções controladas (caminho já iniciado nas views
   `*_operational` da 038/041), **ou**
2. **Grant por coluna** (SELECT só nas colunas operacionais) + view/função
   para as sensíveis, **ou**
3. **Policy restritiva por papel+liberação** quando a linha inteira é
   sensível (não resolve coluna mista sozinha: RLS é por linha, não por
   coluna — para coluna, é grant por coluna ou view).
4. Escrita: conferir que INSERT/UPDATE de member/viewer nessas tabelas não
   vira oráculo (ex.: atualizar e reler total; `RETURNING` de coluna
   sensível) e que `storefront_server` não lê `customers.document` etc.
   além do checkout da própria empresa (grant existe; a restritiva da loja
   limita a linha — provar com a loja de A tentando cliente de A fora do
   checkout e de B).

### Como comprovar

- SQL direto como member sem liberação e como viewer (e, se houver Data
  API, via REST com JWT deles): cada coluna da lista retorna permission
  denied ou 0 linhas; owner/admin e member com liberação leem o que a
  matriz manda. Teste automatizado gerado da lista, não amostra manual.
- Aceite: resíduo A1 zerado na base — a frase "member/viewer leem
  `customers.document` por SQL direto" deixa de ser verdadeira.

## 5. Política de leitura por papel no banco × matriz da aplicação

### Estado atual

- Matriz da aplicação: `lib/domain/permissions.ts`
  (`permissionsFor`: owner/admin tudo; member comercial/financeiro/custos só
  com liberação `member_commercial`/`member_financial`, dados pessoais
  nunca; viewer só operacional resumido se `viewer_operational`), aplicada
  no shape por `lib/repositories/permissions.ts` em API/CSV/download.
- Banco: helpers `app.can_read_financial/commercial/costs/personal()`,
  `app.member_release()` (lê `analytics_settings`; ausência = fechado) e
  policies restritivas `*_matrix_select/write` nas tabelas sensíveis
  (financeiro, precificação, Pix, comprovante, metas, staging legado,
  `ai_usage_events`, `customer_message_log`, `internal_notifications`,
  `production_member_capacity` etc. — sonda §4). Fora dessas, leitura é
  `is_company_member` para qualquer papel (item 4).
- Riscos de divergência: duas implementações da mesma regra (TS × SQL);
  liberação nova ou capacidade nova precisa nascer nos dois lados; scrub
  por nome de chave no shape é heurística (segunda camada, não a barreira).

### O que a Etapa 2 resolve

1. Declarar a fonte da verdade: **o banco** para o que pode ser lido por
   SQL/Data API; a matriz TS continua para shape/UX, mas nunca mais larga
   que o banco. Teste de conformidade: para cada capacidade × papel ×
   liberação, resultado no banco = resultado da matriz.
2. Fechar o item 4 para a matriz valer também nas tabelas mistas.
3. Escrita por papel no banco já existe em grande parte (viewer sem escrita
   operacional, financeiro só com liberação — Etapa 1); revalidar com
   identidade real, incluindo `ensure_*`/semeaduras e funções definer que
   escrevem (item 7).
4. Performance das policies com claims reais: helpers por linha sem
   initplan podem custar via Data API/pooler; medir com volume sintético e
   aplicar `(select app.current_user_id())` onde couber, sem mudar semântica.

### Como comprovar

- Matriz de testes papel × liberação × tabela sensível executada por SQL
  direto e pela API, comparando os dois resultados (item 10). PGlite prova
  a lógica das policies; não prova o caminho JWT/Data API.

## 6. FORCE RLS, donos de tabela e definer

### Estado atual

- FORCE RLS em **0/120** tabelas; dono de tabelas/views/funções é
  `postgres` (sonda §0). Dono ignora RLS (salvo FORCE) e funções definer
  rodam como dono: dentro delas, **a barreira é a checagem escrita no
  corpo**, não a policy. Views públicas/operacionais são `security_barrier`
  sem `security_invoker` (rodam como dono; o WHERE é o escopo — coluna
  sensível futura numa view pública vaza para `anon`). Views financeiras
  são `security_invoker` (correto).

### O que a Etapa 2 resolve

1. Decidir FORCE RLS tabela a tabela: ligar onde o dono não precisa de
   bypass operacional (maioria), mantendo exceção documentada onde função
   definer depende do bypass para funcionar (ex.: resolução de slug,
   governança de membros, postagem de estoque) — nesses casos a checagem
   interna é revisada como barreira única (item 7).
2. Separar dono de objetos do papel de conexão (item 2.5): se o servidor
   nunca conecta como dono, FORCE é defesa em profundidade; se algum job
   conecta como dono, FORCE vira necessidade.
3. Views: `security_invoker` onde o chamador deve enxergar só o que a
   policy dele permite; manter `security_barrier` + WHERE de escopo nas
   públicas, com revisão de colunas a cada alteração (checklist no PR da
   migration).
4. Migração de dono no provedor: objetos criados por dashboard/CLI/pooler
   com papéis diferentes fragmentam donos e defaults — fixar um único
   papel migrador e inventariar donos após aplicar as migrations (item 8).

### Como comprovar

- Catálogo real: `relforcerowsecurity`, donos, `reloptions` das views.
- Como dono (em banco descartável): SELECT em tabela com FORCE e sem
  contexto retorna 0 linhas; função definer de exceção continua funcionando
  só no escopo dela. PGlite prova a semântica; não prova quem é o dono no
  provedor.

## 7. Permissões SECURITY DEFINER — inventário resumido e regra para novas

### Estado atual (sonda pós-041)

- 150 funções em `app`; **88 definer** (29 de trigger, 59 chamáveis);
  `search_path` fixo (`public, pg_temp`) nas definer auditadas; EXECUTE em
  listas fechadas: `authenticated` 44 definer, `storefront_server` 35,
  `anon` 3, **nenhuma de trigger executável** por papel de aplicação
  (A2 fechado na 038), PUBLIC 0.
- Famílias chamáveis por `authenticated`: helpers de contexto/papel
  (`current_user_id`, `is_company_member`, `has_company_role`,
  `actor_role`, `is_writer`, `is_company_admin`, `member_release`,
  `can_read_*`), estoque (`post_stock_operation`,
  `create_stock_reservation`, `transition_stock_reservation`,
  `expire_stock_reservations`, `consume/restore_*`, `set_stock_lot_status`,
  `rebuild_stock_balances`, `ensure_stock_item_*`, `link_stock_lot_*`),
  loja (`storefront_company_id_for_slug`, `adopt/extend_storefront_stock_hold`,
  `storefront_checkout_lock`, Pix mascarado/controlado, resumos),
  financeiro (`ensure_financial_*`, `financial_period_locked`,
  `financial_category_compatible`, `company_timezone`), governança/
  contadores (`next_*_number`), auditoria (`log_audit` com allowlist),
  IA (`ai_notify`, `ai_quota_usage`), anexo (`sales_attachment_*`).
- Como o dono tem bypass (item 6), cada definer chamável é uma API interna:
  a Etapa 1 corrigiu as exceções conhecidas (payload de estoque derivado do
  estado, `log_audit` com allowlist/volume, oráculos com checagem de ator,
  `ensure_financial_*` sem viewer, loja escopada). O inventário completo
  função a função da auditoria complementar (§4, pós-037) precisa ser
  regerado pós-041/Etapa 2 a partir do catálogo, não copiado.

### Regra para função nova (vale já, reforçar na Etapa 2)

1. Nasce **sem EXECUTE** para papel de aplicação (default privileges
   fechados, item 8); conceder é ato explícito, em lista, com justificativa
   de quem chama (servidor/loja/anon) — nunca grant em bloco por schema.
2. Função de trigger: **nunca** EXECUTE para papel de aplicação (anexável a
   tabela temporária — demonstrado na auditoria).
3. Definer só com necessidade declarada (bypass pontual); preferir invoker
   + policy. Definer exige: `search_path` fixo, checagem positiva de ator/
   empresa/papel no corpo (nunca denylist fail-open), parâmetros validados
   (não confiar em saldo/total/papel vindos do chamador), e teste de
   contorno (outra empresa, viewer, anon, loja fora de escopo).
4. Com identidade real (item 1), a checagem de ator passa a valer contra
   JWT de cliente se a função for exposta via RPC — revisar cada definer
   executável por `authenticated` como se fosse endpoint público
   autenticado, porque via Data API ela é.

### Como comprovar

- Catálogo real: lista definer × EXECUTE por papel gerada por query
  versionada; teste que falha se função nova nascer executável ou trigger
  ganhar EXECUTE. PGlite prova grants locais; defaults do provedor, não.

## 8. Grants e default privileges em PostgreSQL real

### Estado atual

- Migrations 036/038 fecham grants e default privileges (global e
  `FOR ROLE` dos papéis da aplicação, revogando EXECUTE de função nova e
  ALL em tabela/sequência nova de PUBLIC/anon/authenticated/
  storefront_server e, condicionalmente, `service_role`). No PGlite a
  sonda confirma função nova fechada (A5 corrigido localmente).
- Diferenças PGlite × provedor que invalidam a fotografia local:
  - No Supabase, `anon`/`authenticated`/`service_role` já existem com
    grants e **default privileges próprios**; projetos com auto-expose
    concederam ALL em objeto novo de `public` a esses papéis durante as
    migrations — `authenticated` pode conservar até **TRUNCATE** (não passa
    por RLS) e `service_role` ALL + BYPASSRLS, se os revokes não cobrirem
    o estado acumulado. Em projeto novo pós-mudança de defaults, o inverso:
    `service_role` sem grant. O estado final real não é o do PGlite.
  - `alter default privileges` sem `FOR ROLE` vale só para o papel que o
    executou; rodar migrations por papéis diferentes (dashboard, CLI,
    pooler, `postgres` × `supabase_admin`) fragmenta defaults e donos.
  - `revoke usage on schema public from public` e `create role` dependem de
    quem é dono de `public`/tem CREATEROLE no projeto.
  - `TEMP` para `authenticated`, memberships do `authenticator` e atributos
    dos papéis do provedor não existem no PGlite.

### O que a Etapa 2 resolve

1. Aplicar as migrations num projeto/banco real **descartável** e
   inventariar: `relacl`/`proacl`/`nspacl`, `pg_default_acl` (todos os
   papéis, incl. `service_role`/`authenticator`), atributos e memberships,
   donos, TRUNCATE/REFERENCES/TRIGGER concedidos a papel de aplicação.
2. Migration incremental de fechamento para o que o provedor tiver
   concedido a mais (revoke explícito por objeto/papel, incl.
   `service_role`), idempotente e segura se o papel não existir.
3. Provar objeto novo: criar tabela/função/sequência nova como papel
   migrador real e conferir que nasce fechada para anon/authenticated/
   storefront_server/service_role/PUBLIC.
4. Fixar o papel migrador único e o caminho de aplicação das migrations
   (CLI/CI), proibindo DDL manual por dashboard sem migration correspondente.

### Como comprovar

- Só no banco real descartável, com as queries de inventário versionadas no
  repositório e saída anexada ao relatório da etapa. PGlite não prova
  default do provedor — declarado.

## 9. Validação de isolamento entre empresas (cenários A/B a provar)

Com identidade real e banco real, repetir e ampliar a sonda A/B da Etapa 1
(empresas A/B; owner/admin/member/viewer de A; outsider; loja de A; anon):

1. Leitura/escrita cruzada por SQL direto e pela API: trocar
   `company_id`/IDs de B em cada recurso (clientes, encomendas, financeiro,
   estoque, receitas, loja, IA) → 0 linhas/negado, sem oráculo de existência
   (erro não distingue "não existe" de "é de outra empresa" onde isso
   vaza informação).
2. Forja de identidade (item 1): GUC, header, claim adulterada, JWT de A
   com `company_id` de B no payload da requisição.
3. Loja: slug de A não lê Pix/clientes/pedidos de B; token de
   acompanhamento de pedido de A não abre pedido de B; alias × slug não
   sequestra loja alheia.
4. Governança: admin não concede owner, ninguém altera o próprio papel,
   último owner não sai (inclusive concorrente — item 12), status/slug só
   owner.
5. FKs compostas anti-cruzamento continuam valendo com os papéis reais
   (insert com `company_id` de A e FK de B = violação).
6. Storage (quando ligar): foto/comprovante/logo de A inacessível com
   credencial de B/anon; `storage_path` vazado não vira download sem policy
   do bucket. O banco sozinho não prova o binário.
7. Auditoria: ator/empresa derivados da identidade verificada; conteúdo
   fora da allowlist negado; volume limitado (já na 039 — revalidar).

Aceite: suíte A/B automatizada contra banco real, verde, com os cenários de
forja invertidos (negados). PGlite prova a lógica sequencial; identidade e
superfície reais, não.

## 10. Testes com usuários reais e JWTs

### O que a Etapa 2 precisa montar

- Usuários Auth de teste (descartáveis): owner, admin, member sem liberação,
  member com liberação comercial, member com liberação financeira, viewer,
  outsider sem empresa, usuário de outra empresa; loja sem usuário (anon +
  contexto de loja) e visitante.
- Para cada um: JWT real emitido pelo provedor de teste; testes por três
  caminhos — API da aplicação, SQL direto como papel assumido e, se
  exposta, Data API/REST — comparando com a matriz (item 5).
- Ciclo de vida: signup cria perfil sem empresa (não lê nada), convite/
  associação concede papel, remoção de membro revoga na hora (JWT ainda
  válido não lê mais — a policy lê `company_members`, não claim de papel;
  se claim de papel for usada, definir expiração/revogação), troca de papel
  reflete sem novo login ou com refresh forçado (decidir e testar),
  usuário desativado/excluído no Auth perde acesso.
- Sessão: expiração, refresh, logout, JWT de outro projeto/ambiente
  recusado; relógio/`exp` com tolerância definida.
- Nenhum dado real nesses testes: empresas/usuários sintéticos rotulados,
  banco descartável, segredos de teste fora do repositório.

Aceite: matriz papel × caminho executada com JWT real e registrada; nenhum
teste depende de GUC setado à mão como prova de identidade.

## 11. Pooler (Supavisor, modo transação) e contexto transacional

### Estado atual

- O desenho já é o certo para modo transação: contexto transaction-local
  (`set_config(..., true)`, `set local role`), advisory locks
  transacionais, nenhuma sessão com estado entre requisições no código de
  contexto. Mas o cliente real não existe: PGlite é processo único, uma
  conexão, sem pooler.

### O que a Etapa 2 resolve/prova

1. Driver real mantém a transação inteira numa conexão emprestada do pool;
   contexto (claims/GUC/papel) setado **dentro** da transação e limpo no
   fim — provar que requisição seguinte na mesma conexão física não herda
   identidade/empresa/papel da anterior (teste de vazamento entre
   requisições alternando A/B/loja/anon).
2. Prepared statements desligados ou compatíveis com modo transação
   (Supavisor transaction mode não suporta prepared statement de sessão;
   configurar o driver e provar sob carga).
3. Advisory locks: só transacionais (`pg_advisory_xact_lock`); nenhum lock
   de sessão atravessando requisição; timeouts (`statement_timeout`,
   `lock_timeout`, `idle_in_transaction_session_timeout`) definidos para o
   papel da aplicação.
4. `SET ROLE`/`RESET ROLE` e `set_config` de sessão proibidos no caminho da
   aplicação (só `LOCAL`); lint/revisão + teste que detecta vazamento.
5. Limites do pooler × conexões do servidor (serverless): dimensionar,
   provar comportamento sob saturação (fila/erro claro, sem trocar de
   identidade nem cair para papel privilegiado).

Como comprovar: só com pooler real (Supavisor do projeto descartável ou
equivalente) e o driver definitivo; PGlite não prova nada deste item.

## 12. Concorrência com múltiplas conexões

### Estado atual

- Invariantes implementados (037/040): advisory locks com ordem uniforme,
  `FOR UPDATE` em linha disputada, idempotência por chave/hash, expiração
  tolerante, trava de checkout/capacidade, estoque derivado do estado
  travado. Lógica sequencial verificada; **concorrência entre conexões não
  provada** — não há PostgreSQL real neste ambiente (sem binários/Docker,
  verificado em 17/12/2026).
- Roteiro existente: `scripts/pg-real-concurrency/` (README + `run.sh`,
  duas sessões `psql` paralelas por cenário, banco com nome
  `test`/`disposable`): expiração × liberação, checkout/capacidade,
  último owner, pagamentos concorrentes. **Ainda não executado.**

### Cenários a provar na Etapa 2 (roteiro + ampliação)

1. Os quatro do roteiro existente, sem afrouxar critério: exatamente uma
   transição vence; segunda sessão espera (serialização) sem deadlock;
   resta ≥1 owner; soma dos pagamentos nunca passa do total.
2. Reserva concorrente do mesmo lote (não reservar além do disponível),
   baixa × reserva, estorno × consumo.
3. Checkout concorrente: cupom (último uso), janela/capacidade (última
   vaga), idempotência com retry simultâneo (mesma chave → mesmo pedido,
   sem 409 espúrio nem duplicado).
4. Contadores de numeração sob concorrência (sem duplicar; gap aceitável
   documentado), slug/alias simultâneos, horários/zonas sobrepostos.
5. Governança concorrente além do último owner (dois admins alterando
   papéis), fechamento de período × lançamento simultâneo.
6. Sob pooler em modo transação (item 11), repetir os cenários críticos —
   lock transacional tem que sobreviver ao empréstimo de conexão.

Aceite: roteiro executado em PostgreSQL real descartável com saída `OK` por
cenário anexada; divergência é bloqueio, não ajuste de teste. Continua
**pendência bloqueante antes de produção** até lá.

## 13. Bloqueio de produção sem adaptador real (gate de entrada)

### Estado atual (Frente 1)

- `assertEnvironmentAllowed()` (`lib/db/client.ts`, chamado no construtor de
  `Database`, em `getDb` e em `instrumentation.ts`): fora de
  `development`/`test`, o servidor recusa iniciar/usar o banco.
  `AUTH_PROVIDER=supabase`/`DATABASE_URL` presentes **não** liberam
  produção — variável não é prova de conexão. `dev-context` e a rota de IA
  têm travas próprias anti-produção. Dev escuta só em `127.0.0.1`
  (`package.json`).

### Regra para a Etapa 2

1. A trava só sai quando existir adaptador PostgreSQL real **e** prova de
   conexão com o papel mínimo (item 2) — não por variável de ambiente.
   A troca é ponto único, revisado, com teste: produção sem adaptador/
   sem credencial/com credencial errada = recusa explícita, sem fallback
   para PGlite, seed ou identidade de desenvolvimento.
2. Seed de desenvolvimento nunca roda fora de dev/test; `DEV_USER_ID`/
   `DEV_COMPANY_ID` ignorados em produção mesmo se definidos.
3. Build (`next build` com `NODE_ENV=production`) continua sem instanciar
   banco; runtime em produção sem os gates da seção 14 continua recusando.

Aceite: testes da trava nos dois sentidos (bloqueia sem adaptador real;
libera só com adaptador + conexão provada) executados na Etapa 2.

## 14. Ordem sugerida de execução da Etapa 2 e critérios de aceite

Ordem pensada para nunca expor superfície antes da barreira correspondente.
Cada item só fecha com a prova indicada; "funciona no PGlite" não fecha
item que exige banco real.

| # | Passo | Critério de aceite | Gate? |
|---|---|---|---|
| 1 | Banco real **descartável** + papel migrador único; aplicar 001–041; inventário de grants/defaults/donos/atributos (itens 8, 6) | Inventário versionado anexado; divergências do provedor listadas | Pré-requisito de tudo |
| 2 | Papel mínimo `app_server` + memberships; `service_role` fora do servidor (item 2) | Testes de catálogo + `reset role`/DDL negados como `app_server` | **Gate: antes de qualquer dado real** |
| 3 | Adaptador PostgreSQL real atrás da trava (item 13), contexto transaction-local | Produção sem adaptador recusa; com adaptador conecta como papel mínimo | **Gate: antes de produção** |
| 4 | Auth real + `profiles`↔`auth.users` + `current_user_id()` por claims assinadas; loja com contexto inalcançável ou claims próprias (item 1) | Forjas do C1 negadas com JWT real; sem sessão = sem membro | **Gate: antes de qualquer Data API/JWT de cliente** |
| 5 | Fechar tabelas mistas do resíduo A1 (item 4) e conformidade matriz banco × aplicação (item 5) | Member/viewer não leem coluna sensível por SQL direto; matriz confere nos dois lados | **Gate: antes de expor `public`** |
| 6 | FORCE RLS onde aplicável + views revisadas (item 6); definer regerado do catálogo (item 7) | Catálogo prova FORCE/donos; definer sem EXECUTE indevido | Antes de dado real |
| 7 | Pooler modo transação com driver definitivo (item 11) | Sem vazamento de contexto entre requisições; prepared statements ok | Antes de produção |
| 8 | Concorrência multi-conexão: roteiro `scripts/pg-real-concurrency/` + ampliação (item 12) | `OK` por cenário em PG real, incl. sob pooler | **Gate: bloqueante p/ produção** |
| 9 | Suíte A/B + JWTs reais por papel/caminho (itens 9, 10) | Isolamento e matriz provados com identidade real | **Gate: antes de dado real** |
| 10 | Decisão de exposição Data API (item 3): manter fechada ou abrir `public` com tudo acima fechado | Configuração versionada; chamada anon/JWT confere com a decisão | **Gate: exposição só depois dos itens 4–5** |
| 11 | Storage com policies de bucket (foto/logo/comprovante) | Download cruzado negado com credencial real | Antes de arquivo real |
| 12 | Só então: ambiente definitivo, dado real, deploy | Checklist de gates assinado no relatório da etapa | — |

### Gates resumidos (o que nunca pode inverter)

- **Antes de qualquer dado real:** papel mínimo (2), identidade verificada
  (4), isolamento A/B provado (9).
- **Antes de qualquer Data API/JWT de cliente:** identidade verificada (4)
  — C1 fechado — e, para expor `public`, resíduo A1 fechado (5).
- **Antes de produção:** adaptador real atrás da trava (3), pooler provado
  (7), concorrência multi-conexão provada (8).
- Schema `app` exposto à Data API: continua **não** por padrão; abrir exige
  decisão contrária registrada + revisão de cada definer como endpoint.

## 15. Fora de escopo deste inventário

Implementação de Auth/Etapa 2, criação de projeto Supabase/Vercel, deploy,
domínio, gateway de pagamento, camada comercial (planos/Mercado Pago),
migração de dados reais e qualquer envio ao GitHub. Este documento é o mapa
do que a Etapa 2 terá que resolver e provar — a execução é etapa separada,
com aprovação própria.
