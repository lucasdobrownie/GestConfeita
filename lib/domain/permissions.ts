/**
 * Matriz única de leitura (Etapa 1, frente matriz).
 *
 * Fonte única das capacidades de leitura dos membros internos,
 * reutilizando as liberações já aprovadas em `analytics_settings`
 * (memberCommercial/memberFinancial/viewerOperational — Fase 8).
 * Analytics e assistente derivam daqui, sem regra duplicada.
 *
 * Decisão do usuário:
 * - owner: tudo, inclusive governança e dados pessoais/documentos.
 * - admin: operacional + comercial/financeiro/custos/documentos
 *   (equivale ao owner na leitura; governança segue só do owner,
 *   travada no SQL da frente SQL).
 * - member: operacional autorizado (inclusive valores da
 *   encomenda individual que opera — preço de venda, sinal e
 *   saldo —, contato/endereço de entrega e anexos operacionais);
 *   comercial só com memberCommercial; caixa/lucro/margem/custo
 *   e anexo financeiro só com memberFinancial; documento pessoal
 *   (CPF/CNPJ) nunca automático: sai mascarado. A liberação
 *   comercial/financeira não é liberação de dado pessoal.
 * - viewer: só consulta resumida operacional, sem valores, sem
 *   nomes de cliente, contatos, endereços, documentos ou anexos,
 *   e sem escrita.
 * - Papel desconhecido/loja: nenhuma capacidade interna (a loja é
 *   ator de sistema escopado, fora desta matriz).
 *
 * Aplicação: o shape retornado omite o campo sensível (padrão de
 * analytics: ausência da chave, nunca null disfarçado), exceto
 * documento, que sai mascarado para a tela mostrar "—"/máscara
 * sem quebrar o cadastro. A mesma regra vale para API, CSV e
 * download (negações explícitas nos repositórios).
 */

export type MemberRole = "owner" | "admin" | "member" | "viewer";

/** Liberações expressas (analytics_settings, Fase 8). */
export interface ReleaseSettings {
  /** Libera faturamento/ticket/receita agregados para member. */
  memberCommercial: boolean;
  /** Libera caixa/lucro/margem/custo para member. */
  memberFinancial: boolean;
  /** Viewer vê o painel operacional resumido (analytics/IA). */
  viewerOperational: boolean;
}

export const DEFAULT_RELEASE_SETTINGS: ReleaseSettings = {
  memberCommercial: false,
  memberFinancial: false,
  viewerOperational: true,
};

export interface Capabilities {
  /** Filas, status, quantidades e agenda operacionais. */
  operational: boolean;
  /** Faturamento, ticket e receita agregados. */
  commercial: boolean;
  /** Caixa, contas, títulos, lucro e relatórios financeiros. */
  financial: boolean;
  /** Custo, margem, markup e preço mínimo/sugerido derivado. */
  costs: boolean;
  /** Documento (CPF/CNPJ), nascimento, Pix e dados bancários. */
  personalData: boolean;
  /** Contato e endereço operacionais (entrega/atendimento). */
  contacts: boolean;
  /** Anexos operacionais (referência/outro) e fotos internas. */
  attachments: boolean;
  /** Comprovantes e anexos financeiros. */
  financialAttachments: boolean;
  /** Nome de cliente em listas/detalhes. */
  customerNames: boolean;
  /** Valores da encomenda individual (total, sinal, saldo). */
  orderValues: boolean;
  /** Escrever (viewer é somente leitura). */
  canWrite: boolean;
  /** Configurar liberações, metas e parâmetros sensíveis. */
  canConfigure: boolean;
  /** Governança de membros/empresa (só owner; SQL também trava). */
  governance: boolean;
}

const NONE: Capabilities = {
  operational: false, commercial: false, financial: false,
  costs: false, personalData: false, contacts: false,
  attachments: false, financialAttachments: false,
  customerNames: false, orderValues: false, canWrite: false,
  canConfigure: false, governance: false,
};

