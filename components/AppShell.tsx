"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { uploadViaQuarantine } from "@/components/upload-client";
import { SignedImage } from "@/components/SignedImage";

type Section = "products" | "ingredients" | "categories" | "suppliers";
const NAV: { id: Section | "recipes"; label: string; href: string }[] = [
  { id: "products", label: "Produtos", href: "/produtos" },
  { id: "recipes", label: "Receitas", href: "/receitas" },
  { id: "pricing" as any, label: "Precificação", href: "/precificacao" },
  { id: "stock" as any, label: "Estoque", href: "/estoque" },
  { id: "purchases" as any, label: "Compras", href: "/compras" },
  { id: "ingredients", label: "Ingredientes", href: "/ingredientes" },
  { id: "categories", label: "Categorias", href: "/categorias" },
  { id: "suppliers", label: "Fornecedores", href: "/fornecedores" },
  { id: "customers" as any, label: "Clientes", href: "/clientes" },
  { id: "quotes" as any, label: "Orçamentos", href: "/orcamentos" },
  { id: "orders" as any, label: "Encomendas", href: "/encomendas" },
  { id: "storefront" as any, label: "Loja", href: "/loja-configuracoes" },
];
const TITLES: Record<Section, string> = { products: "Produtos", ingredients: "Ingredientes", categories: "Categorias", suppliers: "Fornecedores" };
const brl = (v: number | null | undefined) => v === null || v === undefined ? "—" : v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const inputCls = "w-full rounded-xl border border-[#e5d5c3] bg-white px-3 py-2.5 outline-none focus:border-[#c47b3a]";
const labelCls = "block text-sm font-medium mb-1";

async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, { headers: { "content-type": "application/json" }, ...init });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "Erro ao salvar.");
  return data;
}

