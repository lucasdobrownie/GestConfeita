import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesOrderSchema,
} from "@/lib/validation";
import {
  createSalesOrder, listSalesOrders,
} from "@/lib/repositories/sales";
import {
  SALES_DOCUMENT_KINDS, SALES_STATUSES,
} from "@/lib/domain/sales";
import { PAYMENT_STATUSES } from "@/lib/domain/sales-payments";
export const dynamic = "force-dynamic";
// Orçamentos/encomendas (Fase 5, etapa 2): documento único; a empresa
// é resolvida no servidor e totais/preço são calculados lá.
export async function GET(req: Request) {
  try {
    const p = paging(req);
    const kind = p.params.get("kind") ?? undefined;
    const status = p.params.get("status") ?? undefined;
    const fulfillment = p.params.get("fulfillment") ?? undefined;
    if (kind && !(SALES_DOCUMENT_KINDS as readonly string[])
      .includes(kind)) {
      throw new ApiError(400, "filtro_invalido", "Tipo inválido.");
    }
    if (status && !(SALES_STATUSES as readonly string[])
      .includes(status)) {
      throw new ApiError(400, "filtro_invalido", "Status inválido.");
    }
    if (fulfillment && !["retirada", "entrega"].includes(fulfillment)) {
      throw new ApiError(400, "filtro_invalido",
        "Entrega/retirada inválido.");
    }
    const origin = p.params.get("origin") ?? undefined;
    if (origin && !["orcamento", "pedido_rapido", "duplicado", "migracao", "loja"].includes(origin)) {
      throw new ApiError(400, "filtro_invalido",
        "Origem inválida.");
    }
    const paymentStatus = p.params.get("paymentStatus") ?? undefined;
    if (paymentStatus
      && !(PAYMENT_STATUSES as readonly string[])
        .includes(paymentStatus)) {
      throw new ApiError(400, "filtro_invalido",
        "Status de pagamento inválido.");
    }
    return json(await listSalesOrders(getDb(), await requireCompanyContext(req), {
      q: p.q, page: p.page, pageSize: p.pageSize, kind, status,
      customerId: p.params.get("customerId") ?? undefined,
      fulfillment,
      scheduledFrom: p.params.get("scheduledFrom") ?? undefined,
      scheduledTo: p.params.get("scheduledTo") ?? undefined,
      overdueOnly: p.params.get("overdue") === "1",
      balanceOnly: p.params.get("balance") === "1",
      depositPendingOnly: p.params.get("depositPending") === "1",
      stockPendingOnly: p.params.get("stockPending") === "1",
      paymentStatus, origin,
    }));
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(salesOrderSchema, await body(req));
    return json(await createSalesOrder(getDb(), await requireCompanyContext(req), data), 201);
  } catch (e) { return handleError(e); }
}
