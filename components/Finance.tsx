"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";
import {
  InstallmentGroupsSection, RecurringSection,
  ReconciliationSection,
} from "@/components/FinanceSchedule";
import { FinanceReportsSection }
  from "@/components/FinanceReports";

/**
 * Financeiro (Fase 7, etapas 1–4): saldos derivados por conta,
 * vencendo hoje/atrasados/próximos, título/baixa manual,
 * transferência e cadastro de contas/categorias. Etapa 2:
 * encomendas, compras, estoque e produção entram espelhados por
 * integração idempotente. Etapa 3: parcelamento do saldo aberto
 * (inclusive título espelhado), recorrências com previsão variável
 * e conciliação de extrato OFX/CSV com confirmação humana.
 * Etapa 4: relatórios caixa × competência, resultado, margem por
 * encomenda/produto, CSV, fechamento/reabertura auditada, correção
 * por estorno no período aberto e migração antiga via staging.
 */

const brl = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? "—"
    : (cents / 100).toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const numOr = (v: any, fallback = 0) => {
  const n = Number(String(v ?? "").replace(/\./g, "").replace(",", "."));
  const plain = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(plain) ? plain
    : Number.isFinite(n) ? n : fallback;
};
const fmtDate = (d: string | null | undefined) =>
  !d ? "—" : d.split("-").reverse().join("/");
const fmtDateTime = (d: string | null | undefined) =>
  !d ? "—" : new Date(d).toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });
