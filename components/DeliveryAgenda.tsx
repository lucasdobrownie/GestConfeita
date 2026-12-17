"use client";
import { useCallback, useEffect, useState } from "react";
import { ModuleNav, api, inputCls } from "@/components/Nav";
import { brl } from "@/components/SalesOrderEditor";

/**
 * Agenda de entregas/retiradas e filas de atenção (Fase 5, etapa 3):
 * dia/semana no fuso da empresa, atrasadas, sinal/saldo/reembolso
 * pendentes, orçamentos vencendo, aniversários e notificações
 * internas deduplicadas. Aniversário é alerta, não campanha.
 */
const STATUS_LABEL: Record<string, string> = {
  orcamento: "Orçamento emitido", aguardando_sinal: "Aguardando sinal",
  confirmado: "Confirmado", em_producao: "Em produção",
  pronto: "Pronto", entregue: "Entregue", cancelado: "Cancelado",
};
const NOTIFICATION_LABEL: Record<string, string> = {
  orcamento_vencendo: "Orçamento vencendo",
  sinal_pendente: "Sinal pendente", entrega_hoje: "Entrega hoje",
  entrega_atrasada: "Entrega atrasada",
  estoque_insuficiente: "Estoque insuficiente",
  aniversario_cliente: "Aniversário", saldo_pendente: "Saldo pendente",
  reembolso_pendente: "Reembolso pendente",
};
const fmtTime = (iso: string | null) => iso
  ? new Date(iso).toLocaleTimeString("pt-BR",
    { hour: "2-digit", minute: "2-digit" })
  : "sem horário";
