"use client";
/**
 * Cupons da loja (Fase 9, etapa 2), interno: owner/admin CRUD;
 * member lê código/valor/usos para operar; viewer só resumo sem
 * código nem valor (matriz aplicada no servidor/RLS). Cupom nunca
 * é listado na vitrine — o cliente digita no checkout.
 */
import { useCallback, useEffect, useState } from "react";
import { api, inputCls, labelCls } from "@/components/Nav";

const btnCls = "rounded-full bg-[#3b2416] px-4 py-2 text-sm "
  + "font-semibold text-[#fff8ef] disabled:opacity-50";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white "
  + "px-3 py-1.5 text-sm font-semibold disabled:opacity-50";
const cardCls = "rounded-3xl bg-white p-4 shadow-sm sm:p-6";
const brl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR",
      { style: "currency", currency: "BRL" });
const numOrNull = (v: any) =>
  v === "" || v === null || v === undefined ? null : Number(v);
const TYPE_LABEL: Record<string, string> = {
  percentual: "Percentual", valor_fixo: "Valor fixo",
  frete_gratis: "Frete grátis",
};
const SCOPE_LABEL: Record<string, string> = {
  tudo: "Tudo", categoria: "Categoria", produto: "Produto",
  variacao: "Variação",
};
const emptyForm = {
  code: "", couponType: "percentual", value: "",
  maxDiscountAmount: "", minSubtotalAmount: "",
  scopeType: "tudo", scopeCategoryId: "", scopeProductId: "",
  scopeVariantId: "", startsAt: "", endsAt: "",
  maxUsesTotal: "", maxUsesPerCustomer: "",
  firstPurchaseOnly: false, isActive: true,
};

