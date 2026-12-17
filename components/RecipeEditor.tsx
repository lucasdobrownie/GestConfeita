"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// Fases 2–3 — Receitas / fichas técnicas (lista + editor mobile-first).
// Consome a API HTTP de receitas; o custo exibido vem do servidor
// (POST /api/recipes/cost-preview) e a simulação de lucro é local.

const inputCls = "w-full min-w-0 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2.5 outline-none focus:border-[#c47b3a]";
const labelCls = "block text-sm font-medium mb-1";
const btnPrimary = "rounded-full bg-[#c47b3a] px-5 py-3 font-bold text-white disabled:opacity-40";
const btnDark = "rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white disabled:opacity-40";
const btnGhost = "rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold disabled:opacity-40";
const UNITS = ["g", "kg", "ml", "l", "un"];

const SECTION_KINDS: { kind: string; label: string }[] = [
  { kind: "massa", label: "Ingredientes da receita (massa/base)" },
  { kind: "recheio", label: "Ingredientes do recheio" },
  { kind: "cobertura", label: "Cobertura" },
  { kind: "calda", label: "Calda" },
  { kind: "montagem", label: "Montagem e finalização" },
  { kind: "embalagem", label: "Embalagem" },
  { kind: "outro", label: "Outro" },
];
const kindLabel = (k: string) => SECTION_KINDS.find((s) => s.kind === k)?.label ?? k;
const PURPOSE_LABEL: Record<string, string> = { final: "Produto final", componente: "Componente", ambos: "Final e componente" };
const STATUS_LABEL: Record<string, string> = { rascunho: "Rascunho", ativa: "Ativa", inativa: "Inativa", publicada: "Publicada", arquivada: "Arquivada" };

const brl = (v: any) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const num = (v: any) => { const n = Number(String(v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : NaN; };
const pick = (o: any, ...keys: string[]) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const fmtDate = (v: any) => (v ? new Date(v).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—");
let uid = 0;
const key = () => `k${++uid}`;

async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, { headers: { "content-type": "application/json" }, ...init });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || `Erro ${r.status} ao falar com o servidor.`);
  return data;
}

function emptySection(kind: string): any {
  return { key: key(), kind, title: kindLabel(kind), instructions: "", items: [] };
}
function defaultForm(): any {
  return {
    name: "", purpose: "final", categoryId: "", description: "",
    yieldQty: "", yieldUnitCode: "un", yieldLabel: "", netWeightG: "", densityGPerMl: "",
    prepMinutes: "", ovenMinutes: "", restMinutes: "", instructions: "", notes: "",
    packagingCost: "0", gasCost: "0", energyCost: "0", waterCost: "0",
    gasMode: "manual", gasKg: "", energyMode: "manual", energyKwh: "",
    waterMode: "manual", waterLiters: "", lossPct: "",
    laborMinutes: "0", laborRate: "", markupPct: 100,
    sections: [emptySection("massa"), emptySection("recheio")],
    variantId: "", scaleFactor: "1", isPrimary: true, variantRecipeVersionId: "",
  };
}

// Normaliza o detalhe da API (aceita snake_case e camelCase) para o formulário.
function formFromDetail(d: any): any {
  const v = d.version ?? {};
  const link = (d.variantLinks ?? d.variant_links ?? []).find((l: any) => pick(l, "is_primary", "isPrimary")) ?? (d.variantLinks ?? [])[0];
  const f = defaultForm();
  f.name = d.name ?? "";
  f.purpose = d.purpose ?? "final";
  f.categoryId = pick(d, "category_id", "categoryId") ?? "";
  f.description = d.description ?? "";
  f.yieldQty = pick(v, "yield_qty", "yieldQty") ?? "";
  f.yieldUnitCode = pick(v, "yield_unit_code", "yieldUnitCode", "yield_unit", "yieldUnit") ?? "un";
  f.yieldLabel = pick(v, "yield_label", "yieldLabel") ?? "";
  f.netWeightG = pick(v, "net_weight_g", "netWeightG") ?? "";
  f.densityGPerMl = pick(v, "density_g_per_ml", "densityGPerMl") ?? "";
  f.prepMinutes = pick(v, "prep_minutes", "prepMinutes") ?? "";
  f.ovenMinutes = pick(v, "oven_minutes", "ovenMinutes") ?? "";
  f.restMinutes = pick(v, "rest_minutes", "restMinutes") ?? "";
  f.instructions = v.instructions ?? "";
  f.notes = v.notes ?? "";
  f.packagingCost = pick(v, "packaging_cost", "packagingCost") ?? "0";
  f.gasCost = pick(v, "gas_cost", "gasCost") ?? "0";
  f.energyCost = pick(v, "energy_cost", "energyCost") ?? "0";
  f.waterCost = pick(v, "water_cost", "waterCost") ?? "0";
  // Fase 3: utilidade por consumo × manual (exclusivos); perdas e valor/hora
  // anuláveis (vazio = padrão da empresa na configuração de precificação).
  const gasKg = v.gasKg ?? v.gas_kg; const energyKwh = v.energyKwh ?? v.energy_kwh;
  const waterLiters = v.waterLiters ?? v.water_liters;
  f.gasMode = gasKg !== null && gasKg !== undefined ? "consumo" : "manual";
  f.gasKg = gasKg ?? "";
  f.energyMode = energyKwh !== null && energyKwh !== undefined ? "consumo" : "manual";
  f.energyKwh = energyKwh ?? "";
  f.waterMode = waterLiters !== null && waterLiters !== undefined ? "consumo" : "manual";
  f.waterLiters = waterLiters ?? "";
  f.lossPct = (v.lossPct ?? v.loss_pct) ?? "";
  f.laborMinutes = pick(v, "labor_minutes", "laborMinutes") ?? "0";
  f.laborRate = (v.laborRate ?? v.labor_rate) ?? "";
  f.markupPct = Number(pick(v, "markup_pct", "markupPct") ?? 100);
  const sections = v.sections ?? [];
  f.sections = sections.length ? sections.map((s: any) => ({
    key: key(), kind: s.kind ?? "outro", title: s.title ?? kindLabel(s.kind ?? "outro"), instructions: s.instructions ?? "",
    items: (s.items ?? []).map((it: any) => {
      const type = pick(it, "item_type", "type") === "receita" || pick(it, "component_recipe_id", "componentRecipeId") ? "receita" : "ingrediente";
      return {
        key: key(), type,
        ingredientId: pick(it, "ingredient_id", "ingredientId") ?? "",
        componentRecipeId: pick(it, "component_recipe_id", "componentRecipeId") ?? "",
        componentVersionId: pick(it, "component_version_id", "componentVersionId") ?? "",
        name: pick(it, "ingredient_name", "ingredientName", "component_name", "componentName", "name") ?? "",
        qty: it.qty ?? "", unitCode: pick(it, "unit_code", "unitCode") ?? "g", notes: it.notes ?? "",
      };
    }),
  })) : [emptySection("massa")];
  if (link) {
    f.variantId = pick(link, "product_variant_id", "productVariantId") ?? "";
    f.scaleFactor = pick(link, "scale_factor", "scaleFactor") ?? "1";
    f.isPrimary = pick(link, "is_primary", "isPrimary") ?? true;
    f.variantRecipeVersionId = pick(link, "recipe_version_id", "recipeVersionId") ?? "";
  }
  return f;
}

