"use client";
import { useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

/**
 * Financeiro etapa 3: parcelamentos (grupos e renegociação),
 * recorrências (regras, geração, pausar/encerrar) e conciliação
 * (importar extrato OFX/CSV, sugestões, confirmar/desfazer, órfãs).
 * Mobile-first, mesmos cartões da tela principal. Importar extrato
 * nunca altera saldo; quem confirma a conciliação é a pessoa.
 */

const brl = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? "—"
    : (cents / 100).toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const numOr = (v: any, fallback = 0) => {
  const plain = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(plain) ? plain : fallback;
};
const fmtDate = (d: string | null | undefined) =>
  !d ? "—" : d.split("-").reverse().join("/");
function newKey(prefix: string) {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `${prefix}-${crypto.randomUUID()}`
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
const STATUS_LABEL: Record<string, string> = {
  aberto: "Aberto", parcial: "Parcial", baixado: "Baixado",
  cancelado: "Cancelado", ativo: "Ativo",
  renegociado: "Renegociado", ativa: "Ativa", pausada: "Pausada",
  encerrada: "Encerrada", pendente: "Pendente",
  conciliada: "Conciliada", ignorada: "Ignorada",
};
const FREQUENCY_LABEL: Record<string, string> = {
  semanal: "Semanal", quinzenal: "Quinzenal", mensal: "Mensal",
  anual: "Anual",
};
const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white px-4 "
  + "py-2 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-2xl border border-[#e5d5c3] bg-white p-3";

// ------------------------------------------------------- parcelamentos
export function InstallmentGroupsSection(
  { groups, isAdmin, busy, submit }: any,
) {
  const [renegotiating, setRenegotiating] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  return (
    <>
      <h2 className="mt-4 font-bold">Parcelamentos</h2>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Parcela só o saldo aberto: o já baixado fica no título de
        origem. Renegociar cancela as parcelas abertas e gera novas,
        com histórico.
      </p>
      {renegotiating && (
        <form className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            submit(() => api(
              `/api/finance/installment-groups/${renegotiating.id}/renegotiate`,
              {
                method: "POST",
                body: JSON.stringify({
                  count: Number(form.count),
                  firstDueDate: form.firstDueDate,
                  intervalMonths: Number(form.intervalMonths || 1),
                  reason: form.reason || undefined,
                  idempotencyKey: form.idempotencyKey,
                }),
              }), "Parcelamento renegociado; histórico mantido.")
              .then(() => setRenegotiating(null));
          }}>
          <h3 className="font-bold">
            Renegociar {renegotiating.description}
          </h3>
          <p className="mt-1 text-sm text-[#7a5c44]">
            Saldo aberto {brl(renegotiating.openCents)} em novas
            parcelas iguais (diferença na última).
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
              <label className={labelCls}>Motivo</label>
              <input className={inputCls} value={form.reason ?? ""}
                onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <button disabled={busy} className={btnCls}>Renegociar</button>
            <button type="button" className={btnGhost}
              onClick={() => setRenegotiating(null)}>Voltar</button>
          </div>
        </form>)}
      {(groups ?? []).length === 0 ? (
        <p className="mt-3 text-sm text-[#7a5c44]">
          Nenhum parcelamento ainda. Parcele um título aberto na aba
          Títulos (owner/admin).
        </p>
      ) : (
        <ul className="mt-3 grid gap-3">
          {groups.map((g: any) => (
            <li key={g.id} className={cardCls}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold leading-snug">
                    {g.description}</p>
                  <p className="text-sm text-[#7a5c44]">
                    {g.kind === "receber" ? "A receber" : "A pagar"}
                    {" · "}{g.installmentCount}× · total do grupo{" "}
                    {brl(g.totalCents)}
                    {g.allocatedBeforeCents > 0
                      && ` · já baixado antes ${brl(g.allocatedBeforeCents)}`}
                    {g.renegotiatedFromGroupId
                      && " · renegociação"}
                  </p>
                  <p className="mt-1 inline-block rounded-full bg-[#f3e2cf] px-2.5 py-0.5 text-xs font-semibold text-[#7a4a21]">
                    {STATUS_LABEL[g.status] ?? g.status}
                  </p>
                  {g.statusReason && (
                    <p className="text-sm text-[#7a5c44]">
                      {g.statusReason}</p>)}
                </div>
                <div className="shrink-0 text-right">
                  <p className="font-bold">{brl(g.openCents)}</p>
                  <p className="text-xs text-[#7a5c44]">em aberto</p>
                </div>
              </div>
              <ul className="mt-2 grid gap-1.5 text-sm">
                {(g.parcels ?? []).map((p: any) => (
                  <li key={p.id}
                    className="flex items-center justify-between gap-3 rounded-xl bg-[#fff8ef] px-3 py-2">
                    <span>
                      Parcela {p.installmentNumber}/{g.installmentCount}
                      {" · vence "}{fmtDate(p.dueDate)}
                      {" · "}{STATUS_LABEL[p.status] ?? p.status}
                    </span>
                    <strong>{brl(
                      p.openCents > 0 ? p.openCents : p.amountCents)}
                    </strong>
                  </li>))}
              </ul>
              {isAdmin && g.status === "ativo" && g.openCents > 0 && (
                <button type="button" disabled={busy}
                  className={`mt-3 ${btnGhost}`}
                  onClick={() => {
                    setRenegotiating(g);
                    setForm({
                      count: 2, intervalMonths: 1, reason: "",
                      firstDueDate: new Date(Date.now() + 30 * 86400000)
                        .toISOString().slice(0, 10),
                      idempotencyKey: newKey("renegociacao"),
                    });
                  }}>
                  Renegociar saldo aberto
                </button>)}
            </li>))}
        </ul>)}
    </>
  );
}

