"use client";
import { useCallback, useEffect, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";
import { availabilityLabel } from "@/lib/domain/storefront";
import { StorefrontCouponsAdmin }
  from "@/components/StorefrontCouponsAdmin";
import { StorefrontOrdersAdmin }
  from "@/components/StorefrontOrdersAdmin";
import { StorefrontReviewsAdmin }
  from "@/components/StorefrontReviewsAdmin";

/**
 * Tela interna da loja (Fase 9, etapas 1–3): configurações,
 * publicação com pendências acionáveis, adicionais, horários,
 * exceções e zonas. A matriz de papéis vem do servidor:
 * owner/admin editam; member lê operação (Pix mascarado);
 * viewer lê resumo sem Pix/valores sensíveis.
 */

const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white "
  + "px-3 py-1.5 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-3xl bg-white p-4 shadow-sm sm:p-6";
const WEEKDAYS = ["Domingo", "Segunda", "Terça", "Quarta",
  "Quinta", "Sexta", "Sábado"];
const brl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const numOrNull = (v: any) =>
  v === "" || v === null || v === undefined ? null : Number(v);
const numOr = (v: any, fallback: number) =>
  v === "" || v === null || v === undefined ? fallback : Number(v);

function Issues({ issues }: { issues: any[] }) {
  if (!issues?.length) return null;
  return (
    <ul className="mt-2 space-y-1 rounded-2xl bg-amber-50 p-3 text-sm text-amber-900">
      {issues.map((i: any) => (
        <li key={i.code}>
          <span className="font-semibold">{i.message}</span>{" "}
          <span className="opacity-80">{i.action}</span>
        </li>))}
    </ul>
  );
}

export function StorefrontAdmin() {
  const [data, setData] = useState<any>(null);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [settingsForm, setSettingsForm] = useState<any>({});
  const [hourForm, setHourForm] = useState<any>({
    weekday: 1, opensAt: "09:00", closesAt: "18:00",
    allowsPickup: true, allowsDelivery: true, isActive: true });
  const [editingHour, setEditingHour] = useState<string | null>(null);
  const [exceptionForm, setExceptionForm] = useState<any>({
    exceptionDate: "", kind: "fechado", opensAt: "09:00",
    closesAt: "13:00", allowsPickup: true, allowsDelivery: true,
    maxOrders: "", publicMessage: "", internalReason: "",
    isActive: true });
  const [editingException, setEditingException] =
    useState<string | null>(null);
  const [zoneForm, setZoneForm] = useState<any>({
    name: "", neighborhoodsText: "", cepRangesText: "",
    deliveryFee: 0, minOrderAmount: 0, freeShippingFrom: "",
    extraLeadTimeHours: 0, isActive: true, sortOrder: 0 });
  const [editingZone, setEditingZone] = useState<string | null>(null);
  const [groupForm, setGroupForm] = useState<any>({
    name: "", description: "", minChoices: 0, maxChoices: 1,
    sortOrder: 0, isActive: true });
  const [editingGroup, setEditingGroup] = useState<string | null>(null);
  const [optionForms, setOptionForms] = useState<any>({});
  const [productForms, setProductForms] = useState<any>({});
  const [variantForms, setVariantForms] = useState<any>({});

  const load = useCallback(async () => {
    try {
      const d = await api("/api/storefront");
      setData(d);
      const s = d.settings;
      setSettingsForm(s ? {
        slug: s.slug, isEnabled: s.isEnabled,
        displayName: s.displayName ?? "",
        description: s.description ?? "",
        primaryColor: s.primaryColor,
        backgroundColor: s.backgroundColor,
        whatsapp: s.whatsapp ?? "", instagram: s.instagram ?? "",
        pickupAddress: s.pickupAddress ?? "",
        minLeadTimeHours: s.minLeadTimeHours,
        bookingHorizonDays: s.bookingHorizonDays,
        slotIntervalMinutes: s.slotIntervalMinutes,
        maxOrdersPerSlot: s.maxOrdersPerSlot ?? "",
        depositPaymentDeadlineMinutes:
          s.depositPaymentDeadlineMinutes,
        acceptsPickup: s.acceptsPickup,
        acceptsDelivery: s.acceptsDelivery,
        acceptsPayOnPickup: s.acceptsPayOnPickup,
        acceptsPayOnDelivery: s.acceptsPayOnDelivery,
        acceptMadeToOrderWithoutCapacity:
          s.acceptMadeToOrderWithoutCapacity,
        showLowStock: s.showLowStock,
        lowStockThreshold: s.lowStockThreshold,
        reviewsEnabled: s.reviewsEnabled,
        reviewModerationRequired: s.reviewModerationRequired,
        termsText: s.termsText ?? "",
        cancellationPolicyText: s.cancellationPolicyText ?? "",
        pixKey: s.pix?.key ?? "",
        pixKeyType: s.pix?.keyType ?? "",
        pixReceiverName: s.pix?.receiverName ?? "",
        maxPayOnDeliveryAmount: s.maxPayOnDeliveryAmount ?? "",
      } : {
        slug: "", isEnabled: false, displayName: "",
        description: "", primaryColor: "#3b2416",
        backgroundColor: "#fff8ef", whatsapp: "", instagram: "",
        pickupAddress: "", minLeadTimeHours: 0,
        bookingHorizonDays: 30, slotIntervalMinutes: 60,
        maxOrdersPerSlot: "", depositPaymentDeadlineMinutes: 60,
        acceptsPickup: true, acceptsDelivery: true,
        acceptsPayOnPickup: false, acceptsPayOnDelivery: false,
        acceptMadeToOrderWithoutCapacity: false,
        showLowStock: true, lowStockThreshold: 5,
        reviewsEnabled: true, reviewModerationRequired: true,
        termsText: "", cancellationPolicyText: "",
        pixKey: "", pixKeyType: "", pixReceiverName: "",
        maxPayOnDeliveryAmount: "",
      });
      const pf: any = {}; const vf: any = {};
      for (const p of d.products) {
        pf[p.id] = { isPublished: p.isPublished,
          isFeatured: p.isFeatured, sortOrder: p.sortOrder,
          displayTitle: p.displayTitle ?? "",
          displayDescription: p.displayDescription ?? "",
          minQty: p.minQty, maxQty: p.maxQty ?? "",
          leadTimeHoursOverride: p.leadTimeHoursOverride ?? "",
          addonGroupIds: p.addonGroupIds };
        for (const v of p.variants)
          vf[v.id] = { isPublished: v.isPublished,
            sortOrder: v.sortOrder, saleMode: v.saleMode,
            stockLocationId: v.stockLocationId ?? "",
            maxQty: v.maxQty ?? "", showLowStock: v.showLowStock,
            lowStockThreshold: v.lowStockThreshold ?? "" };
      }
      setProductForms(pf); setVariantForms(vf);
    } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function act(fn: () => Promise<any>, ok: string) {
    setBusy(true); setErr(""); setMsg("");
    try { await fn(); setMsg(ok); await load(); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  if (!data)
    return (
      <div className="mx-auto max-w-5xl px-4 pb-24">
        <header className="py-5">
          <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
            GESTCONFEITA · LOJA</p>
          <h1 className="text-3xl font-bold">Loja virtual</h1>
        </header>
        <ModuleNav active="storefront" />
        {err ? <p className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>
          : <p className="text-sm opacity-70">Carregando…</p>}
      </div>
    );

  const canConfigure = data.permissions.canConfigure;
  const isViewer = data.role === "viewer";
  const s = data.settings;
  const setS = (k: string, v: any) =>
    setSettingsForm((f: any) => ({ ...f, [k]: v }));

  const saveSettings = () => act(async () => {
    const f = settingsForm;
    await api("/api/storefront", { method: "PUT", body: JSON.stringify({
      slug: f.slug, isEnabled: f.isEnabled,
      displayName: f.displayName || null,
      description: f.description || null,
      primaryColor: f.primaryColor,
      backgroundColor: f.backgroundColor,
      whatsapp: f.whatsapp || null,
      instagram: f.instagram || null,
      pickupAddress: f.pickupAddress || null,
      minLeadTimeHours: numOr(f.minLeadTimeHours, 0),
      bookingHorizonDays: numOr(f.bookingHorizonDays, 30),
      slotIntervalMinutes: numOr(f.slotIntervalMinutes, 60),
      maxOrdersPerSlot: numOrNull(f.maxOrdersPerSlot),
      depositPaymentDeadlineMinutes:
        numOr(f.depositPaymentDeadlineMinutes, 60),
      acceptsPickup: f.acceptsPickup,
      acceptsDelivery: f.acceptsDelivery,
      acceptsPayOnPickup: f.acceptsPayOnPickup,
      acceptsPayOnDelivery: f.acceptsPayOnDelivery,
      acceptMadeToOrderWithoutCapacity:
        f.acceptMadeToOrderWithoutCapacity,
      showLowStock: f.showLowStock,
      lowStockThreshold: numOr(f.lowStockThreshold, 5),
      reviewsEnabled: f.reviewsEnabled,
      reviewModerationRequired: f.reviewModerationRequired,
      termsText: f.termsText || null,
      cancellationPolicyText: f.cancellationPolicyText || null,
      pixKey: f.pixKey || null,
      pixKeyType: f.pixKey ? (f.pixKeyType || null) : null,
      pixReceiverName: f.pixKey ? (f.pixReceiverName || null) : null,
      maxPayOnDeliveryAmount: numOrNull(f.maxPayOnDeliveryAmount),
    }) });
  }, "Configurações da loja salvas.");

  const allVariants = data.products.flatMap((p: any) =>
    p.variants.map((v: any) => ({ ...v, productName: p.name })));

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · LOJA</p>
        <h1 className="text-3xl font-bold">Loja virtual</h1>
        <p className="text-sm opacity-70">
          Vitrine, pedidos, cupons e avaliações · seu papel:{" "}
          {data.role}
          {s?.isEnabled
            ? <> · vitrine em <a className="font-semibold underline"
                href={`/loja/${s.slug}`}>/loja/{s.slug}</a></>
            : " · loja desligada (invisível para visitantes)"}
        </p>
      </header>
      <ModuleNav active="storefront" />
      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      <section className={`${cardCls} mb-6`}>
        <h2 className="text-lg font-bold">Pendências</h2>
        {data.pendencias.length === 0
          ? <p className="mt-2 text-sm opacity-75">
              Nenhuma pendência: loja ligada com catálogo válido.</p>
          : <Issues issues={data.pendencias} />}
        <div className="mt-4 grid grid-cols-2 gap-3 text-center sm:grid-cols-4">
          {[
            ["Produtos publicados", data.summary.publishedProducts],
            ["Variações válidas na vitrine",
              data.summary.validPublishedVariants],
            ["Zonas ativas", data.summary.activeZones],
            ["Grupos de adicionais",
              data.summary.activeAddonGroups],
          ].map(([label, value]: any) => (
            <div key={label}
              className="rounded-2xl border border-[#e5d5c3] p-3">
              <p className="text-2xl font-bold">{value}</p>
              <p className="text-xs opacity-70">{label}</p>
            </div>))}
        </div>
      </section>

      {!isViewer && (
      <section className={`${cardCls} mb-6`}>
        <h2 className="mb-4 text-lg font-bold">Configurações</h2>
        <fieldset disabled={!canConfigure || busy}
          className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={labelCls}>Endereço da loja (slug)</label>
            <input className={inputCls} value={settingsForm.slug ?? ""}
              onChange={(e) => setS("slug", e.target.value)}
              placeholder="minha-confeitaria" />
            {data.aliases.length > 0 && (
              <p className="mt-1 text-xs opacity-70">
                Endereços antigos que redirecionam:{" "}
                {data.aliases.map((a: any) => a.slug).join(", ")}
              </p>)}
          </div>
          <div>
            <label className={labelCls}>Nome de exibição</label>
            <input className={inputCls}
              value={settingsForm.displayName ?? ""}
              onChange={(e) => setS("displayName", e.target.value)} />
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox"
              checked={settingsForm.isEnabled ?? false}
              onChange={(e) => setS("isEnabled", e.target.checked)} />
            Loja ligada (visível para visitantes)
          </label>
          <div className="sm:col-span-2">
            <label className={labelCls}>Descrição</label>
            <textarea className={inputCls} rows={2}
              value={settingsForm.description ?? ""}
              onChange={(e) => setS("description", e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Cor principal</label>
            <input type="color" className="h-11 w-full rounded-xl border border-[#e5d5c3] bg-white"
              value={settingsForm.primaryColor ?? "#3b2416"}
              onChange={(e) => setS("primaryColor", e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Cor de fundo</label>
            <input type="color" className="h-11 w-full rounded-xl border border-[#e5d5c3] bg-white"
              value={settingsForm.backgroundColor ?? "#fff8ef"}
              onChange={(e) => setS("backgroundColor", e.target.value)} />
            <p className="mt-1 text-xs opacity-70">
              Contraste mínimo de 4,5:1 entre as duas cores.</p>
          </div>
          <div>
            <label className={labelCls}>WhatsApp (DDI+DDD+número)</label>
            <input className={inputCls} inputMode="tel"
              value={settingsForm.whatsapp ?? ""}
              onChange={(e) => setS("whatsapp", e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Instagram (sem @)</label>
            <input className={inputCls}
              value={settingsForm.instagram ?? ""}
              onChange={(e) => setS("instagram", e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <label className={labelCls}>Endereço de retirada</label>
            <input className={inputCls}
              value={settingsForm.pickupAddress ?? ""}
              onChange={(e) => setS("pickupAddress", e.target.value)} />
          </div>
          {([
            ["minLeadTimeHours", "Antecedência mínima (horas)"],
            ["bookingHorizonDays", "Horizonte de agendamento (dias)"],
            ["slotIntervalMinutes", "Intervalo das janelas (min)"],
            ["maxOrdersPerSlot", "Pedidos máx. por janela (vazio = sem teto)"],
            ["depositPaymentDeadlineMinutes", "Prazo para pagar o sinal (min)"],
            ["lowStockThreshold", "“Últimas unidades” até (qtd)"],
          ] as const).map(([key, label]) => (
            <div key={key}>
              <label className={labelCls}>{label}</label>
              <input type="number" className={inputCls}
                value={settingsForm[key] ?? ""}
                onChange={(e) => setS(key, e.target.value)} />
            </div>))}
          {([
            ["acceptsPickup", "Aceita retirada"],
            ["acceptsDelivery", "Aceita entrega"],
            ["acceptsPayOnPickup", "Aceita pagar na retirada"],
            ["acceptsPayOnDelivery", "Aceita pagar na entrega"],
            ["acceptMadeToOrderWithoutCapacity",
              "Aceita sob encomenda sem capacidade configurada"],
            ["showLowStock", "Exibir “últimas unidades”"],
            ["reviewsEnabled", "Avaliações ligadas"],
            ["reviewModerationRequired",
              "Moderação obrigatória de avaliações"],
          ] as const).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2">
              <input type="checkbox"
                checked={settingsForm[key] ?? false}
                onChange={(e) => setS(key, e.target.checked)} />
              {label}
            </label>))}
          <div>
            <label className={labelCls}>
              Valor máximo para pagar na entrega (R$)</label>
            <input type="number" step="0.01" className={inputCls}
              value={settingsForm.maxPayOnDeliveryAmount ?? ""}
              onChange={(e) =>
                setS("maxPayOnDeliveryAmount", e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <label className={labelCls}>Termos exibidos no checkout</label>
            <textarea className={inputCls} rows={2}
              value={settingsForm.termsText ?? ""}
              onChange={(e) => setS("termsText", e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <label className={labelCls}>Política de cancelamento</label>
            <textarea className={inputCls} rows={2}
              value={settingsForm.cancellationPolicyText ?? ""}
              onChange={(e) =>
                setS("cancellationPolicyText", e.target.value)} />
          </div>
        </fieldset>
        <div className="mt-4 rounded-2xl border border-[#e5d5c3] p-4">
          <h3 className="font-bold">Pix manual</h3>
          {canConfigure ? (
            <fieldset disabled={busy}
              className="mt-3 grid gap-4 sm:grid-cols-3">
              <div>
                <label className={labelCls}>Chave Pix</label>
                <input className={inputCls}
                  value={settingsForm.pixKey ?? ""}
                  onChange={(e) => setS("pixKey", e.target.value)}
                  autoComplete="off" />
              </div>
              <div>
                <label className={labelCls}>Tipo da chave</label>
                <select className={inputCls}
                  value={settingsForm.pixKeyType ?? ""}
                  onChange={(e) => setS("pixKeyType", e.target.value)}>
                  <option value="">Selecione</option>
                  <option value="cpf">CPF</option>
                  <option value="cnpj">CNPJ</option>
                  <option value="email">E-mail</option>
                  <option value="telefone">Telefone</option>
                  <option value="aleatoria">Aleatória</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>Nome do recebedor</label>
                <input className={inputCls}
                  value={settingsForm.pixReceiverName ?? ""}
                  onChange={(e) =>
                    setS("pixReceiverName", e.target.value)} />
              </div>
              <p className="text-xs opacity-70 sm:col-span-3">
                A chave nunca aparece na vitrine: só ao cliente
                depois do pedido criado. Member vê só a máscara;
                viewer não vê.
              </p>
            </fieldset>
          ) : (
            <p className="mt-2 text-sm">
              {s?.pix?.configured
                ? <>Chave configurada: <strong>{s.pix.masked}</strong>
                    {" "}({s.pix.keyType} · {s.pix.receiverName})</>
                : "Chave Pix ainda não configurada."}
            </p>)}
        </div>
        <div className="mt-4 rounded-2xl border border-[#e5d5c3] p-4">
          <h3 className="font-bold">Logo da loja</h3>
          {s?.logoUrl ? (
            <p className="mt-2 flex items-center gap-3 text-sm">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.logoUrl}
                alt={`Logo de ${s.displayName ?? "loja"}`}
                className="h-12 w-12 rounded-xl object-contain" />
              Logo exibido na vitrine quando a loja está ligada.
            </p>
          ) : (
            <p className="mt-2 text-sm opacity-75">
              Sem logo: a vitrine mostra o nome da loja em texto.
            </p>)}
          {canConfigure && s && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className={btnGhost}>
                Enviar logo (JPG, PNG ou WebP, até 5 MB)
                <input type="file" className="sr-only"
                  accept="image/jpeg,image/png,image/webp"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    const form = new FormData();
                    form.set("file", file);
                    void act(async () => {
                      const r = await fetch("/api/storefront/logo",
                        { method: "POST", body: form });
                      const b = await r.json().catch(() => ({}));
                      if (!r.ok)
                        throw new Error(b.message || "Erro no envio.");
                    }, "Logo da loja salvo.");
                  }} />
              </label>
              {s.hasLogo && (
                <button type="button" disabled={busy}
                  className={btnGhost}
                  onClick={() => act(() => api("/api/storefront/logo",
                    { method: "DELETE" }), "Logo removido.")}>
                  Remover logo
                </button>)}
            </div>)}
          {canConfigure && !s && (
            <p className="mt-2 text-sm opacity-75">
              Salve as configurações primeiro para enviar o logo.
            </p>)}
        </div>
        {canConfigure && (
          <button className={`${btnCls} mt-4`} disabled={busy}
            onClick={saveSettings}>
            Salvar configurações
          </button>)}
      </section>)}

      {isViewer && s && (
        <section className={`${cardCls} mb-6`}>
          <h2 className="text-lg font-bold">Resumo da loja</h2>
          <p className="mt-2 text-sm">
            {s.displayName ?? "Sem nome definido"} · /loja/{s.slug}
            {" · "}{s.isEnabled ? "ligada" : "desligada"}
            {" · "}{s.acceptsPickup ? "retirada " : ""}
            {s.acceptsDelivery ? "entrega" : ""}
          </p>
        </section>)}

      <section className={`${cardCls} mb-6`}>
        <h2 className="mb-3 text-lg font-bold">
          Publicação de produtos e variações</h2>
        {data.products.length === 0 && (
          <p className="text-sm opacity-75">
            Nenhum produto cadastrado ainda.</p>)}
        <div className="space-y-4">
          {data.products.map((p: any) => {
            const pf = productForms[p.id] ?? {};
            const setP = (k: string, v: any) =>
              setProductForms((f: any) => ({ ...f,
                [p.id]: { ...f[p.id], [k]: v } }));
            return (
              <article key={p.id}
                className="rounded-2xl border border-[#e5d5c3] p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-bold">{p.name}
                    <span className="ml-2 text-xs font-normal opacity-70">
                      {p.status}
                      {p.categoryName ? ` · ${p.categoryName}` : ""}
                      {p.legacyIntent
                        ? " · intenção antiga (não publica sozinho)"
                        : ""}
                    </span>
                  </h3>
                  <span className="text-xs font-semibold">
                    {p.isPublished ? "Publicado" : "Não publicado"}
                  </span>
                </div>
                <Issues issues={p.issues} />
                <Issues issues={p.warnings} />
                <fieldset disabled={!canConfigure || busy}
                  className="mt-3 grid gap-3 sm:grid-cols-3">
                  <label className="flex items-center gap-2">
                    <input type="checkbox"
                      checked={pf.isPublished ?? false}
                      onChange={(e) =>
                        setP("isPublished", e.target.checked)} />
                    Publicar produto
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox"
                      checked={pf.isFeatured ?? false}
                      onChange={(e) =>
                        setP("isFeatured", e.target.checked)} />
                    Destaque
                  </label>
                  <div>
                    <label className={labelCls}>Ordem</label>
                    <input type="number" className={inputCls}
                      value={pf.sortOrder ?? 0}
                      onChange={(e) =>
                        setP("sortOrder", e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls}>
                      Título na vitrine (opcional)</label>
                    <input className={inputCls}
                      value={pf.displayTitle ?? ""}
                      onChange={(e) =>
                        setP("displayTitle", e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls}>Qtd mínima/pedido</label>
                    <input type="number" className={inputCls}
                      value={pf.minQty ?? 1}
                      onChange={(e) => setP("minQty", e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls}>
                      Qtd máxima/pedido (vazio = sem teto)</label>
                    <input type="number" className={inputCls}
                      value={pf.maxQty ?? ""}
                      onChange={(e) => setP("maxQty", e.target.value)} />
                  </div>
                  <div>
                    <label className={labelCls}>
                      Antecedência própria (horas)</label>
                    <input type="number" className={inputCls}
                      value={pf.leadTimeHoursOverride ?? ""}
                      onChange={(e) => setP(
                        "leadTimeHoursOverride", e.target.value)} />
                  </div>
                  <div className="sm:col-span-2">
                    <label className={labelCls}>
                      Descrição na vitrine (opcional)</label>
                    <input className={inputCls}
                      value={pf.displayDescription ?? ""}
                      onChange={(e) =>
                        setP("displayDescription", e.target.value)} />
                  </div>
                </fieldset>
                {canConfigure && (
                  <button className={`${btnGhost} mt-3`} disabled={busy}
                    onClick={() => act(async () => {
                      await api(`/api/storefront/products/${p.id}`, {
                        method: "PUT", body: JSON.stringify({
                          isPublished: pf.isPublished,
                          isFeatured: pf.isFeatured,
                          sortOrder: numOr(pf.sortOrder, 0),
                          displayTitle: pf.displayTitle || null,
                          displayDescription:
                            pf.displayDescription || null,
                          minQty: numOr(pf.minQty, 1),
                          maxQty: numOrNull(pf.maxQty),
                          leadTimeHoursOverride:
                            numOrNull(pf.leadTimeHoursOverride),
                        }) });
                    }, `Publicação de “${p.name}” salva.`)}>
                    Salvar produto
                  </button>)}
                {data.addonGroups.length > 0 && (
                  <div className="mt-4">
                    <p className="text-sm font-semibold">
                      Grupos de adicionais deste produto</p>
                    <div className="mt-2 flex flex-wrap gap-3">
                      {data.addonGroups.map((g: any) => (
                        <label key={g.id}
                          className="flex items-center gap-2 text-sm">
                          <input type="checkbox"
                            disabled={!canConfigure || busy}
                            checked={(pf.addonGroupIds ?? [])
                              .includes(g.id)}
                            onChange={(e) => setP("addonGroupIds",
                              e.target.checked
                                ? [...(pf.addonGroupIds ?? []), g.id]
                                : (pf.addonGroupIds ?? [])
                                  .filter((x: string) => x !== g.id))} />
                          {g.name}
                        </label>))}
                    </div>
                    {canConfigure && (
                      <button className={`${btnGhost} mt-2`}
                        disabled={busy}
                        onClick={() => act(async () => {
                          await api(
                            `/api/storefront/products/${p.id}/addon-groups`,
                            { method: "PUT", body: JSON.stringify({
                              groupIds: pf.addonGroupIds ?? [] }) });
                        }, "Adicionais do produto salvos.")}>
                        Salvar adicionais do produto
                      </button>)}
                  </div>)}
                <div className="mt-4 space-y-3">
                  {p.variants.map((v: any) => {
                    const vf = variantForms[v.id] ?? {};
                    const setV = (k: string, val: any) =>
                      setVariantForms((f: any) => ({ ...f,
                        [v.id]: { ...f[v.id], [k]: val } }));
                    return (
                      <div key={v.id}
                        className="rounded-2xl bg-[#fff8ef] p-3">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <p className="font-semibold">{v.name}
                            {v.flavorName ? ` · ${v.flavorName}` : ""}
                            <span className="ml-2 text-xs font-normal opacity-70">
                              {brl(v.price)} ·{" "}
                              {availabilityLabel(v.availabilityStatus)}
                            </span>
                          </p>
                          <span className="text-xs font-semibold">
                            {v.isPublished
                              ? "Publicada" : "Não publicada"}
                          </span>
                        </div>
                        <Issues issues={v.issues} />
                        <fieldset disabled={!canConfigure || busy}
                          className="mt-3 grid gap-3 sm:grid-cols-3">
                          <label className="flex items-center gap-2">
                            <input type="checkbox"
                              checked={vf.isPublished ?? false}
                              onChange={(e) =>
                                setV("isPublished", e.target.checked)} />
                            Publicar variação
                          </label>
                          <div>
                            <label className={labelCls}>Modo de venda</label>
                            <select className={inputCls}
                              value={vf.saleMode ?? "sob_encomenda"}
                              onChange={(e) =>
                                setV("saleMode", e.target.value)}>
                              <option value="sob_encomenda">
                                Sob encomenda</option>
                              <option value="pronta_entrega">
                                Pronta entrega</option>
                            </select>
                          </div>
                          <div>
                            <label className={labelCls}>
                              Local de estoque</label>
                            <select className={inputCls}
                              value={vf.stockLocationId ?? ""}
                              onChange={(e) => setV(
                                "stockLocationId", e.target.value)}>
                              <option value="">
                                Local padrão</option>
                              {data.locations.map((l: any) => (
                                <option key={l.id} value={l.id}>
                                  {l.name}
                                  {l.isDefault ? " (padrão)" : ""}
                                </option>))}
                            </select>
                          </div>
                          <div>
                            <label className={labelCls}>Ordem</label>
                            <input type="number" className={inputCls}
                              value={vf.sortOrder ?? 0}
                              onChange={(e) =>
                                setV("sortOrder", e.target.value)} />
                          </div>
                          <div>
                            <label className={labelCls}>
                              Qtd máxima/pedido</label>
                            <input type="number" className={inputCls}
                              value={vf.maxQty ?? ""}
                              onChange={(e) =>
                                setV("maxQty", e.target.value)} />
                          </div>
                          <div>
                            <label className={labelCls}>
                              “Últimas unidades” até</label>
                            <input type="number" className={inputCls}
                              value={vf.lowStockThreshold ?? ""}
                              onChange={(e) => setV(
                                "lowStockThreshold", e.target.value)} />
                          </div>
                          <label className="flex items-center gap-2">
                            <input type="checkbox"
                              checked={vf.showLowStock ?? true}
                              onChange={(e) =>
                                setV("showLowStock", e.target.checked)} />
                            Exibir últimas unidades
                          </label>
                        </fieldset>
                        {canConfigure && (
                          <button className={`${btnGhost} mt-3`}
                            disabled={busy}
                            onClick={() => act(async () => {
                              await api(
                                `/api/storefront/variants/${v.id}`, {
                                  method: "PUT",
                                  body: JSON.stringify({
                                    isPublished: vf.isPublished,
                                    sortOrder: numOr(vf.sortOrder, 0),
                                    saleMode: vf.saleMode,
                                    stockLocationId:
                                      vf.stockLocationId || null,
                                    maxQty: numOrNull(vf.maxQty),
                                    showLowStock: vf.showLowStock,
                                    lowStockThreshold:
                                      numOrNull(vf.lowStockThreshold),
                                  }) });
                            }, `Variação “${v.name}” salva.`)}>
                            Salvar variação
                          </button>)}
                      </div>
                    );
                  })}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className={`${cardCls} mb-6`}>
        <h2 className="mb-3 text-lg font-bold">Adicionais</h2>
        <div className="space-y-4">
          {data.addonGroups.map((g: any) => {
            const of = optionForms[g.id] ?? { name: "",
              description: "", price: 0, isActive: true,
              sortOrder: 0, linkedVariantId: "",
              stockQtyPerUnit: 1, editingId: null };
            const setO = (k: string, v: any) =>
              setOptionForms((f: any) => ({ ...f,
                [g.id]: { ...of, [k]: v } }));
            return (
              <article key={g.id}
                className="rounded-2xl border border-[#e5d5c3] p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-bold">{g.name}
                    <span className="ml-2 text-xs font-normal opacity-70">
                      escolha de {g.minChoices} a {g.maxChoices}
                      {g.isActive ? "" : " · inativo"}
                    </span>
                  </h3>
                  {canConfigure && (
                    <span className="flex gap-2">
                      <button className={btnGhost} disabled={busy}
                        onClick={() => {
                          setEditingGroup(g.id);
                          setGroupForm({ name: g.name,
                            description: g.description ?? "",
                            minChoices: g.minChoices,
                            maxChoices: g.maxChoices,
                            sortOrder: g.sortOrder,
                            isActive: g.isActive });
                        }}>Editar grupo</button>
                      <button className={btnGhost} disabled={busy}
                        onClick={() => act(async () => {
                          await api(
                            `/api/storefront/addon-groups/${g.id}`,
                            { method: "DELETE" });
                        }, "Grupo de adicionais excluído.")}>
                        Excluir</button>
                    </span>)}
                </div>
                <Issues issues={g.issues} />
                <ul className="mt-3 space-y-2 text-sm">
                  {g.options.map((o: any) => (
                    <li key={o.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
                      <span>{o.name} · {brl(o.price)}
                        {o.isActive ? "" : " · inativa"}
                        {o.linkedVariantName
                          ? ` · baixa estoque de ${o.linkedVariantName}`
                          : " · sem baixa de estoque"}
                      </span>
                      {canConfigure && (
                        <span className="flex gap-2">
                          <button className={btnGhost} disabled={busy}
                            onClick={() => setOptionForms((f: any) =>
                              ({ ...f, [g.id]: {
                                name: o.name,
                                description: o.description ?? "",
                                price: o.price ?? 0,
                                isActive: o.isActive,
                                sortOrder: o.sortOrder,
                                linkedVariantId:
                                  o.linkedVariantId ?? "",
                                stockQtyPerUnit:
                                  o.stockQtyPerUnit ?? 1,
                                editingId: o.id } }))}>
                            Editar</button>
                          <button className={btnGhost} disabled={busy}
                            onClick={() => act(async () => {
                              await api(
                                `/api/storefront/addon-options/${o.id}`,
                                { method: "DELETE" });
                            }, "Opção excluída.")}>
                            Excluir</button>
                        </span>)}
                    </li>))}
                  {g.options.length === 0 && (
                    <li className="opacity-70">
                      Nenhuma opção cadastrada.</li>)}
                </ul>
                {canConfigure && (
                  <fieldset disabled={busy}
                    className="mt-3 grid gap-3 sm:grid-cols-3">
                    <div>
                      <label className={labelCls}>
                        {of.editingId ? "Editar opção" : "Nova opção"}
                      </label>
                      <input className={inputCls} value={of.name}
                        onChange={(e) => setO("name", e.target.value)}
                        placeholder="Ex.: Embalagem de presente" />
                    </div>
                    <div>
                      <label className={labelCls}>Preço (R$)</label>
                      <input type="number" step="0.01"
                        className={inputCls} value={of.price}
                        onChange={(e) => setO("price", e.target.value)} />
                    </div>
                    <div>
                      <label className={labelCls}>
                        Baixar estoque de (opcional)</label>
                      <select className={inputCls}
                        value={of.linkedVariantId}
                        onChange={(e) =>
                          setO("linkedVariantId", e.target.value)}>
                        <option value="">Não movimenta estoque</option>
                        {allVariants.map((v: any) => (
                          <option key={v.id} value={v.id}>
                            {v.productName} · {v.name}
                          </option>))}
                      </select>
                    </div>
                    <div className="flex items-end gap-2">
                      <button className={btnCls} disabled={busy}
                        onClick={() => act(async () => {
                          const payload = JSON.stringify({
                            name: of.name,
                            description: of.description || null,
                            price: numOr(of.price, 0),
                            isActive: of.isActive,
                            sortOrder: numOr(of.sortOrder, 0),
                            linkedVariantId:
                              of.linkedVariantId || null,
                            stockQtyPerUnit:
                              numOr(of.stockQtyPerUnit, 1),
                          });
                          if (of.editingId)
                            await api(
                              `/api/storefront/addon-options/${of.editingId}`,
                              { method: "PUT", body: payload });
                          else
                            await api(
                              `/api/storefront/addon-groups/${g.id}/options`,
                              { method: "POST", body: payload });
                          setOptionForms((f: any) =>
                            ({ ...f, [g.id]: undefined }));
                        }, "Opção de adicional salva.")}>
                        {of.editingId ? "Salvar opção" : "Adicionar opção"}
                      </button>
                      {of.editingId && (
                        <button className={btnGhost} disabled={busy}
                          onClick={() => setOptionForms((f: any) =>
                            ({ ...f, [g.id]: undefined }))}>
                          Cancelar</button>)}
                    </div>
                  </fieldset>)}
              </article>
            );
          })}
        </div>
        {canConfigure && (
          <fieldset disabled={busy}
            className="mt-4 grid gap-3 rounded-2xl border border-dashed border-[#e5d5c3] p-4 sm:grid-cols-3">
            <div>
              <label className={labelCls}>
                {editingGroup ? "Editar grupo" : "Novo grupo"}</label>
              <input className={inputCls} value={groupForm.name}
                onChange={(e) => setGroupForm(
                  { ...groupForm, name: e.target.value })}
                placeholder="Ex.: Cobertura extra" />
            </div>
            <div>
              <label className={labelCls}>Mínimo de escolhas</label>
              <input type="number" className={inputCls}
                value={groupForm.minChoices}
                onChange={(e) => setGroupForm(
                  { ...groupForm, minChoices: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Máximo de escolhas</label>
              <input type="number" className={inputCls}
                value={groupForm.maxChoices}
                onChange={(e) => setGroupForm(
                  { ...groupForm, maxChoices: e.target.value })} />
            </div>
            <div className="flex items-end gap-2">
              <button className={btnCls} disabled={busy}
                onClick={() => act(async () => {
                  const payload = JSON.stringify({
                    name: groupForm.name,
                    description: groupForm.description || null,
                    minChoices: numOr(groupForm.minChoices, 0),
                    maxChoices: numOr(groupForm.maxChoices, 1),
                    sortOrder: numOr(groupForm.sortOrder, 0),
                    isActive: groupForm.isActive,
                  });
                  if (editingGroup)
                    await api(
                      `/api/storefront/addon-groups/${editingGroup}`,
                      { method: "PUT", body: payload });
                  else
                    await api("/api/storefront/addon-groups",
                      { method: "POST", body: payload });
                  setEditingGroup(null);
                  setGroupForm({ name: "", description: "",
                    minChoices: 0, maxChoices: 1, sortOrder: 0,
                    isActive: true });
                }, "Grupo de adicionais salvo.")}>
                {editingGroup ? "Salvar grupo" : "Criar grupo"}
              </button>
              {editingGroup && (
                <button className={btnGhost} disabled={busy}
                  onClick={() => setEditingGroup(null)}>
                  Cancelar</button>)}
            </div>
          </fieldset>)}
      </section>

      <section className={`${cardCls} mb-6`}>
        <h2 className="mb-3 text-lg font-bold">
          Horários de atendimento</h2>
        <ul className="space-y-2 text-sm">
          {data.hours.map((h: any) => (
            <li key={h.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
              <span>{WEEKDAYS[h.weekday]} · {h.opensAt}–{h.closesAt}
                {" · "}{h.allowsPickup && h.allowsDelivery
                  ? "retirada e entrega"
                  : h.allowsPickup ? "retirada" : "entrega"}
                {h.isActive ? "" : " · inativo"}</span>
              {canConfigure && (
                <span className="flex gap-2">
                  <button className={btnGhost} disabled={busy}
                    onClick={() => {
                      setEditingHour(h.id); setHourForm(h); }}>
                    Editar</button>
                  <button className={btnGhost} disabled={busy}
                    onClick={() => act(async () => {
                      await api(`/api/storefront/hours/${h.id}`,
                        { method: "DELETE" });
                    }, "Horário excluído.")}>Excluir</button>
                </span>)}
            </li>))}
          {data.hours.length === 0 && (
            <li className="opacity-70">Nenhum horário cadastrado.</li>)}
        </ul>
        {canConfigure && (
          <fieldset disabled={busy}
            className="mt-4 grid gap-3 sm:grid-cols-4">
            <div>
              <label className={labelCls}>Dia</label>
              <select className={inputCls} value={hourForm.weekday}
                onChange={(e) => setHourForm({ ...hourForm,
                  weekday: Number(e.target.value) })}>
                {WEEKDAYS.map((d, i) => (
                  <option key={d} value={i}>{d}</option>))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Abre</label>
              <input type="time" className={inputCls}
                value={hourForm.opensAt}
                onChange={(e) => setHourForm(
                  { ...hourForm, opensAt: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Fecha</label>
              <input type="time" className={inputCls}
                value={hourForm.closesAt}
                onChange={(e) => setHourForm(
                  { ...hourForm, closesAt: e.target.value })} />
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox"
                  checked={hourForm.allowsPickup}
                  onChange={(e) => setHourForm({ ...hourForm,
                    allowsPickup: e.target.checked })} /> Retirada
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox"
                  checked={hourForm.allowsDelivery}
                  onChange={(e) => setHourForm({ ...hourForm,
                    allowsDelivery: e.target.checked })} /> Entrega
              </label>
            </div>
            <div className="flex gap-2">
              <button className={btnCls} disabled={busy}
                onClick={() => act(async () => {
                  const payload = JSON.stringify(hourForm);
                  if (editingHour)
                    await api(`/api/storefront/hours/${editingHour}`,
                      { method: "PUT", body: payload });
                  else
                    await api("/api/storefront/hours",
                      { method: "POST", body: payload });
                  setEditingHour(null);
                }, "Horário salvo.")}>
                {editingHour ? "Salvar horário" : "Adicionar horário"}
              </button>
              {editingHour && (
                <button className={btnGhost} disabled={busy}
                  onClick={() => setEditingHour(null)}>
                  Cancelar</button>)}
            </div>
          </fieldset>)}
      </section>

      <section className={`${cardCls} mb-6`}>
        <h2 className="mb-3 text-lg font-bold">
          Exceções de calendário</h2>
        <ul className="space-y-2 text-sm">
          {data.exceptions.map((e: any) => (
            <li key={e.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
              <span>
                {e.exceptionDate.split("-").reverse().join("/")}
                {" · "}{e.kind === "fechado" ? "fechado"
                  : `${e.opensAt}–${e.closesAt}`}
                {e.publicMessage ? ` · ${e.publicMessage}` : ""}
                {e.isActive ? "" : " · inativa"}
              </span>
              {canConfigure && (
                <span className="flex gap-2">
                  <button className={btnGhost} disabled={busy}
                    onClick={() => {
                      setEditingException(e.id);
                      setExceptionForm({ ...e,
                        opensAt: e.opensAt ?? "09:00",
                        closesAt: e.closesAt ?? "13:00",
                        maxOrders: e.maxOrders ?? "",
                        publicMessage: e.publicMessage ?? "",
                        internalReason: e.internalReason ?? "" });
                    }}>Editar</button>
                  <button className={btnGhost} disabled={busy}
                    onClick={() => act(async () => {
                      await api(
                        `/api/storefront/exceptions/${e.id}`,
                        { method: "DELETE" });
                    }, "Exceção excluída.")}>Excluir</button>
                </span>)}
            </li>))}
          {data.exceptions.length === 0 && (
            <li className="opacity-70">Nenhuma exceção cadastrada.</li>)}
        </ul>
        {canConfigure && (
          <fieldset disabled={busy}
            className="mt-4 grid gap-3 sm:grid-cols-3">
            <div>
              <label className={labelCls}>Data</label>
              <input type="date" className={inputCls}
                value={exceptionForm.exceptionDate}
                onChange={(e) => setExceptionForm({ ...exceptionForm,
                  exceptionDate: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Tipo</label>
              <select className={inputCls} value={exceptionForm.kind}
                onChange={(e) => setExceptionForm({ ...exceptionForm,
                  kind: e.target.value })}>
                <option value="fechado">Fechado</option>
                <option value="horario_especial">
                  Horário especial</option>
              </select>
            </div>
            {exceptionForm.kind === "horario_especial" && (<>
              <div>
                <label className={labelCls}>Abre</label>
                <input type="time" className={inputCls}
                  value={exceptionForm.opensAt}
                  onChange={(e) => setExceptionForm(
                    { ...exceptionForm, opensAt: e.target.value })} />
              </div>
              <div>
                <label className={labelCls}>Fecha</label>
                <input type="time" className={inputCls}
                  value={exceptionForm.closesAt}
                  onChange={(e) => setExceptionForm(
                    { ...exceptionForm, closesAt: e.target.value })} />
              </div>
            </>)}
            <div>
              <label className={labelCls}>
                Mensagem pública (opcional)</label>
              <input className={inputCls}
                value={exceptionForm.publicMessage}
                onChange={(e) => setExceptionForm({ ...exceptionForm,
                  publicMessage: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Motivo interno</label>
              <input className={inputCls}
                value={exceptionForm.internalReason}
                onChange={(e) => setExceptionForm({ ...exceptionForm,
                  internalReason: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Pedidos máx. no dia (vazio = sem teto)</label>
              <input type="number" className={inputCls}
                value={exceptionForm.maxOrders}
                onChange={(e) => setExceptionForm({ ...exceptionForm,
                  maxOrders: e.target.value })} />
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox"
                  checked={exceptionForm.allowsPickup}
                  onChange={(e) => setExceptionForm(
                    { ...exceptionForm,
                      allowsPickup: e.target.checked })} /> Retirada
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox"
                  checked={exceptionForm.allowsDelivery}
                  onChange={(e) => setExceptionForm(
                    { ...exceptionForm,
                      allowsDelivery: e.target.checked })} /> Entrega
              </label>
            </div>
            <div className="flex items-end gap-2">
              <button className={btnCls} disabled={busy}
                onClick={() => act(async () => {
                  const payload = JSON.stringify({
                    exceptionDate: exceptionForm.exceptionDate,
                    kind: exceptionForm.kind,
                    opensAt: exceptionForm.kind === "fechado"
                      ? null : exceptionForm.opensAt,
                    closesAt: exceptionForm.kind === "fechado"
                      ? null : exceptionForm.closesAt,
                    allowsPickup: exceptionForm.allowsPickup,
                    allowsDelivery: exceptionForm.allowsDelivery,
                    maxOrders: numOrNull(exceptionForm.maxOrders),
                    publicMessage:
                      exceptionForm.publicMessage || null,
                    internalReason:
                      exceptionForm.internalReason || null,
                    isActive: exceptionForm.isActive,
                  });
                  if (editingException)
                    await api(
                      `/api/storefront/exceptions/${editingException}`,
                      { method: "PUT", body: payload });
                  else
                    await api("/api/storefront/exceptions",
                      { method: "POST", body: payload });
                  setEditingException(null);
                }, "Exceção salva.")}>
                {editingException
                  ? "Salvar exceção" : "Adicionar exceção"}
              </button>
              {editingException && (
                <button className={btnGhost} disabled={busy}
                  onClick={() => setEditingException(null)}>
                  Cancelar</button>)}
            </div>
          </fieldset>)}
      </section>

      <section className={cardCls}>
        <h2 className="mb-3 text-lg font-bold">Zonas de entrega</h2>
        <ul className="space-y-2 text-sm">
          {data.zones.map((z: any) => (
            <li key={z.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
              <span><strong>{z.name}</strong> · taxa {brl(z.deliveryFee)}
                {z.minOrderAmount
                  ? ` · mínimo ${brl(z.minOrderAmount)}` : ""}
                {z.freeShippingFrom !== null
                  && z.freeShippingFrom !== undefined
                  ? ` · grátis a partir de ${brl(z.freeShippingFrom)}`
                  : ""}
                {z.neighborhoods.length
                  ? ` · ${z.neighborhoods.join(", ")}` : ""}
                {z.isActive ? "" : " · inativa"}</span>
              {canConfigure && (
                <span className="flex gap-2">
                  <button className={btnGhost} disabled={busy}
                    onClick={() => {
                      setEditingZone(z.id);
                      setZoneForm({ name: z.name,
                        neighborhoodsText:
                          z.neighborhoods.join("\n"),
                        cepRangesText: z.cepRanges
                          .map((r: any) => `${r.start}-${r.end}`)
                          .join("\n"),
                        deliveryFee: z.deliveryFee ?? 0,
                        minOrderAmount: z.minOrderAmount ?? 0,
                        freeShippingFrom: z.freeShippingFrom ?? "",
                        extraLeadTimeHours: z.extraLeadTimeHours,
                        isActive: z.isActive,
                        sortOrder: z.sortOrder });
                    }}>Editar</button>
                  <button className={btnGhost} disabled={busy}
                    onClick={() => act(async () => {
                      await api(`/api/storefront/zones/${z.id}`,
                        { method: "DELETE" });
                    }, "Zona excluída.")}>Excluir</button>
                </span>)}
            </li>))}
          {data.zones.length === 0 && (
            <li className="opacity-70">
              Nenhuma zona: vale a taxa padrão das configurações
              de venda.</li>)}
        </ul>
        {canConfigure && (
          <fieldset disabled={busy}
            className="mt-4 grid gap-3 sm:grid-cols-3">
            <div>
              <label className={labelCls}>Nome da zona</label>
              <input className={inputCls} value={zoneForm.name}
                onChange={(e) => setZoneForm(
                  { ...zoneForm, name: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Taxa (R$)</label>
              <input type="number" step="0.01" className={inputCls}
                value={zoneForm.deliveryFee}
                onChange={(e) => setZoneForm(
                  { ...zoneForm, deliveryFee: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Pedido mínimo (R$)</label>
              <input type="number" step="0.01" className={inputCls}
                value={zoneForm.minOrderAmount}
                onChange={(e) => setZoneForm(
                  { ...zoneForm, minOrderAmount: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Frete grátis a partir de (R$)</label>
              <input type="number" step="0.01" className={inputCls}
                value={zoneForm.freeShippingFrom}
                onChange={(e) => setZoneForm(
                  { ...zoneForm, freeShippingFrom: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Prazo adicional (horas)</label>
              <input type="number" className={inputCls}
                value={zoneForm.extraLeadTimeHours}
                onChange={(e) => setZoneForm({ ...zoneForm,
                  extraLeadTimeHours: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Bairros (um por linha)</label>
              <textarea className={inputCls} rows={3}
                value={zoneForm.neighborhoodsText}
                onChange={(e) => setZoneForm({ ...zoneForm,
                  neighborhoodsText: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>
                Faixas de CEP (uma por linha, 50000000-50099999)</label>
              <textarea className={inputCls} rows={3}
                value={zoneForm.cepRangesText}
                onChange={(e) => setZoneForm({ ...zoneForm,
                  cepRangesText: e.target.value })} />
            </div>
            <div className="flex items-end gap-2">
              <button className={btnCls} disabled={busy}
                onClick={() => act(async () => {
                  const cepRanges = zoneForm.cepRangesText
                    .split("\n").map((l: string) => l.trim())
                    .filter(Boolean).map((l: string) => {
                      const [start, end] = l.split("-")
                        .map((x) => x.replace(/\D/g, ""));
                      return { start, end: end ?? start };
                    });
                  const payload = JSON.stringify({
                    name: zoneForm.name,
                    neighborhoods: zoneForm.neighborhoodsText
                      .split("\n").map((l: string) => l.trim())
                      .filter(Boolean),
                    cepRanges,
                    deliveryFee: numOr(zoneForm.deliveryFee, 0),
                    minOrderAmount:
                      numOr(zoneForm.minOrderAmount, 0),
                    freeShippingFrom:
                      numOrNull(zoneForm.freeShippingFrom),
                    extraLeadTimeHours:
                      numOr(zoneForm.extraLeadTimeHours, 0),
                    isActive: zoneForm.isActive,
                    sortOrder: numOr(zoneForm.sortOrder, 0),
                  });
                  if (editingZone)
                    await api(`/api/storefront/zones/${editingZone}`,
                      { method: "PUT", body: payload });
                  else
                    await api("/api/storefront/zones",
                      { method: "POST", body: payload });
                  setEditingZone(null);
                }, "Zona de entrega salva.")}>
                {editingZone ? "Salvar zona" : "Adicionar zona"}
              </button>
              {editingZone && (
                <button className={btnGhost} disabled={busy}
                  onClick={() => setEditingZone(null)}>
                  Cancelar</button>)}
            </div>
          </fieldset>)}
      </section>
      <StorefrontOrdersAdmin role={data.role} />
      <StorefrontReviewsAdmin role={data.role} />
      <StorefrontCouponsAdmin role={data.role}
        products={data.products} />
    </div>
  );
}
