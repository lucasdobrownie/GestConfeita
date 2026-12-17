"use client";
import { useCallback, useEffect, useState } from "react";
import { ModuleNav, inputCls, labelCls } from "@/components/Nav";

const STATUS_LABEL: Record<string, string> = {
  ativo: "Ativo", inativo: "Inativo", bloqueado: "Bloqueado",
};
const SOURCE_LABEL: Record<string, string> = {
  manual: "Manual", indicacao: "Indicação", instagram: "Instagram",
  whatsapp: "WhatsApp", loja: "Loja", migracao: "Migração", outro: "Outro",
};
const KIND_LABEL: Record<string, string> = {
  whatsapp: "WhatsApp", telefone: "Telefone", email: "E-mail",
};

async function apiFull(path: string, init?: RequestInit) {
  const r = await fetch(path, {
    headers: { "content-type": "application/json" }, ...init,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err: any = new Error(
      data.message || data.error || "Erro ao salvar.");
    err.code = data.error; err.details = data.details;
    throw err;
  }
  return data;
}

const emptyContact = () => ({
  kind: "whatsapp", value: "", isPrimary: false, canMessage: true,
  notes: "",
});
const emptyAddress = () => ({
  label: "Principal", zipCode: "", street: "", number: "",
  complement: "", district: "", city: "", state: "", reference: "",
  isDefault: false,
});
const emptyForm = () => ({
  personType: "fisica", name: "", legalName: "", document: "",
  status: "ativo", source: "manual",
  birthdayDay: "", birthdayMonth: "", birthdayYear: "",
  preferences: "", dietaryRestrictions: "", notes: "", tagsText: "",
  marketingConsent: false, marketingConsentSource: "",
  privacyNoticeAck: false,
  contacts: [{ ...emptyContact(), isPrimary: true }] as any[],
  addresses: [] as any[],
});

function birthdayText(c: any) {
  if (!c.birthdayDay || !c.birthdayMonth) return null;
  const dd = String(c.birthdayDay).padStart(2, "0");
  const mm = String(c.birthdayMonth).padStart(2, "0");
  return c.birthdayYear ? `${dd}/${mm}/${c.birthdayYear}` : `${dd}/${mm}`;
}

export default function Customers() {
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [role, setRole] = useState("");
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [form, setForm] = useState<any>(emptyForm());
  const [busy, setBusy] = useState(false);
  const [dupMatches, setDupMatches] = useState<any[] | null>(null);
  const [settings, setSettings] = useState<any | null>(null);
  const [settingsForm, setSettingsForm] = useState<any>(null);
  const [settingsIsDefault, setSettingsIsDefault] = useState(false);

  const canWrite = ["owner", "admin", "member"].includes(role);
  const isAdmin = ["owner", "admin"].includes(role);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        q, page: String(page), pageSize: "20",
      });
      if (statusFilter) params.set("status", statusFilter);
      const d = await apiFull(`/api/customers?${params}`);
      setItems(d.items); setTotal(d.total); setRole(d.role ?? "");
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [q, page, statusFilter]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    apiFull("/api/sales/settings").then((d) => {
      setSettings(d.settings);
      setSettingsIsDefault(d.isDefault);
      setSettingsForm({
        ...d.settings,
        messageTemplatesText: JSON.stringify(
          d.settings.messageTemplates ?? {}, null, 2),
      });
      if (d.role) setRole((r) => r || d.role);
    }).catch(() => {});
  }, []);

  const set = (k: string, v: any) =>
    setForm((f: any) => ({ ...f, [k]: v }));
  const strOrNull = (v: any) =>
    v === "" || v === undefined || v === null ? null : v;
  const intOrNull = (v: any) =>
    v === "" || v === undefined || v === null ? null : Number(v);

  function startNew() {
    setEditing(null); setDetail(null); setForm(emptyForm());
    setErr(""); setMsg(""); setDupMatches(null);
  }
  async function openDetail(item: any) {
    setErr(""); setMsg("");
    try {
      const d = await apiFull(`/api/customers/${item.id}`);
      setDetail(d); setEditing(null);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e: any) { setErr(e.message); }
  }
  function startEdit(d: any) {
    setEditing(d); setDetail(null); setDupMatches(null);
    setForm({
      personType: d.personType ?? "fisica", name: d.name ?? "",
      legalName: d.legalName ?? "",
      document: d.documentFormatted ?? "",
      status: d.status ?? "ativo", source: d.source ?? "manual",
      birthdayDay: d.birthdayDay ?? "", birthdayMonth: d.birthdayMonth ?? "",
      birthdayYear: d.birthdayYear ?? "",
      preferences: d.preferences ?? "",
      dietaryRestrictions: d.dietaryRestrictions ?? "",
      notes: d.notes ?? "", tagsText: (d.tags ?? []).join(", "),
      marketingConsent: !!d.marketingConsentAt,
      marketingConsentSource: d.marketingConsentSource ?? "",
      privacyNoticeAck: !!d.privacyNoticeAckAt,
      contacts: (d.contacts ?? []).map((c: any) => ({
        kind: c.kind, value: c.value, isPrimary: c.isPrimary,
        canMessage: c.canMessage, notes: c.notes ?? "",
      })),
      addresses: (d.addresses ?? []).map((a: any) => ({
        label: a.label, zipCode: a.zipCode ?? "", street: a.street ?? "",
        number: a.number ?? "", complement: a.complement ?? "",
        district: a.district ?? "", city: a.city ?? "",
        state: a.state ?? "", reference: a.reference ?? "",
        isDefault: a.isDefault,
      })),
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function payload(confirmDuplicate: boolean) {
    return {
      personType: form.personType, name: form.name,
      legalName: strOrNull(form.legalName),
      document: strOrNull(form.document),
      status: form.status, source: form.source,
      birthdayDay: intOrNull(form.birthdayDay),
      birthdayMonth: intOrNull(form.birthdayMonth),
      birthdayYear: intOrNull(form.birthdayYear),
      preferences: strOrNull(form.preferences),
      dietaryRestrictions: strOrNull(form.dietaryRestrictions),
      notes: strOrNull(form.notes),
      tags: String(form.tagsText ?? "").split(",")
        .map((s: string) => s.trim()).filter(Boolean),
      marketingConsent: !!form.marketingConsent,
      marketingConsentSource: strOrNull(form.marketingConsentSource),
      privacyNoticeAck: !!form.privacyNoticeAck,
      contacts: form.contacts
        .filter((c: any) => c.value?.trim())
        .map((c: any) => ({
          kind: c.kind, value: c.value.trim(),
          isPrimary: !!c.isPrimary, canMessage: c.canMessage !== false,
          notes: strOrNull(c.notes),
        })),
      addresses: form.addresses
        .filter((a: any) => a.street?.trim() || a.city?.trim()
          || a.zipCode?.trim())
        .map((a: any) => ({
          label: a.label?.trim() || "Principal",
          zipCode: strOrNull(a.zipCode), street: strOrNull(a.street),
          number: strOrNull(a.number),
          complement: strOrNull(a.complement),
          district: strOrNull(a.district), city: strOrNull(a.city),
          state: strOrNull(a.state), reference: strOrNull(a.reference),
          isDefault: !!a.isDefault,
        })),
      confirmDuplicate,
    };
  }

  async function submit(confirmDuplicate = false) {
    if (busy) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const saved = editing
        ? await apiFull(`/api/customers/${editing.id}`, {
          method: "PUT", body: JSON.stringify(payload(confirmDuplicate)),
        })
        : await apiFull("/api/customers", {
          method: "POST", body: JSON.stringify(payload(confirmDuplicate)),
        });
      setMsg(editing ? "Cliente atualizado." : "Cliente criado.");
      setDupMatches(null);
      setEditing(null); setForm(emptyForm()); setDetail(saved);
      await load();
    } catch (e: any) {
      if (e.code === "cliente_duplicado" && e.details?.matches) {
        setDupMatches(e.details.matches);
      }
      setErr(e.message);
    }
    setBusy(false);
  }

  async function remove(item: any) {
    if (!confirm(`Excluir “${item.name}”? Ele sai das listas, mas o `
      + "histórico é preservado.")) return;
    try {
      await apiFull(`/api/customers/${item.id}`, { method: "DELETE" });
      setMsg("Cliente excluído."); setDetail(null); await load();
    } catch (e: any) { setErr(e.message); }
  }

  async function anonymize(item: any) {
    const reason = prompt(
      "Anonimizar apaga nome, documento, contatos, endereços, "
      + "preferências e aniversário de forma irreversível, preservando "
      + "os documentos históricos. Motivo (obrigatório):");
    if (!reason?.trim()) return;
    if (!confirm(`Confirmar a anonimização de “${item.name}”?`)) return;
    try {
      const d = await apiFull(`/api/customers/${item.id}/anonymize`, {
        method: "POST",
        body: JSON.stringify({ confirm: true, reason: reason.trim() }),
      });
      setMsg("Cliente anonimizado."); setDetail(d); await load();
    } catch (e: any) { setErr(e.message); }
  }

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !settingsForm) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      let templates = {};
      try {
        templates = JSON.parse(settingsForm.messageTemplatesText || "{}");
      } catch {
        throw new Error("Modelos de mensagem: JSON inválido.");
      }
      const d = await apiFull("/api/sales/settings", {
        method: "PUT",
        body: JSON.stringify({
          timezone: settingsForm.timezone,
          quoteValidityDays: Number(settingsForm.quoteValidityDays),
          depositRequiredPct: Number(settingsForm.depositRequiredPct),
          depositMinAmount: Number(settingsForm.depositMinAmount),
          defaultDeliveryFee: Number(settingsForm.defaultDeliveryFee),
          discountLimitPct: Number(settingsForm.discountLimitPct),
          allowConfirmWithShortage:
            !!settingsForm.allowConfirmWithShortage,
          allowDeliveryWithBalance:
            !!settingsForm.allowDeliveryWithBalance,
          quoteTerms: strOrNull(settingsForm.quoteTerms),
          cancellationTerms: strOrNull(settingsForm.cancellationTerms),
          messageTemplates: templates,
          quoteExpiringNoticeDays:
            Number(settingsForm.quoteExpiringNoticeDays ?? 2),
          birthdayNoticeDays:
            Number(settingsForm.birthdayNoticeDays ?? 7),
        }),
      });
      setSettings(d.settings); setSettingsIsDefault(false);
      setSettingsForm({
        ...d.settings,
        messageTemplatesText: JSON.stringify(
          d.settings.messageTemplates ?? {}, null, 2),
      });
      setMsg("Configurações de venda salvas.");
    } catch (e2: any) { setErr(e2.message); }
    setBusy(false);
  }

  const dupHasDocument = (dupMatches ?? []).some(
    (m) => m.matchedBy?.includes("documento"));

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · VENDAS
        </p>
        <h1 className="text-3xl font-bold">Clientes</h1>
        <p className="text-sm opacity-70">
          Ambiente privado de desenvolvimento — Fase 5, etapa 1.
        </p>
      </header>
      <ModuleNav active="customers" />

      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      {dupMatches && (
        <section className="mb-6 rounded-3xl border border-amber-300 bg-amber-50 p-4 sm:p-6">
          <h2 className="mb-2 font-bold">Cadastro já existente?</h2>
          <p className="mb-3 text-sm">
            {dupHasDocument
              ? "O CPF/CNPJ já pertence a um cliente desta empresa e "
                + "documento não é compartilhável. Use o cadastro abaixo."
              : "O telefone/e-mail já é usado por outro cliente. Se for "
                + "a mesma pessoa, use o cadastro abaixo; se for contato "
                + "compartilhado (ex.: telefone da família), confirme."}
          </p>
          <ul className="mb-3 grid gap-2">
            {dupMatches.map((m) => (
              <li key={m.customerId}
                className="rounded-2xl bg-white p-3 text-sm">
                <strong>{m.name}</strong> · {STATUS_LABEL[m.status] ?? m.status}
                {m.documentMasked && <> · {m.documentMasked}</>}
                {" "}· coincide em: {m.matchedBy.map(
                  (k: string) => k === "documento"
                    ? "documento" : KIND_LABEL[k] ?? k).join(", ")}
                <button type="button"
                  onClick={() => { setDupMatches(null); openDetail({ id: m.customerId }); }}
                  className="ml-2 font-semibold text-[#c47b3a] underline">
                  Abrir cadastro
                </button>
              </li>
            ))}
          </ul>
          {!dupHasDocument && (
            <button type="button" disabled={busy}
              onClick={() => submit(true)}
              className="rounded-full bg-[#3b2416] px-5 py-2.5 text-sm font-bold text-white disabled:opacity-50">
              É contato compartilhado — cadastrar mesmo assim
            </button>
          )}
        </section>
      )}

      {detail && (
        <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-xl font-bold">{detail.name}</h2>
              <p className="text-sm opacity-75">
                {detail.personType === "juridica"
                  ? "Pessoa jurídica" : "Pessoa física"}
                {" · "}{STATUS_LABEL[detail.status] ?? detail.status}
                {" · origem: "}{SOURCE_LABEL[detail.source] ?? detail.source}
                {detail.documentFormatted
                  && <> · {detail.documentFormatted}</>}
                {birthdayText(detail)
                  && <> · aniversário {birthdayText(detail)}</>}
              </p>
              {detail.legalName && (
                <p className="text-sm opacity-75">{detail.legalName}</p>)}
              {(detail.tags ?? []).length > 0 && (
                <p className="mt-1 flex flex-wrap gap-1">
                  {detail.tags.map((t: string) => (
                    <span key={t}
                      className="rounded-full bg-[#fff3e2] px-2 py-0.5 text-xs font-semibold">
                      {t}
                    </span>))}
                </p>)}
            </div>
            <button type="button" onClick={() => setDetail(null)}
              className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
              Fechar
            </button>
          </div>

          {detail.anonymizedAt ? (
            <p className="mt-4 rounded-2xl bg-[#fff8ef] p-3 text-sm">
              Cliente anonimizado em{" "}
              {new Date(detail.anonymizedAt).toLocaleDateString("pt-BR")}.
              Dados pessoais foram removidos; documentos históricos são
              preservados.
            </p>
          ) : (
            <>
              <h3 className="mt-4 font-bold">Contatos</h3>
              {detail.contacts?.length ? (
                <ul className="grid gap-1 text-sm">
                  {detail.contacts.map((c: any) => (
                    <li key={c.id}>
                      {KIND_LABEL[c.kind] ?? c.kind}: {c.displayValue}
                      {c.isPrimary && " · principal"}
                      {c.isShared && " · compartilhado"}
                      {!c.canMessage && " · não enviar mensagens"}
                      {c.notes && ` · ${c.notes}`}
                    </li>))}
                </ul>
              ) : <p className="text-sm opacity-70">Sem contato cadastrado.</p>}

              <h3 className="mt-4 font-bold">Endereços</h3>
              {detail.addresses?.length ? (
                <ul className="grid gap-1 text-sm">
                  {detail.addresses.map((a: any) => (
                    <li key={a.id}>
                      <strong>{a.label}</strong>
                      {a.isDefault && " (padrão)"}:{" "}
                      {[a.street, a.number, a.complement, a.district,
                        a.city, a.state, a.zipCode]
                        .filter(Boolean).join(", ") || "sem detalhes"}
                      {a.reference && ` · ref.: ${a.reference}`}
                    </li>))}
                </ul>
              ) : <p className="text-sm opacity-70">Sem endereço cadastrado.</p>}

              {detail.preferences && (
                <p className="mt-4 text-sm">
                  <strong>Preferências:</strong> {detail.preferences}</p>)}
              {detail.dietaryRestrictions && (
                <p className="mt-1 text-sm">
                  <strong>Restrições alimentares:</strong>{" "}
                  {detail.dietaryRestrictions}</p>)}
              {detail.notes && (
                <p className="mt-1 text-sm">
                  <strong>Observações:</strong> {detail.notes}</p>)}
              <p className="mt-3 text-sm opacity-75">
                Marketing: {detail.marketingConsentAt
                  ? `consentido em ${new Date(detail.marketingConsentAt)
                    .toLocaleDateString("pt-BR")}`
                    + (detail.marketingConsentSource
                      ? ` (${detail.marketingConsentSource})` : "")
                  : "sem consentimento"}
                {" · "}Aviso de privacidade: {detail.privacyNoticeAckAt
                  ? `registrado em ${new Date(detail.privacyNoticeAckAt)
                    .toLocaleDateString("pt-BR")}`
                  : "não registrado"}
              </p>
            </>
          )}

          <h3 className="mt-4 font-bold">Histórico</h3>
          {detail.history?.ordersCount || detail.history?.quotesCount ? (
            <>
              <p className="text-sm opacity-75">
                {detail.history.quotesCount} orçamento(s) ·{" "}
                {detail.history.ordersCount} encomenda(s) ·{" "}
                {detail.history.deliveredCount} entregue(s) ·{" "}
                {detail.history.cancelledCount} cancelada(s)
              </p>
              <p className="text-sm opacity-75">
                Total comprado (entregues):{" "}
                {detail.history.totalSpent?.toLocaleString("pt-BR",
                  { style: "currency", currency: "BRL" }) ?? "—"}
                {" · "}Saldo em aberto:{" "}
                {detail.history.openBalance?.toLocaleString("pt-BR",
                  { style: "currency", currency: "BRL" }) ?? "—"}
                {detail.history.lastOrderAt
                  ? ` · última encomenda em ${new Date(
                    detail.history.lastOrderAt)
                    .toLocaleDateString("pt-BR")}` : ""}
              </p>
              <p className="text-sm opacity-75">
                Pago líquido:{" "}
                {detail.history.totalPaid?.toLocaleString("pt-BR",
                  { style: "currency", currency: "BRL" }) ?? "—"}
                {detail.history.refundPending > 0
                  ? ` · reembolso pendente ${detail.history.refundPending
                    .toLocaleString("pt-BR",
                      { style: "currency", currency: "BRL" })}` : ""}
              </p>
              {detail.history.frequentProducts?.length > 0 && (
                <p className="text-sm opacity-75">
                  Frequentes: {detail.history.frequentProducts
                    .map((f: any) => f.name).join(", ")}
                </p>
              )}
              <ul className="mt-2 grid gap-1 text-sm">
                {(detail.history.recentDocuments ?? []).map((d: any) => (
                  <li key={d.id}>
                    <a className="underline"
                      href={d.documentKind === "encomenda"
                        ? "/encomendas" : "/orcamentos"}>
                      {d.orderLabel ?? d.quoteLabel ?? "Rascunho"}
                    </a>
                    {" · "}{d.status}
                    {" · "}{d.totalAmount?.toLocaleString("pt-BR",
                      { style: "currency", currency: "BRL" }) ?? "—"}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-sm opacity-75">
              Nenhum orçamento ou encomenda ainda. O histórico é
              montado automaticamente a partir dos documentos de
              venda, sem cadastro manual.
            </p>
          )}

          <div className="mt-4 flex flex-wrap gap-2">
            {canWrite && !detail.anonymizedAt && (
              <button type="button" onClick={() => startEdit(detail)}
                className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
                Editar
              </button>)}
            {isAdmin && (
              <a href={`/api/customers/${detail.id}/export`}
                className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
                Exportar dados (LGPD)
              </a>)}
            {isAdmin && !detail.anonymizedAt && (
              <button type="button" onClick={() => anonymize(detail)}
                className="rounded-full border border-amber-300 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-900">
                Anonimizar
              </button>)}
            {isAdmin && (
              <button type="button" onClick={() => remove(detail)}
                className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800">
                Excluir
              </button>)}
          </div>
        </section>
      )}

      {canWrite && (
        <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h2 className="mb-4 text-lg font-bold">
            {editing ? `Editar: ${editing.name}` : "Novo cliente"}
          </h2>
          <form onSubmit={(e) => { e.preventDefault(); submit(false); }}
            className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Nome *</label>
              <input required className={inputCls} value={form.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder="Ex.: Maria Silva" />
            </div>
            <div>
              <label className={labelCls}>Tipo de pessoa</label>
              <select className={inputCls} value={form.personType}
                onChange={(e) => set("personType", e.target.value)}>
                <option value="fisica">Pessoa física</option>
                <option value="juridica">Pessoa jurídica</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Razão social (se houver)</label>
              <input className={inputCls} value={form.legalName}
                onChange={(e) => set("legalName", e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>
                {form.personType === "juridica" ? "CNPJ" : "CPF"} (opcional)
              </label>
              <input className={inputCls} value={form.document}
                onChange={(e) => set("document", e.target.value)}
                inputMode="numeric" placeholder="Só se a pessoa informar" />
            </div>
            <div>
              <label className={labelCls}>Status</label>
              <select className={inputCls} value={form.status}
                onChange={(e) => set("status", e.target.value)}>
                {Object.entries(STATUS_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Origem</label>
              <select className={inputCls} value={form.source}
                onChange={(e) => set("source", e.target.value)}>
                {Object.entries(SOURCE_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>))}
              </select>
            </div>
            <fieldset className="sm:col-span-2">
              <legend className={labelCls}>
                Aniversário (dia e mês; ano opcional)
              </legend>
              <div className="grid grid-cols-3 gap-2">
                <input aria-label="Dia" type="number" min="1" max="31"
                  className={inputCls} placeholder="Dia"
                  value={form.birthdayDay}
                  onChange={(e) => set("birthdayDay", e.target.value)} />
                <input aria-label="Mês" type="number" min="1" max="12"
                  className={inputCls} placeholder="Mês"
                  value={form.birthdayMonth}
                  onChange={(e) => set("birthdayMonth", e.target.value)} />
                <input aria-label="Ano (opcional)" type="number"
                  min="1900" max="2100" className={inputCls}
                  placeholder="Ano (opcional)" value={form.birthdayYear}
                  onChange={(e) => set("birthdayYear", e.target.value)} />
              </div>
            </fieldset>

            <fieldset className="sm:col-span-2">
              <legend className={labelCls}>Contatos</legend>
              <div className="grid gap-2">
                {form.contacts.map((c: any, i: number) => (
                  <div key={i} className="grid gap-2 rounded-2xl bg-[#fff8ef] p-3 sm:grid-cols-[140px_1fr_auto]">
                    <select aria-label="Tipo de contato" className={inputCls}
                      value={c.kind}
                      onChange={(e) => set("contacts",
                        form.contacts.map((x: any, j: number) =>
                          j === i ? { ...x, kind: e.target.value } : x))}>
                      {Object.entries(KIND_LABEL).map(([v, l]) => (
                        <option key={v} value={v}>{l}</option>))}
                    </select>
                    <input aria-label="Valor do contato" className={inputCls}
                      value={c.value}
                      placeholder={c.kind === "email"
                        ? "nome@exemplo.com" : "(81) 99999-1234"}
                      onChange={(e) => set("contacts",
                        form.contacts.map((x: any, j: number) =>
                          j === i ? { ...x, value: e.target.value } : x))} />
                    <div className="flex flex-wrap items-center gap-3 text-sm">
                      <label className="flex items-center gap-1">
                        <input type="radio" name="primaryContact"
                          checked={!!c.isPrimary}
                          onChange={() => set("contacts",
                            form.contacts.map((x: any, j: number) =>
                              ({ ...x, isPrimary: j === i })))} />
                        Principal
                      </label>
                      <label className="flex items-center gap-1">
                        <input type="checkbox" checked={c.canMessage !== false}
                          onChange={(e) => set("contacts",
                            form.contacts.map((x: any, j: number) =>
                              j === i
                                ? { ...x, canMessage: e.target.checked }
                                : x))} />
                        Pode receber mensagem
                      </label>
                      <button type="button"
                        onClick={() => set("contacts",
                          form.contacts.filter(
                            (_: any, j: number) => j !== i))}
                        className="font-semibold text-red-700">
                        Remover
                      </button>
                    </div>
                  </div>
                ))}
                <button type="button"
                  onClick={() => set("contacts",
                    [...form.contacts, emptyContact()])}
                  className="justify-self-start rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold">
                  + Adicionar contato
                </button>
              </div>
            </fieldset>

            <fieldset className="sm:col-span-2">
              <legend className={labelCls}>Endereços</legend>
              <div className="grid gap-2">
                {form.addresses.map((a: any, i: number) => {
                  const setA = (k: string, v: any) => set("addresses",
                    form.addresses.map((x: any, j: number) =>
                      j === i ? { ...x, [k]: v } : x));
                  return (
                    <div key={i} className="grid gap-2 rounded-2xl bg-[#fff8ef] p-3 sm:grid-cols-2">
                      <div><label className={labelCls}>Rótulo</label>
                        <input className={inputCls} value={a.label}
                          onChange={(e) => setA("label", e.target.value)} /></div>
                      <div><label className={labelCls}>CEP</label>
                        <input className={inputCls} value={a.zipCode}
                          inputMode="numeric" placeholder="50000-000"
                          onChange={(e) => setA("zipCode", e.target.value)} /></div>
                      <div><label className={labelCls}>Rua</label>
                        <input className={inputCls} value={a.street}
                          onChange={(e) => setA("street", e.target.value)} /></div>
                      <div className="grid grid-cols-2 gap-2">
                        <div><label className={labelCls}>Número</label>
                          <input className={inputCls} value={a.number}
                            onChange={(e) => setA("number", e.target.value)} /></div>
                        <div><label className={labelCls}>Complemento</label>
                          <input className={inputCls} value={a.complement}
                            onChange={(e) => setA("complement", e.target.value)} /></div>
                      </div>
                      <div><label className={labelCls}>Bairro</label>
                        <input className={inputCls} value={a.district}
                          onChange={(e) => setA("district", e.target.value)} /></div>
                      <div className="grid grid-cols-[1fr_80px] gap-2">
                        <div><label className={labelCls}>Cidade</label>
                          <input className={inputCls} value={a.city}
                            onChange={(e) => setA("city", e.target.value)} /></div>
                        <div><label className={labelCls}>UF</label>
                          <input className={inputCls} value={a.state}
                            maxLength={2} placeholder="PE"
                            onChange={(e) => setA("state",
                              e.target.value.toUpperCase())} /></div>
                      </div>
                      <div><label className={labelCls}>Referência</label>
                        <input className={inputCls} value={a.reference}
                          onChange={(e) => setA("reference", e.target.value)} /></div>
                      <div className="flex flex-wrap items-center gap-3 text-sm">
                        <label className="flex items-center gap-1">
                          <input type="radio" name="defaultAddress"
                            checked={!!a.isDefault}
                            onChange={() => set("addresses",
                              form.addresses.map((x: any, j: number) =>
                                ({ ...x, isDefault: j === i })))} />
                          Padrão
                        </label>
                        <button type="button"
                          onClick={() => set("addresses",
                            form.addresses.filter(
                              (_: any, j: number) => j !== i))}
                          className="font-semibold text-red-700">
                          Remover
                        </button>
                      </div>
                    </div>
                  );
                })}
                <button type="button"
                  onClick={() => set("addresses",
                    [...form.addresses, {
                      ...emptyAddress(),
                      isDefault: form.addresses.length === 0,
                    }])}
                  className="justify-self-start rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold">
                  + Adicionar endereço
                </button>
              </div>
            </fieldset>

            <div>
              <label className={labelCls}>Preferências</label>
              <textarea className={inputCls} rows={2}
                value={form.preferences}
                onChange={(e) => set("preferences", e.target.value)}
                placeholder="Ex.: gosta de chocolate meio amargo" />
            </div>
            <div>
              <label className={labelCls}>Restrições alimentares</label>
              <textarea className={inputCls} rows={2}
                value={form.dietaryRestrictions}
                onChange={(e) => set("dietaryRestrictions", e.target.value)}
                placeholder="Ex.: alergia a amendoim" />
            </div>
            <div>
              <label className={labelCls}>Observações internas</label>
              <textarea className={inputCls} rows={2} value={form.notes}
                onChange={(e) => set("notes", e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>Tags (separadas por vírgula)</label>
              <input className={inputCls} value={form.tagsText}
                onChange={(e) => set("tagsText", e.target.value)}
                placeholder="Ex.: VIP, casamento" />
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1"
                checked={form.marketingConsent}
                onChange={(e) => set("marketingConsent", e.target.checked)} />
              <span>Consentiu receber marketing (novidades/promoções).
                Sem consentimento, nada de campanha para este cliente.</span>
            </label>
            <div>
              <label className={labelCls}>Fonte do consentimento</label>
              <input className={inputCls}
                value={form.marketingConsentSource}
                onChange={(e) => set("marketingConsentSource", e.target.value)}
                placeholder="Ex.: balcão, WhatsApp" />
            </div>
            <label className="flex items-start gap-2 text-sm sm:col-span-2">
              <input type="checkbox" className="mt-1"
                checked={form.privacyNoticeAck}
                onChange={(e) => set("privacyNoticeAck", e.target.checked)} />
              <span>Aviso de privacidade apresentado ao cliente.</span>
            </label>
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <button type="submit" disabled={busy}
                className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white disabled:opacity-50">
                {editing ? "Salvar alterações" : "Cadastrar cliente"}
              </button>
              {editing && (
                <button type="button" onClick={startNew}
                  className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">
                  Cancelar edição
                </button>)}
            </div>
          </form>
        </section>
      )}

      <div className="mb-4 grid gap-2 sm:grid-cols-[1fr_180px]">
        <input aria-label="Buscar cliente" className={inputCls}
          placeholder="Buscar por nome, telefone, e-mail, documento ou tag…"
          value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select aria-label="Filtrar por status" className={inputCls}
          value={statusFilter}
          onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}>
          <option value="">Todos os status</option>
          {Object.entries(STATUS_LABEL).map(([v, l]) => (
            <option key={v} value={v}>{l}</option>))}
        </select>
      </div>
      {loading ? <p>Carregando…</p> : items.length === 0 ? (
        <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <p className="font-semibold">Nenhum cliente por aqui ainda.</p>
          <p className="text-sm opacity-70">
            {canWrite
              ? "Use o formulário acima para fazer o primeiro cadastro."
              : "Quando houver cadastros, eles aparecem aqui."}
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {items.map((item) => (
            <li key={item.id} className="rounded-3xl bg-white p-4 shadow-sm">
              <p className="font-bold">{item.name}</p>
              <p className="text-sm opacity-75">
                {STATUS_LABEL[item.status] ?? item.status}
                {item.primaryContact
                  && <> · {KIND_LABEL[item.primaryContact.kind]}:{" "}
                    {item.primaryContact.displayValue}</>}
                {item.documentMasked && <> · {item.documentMasked}</>}
                {birthdayText(item)
                  && <> · aniversário {birthdayText(item)}</>}
                {item.city && <> · {item.city}{item.state && `/${item.state}`}</>}
              </p>
              {(item.tags ?? []).length > 0 && (
                <p className="mt-1 flex flex-wrap gap-1">
                  {item.tags.map((t: string) => (
                    <span key={t}
                      className="rounded-full bg-[#fff3e2] px-2 py-0.5 text-xs font-semibold">
                      {t}
                    </span>))}
                </p>)}
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => openDetail(item)}
                  className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
                  Detalhes
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-5 flex items-center justify-between text-sm">
        <span>{total} cliente(s) · página {page}</span>
        <span className="flex gap-2">
          <button type="button" disabled={page <= 1}
            onClick={() => setPage(page - 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">
            Anterior
          </button>
          <button type="button" disabled={page * 20 >= total}
            onClick={() => setPage(page + 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">
            Próxima
          </button>
        </span>
      </div>

      {settingsForm && (
        <details className="mt-8 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <summary className="cursor-pointer text-lg font-bold">
            Configurações de venda
            {settingsIsDefault && (
              <span className="ml-2 text-sm font-normal opacity-70">
                (usando padrões — ainda não salvas)
              </span>)}
          </summary>
          <p className="mt-2 text-sm opacity-75">
            Valem para orçamentos e encomendas novos; documento já emitido
            guarda a própria cópia. {isAdmin
              ? "Alterações ficam registradas na auditoria."
              : "Só owner/admin pode alterar."}
          </p>
          <form onSubmit={saveSettings}
            className="mt-4 grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Fuso horário</label>
              <input className={inputCls} disabled={!isAdmin}
                value={settingsForm.timezone}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, timezone: e.target.value })}
                placeholder="America/Sao_Paulo" />
            </div>
            <div>
              <label className={labelCls}>
                Validade padrão do orçamento (dias)
              </label>
              <input type="number" min="1" max="365" className={inputCls}
                disabled={!isAdmin}
                value={settingsForm.quoteValidityDays}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, quoteValidityDays: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Sinal padrão (%)</label>
              <input type="number" min="0" max="100" step="0.01"
                className={inputCls} disabled={!isAdmin}
                value={settingsForm.depositRequiredPct}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, depositRequiredPct: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Sinal mínimo (R$)</label>
              <input type="number" min="0" step="0.01" className={inputCls}
                disabled={!isAdmin}
                value={settingsForm.depositMinAmount}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, depositMinAmount: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Taxa de entrega padrão (R$)</label>
              <input type="number" min="0" step="0.01" className={inputCls}
                disabled={!isAdmin}
                value={settingsForm.defaultDeliveryFee}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, defaultDeliveryFee: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Desconto sem administrador até (%)
              </label>
              <input type="number" min="0" max="100" step="0.01"
                className={inputCls} disabled={!isAdmin}
                value={settingsForm.discountLimitPct}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, discountLimitPct: e.target.value })} />
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" disabled={!isAdmin}
                checked={!!settingsForm.allowConfirmWithShortage}
                onChange={(e) => setSettingsForm({ ...settingsForm,
                  allowConfirmWithShortage: e.target.checked })} />
              <span>Permitir confirmar encomenda com falta de estoque
                (com ciência de owner/admin).</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" disabled={!isAdmin}
                checked={!!settingsForm.allowDeliveryWithBalance}
                onChange={(e) => setSettingsForm({ ...settingsForm,
                  allowDeliveryWithBalance: e.target.checked })} />
              <span>Permitir entregar com saldo pendente
                (owner/admin, com motivo).</span>
            </label>
            <div>
              <label className={labelCls}>Condições padrão do orçamento</label>
              <textarea className={inputCls} rows={3} disabled={!isAdmin}
                value={settingsForm.quoteTerms ?? ""}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, quoteTerms: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Condições de cancelamento</label>
              <textarea className={inputCls} rows={3} disabled={!isAdmin}
                value={settingsForm.cancellationTerms ?? ""}
                onChange={(e) => setSettingsForm(
                  { ...settingsForm, cancellationTerms: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Alertar orçamento vencendo (dias antes)
              </label>
              <input type="number" min="0" max="30" className={inputCls}
                disabled={!isAdmin}
                value={settingsForm.quoteExpiringNoticeDays ?? 2}
                onChange={(e) => setSettingsForm({ ...settingsForm,
                  quoteExpiringNoticeDays: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Alertar aniversário (dias antes)
              </label>
              <input type="number" min="0" max="60" className={inputCls}
                disabled={!isAdmin}
                value={settingsForm.birthdayNoticeDays ?? 7}
                onChange={(e) => setSettingsForm({ ...settingsForm,
                  birthdayNoticeDays: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>
                Modelos de mensagem (JSON chave → texto)
              </label>
              <textarea className={`${inputCls} font-mono text-sm`} rows={4}
                disabled={!isAdmin}
                value={settingsForm.messageTemplatesText}
                onChange={(e) => setSettingsForm({ ...settingsForm,
                  messageTemplatesText: e.target.value })}
                placeholder={'{\n  "orcamento": "Olá, {nome}! ..."\n}'} />
            </div>
            {isAdmin && (
              <div className="sm:col-span-2">
                <button type="submit" disabled={busy}
                  className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white disabled:opacity-50">
                  Salvar configurações
                </button>
              </div>)}
          </form>
          {settings?.updatedAt && (
            <p className="mt-3 text-xs opacity-60">
              Última alteração:{" "}
              {new Date(settings.updatedAt).toLocaleString("pt-BR")}
            </p>)}
        </details>
      )}
    </div>
  );
}