const fmtDay = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("pt-BR", {
    timeZone: "UTC", weekday: "short", day: "2-digit", month: "2-digit",
  });
};
function shiftKey(key: string, days: number) {
  const [y, m, d] = key.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

function OrderCard({ order }: { order: any }) {
  return (
    <li className="rounded-2xl bg-white p-3 text-sm shadow-sm">
      <p className="flex flex-wrap justify-between gap-2 font-bold">
        <span>{order.orderLabel ?? order.quoteLabel ?? "Documento"}</span>
        <span>{brl(order.totalAmount)}</span>
      </p>
      <p className="opacity-75">
        {order.customerName} · {STATUS_LABEL[order.status]
          ?? order.status}
        {order.isOverdue ? " · ATRASADO" : ""}
      </p>
      <p className="opacity-75">
        {order.fulfillment === "entrega" ? "Entrega" : "Retirada"}
        {" · "}{fmtTime(order.scheduledStartAt)}
        {order.scheduledEndAt
          ? `–${fmtTime(order.scheduledEndAt)}` : ""}
        {order.depositPendingAmount > 0
          ? ` · falta sinal ${brl(order.depositPendingAmount)}` : ""}
        {order.balanceAmount > 0
          && ["pronto", "entregue"].includes(order.status)
          ? ` · saldo ${brl(order.balanceAmount)}` : ""}
        {order.refundPendingAmount > 0
          ? ` · reembolso ${brl(order.refundPendingAmount)}` : ""}
      </p>
    </li>
  );
}

function Queue({ title, items }: { title: string; items: any[] }) {
  if (!items.length) return null;
  return (
    <section className="mt-6">
      <h2 className="text-lg font-bold">{title} ({items.length})</h2>
      <ul className="mt-2 grid gap-2 sm:grid-cols-2">
        {items.map((order) => <OrderCard key={order.id} order={order} />)}
      </ul>
    </section>
  );
}

export default function DeliveryAgenda() {
  const [agenda, setAgenda] = useState<any | null>(null);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [unread, setUnread] = useState(0);
  const [from, setFrom] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [birthdayLink, setBirthdayLink] = useState<any | null>(null);

  const load = useCallback(async () => {
    try {
      const params = from ? `?from=${from}` : "";
      const [agendaData, notificationData] = await Promise.all([
        api(`/api/sales/agenda${params}`),
        api("/api/notifications?pageSize=50"),
      ]);
      setAgenda(agendaData);
      setNotifications(notificationData.items);
      setUnread(notificationData.unreadCount);
    } catch (e: any) { setErr(e.message); }
  }, [from]);
  useEffect(() => { load(); }, [load]);

  async function markRead(id: string) {
    try {
      await api(`/api/notifications/${id}/read`, {
        method: "POST", body: JSON.stringify({ read: true }),
      });
      await load();
    } catch (e: any) { setErr(e.message); }
  }
  async function markAllRead() {
    try {
      await api("/api/notifications/read-all", { method: "POST" });
      await load();
    } catch (e: any) { setErr(e.message); }
  }
  async function prepareBirthday(customerId: string) {
    setErr(""); setBirthdayLink(null);
    try {
      const result = await api(`/api/customers/${customerId}/messages`, {
        method: "POST",
        body: JSON.stringify({
          templateKey: "aniversario",
          idempotencyKey: globalThis.crypto?.randomUUID?.()
            ?? `aniv-${Date.now()}`,
        }),
      });
      setBirthdayLink(result);
      setMsg("Mensagem de aniversário preparada (nada foi enviado).");
    } catch (e: any) { setErr(e.message); }
  }

  const canWrite = agenda
    && ["owner", "admin", "member"].includes(agenda.role);

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · NÚCLEO OPERACIONAL
        </p>
        <h1 className="text-3xl font-bold">Agenda</h1>
        <p className="text-sm opacity-70">
          Entregas e retiradas no fuso da empresa
          {agenda ? ` (${agenda.timezone})` : ""}, filas de atenção e
          notificações internas.
          {unread > 0 ? ` ${unread} notificação(ões) não lida(s).` : ""}
        </p>
      </header>
      <ModuleNav active="agenda" />
      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}
      {!agenda ? <p>Carregando…</p> : (<>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <button type="button"
            onClick={() => setFrom(shiftKey(agenda.from, -7))}
            className="rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
            ← Semana anterior
          </button>
          <button type="button" onClick={() => setFrom(null)}
            className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
            Hoje
          </button>
          <button type="button"
            onClick={() => setFrom(shiftKey(agenda.from, 7))}
            className="rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
            Próxima semana →
          </button>
          <input type="date" aria-label="A partir de" className={inputCls}
            style={{ width: "auto" }} value={agenda.from}
            onChange={(e) => setFrom(e.target.value || null)} />
        </div>

        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {agenda.days.map((day: any) => (
            <section key={day.date}
              className={`rounded-3xl p-4 shadow-sm ${day.isToday ? "bg-[#fff1de] ring-2 ring-[#c47b3a]" : "bg-[#fff8ef]"}`}>
              <h2 className="font-bold capitalize">
                {fmtDay(day.date)}{day.isToday ? " · hoje" : ""}
              </h2>
              <p className="text-xs opacity-70">
                {day.deliveries} entrega(s) · {day.pickups} retirada(s)
              </p>
              {day.items.length === 0
                ? <p className="mt-2 text-sm opacity-60">Nada agendado.</p>
                : (
                  <ul className="mt-2 grid gap-2">
                    {day.items.map((order: any) => (
                      <OrderCard key={order.id} order={order} />
                    ))}
                  </ul>
                )}
            </section>
          ))}
        </div>

        <Queue title="Atrasadas" items={agenda.queues.atrasadas} />
        <Queue title="Aguardando sinal"
          items={agenda.queues.aguardandoSinal} />
        <Queue title="Saldos pendentes"
          items={agenda.queues.saldosPendentes} />
        <Queue title="Reembolsos pendentes"
          items={agenda.queues.reembolsosPendentes} />
        <Queue title="Orçamentos vencendo"
          items={agenda.queues.orcamentosVencendo} />
        <Queue title="Falta estoque"
          items={agenda.queues.estoquePendente ?? []} />
        <Queue title="Sem data agendada" items={agenda.queues.semData} />

        {agenda.queues.aniversarios.length > 0 && (
          <section className="mt-6">
            <h2 className="text-lg font-bold">
              Aniversários próximos ({agenda.queues.aniversarios.length})
            </h2>
            <ul className="mt-2 grid gap-2 sm:grid-cols-2">
              {agenda.queues.aniversarios.map((a: any) => (
                <li key={a.customerId}
                  className="rounded-2xl bg-white p-3 text-sm shadow-sm">
                  <p className="font-bold">{a.name}</p>
                  <p className="opacity-75">
                    {a.inDays === 0 ? "Hoje"
                      : `Em ${a.inDays} dia(s)`}
                    {" · "}{a.date.split("-").reverse().join("/")}
                  </p>
                  {canWrite && (a.hasMarketingConsent ? (
                    <button type="button"
                      onClick={() => prepareBirthday(a.customerId)}
                      className="mt-1 rounded-full border border-[#e5d5c3] bg-white px-3 py-1 text-xs font-semibold">
                      Preparar mensagem
                    </button>
                  ) : (
                    <p className="mt-1 text-xs opacity-70">
                      Sem consentimento de marketing registrado.
                    </p>
                  ))}
                </li>
              ))}
            </ul>
            {birthdayLink && (
              <div className="mt-3 rounded-2xl bg-[#fff8ef] p-4 text-sm">
                <p className="whitespace-pre-wrap">
                  {birthdayLink.message.text}
                </p>
                <a href={birthdayLink.whatsappUrl} target="_blank"
                  rel="noreferrer"
                  className="mt-3 inline-block rounded-full bg-[#1f7a3d] px-5 py-2.5 font-bold text-white">
                  Abrir no WhatsApp
                </a>
              </div>
            )}
          </section>
        )}

        <section className="mt-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-bold">
              Notificações{unread > 0 ? ` (${unread} não lidas)` : ""}
            </h2>
            {canWrite && unread > 0 && (
              <button type="button" onClick={markAllRead}
                className="rounded-full bg-white px-4 py-2 text-sm font-semibold shadow-sm">
                Marcar todas como lidas
              </button>
            )}
          </div>
          {notifications.length === 0 ? (
            <p className="mt-2 text-sm opacity-70">
              Nenhuma notificação ativa. Orçamentos vencendo, sinais,
              entregas, saldos e aniversários aparecem aqui sem duplicar.
            </p>
          ) : (
            <ul className="mt-2 grid gap-2">
              {notifications.map((n: any) => (
                <li key={n.id}
                  className={`rounded-2xl p-3 text-sm shadow-sm ${n.readAt ? "bg-white opacity-70" : "bg-[#fff1de]"}`}>
                  <p className="flex flex-wrap justify-between gap-2 font-bold">
                    <span>{n.title}</span>
                    <span className="text-xs font-semibold opacity-70">
                      {NOTIFICATION_LABEL[n.type] ?? n.type}
                    </span>
                  </p>
                  {n.body && <p className="opacity-80">{n.body}</p>}
                  {canWrite && !n.readAt && (
                    <button type="button" onClick={() => markRead(n.id)}
                      className="mt-1 rounded-full border border-[#e5d5c3] bg-white px-3 py-1 text-xs font-semibold">
                      Marcar como lida
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </>)}
    </div>
  );
}
