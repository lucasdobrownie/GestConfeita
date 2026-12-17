import { randomUUID } from "node:crypto";
import type { Database } from "../lib/db/client";
import {
  listProductionDemands,
} from "../lib/repositories/production";
import {
  actionProductionOrder, actionProductionStep,
  createProductionOrders, getProductionOrder,
  listProductionOrders,
} from "../lib/repositories/production-orders";
import {
  parseOrThrow, productionDemandsQuerySchema,
  productionOrderActionSchema, productionOrderCreateSchema,
  productionOrdersQuerySchema, productionStepActionSchema,
} from "../lib/validation";

/**
 * Apoio aos testes das fases anteriores após o gate do `pronto`
 * (Fase 6, etapa 2): conclui de verdade a produção das demandas
 * da encomenda (cria ordem do restante não alocado, executa o
 * checklist e conclui com a quantidade boa alocada), para o teste
 * seguir exercitando o comportamento original dele (baixa no
 * pronto, entrega, pagamentos etc.) sem marco manual fingido.
 */
export async function completeProductionForSalesOrder(
  db: Database, ctx: { userId: string; companyId: string },
  salesOrderId: string, opts: { now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const demands = (await listProductionDemands(db, ctx,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId, pageSize: 100,
    }), { now })).items
    .filter((d) => d.qtyRemainingGood > 0);
  if (demands.length === 0) return demands;

  const openOrders = (await listProductionOrders(db, ctx,
    parseOrThrow(productionOrdersQuerySchema, {
      onlyOpen: true, pageSize: 100,
    }), { now })).items;
  const orderIds = new Set<string>();
  for (const order of openOrders) {
    const detail = await getProductionOrder(db, ctx, order.id, { now });
    if (detail.allocations.some((a) =>
      demands.some((d) => d.id === a.demandId)
      && ["planejada", "em_producao"].includes(a.status))) {
      orderIds.add(order.id);
    }
  }
  for (const demand of demands) {
    if (demand.qtyRemainingToAllocate > 0) {
      const created = await createProductionOrders(db, ctx,
        parseOrThrow(productionOrderCreateSchema, {
          idempotencyKey: `helper-${randomUUID()}`,
          allocations: [{ demandId: demand.id }],
        }), { now });
      for (const item of created.items) orderIds.add(item.item.id);
    }
  }
  for (const orderId of orderIds) {
    let detail = await getProductionOrder(db, ctx, orderId, { now });
    if (detail.item.status === "bloqueada") {
      detail = await actionProductionOrder(db, ctx, orderId,
        parseOrThrow(productionOrderActionSchema, {
          action: "desbloquear",
        }), { now }) as any;
    }
    if (["planejada", "aguardando_material", "pronta_para_iniciar",
      "pausada"].includes(detail.item.status)) {
      detail = await actionProductionOrder(db, ctx, orderId,
        parseOrThrow(productionOrderActionSchema, {
          action: detail.item.status === "pausada"
            ? "retomar" : "iniciar",
          acknowledgeShortage: true,
        }), { now }) as any;
    }
    for (const step of detail.steps) {
      if (["concluida", "ignorada"].includes(step.status)) continue;
      if (step.status === "bloqueada") {
        detail = await actionProductionStep(db, ctx, orderId, step.id,
          parseOrThrow(productionStepActionSchema, {
            action: "desbloquear",
          }), { now }) as any;
      }
      detail = await actionProductionStep(db, ctx, orderId, step.id,
        parseOrThrow(productionStepActionSchema, {
          action: "concluir", acknowledgeShortage: true,
        }), { now }) as any;
    }
    detail = await getProductionOrder(db, ctx, orderId, { now });
    if (detail.item.status === "concluida") continue;
    const surplusRemaining = Math.max(
      detail.item.surplusQty - detail.item.surplusQtyGood
      - Math.max(detail.item.qtyLost - detail.allocations.reduce(
        (sum, a) => sum + a.qtyLost, 0), 0), 0);
    await actionProductionOrder(db, ctx, orderId,
      parseOrThrow(productionOrderActionSchema, {
        action: "concluir", acknowledgeShortage: true,
        allocations: detail.allocations
          .filter((a) => ["planejada", "em_producao"]
            .includes(a.status))
          .map((a) => ({
            allocationId: a.id, qtyGood: a.qtyRemaining, qtyLost: 0,
          })),
        surplusQtyGood: surplusRemaining, surplusQtyLost: 0,
      }), { now });
  }
  return (await listProductionDemands(db, ctx,
    parseOrThrow(productionDemandsQuerySchema, {
      salesOrderId, pageSize: 100,
    }), { now })).items;
}