export function StorefrontCouponsAdmin({ role, products }: {
  role: string; products: any[];
}) {
  const [data, setData] = useState<any>(null);
  const [form, setForm] = useState<any>(emptyForm);
  const [editing, setEditing] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const canEdit = role === "owner" || role === "admin";

  const load = useCallback(async () => {
    try { setData(await api("/api/storefront/coupons")); }
    catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function act(fn: () => Promise<any>, ok: string) {
    setBusy(true); setErr(""); setMsg("");
    try { await fn(); setMsg(ok); await load(); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  }
  const set = (k: string, v: any) =>
    setForm((f: any) => ({ ...f, [k]: v }));

  const categories = [...new Map(products
    .filter((p) => p.categoryId)
    .map((p) => [p.categoryId,
      { id: p.categoryId, name: p.categoryName ?? "Categoria" }]))
    .values()];
  const variants = products.flatMap((p) =>
    p.variants.map((v: any) => ({
      ...v, productName: p.name })));

  const save = () => act(async () => {
    const payload = JSON.stringify({
      code: form.code, couponType: form.couponType,
      value: form.couponType === "frete_gratis"
        ? 0 : numOrNull(form.value) ?? 0,
      maxDiscountAmount: numOrNull(form.maxDiscountAmount),
      minSubtotalAmount: numOrNull(form.minSubtotalAmount) ?? 0,
      scopeType: form.scopeType,
      scopeCategoryId: form.scopeType === "categoria"
        ? form.scopeCategoryId || null : null,
      scopeProductId: form.scopeType === "produto"
        ? form.scopeProductId || null : null,
      scopeVariantId: form.scopeType === "variacao"
        ? form.scopeVariantId || null : null,
      startsAt: form.startsAt
        ? new Date(form.startsAt).toISOString() : null,
      endsAt: form.endsAt
        ? new Date(form.endsAt).toISOString() : null,
      maxUsesTotal: numOrNull(form.maxUsesTotal),
      maxUsesPerCustomer: numOrNull(form.maxUsesPerCustomer),
      firstPurchaseOnly: form.firstPurchaseOnly,
      isActive: form.isActive,
    });
    if (editing)
      await api(`/api/storefront/coupons/${editing}`,
        { method: "PUT", body: payload });
    else
      await api("/api/storefront/coupons",
        { method: "POST", body: payload });
    setEditing(null); setForm(emptyForm);
  }, "Cupom salvo.");

  const edit = (c: any) => {
    setEditing(c.id);
    setForm({
      code: c.code, couponType: c.couponType,
      value: c.value ?? "",
      maxDiscountAmount: c.maxDiscountAmount ?? "",
      minSubtotalAmount: c.minSubtotalAmount ?? "",
      scopeType: c.scopeType,
      scopeCategoryId: c.scopeCategoryId ?? "",
      scopeProductId: c.scopeProductId ?? "",
      scopeVariantId: c.scopeVariantId ?? "",
      startsAt: c.startsAt ? c.startsAt.slice(0, 16) : "",
      endsAt: c.endsAt ? c.endsAt.slice(0, 16) : "",
      maxUsesTotal: c.maxUsesTotal ?? "",
      maxUsesPerCustomer: c.maxUsesPerCustomer ?? "",
      firstPurchaseOnly: c.firstPurchaseOnly,
      isActive: c.isActive,
    });
  };

  return (
    <section className={`${cardCls} mb-6`}>
      <h2 className="text-lg font-bold">Cupons</h2>
      <p className="mt-1 text-sm opacity-75">
        O cliente digita o código no checkout; cupons nunca são
        listados na vitrine. Usos contam reservado + consumido.
      </p>
      {msg && <p className="mt-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mt-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}
      {!data
        ? <p className="mt-3 text-sm opacity-70">Carregando…</p>
        : data.summary
          ? <p className="mt-3 text-sm">
              {data.summary.total} cupom(ns) cadastrado(s),{" "}
              {data.summary.active} ativo(s),{" "}
              {data.summary.redemptionsActive} uso(s) em andamento.
              Códigos e valores ficam com a operação.
            </p>
          : (<>
            {data.coupons.length === 0
              ? <p className="mt-3 text-sm opacity-75">
                  Nenhum cupom cadastrado.</p>
              : (
                <ul className="mt-3 divide-y">
                  {data.coupons.map((c: any) => (
                    <li key={c.id} className="py-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-bold">{c.code}</span>
                        <span className="text-sm">
                          {TYPE_LABEL[c.couponType]}
                          {c.couponType === "percentual"
                            ? ` de ${c.value}%` : ""}
                          {c.couponType === "valor_fixo"
                            ? ` de ${brl(c.value)}` : ""}
                          {c.maxDiscountAmount !== null
                            ? ` · teto ${brl(c.maxDiscountAmount)}`
                            : ""}
                          {!c.isActive ? " · inativo" : ""}
                        </span>
                      </div>
                      <p className="mt-1 text-xs opacity-75">
                        Escopo: {SCOPE_LABEL[c.scopeType]}
                        {c.minSubtotalAmount !== null
                          ? ` · mínimo ${brl(c.minSubtotalAmount)}`
                          : ""}
                        {c.maxUsesTotal !== null
                          ? ` · até ${c.maxUsesTotal} usos` : ""}
                        {c.maxUsesPerCustomer !== null
                          ? ` · ${c.maxUsesPerCustomer} por cliente`
                          : ""}
                        {c.firstPurchaseOnly
                          ? " · primeira compra" : ""}
                        {c.endsAt
                          ? ` · válido até ${new Date(c.endsAt)
                              .toLocaleDateString("pt-BR")}` : ""}
                      </p>
                      <p className="mt-1 text-xs opacity-75">
                        Usos: {c.usesReserved} reservado(s),{" "}
                        {c.usesConsumed} consumido(s),{" "}
                        {c.usesReleased} liberado(s)
                      </p>
                      {canEdit && (
                        <div className="mt-2 flex gap-2">
                          <button className={btnGhost}
                            disabled={busy}
                            onClick={() => edit(c)}>Editar</button>
                          <button className={btnGhost}
                            disabled={busy}
                            onClick={() => act(
                              () => api(
                                `/api/storefront/coupons/${c.id}`,
                                { method: "DELETE" }),
                              "Cupom excluído.")}>
                            Excluir</button>
                        </div>)}
                    </li>))}
                </ul>)}
            {canEdit && (
              <fieldset className="mt-4 border-t pt-4"
                disabled={busy}>
                <legend className="font-semibold">
                  {editing ? "Editar cupom" : "Novo cupom"}
                </legend>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className={labelCls}>Código
                    <input className={inputCls} value={form.code}
                      autoCapitalize="characters"
                      onChange={(e) => set("code", e.target.value)}
                      placeholder="Ex.: BEM10" />
                  </label>
                  <label className={labelCls}>Tipo
                    <select className={inputCls}
                      value={form.couponType}
                      onChange={(e) =>
                        set("couponType", e.target.value)}>
                      <option value="percentual">Percentual</option>
                      <option value="valor_fixo">Valor fixo</option>
                      <option value="frete_gratis">
                        Frete grátis</option>
                    </select>
                  </label>
                  {form.couponType !== "frete_gratis" && (
                    <label className={labelCls}>
                      {form.couponType === "percentual"
                        ? "Percentual (%)" : "Valor (R$)"}
                      <input className={inputCls} type="number"
                        min="0" step="0.01" value={form.value}
                        onChange={(e) =>
                          set("value", e.target.value)} />
                    </label>)}
                  {form.couponType === "percentual" && (
                    <label className={labelCls}>
                      Teto do desconto (R$, opcional)
                      <input className={inputCls} type="number"
                        min="0" step="0.01"
                        value={form.maxDiscountAmount}
                        onChange={(e) => set(
                          "maxDiscountAmount", e.target.value)} />
                    </label>)}
                  <label className={labelCls}>
                    Subtotal mínimo (R$, opcional)
                    <input className={inputCls} type="number"
                      min="0" step="0.01"
                      value={form.minSubtotalAmount}
                      onChange={(e) => set(
                        "minSubtotalAmount", e.target.value)} />
                  </label>
                  <label className={labelCls}>Escopo
                    <select className={inputCls}
                      value={form.scopeType}
                      onChange={(e) =>
                        set("scopeType", e.target.value)}>
                      <option value="tudo">Tudo</option>
                      <option value="categoria">Categoria</option>
                      <option value="produto">Produto</option>
                      <option value="variacao">Variação</option>
                    </select>
                  </label>
                  {form.scopeType === "categoria" && (
                    <label className={labelCls}>Categoria
                      <select className={inputCls}
                        value={form.scopeCategoryId}
                        onChange={(e) => set(
                          "scopeCategoryId", e.target.value)}>
                        <option value="">Escolha…</option>
                        {categories.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}</option>))}
                      </select>
                    </label>)}
                  {form.scopeType === "produto" && (
                    <label className={labelCls}>Produto
                      <select className={inputCls}
                        value={form.scopeProductId}
                        onChange={(e) => set(
                          "scopeProductId", e.target.value)}>
                        <option value="">Escolha…</option>
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}</option>))}
                      </select>
                    </label>)}
                  {form.scopeType === "variacao" && (
                    <label className={labelCls}>Variação
                      <select className={inputCls}
                        value={form.scopeVariantId}
                        onChange={(e) => set(
                          "scopeVariantId", e.target.value)}>
                        <option value="">Escolha…</option>
                        {variants.map((v: any) => (
                          <option key={v.id} value={v.id}>
                            {v.productName} · {v.name}</option>))}
                      </select>
                    </label>)}
                  <label className={labelCls}>Válido a partir de
                    <input className={inputCls}
                      type="datetime-local" value={form.startsAt}
                      onChange={(e) =>
                        set("startsAt", e.target.value)} />
                  </label>
                  <label className={labelCls}>Válido até
                    <input className={inputCls}
                      type="datetime-local" value={form.endsAt}
                      onChange={(e) =>
                        set("endsAt", e.target.value)} />
                  </label>
                  <label className={labelCls}>
                    Limite total de usos (opcional)
                    <input className={inputCls} type="number"
                      min="1" step="1" value={form.maxUsesTotal}
                      onChange={(e) =>
                        set("maxUsesTotal", e.target.value)} />
                  </label>
                  <label className={labelCls}>
                    Limite por cliente (opcional)
                    <input className={inputCls} type="number"
                      min="1" step="1"
                      value={form.maxUsesPerCustomer}
                      onChange={(e) => set(
                        "maxUsesPerCustomer", e.target.value)} />
                  </label>
                </div>
                <div className="mt-3 flex flex-wrap gap-4 text-sm">
                  <label className="flex items-center gap-2">
                    <input type="checkbox"
                      checked={form.firstPurchaseOnly}
                      onChange={(e) => set(
                        "firstPurchaseOnly", e.target.checked)} />
                    Somente primeira compra
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={form.isActive}
                      onChange={(e) =>
                        set("isActive", e.target.checked)} />
                    Ativo
                  </label>
                </div>
                <div className="mt-4 flex gap-2">
                  <button className={btnCls} disabled={busy}
                    onClick={save}>
                    {editing ? "Salvar cupom" : "Criar cupom"}
                  </button>
                  {editing && (
                    <button className={btnGhost} disabled={busy}
                      onClick={() => {
                        setEditing(null); setForm(emptyForm);
                      }}>Cancelar</button>)}
                </div>
              </fieldset>)}
          </>)}
    </section>
  );
}