export default function AppShell({ section }: { section: Section }) {
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [form, setForm] = useState<any>({});
  const [categories, setCategories] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRequest.current;
    setLoading(true);
    setErr("");
    try {
      const d = await api(`/api/${section}?q=${encodeURIComponent(q)}&page=${page}&pageSize=20`);
      if (requestId !== loadRequest.current) return;
      setItems(Array.isArray(d.items) ? d.items : []);
      setTotal(Number.isFinite(d.total) ? d.total : 0);
    } catch (e: any) {
      if (requestId !== loadRequest.current) return;
      setItems([]);
      setTotal(0);
      setErr(e.message || "Não foi possível carregar os registros.");
    } finally {
      if (requestId === loadRequest.current) setLoading(false);
    }
  }, [section, q, page]);
  useEffect(() => {
    load();
    return () => { loadRequest.current += 1; };
  }, [load]);
  useEffect(() => {
    api(`/api/categories?pageSize=100`).then((d) => setCategories(d.items)).catch(() => {});
    api(`/api/suppliers?pageSize=100`).then((d) => setSuppliers(d.items)).catch(() => {});
  }, []);

  const set = (k: string, v: any) => setForm((f: any) => ({ ...f, [k]: v }));
  const numOrNull = (v: any) => (v === "" || v === undefined || v === null ? null : Number(v));

  function startNew() { setEditing(null); setForm(defaultForm(section)); setErr(""); setMsg(""); }
  function startEdit(item: any) { setEditing(item); setForm(formFromItem(section, item)); setErr(""); setMsg(""); window.scrollTo({ top: 0, behavior: "smooth" }); }

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const payload = payloadFromForm(section, form, numOrNull);
      if (editing) await api(`/api/${section}/${editing.id}`, { method: "PUT", body: JSON.stringify(payload) });
      else await api(`/api/${section}`, { method: "POST", body: JSON.stringify(payload) });
      setMsg(editing ? "Alterações salvas." : "Cadastro criado.");
      setEditing(null); setForm(defaultForm(section));
      await load();
      if (section === "categories") api(`/api/categories?pageSize=100`).then((d) => setCategories(d.items)).catch(() => {});
      if (section === "suppliers") api(`/api/suppliers?pageSize=100`).then((d) => setSuppliers(d.items)).catch(() => {});
    } catch (e: any) { setErr(e.message); }
  }
  async function remove(item: any) {
    if (!confirm(`Excluir “${item.name}”? Ele sai das listas, mas o histórico é preservado.`)) return;
    try { await api(`/api/${section}/${item.id}`, { method: "DELETE" }); setMsg("Excluído."); await load(); }
    catch (e: any) { setErr(e.message); }
  }
  async function uploadPhoto(productId: string, file: File) {
    try {
      await uploadViaQuarantine({
        family: "foto-produto", target: { productId }, file,
      });
    } catch (e: any) { setErr(e.message); return; }
    setMsg("Foto enviada."); await load();
  }

  const scopeCats = categories.filter((c) => c.scope === (section === "products" ? "produto" : "ingrediente"));

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">GESTCONFEITA · NÚCLEO OPERACIONAL</p>
        <h1 className="text-3xl font-bold">{TITLES[section]}</h1>
        <p className="text-sm opacity-70">Ambiente privado de desenvolvimento — Fase 4, etapa 2.</p>
      </header>
      <nav className="mb-5 flex gap-2 overflow-x-auto pb-1" aria-label="Módulos">
        {NAV.map((n) => (
          <a key={n.id} href={n.href} className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${n.id === section ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>{n.label}</a>
        ))}
      </nav>

      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
        <h2 className="mb-4 text-lg font-bold">{editing ? `Editar: ${editing.name}` : `Novo cadastro`}</h2>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
          {section === "categories" && (<>
            <div><label className={labelCls}>Nome</label><input required className={inputCls} value={form.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="Ex.: Brownies" /></div>
            <div><label className={labelCls}>Tipo</label><select className={inputCls} value={form.scope ?? "produto"} onChange={(e) => set("scope", e.target.value)}><option value="produto">Categoria de produto</option><option value="ingrediente">Categoria de ingrediente</option></select></div>
            <div><label className={labelCls}>Ordem</label><input type="number" className={inputCls} value={form.sortOrder ?? 0} onChange={(e) => set("sortOrder", e.target.value)} /></div>
            <label className="flex items-center gap-2 pt-6"><input type="checkbox" checked={form.isActive ?? true} onChange={(e) => set("isActive", e.target.checked)} /> Ativa</label>
          </>)}
          {section === "suppliers" && (<>
            <div><label className={labelCls}>Nome</label><input required className={inputCls} value={form.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="Ex.: Distribuidora Central" /></div>
            <div><label className={labelCls}>Telefone / WhatsApp</label><input className={inputCls} value={form.phone ?? ""} onChange={(e) => set("phone", e.target.value)} /></div>
            <div><label className={labelCls}>E-mail</label><input type="email" className={inputCls} value={form.email ?? ""} onChange={(e) => set("email", e.target.value)} /></div>
            <div><label className={labelCls}>Observações</label><input className={inputCls} value={form.notes ?? ""} onChange={(e) => set("notes", e.target.value)} /></div>
          </>)}
          {section === "ingredients" && (<>
            <div><label className={labelCls}>Nome</label><input required className={inputCls} value={form.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="Ex.: Chocolate meio amargo" /></div>
            <div><label className={labelCls}>Tipo</label><select className={inputCls} value={form.kind ?? "ingrediente"} onChange={(e) => set("kind", e.target.value)}><option value="ingrediente">Ingrediente</option><option value="embalagem">Embalagem</option><option value="insumo">Insumo</option></select></div>
            <div><label className={labelCls}>Categoria</label><select className={inputCls} value={form.categoryId ?? ""} onChange={(e) => set("categoryId", e.target.value)}><option value="">Sem categoria</option>{scopeCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
            <div><label className={labelCls}>Unidade base (uso na receita)</label><select className={inputCls} value={form.baseUnitCode ?? "g"} onChange={(e) => set("baseUnitCode", e.target.value)}>{["g","kg","ml","l","un"].map((u) => <option key={u} value={u}>{u}</option>)}</select></div>
            <div><label className={labelCls}>Fornecedor</label><select className={inputCls} value={form.supplierId ?? ""} onChange={(e) => set("supplierId", e.target.value)}><option value="">Sem fornecedor</option>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
            <div className="grid grid-cols-3 gap-2">
              <div><label className={labelCls}>Qtd. compra</label><input type="number" step="any" min="0" className={inputCls} value={form.purchaseQty ?? ""} onChange={(e) => set("purchaseQty", e.target.value)} placeholder="5" /></div>
              <div><label className={labelCls}>Unid.</label><select className={inputCls} value={form.purchaseUnitCode ?? "kg"} onChange={(e) => set("purchaseUnitCode", e.target.value)}>{["g","kg","ml","l","un"].map((u) => <option key={u} value={u}>{u}</option>)}</select></div>
              <div><label className={labelCls}>Preço (R$)</label><input type="number" step="any" min="0" className={inputCls} value={form.purchasePrice ?? ""} onChange={(e) => set("purchasePrice", e.target.value)} placeholder="25,00" /></div>
            </div>
            <div><label className={labelCls}>Densidade g/ml (só p/ converter peso ↔ volume)</label><input type="number" step="any" min="0" className={inputCls} value={form.densityGPerMl ?? ""} onChange={(e) => set("densityGPerMl", e.target.value)} placeholder="Ex.: 1,03" /></div>
            <div><label className={labelCls}>Observações</label><input className={inputCls} value={form.notes ?? ""} onChange={(e) => set("notes", e.target.value)} /></div>
          </>)}
          {section === "products" && (<>
            <div><label className={labelCls}>Nome</label><input required className={inputCls} value={form.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="Ex.: Brownie recheado" /></div>
            <div><label className={labelCls}>Categoria</label><select className={inputCls} value={form.categoryId ?? ""} onChange={(e) => set("categoryId", e.target.value)}><option value="">Sem categoria</option>{scopeCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
            <div><label className={labelCls}>Status</label><select className={inputCls} value={form.status ?? "rascunho"} onChange={(e) => set("status", e.target.value)}><option value="rascunho">Rascunho</option><option value="ativo">Ativo</option><option value="inativo">Inativo</option></select></div>
            <div><label className={labelCls}>Tipo</label><select className={inputCls} value={form.productType ?? "produzido"} onChange={(e) => set("productType", e.target.value)}><option value="produzido">Produzido</option><option value="revenda">Revenda</option></select></div>
            <div className="sm:col-span-2"><label className={labelCls}>Descrição</label><textarea className={inputCls} rows={2} value={form.description ?? ""} onChange={(e) => set("description", e.target.value)} /></div>
            <div><label className={labelCls}>Sabores (separados por vírgula)</label><input className={inputCls} value={form.flavorsText ?? ""} onChange={(e) => set("flavorsText", e.target.value)} placeholder="Brigadeiro, Ninho" /></div>
            <div className="grid grid-cols-2 gap-2">
              <div><label className={labelCls}>Peso líquido (g)</label><input type="number" step="any" min="0" className={inputCls} value={form.netWeightG ?? ""} onChange={(e) => set("netWeightG", e.target.value)} /></div>
              <div><label className={labelCls}>Preparo (min)</label><input type="number" min="0" className={inputCls} value={form.prepMinutes ?? ""} onChange={(e) => set("prepMinutes", e.target.value)} /></div>
            </div>
            <div className="sm:col-span-2 rounded-2xl bg-[#fff8ef] p-3">
              <p className="mb-2 font-semibold">Variação principal</p>
              <div className="grid gap-2 sm:grid-cols-3">
                <div><label className={labelCls}>Nome/tamanho</label><input className={inputCls} value={form.variantName ?? "Padrão"} onChange={(e) => set("variantName", e.target.value)} placeholder="Ex.: 20 cm" /></div>
                <div><label className={labelCls}>SKU</label><input className={inputCls} value={form.variantSku ?? ""} onChange={(e) => set("variantSku", e.target.value)} /></div>
                <div><label className={labelCls}>Preço da variação (R$)</label><input type="number" step="any" min="0" className={inputCls} value={form.variantPrice ?? ""} onChange={(e) => set("variantPrice", e.target.value)} /></div>
              </div>
            </div>
            <label className="flex items-center gap-2"><input type="checkbox" checked={form.isVisibleInStore ?? false} onChange={(e) => set("isVisibleInStore", e.target.checked)} /> Visível na loja (prepara a Fase 9)</label>
          </>)}
          <div className="flex gap-2 sm:col-span-2">
            <button className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white" type="submit">{editing ? "Salvar alterações" : "Cadastrar"}</button>
            {editing && <button type="button" onClick={startNew} className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">Cancelar edição</button>}
          </div>
        </form>
      </section>

      <div className="mb-4 flex items-center gap-2">
        <input aria-label="Buscar" className={inputCls} placeholder={`Buscar em ${TITLES[section].toLowerCase()}…`} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
      </div>
      {loading ? <p>Carregando…</p> : items.length === 0 ? (
        <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <p className="font-semibold">Nada por aqui ainda.</p>
          <p className="text-sm opacity-70">Use o formulário acima para fazer o primeiro cadastro.</p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {items.map((item) => (
            <li key={item.id} className="rounded-3xl bg-white p-4 shadow-sm">
              {section === "products" && item.images?.[0] && (
                <SignedImage src={`/api/images/${item.images[0].id}`} imageId={item.images[0].id} alt={item.images[0].alt_text || item.name} className="mb-3 h-40 w-full rounded-2xl object-cover" />
              )}
              <p className="font-bold">{item.name}</p>
              <p className="text-sm opacity-75">{describe(section, item, brl)}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button onClick={() => startEdit(item)} className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">Editar</button>
                <button onClick={() => remove(item)} className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800">Excluir</button>
                {section === "products" && (
                  <a href={`/receitas?productId=${item.id}`} className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">Ver receitas</a>
                )}
                {section === "products" && item.variants?.[0] && (
                  <a href={`/precificacao?variacao=${item.variants[0].id}`} className="rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">Precificar</a>
                )}
                {section === "products" && (
                  <label className="cursor-pointer rounded-full border border-[#e5d5c3] px-4 py-2 text-sm font-semibold">
                    Enviar foto
                    <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadPhoto(item.id, f); }} />
                  </label>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-5 flex items-center justify-between text-sm">
        <span>{total} registro(s) · página {page}</span>
        <span className="flex gap-2">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)} className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">Anterior</button>
          <button disabled={page * 20 >= total} onClick={() => setPage(page + 1)} className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">Próxima</button>
        </span>
      </div>
    </div>
  );
}

function defaultForm(section: Section): any {
  if (section === "categories") return { scope: "produto", sortOrder: 0, isActive: true };
  if (section === "ingredients") return { kind: "ingrediente", baseUnitCode: "g", purchaseUnitCode: "kg", isActive: true };
  if (section === "products") return { status: "rascunho", productType: "produzido", variantName: "Padrão", isVisibleInStore: false };
  return { isActive: true };
}
function formFromItem(section: Section, item: any): any {
  if (section === "categories") return { name: item.name, scope: item.scope, sortOrder: item.sort_order, isActive: item.is_active };
  if (section === "suppliers") return { name: item.name, phone: item.phone ?? "", email: item.email ?? "", notes: item.notes ?? "", isActive: item.is_active };
  if (section === "ingredients") return { name: item.name, kind: item.kind, categoryId: item.category_id ?? "", baseUnitCode: item.base_unit_code, densityGPerMl: item.density_g_per_ml ?? "", notes: item.notes ?? "", supplierId: item.price_supplier_id ?? "", purchaseQty: item.purchase_qty ?? "", purchaseUnitCode: item.purchase_unit_code ?? "kg", purchasePrice: item.purchase_price ?? "", isActive: item.is_active };
  const v = item.variants?.[0] ?? {};
  return { name: item.name, categoryId: item.category_id ?? "", status: item.status, productType: item.product_type, description: item.description ?? "", flavorsText: (item.flavors ?? []).map((f: any) => f.name).join(", "), netWeightG: item.net_weight_g ?? "", prepMinutes: item.prep_minutes ?? "", isVisibleInStore: item.is_visible_in_store, variantId: v.id, variantName: v.name ?? "Padrão", variantSku: v.sku ?? "", variantPrice: v.price_override ?? "" };
}
function payloadFromForm(section: Section, form: any, numOrNull: (v: any) => number | null): any {
  if (section === "categories") return { name: form.name, scope: form.scope ?? "produto", sortOrder: Number(form.sortOrder ?? 0), isActive: form.isActive ?? true };
  if (section === "suppliers") return { name: form.name, phone: form.phone || null, email: form.email || null, notes: form.notes || null, isActive: form.isActive ?? true };
  if (section === "ingredients") return { name: form.name, kind: form.kind ?? "ingrediente", categoryId: form.categoryId || null, baseUnitCode: form.baseUnitCode ?? "g", densityGPerMl: numOrNull(form.densityGPerMl), notes: form.notes || null, supplierId: form.supplierId || null, purchaseQty: numOrNull(form.purchaseQty) ?? undefined, purchaseUnitCode: form.purchaseUnitCode, purchasePrice: numOrNull(form.purchasePrice) ?? undefined, isActive: form.isActive ?? true };
  return { name: form.name, categoryId: form.categoryId || null, status: form.status ?? "rascunho", productType: form.productType ?? "produzido", description: form.description || null, flavors: String(form.flavorsText ?? "").split(",").map((s) => s.trim()).filter(Boolean), netWeightG: numOrNull(form.netWeightG), prepMinutes: numOrNull(form.prepMinutes), isVisibleInStore: form.isVisibleInStore ?? false,
    variants: [{ id: form.variantId || undefined, name: form.variantName || "Padrão", sku: form.variantSku || null, priceOverride: numOrNull(form.variantPrice), isActive: true }] };
}
function describe(section: Section, item: any, brl: (v: any) => string): string {
  if (section === "categories") return `${item.scope === "produto" ? "Produto" : "Ingrediente"} · ${item.is_active ? "ativa" : "inativa"}`;
  if (section === "suppliers") return [item.phone, item.email].filter(Boolean).join(" · ") || "Sem contato cadastrado";
  if (section === "ingredients") return `${item.category_name ?? "Sem categoria"} · base ${item.base_unit_code} · custo ${item.unit_cost_base === null ? "sem preço" : `${brl(item.unit_cost_base)}/${item.base_unit_code}`}${item.supplier_name ? ` · ${item.supplier_name}` : ""}`;
  const v = item.variants?.[0];
  return `${item.category_name ?? "Sem categoria"} · ${item.status}${item.flavors?.length ? ` · ${item.flavors.map((f: any) => f.name).join(", ")}` : ""}${v ? ` · ${v.name}${v.price_override !== null && v.price_override !== undefined ? ` ${brl(v.price_override)}` : ""}` : ""}`;
}