function newKey(prefix: string) {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `${prefix}-${crypto.randomUUID()}`
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
const ACCOUNT_KIND: Record<string, string> = {
  caixa: "Caixa", banco: "Banco", carteira: "Carteira digital",
  maquininha: "Maquininha a receber", outro: "Outro",
};
const CATEGORY_KIND: Record<string, string> = {
  receita: "Receita", custo: "Custo", despesa: "Despesa",
  adiantamento: "Adiantamento", ativo: "Ativo (estoque)",
};
const STATUS_LABEL: Record<string, string> = {
  aberto: "Aberto", parcial: "Parcial", baixado: "Baixado",
  cancelado: "Cancelado",
};
const INTEGRATION_LABEL: Record<string, string> = {
  encomenda_titulo: "Encomenda", encomenda_reembolso: "Reembolso de encomenda",
  compra_titulo: "Compra", compra_credito: "Crédito do fornecedor",
  taxa_pagamento: "Taxa de cartão", pagamento_encomenda: "Pagamento de encomenda",
  reembolso_encomenda: "Reembolso de encomenda",
  estorno_pagamento: "Estorno de pagamento", estorno_taxa: "Estorno de taxa",
};
const SOURCE_LABEL: Record<string, string> = {
  encomenda: "Encomendas", pagamento_encomenda: "Pagamentos de encomenda",
  compra: "Compras", estoque: "Estoque", producao: "Produção",
  backfill: "Backfill",
};
const METHOD_LABEL: Record<string, string> = {
  pix: "Pix", dinheiro: "Dinheiro", cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito", transferencia: "Transferência",
  boleto: "Boleto", outro: "Outro",
};

export default function Finance() {
  const [data, setData] = useState<any>(null);
  const [entries, setEntries] = useState<any[]>([]);
  const [transfers, setTransfers] = useState<any[]>([]);
  const [integrations, setIntegrations] = useState<any>(null);
  const [groups, setGroups] = useState<any[]>([]);
  const [rules, setRules] = useState<any[]>([]);
  const [reconciliation, setReconciliation] = useState<any>(null);
  const [reconAccountId, setReconAccountId] = useState("");
  const [tab, setTab] = useState<"geral" | "titulos" | "baixas"
    | "parcelamentos" | "recorrencias" | "conciliacao"
    | "relatorios" | "integracoes" | "cadastro">("geral");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [mode, setMode] = useState<string>("");
  const [form, setForm] = useState<any>({});
  const [allocSel, setAllocSel] = useState<Record<string, string>>({});
  const [actionTarget, setActionTarget] = useState<any>(null);

  const role = data?.role ?? "";
  const canWrite = ["owner", "admin", "member"].includes(role);
  const isAdmin = ["owner", "admin"].includes(role);
  const accounts = (data?.accounts ?? []).filter((a: any) => a.isActive);
  const categories = data?.categories ?? [];
  const openEntries = data?.openEntries ?? [];

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [overview, entryList, transferList, integrationStatus,
        groupList, ruleList, reconciliationState] =
        await Promise.all([
          api("/api/finance/overview"),
          api("/api/finance/entries?pageSize=100"),
          api("/api/finance/transfers?pageSize=30"),
          api("/api/finance/integrations"),
          api("/api/finance/installment-groups"),
          api("/api/finance/recurring-rules"),
          api("/api/finance/reconciliation"
            + (reconAccountId
              ? `?accountId=${reconAccountId}` : "")),
        ]);
      setData(overview);
      setEntries(entryList.items ?? []);
      setTransfers(transferList.items ?? []);
      setIntegrations(integrationStatus);
      setGroups(groupList.items ?? []);
      setRules(ruleList.items ?? []);
      setReconciliation(reconciliationState);
      setErr("");
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [reconAccountId]);
  useEffect(() => { load(); }, [load, reconAccountId]);

  async function submit(fn: () => Promise<any>, success: string) {
    setBusy(true); setErr(""); setMsg("");
    try {
      await fn();
      setMsg(success);
      setMode(""); setActionTarget(null); setAllocSel({});
      await load();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  const categoriesFor = (kinds: string[]) =>
    categories.filter((c: any) => c.isActive && kinds.includes(c.kind));

  function openEntryForm(kind: string) {
    const today = data?.today ?? new Date().toISOString().slice(0, 10);
    setForm({
      kind, description: "", categoryId: "", counterpartyName: "",
      accrualDate: today, dueDate: today, amount: "", notes: "",
      idempotencyKey: newKey("titulo"),
    });
    setMode("titulo");
  }
  function openSettlementForm(direction: string, entry?: any) {
    setForm({
      direction, accountId: accounts[0]?.id ?? "",
      amount: entry ? String(entry.openCents / 100).replace(".", ",") : "",
      method: "pix", description: entry?.description ?? "",
      categoryId: "", counterpartyName: entry
        ? (entry.customerName ?? entry.supplierName
          ?? entry.counterpartyName ?? "") : "",
      idempotencyKey: newKey("baixa"),
    });
    setAllocSel(entry
      ? { [entry.id]: String(entry.openCents / 100).replace(".", ",") }
      : {});
    setMode("baixa");
  }
  const allocEntries = useMemo(() => {
    const kind = form.direction === "entrada" ? "receber" : "pagar";
    return openEntries.filter((e: any) => e.kind === kind
      && !["encomenda_titulo", "encomenda_reembolso",
        "taxa_pagamento"].includes(e.integrationRole)
      && !(e.installmentGroupId && e.salesOrderId));
  }, [form.direction, openEntries]);
  const allocatedTotal = Object.values(allocSel)
    .reduce((a, v) => a + Math.round(numOr(v) * 100), 0);
  const settlementCents = Math.round(numOr(form.amount) * 100);

  const entryRow = (e: any, highlight?: string) => (
    <li key={e.id}
      className="rounded-2xl border border-[#e5d5c3] bg-white p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold leading-snug">{e.description}</p>
          <p className="text-sm text-[#7a5c44]">
            {e.kind === "receber" ? "A receber" : "A pagar"}
            {" · vence "}{fmtDate(e.dueDate)}
            {e.categoryName ? ` · ${e.categoryName}` : ""}
            {(e.customerName ?? e.supplierName ?? e.counterpartyName)
              ? ` · ${e.customerName ?? e.supplierName
                ?? e.counterpartyName}` : ""}
          </p>
          {e.integrationRole && (
            <p className="mt-1 inline-block rounded-full bg-[#f3e2cf] px-2.5 py-0.5 text-xs font-semibold text-[#7a4a21]">
              Integração · {INTEGRATION_LABEL[e.integrationRole]
                ?? e.integrationRole}
            </p>)}
          {e.installmentGroupId && (
            <p className="mt-1 ml-1 inline-block rounded-full bg-[#e6f4ea] px-2.5 py-0.5 text-xs font-semibold text-[#1e7a34]">
              Parcela {e.installmentNumber}
              {e.salesOrderId ? " · encomenda" : ""}
              {e.goodsReceiptId ? " · compra" : ""}
            </p>)}
          {e.isEstimate && (
            <p className="mt-1 ml-1 inline-block rounded-full bg-[#fff3cd] px-2.5 py-0.5 text-xs font-semibold text-[#7a5c00]">
              Previsão — confirme o valor real
            </p>)}
          {e.recurringRuleId && !e.isEstimate && (
            <p className="mt-1 ml-1 inline-block rounded-full bg-[#e8eef7] px-2.5 py-0.5 text-xs font-semibold text-[#31517a]">
              Recorrência
            </p>)}
          {highlight && (
            <p className="text-sm font-semibold text-[#b3261e]">
              {highlight}</p>)}
          {e.allocatedCents > 0 && e.status !== "baixado" && (
            <p className="text-sm text-[#7a5c44]">
              Baixado {brl(e.allocatedCents)} de {brl(e.amountCents)}
            </p>)}
        </div>
        <div className="text-right shrink-0">
          <p className={`font-bold ${e.kind === "receber"
            ? "text-[#1e7a34]" : "text-[#b3261e]"}`}>
            {brl(e.openCents > 0 ? e.openCents : e.amountCents)}</p>
          <p className="text-xs text-[#7a5c44]">
            {STATUS_LABEL[e.status] ?? e.status}</p>
        </div>
      </div>
      {e.integrationRole && e.integrationRole !== "compra_titulo"
        && e.integrationRole !== "compra_credito" && (
        <p className="mt-2 text-sm text-[#7a5c44]">
          Espelhado da origem: pagamento, correção e estorno acontecem
          na encomenda, não aqui.
        </p>)}
      {e.integrationRole === "compra_titulo" && (
        <p className="mt-2 text-sm text-[#7a5c44]">
          Título do recebimento contra estoque: baixe o pagamento ao
          fornecedor aqui; valor/categoria só mudam na compra.
        </p>)}
      {canWrite && e.openCents > 0 && e.status !== "cancelado" && (
        <div className="mt-2 flex flex-wrap gap-2">
          {!["encomenda_titulo", "encomenda_reembolso",
            "taxa_pagamento"].includes(e.integrationRole)
            && !(e.installmentGroupId && e.salesOrderId) && (
            <button type="button"
              className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-[#fff8ef]"
              onClick={() => openSettlementForm(
                e.kind === "receber" ? "entrada" : "saida", e)}>
              Baixar
            </button>)}
          {isAdmin && !e.installmentGroupId && !e.isEstimate
            && !["encomenda_reembolso", "taxa_pagamento",
              "compra_credito"].includes(e.integrationRole) && (
            <button type="button"
              className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold"
              onClick={() => {
                setActionTarget(e);
                setForm({
                  count: 3, intervalMonths: 1, reason: "",
                  firstDueDate: new Date(Date.now() + 30 * 86400000)
                    .toISOString().slice(0, 10),
                  idempotencyKey: newKey("parcelas"),
                });
                setMode("parcelar");
              }}>
              Parcelar saldo
            </button>)}
          {e.isEstimate && (
            <button type="button"
              className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold"
              onClick={() => {
                setActionTarget(e);
                setForm({
                  amount: String(e.openCents / 100).replace(".", ","),
                  dueDate: e.dueDate,
                });
                setMode("confirmar-previsao");
              }}>
              Confirmar previsão
            </button>)}
          {isAdmin && e.allocatedCents === 0 && !e.integrationRole && (
            <button type="button"
              className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold"
              onClick={() => {
                setActionTarget(e); setForm({ reason: "" });
                setMode("cancelar-titulo");
              }}>
              Cancelar título
            </button>)}
        </div>)}
    </li>
  );

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-5">
      <ModuleNav active="finance" />
      <h1 className="text-2xl font-bold">Financeiro</h1>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Contas a pagar e receber, baixas e saldos por conta.
        Encomendas, compras, perdas e CMV entram espelhados das
        origens; lançamento manual continua para o restante.
      </p>
      {msg && <p className="mt-3 rounded-xl bg-[#e6f4ea] p-3 text-sm font-medium">{msg}</p>}
      {err && <p className="mt-3 rounded-xl bg-[#fdecea] p-3 text-sm font-medium text-[#b3261e]">{err}</p>}
      {loading && <p className="mt-6">Carregando…</p>}
      {!loading && data && (
        <>
          <div className="mt-4 flex gap-2 overflow-x-auto pb-1">
            {([["geral", "Visão geral"], ["titulos", "Títulos"],
              ["baixas", "Baixas e transferências"],
              ["parcelamentos", "Parcelamentos"],
              ["recorrencias", "Recorrências"],
              ["conciliacao", "Conciliação"],
              ["relatorios", "Relatórios e fechamento"],
              ["integracoes", "Integrações"],
              ["cadastro", "Contas e categorias"]] as const).map(
              ([id, label]) => (
                <button key={id} type="button" onClick={() => setTab(id)}
                  className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${tab === id
                    ? "bg-[#c47b3a] text-white"
                    : "bg-white border border-[#e5d5c3]"}`}>
                  {label}
                </button>))}
          </div>

          {canWrite && mode === "" && (
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => openEntryForm("receber")}
                className="rounded-full bg-[#1e7a34] px-4 py-2.5 text-sm font-semibold text-white">
                + A receber
              </button>
              <button type="button" onClick={() => openEntryForm("pagar")}
                className="rounded-full bg-[#b3261e] px-4 py-2.5 text-sm font-semibold text-white">
                + A pagar
              </button>
              <button type="button"
                onClick={() => openSettlementForm("entrada")}
                className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2.5 text-sm font-semibold">
                Receber / adiantamento
              </button>
              <button type="button"
                onClick={() => openSettlementForm("saida")}
                className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2.5 text-sm font-semibold">
                Pagar / adiantamento
              </button>
              <button type="button" disabled={accounts.length < 2}
                onClick={() => {
                  setForm({
                    fromAccountId: accounts[0]?.id ?? "",
                    toAccountId: accounts[1]?.id ?? "",
                    amount: "", description: "",
                    idempotencyKey: newKey("transferencia"),
                  });
                  setMode("transferencia");
                }}
                className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2.5 text-sm font-semibold disabled:opacity-50">
                Transferir entre contas
              </button>
            </div>)}
          {!canWrite && (
            <p className="mt-3 rounded-xl bg-white border border-[#e5d5c3] p-3 text-sm">
              Seu papel é somente leitura no financeiro.
            </p>)}

          {mode === "titulo" && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                submit(() => api("/api/finance/entries", {
                  method: "POST",
                  body: JSON.stringify({
                    kind: form.kind, description: form.description,
                    categoryId: form.categoryId || null,
                    counterpartyName: form.counterpartyName || null,
                    accrualDate: form.accrualDate, dueDate: form.dueDate,
                    amount: numOr(form.amount), notes: form.notes || null,
                    idempotencyKey: form.idempotencyKey,
                  }),
                }), "Título lançado.");
              }}>
              <h2 className="font-bold">
                Novo título {form.kind === "receber" ? "a receber" : "a pagar"}
              </h2>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className={labelCls}>Descrição</label>
                  <input required className={inputCls} value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Valor (R$)</label>
                  <input required inputMode="decimal" className={inputCls}
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Categoria</label>
                  <select className={inputCls} value={form.categoryId}
                    onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                    <option value="">Sem categoria</option>
                    {categoriesFor(form.kind === "receber"
                      ? ["receita", "adiantamento"]
                      : ["custo", "despesa", "adiantamento", "ativo"])
                      .map((c: any) => (
                        <option key={c.id} value={c.id}>
                          {CATEGORY_KIND[c.kind]} · {c.name}
                        </option>))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>
                    {form.kind === "receber" ? "Cliente (nome)" : "Fornecedor (nome)"}
                  </label>
                  <input className={inputCls} value={form.counterpartyName}
                    onChange={(e) => setForm({ ...form, counterpartyName: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Vencimento</label>
                  <input required type="date" className={inputCls}
                    value={form.dueDate}
                    onChange={(e) => setForm({ ...form, dueDate: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Competência</label>
                  <input required type="date" className={inputCls}
                    value={form.accrualDate}
                    onChange={(e) => setForm({ ...form, accrualDate: e.target.value })} />
                </div>
              </div>
              <div className="mt-4 flex gap-2">
                <button disabled={busy}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
                  Lançar título
                </button>
                <button type="button" onClick={() => setMode("")}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {mode === "baixa" && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                const allocations = Object.entries(allocSel)
                  .filter(([, v]) => numOr(v) > 0)
                  .map(([entryId, v]) => ({
                    entryId, amount: numOr(v),
                  }));
                submit(() => api("/api/finance/settlements", {
                  method: "POST",
                  body: JSON.stringify({
                    accountId: form.accountId, direction: form.direction,
                    amount: numOr(form.amount), method: form.method,
                    description: form.description || null,
                    categoryId: form.categoryId || null,
                    counterpartyName: form.counterpartyName || null,
                    allocations, idempotencyKey: form.idempotencyKey,
                  }),
                }), "Baixa registrada.");
              }}>
              <h2 className="font-bold">
                {form.direction === "entrada"
                  ? "Recebimento" : "Pagamento"}
              </h2>
              {accounts.length === 0 && (
                <p className="mt-2 text-sm text-[#b3261e]">
                  Cadastre uma conta em “Contas e categorias” antes de
                  baixar (owner/admin).
                </p>)}
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>Conta</label>
                  <select required className={inputCls} value={form.accountId}
                    onChange={(e) => setForm({ ...form, accountId: e.target.value })}>
                    {accounts.map((a: any) => (
                      <option key={a.id} value={a.id}>
                        {a.name} · {brl(a.balanceCents)}
                      </option>))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Valor (R$)</label>
                  <input required inputMode="decimal" className={inputCls}
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Forma</label>
                  <select className={inputCls} value={form.method}
                    onChange={(e) => setForm({ ...form, method: e.target.value })}>
                    {Object.entries(METHOD_LABEL)
                      .filter(([k]) => k !== "transferencia")
                      .map(([k, v]) => (
                        <option key={k} value={k}>{v}</option>))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Categoria (se avulsa)</label>
                  <select className={inputCls} value={form.categoryId}
                    onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                    <option value="">Sem categoria</option>
                    {categoriesFor(form.direction === "entrada"
                      ? ["receita", "adiantamento", "ativo"]
                      : ["custo", "despesa", "adiantamento", "ativo"])
                      .map((c: any) => (
                        <option key={c.id} value={c.id}>
                          {CATEGORY_KIND[c.kind]} · {c.name}
                        </option>))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className={labelCls}>Descrição</label>
                  <input className={inputCls} value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
              </div>
              <h3 className="mt-4 font-semibold">
                Quitar títulos (opcional)
              </h3>
              {allocEntries.length === 0 && (
                <p className="text-sm text-[#7a5c44]">
                  Nenhum título aberto compatível: o valor inteiro fica
                  como adiantamento identificado.
                </p>)}
              <ul className="mt-2 grid gap-2">
                {allocEntries.map((e: any) => (
                  <li key={e.id}
                    className="flex items-center gap-3 rounded-xl border border-[#e5d5c3] p-3">
                    <input type="checkbox" className="h-5 w-5 shrink-0"
                      checked={e.id in allocSel}
                      onChange={(ev) => {
                        const next = { ...allocSel };
                        if (ev.target.checked) {
                          next[e.id] = String(e.openCents / 100)
                            .replace(".", ",");
                        } else delete next[e.id];
                        setAllocSel(next);
                      }} />
                    <div className="min-w-0 flex-1">
                      <p className="font-medium leading-snug">
                        {e.description}</p>
                      <p className="text-sm text-[#7a5c44]">
                        Aberto {brl(e.openCents)} · vence {fmtDate(e.dueDate)}
                      </p>
                    </div>
                    {e.id in allocSel && (
                      <input inputMode="decimal" aria-label="Valor alocado"
                        className="w-28 rounded-xl border border-[#e5d5c3] px-3 py-2"
                        value={allocSel[e.id]}
                        onChange={(ev) => setAllocSel({
                          ...allocSel, [e.id]: ev.target.value,
                        })} />)}
                  </li>))}
              </ul>
              <p className="mt-3 text-sm">
                Alocado <strong>{brl(allocatedTotal)}</strong>
                {settlementCents > allocatedTotal && (
                  <> · sobra <strong>
                    {brl(settlementCents - allocatedTotal)}</strong> como
                    adiantamento</>)}
                {allocatedTotal > settlementCents && (
                  <span className="font-semibold text-[#b3261e]">
                    {" "}· alocado maior que a baixa</span>)}
              </p>
              <div className="mt-4 flex gap-2">
                <button disabled={busy || accounts.length === 0
                  || allocatedTotal > settlementCents}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
                  Registrar baixa
                </button>
                <button type="button" onClick={() => setMode("")}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {mode === "transferencia" && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                submit(() => api("/api/finance/transfers", {
                  method: "POST",
                  body: JSON.stringify({
                    fromAccountId: form.fromAccountId,
                    toAccountId: form.toAccountId,
                    amount: numOr(form.amount),
                    description: form.description || null,
                    idempotencyKey: form.idempotencyKey,
                  }),
                }), "Transferência registrada (não é receita nem despesa).");
              }}>
              <h2 className="font-bold">Transferir entre contas</h2>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>De</label>
                  <select required className={inputCls}
                    value={form.fromAccountId}
                    onChange={(e) => setForm({ ...form, fromAccountId: e.target.value })}>
                    {accounts.map((a: any) => (
                      <option key={a.id} value={a.id}>
                        {a.name} · {brl(a.balanceCents)}
                      </option>))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Para</label>
                  <select required className={inputCls}
                    value={form.toAccountId}
                    onChange={(e) => setForm({ ...form, toAccountId: e.target.value })}>
                    {accounts.map((a: any) => (
                      <option key={a.id} value={a.id}>{a.name}</option>))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Valor (R$)</label>
                  <input required inputMode="decimal" className={inputCls}
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Descrição</label>
                  <input className={inputCls} value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
              </div>
              <div className="mt-4 flex gap-2">
                <button disabled={busy}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
                  Transferir
                </button>
                <button type="button" onClick={() => setMode("")}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {(mode === "cancelar-titulo" || mode === "estornar-baixa") && actionTarget && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                if (mode === "cancelar-titulo") {
                  submit(() => api(
                    `/api/finance/entries/${actionTarget.id}/cancel`, {
                      method: "POST",
                      body: JSON.stringify({ reason: form.reason }),
                    }), "Título cancelado com motivo registrado.");
                } else {
                  submit(() => api(
                    `/api/finance/settlements/${actionTarget.id}/reverse`, {
                      method: "POST",
                      body: JSON.stringify({
                        reason: form.reason,
                        idempotencyKey: form.idempotencyKey,
                      }),
                    }), "Baixa estornada; o histórico foi mantido.");
                }
              }}>
              <h2 className="font-bold">
                {mode === "cancelar-titulo"
                  ? "Cancelar título" : "Estornar baixa"}
              </h2>
              <p className="mt-1 text-sm text-[#7a5c44]">
                {actionTarget.description ?? "Lançamento"} ·{" "}
                {brl(actionTarget.amountCents)}. Nada é apagado: fica o
                registro com motivo.
              </p>
              <div className="mt-3">
                <label className={labelCls}>Motivo</label>
                <input required minLength={3} className={inputCls}
                  value={form.reason ?? ""}
                  onChange={(e) => setForm({ ...form, reason: e.target.value })} />
              </div>
              <div className="mt-4 flex gap-2">
                <button disabled={busy}
                  className="rounded-full bg-[#b3261e] px-5 py-2.5 font-semibold text-white disabled:opacity-50">
                  Confirmar
                </button>
                <button type="button"
                  onClick={() => { setMode(""); setActionTarget(null); }}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {mode === "alocar-adiantamento" && actionTarget && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                submit(() => api(
                  `/api/finance/settlements/${actionTarget.id}/allocate`, {
                    method: "POST",
                    body: JSON.stringify({
                      entryId: form.entryId,
                      amount: numOr(form.amount),
                    }),
                  }), "Adiantamento alocado ao título.");
              }}>
              <h2 className="font-bold">Usar adiantamento</h2>
              <p className="mt-1 text-sm text-[#7a5c44]">
                Disponível {brl(actionTarget.advanceCents)} de{" "}
                {actionTarget.customerName ?? actionTarget.supplierName
                  ?? actionTarget.counterpartyName
                  ?? actionTarget.description ?? "baixa anterior"}.
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>Título</label>
                  <select required className={inputCls} value={form.entryId}
                    onChange={(e) => setForm({ ...form, entryId: e.target.value })}>
                    <option value="">Escolha…</option>
                    {openEntries
                      .filter((e: any) => e.kind === (
                        actionTarget.direction === "entrada"
                          ? "receber" : "pagar")
                        && !["encomenda_titulo", "encomenda_reembolso",
                          "taxa_pagamento"].includes(e.integrationRole))
                      .map((e: any) => (
                        <option key={e.id} value={e.id}>
                          {e.description} · aberto {brl(e.openCents)}
                        </option>))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Valor (R$)</label>
                  <input required inputMode="decimal" className={inputCls}
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })} />
                </div>
              </div>
              <div className="mt-4 flex gap-2">
                <button disabled={busy}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
                  Alocar
                </button>
                <button type="button"
                  onClick={() => { setMode(""); setActionTarget(null); }}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {mode === "parcelar" && actionTarget && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                submit(() => api(
                  `/api/finance/entries/${actionTarget.id}/installments`,
                  {
                    method: "POST",
                    body: JSON.stringify({
                      count: Number(form.count),
                      firstDueDate: form.firstDueDate,
                      intervalMonths: Number(form.intervalMonths || 1),
                      reason: form.reason || undefined,
                      idempotencyKey: form.idempotencyKey,
                    }),
                  }),
                "Saldo aberto parcelado; o já baixado ficou no título.")
                  .then(() => setTab("parcelamentos"));
              }}>
              <h2 className="font-bold">Parcelar saldo aberto</h2>
              <p className="mt-1 text-sm text-[#7a5c44]">
                {actionTarget.description} · aberto{" "}
                {brl(actionTarget.openCents)}
                {actionTarget.allocatedCents > 0
                  && ` · já baixado ${brl(actionTarget.allocatedCents)} `
                    + "não parcela e fica no título de origem"}.
                Parcelas iguais, diferença de centavos na última.
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <div>
                  <label className={labelCls}>Parcelas</label>
                  <input required type="number" min={2} max={360}
                    className={inputCls} value={form.count}
                    onChange={(e) => setForm({ ...form, count: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Primeiro vencimento</label>
                  <input required type="date" className={inputCls}
                    value={form.firstDueDate}
                    onChange={(e) => setForm({ ...form, firstDueDate: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Intervalo (meses)</label>
                  <input required type="number" min={1} max={12}
                    className={inputCls} value={form.intervalMonths}
                    onChange={(e) => setForm({ ...form, intervalMonths: e.target.value })} />
                </div>
                <div className="sm:col-span-3">
                  <label className={labelCls}>Motivo (opcional)</label>
                  <input className={inputCls} value={form.reason ?? ""}
                    onChange={(e) => setForm({ ...form, reason: e.target.value })} />
                </div>
              </div>
              <p className="mt-3 text-sm">
                {Number(form.count) >= 2 && (
                  <>≈ {brl(Math.floor(actionTarget.openCents
                    / Number(form.count)))} por parcela</>)}
              </p>
              <div className="mt-4 flex gap-2">
                <button disabled={busy}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
                  Parcelar
                </button>
                <button type="button"
                  onClick={() => { setMode(""); setActionTarget(null); }}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {mode === "confirmar-previsao" && actionTarget && (
            <form className="mt-4 rounded-2xl border border-[#e5d5c3] bg-white p-4"
              onSubmit={(ev) => {
                ev.preventDefault();
                submit(() => api(
                  `/api/finance/entries/${actionTarget.id}`, {
                    method: "PUT",
                    body: JSON.stringify({
                      amount: numOr(form.amount),
                      dueDate: form.dueDate,
                      isEstimate: false,
                    }),
                  }), "Previsão confirmada com o valor real.");
              }}>
              <h2 className="font-bold">Confirmar previsão</h2>
              <p className="mt-1 text-sm text-[#7a5c44]">
                {actionTarget.description}: informe o valor real da
                conta. Confirmar não baixa o título.
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>Valor real (R$)</label>
                  <input required inputMode="decimal" className={inputCls}
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Vencimento</label>
                  <input required type="date" className={inputCls}
                    value={form.dueDate}
                    onChange={(e) => setForm({ ...form, dueDate: e.target.value })} />
                </div>
              </div>
              <div className="mt-4 flex gap-2">
                <button disabled={busy}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
                  Confirmar valor
                </button>
                <button type="button"
                  onClick={() => { setMode(""); setActionTarget(null); }}
                  className="rounded-full border border-[#e5d5c3] px-5 py-2.5 font-semibold">
                  Voltar
                </button>
              </div>
            </form>)}

          {tab === "geral" && mode === "" && (
            <>
              <section className="mt-4 grid gap-3 sm:grid-cols-3">
                <div className="rounded-2xl border border-[#e5d5c3] bg-white p-4">
                  <p className="text-sm text-[#7a5c44]">Saldo em contas</p>
                  <p className="text-2xl font-bold">
                    {brl(data.totals.balanceCents)}</p>
                </div>
                <div className="rounded-2xl border border-[#e5d5c3] bg-white p-4">
                  <p className="text-sm text-[#7a5c44]">A receber aberto</p>
                  <p className="text-2xl font-bold text-[#1e7a34]">
                    {brl(data.totals.receivableOpenCents)}</p>
                </div>
                <div className="rounded-2xl border border-[#e5d5c3] bg-white p-4">
                  <p className="text-sm text-[#7a5c44]">A pagar aberto</p>
                  <p className="text-2xl font-bold text-[#b3261e]">
                    {brl(data.totals.payableOpenCents)}</p>
                </div>
              </section>

              <h2 className="mt-6 font-bold">Contas</h2>
              {data.accounts.length === 0 ? (
                <p className="mt-2 rounded-2xl border border-[#e5d5c3] bg-white p-4 text-sm">
                  Nenhuma conta cadastrada ainda.
                  {isAdmin
                    ? " Cadastre caixa/banco em “Contas e categorias”."
                    : " Peça a um owner/admin para cadastrar."}
                </p>
              ) : (
                <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                  {data.accounts.map((a: any) => (
                    <li key={a.id}
                      className="rounded-2xl border border-[#e5d5c3] bg-white p-4">
                      <p className="font-semibold">{a.name}
                        {!a.isActive && (
                          <span className="text-sm text-[#7a5c44]">
                            {" "}(inativa)</span>)}</p>
                      <p className="text-sm text-[#7a5c44]">
                        {ACCOUNT_KIND[a.kind] ?? a.kind}
                        {a.isDefault ? " · padrão das integrações" : ""}
                        {a.isSystem ? " · conta de sistema" : ""}</p>
                      <p className="mt-1 text-xl font-bold">
                        {brl(a.balanceCents)}</p>
                    </li>))}
                </ul>)}

              {data.overdueEntries.length > 0 && (
                <>
                  <h2 className="mt-6 font-bold text-[#b3261e]">
                    Atrasados</h2>
                  <ul className="mt-2 grid gap-2">
                    {data.overdueEntries.map((e: any) =>
                      entryRow(e, "Vencido"))}
                  </ul>
                </>)}
              <h2 className="mt-6 font-bold">Vencendo hoje</h2>
              {data.dueTodayEntries.length === 0 ? (
                <p className="mt-2 text-sm text-[#7a5c44]">
                  Nada vence hoje.</p>
              ) : (
                <ul className="mt-2 grid gap-2">
                  {data.dueTodayEntries.map((e: any) => entryRow(e))}
                </ul>)}

              {(() => {
                const limit = new Date(`${data.today}T00:00:00Z`);
                limit.setUTCDate(limit.getUTCDate() + 7);
                const limitKey = limit.toISOString().slice(0, 10);
                const upcoming = openEntries.filter((e: any) =>
                  e.dueDate > data.today && e.dueDate <= limitKey);
                return upcoming.length > 0 && (
                  <>
                    <h2 className="mt-6 font-bold">
                      Próximos 7 dias</h2>
                    <ul className="mt-2 grid gap-2">
                      {upcoming.map((e: any) => entryRow(e))}
                    </ul>
                  </>);
              })()}

              {data.advances.length > 0 && (
                <>
                  <h2 className="mt-6 font-bold">Adiantamentos</h2>
                  <ul className="mt-2 grid gap-2">
                    {data.advances.map((s: any) => (
                      <li key={s.id}
                        className="rounded-2xl border border-[#e5d5c3] bg-white p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="font-semibold">
                              {s.customerName ?? s.supplierName
                                ?? s.counterpartyName
                                ?? s.description ?? "Adiantamento"}</p>
                            <p className="text-sm text-[#7a5c44]">
                              {s.direction === "entrada"
                                ? "Recebido" : "Pago"} em {s.accountName}
                              {" · "}{fmtDateTime(s.settledAt)}
                            </p>
                          </div>
                          <p className="font-bold">
                            {brl(s.advanceCents)}</p>
                        </div>
                        {s.integrationRole && (
                          <p className="text-sm text-[#7a5c44]">
                            Adiantamento espelhado da encomenda: aloca
                            pela integração na entrega.
                          </p>)}
                        {canWrite && !s.integrationRole && (
                          <button type="button"
                            className="mt-2 rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold"
                            onClick={() => {
                              setActionTarget(s);
                              setForm({
                                entryId: "",
                                amount: String(s.advanceCents / 100)
                                  .replace(".", ","),
                              });
                              setMode("alocar-adiantamento");
                            }}>
                            Usar em título
                          </button>)}
                      </li>))}
                  </ul>
                </>)}

              {data.forecast.buckets.length > 0 && (
                <>
                  <h2 className="mt-6 font-bold">
                    Previsto por vencimento</h2>
                  <p className="text-sm text-[#7a5c44]">
                    Projeção sobre o saldo atual; previsão não é dinheiro
                    em caixa.
                  </p>
                  <ul className="mt-2 grid gap-2">
                    {data.forecast.buckets.slice(0, 14).map((b: any) => (
                      <li key={b.date}
                        className="flex items-center justify-between rounded-2xl border border-[#e5d5c3] bg-white p-3 text-sm">
                        <span className="font-semibold">
                          {fmtDate(b.date)}</span>
                        <span>
                          <span className="text-[#1e7a34]">
                            +{brl(b.receivableCents)}</span>
                          {" · "}
                          <span className="text-[#b3261e]">
                            −{brl(b.payableCents)}</span>
                        </span>
                        <span className="font-bold">
                          {brl(b.projectedBalanceCents)}</span>
                      </li>))}
                  </ul>
                </>)}
            </>)}

          {tab === "titulos" && mode === "" && (
            <>
              <h2 className="mt-4 font-bold">Títulos</h2>
              {entries.length === 0 ? (
                <p className="mt-2 text-sm text-[#7a5c44]">
                  Nenhum título lançado ainda.</p>
              ) : (
                <ul className="mt-2 grid gap-2">
                  {entries.map((e: any) => entryRow(e,
                    e.openCents > 0 && e.dueDate < data.today
                      ? "Vencido" : undefined))}
                </ul>)}
            </>)}

          {tab === "baixas" && mode === "" && (
            <>
              <h2 className="mt-4 font-bold">Baixas recentes</h2>
              {data.recentSettlements.length === 0 ? (
                <p className="mt-2 text-sm text-[#7a5c44]">
                  Nenhuma baixa registrada ainda.</p>
              ) : (
                <ul className="mt-2 grid gap-2">
                  {data.recentSettlements.map((s: any) => (
                    <li key={s.id}
                      className="rounded-2xl border border-[#e5d5c3] bg-white p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold leading-snug">
                            {s.description
                              ?? (s.settlementKind === "transferencia"
                                ? "Transferência entre contas"
                                : s.direction === "entrada"
                                  ? "Recebimento" : "Pagamento")}
                            {s.settlementKind === "estorno" && (
                              <span className="text-[#b3261e]">
                                {" "}(estorno)</span>)}
                          </p>
                          <p className="text-sm text-[#7a5c44]">
                            {s.accountName} · {METHOD_LABEL[s.method]}
                            {" · "}{fmtDateTime(s.settledAt)}
                            {s.categoryName ? ` · ${s.categoryName}` : ""}
                            {(s.customerName ?? s.supplierName
                              ?? s.counterpartyName)
                              ? ` · ${s.customerName ?? s.supplierName
                                ?? s.counterpartyName}` : ""}
                          </p>
                          {s.integrationRole && (
                            <p className="mt-1 inline-block rounded-full bg-[#f3e2cf] px-2.5 py-0.5 text-xs font-semibold text-[#7a4a21]">
                              Integração · {INTEGRATION_LABEL[s.integrationRole]
                                ?? s.integrationRole} · corrija na origem
                            </p>)}
                          {s.advanceCents > 0 && (
                            <p className="text-sm">
                              Adiantamento disponível:{" "}
                              <strong>{brl(s.advanceCents)}</strong></p>)}
                          {s.reversedCents > 0 && (
                            <p className="text-sm text-[#7a5c44]">
                              Estornado {brl(s.reversedCents)}</p>)}
                        </div>
                        <p className={`shrink-0 font-bold ${s.direction === "entrada"
                          ? "text-[#1e7a34]" : "text-[#b3261e]"}`}>
                          {s.direction === "entrada" ? "+" : "−"}
                          {brl(s.amountCents)}
                        </p>
                      </div>
                      {isAdmin && s.settlementKind !== "estorno"
                        && !s.integrationRole
                        && (s.reversedCents ?? 0) < s.amountCents && (
                        <button type="button"
                          className="mt-2 rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold"
                          onClick={() => {
                            setActionTarget(s);
                            setForm({
                              reason: "",
                              idempotencyKey: newKey("estorno"),
                            });
                            setMode("estornar-baixa");
                          }}>
                          Estornar
                        </button>)}
                    </li>))}
                </ul>)}
              {transfers.length > 0 && (
                <>
                  <h2 className="mt-6 font-bold">Transferências</h2>
                  <ul className="mt-2 grid gap-2">
                    {transfers.map((t: any) => (
                      <li key={t.id}
                        className="flex items-center justify-between rounded-2xl border border-[#e5d5c3] bg-white p-3 text-sm">
                        <span>
                          <strong>{t.fromAccountName}</strong>
                          {" → "}<strong>{t.toAccountName}</strong>
                          <span className="block text-[#7a5c44]">
                            {fmtDateTime(t.transferredAt)}
                            {t.description ? ` · ${t.description}` : ""}
                          </span>
                        </span>
                        <strong>{brl(t.amountCents)}</strong>
                      </li>))}
                  </ul>
                </>)}
            </>)}

          {tab === "parcelamentos" && mode === "" && (
            <InstallmentGroupsSection groups={groups}
              isAdmin={isAdmin} busy={busy} submit={submit} />
          )}

          {tab === "recorrencias" && mode === "" && (
            <RecurringSection rules={rules} categories={categories}
              isAdmin={isAdmin} canWrite={canWrite} busy={busy}
              submit={submit} today={data.today} />
          )}

          {tab === "conciliacao" && mode === "" && (
            <ReconciliationSection
              reconciliation={reconciliation} accounts={accounts}
              categories={categories} canWrite={canWrite} busy={busy}
              submit={submit} reconAccountId={reconAccountId}
              setReconAccountId={setReconAccountId} />
          )}

          {tab === "relatorios" && mode === "" && (
            <FinanceReportsSection role={role} busy={busy}
              submit={submit} />
          )}

          {tab === "integracoes" && mode === "" && integrations && (
            <Integrations data={integrations} isAdmin={isAdmin}
              busy={busy} submit={submit} />
          )}

          {tab === "cadastro" && mode === "" && (
            <Cadastro
              data={data} isAdmin={isAdmin} busy={busy}
              submit={submit} categories={categories} />
          )}
        </>
      )}
    </main>
  );
}

function Cadastro({ data, isAdmin, busy, submit, categories }: any) {
  const [accountForm, setAccountForm] = useState<any>({
    name: "", kind: "caixa", openingBalance: "0",
    openingDate: data?.today ?? "", isDefault: false,
  });
  const [categoryForm, setCategoryForm] = useState<any>({
    name: "", kind: "despesa", parentId: "",
  });
  const byId = new Map(categories.map((c: any) => [c.id, c]));
  const depthOf = (c: any): number => {
    let depth = 0; let cur = c;
    while (cur?.parentId && depth < 10) {
      depth++; cur = byId.get(cur.parentId);
    }
    return depth;
  };
  return (
    <>
      <h2 className="mt-4 font-bold">Contas</h2>
      {!isAdmin && (
        <p className="mt-1 text-sm text-[#7a5c44]">
          Contas e categorias são cadastro de owner/admin.</p>)}
      <ul className="mt-2 grid gap-2">
        {(data.accounts ?? []).map((a: any) => (
          <li key={a.id}
            className="flex items-center justify-between rounded-2xl border border-[#e5d5c3] bg-white p-3">
            <span>
              <strong>{a.name}</strong>
              <span className="block text-sm text-[#7a5c44]">
                {ACCOUNT_KIND[a.kind] ?? a.kind}
                {!a.isActive ? " · inativa" : ""}
                {a.isDefault ? " · padrão das integrações" : ""}
                {a.isSystem ? " · sistema (protegida)" : ""}
                {" · abertura "}{brl(a.openingBalanceCents)}
              </span>
            </span>
            <span className="flex items-center gap-2">
              <strong>{brl(a.balanceCents)}</strong>
              {isAdmin && !a.isSystem && a.isActive && !a.isDefault && (
                <button type="button" disabled={busy}
                  className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-sm font-semibold disabled:opacity-50"
                  onClick={() => submit(() => api(
                    `/api/finance/accounts/${a.id}`, {
                      method: "PUT",
                      body: JSON.stringify({
                        name: a.name, kind: a.kind,
                        openingBalance: a.openingBalanceCents / 100,
                        openingDate: a.openingDate,
                        isActive: true, isDefault: true, notes: a.notes,
                      }),
                    }), "Conta marcada como padrão das integrações.")}>
                  Tornar padrão
                </button>)}
              {isAdmin && !a.isSystem && (
                <button type="button" disabled={busy}
                  className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-sm font-semibold disabled:opacity-50"
                  onClick={() => submit(() => api(
                    `/api/finance/accounts/${a.id}`, {
                      method: "PUT",
                      body: JSON.stringify({
                        name: a.name, kind: a.kind,
                        openingBalance: a.openingBalanceCents / 100,
                        openingDate: a.openingDate,
                        isActive: !a.isActive,
                        isDefault: a.isActive ? false : a.isDefault,
                        notes: a.notes,
                      }),
                    }), a.isActive ? "Conta desativada." : "Conta reativada.")}>
                  {a.isActive ? "Desativar" : "Reativar"}
                </button>)}
            </span>
          </li>))}
      </ul>
      {isAdmin && (
        <form className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            submit(() => api("/api/finance/accounts", {
              method: "POST",
              body: JSON.stringify({
                name: accountForm.name, kind: accountForm.kind,
                openingBalance: numOr(accountForm.openingBalance),
                openingDate: accountForm.openingDate || undefined,
                isDefault: !!accountForm.isDefault,
              }),
            }), "Conta cadastrada.");
          }}>
          <h3 className="font-semibold">Nova conta</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Nome</label>
              <input required className={inputCls} value={accountForm.name}
                placeholder="Ex.: Caixa da loja"
                onChange={(e) => setAccountForm({
                  ...accountForm, name: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Tipo</label>
              <select className={inputCls} value={accountForm.kind}
                onChange={(e) => setAccountForm({
                  ...accountForm, kind: e.target.value })}>
                {Object.entries(ACCOUNT_KIND).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Saldo de abertura (R$)</label>
              <input inputMode="decimal" className={inputCls}
                value={accountForm.openingBalance}
                onChange={(e) => setAccountForm({
                  ...accountForm, openingBalance: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Data de abertura</label>
              <input type="date" className={inputCls}
                value={accountForm.openingDate}
                onChange={(e) => setAccountForm({
                  ...accountForm, openingDate: e.target.value })} />
            </div>
          </div>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 h-5 w-5"
              checked={!!accountForm.isDefault}
              onChange={(e) => setAccountForm({
                ...accountForm, isDefault: e.target.checked })} />
            <span>
              Conta padrão das integrações (recebe as baixas espelhadas
              de encomendas; cartão prefere maquininha ativa).
            </span>
          </label>
          <button disabled={busy}
            className="mt-4 rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
            Cadastrar conta
          </button>
        </form>)}

      <h2 className="mt-6 font-bold">Categorias</h2>
      <p className="text-sm text-[#7a5c44]">
        Categorias do sistema são protegidas; você pode criar as suas
        abaixo delas.
      </p>
      <ul className="mt-2 grid gap-1.5">
        {categories.map((c: any) => (
          <li key={c.id}
            className="rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm"
            style={{ marginLeft: depthOf(c) * 16 }}>
            <strong>{c.name}</strong>
            <span className="text-[#7a5c44]">
              {" "}· {CATEGORY_KIND[c.kind] ?? c.kind}
              {c.isSystem ? " · do sistema" : ""}
              {!c.isActive ? " · inativa" : ""}
            </span>
          </li>))}
      </ul>
      {isAdmin && (
        <form className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            submit(() => api("/api/finance/categories", {
              method: "POST",
              body: JSON.stringify({
                name: categoryForm.name, kind: categoryForm.kind,
                parentId: categoryForm.parentId || null,
              }),
            }), "Categoria cadastrada.");
          }}>
          <h3 className="font-semibold">Nova categoria</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Nome</label>
              <input required className={inputCls} value={categoryForm.name}
                onChange={(e) => setCategoryForm({
                  ...categoryForm, name: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Tipo</label>
              <select className={inputCls} value={categoryForm.kind}
                onChange={(e) => setCategoryForm({
                  ...categoryForm, kind: e.target.value, parentId: "" })}>
                {Object.entries(CATEGORY_KIND).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>))}
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>Categoria mãe (opcional)</label>
              <select className={inputCls} value={categoryForm.parentId}
                onChange={(e) => setCategoryForm({
                  ...categoryForm, parentId: e.target.value })}>
                <option value="">Nenhuma</option>
                {categories
                  .filter((c: any) => c.kind === categoryForm.kind
                    && c.isActive)
                  .map((c: any) => (
                    <option key={c.id} value={c.id}>{c.name}</option>))}
              </select>
            </div>
          </div>
          <button disabled={busy}
            className="mt-4 rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50">
            Cadastrar categoria
          </button>
        </form>)}
    </>
  );
}


function Integrations({ data, isAdmin, busy, submit }: any) {
  const report = data.lastBackfill?.report;
  const pendingTotal = (data.pending?.cardFeeUnknown ?? 0)
    + (data.pending?.manualStockUnclassified ?? 0)
    + (data.pending?.eventsPending ?? 0);
  return (
    <>
      <h2 className="mt-4 font-bold">Integrações sem duplicidade</h2>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Confirmar, pagar, entregar e cancelar encomenda; receber e
        estornar compra; perda de estoque/produção — cada fato vira um
        evento único no financeiro. Repetir ou rodar o backfill de
        novo não duplica.
      </p>
      <section className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4">
        <h3 className="font-semibold">Conta das baixas espelhadas</h3>
        <p className="mt-1 text-sm text-[#7a5c44]">{data.accountRule}</p>
        <ul className="mt-2 grid gap-1.5 text-sm">
          {(data.accounts ?? []).map((a: any) => (
            <li key={a.id} className="flex items-center justify-between gap-3">
              <span>
                {a.name}
                {a.isDefault ? " · padrão" : ""}
                {a.isSystem ? " · sistema" : ""}
                {!a.isActive ? " · inativa" : ""}
              </span>
              <strong>{brl(a.balanceCents)}</strong>
            </li>))}
        </ul>
      </section>

      <section className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4">
        <h3 className="font-semibold">Eventos por fonte</h3>
        {(data.events ?? []).length === 0 ? (
          <p className="mt-1 text-sm text-[#7a5c44]">
            Nenhum evento ainda: o histórico entra pelo backfill abaixo
            e os fatos novos entram na hora.
          </p>
        ) : (
          <ul className="mt-2 grid gap-1.5 text-sm">
            {data.events.map((e: any) => (
              <li key={`${e.sourceType}-${e.status}`}
                className="flex items-center justify-between gap-3">
                <span>{SOURCE_LABEL[e.sourceType] ?? e.sourceType}
                  {" · "}{e.status}</span>
                <strong>{e.total}</strong>
              </li>))}
          </ul>)}
      </section>

      <section className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4">
        <h3 className="font-semibold">Competência acumulada</h3>
        <p className="mt-1 text-sm text-[#7a5c44]">
          Receita só na entrega; sinal antes é adiantamento. Compra é
          estoque; custo nasce em perda/CMV. Relatório mensal completo
          é a etapa 4.
        </p>
        {(data.accrual ?? []).length === 0 ? (
          <p className="mt-2 text-sm text-[#7a5c44]">
            Nada reconhecido ainda.</p>
        ) : (
          <ul className="mt-2 grid gap-1.5 text-sm">
            {data.accrual.map((a: any) => (
              <li key={`${a.kind}-${a.systemKey ?? a.name}`}
                className="flex items-center justify-between gap-3">
                <span>{CATEGORY_KIND[a.kind] ?? a.kind} · {a.name}
                  {" "}({a.count})</span>
                <strong>{brl(a.totalCents)}</strong>
              </li>))}
          </ul>)}
      </section>

      <section className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4">
        <h3 className="font-semibold">
          Pendências{pendingTotal > 0 ? ` (${pendingTotal})` : ""}
        </h3>
        <ul className="mt-2 grid gap-1.5 text-sm">
          <li className="flex justify-between gap-3">
            <span>Cartão sem taxa real informada</span>
            <strong>{data.pending?.cardFeeUnknown ?? 0}</strong>
          </li>
          <li className="flex justify-between gap-3">
            <span>Movimentação manual de estoque sem classificação</span>
            <strong>{data.pending?.manualStockUnclassified ?? 0}</strong>
          </li>
          <li className="flex justify-between gap-3">
            <span>Eventos pendentes/com erro</span>
            <strong>{data.pending?.eventsPending ?? 0}</strong>
          </li>
        </ul>
        {isAdmin ? (
          <button type="button" disabled={busy}
            className="mt-4 rounded-full bg-[#3b2416] px-5 py-2.5 font-semibold text-[#fff8ef] disabled:opacity-50"
            onClick={() => submit(() => api(
              "/api/finance/integrations/backfill", {
                method: "POST",
                body: JSON.stringify({
                  idempotencyKey: newKey("backfill"),
                }),
              }),
            "Backfill conferido executado; repetir não duplica.")}>
            Rodar backfill conferido
          </button>
        ) : (
          <p className="mt-3 text-sm text-[#7a5c44]">
            Backfill do histórico é ação de owner/admin.
          </p>)}
      </section>

      {report && (
        <section className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4">
          <h3 className="font-semibold">Último backfill</h3>
          <p className="mt-1 text-sm text-[#7a5c44]">
            {fmtDateTime(data.lastBackfill.at)} · varridos{" "}
            {report.scanned?.salesOrders ?? 0} encomendas,{" "}
            {report.scanned?.salesPayments ?? 0} pagamentos,{" "}
            {report.scanned?.receipts ?? 0} recebimentos,{" "}
            {report.scanned?.stockLossOperations ?? 0} perdas de
            estoque e {report.scanned?.productionOrders ?? 0} ordens
            de produção. Criados nesta execução:{" "}
            {report.created?.events ?? 0} eventos,{" "}
            {report.created?.entries ?? 0} títulos,{" "}
            {report.created?.settlements ?? 0} baixas e{" "}
            {report.created?.postings ?? 0} reconhecimentos.
            Adiantamento acumulado: {brl(report.advanceBalanceCents)}.
          </p>
          <ul className="mt-3 grid gap-1.5 text-sm">
            {(report.checks ?? []).map((c: any) => (
              <li key={c.key}
                className="flex items-start justify-between gap-3">
                <span>{c.ok ? "✓" : "✗"} {c.label}</span>
                <strong className={c.ok ? "" : "text-[#b3261e]"}>
                  {brl(c.actualCents)}
                  {!c.ok && ` (esperado ${brl(c.expectedCents)})`}
                </strong>
              </li>))}
          </ul>
          {(report.pendencies ?? []).length > 0 && (
            <>
              <h4 className="mt-4 font-semibold">Pendências do relatório</h4>
              <ul className="mt-2 grid gap-1.5 text-sm text-[#7a5c44]">
                {report.pendencies.slice(0, 30).map((p: any, i: number) => (
                  <li key={`${p.type}-${p.id ?? i}`}>• {p.message}</li>))}
              </ul>
            </>)}
          {(report.errors ?? []).length > 0 && (
            <>
              <h4 className="mt-4 font-semibold text-[#b3261e]">
                Erros por item (não derrubaram o restante)</h4>
              <ul className="mt-2 grid gap-1.5 text-sm text-[#b3261e]">
                {report.errors.slice(0, 30).map((p: any, i: number) => (
                  <li key={`${p.type}-${p.id ?? i}`}>
                    • {p.type}: {p.message}</li>))}
              </ul>
            </>)}
        </section>)}
    </>
  );
}
