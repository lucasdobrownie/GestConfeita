"use client";
import {
  useCallback, useEffect, useMemo, useRef, useState,
} from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";

/**
 * Produção (Fase 6 completa): agenda do dia/calendário
 * mobile-first, ordens/fornadas, agrupamento confirmado de itens
 * realmente iguais, responsável/capacidade, checklist executável
 * e materiais da ordem (necessário/reservado/pendente/consumido).
 * Concluir baixa a parcela da reserva da encomenda e entra o
 * excedente/manual como produto acabado; lista de compras da
 * falta real gera rascunhos, nunca envia ao fornecedor. Perdas,
 * retrabalho, disposição de WIP, notificações internas e
 * relatórios operacionais fecham a fase. Ao abrir, dispara uma
 * vez a sincronização/backfill de demandas.
 */
const fmtQty = (v: number | null | undefined) => v === null
  || v === undefined
  ? "—"
  : Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 6 });
const fmtDay = (key: string | null) => {
  if (!key) return "sem data";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("pt-BR", {
    timeZone: "UTC", weekday: "short", day: "2-digit", month: "2-digit",
  });
};
const fmtDateTime = (iso: string | null) => iso
  ? new Date(iso).toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", hour: "2-digit",
    minute: "2-digit",
  })
  : "sem prazo";
const fmtMinutes = (v: number | null | undefined) => v === null
  || v === undefined ? "tempo desconhecido" : `${v} min est.`;
function shiftKey(key: string, days: number) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days))
    .toISOString().slice(0, 10);
}
const newKey = () => globalThis.crypto?.randomUUID?.()
  ?? `prod-${Date.now()}-${Math.random()}`;
const STATUS_OPTIONS = [
  ["", "Todos os status"], ["planejada", "Planejada"],
  ["aguardando_material", "Aguardando material"],
  ["pronta_para_iniciar", "Pronta para iniciar"],
  ["em_andamento", "Em andamento"], ["pausada", "Pausada"],
  ["bloqueada", "Bloqueada"],
] as const;

