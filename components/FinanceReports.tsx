"use client";
import { useCallback, useEffect, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

/**
 * Financeiro etapa 4: relatórios caixa × competência lado a lado,
 * resultado do período, previsto com atrasados, margem por
 * encomenda/produto, exportação CSV, fechamento/reabertura de
 * período, correção por estorno no período aberto e migração
 * antiga via staging. Mobile-first, mesmos cartões da tela.
 * Sinal sem entrega é adiantamento (fora de faturamento/lucro);
 * custo incompleto não mostra margem inventada; imposto é só
 * estimativa da precificação, rotulada.
 */

const brl = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? "—"
    : (cents / 100).toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const fmtDate = (d: string | null | undefined) =>
  !d ? "—" : d.split("-").reverse().join("/");
function newKey(prefix: string) {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `${prefix}-${crypto.randomUUID()}`
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white px-4 "
  + "py-2 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-2xl border border-[#e5d5c3] bg-white p-4";
const KIND_LABEL: Record<string, string> = {
  receita: "Receita", custo: "Custo", despesa: "Despesa",
  adiantamento: "Adiantamento", ativo: "Ativo (estoque)",
};

function Line({ label, cents, strong }: any) {
  return (
    <p className={`flex items-baseline justify-between gap-3 py-1 ${
      strong ? "font-bold" : ""}`}>
      <span className="text-sm">{label}</span>
      <span className="whitespace-nowrap">{brl(cents)}</span>
    </p>);
}

export function FinanceReportsSection({ role, busy, submit }: any) {
  const now = new Date();
  const [month, setMonth] = useState(
    `${now.getFullYear()}-${String(now.getMonth() + 1)
      .padStart(2, "0")}`);
  const [report, setReport] = useState<any>(null);
  const [closings, setClosings] = useState<any[]>([]);
  const [legacy, setLegacy] = useState<any>(null);
  const [settlements, setSettlements] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [closeReason, setCloseReason] = useState("");
  const [reopenReason, setReopenReason] = useState("");
  const [correction, setCorrection] = useState<any>({
    settlementId: "", reason: "",
  });

  const isAdmin = ["owner", "admin"].includes(role);
  const isOwner = role === "owner";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [rep, closingList, legacyStatus, settlementList] =
        await Promise.all([
          api(`/api/finance/reports?month=${month}`),
          api("/api/finance/period-closings"),
          api("/api/finance/legacy"),
          api("/api/finance/settlements?pageSize=50"),
        ]);
      setReport(rep);
      setClosings(closingList.items ?? []);
      setLegacy(legacyStatus);
      setSettlements((settlementList.items ?? [])
        .filter((s: any) => s.settlementKind === "normal"
          && !s.mirrored));
      setError("");
    } catch (e: any) { setError(e.message); }
    setLoading(false);
  }, [month]);
  useEffect(() => { load(); }, [load]);

  const monthClosing = closings.find((c) => c.month === month
    && c.status === "fechado");
  const after = async (fn: () => Promise<any>, success: string) => {
    await submit(fn, success);
    await load();
  };

  return (
    <>
      <h2 className="mt-4 font-bold">Relatórios e fechamento</h2>
      <p className="mt-1 text-sm text-[#7a5c44]">
        Caixa e competência dos mesmos lançamentos, com datas
        diferentes. Sinal sem entrega é adiantamento do cliente:
        fora do faturamento e do lucro até a entrega.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div>
          <label className={labelCls}>Mês</label>
          <input type="month" className={inputCls} value={month}
            onChange={(e) => setMonth(e.target.value)} />
        </div>
        <a className={btnGhost}
          href={`/api/finance/reports?month=${month}&format=csv`}>
          Exportar CSV
        </a>
      </div>
      {error && (
        <p className="mt-3 rounded-xl bg-[#fdecea] p-3 text-sm
          font-medium text-[#b3261e]">{error}</p>)}
      {loading && <p className="mt-4">Carregando relatório…</p>}
      {!loading && report && (
        <>
          {report.frozen && (
            <p className="mt-3 rounded-xl bg-[#f3e2cf] p-3 text-sm
              font-medium">
              Mês fechado: mostrando a versão congelada do
              fechamento ({fmtDate(report.period.from)} a{" "}
              {fmtDate(report.period.to)}, fuso {report.timezone}).
              Correção é estorno datado no período aberto.
            </p>)}
          <section className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className={cardCls}>
              <h3 className="font-bold">Caixa (realizado)</h3>
              <Line label="Saldo inicial"
                cents={report.cash.openingBalanceCents} />
              <Line label="Recebimentos (entradas)"
                cents={report.cash.inflowCents} />
              <Line label="Pagamentos (saídas)"
                cents={report.cash.outflowCents} />
              <Line label="Caixa líquido do mês"
                cents={report.cash.netCents} strong />
              <Line label="Saldo no fim do mês"
                cents={report.cash.closingBalanceCents} strong />
              <p className="mt-2 text-xs text-[#7a5c44]">
                Transferência entre contas próprias é neutra (
                {brl(report.cash.transferInCents)} no mês) e não
                entra como receita/despesa.
              </p>
              <ul className="mt-2 space-y-1 text-sm">
                {(report.cash.accounts ?? []).map((a: any) => (
                  <li key={a.accountId}
                    className="flex justify-between gap-3">
                    <span>{a.name}</span>
                    <strong>
                      {brl(a.balanceAtPeriodEndCents)}
                    </strong>
                  </li>))}
              </ul>
            </div>
            <div className={cardCls}>
              <h3 className="font-bold">Competência (resultado)</h3>
              <Line label="Faturamento"
                cents={report.competence.faturamentoCents} />
              <Line label="Outras receitas"
                cents={report.competence.outrasReceitasCents} />
              <Line label="Custos (CMV, perdas…)"
                cents={report.competence.custosCents} />
              <Line label="Despesas"
                cents={report.competence.despesasCents} />
              <Line label="Lucro do período"
                cents={report.competence.lucroCents} strong />
              <Line label="Adiantamento de cliente (passivo)"
                cents={report.competence.advanceBalanceCents} />
              <p className="mt-2 text-xs text-[#7a5c44]">
                Faturamento ≠ recebimentos: sinal recebido sem
                entrega fica em adiantamento, não em receita.
              </p>
            </div>
          </section>

          <section className={`${cardCls} mt-3`}>
            <h3 className="font-bold">Competência por categoria</h3>
            {(report.competence.lines ?? []).length === 0 ? (
              <p className="mt-2 text-sm text-[#7a5c44]">
                Nenhum lançamento de competência neste mês.
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-[#f0e2d0]">
                {report.competence.lines.map((l: any) => (
                  <li key={`${l.kind}-${l.categoryName}`}
                    className="flex items-baseline justify-between
                      gap-3 py-1.5 text-sm">
                    <span>{l.categoryName}
                      <span className="text-[#7a5c44]">
                        {" · "}{KIND_LABEL[l.kind] ?? l.kind}
                      </span>
                    </span>
                    <strong>{brl(l.amountCents)}</strong>
                  </li>))}
              </ul>)}
            {report.taxEstimate && (
              <p className="mt-3 rounded-xl bg-[#fff8ef] p-3 text-sm">
                {report.taxEstimate.label}:{" "}
                <strong>{brl(report.taxEstimate.estimatedCents)}</strong>
                {" "}({report.taxEstimate.ratePct}% sobre o
                faturamento, precificação v
                {report.taxEstimate.pricingVersion}). Não entra no
                lucro acima nem substitui apuração fiscal.
              </p>)}
            {(report.pendencies.cardFeeUnknown > 0
              || report.pendencies.estimateEntriesCents > 0
              || report.pendencies.unclassifiedCashCents !== 0
              || report.pendencies.ordersCostIncomplete > 0) && (
              <ul className="mt-3 list-disc space-y-1 pl-5 text-sm
                text-[#7a4a21]">
                {report.pendencies.cardFeeUnknown > 0 && (
                  <li>{report.pendencies.cardFeeUnknown} pagamento(s)
                    no cartão sem taxa real informada.</li>)}
                {report.pendencies.estimateEntriesCents > 0 && (
                  <li>Previsões de recorrência variável de{" "}
                    {brl(report.pendencies.estimateEntriesCents)}{" "}
                    fora do resultado até confirmar o valor real.</li>)}
                {report.pendencies.unclassifiedCashCents !== 0 && (
                  <li>Caixa sem categoria de{" "}
                    {brl(report.pendencies.unclassifiedCashCents)}{" "}
                    fora do resultado: classifique a baixa/título.</li>)}
                {report.pendencies.ordersCostIncomplete > 0 && (
                  <li>{report.pendencies.ordersCostIncomplete}{" "}
                    encomenda(s) entregue(s) com custo incompleto,
                    sem margem calculada.</li>)}
              </ul>)}
          </section>

          <section className={`${cardCls} mt-3`}>
            <h3 className="font-bold">
              Fluxo previsto × realizado
            </h3>
            <Line label="Saldo realizado atual"
              cents={report.forecast.balanceCents} />
            <Line label="A receber atrasado"
              cents={report.forecast.overdueReceivableCents} />
            <Line label="A pagar atrasado"
              cents={report.forecast.overduePayableCents} />
            <Line label="A receber vencendo hoje"
              cents={report.forecast.dueTodayReceivableCents} />
            <Line label="A pagar vencendo hoje"
              cents={report.forecast.dueTodayPayableCents} />
            <Line label="A pagar aberto no fim do mês"
              cents={report.openAtPeriodEnd.payableCents} />
            <Line label="A receber aberto no fim do mês"
              cents={report.openAtPeriodEnd.receivableCents} />
            <p className="mt-2 text-xs text-[#7a5c44]">
              {report.forecast.note}
            </p>
            <ul className="mt-2 space-y-1 text-sm">
              {(report.forecast.buckets ?? []).slice(0, 14)
                .map((b: any) => (
                  <li key={b.date}
                    className="flex justify-between gap-3">
                    <span>{fmtDate(b.date)}</span>
                    <span className="text-[#7a5c44]">
                      +{brl(b.receivableCents)} /{" "}
                      −{brl(b.payableCents)}
                    </span>
                    <strong>{brl(b.projectedBalanceCents)}</strong>
                  </li>))}
            </ul>
          </section>

          <section className={`${cardCls} mt-3`}>
            <h3 className="font-bold">
              Margem por encomenda entregue
            </h3>
            <p className="mt-1 text-sm text-[#7a5c44]">
              Margem de contribuição: receita líquida − CMV −
              perdas atribuíveis − taxas reais − entrega
              registrada. Despesas indiretas ficam no resultado do
              período, sem rateio forçado.
            </p>
            {(report.orders ?? []).length === 0 ? (
              <p className="mt-2 text-sm text-[#7a5c44]">
                Nenhuma encomenda entregue neste mês.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {report.orders.map((o: any) => (
                  <li key={o.orderId}
                    className="rounded-xl border border-[#f0e2d0]
                      p-3 text-sm">
                    <p className="flex justify-between gap-3">
                      <strong>{o.label} · {o.customerName}</strong>
                      <strong>{brl(o.marginCents)}</strong>
                    </p>
                    <p className="mt-1 text-[#7a5c44]">
                      Receita {brl(o.revenueCents)} · CMV{" "}
                      {brl(o.cmvCents)} · perdas {brl(o.lossCents)}
                      {" · taxas "}{brl(o.feeCents)} · entrega{" "}
                      {brl(o.deliveryCostCents)}
                    </p>
                    <p className="mt-1 font-medium">
                      {o.marginLabel}
                    </p>
                  </li>))}
              </ul>)}
          </section>

          <section className={`${cardCls} mt-3`}>
            <h3 className="font-bold">Margem por produto</h3>
            <p className="mt-1 text-sm text-[#7a5c44]">
              Itens congelados das encomendas entregues; CMV,
              perdas e taxas rateados pela receita do item
              (estimativa rotulada).
            </p>
            {(report.products ?? []).length === 0 ? (
              <p className="mt-2 text-sm text-[#7a5c44]">
                Nenhum produto entregue neste mês.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {report.products.map((p: any) => (
                  <li key={p.productKey}
                    className="rounded-xl border border-[#f0e2d0]
                      p-3 text-sm">
                    <p className="flex justify-between gap-3">
                      <strong>
                        {p.name}
                        {p.variantName ? ` — ${p.variantName}` : ""}
                      </strong>
                      <strong>{brl(p.marginCents)}</strong>
                    </p>
                    <p className="mt-1 text-[#7a5c44]">
                      Qtd. {p.quantity} · receita{" "}
                      {brl(p.revenueCents)} · custo rateado{" "}
                      {brl(p.costCents)}
                    </p>
                    <p className="mt-1 font-medium">
                      {p.marginLabel}
                    </p>
                  </li>))}
              </ul>)}
          </section>
        </>
      )}

      <section className={`${cardCls} mt-3`}>
        <h3 className="font-bold">Fechamento de período</h3>
        <p className="mt-1 text-sm text-[#7a5c44]">
          Fechar congela saldos e o relatório do mês e trava
          lançamento com data no período. Correção é estorno
          datado no período aberto. Reabrir é só do owner, com
          motivo e auditoria.
        </p>
        {isAdmin && !monthClosing && (
          <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
            <input className={inputCls} value={closeReason}
              placeholder="Motivo do fechamento (opcional)"
              onChange={(e) => setCloseReason(e.target.value)} />
            <button type="button" disabled={busy} className={btnCls}
              onClick={() => after(() => api(
                "/api/finance/period-closings", {
                  method: "POST",
                  body: JSON.stringify({
                    month,
                    reason: closeReason || null,
                    idempotencyKey: newKey("fechar"),
                  }),
                }), `Mês ${month} fechado e congelado.`)}>
              Fechar {month}
            </button>
          </div>)}
        {monthClosing && isOwner && (
          <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
            <input className={inputCls} value={reopenReason}
              placeholder="Motivo da reabertura (obrigatório)"
              onChange={(e) => setReopenReason(e.target.value)} />
            <button type="button" disabled={busy || !reopenReason}
              className={btnCls}
              onClick={() => after(() => api(
                `/api/finance/period-closings/${monthClosing.id}/reopen`,
                {
                  method: "POST",
                  body: JSON.stringify({ reason: reopenReason }),
                }), `Mês ${month} reaberto com motivo auditado.`)}>
              Reabrir {month}
            </button>
          </div>)}
        {monthClosing && !isOwner && (
          <p className="mt-2 text-sm text-[#7a5c44]">
            Mês fechado. Só o owner reabre, com motivo.
          </p>)}
        <ul className="mt-3 space-y-1 text-sm">
          {closings.map((c: any) => (
            <li key={c.id} className="flex flex-wrap
              justify-between gap-2 rounded-xl border
              border-[#f0e2d0] p-2.5">
              <span><strong>{c.month}</strong> · {c.status}
                {c.closeReason ? ` · ${c.closeReason}` : ""}
                {c.reopenReason
                  ? ` · reaberto: ${c.reopenReason}` : ""}
              </span>
              <span className="text-[#7a5c44]">
                saldo congelado{" "}
                {brl(c.balancesSnapshot?.closingBalanceCents)}
              </span>
            </li>))}
        </ul>

        {isAdmin && (
          <form className="mt-4 border-t border-[#f0e2d0] pt-3"
            onSubmit={(ev) => {
              ev.preventDefault();
              after(() => api(
                "/api/finance/period-closings/corrections", {
                  method: "POST",
                  body: JSON.stringify({
                    settlementId: correction.settlementId,
                    reason: correction.reason,
                    idempotencyKey: newKey("correcao"),
                  }),
                }),
              "Correção lançada como estorno no período aberto.");
            }}>
            <h4 className="font-semibold">
              Corrigir baixa de período fechado
            </h4>
            <p className="mt-1 text-sm text-[#7a5c44]">
              Estorno datado hoje (período aberto) referenciando a
              baixa original; o mês fechado não muda.
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <select required className={inputCls}
                value={correction.settlementId}
                onChange={(e) => setCorrection({
                  ...correction, settlementId: e.target.value })}>
                <option value="">Selecione a baixa…</option>
                {settlements.map((s: any) => (
                  <option key={s.id} value={s.id}>
                    {s.direction === "entrada" ? "Entrada" : "Saída"}
                    {" "}{brl(s.amountCents)} ·{" "}
                    {s.description ?? s.accountName ?? "baixa"}
                  </option>))}
              </select>
              <input required className={inputCls}
                value={correction.reason}
                placeholder="Motivo da correção"
                onChange={(e) => setCorrection({
                  ...correction, reason: e.target.value })} />
            </div>
            <button disabled={busy} className={`${btnCls} mt-2`}>
              Lançar correção
            </button>
          </form>)}
      </section>

      <section className={`${cardCls} mt-3`}>
        <h3 className="font-bold">Migração antiga (transactions)</h3>
        <p className="mt-1 text-sm text-[#7a5c44]">
          Lançamentos do sistema anterior entram por staging
          conferido (script <code>migrate:orbe-finance</code> ou
          API): aberto vira título, pago vira baixa, vínculo com
          pedido casa com o pagamento da encomenda sem duplicar e
          exemplo nunca migra como dado real.
        </p>
        {legacy && (
          <>
            <ul className="mt-2 space-y-1 text-sm">
              {(legacy.summary ?? []).map((s: any, i: number) => (
                <li key={i} className="flex justify-between gap-3">
                  <span>{s.status} · {s.kind}
                    {s.isPaid ? " · pago" : " · aberto"}
                    {s.isExample ? " · exemplo" : ""} ({s.count})
                  </span>
                  <strong>{brl(s.amountCents)}</strong>
                </li>))}
            </ul>
            {(legacy.pendencies ?? []).length > 0 && (
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm
                text-[#7a4a21]">
                {legacy.pendencies.slice(0, 10).map((p: any) => (
                  <li key={p.legacyId}>
                    {p.legacyId}: {(p.issues ?? []).join("; ")}
                  </li>))}
              </ul>)}
          </>)}
        {isAdmin && (
          <button type="button" disabled={busy}
            className={`${btnCls} mt-3`}
            onClick={() => after(() => api(
              "/api/finance/legacy/migrate", {
                method: "POST", body: JSON.stringify({}),
              }).then((r: any) => {
                if (r.checks && !r.checks.every((c: any) => c.ok)) {
                  throw new Error("Migração com conferência "
                    + "divergente: veja o relatório de pendências.");
                }
                return r;
              }),
            "Migração antiga executada; repetir não duplica.")}>
            Migrar staging pendente
          </button>)}
      </section>
    </>
  );
}