/** Matriz central: papel + liberações → capacidades. */
export function permissionsFor(
  role: string,
  settings?: Partial<ReleaseSettings> | null,
): Capabilities {
  const memberCommercial = settings?.memberCommercial
    ?? DEFAULT_RELEASE_SETTINGS.memberCommercial;
  const memberFinancial = settings?.memberFinancial
    ?? DEFAULT_RELEASE_SETTINGS.memberFinancial;
  const viewerOperational = settings?.viewerOperational
    ?? DEFAULT_RELEASE_SETTINGS.viewerOperational;
  switch (role) {
    case "owner":
      return {
        operational: true, commercial: true, financial: true,
        costs: true, personalData: true, contacts: true,
        attachments: true, financialAttachments: true,
        customerNames: true, orderValues: true, canWrite: true,
        canConfigure: true, governance: true,
      };
    case "admin":
      return {
        operational: true, commercial: true, financial: true,
        costs: true, personalData: true, contacts: true,
        attachments: true, financialAttachments: true,
        customerNames: true, orderValues: true, canWrite: true,
        canConfigure: true, governance: false,
      };
    case "member":
      return {
        operational: true,
        commercial: memberCommercial,
        financial: memberFinancial,
        costs: memberFinancial,
        personalData: false,
        contacts: true,
        attachments: true,
        financialAttachments: memberFinancial,
        customerNames: true,
        orderValues: true,
        canWrite: true,
        canConfigure: false,
        governance: false,
      };
    case "viewer":
      return {
        operational: viewerOperational,
        commercial: false, financial: false, costs: false,
        personalData: false, contacts: false, attachments: false,
        financialAttachments: false, customerNames: false,
        orderValues: false, canWrite: false, canConfigure: false,
        governance: false,
      };
    default:
      return { ...NONE };
  }
}

export function isInternalRole(role: string): role is MemberRole {
  return role === "owner" || role === "admin"
    || role === "member" || role === "viewer";
}

// ------------------------------------------------------------- máscara

/** Máscara de CPF/CNPJ (mesmo padrão de domain/customers). */
export function maskDocumentValue(
  value: unknown,
): string | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  // Já mascarado na origem (lista): máscara é idempotente.
  if (String(value).includes("*")) return String(value);
  const digits = String(value).replace(/\D/g, "");
  if (digits.length === 11) {
    return `***.***.${digits.slice(6, 9)}-**`;
  }
  if (digits.length === 14) {
    return `**.***.***/${digits.slice(8, 12)}-**`;
  }
  return "***";
}

// ------------------------------------------------- classificação de chaves
//
// A omissão é por nome de chave do shape (camelCase ou snake_case),
// profunda, porque os repositórios devolvem shapes aninhados
// (detalhe com itens/pagamentos/anexos/histórico). Chaves
// operacionais de quantidade (qty*, quantity, totalQty...) nunca
// são classificadas como valor: só nomes monetários conhecidos.

const norm = (key: string) => key.toLowerCase().replace(/_/g, "");

/** Documento sai mascarado, não omitido (tela mostra a máscara). */
const DOCUMENT_KEYS = new Set([
  "document", "documentformatted", "supplierdocument",
  "customerdocument",
]);

const PERSONAL_KEYS = new Set([
  "cpf", "cnpj", "stateregistration", "inscricaoestadual",
  "birthdate", "birthdayyear", "birthyear", "datanascimento",
  "pixkey", "pixkeytype", "pixreceivername", "pixdocument",
  "bankname", "bankcode", "bankagency", "bankaccount",
  "bankaccounttype", "accountnumber", "agencynumber",
  "storagepath",
]);

const CONTACT_KEYS = new Set([
  "phone", "whatsapp", "email", "telefone", "celular",
  "primarycontactphone", "primarycontactwhatsapp",
  "primarycontactemail", "primarycontactnormalized",
  "contactvalue", "contactnormalized", "phonesnapshot",
  "primarycontactname", "contactname", "whatsappurl",
  "normalizedvalue", "displayvalue",
  "addressstreet", "addressnumber", "addresscomplement",
  "addressdistrict", "addresszip", "zipcode", "street",
  "complement", "district", "reference",
  "deliveryaddresssnapshot", "addresssnapshot", "pickupaddress",
  "customeraddressid",
]);