// --------------------------------------------------------- recorrências
export function RecurringSection(
  { rules, categories, isAdmin, canWrite, busy, submit, today }: any,
) {
  const [editing, setEditing] = useState<any>(null);
  const [form, setForm] = useState<any>(null);
  const openForm = (rule?: any) => {
    setEditing(rule ?? null);
    setForm(rule ? {
      kind: rule.kind, description: rule.description,
      categoryId: rule.categoryId ?? "",
      counterpartyName: rule.counterpartyName ?? "",
      amount: rule.amountCents === null ? ""
        : String(rule.amountCents / 100).replace(".", ","),
      estimatedAmount: rule.estimatedAmountCents === null ? ""
        : String(rule.estimatedAmountCents / 100).replace(".", ","),
      amountIsVariable: rule.amountIsVariable,
      frequency: rule.frequency, intervalCount: rule.intervalCount,
      dayOfMonth: rule.dayOfMonth ?? "", startsOn: rule.startsOn,
      endsOn: rule.endsOn ?? "", status: rule.status,
    } : {
      kind: "pagar", description: "", categoryId: "",
      counterpartyName: "", amount: "", estimatedAmount: "",
      amountIsVariable: false, frequency: "mensal", intervalCount: 1,
      dayOfMonth: "", startsOn: today, endsOn: "", status: "ativa",
    });
  };
  const rulePayload = (status?: string) => ({
    kind: form.kind, description: form.description,
    categoryId: form.categoryId || null,
    counterpartyName: form.counterpartyName || null,
    amount: form.amountIsVariable ? null : numOr(form.amount),
    estimatedAmount: form.amountIsVariable
      ? numOr(form.estimatedAmount) : null,
    amountIsVariable: !!form.amountIsVariable,
    frequency: form.frequency,
    intervalCount: Number(form.intervalCount || 1),
    dayOfMonth: form.dayOfMonth === "" ? null
      : Number(form.dayOfMonth),
    startsOn: form.startsOn, endsOn: form.endsOn || null,
    status: status ?? form.status,
  });
  const categoriesFor = (kind: string) => (categories ?? []).filter(
    (c: any) => c.isActive && (kind === "receber"
      ? ["receita", "adiantamento"].includes(c.kind)
      : ["custo", "despesa", "adiantamento", "ativo"]
        .includes(c.kind)));
  return (
    <>
      <h2 className="mt-4 font-bold">Recorrências</h2>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Aluguel, internet, assinaturas: a regra gera títulos por
        ocorrência, sem duplicar. Valor variável nasce previsão
        editável antes do vencimento, nunca baixa automática.
        Cadastro de regra é owner/admin; gerar e baixar é da equipe.
      </p>
      {canWrite && (
        <div className="mt-3 flex flex-wrap gap-2">
          {isAdmin && (
            <button type="button" className={btnCls}
              onClick={() => openForm()}>
              + Nova recorrência
            </button>)}
          <button type="button" disabled={busy} className={btnGhost}
            onClick={() => submit(() => api(
              "/api/finance/recurring-rules/generate", {
                method: "POST", body: JSON.stringify({}),
              }), "Ocorrências geradas até o horizonte (sem duplicar).")}>
            Gerar ocorrências
          </button>
        </div>)}
      {form && (
        <form className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            submit(() => api(editing
              ? `/api/finance/recurring-rules/${editing.id}`
              : "/api/finance/recurring-rules", {
                method: editing ? "PUT" : "POST",
                body: JSON.stringify(rulePayload()),
              }), editing ? "Recorrência atualizada."
                : "Recorrência criada e ocorrências geradas.")
              .then(() => setForm(null));
          }}>
          <h3 className="font-bold">
            {editing ? "Editar recorrência" : "Nova recorrência"}</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Tipo</label>
              <select className={inputCls} value={form.kind}
                onChange={(e) => setForm({ ...form, kind: e.target.value, categoryId: "" })}>
                <option value="pagar">A pagar</option>
                <option value="receber">A receber</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Descrição</label>
              <input required className={inputCls}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Categoria</label>
              <select className={inputCls} value={form.categoryId}
                onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                <option value="">Sem categoria</option>
                {categoriesFor(form.kind).map((c: any) => (
                  <option key={c.id} value={c.id}>{c.name}</option>))}
              </select>
            </div>
            <div>
              <label className={labelCls}>
                {form.kind === "receber" ? "Cliente (nome)" : "Fornecedor (nome)"}
              </label>
              <input className={inputCls} value={form.counterpartyName}
                onChange={(e) => setForm({ ...form, counterpartyName: e.target.value })} />
            </div>
            <label className="flex items-start gap-2 text-sm sm:col-span-2">
              <input type="checkbox" className="mt-0.5 h-5 w-5"
                checked={!!form.amountIsVariable}
                onChange={(e) => setForm({ ...form, amountIsVariable: e.target.checked })} />
              <span>Valor variável (conta de luz/água): nasce previsão
                com a estimativa e você confirma o valor real.</span>
            </label>
            {form.amountIsVariable ? (
              <div>
                <label className={labelCls}>Estimativa (R$)</label>
                <input required inputMode="decimal" className={inputCls}
                  value={form.estimatedAmount}
                  onChange={(e) => setForm({ ...form, estimatedAmount: e.target.value })} />
              </div>
            ) : (
              <div>
                <label className={labelCls}>Valor fixo (R$)</label>
                <input required inputMode="decimal" className={inputCls}
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })} />
              </div>)}
            <div>
              <label className={labelCls}>Frequência</label>
              <select className={inputCls} value={form.frequency}
                onChange={(e) => setForm({ ...form, frequency: e.target.value })}>
                {Object.entries(FREQUENCY_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>))}
              </select>
            </div>
            <div>
              <label className={labelCls}>A cada (intervalo)</label>
              <input type="number" min={1} max={60} className={inputCls}
                value={form.intervalCount}
                onChange={(e) => setForm({ ...form, intervalCount: e.target.value })} />
            </div>
            {(form.frequency === "mensal"
              || form.frequency === "anual") && (
              <div>
                <label className={labelCls}>Dia do vencimento</label>
                <input type="number" min={1} max={31}
                  className={inputCls} value={form.dayOfMonth}
                  onChange={(e) => setForm({ ...form, dayOfMonth: e.target.value })} />
              </div>)}
            <div>
              <label className={labelCls}>Início</label>
              <input required type="date" className={inputCls}
                value={form.startsOn}
                onChange={(e) => setForm({ ...form, startsOn: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Fim (opcional)</label>
              <input type="date" className={inputCls} value={form.endsOn}
                onChange={(e) => setForm({ ...form, endsOn: e.target.value })} />
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <button disabled={busy} className={btnCls}>
              {editing ? "Salvar" : "Criar recorrência"}</button>
            <button type="button" className={btnGhost}
              onClick={() => setForm(null)}>Voltar</button>
          </div>
        </form>)}
      {(rules ?? []).length === 0 ? (
        <p className="mt-3 text-sm text-[#7a5c44]">
          Nenhuma recorrência cadastrada ainda.</p>
      ) : (
        <ul className="mt-3 grid gap-2">
          {rules.map((r: any) => (
            <li key={r.id} className={cardCls}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold leading-snug">
                    {r.description}</p>
                  <p className="text-sm text-[#7a5c44]">
                    {r.kind === "receber" ? "A receber" : "A pagar"}
                    {" · "}{FREQUENCY_LABEL[r.frequency]}
                    {r.intervalCount > 1 && ` a cada ${r.intervalCount}`}
                    {r.dayOfMonth && ` · dia ${r.dayOfMonth}`}
                    {" · desde "}{fmtDate(r.startsOn)}
                    {r.endsOn && ` até ${fmtDate(r.endsOn)}`}
                    {r.categoryName && ` · ${r.categoryName}`}
                  </p>
                  <p className="text-sm text-[#7a5c44]">
                    {r.generatedCount ?? 0} ocorrência(s) gerada(s)
                    {r.nextDueDate
                      && ` · próximo vencimento ${fmtDate(r.nextDueDate)}`}
                  </p>
                  <p className="mt-1 inline-block rounded-full bg-[#f3e2cf] px-2.5 py-0.5 text-xs font-semibold text-[#7a4a21]">
                    {STATUS_LABEL[r.status] ?? r.status}
                    {r.amountIsVariable ? " · valor variável" : ""}
                  </p>
                </div>
                <p className="shrink-0 font-bold">
                  {r.amountIsVariable
                    ? `≈ ${brl(r.estimatedAmountCents)}`
                    : brl(r.amountCents)}
                </p>
              </div>
              {isAdmin && r.status !== "encerrada" && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={btnGhost}
                    onClick={() => openForm(r)}>Editar</button>
                  {r.status === "ativa" ? (
                    <button type="button" disabled={busy}
                      className={btnGhost}
                      onClick={() => submit(() => api(
                          `/api/finance/recurring-rules/${r.id}`, {
                            method: "PUT",
                            body: JSON.stringify({
                              kind: r.kind,
                              description: r.description,
                              categoryId: r.categoryId,
                              counterpartyName: r.counterpartyName,
                              amount: r.amountCents === null ? null
                                : r.amountCents / 100,
                              estimatedAmount:
                                r.estimatedAmountCents === null ? null
                                  : r.estimatedAmountCents / 100,
                              amountIsVariable: r.amountIsVariable,
                              frequency: r.frequency,
                              intervalCount: r.intervalCount,
                              dayOfMonth: r.dayOfMonth,
                              weekday: r.weekday,
                              startsOn: r.startsOn, endsOn: r.endsOn,
                              status: "pausada",
                            }),
                          }),
                        "Recorrência pausada; títulos gerados ficam.")}>
                      Pausar
                    </button>
                  ) : (
                    <button type="button" disabled={busy}
                      className={btnGhost}
                      onClick={() => submit(() => api(
                        `/api/finance/recurring-rules/${r.id}`, {
                          method: "PUT",
                          body: JSON.stringify({
                            kind: r.kind, description: r.description,
                            categoryId: r.categoryId,
                            counterpartyName: r.counterpartyName,
                            amount: r.amountCents === null ? null
                              : r.amountCents / 100,
                            estimatedAmount:
                              r.estimatedAmountCents === null ? null
                                : r.estimatedAmountCents / 100,
                            amountIsVariable: r.amountIsVariable,
                            frequency: r.frequency,
                            intervalCount: r.intervalCount,
                            dayOfMonth: r.dayOfMonth,
                            weekday: r.weekday,
                            startsOn: r.startsOn, endsOn: r.endsOn,
                            status: "ativa",
                          }),
                        }), "Recorrência retomada.")}>
                      Retomar
                    </button>)}
                  <button type="button" disabled={busy}
                    className={btnGhost}
                    onClick={() => submit(() => api(
                      `/api/finance/recurring-rules/${r.id}`, {
                        method: "PUT",
                        body: JSON.stringify({
                          kind: r.kind, description: r.description,
                          categoryId: r.categoryId,
                          counterpartyName: r.counterpartyName,
                          amount: r.amountCents === null ? null
                            : r.amountCents / 100,
                          estimatedAmount:
                            r.estimatedAmountCents === null ? null
                              : r.estimatedAmountCents / 100,
                          amountIsVariable: r.amountIsVariable,
                          frequency: r.frequency,
                          intervalCount: r.intervalCount,
                          dayOfMonth: r.dayOfMonth, weekday: r.weekday,
                          startsOn: r.startsOn, endsOn: r.endsOn,
                          status: "encerrada",
                        }),
                      }),
                    "Recorrência encerrada; títulos gerados ficam.")}>
                    Encerrar
                  </button>
                </div>)}
            </li>))}
        </ul>)}
    </>
  );
}