function buildPayload(form: any, opts: { versionId?: string; confirmPackagingDuplicate?: boolean }): any {
  const optNum = (v: any) => { const n = num(v); return v === "" || v === null || v === undefined || Number.isNaN(n) ? undefined : n; };
  const payload: any = {
    name: String(form.name || "").trim(),
    purpose: form.purpose,
    yieldQty: num(form.yieldQty),
    yieldUnitCode: form.yieldUnitCode,
    prepMinutes: Math.round(num(form.prepMinutes) || 0),
    ovenMinutes: Math.round(num(form.ovenMinutes) || 0),
    restMinutes: Math.round(num(form.restMinutes) || 0),
    packagingCost: num(form.packagingCost) || 0,
    gasCost: form.gasMode === "consumo" ? 0 : num(form.gasCost) || 0,
    gasKg: form.gasMode === "consumo" ? num(form.gasKg) || 0 : null,
    energyCost: form.energyMode === "consumo" ? 0 : num(form.energyCost) || 0,
    energyKwh: form.energyMode === "consumo" ? num(form.energyKwh) || 0 : null,
    waterCost: form.waterMode === "consumo" ? 0 : num(form.waterCost) || 0,
    waterLiters: form.waterMode === "consumo" ? num(form.waterLiters) || 0 : null,
    lossPct: form.lossPct === "" || form.lossPct === null || form.lossPct === undefined ? null : num(form.lossPct),
    laborMinutes: Math.round(num(form.laborMinutes) || 0),
    laborRate: form.laborRate === "" || form.laborRate === null || form.laborRate === undefined ? null : num(form.laborRate) || 0,
    markupPct: Number(form.markupPct) || 0,
    sections: form.sections.map((s: any) => ({
      kind: s.kind,
      ...(s.title?.trim() ? { title: s.title.trim() } : {}),
      ...(s.instructions?.trim() ? { instructions: s.instructions.trim() } : {}),
      items: s.items.map((it: any) => it.type === "receita"
        ? { type: "receita", componentRecipeId: it.componentRecipeId, componentVersionId: it.componentVersionId, qty: num(it.qty), unitCode: it.unitCode, ...(it.notes?.trim() ? { notes: it.notes.trim() } : {}) }
        : { type: "ingrediente", ingredientId: it.ingredientId, qty: num(it.qty), unitCode: it.unitCode, ...(it.notes?.trim() ? { notes: it.notes.trim() } : {}) }),
    })),
    variantLink: form.variantId
      ? { productVariantId: form.variantId, ...(form.variantRecipeVersionId ? { recipeVersionId: form.variantRecipeVersionId } : {}), scaleFactor: num(form.scaleFactor) || 1, isPrimary: !!form.isPrimary }
      : null,
  };
  if (form.categoryId) payload.categoryId = form.categoryId;
  if (form.description?.trim()) payload.description = form.description.trim();
  if (form.yieldLabel?.trim()) payload.yieldLabel = form.yieldLabel.trim();
  if (optNum(form.netWeightG) !== undefined) payload.netWeightG = optNum(form.netWeightG);
  if (optNum(form.densityGPerMl) !== undefined) payload.densityGPerMl = optNum(form.densityGPerMl);
  if (form.instructions?.trim()) payload.instructions = form.instructions.trim();
  if (form.notes?.trim()) payload.notes = form.notes.trim();
  if (opts.versionId) payload.versionId = opts.versionId;
  if (opts.confirmPackagingDuplicate) payload.confirmPackagingDuplicate = true;
  return payload;
}

function payloadReadyForPreview(form: any): boolean {
  if (!(num(form.yieldQty) > 0)) return false;
  return form.sections.every((s: any) => s.items.every((it: any) =>
    num(it.qty) > 0 && (it.type === "receita" ? it.componentRecipeId && it.componentVersionId : it.ingredientId)));
}

// Subtotal da seção a partir do custo do servidor (array ou mapa).
function sectionSubtotal(cost: any, section: any, index: number): any {
  const subs = cost?.sectionSubtotals ?? cost?.section_subtotals;
  if (!subs) return undefined;
  if (Array.isArray(subs)) {
    const byIndex = subs[index];
    const val = (x: any) => (x === null || x === undefined ? undefined : typeof x === "object" ? pick(x, "subtotal", "total", "amount", "cost") : x);
    if (byIndex !== undefined && (typeof byIndex !== "object" || pick(byIndex, "kind") === undefined || pick(byIndex, "kind") === section.kind || subs.length === 1)) return val(byIndex);
    const byKind = subs.find((x: any) => x && typeof x === "object" && (x.kind === section.kind || x.title === section.title));
    return val(byKind);
  }
  return subs[section.kind] ?? subs[section.title];
}