const CUSTOMER_NAME_KEYS = new Set([
  "customername", "livecustomername", "recipientname",
]);

/** Valores da encomenda individual e preço de venda. */
const ORDER_VALUE_KEYS = new Set([
  "totalamount", "subtotalamount", "itemdiscountamount",
  "orderdiscountamount", "orderdiscountvalue", "deliveryfeeamount",
  "deliveryfee", "depositrequiredamount", "depositminamount",
  "defaultdeliveryfee", "paidamount", "grosspaidamount",
  "refundedamount", "reversedamount", "balanceamount",
  "creditamount", "refundpendingamount", "depositpendingamount",
  "openbalance", "unitprice", "grossamount", "discountamount",
  "netamount", "priceoverride", "currentprice", "saleprice",
  "price", "amount", "totalcents", "subtotalcents",
  "discountcents", "deliveryfeecents", "depositcents",
  "paidcents", "balancecents", "pricecents", "unitpricecents",
  "ordertotal", "depositrequiredpct",
  "discountlimitpct", "discountpct", "discountvalue",
  "minordervalue", "couponvalue", "discountamountcents",
  "unitcurrentprice", "unitpriceamount", "minorderamount",
  "freeshippingfrom", "maxdiscountamount", "minsubtotalamount",
]);

/** Agregados comerciais (faturamento/ticket/receita/histórico). */
const COMMERCIAL_KEYS = new Set([
  "totalspent", "totalpaid", "refundpending", "lifetimevalue",
  "averageticket", "ticketmedio", "ticketmediocents",
  "faturamento", "faturamentocents", "revenue", "revenuecents",
  "grossrevenue", "netrevenue", "totalrevenue", "salesrevenue",
  "valorconfirmado", "descontoconcedido",
]);

/** Caixa/títulos/lucro e valores financeiros agregados. */
const FINANCIAL_KEYS = new Set([
  "balance", "balancecents", "openingbalance",
  "openingbalancecents", "currentbalance", "closingbalance",
  "cashbalance", "saldoatual", "saldocaixa", "totalincents",
  "totaloutcents", "allocatedcents", "opencents",
  "advancecents", "advanceincents", "advanceoutcents",
  "receivableopencents", "payableopencents", "amountcents",
  "feeamount", "feecents", "externalreference",
  "inflowcents", "outflowcents", "netcashcents",
  "maxpayondeliveryamount",
  "projectedbalancecents", "forecastbalancecents",
]);

function isCostKey(n: string): boolean {
  if (n === "costincomplete" || n === "hasunpriceditems") {
    return false; // flag operacional, sem valor
  }
  // "customer"/"custom*" contém "custo" ao normalizar
  // (customerName, customization): não é custo.
  const m = n.replaceAll("customer", "").replace(/^custom/, "");
  return m.includes("cost") || m.includes("custo")
    || m.includes("margin") || m.includes("margem")
    || m.includes("markup") || m.includes("profit")
    || m.includes("lucro") || m.includes("cmv")
    || n === "losscents" || n === "perdascents"
    || n === "purchaseprice" || n === "lastpurchaseprice"
    || n === "minimumprice" || n === "minimumunitprice"
    || n === "suggestedprice" || n === "suggestedroundedprice"
    || n === "suggestedunitprice"
    || n === "suggestedroundedunitprice"
    || n === "targetprice"
    || n === "lossvalue" || n === "lossvaluecents"
    || n === "valuedloss" || n === "differencevalue"
    || n === "differencevaluecents" || n === "totalvalue" || n === "valueataverage"
    || n === "valueatrisk" || n === "ledgertotal" || n === "stockvalue"
    || n === "stockvaluecents" || n === "inventoryvalue"
    || n === "totalvaluecents"
    || n === "packageprice" || n === "linetotal"
    || n === "goodsamount" || n === "freightamount"
    || n === "allocatedfreight" || n === "allocateddiscount"
    || n === "estimatedamount" || n === "estimatedvalue"
    || n === "totalestimatedvalue" || n === "divergencevalue"
    || n === "suggestedtotal" || n === "minimumapplicableprice"
    || n === "suggestedbefore" || n === "suggestedafter"
    || n === "suggesteddiff" || n === "estimatedcents"
    || n === "estimatedamountcents" || n === "estimatedtaxcents"
    || n.startsWith("estimatedprofit")
    || n === "taxamount" || n === "taxpct"
    || n === "commissionpct" || n === "totaldeductionpct"
    || n.startsWith("paymentfee")
    || n === "commissionamount" || n === "fixedfee"
    || n === "deductionstotal" || n === "monthlyindirecttotal"
    || n.startsWith("indirect") || n.startsWith("labor")
    || n.includes("tariff") || n === "ratepct"
    || n === "monthlyamount" || n === "defaultlosspct"
    || n === "expectedmonthlyunits"
    || n === "expectedmonthlyhours";
}