// --------------------------------------------------------- conciliação
async function readStatementFile(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const utf8 = new TextDecoder("utf-8").decode(buffer);
  // OFX brasileiro costuma vir em windows-1252 (CHARSET:1252).
  if (/CHARSET:1252/i.test(utf8) || utf8.includes("\uFFFD")) {
    return new TextDecoder("windows-1252").decode(buffer);
  }
  return utf8;
}

export function ReconciliationSection(
  { reconciliation, accounts, categories, canWrite, busy, submit,
    reconAccountId, setReconAccountId }: any,
) {
  const [importAccountId, setImportAccountId] = useState("");
  const [fileName, setFileName] = useState("");
  const [content, setContent] = useState("");
  const [action, setAction] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  const [importNotice, setImportNotice] = useState("");
  const accountId = reconAccountId
    || reconciliation?.accountId || accounts?.[0]?.id || "";
  const lines = reconciliation?.lines ?? [];
  const pending = lines.filter((l: any) => l.status === "pendente");
  const matched = reconciliation?.matched ?? [];
  const ignored = lines.filter((l: any) => l.status === "ignorada");
  const orphans = reconciliation?.unmatchedSettlements ?? [];
  const categoriesForLine = (line: any) => (categories ?? []).filter(
    (c: any) => c.isActive && (line.amountCents > 0
      ? ["receita", "adiantamento"].includes(c.kind)
      : ["custo", "despesa", "adiantamento", "ativo"]
        .includes(c.kind)));
  return (
    <>
      <h2 className="mt-4 font-bold">Conciliação bancária</h2>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Importe o extrato OFX/CSV do banco: nenhuma linha altera o
        saldo sozinha. O sistema sugere pares por valor e data e você
        confirma; desfazer fica registrado.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <label className={labelCls}>Conta conciliada</label>
          <select className={inputCls} value={accountId}
            onChange={(e) => setReconAccountId(e.target.value)}>
            {(reconciliation?.accounts ?? accounts ?? []).map(
              (a: any) => (
                <option key={a.id} value={a.id}>
                  {a.name} · {brl(a.balanceCents)}
                </option>))}
          </select>
        </div>
        {reconciliation?.totals && (
          <p className="self-end text-sm text-[#7a5c44]">
            {reconciliation.totals.linesPending} linha(s) pendente(s)
            {" · "}{reconciliation.totals.linesMatched} conciliada(s)
            {" · "}{reconciliation.totals.linesIgnored} ignorada(s)
            {" · "}{reconciliation.totals.settlementsUnmatched}{" "}
            baixa(s) sem linha
          </p>)}
      </div>

      {canWrite && (
        <form className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            submit(async () => {
              const result = await api("/api/finance/statement-imports", {
                method: "POST",
                body: JSON.stringify({
                  accountId: importAccountId || accountId,
                  format: "auto", fileName: fileName || null, content,
                }),
              });
              setImportNotice(result.errors?.length
                ? `Importadas ${result.inserted} linha(s), `
                  + `${result.duplicates} duplicada(s). Linhas com `
                  + `problema: ${result.errors
                    .map((e: any) => e.message).join(" ")}`
                : "");
              return result;
            }, "Extrato importado sem duplicar; saldo não muda "
              + "na importação.")
              .then(() => { setContent(""); setFileName(""); });
          }}>
          <h3 className="font-semibold">Importar extrato</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Conta do extrato</label>
              <select className={inputCls}
                value={importAccountId || accountId}
                onChange={(e) => setImportAccountId(e.target.value)}>
                {(accounts ?? []).map((a: any) => (
                  <option key={a.id} value={a.id}>{a.name}</option>))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Arquivo .ofx ou .csv</label>
              <input type="file" accept=".ofx,.csv,.txt"
                className={inputCls}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  setFileName(file.name);
                  setContent(await readStatementFile(file));
                }} />
            </div>
          </div>
          {fileName && (
            <p className="mt-2 text-sm text-[#7a5c44]">
              {fileName} pronto para importar
              ({Math.ceil(content.length / 1024)} KB). O arquivo não
              é guardado, só as linhas e o hash.</p>)}
          {importNotice && (
            <p className="mt-2 rounded-xl bg-[#fff3cd] px-3 py-2 text-sm text-[#7a5c00]">
              {importNotice}</p>)}
          <button disabled={busy || !content}
            className={`mt-3 ${btnCls}`}>
            Importar extrato
          </button>
        </form>)}

      {action && (
        <form className="mt-3 rounded-2xl border border-[#e5d5c3] bg-white p-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            const done = (promise: Promise<any>, message: string) =>
              submit(() => promise, message)
                .then(() => setAction(null));
            if (action.type === "gerar") {
              done(api(
                `/api/finance/reconciliation/lines/${action.line.id}/generate-entry`,
                {
                  method: "POST",
                  body: JSON.stringify({
                    categoryId: form.categoryId || null,
                    method: form.method || "outro",
                    idempotencyKey: form.idempotencyKey,
                  }),
                }), "Lançamento gerado e linha conciliada.");
            } else if (action.type === "ignorar") {
              done(api(
                `/api/finance/reconciliation/lines/${action.line.id}/ignore`,
                {
                  method: "POST",
                  body: JSON.stringify({ reason: form.reason }),
                }), "Linha ignorada com motivo.");
            } else if (action.type === "desfazer") {
              done(api("/api/finance/reconciliation/undo", {
                method: "POST",
                body: JSON.stringify({
                  matchId: action.matchId, reason: form.reason,
                }),
              }), "Conciliação desfeita com registro.");
            }
          }}>
          <h3 className="font-bold">
            {action.type === "gerar" && "Gerar lançamento da linha"}
            {action.type === "ignorar" && "Ignorar linha do extrato"}
            {action.type === "desfazer" && "Desfazer conciliação"}
          </h3>
          <p className="mt-1 text-sm text-[#7a5c44]">
            {action.line?.description} · {brl(action.line?.amountCents)}
            {" · "}{fmtDate(action.line?.postedDate)}
          </p>
          {action.type === "gerar" ? (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>Categoria</label>
                <select className={inputCls} value={form.categoryId ?? ""}
                  onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                  <option value="">Sem categoria</option>
                  {categoriesForLine(action.line).map((c: any) => (
                    <option key={c.id} value={c.id}>{c.name}</option>))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Forma</label>
                <select className={inputCls} value={form.method ?? "outro"}
                  onChange={(e) => setForm({ ...form, method: e.target.value })}>
                  <option value="pix">Pix</option>
                  <option value="transferencia">Transferência</option>
                  <option value="boleto">Boleto</option>
                  <option value="cartao_debito">Cartão de débito</option>
                  <option value="cartao_credito">Cartão de crédito</option>
                  <option value="dinheiro">Dinheiro</option>
                  <option value="outro">Outro</option>
                </select>
              </div>
              <p className="text-sm text-[#7a5c44] sm:col-span-2">
                Cria título + baixa nesta conta e concilia a linha.
                É a baixa que altera o saldo.
              </p>
            </div>
          ) : (
            <div className="mt-3">
              <label className={labelCls}>Motivo</label>
              <input required minLength={3} className={inputCls}
                value={form.reason ?? ""}
                onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </div>)}
          <div className="mt-4 flex gap-2">
            <button disabled={busy} className={btnCls}>Confirmar</button>
            <button type="button" className={btnGhost}
              onClick={() => setAction(null)}>Voltar</button>
          </div>
        </form>)}

      <h3 className="mt-6 font-bold">Linhas pendentes do extrato</h3>
      {pending.length === 0 ? (
        <p className="mt-2 text-sm text-[#7a5c44]">
          Nenhuma linha pendente nesta conta.</p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {pending.map((line: any) => (
            <li key={line.id} className={cardCls}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold leading-snug">
                    {line.description}</p>
                  <p className="text-sm text-[#7a5c44]">
                    {fmtDate(line.postedDate)}
                    {line.externalId && ` · ${line.externalId}`}
                  </p>
                </div>
                <p className={`shrink-0 font-bold ${line.amountCents > 0
                  ? "text-[#1e7a34]" : "text-[#b3261e]"}`}>
                  {line.amountCents > 0 ? "+" : "−"}
                  {brl(Math.abs(line.amountCents))}
                </p>
              </div>
              {line.suggestions?.ambiguous && (
                <p className="mt-2 text-sm font-medium text-[#b3261e]">
                  Sugestão ambígua: mais de uma baixa igual na mesma
                  data. Escolha a certa abaixo.
                </p>)}
              {(line.suggestions?.candidates ?? []).length > 0 ? (
                <ul className="mt-2 grid gap-1.5 text-sm">
                  {line.suggestions.candidates.map((c: any) => (
                    <li key={c.settlementId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
                      <span>
                        {c.settlement?.description ?? "Baixa"}
                        {" · "}{fmtDate(c.settledDate)}
                        {c.dateDiffDays > 0
                          && ` · ${c.dateDiffDays} dia(s) de diferença`}
                        {line.suggestions.suggestedSettlementId
                          === c.settlementId && " · sugestão"}
                      </span>
                      {canWrite && (
                        <button type="button" disabled={busy}
                          className={btnCls}
                          onClick={() => submit(() => api(
                            "/api/finance/reconciliation/match", {
                              method: "POST",
                              body: JSON.stringify({
                                statementLineId: line.id,
                                settlementId: c.settlementId,
                              }),
                            }), "Linha conciliada.")}>
                          Conciliar
                        </button>)}
                    </li>))}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-[#7a5c44]">
                  Sem baixa correspondente: gere o lançamento a partir
                  da linha ou ignore com motivo.</p>)}
              {canWrite && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={btnGhost}
                    onClick={() => {
                      setAction({ type: "gerar", line });
                      setForm({
                        categoryId: "", method: "outro",
                        idempotencyKey: newKey("linha-extrato"),
                      });
                    }}>
                    Gerar lançamento
                  </button>
                  <button type="button" className={btnGhost}
                    onClick={() => {
                      setAction({ type: "ignorar", line });
                      setForm({ reason: "" });
                    }}>
                    Ignorar linha
                  </button>
                </div>)}
            </li>))}
        </ul>)}

      <h3 className="mt-6 font-bold">Conciliadas</h3>
      {matched.length === 0 ? (
        <p className="mt-2 text-sm text-[#7a5c44]">
          Nenhuma linha conciliada ainda.</p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {matched.map(({ line, settlement }: any) => (
            <li key={line.id} className={cardCls}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 text-sm">
                  <p className="font-semibold">{line.description}</p>
                  <p className="text-[#7a5c44]">
                    {fmtDate(line.postedDate)} ↔{" "}
                    {settlement?.description ?? "baixa"}
                  </p>
                </div>
                <p className="shrink-0 font-bold">
                  {brl(Math.abs(line.amountCents))}</p>
              </div>
              {canWrite && (
                <button type="button" className={`mt-2 ${btnGhost}`}
                  onClick={() => {
                    setAction({
                      type: "desfazer", line, matchId: line.matchId,
                    });
                    setForm({ reason: "" });
                  }}>
                  Desfazer conciliação
                </button>)}
            </li>))}
        </ul>)}

      {ignored.length > 0 && (
        <>
          <h3 className="mt-6 font-bold">Linhas ignoradas</h3>
          <ul className="mt-2 grid gap-2">
            {ignored.map((line: any) => (
              <li key={line.id} className={cardCls}>
                <p className="font-semibold">{line.description}</p>
                <p className="text-sm text-[#7a5c44]">
                  {fmtDate(line.postedDate)} ·{" "}
                  {brl(Math.abs(line.amountCents))} ·{" "}
                  {line.ignoreReason}</p>
                {canWrite && (
                  <button type="button" disabled={busy}
                    className={`mt-2 ${btnGhost}`}
                    onClick={() => submit(() => api(
                      `/api/finance/reconciliation/lines/${line.id}/unignore`,
                      { method: "POST" }),
                    "Linha voltou para pendentes.")}>
                    Desfazer ignorar
                  </button>)}
              </li>))}
          </ul>
        </>)}

      <h3 className="mt-6 font-bold">Baixas sem linha (não conciliadas)</h3>
      {orphans.length === 0 ? (
        <p className="mt-2 text-sm text-[#7a5c44]">
          Todas as baixas desta conta têm linha conciliada.</p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {orphans.slice(0, 50).map((s: any) => (
            <li key={s.id} className={cardCls}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold leading-snug">
                    {s.description ?? "Baixa"}</p>
                  <p className="text-sm text-[#7a5c44]">
                    {s.accountName} · não conciliada</p>
                </div>
                <p className={`shrink-0 font-bold ${s.direction === "entrada"
                  ? "text-[#1e7a34]" : "text-[#b3261e]"}`}>
                  {s.direction === "entrada" ? "+" : "−"}
                  {brl(s.amountCents)}
                </p>
              </div>
            </li>))}
        </ul>)}
    </>
  );
}