function CapacityBar({ load, capacity, pct }: any) {
  if (capacity === null || capacity === undefined) {
    return (
      <p className="text-xs opacity-75">
        Carga estimada: {load} min · capacidade não configurada
        (nenhum percentual inventado)
      </p>
    );
  }
  const width = Math.min(100, pct ?? 0);
  return (
    <div>
      <p className="text-xs opacity-75">
        Carga estimada: {load} de {capacity} min
        {pct !== null && pct !== undefined ? ` (${pct}%)` : ""}
        {load > capacity ? " · ACIMA DA CAPACIDADE" : ""}
      </p>
      <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#ead9c4]">
        <div
          className={`h-full ${load > capacity
            ? "bg-red-600" : "bg-[#c47b3a]"}`}
          style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

export default function Production() {
  const [agenda, setAgenda] = useState<any | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [view, setView] = useState<"dia" | "semana">("dia");
  const [statusFilter, setStatusFilter] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const syncedRef = useRef(false);

  const [detail, setDetail] = useState<any | null>(null);
  const [reason, setReason] = useState("");
  const [completion, setCompletion] = useState<
    Record<string, { good: string; lost: string }>>({});
  const [surplusGood, setSurplusGood] = useState("0");
  const [surplusLost, setSurplusLost] = useState("0");
  const [patchDate, setPatchDate] = useState("");
  const [patchAssignee, setPatchAssignee] = useState("");
  const [patchPriority, setPatchPriority] = useState("0");

  const [outputLot, setOutputLot] = useState("");
  const [outputExpiry, setOutputExpiry] = useState("");
  const [manualOptions, setManualOptions] = useState<any[]>([]);
  const [manualVariant, setManualVariant] = useState("");
  const [manualQty, setManualQty] = useState("10");
  const [manualDate, setManualDate] = useState("");
  const [manualAssignee, setManualAssignee] = useState("");
  const [manualIncrement, setManualIncrement] = useState("");
  const [shoppingLists, setShoppingLists] = useState<any[]>([]);
  const [shoppingDetail, setShoppingDetail] = useState<any | null>(null);
  const [shoppingFrom, setShoppingFrom] = useState("");
  const [shoppingTo, setShoppingTo] = useState("");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [splitInto, setSplitInto] = useState("1");
  const [createDate, setCreateDate] = useState("");
  const [createAssignee, setCreateAssignee] = useState("");
  const [increment, setIncrement] = useState("");
  const [destination, setDestination] = useState("");
  const [report, setReport] = useState<any | null>(null);
  const [reportFrom, setReportFrom] = useState("");
  const [reportTo, setReportTo] = useState("");
  const [incidentKind, setIncidentKind] = useState("perda_produto");
  const [incidentQty, setIncidentQty] = useState("");
  const [incidentAllocation, setIncidentAllocation] = useState("");
  const [incidentReason, setIncidentReason] = useState("");
  const [incidentNotes, setIncidentNotes] = useState("");
  const [incidentCreateOrder, setIncidentCreateOrder] = useState(false);
  const [incidentReworkMode, setIncidentReworkMode] = useState("corrigir");
  const [incidentDate, setIncidentDate] = useState("");
  const [incidentAssignee, setIncidentAssignee] = useState("");
  const [incidentBlock, setIncidentBlock] = useState(false);
  const [incidentExtraItem, setIncidentExtraItem] = useState("");
  const [incidentExtraQty, setIncidentExtraQty] = useState("");
  const [dispReason, setDispReason] = useState("");
  const [dispStock, setDispStock] = useState("0");
  const [dispLost, setDispLost] = useState("0");
  const [dispRework, setDispRework] = useState("0");
  const [dispOther, setDispOther] = useState("0");
  const [dispTarget, setDispTarget] = useState("");
  const [dispDate, setDispDate] = useState("");
  const [dispAssignee, setDispAssignee] = useState("");
  const [dispReworkMode, setDispReworkMode] = useState("corrigir");
  const [dispLot, setDispLot] = useState("");
  const [dispExpiry, setDispExpiry] = useState("");

  const load = useCallback(async () => {
    const params = new URLSearchParams({ view });
    if (date) params.set("date", date);
    if (statusFilter) params.set("status", statusFilter);
    if (assigneeFilter) params.set("assigneeUserId", assigneeFilter);
    const data = await api(`/api/production/agenda?${params}`);
    setAgenda(data);
    return data;
  }, [date, view, statusFilter, assigneeFilter]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const first = await load();
        // Backfill uma vez ao abrir: encomendas confirmadas antes
        // da Fase 6 ganham demanda sem duplicar. Viewer não dispara.
        if (!syncedRef.current && first.role !== "viewer") {
          syncedRef.current = true;
          const result = await api("/api/production/sync", {
            method: "POST", body: JSON.stringify({}),
          });
          if (!cancelled && (result.sync.created > 0
            || result.autoGroup?.created > 0)) {
            setMsg(
              `Sincronização: ${result.sync.created} demanda(s) `
              + `gerada(s)`
              + (result.autoGroup?.created
                ? `, ${result.autoGroup.created} ordem(ns) `
                  + "agrupada(s) automaticamente (configuração)"
                : "")
              + ".");
            await load();
          }
        }
      } catch (e: any) {
        if (!cancelled) setErr(e.message);
      }
    })();
    return () => { cancelled = true; };
  }, [load]);

  useEffect(() => {
    (async () => {
      try {
        const [options, lists, reports] = await Promise.all([
          api("/api/production/manual-options"),
          api("/api/production/shopping-lists?pageSize=10"),
          api("/api/production/reports"),
        ]);
        setManualOptions(options.items ?? []);
        setShoppingLists(lists.items ?? []);
        setReport(reports);
        setReportFrom(reports.period?.from ?? "");
        setReportTo(reports.period?.to ?? "");
      } catch { /* agenda mostra o erro principal */ }
    })();
  }, []);

  const canWrite = agenda
    && ["owner", "admin", "member"].includes(agenda.role);
  const isAdmin = agenda && ["owner", "admin"].includes(agenda.role);
  const members = agenda?.members ?? [];

  async function run(fn: () => Promise<any>, success?: string) {
    setErr(""); setBusy(true);
    try {
      const result = await fn();
      if (success) setMsg(success);
      await load();
      return result;
    } catch (e: any) {
      setErr(e.message);
      return null;
    } finally { setBusy(false); }
  }

  async function openDetail(orderId: string) {
    setErr("");
    try {
      const data = await api(`/api/production/orders/${orderId}`);
      setDetail(data);
      setReason("");
      setPatchDate(data.item.plannedDate ?? "");
      setPatchAssignee(data.item.assigneeUserId ?? "");
      setPatchPriority(String(data.item.manualPriorityAdjustment));
      const inputs: Record<string, { good: string; lost: string }> = {};
      for (const a of data.allocations) {
        inputs[a.id] = { good: String(a.qtyRemaining), lost: "0" };
      }
      setCompletion(inputs);
      const surplusRemaining = Math.max(
        data.item.surplusQty - data.item.surplusQtyGood, 0);
      setSurplusGood(String(surplusRemaining));
      setSurplusLost("0");
      document.getElementById("ordem-detalhe")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (e: any) { setErr(e.message); }
  }

  async function refreshDetail(orderId: string) {
    const data = await api(`/api/production/orders/${orderId}`);
    setDetail(data);
    const inputs: Record<string, { good: string; lost: string }> = {};
    for (const a of data.allocations) {
      inputs[a.id] = { good: String(a.qtyRemaining), lost: "0" };
    }
    setCompletion(inputs);
    setSurplusGood(String(Math.max(
      data.item.surplusQty - data.item.surplusQtyGood, 0)));
    setSurplusLost("0");
  }

  async function orderAction(orderId: string, action: string,
    extra: any = {}) {
    const known = detail?.item?.id === orderId
      ? detail.item
      : [...(agenda?.orders ?? []), ...(agenda?.overdueOrders ?? []),
        ...(agenda?.withoutDateOrders ?? []),
        ...(agenda?.upcomingOrders ?? [])]
        .find((o: any) => o.id === orderId);
    if (["iniciar", "concluir", "concluir_parcial"].includes(action)
      && known?.warnings?.includes("falta_estoque")
      && !window.confirm(
        "Há falta de material na reserva desta ordem. "
        + "Continuar registra a ciência da falta. Continuar?")) {
      return null;
    }
    const result = await run(async () => {
      const data = await api(
        `/api/production/orders/${orderId}/actions`, {
          method: "POST",
          body: JSON.stringify({
            action, idempotencyKey: newKey(),
            reason: reason || undefined,
            acknowledgeShortage: true, ...extra,
          }),
        });
      if (detail?.item?.id === orderId) await refreshDetail(orderId);
      return data;
    });
    return result;
  }

  async function stepAction(stepId: string, action: string,
    extra: any = {}) {
    if (!detail) return;
    if (["iniciar", "concluir"].includes(action)
      && detail.item.warnings?.includes("falta_estoque")
      && ["planejada", "aguardando_material", "pronta_para_iniciar"]
        .includes(detail.item.status)
      && !window.confirm(
        "Há falta de material na reserva desta ordem. "
        + "Continuar registra a ciência da falta. Continuar?")) {
      return;
    }
    await run(async () => {
      await api(
        `/api/production/orders/${detail.item.id}/steps/${stepId}`
        + "/actions", {
          method: "POST",
          body: JSON.stringify({
            action, idempotencyKey: newKey(),
            reason: reason || undefined,
            acknowledgeShortage: true, ...extra,
          }),
        });
      await refreshDetail(detail.item.id);
    });
  }

  async function createOrder(
    allocations: { demandId: string; qty?: number }[],
    plannedDate?: string | null,
  ) {
    const result = await run(async () => {
      const data = await api("/api/production/orders", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: newKey(),
          allocations,
          splitInto: Math.max(1, Number(splitInto) || 1),
          plannedDate: plannedDate !== undefined
            ? plannedDate : (createDate || undefined),
          assigneeUserId: createAssignee || undefined,
          batchIncrement: increment || undefined,
          surplusDestination: destination || undefined,
        }),
      });
      setSelected({});
      if (data.items?.[0]) await openDetail(data.items[0].item.id);
      return data;
    }, "Ordem de produção criada.");
    return result;
  }

  async function reloadShopping() {
    const lists = await api("/api/production/shopping-lists?pageSize=10");
    setShoppingLists(lists.items ?? []);
  }

  async function materialAction(path: string, body: any,
    success: string) {
    if (!detail) return;
    await run(async () => {
      await api(path, { method: "POST", body: JSON.stringify(body) });
      await refreshDetail(detail.item.id);
    }, success);
  }

  async function loadReports(from = reportFrom, to = reportTo) {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const data = await api(`/api/production/reports?${params}`);
    setReport(data);
    return data;
  }

  async function submitIncident() {
    if (!detail) return;
    if (!incidentReason.trim()) {
      setErr("Ocorrência exige motivo.");
      return;
    }
    const extra = incidentKind === "perda_material"
      && incidentExtraItem && Number(incidentExtraQty) > 0;
    await run(async () => {
      const data = await api(
        `/api/production/orders/${detail.item.id}/incidents`, {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: newKey(), kind: incidentKind,
            qty: incidentQty ? Number(incidentQty) : undefined,
            unitCode: incidentKind === "perda_material"
              ? (detail.materials?.items?.find(
                (i: any) => i.stockItemId === incidentExtraItem)
                ?.baseUnitCode ?? undefined)
              : detail.item.commercialUnit,
            allocationId: incidentAllocation || undefined,
            reason: incidentReason,
            notes: incidentNotes || undefined,
            createOrder: incidentCreateOrder,
            reworkMode: incidentKind === "retrabalho"
              ? incidentReworkMode : undefined,
            plannedDate: incidentDate || undefined,
            assigneeUserId: incidentAssignee || undefined,
            blockOrder: incidentBlock,
            consumeExtraMaterial: !!extra,
            extraMaterials: extra ? [{
              stockItemId: incidentExtraItem,
              qty: Number(incidentExtraQty),
            }] : undefined,
          }),
        });
      setIncidentReason(""); setIncidentNotes("");
      setIncidentQty(""); setIncidentCreateOrder(false);
      setIncidentBlock(false); setIncidentExtraQty("");
      await refreshDetail(detail.item.id);
      await loadReports().catch(() => null);
      return data;
    }, "Ocorrência registrada.");
  }

  async function submitDisposition() {
    if (!detail) return;
    if (!dispReason.trim()) {
      setErr("Disposição exige motivo.");
      return;
    }
    await run(async () => {
      const data = await api(
        `/api/production/orders/${detail.item.id}/disposition`, {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: newKey(), reason: dispReason,
            qtyToStock: Number(dispStock) || 0,
            qtyLost: Number(dispLost) || 0,
            qtyRework: Number(dispRework) || 0,
            qtyOtherDemand: Number(dispOther) || 0,
            targetDemandId: dispTarget || undefined,
            plannedDate: dispDate || undefined,
            assigneeUserId: dispAssignee || undefined,
            reworkMode: Number(dispRework) > 0
              ? dispReworkMode : undefined,
            outputLotCode: dispLot || undefined,
            outputExpiresAt: dispExpiry || undefined,
            expectedVersion: detail.item.version,
          }),
        });
      setDispReason(""); setDispStock("0"); setDispLost("0");
      setDispRework("0"); setDispOther("0"); setDispTarget("");
      await refreshDetail(detail.item.id);
      await loadReports().catch(() => null);
      return data;
    }, "Disposição registrada.");
  }

  const selectedAllocations = useMemo(
    () => Object.entries(selected).map(([demandId, qty]) => ({
      demandId, qty: qty === "" ? undefined : Number(qty),
    })), [selected]);

  function OrderCard({ order }: { order: any }) {
    return (
      <li className="min-w-0 rounded-3xl bg-white p-4 shadow-sm">
        <p className="flex flex-wrap justify-between gap-2 font-bold">
          <span>{order.label} · {order.name}</span>
          <span className={`rounded-full px-2 py-0.5 text-xs ${
            order.isOverdue
              ? "bg-red-100 text-red-900"
              : "bg-[#fff1de] text-[#7a4a21]"}`}>
            {order.statusLabel}{order.isOverdue ? " · ATRASADA" : ""}
          </span>
        </p>
        {["pendente", "parcial"].includes(order.dispositionStatus) && (
          <p className="mt-1 rounded-lg bg-red-100 px-2 py-1 text-xs font-bold text-red-900">
            Disposição de WIP {order.dispositionStatus} — owner/admin
            precisa destinar o produto/material consumido.
          </p>
        )}
        <p className="mt-1 text-sm opacity-80">
          {fmtQty(order.qtyPlanned)} {order.commercialUnit} planejado
          {order.surplusQty > 0
            ? ` (inclui excedente de ${fmtQty(order.surplusQty)}`
              + ` → ${order.surplusDestination === "estoque"
                ? "estoque" : "perda planejada"})`
            : ""}
          {order.plannedRecipeBatches !== null
            ? ` · ${fmtQty(order.plannedRecipeBatches)} lote(s) da ficha`
              + (order.exactRecipeBatches !== null
                && order.exactRecipeBatches
                  !== order.plannedRecipeBatches
                ? ` (exato: ${fmtQty(order.exactRecipeBatches)})`
                : "")
            : " · tarefa manual sem ficha"}
          {order.batchTotal > 1
            ? ` · fornada ${order.batchIndex}/${order.batchTotal}`
            : ""}
        </p>
        <p className="text-sm opacity-80">
          {fmtDay(order.plannedDate)}
          {order.plannedStartTime
            ? ` · ${order.plannedStartTime}` : ""}
          {" · prazo "}{fmtDateTime(order.dueAt)}
          {" · "}{order.salesOrderCount} encomenda(s)
          {" · responsável: "}{order.assigneeName ?? "sem responsável"}
          {" · "}{fmtMinutes(order.estimatedActiveMinutes)}
        </p>
        {order.customization && (
          <p className="text-sm font-medium">
            Personalização: {order.customization}
          </p>
        )}
        {order.stepCount > 0 && (
          <div className="mt-2">
            <p className="text-xs opacity-75">
              Checklist {order.stepDoneCount}/{order.stepCount}
              {order.requiredStepPendingCount > 0
                ? ` · ${order.requiredStepPendingCount} obrigatória(s) pendente(s)`
                : " · obrigatório completo"}
            </p>
            <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#ead9c4]">
              <div className="h-full bg-[#1f7a3d]"
                style={{
                  width: `${order.checklistProgressPct ?? 0}%`,
                }} />
            </div>
          </div>
        )}
        {order.warningLabels?.length > 0 && (
          <ul className="mt-2 grid gap-1 text-xs text-amber-900">
            {order.warningLabels.map((w: string) => (
              <li key={w} className="rounded-lg bg-amber-50 px-2 py-1">
                {w}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" disabled={busy}
            onClick={() => openDetail(order.id)}
            className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-bold text-white">
            Abrir ordem
          </button>
          {canWrite && ["planejada", "aguardando_material",
            "pronta_para_iniciar"].includes(order.status) && (
            <button type="button" disabled={busy}
              onClick={() => orderAction(order.id, "iniciar")}
              className="rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
              Iniciar
            </button>
          )}
          {canWrite && order.status === "em_andamento" && (
            <button type="button" disabled={busy}
              onClick={() => orderAction(order.id, "pausar")}
              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-bold">
              Pausar
            </button>
          )}
          {canWrite && order.status === "pausada" && (
            <button type="button" disabled={busy}
              onClick={() => orderAction(order.id, "retomar")}
              className="rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
              Retomar
            </button>
          )}
        </div>
      </li>
    );
  }

  function OrderSection({ title, items }: any) {
    if (!items?.length) return null;
    return (
      <section className="mt-6">
        <h2 className="text-lg font-bold">{title} ({items.length})</h2>
        <ul className="mt-2 grid gap-3 lg:grid-cols-2">
          {items.map((order: any) => (
            <OrderCard key={order.id} order={order} />
          ))}
        </ul>
      </section>
    );
  }

  const summary = agenda?.summary;

  return (
    <div className="mx-auto max-w-6xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · NÚCLEO OPERACIONAL
        </p>
        <h1 className="text-3xl font-bold">Produção</h1>
        <p className="text-sm opacity-70">
          Agenda de produção, fornadas e checklist no fuso da empresa
          {agenda ? ` (${agenda.timezone})` : ""}. Agrupamento só de
          itens realmente iguais; lote exato por padrão, excedente
          explícito. Concluir baixa a parcela da reserva da
          encomenda (o pronto baixa só o restante) e entra o
          excedente/produção manual como produto acabado.
        </p>
      </header>
      <ModuleNav active="production" />
      {msg && (
        <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900"
          role="status">{msg}</p>
      )}
      {err && (
        <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900"
          role="alert">{err}</p>
      )}
      {!agenda ? <p>Carregando…</p> : (<>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button"
            onClick={() => setDate(shiftKey(
              agenda.date, view === "semana" ? -7 : -1))}
            className="rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
            ← Anterior
          </button>
          <button type="button" onClick={() => setDate(null)}
            className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
            Hoje
          </button>
          <button type="button"
            onClick={() => setDate(shiftKey(
              agenda.date, view === "semana" ? 7 : 1))}
            className="rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
            Próximo →
          </button>
          <input type="date" aria-label="Data da agenda"
            className={inputCls} style={{ width: "auto" }}
            value={agenda.date}
            onChange={(e) => setDate(e.target.value || null)} />
          <div className="flex overflow-hidden rounded-full border border-[#e5d5c3] bg-white">
            {(["dia", "semana"] as const).map((v) => (
              <button key={v} type="button" onClick={() => setView(v)}
                className={`px-4 py-2 text-sm font-bold capitalize ${
                  view === v ? "bg-[#3b2416] text-white" : ""}`}>
                {v}
              </button>
            ))}
          </div>
          <select aria-label="Filtrar por status" className={inputCls}
            style={{ width: "auto" }} value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}>
            {STATUS_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          <select aria-label="Filtrar por responsável"
            className={inputCls} style={{ width: "auto" }}
            value={assigneeFilter}
            onChange={(e) => setAssigneeFilter(e.target.value)}>
            <option value="">Todos os responsáveis</option>
            {members.map((m: any) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName ?? m.userId}
              </option>
            ))}
          </select>
          {canWrite && (
            <button type="button" disabled={busy}
              onClick={() => run(async () => {
                const result = await api("/api/production/sync", {
                  method: "POST", body: JSON.stringify({}),
                });
                setMsg(
                  `Sincronização: ${result.sync.created} demanda(s) `
                  + `nova(s), ${result.sync.updated} atualizada(s).`);
              })}
              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold">
              Sincronizar demandas
            </button>
          )}
        </div>

        <section className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          {[
            ["Ordens no período", summary.ordersInRange],
            ["Atrasadas", summary.overdue],
            ["Sem responsável", summary.unassigned],
            ["Demandas sem ordem", summary.unallocatedDemands],
            ["Aguardando material", summary.awaitingMaterial],
            ["Bloqueadas", summary.blocked],
            ["Sem data", summary.withoutDate],
            ["Sugestões de agrupamento",
              summary.groupingSuggestions],
          ].map(([label, value]) => (
            <div key={label as string}
              className="rounded-3xl bg-[#fff8ef] p-4 shadow-sm">
              <p className="text-2xl font-bold">{value as number}</p>
              <p className="text-xs font-semibold opacity-70">
                {label as string}
              </p>
            </div>
          ))}
        </section>
        <section className="mt-3 rounded-3xl bg-white p-4 shadow-sm">
          <h2 className="font-bold">
            Capacidade de {fmtDay(agenda.date)} (estimativa)
          </h2>
          <CapacityBar load={summary.loadMinutes}
            capacity={summary.capacityMinutes}
            pct={summary.utilizationPct} />
          {summary.unknownLoadCount > 0 && (
            <p className="mt-1 text-xs opacity-75">
              {summary.unknownLoadCount} item(ns) sem tempo estimado
              conhecido — carga real pode ser maior.
            </p>
          )}
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {members.map((m: any) => (
              <li key={m.userId}
                className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
                <p className="font-bold">
                  {m.displayName ?? "Membro"} · {m.role}
                  {m.isActive === false ? " · inativo" : ""}
                </p>
                <p className="text-xs opacity-75">
                  {m.orderCount} ordem(ns) no dia
                  {m.dailyCapacityMinutes
                    ? ` · capacidade própria ${m.dailyCapacityMinutes} min`
                    : " · capacidade geral da empresa"}
                </p>
                <CapacityBar load={m.loadMinutes}
                  capacity={m.capacityMinutes}
                  pct={m.utilizationPct} />
              </li>
            ))}
          </ul>
        </section>

        {agenda.materialsSummary && (
          <section className="mt-3 rounded-3xl bg-white p-4 shadow-sm">
            <h2 className="font-bold">
              Materiais do recorte
              {agenda.materialsSummary.shortageItems > 0
                ? ` · ${agenda.materialsSummary.shortageItems} item(ns) em falta`
                : " · sem falta real"}
            </h2>
            <p className="text-xs opacity-75">
              Pendência não reservada das ordens do período e
              atrasadas, descontando disponível livre e compras em
              aberto utilizáveis uma única vez.
            </p>
            {agenda.materialsSummary.items.length === 0 ? (
              <p className="mt-2 text-sm opacity-80">
                Nenhum material pendente neste recorte.
              </p>
            ) : (
              <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                {agenda.materialsSummary.items.map((i: any) => (
                  <li key={i.stockItemId}
                    className="min-w-0 rounded-2xl bg-[#fff8ef] p-3 text-sm">
                    <p className="font-bold">{i.itemName}</p>
                    <p className="opacity-80">
                      Pendente {fmtQty(i.qtyPending)} {i.baseUnitCode}
                      {" · livre "}{fmtQty(i.qtyAvailableFree)}
                      {" · já pedido utilizável "}
                      {fmtQty(i.qtyOnOrderUsable)}
                      {i.qtyOnOrderUncertain > 0
                        ? ` · chegada incerta ${fmtQty(i.qtyOnOrderUncertain)}`
                        : ""}
                      {i.qtyShortage > 0
                        ? ` · FALTA ${fmtQty(i.qtyShortage)} ${i.baseUnitCode}`
                        : " · coberto"}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}


        {report && (
          <section className="mt-3 rounded-3xl bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <h2 className="font-bold">Relatório operacional</h2>
                <p className="text-xs opacity-75">
                  Hoje, atrasadas, bloqueadas, concluídas e perdas do
                  período. Sem valores financeiros nem indicadores
                  gerenciais.
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <label className="text-xs font-semibold">De
                  <input type="date" className={inputCls}
                    style={{ width: "auto" }} value={reportFrom}
                    onChange={(e) => setReportFrom(e.target.value)} />
                </label>
                <label className="text-xs font-semibold">Até
                  <input type="date" className={inputCls}
                    style={{ width: "auto" }} value={reportTo}
                    onChange={(e) => setReportTo(e.target.value)} />
                </label>
                <button type="button" disabled={busy}
                  onClick={() => run(async () => loadReports())}
                  className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-bold text-white">
                  Atualizar
                </button>
                {canWrite && (
                  <button type="button" disabled={busy}
                    onClick={() => run(async () => {
                      const data = await api(
                        "/api/production/notifications/sync", {
                          method: "POST", body: JSON.stringify({}),
                        });
                      await loadReports().catch(() => null);
                      return data;
                    }, "Notificações internas de produção sincronizadas.")}
                    className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-bold">
                    Sincronizar alertas
                  </button>
                )}
              </div>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
              {[
                ["Hoje", report.summary.todayOrders],
                ["Atrasadas", report.summary.overdueOrders],
                ["Bloqueadas", report.summary.blockedOrders],
                ["Aguardando material",
                  report.summary.awaitingMaterialOrders],
                ["Sem responsável", report.summary.unassignedOrders],
                ["Concluídas no período",
                  report.summary.completedOrders],
                ["Retrabalhos no período",
                  report.summary.reworkOrders],
                ["Disposição pendente",
                  report.summary.dispositionPendingOrders],
                ["Quantidade boa", fmtQty(report.summary.qtyGood)],
                ["Quantidade perdida", fmtQty(report.summary.qtyLost)],
                ["Perda %", report.summary.lossPct === null
                  ? "sem base" : `${report.summary.lossPct}%`],
                ["Ocorrências abertas",
                  report.summary.openIncidents],
              ].map(([label, value]) => (
                <div key={label as string}
                  className="rounded-2xl bg-[#fff8ef] p-3">
                  <p className="text-xl font-bold">{value as any}</p>
                  <p className="text-xs font-semibold opacity-70">
                    {label as string}
                  </p>
                </div>
              ))}
            </div>
            {Object.keys(report.notificationsByType ?? {}).length > 0 && (
              <p className="mt-3 text-sm">
                <strong>Alertas internos ativos:</strong>{" "}
                {Object.values(report.notificationsByType)
                  .map((n: any) => `${n.label}: ${n.total}`)
                  .join(" · ")}
              </p>
            )}
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              {[
                ["Hoje", report.today], ["Atrasadas", report.overdue],
                ["Bloqueadas", report.blocked],
                ["Concluídas", report.completed],
              ].map(([title, items]: any) => (
                <div key={title} className="min-w-0">
                  <h3 className="text-sm font-bold">
                    {title} ({items.length})
                  </h3>
                  {items.length === 0 ? (
                    <p className="text-xs opacity-70">Nenhuma.</p>
                  ) : (
                    <ul className="mt-1 grid gap-1">
                      {items.slice(0, 10).map((o: any) => (
                        <li key={o.id}>
                          <button type="button"
                            onClick={() => openDetail(o.id)}
                            className="w-full rounded-xl bg-[#fff8ef] px-3 py-2 text-left text-sm">
                            <strong>{o.label} · {o.name}</strong>
                            {" · "}{fmtDay(o.plannedDate)}
                            {" · "}{o.assigneeName ?? "sem responsável"}
                            {o.blockReason ? ` · ${o.blockReason}` : ""}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
            {report.losses?.length > 0 && (
              <div className="mt-3">
                <h3 className="text-sm font-bold">
                  Perdas, retrabalho e disposições recentes
                </h3>
                <ul className="mt-1 grid gap-1">
                  {report.losses.slice(0, 10).map((i: any) => (
                    <li key={i.id}
                      className="rounded-xl bg-[#fff8ef] px-3 py-2 text-sm">
                      <strong>{i.kindLabel}</strong>
                      {i.qty !== null && i.qty !== undefined
                        ? ` · ${fmtQty(i.qty)} ${i.unitCode ?? ""}` : ""}
                      {" · "}{i.productionOrderLabel ?? ""}
                      {" · "}{i.reason}
                      {i.generatedOrderLabel
                        ? ` · gerou ${i.generatedOrderLabel}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              <div>
                <h3 className="text-sm font-bold">Carga por responsável</h3>
                <ul className="mt-1 grid gap-1 text-sm">
                  {report.byAssignee.map((a: any) => (
                    <li key={a.assigneeUserId ?? "sem"}
                      className="rounded-xl bg-[#fff8ef] px-3 py-2">
                      {a.assigneeName ?? "Sem responsável"} ·{" "}
                      {a.openOrders} ordem(ns) aberta(s) ·{" "}
                      {a.loadMinutes} min estimados
                      {a.unknownLoadCount
                        ? ` · ${a.unknownLoadCount} sem tempo conhecido`
                        : ""}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="text-sm font-bold">Dias do período</h3>
                <ul className="mt-1 grid gap-1 text-sm">
                  {report.days.slice(-14).map((d: any) => (
                    <li key={d.date}
                      className="rounded-xl bg-[#fff8ef] px-3 py-2">
                      {fmtDay(d.date)} · {d.plannedOrders} planejada(s)
                      {" · "}{d.completedOrders} concluída(s)
                      {" · perda "}{fmtQty(d.qtyLost)}
                      {" · carga "}{d.loadMinutes} min
                      {d.capacityMinutes !== null
                        && d.capacityMinutes !== undefined
                        ? ` / ${d.capacityMinutes} min`
                        : " · capacidade não configurada"}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </section>
        )}

        {view === "semana" && (
          <section className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {agenda.days.map((day: any) => (
              <button key={day.date} type="button"
                onClick={() => { setDate(day.date); setView("dia"); }}
                className={`rounded-3xl p-4 text-left shadow-sm ${
                  day.isToday
                    ? "bg-[#fff1de] ring-2 ring-[#c47b3a]"
                    : "bg-[#fff8ef]"}`}>
                <p className="font-bold capitalize">
                  {fmtDay(day.date)}{day.isToday ? " · hoje" : ""}
                  {!day.isOpen ? " · fechado" : ""}
                </p>
                <p className="text-xs opacity-75">
                  {day.orderCount} ordem(ns) ·{" "}
                  {day.unallocatedDemandCount} demanda(s) sem ordem
                </p>
                <CapacityBar load={day.loadMinutes}
                  capacity={day.capacityMinutes}
                  pct={day.utilizationPct} />
              </button>
            ))}
          </section>
        )}

        <OrderSection
          title={view === "semana" ? "Ordens da semana" : "Ordens do dia"}
          items={agenda.orders} />
        <OrderSection title="Atrasadas" items={agenda.overdueOrders} />
        <OrderSection title="Sem data planejada"
          items={agenda.withoutDateOrders} />
        {view === "dia" && (
          <OrderSection title="Próximas" items={agenda.upcomingOrders} />
        )}
        {agenda.orders.length === 0
          && agenda.overdueOrders.length === 0
          && agenda.withoutDateOrders.length === 0 && (
          <p className="mt-6 rounded-3xl bg-[#fff8ef] p-4 text-sm">
            Nenhuma ordem aberta neste recorte. Demandas confirmadas
            sem ordem aparecem abaixo para planejar.
          </p>
        )}

        {detail && (
          <section id="ordem-detalhe"
            className="mt-8 rounded-3xl bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-xl font-bold">
                  {detail.item.label} · {detail.item.name}
                </h2>
                <p className="text-sm opacity-80">
                  {detail.item.statusLabel} ·{" "}
                  {fmtQty(detail.item.qtyPlanned)}{" "}
                  {detail.item.commercialUnit} planejado
                  {detail.item.surplusQty > 0
                    ? ` · excedente ${fmtQty(detail.item.surplusQty)}`
                      + ` → ${detail.item.surplusDestination}`
                    : ""}
                  {detail.item.plannedRecipeBatches !== null
                    ? ` · ${fmtQty(detail.item.plannedRecipeBatches)} lote(s)`
                    : " · tarefa manual"}
                  {" · "}{fmtDay(detail.item.plannedDate)}
                  {" · responsável: "}
                  {detail.item.assigneeName ?? "sem responsável"}
                </p>
                {detail.item.description && (
                  <p className="text-sm">{detail.item.description}</p>
                )}
                {detail.item.customization && (
                  <p className="text-sm font-semibold">
                    Personalização: {detail.item.customization}
                  </p>
                )}
                {detail.item.notes && (
                  <p className="text-sm opacity-80">
                    Obs.: {detail.item.notes}
                  </p>
                )}
                <p className="text-xs opacity-70">
                  Checklist: {detail.item.checklistSource}
                  {detail.item.checklistTemplateName
                    ? ` (${detail.item.checklistTemplateName})` : ""}
                  {detail.item.requireChecklist
                    ? " · obrigatório" : " · não exigido"}
                  {detail.item.startedAt
                    ? ` · início ${fmtDateTime(detail.item.startedAt)}`
                    : detail.item.startedUnknown
                      ? " · início desconhecido (backfill)" : ""}
                  {detail.item.durationSeconds !== null
                    ? ` · duração ${Math.round(
                      detail.item.durationSeconds / 60)} min`
                    : ""}
                </p>
              </div>
              <button type="button" onClick={() => setDetail(null)}
                className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-sm font-bold">
                Fechar
              </button>
            </div>

            <h3 className="mt-4 font-bold">Encomendas atendidas</h3>
            <ul className="mt-2 grid gap-2">
              {detail.allocations.map((a: any) => (
                <li key={a.id}
                  className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
                  <p className="font-bold">
                    {a.salesOrderLabel ?? "Encomenda"} ·{" "}
                    {a.customerName ?? "cliente"}
                  </p>
                  <p className="opacity-80">
                    Alocado {fmtQty(a.qtyAllocated)} · boa{" "}
                    {fmtQty(a.qtyCompletedGood)} · perdida{" "}
                    {fmtQty(a.qtyLost)} · restante{" "}
                    {fmtQty(a.qtyRemaining)} · {a.status}
                    {" · entrega "}{fmtDateTime(a.scheduledStartAt)}
                    {" · encomenda "}{a.salesOrderStatus}
                  </p>
                  {a.demand?.customization && (
                    <p>Personalização: {a.demand.customization}</p>
                  )}
                  {canWrite && a.demand?.status === "concluida"
                    && ["confirmado", "em_producao"]
                      .includes(a.salesOrderStatus) && (
                    <button type="button" disabled={busy}
                      onClick={() => run(async () => {
                        await api(
                          `/api/sales/orders/${a.salesOrderId}`
                          + "/transition", {
                            method: "POST",
                            body: JSON.stringify({
                              action: "pronto",
                              idempotencyKey: newKey(),
                            }),
                          });
                        await refreshDetail(detail.item.id);
                      }, "Encomenda marcada como pronta "
                        + "(restante reservado baixado, sem repetir).")}
                      className="mt-2 rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
                      Marcar encomenda pronta
                    </button>
                  )}
                  {canWrite
                    && ["planejada", "aguardando_material",
                      "pronta_para_iniciar"]
                      .includes(detail.item.status)
                    && a.status === "planejada" && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "desagrupar",
                        { allocationId: a.id })}
                      className="mt-2 ml-2 rounded-full border border-[#e5d5c3] bg-white px-3 py-1.5 text-xs font-bold">
                      Desagrupar esta alocação
                    </button>
                  )}
                </li>
              ))}
            </ul>

            {detail.recipe && (
              <div className="mt-4 rounded-2xl bg-[#fff8ef] p-3 text-sm">
                <p className="font-bold">
                  Ficha: {detail.recipe.name} · versão{" "}
                  {detail.recipe.versionNumber} · rende{" "}
                  {fmtQty(detail.recipe.yieldQty)}{" "}
                  {detail.recipe.yieldUnitCode}
                </p>
                {detail.recipe.instructions && (
                  <p className="mt-1 whitespace-pre-wrap">
                    {detail.recipe.instructions}
                  </p>
                )}
                <ul className="mt-2 grid gap-1">
                  {detail.recipe.sections.map((s: any) => (
                    <li key={s.id}>
                      <strong>{s.title || s.kind}</strong>
                      {s.instructions ? `: ${s.instructions}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <h3 className="mt-5 font-bold">
              Materiais da ordem
              {detail.item.kind === "manual_estoque"
                ? " (reserva própria)" : " (reserva da encomenda)"}
            </h3>
            {detail.materials?.warnings?.length > 0 && (
              <ul className="mt-2 grid gap-1 text-xs text-amber-900">
                {detail.materials.warnings.map((w: string) => (
                  <li key={w}
                    className="rounded-lg bg-amber-50 px-2 py-1">{w}</li>
                ))}
              </ul>
            )}
            {!detail.materials?.items?.length ? (
              <p className="mt-2 text-sm opacity-80">
                Sem material de ficha nesta ordem (tarefa manual sem
                ingredientes inventados).
              </p>
            ) : (
              <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                {detail.materials.items.map((i: any) => (
                  <li key={i.stockItemId}
                    className="min-w-0 rounded-2xl bg-[#fff8ef] p-3 text-sm">
                    <p className="font-bold">{i.itemName}</p>
                    <p className="opacity-85">
                      Necessário {fmtQty(i.qtyRequired)} {i.baseUnitCode}
                      {" · reservado "}{fmtQty(i.qtyReservedTotal)}
                      {i.qtyReservedOwn > 0
                        ? ` (própria ${fmtQty(i.qtyReservedOwn)})` : ""}
                      {" · pendente "}{fmtQty(i.qtyPending)}
                      {" · consumido "}{fmtQty(i.qtyConsumed)}
                      {i.qtyExtraConsumed > 0
                        ? ` (extra ${fmtQty(i.qtyExtraConsumed)})` : ""}
                    </p>
                    <p className="text-xs opacity-75">
                      Livre {fmtQty(i.qtyAvailableFree)}
                      {" · já pedido utilizável "}
                      {fmtQty(i.qtyOnOrderUsable)}
                      {i.qtyOnOrderUncertain > 0
                        ? ` · chegada incerta ${fmtQty(i.qtyOnOrderUncertain)}`
                        : ""}
                      {i.qtyShortage > 0
                        ? ` · falta indicativa ${fmtQty(i.qtyShortage)} ${i.baseUnitCode}`
                        : ""}
                      {!i.trackStock || !i.isActive
                        ? " · item sem controle/inativo" : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {canWrite && !["concluida", "cancelada"]
              .includes(detail.item.status)
              && detail.materials?.items?.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" disabled={busy}
                  onClick={() => materialAction(
                    `/api/production/orders/${detail.item.id}`
                    + "/materials/complete-reservation",
                    { idempotencyKey: newKey() },
                    "Reserva completada com o material disponível.")}
                  className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-bold">
                  Completar reserva
                </button>
                {isAdmin && (
                  <button type="button" disabled={busy}
                    onClick={() => {
                      if (!reason.trim()) {
                        setErr("Reserva parcial exige motivo no campo Motivo.");
                        return;
                      }
                      materialAction(
                        `/api/production/orders/${detail.item.id}`
                        + "/materials/complete-reservation",
                        { allowPartial: true, reason,
                          idempotencyKey: newKey() },
                        "Reserva parcial registrada.");
                    }}
                    className="rounded-full border border-amber-300 bg-amber-50 px-4 py-2 text-sm font-bold text-amber-900">
                    Reservar parcial (com motivo)
                  </button>
                )}
              </div>
            )}

            {detail.materialConsumptions?.length > 0 && (
              <>
                <h3 className="mt-5 font-bold">Consumo de material</h3>
                <ul className="mt-2 grid gap-2">
                  {detail.materialConsumptions.map((c: any) => (
                    <li key={c.id}
                      className="min-w-0 rounded-2xl border border-[#e5d5c3] p-3 text-sm">
                      <p className="font-semibold">
                        {c.itemName} · {fmtQty(c.qty)} {c.baseUnitCode}
                        {" · "}{{
                          planejado: "planejado",
                          extra_perda: "extra de perda",
                          retrabalho: "retrabalho",
                          ajuste_autorizado: "ajuste autorizado",
                          estorno: "estorno",
                        }[c.consumptionKind as string]
                          ?? c.consumptionKind}
                        {" · "}{{
                          reserva_encomenda: "reserva da encomenda",
                          reserva_producao: "reserva própria",
                          estoque_livre: "estoque livre",
                        }[c.source as string] ?? c.source}
                        {c.reversed ? " · ESTORNADO" : ""}
                      </p>
                      <p className="text-xs opacity-70">
                        {fmtDateTime(c.createdAt)}
                        {c.actorName ? ` · ${c.actorName}` : ""}
                        {c.reason ? ` · ${c.reason}` : ""}
                      </p>
                      {isAdmin && !c.reversed
                        && c.consumptionKind !== "estorno" && (
                        <button type="button" disabled={busy}
                          onClick={() => {
                            if (!reason.trim()) {
                              setErr("Estorno exige motivo no campo Motivo.");
                              return;
                            }
                            materialAction(
                              `/api/production/orders/${detail.item.id}`
                              + `/materials/consumptions/${c.id}/reverse`,
                              { idempotencyKey: newKey(), reason },
                              "Consumo estornado.");
                          }}
                          className="mt-2 rounded-full border border-red-200 px-3 py-1.5 text-xs font-bold text-red-800">
                          Estornar consumo (com motivo)
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}

            {detail.outputs?.length > 0 && (
              <>
                <h3 className="mt-5 font-bold">
                  Saídas e produto acabado
                  {detail.item.surplusStatusLabel
                    ? ` · ${detail.item.surplusStatusLabel}` : ""}
                </h3>
                <ul className="mt-2 grid gap-2">
                  {detail.outputs.map((o: any) => (
                    <li key={o.id}
                      className="min-w-0 rounded-2xl border border-[#e5d5c3] p-3 text-sm">
                      <p className="font-semibold">
                        {{
                          encomenda: "Para a encomenda",
                          estoque: "Para estoque",
                          perda: "Perda",
                          perda_planejada: "Perda planejada",
                          retrabalho: "Retrabalho",
                          outra_demanda: "Outra demanda",
                        }[o.destination as string] ?? o.destination}
                        {o.isSurplus ? " (excedente)" : ""}
                        {" · boa "}{fmtQty(o.qtyGood)}
                        {o.qtyLost > 0
                          ? ` · perdida ${fmtQty(o.qtyLost)}` : ""}
                        {" "}{o.commercialUnit}
                        {" · "}{{
                          registrada: "registrada",
                          pendente_estoque: "aguardando entrada",
                          em_estoque: "em estoque",
                          estornada: "estornada",
                        }[o.status as string] ?? o.status}
                      </p>
                      <p className="text-xs opacity-75">
                        {o.itemName ? `${o.itemName} · ` : ""}
                        {o.lotCode ? `lote ${o.lotCode} · ` : ""}
                        {o.expiresAt ? `validade ${o.expiresAt} · ` : ""}
                        {o.unitCostFormatted
                          ? `custo un. ${o.unitCostFormatted} · ` : ""}
                        {fmtDateTime(o.createdAt)}
                        {o.pendingReason ? ` · ${o.pendingReason}` : ""}
                        {o.reverseReason
                          ? ` · estorno: ${o.reverseReason}` : ""}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {canWrite && o.status === "pendente_estoque" && (
                          <button type="button" disabled={busy}
                            onClick={() => materialAction(
                              `/api/production/orders/${detail.item.id}`
                              + `/outputs/${o.id}/post-to-stock`,
                              { idempotencyKey: newKey(),
                                lotCode: outputLot || undefined,
                                expiresAt: outputExpiry || undefined },
                              "Entrada do produto acabado postada.")}
                            className="rounded-full bg-[#1f7a3d] px-3 py-1.5 text-xs font-bold text-white">
                            Postar entrada em estoque
                          </button>
                        )}
                        {isAdmin && o.status === "em_estoque" && (
                          <button type="button" disabled={busy}
                            onClick={() => {
                              if (!reason.trim()) {
                                setErr("Estorno exige motivo no campo Motivo.");
                                return;
                              }
                              materialAction(
                                `/api/production/orders/${detail.item.id}`
                                + `/outputs/${o.id}/reverse`,
                                { idempotencyKey: newKey(), reason },
                                "Saída estornada.");
                            }}
                            className="rounded-full border border-red-200 px-3 py-1.5 text-xs font-bold text-red-800">
                            Estornar saída (com motivo)
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}

            <h3 className="mt-5 font-bold">Checklist</h3>
            <ol className="mt-2 grid gap-2">
              {detail.steps.map((step: any, index: number) => (
                <li key={step.id}
                  className="rounded-2xl border border-[#e5d5c3] p-3 text-sm">
                  <p className="flex flex-wrap justify-between gap-2 font-bold">
                    <span>
                      {index + 1}. {step.title}
                      {step.isRequired ? " · obrigatória" : " · opcional"}
                    </span>
                    <span>{step.statusLabel}</span>
                  </p>
                  {step.instruction && (
                    <p className="mt-1 whitespace-pre-wrap opacity-85">
                      {step.instruction}
                    </p>
                  )}
                  <p className="text-xs opacity-70">
                    {step.stepKindLabel} · responsável:{" "}
                    {step.effectiveAssigneeName ?? "sem responsável"}
                    {step.startedAt
                      ? ` · início ${fmtDateTime(step.startedAt)}` : ""}
                    {step.completedAt
                      ? ` · fim ${fmtDateTime(step.completedAt)}` : ""}
                    {step.durationSeconds !== null
                      ? ` · ${Math.round(step.durationSeconds / 60)} min`
                      : ""}
                    {step.ignoreReason
                      ? ` · dispensa: ${step.ignoreReason}` : ""}
                    {step.blockReason
                      ? ` · bloqueio: ${step.blockReason}` : ""}
                  </p>
                  {canWrite && !["concluida", "ignorada"]
                    .includes(step.status) && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {["pendente", "pausada"].includes(step.status) && (
                        <button type="button" disabled={busy}
                          onClick={() => stepAction(step.id, "iniciar")}
                          className="rounded-full bg-[#1f7a3d] px-3 py-1.5 text-xs font-bold text-white">
                          {step.status === "pausada"
                            ? "Retomar" : "Iniciar"}
                        </button>
                      )}
                      {step.status === "em_andamento" && (
                        <button type="button" disabled={busy}
                          onClick={() => stepAction(step.id, "pausar")}
                          className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-xs font-bold">
                          Pausar
                        </button>
                      )}
                      {["pendente", "em_andamento", "pausada"]
                        .includes(step.status) && (
                        <button type="button" disabled={busy}
                          onClick={() => stepAction(step.id, "concluir")}
                          className="rounded-full bg-[#3b2416] px-3 py-1.5 text-xs font-bold text-white">
                          Concluir etapa
                        </button>
                      )}
                      {step.status !== "bloqueada" ? (
                        <button type="button" disabled={busy}
                          onClick={() => stepAction(step.id, "bloquear")}
                          className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-xs font-bold">
                          Bloquear
                        </button>
                      ) : (
                        <button type="button" disabled={busy}
                          onClick={() => stepAction(
                            step.id, "desbloquear")}
                          className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-xs font-bold">
                          Desbloquear
                        </button>
                      )}
                      {(!step.isRequired || isAdmin) && (
                        <button type="button" disabled={busy}
                          onClick={() => stepAction(step.id, "ignorar")}
                          className="rounded-full border border-red-200 px-3 py-1.5 text-xs font-bold text-red-800">
                          Ignorar (com motivo)
                        </button>
                      )}
                      <select aria-label="Responsável da etapa"
                        className={inputCls}
                        style={{ width: "auto", padding: "0.35rem 0.6rem" }}
                        value={step.assigneeUserId ?? ""}
                        onChange={(e) => stepAction(
                          step.id, "atribuir", {
                            assigneeUserId: e.target.value || null,
                          })}>
                        <option value="">Responsável da ordem</option>
                        {members.map((m: any) => (
                          <option key={m.userId} value={m.userId}>
                            {m.displayName ?? m.userId}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </li>
              ))}
            </ol>

            {canWrite && (
              <div className="mt-5 grid gap-4">
                <div>
                  <label className={labelCls} htmlFor="prod-reason">
                    Motivo (bloqueio, cancelamento, dispensa,
                    reagendamento de ordem iniciada)
                  </label>
                  <input id="prod-reason" className={inputCls}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="Registrado no histórico" />
                </div>
                <div className="flex flex-wrap gap-2">
                  {["planejada", "aguardando_material",
                    "pronta_para_iniciar"]
                    .includes(detail.item.status) && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "iniciar")}
                      className="rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
                      Iniciar ordem
                    </button>
                  )}
                  {detail.item.status === "em_andamento" && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "pausar")}
                      className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-bold">
                      Pausar ordem
                    </button>
                  )}
                  {detail.item.status === "pausada" && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "retomar")}
                      className="rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
                      Retomar ordem
                    </button>
                  )}
                  {detail.item.status !== "bloqueada"
                    && !["concluida", "cancelada"]
                      .includes(detail.item.status) && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "bloquear")}
                      className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-bold">
                      Bloquear
                    </button>
                  )}
                  {detail.item.status === "bloqueada" && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "desbloquear")}
                      className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-bold">
                      Desbloquear
                    </button>
                  )}
                  {!["concluida", "cancelada"]
                    .includes(detail.item.status) && (
                    <button type="button" disabled={busy}
                      onClick={() => orderAction(
                        detail.item.id, "cancelar")}
                      className="rounded-full border border-red-200 px-4 py-2 text-sm font-bold text-red-800">
                      Cancelar ordem (com motivo)
                    </button>
                  )}
                </div>

                <div className="grid gap-3 rounded-2xl bg-[#fff8ef] p-3 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>Data planejada</label>
                    <input type="date" className={inputCls}
                      value={patchDate}
                      onChange={(e) => setPatchDate(e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls}>Responsável</label>
                    <select className={inputCls} value={patchAssignee}
                      onChange={(e) => setPatchAssignee(e.target.value)}>
                      <option value="">Sem responsável</option>
                      {members.map((m: any) => (
                        <option key={m.userId} value={m.userId}>
                          {m.displayName ?? m.userId} ({m.role})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>
                      Ajuste de prioridade (-100 a 100)
                    </label>
                    <input type="number" className={inputCls}
                      value={patchPriority}
                      onChange={(e) => setPatchPriority(e.target.value)} />
                  </div>
                  <button type="button" disabled={busy}
                    onClick={() => run(async () => {
                      await api(
                        `/api/production/orders/${detail.item.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            plannedDate: patchDate || null,
                            assigneeUserId: patchAssignee || null,
                            manualPriorityAdjustment:
                              Number(patchPriority) || 0,
                            reason: reason || undefined,
                            expectedVersion: detail.item.version,
                          }),
                        });
                      await refreshDetail(detail.item.id);
                    }, "Ordem reagendada/atribuída.")}
                    className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-bold text-white sm:col-span-3">
                    Salvar data, responsável e prioridade
                  </button>
                </div>

                {["em_andamento", "pausada"]
                  .includes(detail.item.status) && (
                  <div className="rounded-2xl bg-[#fff8ef] p-3">
                    <h3 className="font-bold">
                      Concluir com quantidade boa/perdida
                    </h3>
                    <p className="text-xs opacity-75">
                      Concluir baixa a parcela correspondente da
                      reserva (parcial baixa a parcela; o restante
                      baixa na conclusão final/pronto, sem repetir).
                      Excedente para estoque e produção manual
                      entram como produto acabado; falta de material
                      exige ciência (e owner/admin, conforme a
                      configuração). Perda aqui é o contrato
                      mínimo; ocorrência/retrabalho são da etapa 4.
                    </p>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      <label className="text-sm">
                        Lote do produto acabado (se houver entrada)
                        <input className={inputCls} value={outputLot}
                          onChange={(e) => setOutputLot(e.target.value)}
                          placeholder="Vazio = lote da ordem" />
                      </label>
                      <label className="text-sm">
                        Validade do produto acabado
                        <input type="date" className={inputCls}
                          value={outputExpiry}
                          onChange={(e) =>
                            setOutputExpiry(e.target.value)} />
                      </label>
                    </div>
                    <div className="mt-2 grid gap-2">
                      {detail.allocations
                        .filter((a: any) => ["planejada", "em_producao"]
                          .includes(a.status))
                        .map((a: any) => (
                          <div key={a.id}
                            className="grid gap-2 sm:grid-cols-3">
                            <p className="text-sm font-semibold">
                              {a.salesOrderLabel} · restante{" "}
                              {fmtQty(a.qtyRemaining)}
                            </p>
                            <label className="text-sm">
                              Boa
                              <input type="number" min="0" step="any"
                                className={inputCls}
                                value={completion[a.id]?.good ?? "0"}
                                onChange={(e) => setCompletion({
                                  ...completion,
                                  [a.id]: {
                                    good: e.target.value,
                                    lost: completion[a.id]?.lost ?? "0",
                                  },
                                })} />
                            </label>
                            <label className="text-sm">
                              Perdida
                              <input type="number" min="0" step="any"
                                className={inputCls}
                                value={completion[a.id]?.lost ?? "0"}
                                onChange={(e) => setCompletion({
                                  ...completion,
                                  [a.id]: {
                                    good: completion[a.id]?.good ?? "0",
                                    lost: e.target.value,
                                  },
                                })} />
                            </label>
                          </div>
                        ))}
                      {detail.item.surplusQty > 0 && (
                        <div className="grid gap-2 sm:grid-cols-3">
                          <p className="text-sm font-semibold">
                            Excedente ({detail.item.surplusDestination})
                          </p>
                          <label className="text-sm">
                            Bom
                            <input type="number" min="0" step="any"
                              className={inputCls} value={surplusGood}
                              onChange={(e) =>
                                setSurplusGood(e.target.value)} />
                          </label>
                          <label className="text-sm">
                            Perdido
                            <input type="number" min="0" step="any"
                              className={inputCls} value={surplusLost}
                              onChange={(e) =>
                                setSurplusLost(e.target.value)} />
                          </label>
                        </div>
                      )}
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" disabled={busy}
                        onClick={() => orderAction(
                          detail.item.id, "concluir_parcial", {
                            allocations: detail.allocations
                              .filter((a: any) =>
                                ["planejada", "em_producao"]
                                  .includes(a.status))
                              .map((a: any) => ({
                                allocationId: a.id,
                                qtyGood: Number(
                                  completion[a.id]?.good) || 0,
                                qtyLost: Number(
                                  completion[a.id]?.lost) || 0,
                              })),
                            surplusQtyGood: Number(surplusGood) || 0,
                            surplusQtyLost: Number(surplusLost) || 0,
                            outputLotCode: outputLot || undefined,
                            outputExpiresAt: outputExpiry || undefined,
                          })}
                        className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-bold">
                        Conclusão parcial
                      </button>
                      <button type="button" disabled={busy}
                        onClick={() => orderAction(
                          detail.item.id, "concluir", {
                            allocations: detail.allocations
                              .filter((a: any) =>
                                ["planejada", "em_producao"]
                                  .includes(a.status))
                              .map((a: any) => ({
                                allocationId: a.id,
                                qtyGood: Number(
                                  completion[a.id]?.good) || 0,
                                qtyLost: Number(
                                  completion[a.id]?.lost) || 0,
                              })),
                            surplusQtyGood: Number(surplusGood) || 0,
                            surplusQtyLost: Number(surplusLost) || 0,
                            outputLotCode: outputLot || undefined,
                            outputExpiresAt: outputExpiry || undefined,
                          })}
                        className="rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
                        Concluir ordem
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}


            {(detail.parentOrder || detail.childOrders?.length > 0) && (
              <div className="mt-5 rounded-2xl bg-[#fff8ef] p-3 text-sm">
                <h3 className="font-bold">Ordens ligadas</h3>
                {detail.parentOrder && (
                  <button type="button"
                    onClick={() => openDetail(detail.parentOrder.id)}
                    className="mt-2 block w-full rounded-xl bg-white px-3 py-2 text-left font-semibold">
                    Ordem mãe: {detail.parentOrder.label} ·{" "}
                    {detail.parentOrder.name} ·{" "}
                    {detail.parentOrder.statusLabel}
                  </button>
                )}
                {detail.childOrders?.map((o: any) => (
                  <button key={o.id} type="button"
                    onClick={() => openDetail(o.id)}
                    className="mt-2 block w-full rounded-xl bg-white px-3 py-2 text-left font-semibold">
                    Filha/complementar: {o.label} · {o.name} ·{" "}
                    {o.statusLabel} · {fmtQty(o.qtyPlanned)}{" "}
                    {o.commercialUnit}
                  </button>
                ))}
              </div>
            )}

            {detail.disposition?.pending && (
              <div className="mt-5 rounded-3xl border border-red-200 bg-red-50 p-4">
                <h3 className="font-bold text-red-950">
                  Disposição de WIP pendente
                </h3>
                <p className="mt-1 text-sm text-red-950">
                  Total a dispor {fmtQty(detail.disposition.totalToDispose)}{" "}
                  {detail.item.commercialUnit} · boa já produzida{" "}
                  {fmtQty(detail.disposition.qtyGoodAlready)} · WIP{" "}
                  {fmtQty(detail.disposition.qtyWip)} · já disposto{" "}
                  {fmtQty(detail.disposition.alreadyDisposed)} · restante{" "}
                  <strong>
                    {fmtQty(detail.disposition.remainingToDispose)}
                  </strong>
                  {" · material consumido líquido "}
                  {fmtQty(detail.disposition.materialConsumedQty)}
                  {" (não volta automaticamente)."}
                </p>
                {!isAdmin ? (
                  <p className="mt-2 text-sm font-semibold">
                    Somente owner/admin registra a disposição.
                  </p>
                ) : (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    {[
                      ["Para estoque acabado", dispStock, setDispStock],
                      ["Perda/descarte", dispLost, setDispLost],
                      ["Retrabalho", dispRework, setDispRework],
                      ["Outra demanda", dispOther, setDispOther],
                    ].map(([label, value, setter]: any) => (
                      <label key={label} className="text-sm font-semibold">
                        {label}
                        <input type="number" min="0" step="any"
                          className={inputCls} value={value}
                          onChange={(e) => setter(e.target.value)} />
                      </label>
                    ))}
                    <label className="text-sm font-semibold">
                      Demanda destino (se outra demanda)
                      <select className={inputCls} value={dispTarget}
                        onChange={(e) => setDispTarget(e.target.value)}>
                        <option value="">Selecione…</option>
                        {agenda.unallocatedDemands.map((d: any) => (
                          <option key={d.id} value={d.id}>
                            {d.name} · {d.orderLabel} · restam{" "}
                            {fmtQty(d.qtyRemainingToAllocate)}{" "}
                            {d.commercialUnit}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-sm font-semibold">
                      Modo do retrabalho
                      <select className={inputCls} value={dispReworkMode}
                        onChange={(e) =>
                          setDispReworkMode(e.target.value)}>
                        <option value="corrigir">
                          Corrigir (manual, sem material inventado)
                        </option>
                        <option value="refazer">
                          Refazer (ficha e material rastreável)
                        </option>
                      </select>
                    </label>
                    <label className="text-sm font-semibold">
                      Data da ordem gerada
                      <input type="date" className={inputCls}
                        value={dispDate}
                        onChange={(e) => setDispDate(e.target.value)} />
                    </label>
                    <label className="text-sm font-semibold">
                      Responsável da ordem gerada
                      <select className={inputCls} value={dispAssignee}
                        onChange={(e) => setDispAssignee(e.target.value)}>
                        <option value="">Sem responsável</option>
                        {members.map((m: any) => (
                          <option key={m.userId} value={m.userId}>
                            {m.displayName ?? m.userId} ({m.role})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-sm font-semibold">
                      Lote (entrada em estoque)
                      <input className={inputCls} value={dispLot}
                        onChange={(e) => setDispLot(e.target.value)} />
                    </label>
                    <label className="text-sm font-semibold">
                      Validade (entrada em estoque)
                      <input type="date" className={inputCls}
                        value={dispExpiry}
                        onChange={(e) => setDispExpiry(e.target.value)} />
                    </label>
                    <label className="text-sm font-semibold sm:col-span-2">
                      Motivo da disposição
                      <input className={inputCls} value={dispReason}
                        onChange={(e) => setDispReason(e.target.value)}
                        placeholder="Ex.: aproveitar em estoque e descartar o restante" />
                    </label>
                    <button type="button" disabled={busy}
                      onClick={submitDisposition}
                      className="rounded-full bg-[#3b2416] px-5 py-3 text-sm font-bold text-white sm:col-span-2">
                      Registrar disposição
                    </button>
                  </div>
                )}
              </div>
            )}

            <h3 className="mt-5 font-bold">
              Ocorrências, perdas e retrabalho
            </h3>
            {detail.incidents?.length > 0 ? (
              <ul className="mt-2 grid gap-2">
                {detail.incidents.map((i: any) => (
                  <li key={i.id}
                    className="min-w-0 rounded-2xl border border-[#e5d5c3] p-3 text-sm">
                    <p className="font-bold">
                      {i.kindLabel} · {i.status}
                      {i.qty !== null && i.qty !== undefined
                        ? ` · ${fmtQty(i.qty)} ${i.unitCode ?? ""}` : ""}
                    </p>
                    <p>{i.reason}</p>
                    {i.notes && <p className="opacity-80">{i.notes}</p>}
                    <p className="text-xs opacity-70">
                      {fmtDateTime(i.createdAt)}
                      {i.actorName ? ` · ${i.actorName}` : ""}
                      {i.salesOrderLabel
                        ? ` · ${i.salesOrderLabel}` : ""}
                      {i.generatedOrderLabel
                        ? ` · gerou ${i.generatedOrderLabel}` : ""}
                      {i.dispositionLabel
                        ? ` · ${i.dispositionLabel}` : ""}
                      {i.resolutionReason
                        ? ` · resolução: ${i.resolutionReason}` : ""}
                    </p>
                    {(i.qtyToStock > 0 || i.qtyLost > 0
                      || i.qtyRework > 0 || i.qtyOtherDemand > 0) && (
                      <p className="text-xs opacity-80">
                        Estoque {fmtQty(i.qtyToStock)} · perda{" "}
                        {fmtQty(i.qtyLost)} · retrabalho{" "}
                        {fmtQty(i.qtyRework)} · outra demanda{" "}
                        {fmtQty(i.qtyOtherDemand)}
                      </p>
                    )}
                    {canWrite && i.status === "aberta" && (
                      <button type="button" disabled={busy}
                        onClick={() => {
                          if (!incidentReason.trim()) {
                            setErr("Resolução exige motivo no campo "
                              + "Motivo da ocorrência.");
                            return;
                          }
                          run(async () => {
                            await api(
                              `/api/production/incidents/${i.id}/resolve`,
                              {
                                method: "POST",
                                body: JSON.stringify({
                                  reason: incidentReason,
                                  expectedVersion: i.version,
                                }),
                              });
                            setIncidentReason("");
                            await refreshDetail(detail.item.id);
                            await loadReports().catch(() => null);
                          }, "Ocorrência resolvida.");
                        }}
                        className="mt-2 rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-xs font-bold">
                        Resolver com o motivo abaixo
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm opacity-80">
                Nenhuma ocorrência registrada nesta ordem.
              </p>
            )}
            {canWrite && (
              <div className="mt-3 grid gap-3 rounded-3xl bg-[#fff8ef] p-4 sm:grid-cols-2">
                <label className="text-sm font-semibold">Tipo
                  <select className={inputCls} value={incidentKind}
                    onChange={(e) => setIncidentKind(e.target.value)}>
                    <option value="perda_produto">Perda de produto</option>
                    <option value="retrabalho">Retrabalho</option>
                    <option value="perda_material">Perda de material</option>
                    <option value="falta_material">Falta de material</option>
                    <option value="equipamento">Equipamento</option>
                    <option value="atraso">Atraso</option>
                    <option value="outro">Outro</option>
                  </select>
                </label>
                <label className="text-sm font-semibold">
                  Quantidade
                  <input type="number" min="0" step="any"
                    className={inputCls} value={incidentQty}
                    onChange={(e) => setIncidentQty(e.target.value)} />
                </label>
                {detail.allocations.length > 1 && (
                  <label className="text-sm font-semibold sm:col-span-2">
                    Alocação/encomenda afetada
                    <select className={inputCls}
                      value={incidentAllocation}
                      onChange={(e) =>
                        setIncidentAllocation(e.target.value)}>
                      <option value="">Selecione…</option>
                      {detail.allocations.map((a: any) => (
                        <option key={a.id} value={a.id}>
                          {a.salesOrderLabel ?? "Sem encomenda"} ·{" "}
                          {a.customerName ?? ""} · alocado{" "}
                          {fmtQty(a.qtyAllocated)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {["perda_produto", "retrabalho"]
                  .includes(incidentKind) && (
                  <>
                    <label className="flex items-center gap-2 text-sm font-semibold">
                      <input type="checkbox"
                        checked={incidentCreateOrder}
                        onChange={(e) =>
                          setIncidentCreateOrder(e.target.checked)} />
                      {incidentKind === "retrabalho"
                        ? "Gerar ordem filha de retrabalho (owner/admin)"
                        : "Gerar fornada complementar"}
                    </label>
                    {incidentKind === "retrabalho" && (
                      <label className="text-sm font-semibold">
                        Modo do retrabalho
                        <select className={inputCls}
                          value={incidentReworkMode}
                          onChange={(e) =>
                            setIncidentReworkMode(e.target.value)}>
                          <option value="corrigir">
                            Corrigir (manual)
                          </option>
                          <option value="refazer">
                            Refazer (ficha/material)
                          </option>
                        </select>
                      </label>
                    )}
                    <label className="text-sm font-semibold">
                      Data da ordem gerada
                      <input type="date" className={inputCls}
                        value={incidentDate}
                        onChange={(e) =>
                          setIncidentDate(e.target.value)} />
                    </label>
                    <label className="text-sm font-semibold">
                      Responsável da ordem gerada
                      <select className={inputCls}
                        value={incidentAssignee}
                        onChange={(e) =>
                          setIncidentAssignee(e.target.value)}>
                        <option value="">Sem responsável</option>
                        {members.map((m: any) => (
                          <option key={m.userId} value={m.userId}>
                            {m.displayName ?? m.userId} ({m.role})
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                {incidentKind === "perda_material" && isAdmin && (
                  <>
                    <label className="text-sm font-semibold">
                      Material extra consumido (opcional)
                      <select className={inputCls}
                        value={incidentExtraItem}
                        onChange={(e) =>
                          setIncidentExtraItem(e.target.value)}>
                        <option value="">Só registrar ocorrência</option>
                        {detail.materials?.items?.map((i: any) => (
                          <option key={i.stockItemId}
                            value={i.stockItemId}>
                            {i.itemName} ({i.baseUnitCode})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-sm font-semibold">
                      Quantidade extra do estoque livre
                      <input type="number" min="0" step="any"
                        className={inputCls} value={incidentExtraQty}
                        onChange={(e) =>
                          setIncidentExtraQty(e.target.value)} />
                    </label>
                  </>
                )}
                <label className="flex items-center gap-2 text-sm font-semibold">
                  <input type="checkbox" checked={incidentBlock}
                    onChange={(e) => setIncidentBlock(e.target.checked)} />
                  Bloquear a ordem agora
                </label>
                <label className="text-sm font-semibold sm:col-span-2">
                  Motivo da ocorrência/resolução
                  <input className={inputCls} value={incidentReason}
                    onChange={(e) => setIncidentReason(e.target.value)}
                    placeholder="Obrigatório e fica no histórico" />
                </label>
                <label className="text-sm font-semibold sm:col-span-2">
                  Observações
                  <input className={inputCls} value={incidentNotes}
                    onChange={(e) => setIncidentNotes(e.target.value)} />
                </label>
                <button type="button" disabled={busy}
                  onClick={submitIncident}
                  className="rounded-full bg-[#3b2416] px-5 py-3 text-sm font-bold text-white sm:col-span-2">
                  Registrar ocorrência
                </button>
              </div>
            )}

            <h3 className="mt-5 font-bold">Histórico</h3>
            <ul className="mt-2 grid gap-1 text-sm">
              {detail.events.map((e: any) => (
                <li key={e.id} className="rounded-lg bg-[#fff8ef] px-3 py-2">
                  <strong>{e.eventType}</strong>
                  {e.fromStatus || e.toStatus
                    ? ` · ${e.fromStatus ?? "—"} → ${e.toStatus ?? "—"}`
                    : ""}
                  {" · "}{fmtDateTime(e.createdAt)}
                  {e.actorName ? ` · ${e.actorName}` : ""}
                  {e.reason ? ` · ${e.reason}` : ""}
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="mt-8">
          <h2 className="text-lg font-bold">
            Sugestões de agrupamento ({agenda.groupingSuggestions.length})
          </h2>
          <p className="text-sm opacity-75">
            Só itens realmente iguais (ficha/versão, variação, sabor,
            tamanho e unidade), sem personalização e na mesma data
            planejada. No padrão, agrupar é confirmado por você
            {agenda.settings.groupingMode === "automatico"
              ? " — esta empresa configurou agrupamento automático "
                + "na sincronização."
              : "."}
          </p>
          <ul className="mt-2 grid gap-3 lg:grid-cols-2">
            {agenda.groupingSuggestions.map((g: any) => (
              <li key={g.key} className="rounded-3xl bg-white p-4 shadow-sm">
                <p className="font-bold">
                  {g.name}
                  {g.variantName ? ` · ${g.variantName}` : ""}
                  {g.flavorName ? ` · ${g.flavorName}` : ""}
                </p>
                <p className="text-sm opacity-80">
                  {g.demandCount} demanda(s) de {g.salesOrderCount}{" "}
                  encomenda(s) · total{" "}
                  {fmtQty(g.qtyRemainingTotal)} {g.commercialUnit}
                  {" · "}{fmtDay(g.plannedDate)}
                  {" · "}{fmtMinutes(g.estimatedActiveMinutes)}
                </p>
                <ul className="mt-1 text-sm opacity-80">
                  {g.demands.map((d: any) => (
                    <li key={d.demandId}>
                      {d.orderLabel} · {d.customerName} ·{" "}
                      {fmtQty(d.qtyRemainingToAllocate)}
                    </li>
                  ))}
                </ul>
                {canWrite && (
                  <button type="button" disabled={busy}
                    onClick={() => createOrder(
                      g.demands.map((d: any) => ({
                        demandId: d.demandId,
                        qty: d.qtyRemainingToAllocate,
                      })), g.plannedDate)}
                    className="mt-3 rounded-full bg-[#3b2416] px-4 py-2 text-sm font-bold text-white">
                    Agrupar e criar ordem
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>

        <section className="mt-8">
          <h2 className="text-lg font-bold">
            Demandas sem ordem completa ({agenda.unallocatedDemands.length})
          </h2>
          <p className="text-sm opacity-75">
            Selecione uma ou mais demandas iguais para agrupar, ou uma
            só para ordem individual/manual. Personalizado não agrupa.
          </p>
          {canWrite && (
            <div className="mt-3 grid gap-3 rounded-3xl bg-white p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label className={labelCls}>Fornadas (divisão igual)</label>
                <input type="number" min="1" max="50" className={inputCls}
                  value={splitInto}
                  onChange={(e) => setSplitInto(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>
                  Data planejada (vazio = data da demanda)
                </label>
                <input type="date" className={inputCls} value={createDate}
                  onChange={(e) => setCreateDate(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Responsável</label>
                <select className={inputCls} value={createAssignee}
                  onChange={(e) => setCreateAssignee(e.target.value)}>
                  <option value="">Sem responsável</option>
                  {members.map((m: any) => (
                    <option key={m.userId} value={m.userId}>
                      {m.displayName ?? m.userId} ({m.role})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Incremento de lote</label>
                <select className={inputCls} value={increment}
                  onChange={(e) => setIncrement(e.target.value)}>
                  <option value="">
                    Configuração da empresa
                    ({agenda.settings.batchIncrement})
                  </option>
                  <option value="exato">Exato (sem arredondar)</option>
                  <option value="0.25">0,25 lote</option>
                  <option value="0.5">0,5 lote</option>
                  <option value="1">1 lote inteiro</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>Destino do excedente</label>
                <select className={inputCls} value={destination}
                  onChange={(e) => setDestination(e.target.value)}>
                  <option value="">
                    Configuração da empresa
                    ({agenda.settings.surplusDestination})
                  </option>
                  <option value="nao_gerar">Não gerar excedente</option>
                  <option value="estoque">
                    Estoque (entra na conclusão)
                  </option>
                  <option value="perda_planejada">
                    Perda planejada
                  </option>
                </select>
              </div>
              <div className="flex items-end">
                <button type="button" disabled={busy
                  || selectedAllocations.length === 0}
                  onClick={() => createOrder(selectedAllocations)}
                  className="w-full rounded-full bg-[#3b2416] px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50">
                  Criar ordem ({selectedAllocations.length} demanda(s))
                </button>
              </div>
            </div>
          )}
          <ul className="mt-3 grid gap-3 lg:grid-cols-2">
            {agenda.unallocatedDemands.map((d: any) => {
              const checked = d.id in selected;
              return (
                <li key={d.id}
                  className="min-w-0 rounded-3xl bg-white p-4 shadow-sm">
                  <p className="flex flex-wrap justify-between gap-2 font-bold">
                    <span>{d.name}</span>
                    <span className="text-xs opacity-70">
                      {d.orderLabel} · {d.status}
                    </span>
                  </p>
                  <p className="text-sm opacity-80">
                    Restam {fmtQty(d.qtyRemainingToAllocate)} de{" "}
                    {fmtQty(d.qtyRequired)} {d.commercialUnit}
                    {d.recipeBatches !== null
                      ? ` · ${fmtQty(d.recipeBatches)} lote(s) exatos`
                      : " · manual sem ficha"}
                    {" · "}{fmtDay(d.plannedDate)}
                    {" · prazo "}{fmtDateTime(d.dueAt)}
                    {" · "}{d.customerName ?? ""}
                  </p>
                  {d.customization && (
                    <p className="text-sm font-medium">
                      Personalização: {d.customization}
                    </p>
                  )}
                  {d.warningLabels?.length > 0 && (
                    <p className="mt-1 text-xs text-amber-900">
                      {d.warningLabels.join(" · ")}
                    </p>
                  )}
                  {canWrite && (
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <label className="flex items-center gap-2 text-sm font-semibold">
                        <input type="checkbox" checked={checked}
                          onChange={(e) => {
                            const next = { ...selected };
                            if (e.target.checked) {
                              next[d.id] = String(
                                d.qtyRemainingToAllocate);
                            } else delete next[d.id];
                            setSelected(next);
                          }} />
                        Selecionar
                      </label>
                      {checked && (
                        <label className="flex items-center gap-2 text-sm">
                          Qtd.
                          <input type="number" min="0" step="any"
                            className={inputCls}
                            style={{ width: "7rem" }}
                            value={selected[d.id]}
                            onChange={(e) => setSelected({
                              ...selected, [d.id]: e.target.value,
                            })} />
                        </label>
                      )}
                      <button type="button" disabled={busy}
                        onClick={() => createOrder(
                          [{ demandId: d.id }], d.plannedDate)}
                        className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-xs font-bold">
                        Criar ordem individual
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
        <section className="mt-8">
          <h2 className="text-lg font-bold">
            Produção manual para estoque
          </h2>
          <p className="text-sm opacity-75">
            Produz variação com ficha principal publicada para o
            estoque acabado: reserva própria dos insumos na criação
            e entrada do produto na conclusão. Variação sem controle
            de saldo ativo não entra (ative a política do item).
          </p>
          {canWrite && (
            <div className="mt-3 grid gap-3 rounded-3xl bg-white p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label className={labelCls}>Variação produzida</label>
                <select className={inputCls} value={manualVariant}
                  onChange={(e) => setManualVariant(e.target.value)}>
                  <option value="">Selecione…</option>
                  {manualOptions.map((o: any) => (
                    <option key={o.productVariantId}
                      value={o.productVariantId}
                      disabled={!o.eligible}>
                      {o.productName}
                      {o.variantName && o.variantName !== "Padrão"
                        ? ` · ${o.variantName}` : ""}
                      {o.flavorName ? ` · ${o.flavorName}` : ""}
                      {` · ficha ${o.recipeName} v${o.recipeVersionNumber}`}
                      {o.eligible ? "" : ` · ${o.ineligibleReason}`}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Quantidade</label>
                <input type="number" min="0" step="any"
                  className={inputCls} value={manualQty}
                  onChange={(e) => setManualQty(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>
                  Data planejada (vazio = hoje)
                </label>
                <input type="date" className={inputCls}
                  value={manualDate}
                  onChange={(e) => setManualDate(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Responsável</label>
                <select className={inputCls} value={manualAssignee}
                  onChange={(e) => setManualAssignee(e.target.value)}>
                  <option value="">Sem responsável</option>
                  {members.map((m: any) => (
                    <option key={m.userId} value={m.userId}>
                      {m.displayName ?? m.userId} ({m.role})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Incremento de lote</label>
                <select className={inputCls} value={manualIncrement}
                  onChange={(e) => setManualIncrement(e.target.value)}>
                  <option value="">
                    Configuração da empresa
                    ({agenda.settings.batchIncrement})
                  </option>
                  <option value="exato">Exato (sem arredondar)</option>
                  <option value="0.25">0,25 lote</option>
                  <option value="0.5">0,5 lote</option>
                  <option value="1">1 lote inteiro</option>
                </select>
              </div>
              <div className="flex items-end">
                <button type="button"
                  disabled={busy || !manualVariant
                    || !(Number(manualQty) > 0)}
                  onClick={() => run(async () => {
                    const data = await api(
                      "/api/production/manual-orders", {
                        method: "POST",
                        body: JSON.stringify({
                          idempotencyKey: newKey(),
                          productVariantId: manualVariant,
                          qty: Number(manualQty),
                          plannedDate: manualDate || undefined,
                          assigneeUserId: manualAssignee || undefined,
                          batchIncrement: manualIncrement || undefined,
                        }),
                      });
                    if (data.item) await openDetail(data.item.id);
                    return data;
                  }, "Produção manual criada com reserva própria.")}
                  className="w-full rounded-full bg-[#3b2416] px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50">
                  Criar produção para estoque
                </button>
              </div>
            </div>
          )}
          {manualOptions.length === 0 && (
            <p className="mt-2 text-sm opacity-75">
              Nenhuma variação produzida com ficha principal
              publicada encontrada.
            </p>
          )}
        </section>

        <section className="mt-8">
          <h2 className="text-lg font-bold">
            Lista de compras da produção
          </h2>
          <p className="text-sm opacity-75">
            Falta real das ordens abertas e demandas não alocadas do
            período: pendência não reservada menos disponível livre
            e compras em aberto utilizáveis, sem contar a reserva
            duas vezes. Converter gera rascunhos de compra por
            fornecedor — nada é enviado automaticamente.
          </p>
          {canWrite && (
            <div className="mt-3 grid gap-3 rounded-3xl bg-white p-4 shadow-sm sm:grid-cols-3">
              <div>
                <label className={labelCls}>Período inicial</label>
                <input type="date" className={inputCls}
                  value={shoppingFrom}
                  onChange={(e) => setShoppingFrom(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Período final</label>
                <input type="date" className={inputCls}
                  value={shoppingTo}
                  onChange={(e) => setShoppingTo(e.target.value)} />
              </div>
              <div className="flex items-end">
                <button type="button" disabled={busy}
                  onClick={() => run(async () => {
                    const data = await api(
                      "/api/production/shopping-lists", {
                        method: "POST",
                        body: JSON.stringify({
                          idempotencyKey: newKey(),
                          periodFrom: shoppingFrom || undefined,
                          periodTo: shoppingTo || undefined,
                        }),
                      });
                    setShoppingDetail(data);
                    await reloadShopping();
                    return data;
                  }, "Lista de compras gerada.")}
                  className="w-full rounded-full bg-[#3b2416] px-4 py-2.5 text-sm font-bold text-white">
                  Gerar lista do período
                </button>
              </div>
            </div>
          )}
          {shoppingLists.length > 0 && (
            <ul className="mt-3 grid gap-2 sm:grid-cols-2">
              {shoppingLists.map((l: any) => (
                <li key={l.id}
                  className="min-w-0 rounded-2xl bg-white p-3 text-sm shadow-sm">
                  <p className="font-bold">
                    Lista {l.id.slice(0, 8)} · {l.status}
                  </p>
                  <p className="opacity-80">
                    {l.periodFrom || l.periodTo
                      ? `${l.periodFrom ?? "…"} a ${l.periodTo ?? "…"} · `
                      : "todas as ordens abertas · "}
                    {l.shortageItems} item(ns) em falta · estimativa{" "}
                    {Number(l.estimatedTotal).toLocaleString("pt-BR", {
                      style: "currency", currency: "BRL",
                    })}
                  </p>
                  <button type="button" disabled={busy}
                    onClick={() => run(async () => {
                      setShoppingDetail(await api(
                        `/api/production/shopping-lists/${l.id}`));
                    })}
                    className="mt-2 rounded-full border border-[#e5d5c3] px-3 py-1.5 text-xs font-bold">
                    Abrir lista
                  </button>
                </li>
              ))}
            </ul>
          )}
          {shoppingDetail && (
            <div className="mt-3 rounded-3xl bg-white p-4 shadow-sm">
              <p className="font-bold">
                Lista {shoppingDetail.id.slice(0, 8)} ·{" "}
                {shoppingDetail.status}
                {shoppingDetail.summary?.withoutSupplier > 0
                  ? ` · ${shoppingDetail.summary.withoutSupplier} sem fornecedor preferido`
                  : ""}
              </p>
              <ul className="mt-2 grid gap-2">
                {shoppingDetail.items.map((i: any) => (
                  <li key={i.id}
                    className="min-w-0 rounded-2xl bg-[#fff8ef] p-3 text-sm">
                    <p className="font-bold">
                      {i.itemName}
                      {i.supplierName ? ` · ${i.supplierName}` : " · sem fornecedor"}
                    </p>
                    <p className="opacity-85">
                      Pendente não reservado{" "}
                      {fmtQty(i.qtyPendingUnreserved)} {i.baseUnitCode}
                      {" − livre "}{fmtQty(i.qtyAvailableFree)}
                      {" − já pedido utilizável "}
                      {fmtQty(i.qtyOnOrderUsable)}
                      {i.qtyOnOrderUncertain > 0
                        ? ` (chegada incerta ${fmtQty(i.qtyOnOrderUncertain)} não abate)`
                        : ""}
                      {" = falta "}{fmtQty(i.qtyShortage)}{" "}
                      {i.baseUnitCode}
                      {i.neededDate ? ` até ${i.neededDate}` : ""}
                    </p>
                    {i.purchaseQty !== null && (
                      <p className="text-xs opacity-75">
                        Comprar {fmtQty(i.purchaseQty)}{" "}
                        {i.purchaseUnitCode}
                        {i.packages !== null
                          ? ` (${fmtQty(i.packages)} embalagem(ns)`
                            + ` de ${fmtQty(i.packageQty)} ${i.packageUnitCode})`
                          : ""}
                        {i.estimatedAmountFormatted
                          ? ` · estimativa ${i.estimatedAmountFormatted}`
                          : ""}
                        {i.purchaseOrderId
                          ? " · rascunho de compra gerado" : ""}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
              {canWrite && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {shoppingDetail.status === "rascunho" && (
                    <button type="button" disabled={busy}
                      onClick={() => run(async () => {
                        setShoppingDetail(await api(
                          `/api/production/shopping-lists/${shoppingDetail.id}`,
                          { method: "PATCH",
                            body: JSON.stringify({
                              action: "revisar",
                              expectedVersion: shoppingDetail.version,
                            }) }));
                        await reloadShopping();
                      }, "Lista marcada como revisada.")}
                      className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-bold">
                      Marcar revisada
                    </button>
                  )}
                  {["rascunho", "revisada"]
                    .includes(shoppingDetail.status) && (
                    <>
                      <button type="button" disabled={busy}
                        onClick={() => run(async () => {
                          const data = await api(
                            `/api/production/shopping-lists/${shoppingDetail.id}/convert`,
                            { method: "POST",
                              body: JSON.stringify({
                                idempotencyKey: newKey(),
                              }) });
                          setShoppingDetail(data);
                          await reloadShopping();
                          setMsg(
                            `${data.purchaseOrders?.length ?? 0} rascunho(s) `
                            + "de compra gerado(s) — revise em Compras; "
                            + "nada foi enviado ao fornecedor.");
                        })}
                        className="rounded-full bg-[#1f7a3d] px-4 py-2 text-sm font-bold text-white">
                        Converter em rascunhos de compra
                      </button>
                      <button type="button" disabled={busy}
                        onClick={() => run(async () => {
                          setShoppingDetail(await api(
                            `/api/production/shopping-lists/${shoppingDetail.id}`,
                            { method: "PATCH",
                              body: JSON.stringify({
                                action: "descartar",
                                expectedVersion: shoppingDetail.version,
                              }) }));
                          await reloadShopping();
                        }, "Lista descartada.")}
                        className="rounded-full border border-red-200 px-4 py-2 text-sm font-bold text-red-800">
                        Descartar lista
                      </button>
                    </>
                  )}
                  {shoppingDetail.status === "convertida" && (
                    <button type="button" disabled={busy}
                      onClick={() => run(async () => {
                        const data = await api(
                          `/api/production/shopping-lists/${shoppingDetail.id}/convert`,
                          { method: "POST",
                            body: JSON.stringify({
                              idempotencyKey: newKey(),
                            }) });
                        setShoppingDetail(data);
                        setMsg(
                          "Conversão repetida: mesmos rascunhos, "
                          + "sem duplicar.");
                      })}
                      className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-bold">
                      Conferir rascunhos (sem duplicar)
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </>)}
    </div>
  );
}
