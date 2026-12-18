# GestConfeita — Especificação de assinaturas (cartão recorrente)

**Decisão do usuário, 18/12/2026. Estado: especificação para aprovação —
nada implementado, nada contratado, nenhuma cobrança real.**

## Decisão consolidada

- A assinatura mensal do GestConfeita é cobrada **exclusivamente por cartão
  de crédito**, com cobrança recorrente automática e renovação mensal.
- **Asaas é o candidato principal**, sujeito a validação técnica e comercial
  antes da implementação definitiva. Não contratar, não criar/configurar
  conta de produção, não ativar cobranças nem credenciais de produção e não
  ativar checkout de produção sem autorização expressa posterior.
- Fora do escopo da assinatura: Pix tradicional, Pix Automático e qualquer
  Pix no checkout de assinatura. Pix não é apresentado como alternativa, nem
  em seletor, texto ou mensagem de disponibilidade.
- Sem planos anuais nesta fase.
- Esta decisão vale só para a cobrança da assinatura da plataforma. Os meios
  de pagamento que cada confeitaria oferece aos próprios consumidores na loja
  dela (incluindo o Pix manual atual) **não mudam**.

## Planos

| Plano | Valor mensal |
|---|---:|
| Essencial | R$ 29,90 |
| Profissional | R$ 59,90 |
| Premium | R$ 99,90 |

Preços e limites são configuráveis pelo administrador da plataforma, sem
valores comerciais fixos espalhados pelo código; mudança de preço/limite não
altera retroativamente quem já assina no ciclo vigente.

## Regras comerciais

- Teste gratuito de 14 dias, sem cartão obrigatório, uma utilização por
  empresa; fim do teste sem cobrança automática.
- Tolerância de 3 dias após o vencimento; depois dela, bloquear novas
  operações preservando consulta e exportação.
- Reativação somente após confirmação válida do pagamento pelo provedor.
- Cancelamento pelo próprio cliente, sem nova cobrança, com acesso até o fim
  do período já pago.
- Upgrade/downgrade conforme as regras definidas no planejamento comercial.
- Não apagar dados por inadimplência ou cancelamento.
- Cupons e gestão de assinaturas pelo administrador da plataforma, auditados.

## Fluxo preparado

1. Seleção do plano.
2. Cadastro e confirmação de e-mail.
3. Checkout seguro hospedado pelo provedor, restrito a cartão de crédito
   (no desenho Asaas: `billingTypes = ["CREDIT_CARD"]`,
   `chargeTypes = ["RECURRENT"]`, `cycle = MONTHLY`), para o dado do cartão
   não passar pela aplicação.
4. Ativação somente após confirmação válida do provedor (webhook autenticado
   + consulta à fonte). Redirecionamento do checkout nunca ativa assinatura.
5. Renovação automática mensal; cada cobrança tem ciclo de vida próprio e
   histórico registrado.
6. Atualização do cartão em "Minha assinatura", sem cobrança imediata
   (recurso documentado do Asaas; a forma hospedada de capturar o novo cartão
   precisa ser confirmada na validação em sandbox).
7. Notificações de pagamento aprovado ou recusado.
8. Falhas de cobrança e retentativas conforme os recursos efetivamente
   confirmados do provedor (a política de retentativa automática de cartão
   não estava descrita na documentação oficial consultada em 18/12/2026 —
   validar em sandbox/suporte antes de prometer; a régua própria de avisos e
   a tolerância de 3 dias não dependem dela).
9. Cancelamento pelo cliente respeitando o período pago, garantindo que
   cobrança futura já gerada não seja cobrada.

Nunca armazenar número completo do cartão, código de segurança ou outro dado
sensível de cartão no banco do GestConfeita. No máximo: token do provedor
(vinculado ao cliente do provedor, cifrado em repouso) e metadados de
exibição que o provedor expuser.

## Webhooks e segurança

- Validar a autenticidade de todo webhook (no Asaas, token próprio no header
  `asaas-access-token`, nunca a chave de API; comparação em tempo constante).
- Processar eventos de forma idempotente (entrega "pelo menos uma vez";
  deduplicar pelo ID do evento), gravando o evento antes de processar e
  reconciliando periodicamente com a API do provedor.
- Impedir ativação por simples redirecionamento do checkout.
- Registrar histórico de pagamentos e de alterações de assinatura.
- Tratar recusados, estornos, reembolsos, cancelamentos e chargebacks como
  eventos que ajustam o estado conforme a política, sem duplicar efeito.
- Isolamento entre empresas: nenhuma empresa acessa dados de cobrança de
  outra; limites e permissões aplicados no backend, nunca só na interface.
- Credenciais do provedor só no servidor, fora do repositório; sandbox e
  produção separados; produção só com autorização expressa.

## Compatibilidade do Asaas (documentação oficial, 18/12/2026)

Confirmado na documentação pública oficial: assinatura recorrente com cartão
(`POST /v3/subscriptions`, `billingType = CREDIT_CARD`, ciclo mensal),
checkout hospedado recorrente restrito a cartão, tokenização de cartão sem
habilitação prévia (token pertence ao cliente que o originou), atualização de
valor/vencimento e troca do cartão da assinatura sem cobrança imediata
(`PUT /v3/subscriptions/{id}/creditCard`, valendo também para cobranças
pendentes), inativação que para novas cobranças e remoção que também remove
cobranças pendentes/vencidas, webhooks de assinatura e de cobrança com ID de
evento para idempotência, estorno total/parcial de cobrança de cartão
confirmada/recebida (até 10 dias úteis para aparecer na fatura; taxas não são
devolvidas) e eventos de chargeback. Cobranças da assinatura são geradas por
padrão 40 dias antes do vencimento e a tentativa no cartão ocorre no
vencimento — o desenho precisa tratar cobrança futura já gerada em
cancelamento, troca de plano e troca de cartão.

Taxa de referência oficial consultada: cartão de crédito online à vista
2,99% + R$ 0,49 por cobrança recebida (1,99% + R$ 0,49 promocional nos 3
primeiros meses de contas novas), sem mensalidade/adesão, recebimento em 32
dias e antecipação a partir de 1,25% ao mês sujeita a análise. A taxa que
vale é a do contrato/conta, confirmada na validação comercial.

Fontes oficiais citadas no relatório
`gestconfeita-assinaturas-cartao-asaas-especificacao.md` (fora do repositório).

## Pendências antes de implementar

Validação em sandbox (checkout restrito a cartão, primeira cobrança,
retentativas, troca de cartão hospedada, cancelamento com cobrança futura
gerada, upgrade/downgrade e proporcional, webhooks fora de ordem/duplicados),
condições comerciais e contrato, nota fiscal/impostos com a contabilidade,
política de reembolso publicada e revisão jurídica. Nada disso autoriza
contratação ou cobrança real.