function isFinancialKey(n: string): boolean {
  return FINANCIAL_KEYS.has(n)
    || n.startsWith("caixa") || n.startsWith("cashflow")
    || n.endsWith("lucrocents") || n.endsWith("profitcents");
}

function isCommercialKey(n: string): boolean {
  return COMMERCIAL_KEYS.has(n) || n.startsWith("faturamento")
    || n.startsWith("ticketmedio");
}

const ATTACHMENT_LIST_KEYS = new Set([
  "attachments", "customerattachments",
]);

/**
 * Aplica a matriz a um shape retornado: omite chaves sensíveis,
 * mascara documento, filtra anexos financeiros da lista e remove
 * contato/endereço/nome conforme as capacidades. Objetos não
 * planos (Date, Dec, Uint8Array de download) passam intactos.
 * Owner/admin (todas as capacidades) recebem o shape original.
 */
export function scrubShape<T>(caps: Capabilities, value: T): T {
  if (caps.financial && caps.costs && caps.commercial
    && caps.personalData && caps.contacts && caps.attachments
    && caps.financialAttachments && caps.customerNames
    && caps.orderValues) {
    return value;
  }
  return scrubValue(caps, value, new WeakSet()) as T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function scrubValue(
  caps: Capabilities, value: unknown, seen: WeakSet<object>,
  dictionaryCounts = false,
): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((item) => scrubValue(caps, item, seen));
  }
  if (!isPlainObject(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);

  // Objeto-pagamento: taxa e líquido derivam custo financeiro;
  // o valor do pagamento em si é operacional da encomenda.
  const keys = Object.keys(value);
  const isPayment = keys.includes("paidAt")
    && keys.includes("method") && keys.includes("amount");
  // Item de compra: preço unitário/total são custo de aquisição.
  const isCustomer = keys.includes("documentMasked")
    || (keys.includes("primaryContact") && keys.includes("personType"))
    || (keys.includes("contacts") && keys.includes("addresses")
      && keys.includes("history"));
  const isPurchaseItem = keys.includes("purchaseOrderId")
    || keys.includes("goodsReceiptId")
    || (keys.includes("supplierId") && keys.includes("unitPrice")
      && keys.includes("stockItemId"));
  // Pedido/recebimento de compra: totais são custo de aquisição.
  const isPurchaseDoc = keys.includes("supplierId")
    && keys.includes("supplierName")
    && (keys.includes("freightAmount")
      || keys.includes("expectedDeliveryDate")
      || keys.includes("receivedAt"));
  // Título/baixa financeira: valor é financeiro, não operacional.
  const isFinanceDoc = (keys.includes("accrualDate")
      && keys.includes("dueDate"))
    || (keys.includes("settledAt") && keys.includes("accountId"));

  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const n = norm(key);
    // Dicionário de contagens (pendencyCounts: tipo -> qtd): a
    // chave é um enum operacional, não um campo monetário.
    if (dictionaryCounts) { out[key] = scrubValue(caps, raw, seen); continue; }

    if (!caps.personalData && DOCUMENT_KEYS.has(n)) {
      out[key] = maskDocumentValue(raw);
      continue;
    }
    if (!caps.personalData && PERSONAL_KEYS.has(n)) continue;
    // Aniversário dia/mês é operacional (saudação); ano é pessoal.
    if (!caps.contacts
      && (n === "birthdaymonth" || n === "birthdayday")) continue;
    if (!caps.contacts && CONTACT_KEYS.has(n)) continue;
    if (!caps.contacts
      && (n === "contacts" || n === "addresses"
        || n === "messages")) continue;
    if (!caps.contacts
      && (n === "notes" || n === "internalnotes"
        || n === "preferences" || n === "dietaryrestrictions"
        || n === "legalname")) continue;
    if (!caps.customerNames && CUSTOMER_NAME_KEYS.has(n)) continue;
    if (!caps.customerNames && isCustomer
      && (n === "name" || n === "legalname")) continue;
    // Snapshot do cliente carrega nome/contato: sem contato, fora;
    // com contato (member), documento já vem mascarado nele.
    if (!caps.contacts && n === "customersnapshot") continue;
    if (!caps.orderValues && ORDER_VALUE_KEYS.has(n)) continue;
    if (!caps.commercial && isCommercialKey(n)) continue;
    if (!caps.financial && isFinancialKey(n)) continue;
    if (!caps.costs && isCostKey(n)) continue;
    if (!caps.costs && (n === "subtotal"
      || n === "sectionsubtotals" || n === "snapshots"
      || n === "recipecost" || n === "atminimum"
      || n === "atsuggested" || n === "atsuggestedrounded"
      || n === "simulated")) continue;
    if (!caps.financialAttachments
      && n === "proofattachmentid") continue;
    // Evento/resumo com id de anexo: sem anexo financeiro, o id do
    // comprovante não vaza (download já é negado); viewer, nenhum.
    if (n === "attachmentid"
      && (!caps.attachments
        || (!caps.financialAttachments
          && value.purpose !== "referencia"
          && value.purpose !== "outro"))) continue;
    if (isPayment && !caps.financial
      && (n === "feeamount" || n === "netamount"
        || n === "externalreference")) continue;
    if (isPurchaseItem && !caps.costs
      && (n === "unitprice" || n === "totalamount"
        || n === "totalcents" || n === "discountamount"
        || n === "amount")) continue;
    if (isPurchaseDoc && !caps.costs
      && ORDER_VALUE_KEYS.has(n)) continue;
    if (isFinanceDoc && !caps.financial
      && (n === "amount" || n === "amountcents")) continue;
    // Valor monetário formatado ("R$ ...") segue a mesma matriz
    // da chave-base (fixedFeeFormatted, fullCostFormatted...).
    if (n.endsWith("formatted")) {
      const base = n.slice(0, -"formatted".length);
      if ((!caps.costs && isCostKey(base))
        || (!caps.financial && isFinancialKey(base))
        || (!caps.commercial && isCommercialKey(base))
        || (!caps.orderValues && ORDER_VALUE_KEYS.has(base))
        || (/(price|total|cost|custo|amount|balance|saldo|margin|margem|profit|lucro|freight|discount|subtotal|value|valor|fee)/.test(base)
          && (!caps.orderValues
            || (!caps.costs && !caps.financial)))) {
        continue;
      }
    }

    if (ATTACHMENT_LIST_KEYS.has(n) && Array.isArray(raw)) {
      if (!caps.attachments) continue;
      out[key] = raw
        .filter((item) => {
          if (caps.financialAttachments) return true;
          const purpose = isPlainObject(item)
            ? item.purpose : undefined;
          return purpose !== "comprovante";
        })
        .map((item) => scrubValue(caps, item, seen));
      continue;
    }
    if (!caps.attachments && n === "downloadurl") continue;

    out[key] = scrubValue(caps, raw, seen,
      n.endsWith("counts") || n.endsWith("contagens"));
  }
  return out;
}