export default function RecipeEditor() {
  const [view, setView] = useState<"list" | "editor">("list");
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [purpose, setPurpose] = useState("");
  const [productId, setProductId] = useState("");
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const [ingredients, setIngredients] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [componentRecipes, setComponentRecipes] = useState<any[]>([]);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [form, setForm] = useState<any>(defaultForm());
  const [cost, setCost] = useState<any | null>(null);
  const [previewErr, setPreviewErr] = useState("");
  const [confirmDup, setConfirmDup] = useState(false);
  const savedSnapshot = useRef<string>("");
  const dirty = useMemo(() => JSON.stringify(form) !== savedSnapshot.current, [form]);

  useEffect(() => {
    const pid = new URLSearchParams(window.location.search).get("productId") ?? "";
    if (pid) setProductId(pid);
  }, []);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: "20" });
      if (q) params.set("q", q);
      if (status) params.set("status", status);
      if (purpose) params.set("purpose", purpose);
      if (productId) params.set("productId", productId);
      const d = await api(`/api/recipes?${params}`);
      setItems(d.items ?? []); setTotal(d.total ?? 0); setPages(d.pages ?? Math.max(1, Math.ceil((d.total ?? 0) / 20)));
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [q, status, purpose, page, productId]);
  useEffect(() => { if (view === "list") loadList(); }, [view, loadList]);

  const loadRefs = useCallback(async () => {
    const [ing, prod, cat, rec] = await Promise.allSettled([
      api(`/api/ingredients?pageSize=100`), api(`/api/products?pageSize=100`),
      api(`/api/categories?pageSize=100`), api(`/api/recipes?pageSize=100`),
    ]);
    if (ing.status === "fulfilled") setIngredients(ing.value.items ?? []);
    if (prod.status === "fulfilled") setProducts(prod.value.items ?? []);
    if (cat.status === "fulfilled") setCategories((cat.value.items ?? []).filter((c: any) => c.scope === "produto"));
    if (rec.status === "fulfilled") setComponentRecipes(rec.value.items ?? []);
  }, []);
  useEffect(() => { loadRefs(); }, [loadRefs]);

  const variantOptions = useMemo(() => products.flatMap((p: any) =>
    (p.variants ?? []).map((v: any) => ({ id: v.id, productId: p.id, label: `${p.name} — ${v.name ?? "Padrão"}` }))), [products]);
  const filterProductName = products.find((p: any) => p.id === productId)?.name;

  // Prévia de custo no servidor, com debounce; mantém o último custo conhecido.
  useEffect(() => {
    if (view !== "editor" || !payloadReadyForPreview(form)) return;
    const t = setTimeout(async () => {
      try {
        const payload = buildPayload({ ...form, name: form.name?.trim() || "Prévia" }, { confirmPackagingDuplicate: confirmDup });
        if (editingId) payload.recipeId = editingId;
        const d = await api(`/api/recipes/cost-preview`, { method: "POST", body: JSON.stringify(payload) });
        setCost(d.cost ?? d); setPreviewErr("");
      } catch (e: any) { setPreviewErr(e.message); }
    }, 600);
    return () => clearTimeout(t);
  }, [form, view, confirmDup, editingId]);

  const set = (k: string, v: any) => setForm((f: any) => ({ ...f, [k]: v }));
  const setSections = (sections: any[]) => setForm((f: any) => ({ ...f, sections }));
  const patchSection = (si: number, patch: any) => setSections(form.sections.map((s: any, i: number) => (i === si ? { ...s, ...patch } : s)));
  const patchItem = (si: number, ii: number, patch: any) =>
    patchSection(si, { items: form.sections[si].items.map((it: any, i: number) => (i === ii ? { ...it, ...patch } : it)) });

  function startNew() {
    const f = defaultForm();
    if (productId) {
      const opt = variantOptions.find((o) => o.productId === productId);
      if (opt) { f.variantId = opt.id; f.isPrimary = true; }
    }
    setEditingId(null); setDetail(null); setForm(f); setCost(null); setConfirmDup(false);
    savedSnapshot.current = JSON.stringify(f);
    setErr(""); setMsg(""); setView("editor"); window.scrollTo({ top: 0 });
  }

  async function openRecipe(id: string) {
    setBusy(true); setErr(""); setMsg("");
    try {
      const d = await api(`/api/recipes/${id}`);
      const f = formFromDetail(d);
      setEditingId(id); setDetail(d); setForm(f); setCost(d.cost ?? null); setConfirmDup(false);
      savedSnapshot.current = JSON.stringify(f);
      setView("editor"); window.scrollTo({ top: 0 });
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function refreshDetail(id: string, fallback?: any) {
    try {
      const d = await api(`/api/recipes/${id}`);
      const f = formFromDetail(d);
      setDetail(d); setForm(f); setCost(d.cost ?? cost); savedSnapshot.current = JSON.stringify(f);
      return d;
    } catch { if (fallback) { setDetail(fallback); } return fallback; }
  }

  async function save(): Promise<string | null> {
    if (!form.name?.trim()) { setErr("Dê um nome à receita antes de salvar."); return null; }
    if (!(num(form.yieldQty) > 0)) { setErr("Informe o rendimento (quantidade maior que zero)."); return null; }
    const draftVersionId = detail?.version?.status === "rascunho" ? detail.version.id : undefined;
    const payload = buildPayload(form, { versionId: draftVersionId, confirmPackagingDuplicate: confirmDup });
    const d = editingId
      ? await api(`/api/recipes/${editingId}`, { method: "PUT", body: JSON.stringify(payload) })
      : await api(`/api/recipes`, { method: "POST", body: JSON.stringify(payload) });
    const id = d.id ?? editingId;
    setEditingId(id);
    await refreshDetail(id, d);
    loadRefs();
    return id;
  }

  async function onSave() {
    setBusy(true); setErr(""); setMsg("");
    try {
      const wasPublished = detail?.version?.status === "publicada";
      const id = await save();
      if (id) setMsg(wasPublished ? "Novo rascunho de versão salvo. A versão publicada continua valendo até você publicar este rascunho." : "Rascunho salvo.");
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function onPublish() {
    if (!confirm("Publicar esta versão da receita? Ela passa a ser a versão oficial (a anterior fica arquivada) e um registro do custo atual é gravado no histórico.")) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      let id = editingId;
      if (!id || dirty) id = await save();
      if (!id) return;
      const versionId = detail?.version?.status === "rascunho" ? detail.version.id : undefined;
      const d = await api(`/api/recipes/${id}/publish`, { method: "POST", body: JSON.stringify({ ...(versionId ? { versionId } : {}), ...(confirmDup ? { confirmPackagingDuplicate: true } : {}) }) });
      await refreshDetail(id, d); loadRefs();
      setMsg("Versão publicada.");
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function onSnapshot() {
    if (!editingId) { setErr("Salve a receita antes de registrar o custo no histórico."); return; }
    setBusy(true); setErr(""); setMsg("");
    try {
      let id = editingId;
      if (dirty) { const saved = await save(); if (saved) id = saved; }
      await api(`/api/recipes/${id}/snapshots`, { method: "POST", body: JSON.stringify({}) });
      await refreshDetail(id);
      setMsg("Custo atual registrado no histórico.");
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function onDelete() {
    if (!editingId) return;
    if (!confirm(`Excluir a receita “${form.name}”? Ela sai das listas, mas o histórico é preservado. Se estiver em uso como componente ou vinculada a um produto, a exclusão é bloqueada.`)) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      await api(`/api/recipes/${editingId}`, { method: "DELETE" });
      setMsg("Receita excluída."); setView("list"); loadRefs();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  }

  async function uploadPhoto(file: File) {
    if (!editingId) { setErr("Salve a receita antes de enviar a foto da ficha."); return; }
    const fd = new FormData(); fd.append("file", file);
    const r = await fetch(`/api/recipes/${editingId}/images`, { method: "POST", body: fd });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { setErr(d.message || d.error || "Erro ao enviar foto."); return; }
    setMsg("Foto da ficha enviada."); await refreshDetail(editingId);
  }

  const nav = (
    <nav className="mb-5 flex gap-2 overflow-x-auto pb-1" aria-label="Módulos">
      {[{ label: "Produtos", href: "/produtos" }, { label: "Receitas", href: "/receitas" }, { label: "Precificação", href: "/precificacao" }, { label: "Estoque", href: "/estoque" }, { label: "Compras", href: "/compras" }, { label: "Ingredientes", href: "/ingredientes" }, { label: "Categorias", href: "/categorias" }, { label: "Fornecedores", href: "/fornecedores" }].map((n) => (
        <a key={n.href} href={n.href} className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${n.href === "/receitas" ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>{n.label}</a>
      ))}
    </nav>
  );
  const header = (
    <header className="py-5">
      <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">GESTCONFEITA · NÚCLEO OPERACIONAL</p>
      <h1 className="text-3xl font-bold">Receitas</h1>
      <p className="text-sm opacity-70">Fichas técnicas e custo por receita — ambiente privado de desenvolvimento, Fase 3.</p>
    </header>
  );
  const banners = (<>
    {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
    {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}
  </>);

  if (view === "list") {
    return (
      <div className="mx-auto max-w-5xl px-4 pb-24">
        {header}{nav}{banners}
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <button onClick={startNew} className={btnPrimary}>+ Nova receita</button>
          {productId && (
            <span className="rounded-full bg-[#f3e3cf] px-4 py-2 text-sm font-semibold">
              Produto: {filterProductName ?? "selecionado"} · <a className="underline" href="/receitas">ver todas</a>
            </span>
          )}
        </div>
        <div className="mb-4 grid gap-2 sm:grid-cols-3">
          <input aria-label="Buscar receita" className={inputCls} placeholder="Buscar receita…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          <select aria-label="Filtrar por status" className={inputCls} value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">Todos os status</option><option value="rascunho">Rascunho</option><option value="ativa">Ativa</option><option value="inativa">Inativa</option>
          </select>
          <select aria-label="Filtrar por finalidade" className={inputCls} value={purpose} onChange={(e) => { setPurpose(e.target.value); setPage(1); }}>
            <option value="">Todas as finalidades</option><option value="final">Produto final</option><option value="componente">Componente</option><option value="ambos">Final e componente</option>
          </select>
        </div>
        {loading ? <p>Carregando…</p> : items.length === 0 ? (
          <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
            <p className="font-semibold">{q || status || purpose || productId ? "Nenhuma receita com esses filtros." : "Nenhuma receita ainda."}</p>
            <p className="text-sm opacity-70">{q || status || purpose || productId
              ? "Ajuste a busca/filtros ou crie uma receita nova para este produto."
              : "Crie a primeira ficha técnica: ingredientes por seção (massa, recheio…), rendimento e custos — o custo total e por unidade aparece na hora."}</p>
            <button onClick={startNew} className={`${btnPrimary} mt-4`}>Criar receita</button>
          </div>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {items.map((item) => <RecipeCard key={item.id} item={item} busy={busy} onOpen={() => openRecipe(item.id)} />)}
          </ul>
        )}
        <div className="mt-5 flex items-center justify-between text-sm">
          <span>{total} receita(s) · página {page} de {pages}</span>
          <span className="flex gap-2">
            <button disabled={page <= 1} onClick={() => setPage(page - 1)} className={`${btnGhost} disabled:opacity-40`}>Anterior</button>
            <button disabled={page >= pages} onClick={() => setPage(page + 1)} className={`${btnGhost} disabled:opacity-40`}>Próxima</button>
          </span>
        </div>
      </div>
    );
  }

  // ---- Editor ----
  const totalCost = cost ? Number(pick(cost, "totalCost", "total_cost")) : NaN;
  const unitCost = cost ? Number(pick(cost, "unitCost", "unit_cost")) : NaN;
  const isComplete = cost ? pick(cost, "isComplete", "is_complete") !== false : true;
  const dupRisk = !!cost && !!pick(cost, "packagingDuplicateRisk", "packaging_duplicate_risk");
  const markup = Math.min(500, Math.max(0, Number(form.markupPct) || 0));
  const simTotal = Number.isFinite(totalCost) ? totalCost * (1 + markup / 100) : NaN;
  const yieldQty = num(form.yieldQty);
  const simUnit = Number.isFinite(simTotal) && yieldQty > 0 ? simTotal / yieldQty : NaN;
  const marginPct = markup > 0 ? (markup / (100 + markup)) * 100 : 0;
  const versionStatus = detail?.version?.status;
  const versionNumber = pick(detail?.version ?? {}, "version_number", "versionNumber") ?? pick(detail ?? {}, "current_version_number", "currentVersionNumber");

  return (
    <div className="mx-auto max-w-5xl px-4">
      {header}{nav}{banners}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button onClick={() => { setView("list"); setErr(""); }} className={btnGhost}>← Receitas</button>
        <h2 className="text-lg font-bold">{editingId ? `Editar: ${form.name || "receita"}` : "Nova receita"}</h2>
        {editingId && <span className="rounded-full bg-[#f3e3cf] px-3 py-1 text-xs font-semibold">{STATUS_LABEL[detail?.status] ?? detail?.status ?? ""}{versionNumber ? ` · versão ${versionNumber}` : ""}{versionStatus ? ` (${STATUS_LABEL[versionStatus] ?? versionStatus})` : ""}</span>}
        {dirty && editingId && <span className="text-xs font-semibold text-[#c47b3a]">alterações não salvas</span>}
      </div>
      {versionStatus === "publicada" && (
        <p className="mb-4 rounded-xl bg-amber-100 px-4 py-3 text-sm text-amber-900">Esta receita está <strong>publicada</strong>. Ao salvar alterações, um <strong>novo rascunho de versão</strong> é criado — a versão publicada continua valendo até você publicar o rascunho.</p>
      )}

      <form onSubmit={(e) => { e.preventDefault(); onSave(); }} className="grid gap-4 pb-6">
        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h3 className="mb-4 font-bold">Identificação</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div><label className={labelCls}>Nome da receita *</label><input required className={inputCls} value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Ex.: Brownie recheado" /></div>
            <div><label className={labelCls}>Finalidade</label>
              <select className={inputCls} value={form.purpose} onChange={(e) => set("purpose", e.target.value)}>
                <option value="final">Produto final</option><option value="componente">Componente (usada dentro de outras receitas)</option><option value="ambos">Final e componente</option>
              </select></div>
            <div><label className={labelCls}>Categoria (de produto)</label>
              <select className={inputCls} value={form.categoryId} onChange={(e) => set("categoryId", e.target.value)}>
                <option value="">Sem categoria</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></div>
            <div className="sm:col-span-2"><label className={labelCls}>Descrição</label><textarea className={inputCls} rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} /></div>
          </div>
        </section>

        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h3 className="mb-4 font-bold">Rendimento e tempos</h3>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div><label className={labelCls}>Rende (qtd.) *</label><input type="number" step="any" min="0" required className={inputCls} value={form.yieldQty} onChange={(e) => set("yieldQty", e.target.value)} placeholder="15" /></div>
            <div><label className={labelCls}>Unidade</label><select className={inputCls} value={form.yieldUnitCode} onChange={(e) => set("yieldUnitCode", e.target.value)}>{UNITS.map((u) => <option key={u} value={u}>{u}</option>)}</select></div>
            <div><label className={labelCls}>Rótulo do rendimento</label><input className={inputCls} value={form.yieldLabel} onChange={(e) => set("yieldLabel", e.target.value)} placeholder="Ex.: unidades, forma 20×20" /></div>
            <div><label className={labelCls}>Peso líquido total (g)</label><input type="number" step="any" min="0" className={inputCls} value={form.netWeightG} onChange={(e) => set("netWeightG", e.target.value)} /></div>
            <div><label className={labelCls}>Preparo (min)</label><input type="number" min="0" className={inputCls} value={form.prepMinutes} onChange={(e) => set("prepMinutes", e.target.value)} /></div>
            <div><label className={labelCls}>Forno (min)</label><input type="number" min="0" className={inputCls} value={form.ovenMinutes} onChange={(e) => set("ovenMinutes", e.target.value)} /></div>
            <div><label className={labelCls}>Descanso (min)</label><input type="number" min="0" className={inputCls} value={form.restMinutes} onChange={(e) => set("restMinutes", e.target.value)} /></div>
            <div><label className={labelCls}>Densidade g/ml (se converter peso ↔ volume)</label><input type="number" step="any" min="0" className={inputCls} value={form.densityGPerMl} onChange={(e) => set("densityGPerMl", e.target.value)} placeholder="Ex.: 1,03" /></div>
          </div>
        </section>

        {form.sections.map((section: any, si: number) => (
          <SectionBlock key={section.key} section={section} si={si} form={form} ingredients={ingredients}
            componentRecipes={componentRecipes.filter((r: any) => r.id !== editingId)}
            subtotal={sectionSubtotal(cost, section, si)}
            patchSection={patchSection} patchItem={patchItem} setSections={setSections} />
        ))}
        <AddSection existingKinds={form.sections.map((s: any) => s.kind)} onAdd={(kind) => setSections([...form.sections, emptySection(kind)])} />

        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h3 className="mb-4 font-bold">Modo de preparo geral</h3>
          <textarea className={inputCls} rows={5} value={form.instructions} onChange={(e) => set("instructions", e.target.value)} placeholder="Passo a passo da receita inteira (as instruções de cada seção ficam nos blocos acima)." />
          <label className={`${labelCls} mt-4`}>Observações internas</label>
          <textarea className={inputCls} rows={2} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
        </section>

        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h3 className="mb-1 font-bold">Custos diretos, perdas e utilidades desta ficha</h3>
          <p className="mb-4 text-sm opacity-70">Somam uma vez ao custo de produção. Se a embalagem já estiver como item numa seção, não repita aqui (o sistema avisa o risco de duplicar). Cada utilidade é <strong>valor manual OU consumo × tarifa da empresa</strong>, nunca os dois. Perdas e valor/hora vazios usam o padrão da configuração de precificação; sem configuração, valem 0 explicitamente neste resumo.</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div><label className={labelCls}>Embalagem (R$)</label><input type="number" step="any" min="0" className={inputCls} value={form.packagingCost} onChange={(e) => set("packagingCost", e.target.value)} /></div>
            <div><label className={labelCls}>Perdas/desperdícios (% dos itens; vazio = padrão da empresa)</label><input type="number" step="any" min="0" max="99.9999" className={inputCls} value={form.lossPct} onChange={(e) => set("lossPct", e.target.value)} placeholder="Ex.: 5" />
              <p className="mt-1 text-xs opacity-70">Fração do que é comprado/preparado e não vira produto vendável (ajuste por divisão). Unidade pronta descartada: reduza o rendimento, não some perda por cima.</p></div>
            <UtilityField label="Gás" mode={form.gasMode} setMode={(v: string) => set("gasMode", v)}
              manualValue={form.gasCost} setManual={(v: string) => set("gasCost", v)}
              consumptionValue={form.gasKg} setConsumption={(v: string) => set("gasKg", v)}
              consumptionLabel="Consumo de gás (kg) × tarifa da empresa" />
            <UtilityField label="Energia" mode={form.energyMode} setMode={(v: string) => set("energyMode", v)}
              manualValue={form.energyCost} setManual={(v: string) => set("energyCost", v)}
              consumptionValue={form.energyKwh} setConsumption={(v: string) => set("energyKwh", v)}
              consumptionLabel="Consumo de energia (kWh) × tarifa da empresa" />
            <UtilityField label="Água" mode={form.waterMode} setMode={(v: string) => set("waterMode", v)}
              manualValue={form.waterCost} setManual={(v: string) => set("waterCost", v)}
              consumptionValue={form.waterLiters} setConsumption={(v: string) => set("waterLiters", v)}
              consumptionLabel="Consumo de água (litros) × tarifa da empresa" />
            <div><label className={labelCls}>Mão de obra (min)</label><input type="number" min="0" className={inputCls} value={form.laborMinutes} onChange={(e) => set("laborMinutes", e.target.value)} /></div>
            <div><label className={labelCls}>Valor da hora (R$/h; vazio = padrão da empresa)</label><input type="number" step="any" min="0" className={inputCls} value={form.laborRate} onChange={(e) => set("laborRate", e.target.value)} placeholder="Padrão da empresa" />
              <p className="mt-1 text-xs opacity-70">Encargos % vêm da configuração. Equipe fixa/salariada entra nas despesas indiretas, não aqui — para não contar duas vezes.</p></div>
            <div><label className={labelCls}>Mão de obra nesta ficha (sem encargos)</label><p className="rounded-xl bg-[#fff8ef] px-3 py-2.5 font-semibold">{form.laborRate === "" ? "valor/hora padrão da empresa (ver simulador)" : brl(((num(form.laborMinutes) || 0) / 60) * (num(form.laborRate) || 0))}</p></div>
          </div>
          {cost && <p className="mt-3 text-sm opacity-75">Itens: {brl(pick(cost, "itemsCost", "items_cost"))} · perdas: {brl(pick(cost, "lossCost", "loss_cost"))} · componentes: {brl(pick(cost, "componentsCost", "components_cost"))} · custos diretos: {brl(pick(cost, "directCost", "direct_cost"))}{Array.isArray(cost.missingPricingInputs) && cost.missingPricingInputs.length > 0 ? ` · premissas faltantes neste resumo: ${cost.missingPricingInputs.join(", ")} (configure tarifas/valor-hora em Precificação)` : ""}</p>}
          <p className="mt-2 text-sm opacity-75">Este resumo é o custo de produção da ficha. Indiretos, impostos, taxas, preço mínimo/sugerido e lucro ficam no <a className="font-semibold underline" href="/precificacao">simulador de precificação</a>.</p>
        </section>

        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h3 className="mb-1 font-bold">Vínculo com produto/variação (opcional)</h3>
          <p className="mb-4 text-sm opacity-70">Liga esta ficha à variação que ela produz. Escala 2 = a variação usa o dobro da ficha.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2"><label className={labelCls}>Produto — variação</label>
              <select className={inputCls} value={form.variantId} onChange={(e) => set("variantId", e.target.value)}>
                <option value="">Sem vínculo</option>
                {variantOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
              {variantOptions.length === 0 && <p className="mt-1 text-sm opacity-70">Nenhum produto cadastrado ainda — <a className="underline" href="/produtos">cadastre em Produtos</a>.</p>}
            </div>
            <div><label className={labelCls}>Fator de escala</label><input type="number" step="any" min="0" className={inputCls} value={form.scaleFactor} onChange={(e) => set("scaleFactor", e.target.value)} /></div>
          </div>
          <label className="mt-3 flex items-center gap-2"><input type="checkbox" checked={form.isPrimary} disabled={!form.variantId} onChange={(e) => set("isPrimary", e.target.checked)} /> Receita principal desta variação</label>
          {form.variantId && (
            <p className="mt-3"><a className="inline-block rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white" href={`/precificacao?variacao=${form.variantId}`}>Abrir simulador de preço desta variação</a>
            <span className="ml-2 text-sm opacity-70">Salve e publique a ficha antes para o preço oficial valer.</span></p>
          )}
        </section>

        <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
          <h3 className="mb-3 font-bold">Foto da ficha</h3>
          {detail?.images?.length ? (
            <div className="mb-3 flex flex-wrap gap-2">
              {detail.images.map((img: any) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={img.id} src={`/api/images/${img.id}`} alt={img.alt_text || img.altText || form.name} className="h-28 w-28 rounded-2xl object-cover" />
              ))}
            </div>
          ) : <p className="mb-3 text-sm opacity-70">Nenhuma foto ainda (processo ou resultado da receita).</p>}
          <label className={`inline-block ${editingId ? "cursor-pointer" : "opacity-40"} rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold`}>
            {editingId ? "Enviar foto" : "Salve a receita para enviar foto"}
            <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" disabled={!editingId} onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadPhoto(f); e.target.value = ""; }} />
          </label>
        </section>

        {(detail?.versions?.length > 0 || detail?.snapshots?.length > 0) && (
          <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
            <h3 className="mb-3 font-bold">Histórico</h3>
            {detail.versions?.length > 0 && (<>
              <p className="mb-1 text-sm font-semibold">Versões</p>
              <ul className="mb-4 grid gap-1 text-sm">
                {detail.versions.map((v: any) => (
                  <li key={v.id} className="flex flex-wrap justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
                    <span>Versão {pick(v, "version_number", "versionNumber")} · {STATUS_LABEL[v.status] ?? v.status}</span>
                    <span className="opacity-70">{fmtDate(pick(v, "published_at", "publishedAt") ?? v.created_at ?? v.createdAt)}</span>
                  </li>
                ))}
              </ul>
            </>)}
            {detail.snapshots?.length > 0 && (<>
              <p className="mb-1 text-sm font-semibold">Custos registrados (foto do custo na época)</p>
              <ul className="grid gap-1 text-sm">
                {detail.snapshots.map((s: any) => (
                  <li key={s.id} className="flex flex-wrap justify-between gap-2 rounded-xl bg-[#fff8ef] px-3 py-2">
                    <span>{fmtDate(pick(s, "calculated_at", "calculatedAt") ?? s.created_at ?? s.createdAt)} · {{ publicacao: "publicação", manual: "manual", migracao: "migração" }[s.reason as string] ?? s.reason ?? ""}</span>
                    <span className="font-semibold">{brl(pick(s, "total_cost", "totalCost"))} · {brl(pick(s, "unit_cost", "unitCost"))}/un{pick(s, "is_complete", "isComplete") === false ? " · incompleto" : ""}</span>
                  </li>
                ))}
              </ul>
            </>)}
          </section>
        )}

        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy} className={btnPrimary}>{editingId && versionStatus === "publicada" ? "Salvar novo rascunho" : "Salvar rascunho"}</button>
          <button type="button" disabled={busy} onClick={onPublish} className="rounded-full bg-[#3b2416] px-5 py-3 font-bold text-white disabled:opacity-40">Publicar versão</button>
          <button type="button" disabled={busy || !editingId} onClick={onSnapshot} className={`${btnGhost} px-5 py-3`}>Registrar custo atual</button>
          {editingId && <button type="button" disabled={busy} onClick={onDelete} className="rounded-full border border-red-200 bg-red-50 px-5 py-3 font-semibold text-red-800 disabled:opacity-40">Excluir receita</button>}
        </div>
      </form>

      {/* Resumo fixo no rodapé */}
      <div className="sticky bottom-0 -mx-4 border-t border-[#e5d5c3] bg-[#fff8ef]/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto max-w-5xl">
          {!isComplete && <p className="mb-2 rounded-lg bg-amber-100 px-3 py-2 text-sm font-semibold text-amber-900">⚠ Custo incompleto: há ingrediente sem preço cadastrado. O total abaixo está subestimado — cadastre o preço em Ingredientes.</p>}
          {dupRisk && (
            <label className="mb-2 flex items-start gap-2 rounded-lg bg-amber-100 px-3 py-2 text-sm text-amber-900">
              <input type="checkbox" className="mt-1" checked={confirmDup} onChange={(e) => setConfirmDup(e.target.checked)} />
              <span><strong>Risco de embalagem duplicada:</strong> há item de embalagem numa seção e custo manual de embalagem. Confirmo que são custos diferentes e quero somar os dois.</span>
            </label>
          )}
          {previewErr && <p className="mb-2 text-xs text-red-800">Prévia de custo indisponível: {previewErr} (mostrando o último custo conhecido)</p>}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm sm:grid-cols-4">
            <p>Custo total<br /><strong className="text-lg">{brl(totalCost)}</strong></p>
            <p>Custo unitário<br /><strong className="text-lg">{brl(unitCost)}</strong>{form.yieldLabel ? <span className="opacity-70"> /{form.yieldLabel}</span> : null}</p>
            <p>Preço simulado (total)<br /><strong className="text-lg text-[#c47b3a]">{brl(simTotal)}</strong></p>
            <p>Preço simulado (unitário)<br /><strong className="text-lg text-[#c47b3a]">{brl(simUnit)}</strong></p>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button type="button" aria-label="Diminuir lucro" className="h-10 w-10 shrink-0 rounded-full bg-white border border-[#e5d5c3] text-xl font-bold" onClick={() => set("markupPct", Math.max(0, markup - 1))}>−</button>
            <div className="min-w-0 flex-1">
              <label className="block text-xs font-semibold">Lucro sobre o custo: {markup}% <span className="font-normal opacity-70">(margem sobre a venda: {marginPct.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}% — só indicador)</span></label>
              <input type="range" min={0} max={500} step={1} value={markup} onChange={(e) => set("markupPct", Number(e.target.value))} className="w-full accent-[#c47b3a]" aria-label="Lucro sobre o custo, de 0 a 500 por cento" />
            </div>
            <button type="button" aria-label="Aumentar lucro" className="h-10 w-10 shrink-0 rounded-full bg-white border border-[#e5d5c3] text-xl font-bold" onClick={() => set("markupPct", Math.min(500, markup + 1))}>+</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function UtilityField({ label, mode, setMode, manualValue, setManual, consumptionValue, setConsumption, consumptionLabel }: any) {
  return (
    <div>
      <label className={labelCls}>{label}</label>
      <select aria-label={`Modo de ${label}`} className={`${inputCls} mb-2`} value={mode} onChange={(e) => setMode(e.target.value)}>
        <option value="manual">Valor manual (R$)</option>
        <option value="consumo">Consumo × tarifa da empresa</option>
      </select>
      {mode === "consumo"
        ? <><input type="number" step="any" min="0" className={inputCls} value={consumptionValue} onChange={(e) => setConsumption(e.target.value)} aria-label={consumptionLabel} />
            <p className="mt-1 text-xs opacity-70">{consumptionLabel}. Sem tarifa configurada, o custo fica incompleto no simulador.</p></>
        : <input type="number" step="any" min="0" className={inputCls} value={manualValue} onChange={(e) => setManual(e.target.value)} aria-label={`${label} manual em reais`} />}
    </div>
  );
}

function RecipeCard({ item, busy, onOpen }: { item: any; busy: boolean; onOpen: () => void }) {
  const total = pick(item, "totalCost", "total_cost") ?? pick(item.cost ?? {}, "totalCost", "total_cost");
  const unit = pick(item, "unitCost", "unit_cost") ?? pick(item.cost ?? {}, "unitCost", "unit_cost");
  const complete = (pick(item, "isComplete", "is_complete") ?? pick(item.cost ?? {}, "isComplete", "is_complete")) !== false;
  const sections = item.sections ?? item.sectionSummary ?? item.section_summary ?? [];
  const link = item.primaryLink ?? item.variantLink ?? item.primary_link ?? item.variant_link;
  const linkLabel = link ? (typeof link === "string" ? link : [pick(link, "productName", "product_name"), pick(link, "variantName", "variant_name")].filter(Boolean).join(" — ")) : pick(item, "productName", "product_name");
  const version = pick(item, "current_version_number", "currentVersionNumber");
  const yieldQty = pick(item, "yieldQty", "yield_qty");
  const yieldUnit = pick(item, "yieldUnit", "yield_unit_code", "yieldUnitCode");
  return (
    <li className="rounded-3xl bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-bold">{item.name}</p>
        {(item.purpose === "componente" || item.purpose === "ambos") && <span className="rounded-full bg-[#3b2416] px-2 py-0.5 text-xs font-semibold text-[#fff8ef]">componente</span>}
        <span className="rounded-full bg-[#f3e3cf] px-2 py-0.5 text-xs font-semibold">{STATUS_LABEL[item.status] ?? item.status}{version ? ` · v${version}` : ""}</span>
        {!complete && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">custo incompleto</span>}
      </div>
      <p className="mt-1 text-sm opacity-75">
        {PURPOSE_LABEL[item.purpose] ?? item.purpose}
        {yieldQty ? ` · rende ${yieldQty} ${yieldUnit ?? ""}` : ""}
        {linkLabel ? ` · ${linkLabel}` : ""}
      </p>
      {Array.isArray(sections) && sections.length > 0 && (
        <p className="mt-1 text-sm opacity-75">{sections.map((s: any) => typeof s === "string" ? s : `${s.title ?? kindLabel(s.kind)}${pick(s, "subtotal", "total") !== undefined ? ` ${brl(pick(s, "subtotal", "total"))}` : ""}`).join(" · ")}</p>
      )}
      <p className="mt-2 text-sm">Custo total <strong>{brl(total)}</strong> · unitário <strong>{brl(unit)}</strong></p>
      <button onClick={onOpen} disabled={busy} className={`${btnDark} mt-3`}>Abrir ficha</button>
    </li>
  );
}

function AddSection({ existingKinds, onAdd }: { existingKinds: string[]; onAdd: (kind: string) => void }) {
  const available = SECTION_KINDS.filter((s) => !existingKinds.includes(s.kind));
  const [kind, setKind] = useState("");
  const selected = available.some((s) => s.kind === kind) ? kind : available[0]?.kind ?? "";
  if (available.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-3xl border border-dashed border-[#c47b3a] bg-white/60 p-4">
      <span className="text-sm font-semibold">Adicionar seção:</span>
      <select aria-label="Tipo da nova seção" className={`${inputCls} w-auto flex-1 sm:flex-none`} value={selected} onChange={(e) => setKind(e.target.value)}>
        {available.map((s) => <option key={s.kind} value={s.kind}>{s.label}</option>)}
      </select>
      <button type="button" onClick={() => selected && onAdd(selected)} className={btnDark}>Adicionar</button>
    </div>
  );
}

function SectionBlock({ section, si, form, ingredients, componentRecipes, subtotal, patchSection, patchItem, setSections }: any) {
  const [ingSearch, setIngSearch] = useState("");
  const [ingId, setIngId] = useState("");
  const [compId, setCompId] = useState("");
  const filteredIng = ingredients.filter((i: any) => i.name.toLowerCase().includes(ingSearch.trim().toLowerCase()));
  const dupIds = section.items.filter((it: any, idx: number) => it.type === "ingrediente" && section.items.findIndex((x: any) => x.type === "ingrediente" && x.ingredientId === it.ingredientId) !== idx).map((it: any) => it.ingredientId);

  function addIngredient() {
    const ing = ingredients.find((i: any) => i.id === (ingId || filteredIng[0]?.id));
    if (!ing) return;
    patchSection(si, { items: [...section.items, { key: key(), type: "ingrediente", ingredientId: ing.id, componentRecipeId: "", componentVersionId: "", name: ing.name, qty: "", unitCode: ing.base_unit_code ?? "g", notes: "" }] });
    setIngId(""); setIngSearch("");
  }
  function addComponent() {
    const rec = componentRecipes.find((r: any) => r.id === compId);
    if (!rec || !rec.publishedVersionId) return;
    patchSection(si, { items: [...section.items, { key: key(), type: "receita", ingredientId: "", componentRecipeId: rec.id, componentVersionId: rec.publishedVersionId, name: rec.name, qty: "1", unitCode: pick(rec, "yieldUnit", "yield_unit_code", "yieldUnitCode") ?? "un", notes: "" }] });
    setCompId("");
  }
  function moveItem(ii: number, targetSi: number) {
    if (targetSi === si) return;
    const item = section.items[ii];
    setSections(form.sections.map((s: any, i: number) =>
      i === si ? { ...s, items: s.items.filter((_: any, j: number) => j !== ii) }
        : i === targetSi ? { ...s, items: [...s.items, item] } : s));
  }
  function reorder(ii: number, dir: -1 | 1) {
    const items = [...section.items]; const j = ii + dir;
    if (j < 0 || j >= items.length) return;
    [items[ii], items[j]] = [items[j], items[ii]];
    patchSection(si, { items });
  }
  const itemName = (it: any) => it.name
    || (it.type === "receita" ? componentRecipes.find((r: any) => r.id === it.componentRecipeId)?.name : ingredients.find((i: any) => i.id === it.ingredientId)?.name)
    || "(item)";

  return (
    <section className="rounded-3xl bg-white p-4 shadow-sm sm:p-6">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input aria-label="Título da seção" className={`${inputCls} min-w-0 flex-1 font-bold`} value={section.title} onChange={(e) => patchSection(si, { title: e.target.value })} />
        <span className="rounded-full bg-[#f3e3cf] px-3 py-1 text-xs font-semibold">{kindLabel(section.kind)}</span>
        <span className="text-sm font-bold">Subtotal: {brl(subtotal)}</span>
        <button type="button" className="rounded-full border border-red-200 bg-red-50 px-3 py-1 text-xs font-semibold text-red-800"
          onClick={() => { if (!section.items.length || confirm(`Remover a seção “${section.title}” e seus itens?`)) setSections(form.sections.filter((_: any, i: number) => i !== si)); }}>
          Remover seção
        </button>
      </div>

      {section.items.length === 0
        ? <p className="mb-3 text-sm opacity-70">Seção vazia — adicione ingredientes ou uma receita-componente abaixo.</p>
        : (
          <ul className="mb-3 grid gap-2">
            {section.items.map((it: any, ii: number) => (
              <li key={it.key} className="rounded-2xl bg-[#fff8ef] p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 font-semibold">{itemName(it)}{it.type === "receita" && <span className="ml-2 rounded-full bg-[#3b2416] px-2 py-0.5 text-xs font-semibold text-[#fff8ef]">receita-componente</span>}</p>
                  <span className="flex gap-1">
                    <button type="button" aria-label="Mover para cima" disabled={ii === 0} onClick={() => reorder(ii, -1)} className="h-9 w-9 rounded-full bg-white border border-[#e5d5c3] font-bold disabled:opacity-30">↑</button>
                    <button type="button" aria-label="Mover para baixo" disabled={ii === section.items.length - 1} onClick={() => reorder(ii, 1)} className="h-9 w-9 rounded-full bg-white border border-[#e5d5c3] font-bold disabled:opacity-30">↓</button>
                    <button type="button" aria-label="Remover item" onClick={() => patchSection(si, { items: section.items.filter((_: any, j: number) => j !== ii) })} className="h-9 w-9 rounded-full border border-red-200 bg-red-50 font-bold text-red-800">×</button>
                  </span>
                </div>
                {dupIds.includes(it.ingredientId) && it.type === "ingrediente" && <p className="mt-1 text-xs font-semibold text-amber-800">Este ingrediente aparece mais de uma vez nesta seção — confira se não é duplicidade (pode somar as quantidades numa linha só).</p>}
                <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div><label className={labelCls}>Quantidade</label><input type="number" step="any" min="0" className={inputCls} value={it.qty} onChange={(e) => patchItem(si, ii, { qty: e.target.value })} placeholder="0" /></div>
                  <div><label className={labelCls}>Unidade</label><select className={inputCls} value={it.unitCode} onChange={(e) => patchItem(si, ii, { unitCode: e.target.value })}>{UNITS.map((u) => <option key={u} value={u}>{u}</option>)}</select></div>
                  <div><label className={labelCls}>Mover para seção</label>
                    <select className={inputCls} value={si} onChange={(e) => moveItem(ii, Number(e.target.value))}>
                      {form.sections.map((s: any, i: number) => <option key={s.key} value={i}>{s.title}</option>)}
                    </select></div>
                  <div><label className={labelCls}>Observação</label><input className={inputCls} value={it.notes} onChange={(e) => patchItem(si, ii, { notes: e.target.value })} /></div>
                </div>
              </li>
            ))}
          </ul>
        )}

      <div className="grid gap-3 border-t border-[#f3e3cf] pt-3 sm:grid-cols-2">
        <div>
          <label className={labelCls}>Adicionar ingrediente</label>
          {ingredients.length === 0
            ? <p className="text-sm opacity-70">Nenhum ingrediente cadastrado — <a className="underline" href="/ingredientes">cadastre em Ingredientes</a> (com preço, para o custo ficar completo).</p>
            : (<>
              <input className={`${inputCls} mb-2`} placeholder="Buscar ingrediente…" value={ingSearch} onChange={(e) => setIngSearch(e.target.value)} aria-label="Buscar ingrediente" />
              <div className="flex gap-2">
                <select className={`${inputCls} min-w-0 flex-1`} value={ingId || filteredIng[0]?.id || ""} onChange={(e) => setIngId(e.target.value)} aria-label="Ingrediente">
                  {filteredIng.length === 0 && <option value="">Nenhum encontrado</option>}
                  {filteredIng.map((i: any) => <option key={i.id} value={i.id}>{i.name} · {i.unit_cost_base === null || i.unit_cost_base === undefined ? "sem preço" : `${brl(i.unit_cost_base)}/${i.base_unit_code}`}</option>)}
                </select>
                <button type="button" disabled={filteredIng.length === 0} onClick={addIngredient} className={`${btnDark} shrink-0`}>Adicionar</button>
              </div>
            </>)}
        </div>
        <div>
          <label className={labelCls}>Adicionar receita-componente</label>
          {componentRecipes.length === 0
            ? <p className="text-sm opacity-70">Nenhuma outra receita cadastrada. Crie e <strong>publique</strong> uma receita (ex.: brigadeiro) para usá-la como componente aqui — o custo dela entra uma vez só.</p>
            : (<>
              <div className="flex gap-2">
                <select className={`${inputCls} min-w-0 flex-1`} value={compId} onChange={(e) => setCompId(e.target.value)} aria-label="Receita-componente">
                  <option value="">Escolha a receita…</option>
                  {componentRecipes.map((r: any) => {
                    const published = !!r.publishedVersionId;
                    const y = pick(r, "yieldQty", "yield_qty"); const yu = pick(r, "yieldUnit", "yield_unit_code", "yieldUnitCode");
                    const c = pick(r, "totalCost", "total_cost") ?? pick(r.cost ?? {}, "totalCost", "total_cost");
                    return <option key={r.id} value={r.id} disabled={!published}>{r.name}{y ? ` · rende ${y} ${yu ?? ""}` : ""}{c !== undefined ? ` · custo ${brl(c)}` : ""}{published ? "" : " · sem versão publicada"}</option>;
                  })}
                </select>
                <button type="button" disabled={!compId} onClick={addComponent} className={`${btnDark} shrink-0`}>Adicionar</button>
              </div>
              {componentRecipes.some((r: any) => !r.publishedVersionId) && <p className="mt-1 text-xs opacity-70">Receitas sem versão publicada ficam desabilitadas: publique a receita-componente antes de usá-la.</p>}
            </>)}
        </div>
      </div>

      <label className={`${labelCls} mt-3`}>Instruções desta seção</label>
      <textarea className={inputCls} rows={2} value={section.instructions} onChange={(e) => patchSection(si, { instructions: e.target.value })} placeholder={`Como preparar: ${section.title.toLowerCase()}…`} />
    </section>
  );
}
