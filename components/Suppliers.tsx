"use client";
import { useCallback, useEffect, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";

const fmtBrl = (v: number | null | undefined) =>
  v === null || v === undefined ? "—"
    : v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const emptyForm = () => ({
  name: "", legalName: "", tradeName: "", personType: "", document: "",
  stateRegistration: "", addressStreet: "", addressNumber: "",
  addressComplement: "", addressDistrict: "", addressCity: "",
  addressState: "", addressZip: "", paymentTerms: "", leadTimeDays: "",
  minOrderValue: "", deliveryFee: "", phone: "", email: "", notes: "",
  isActive: true,
  contacts: [] as any[],
});

export default function Suppliers() {
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [role, setRole] = useState("");
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<any | null>(null);
  const [form, setForm] = useState<any>(emptyForm());
  const [busy, setBusy] = useState(false);
  const [stockItems, setStockItems] = useState<any[]>([]);
  const [itemForm, setItemForm] = useState<any>({
    stockItemId: "", supplierSku: "", purchaseQty: "",
    purchaseUnitCode: "kg", purchasePrice: "", minPurchaseQty: "",
    leadTimeDays: "", isPreferred: false,
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api(
        `/api/suppliers?q=${encodeURIComponent(q)}&page=${page}&pageSize=20`);
      setItems(d.items); setTotal(d.total); setRole(d.role ?? "");
    } catch (e: any) { setErr(e.message); }
    setLoading(false);
  }, [q, page]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api(`/api/stock/items?pageSize=100`)
      .then((d) => setStockItems(d.items)).catch(() => {});
  }, []);

  const set = (k: string, v: any) =>
    setForm((f: any) => ({ ...f, [k]: v }));
  const numOrNull = (v: any) =>
    v === "" || v === undefined || v === null ? null : Number(v);
  const strOrNull = (v: any) => (v === "" || v === undefined ? null : v);

  function startNew() {
    setEditing(null); setForm(emptyForm()); setErr(""); setMsg("");
  }
  async function startEdit(item: any) {
    setErr(""); setMsg("");
    try {
      const d = await api(`/api/suppliers/${item.id}`);
      setEditing(d);
      setForm({
        name: d.name ?? "", legalName: d.legal_name ?? "",
        tradeName: d.trade_name ?? "", personType: d.person_type ?? "",
        document: d.document_formatted ?? d.document ?? "",
        stateRegistration: d.state_registration ?? "",
        addressStreet: d.address_street ?? "",
        addressNumber: d.address_number ?? "",
        addressComplement: d.address_complement ?? "",
        addressDistrict: d.address_district ?? "",
        addressCity: d.address_city ?? "",
        addressState: d.address_state ?? "",
        addressZip: d.address_zip ?? "",
        paymentTerms: d.payment_terms ?? "",
        leadTimeDays: d.lead_time_days ?? "",
        minOrderValue: d.min_order_value ?? "",
        deliveryFee: d.delivery_fee ?? "",
        phone: d.phone ?? "", email: d.email ?? "", notes: d.notes ?? "",
        isActive: d.is_active,
        contacts: (d.contacts ?? []).map((c: any) => ({
          name: c.name, roleLabel: c.role_label ?? "",
          phone: c.phone ?? "", whatsapp: c.whatsapp ?? "",
          email: c.email ?? "", isPrimary: c.is_primary,
        })),
      });
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e: any) { setErr(e.message); }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      const payload = {
        name: form.name,
        legalName: strOrNull(form.legalName),
        tradeName: strOrNull(form.tradeName),
        personType: form.personType || null,
        document: strOrNull(form.document),
        stateRegistration: strOrNull(form.stateRegistration),
        addressStreet: strOrNull(form.addressStreet),
        addressNumber: strOrNull(form.addressNumber),
        addressComplement: strOrNull(form.addressComplement),
        addressDistrict: strOrNull(form.addressDistrict),
        addressCity: strOrNull(form.addressCity),
        addressState: strOrNull(form.addressState),
        addressZip: strOrNull(form.addressZip),
        paymentTerms: strOrNull(form.paymentTerms),
        leadTimeDays: numOrNull(form.leadTimeDays),
        minOrderValue: numOrNull(form.minOrderValue),
        deliveryFee: numOrNull(form.deliveryFee),
        phone: strOrNull(form.phone),
        email: strOrNull(form.email),
        notes: strOrNull(form.notes),
        isActive: form.isActive ?? true,
        contacts: form.contacts
          .filter((c: any) => c.name?.trim())
          .map((c: any) => ({
            name: c.name, roleLabel: strOrNull(c.roleLabel),
            phone: strOrNull(c.phone), whatsapp: strOrNull(c.whatsapp),
            email: strOrNull(c.email), isPrimary: !!c.isPrimary,
          })),
      };
      const saved = editing
        ? await api(`/api/suppliers/${editing.id}`,
            { method: "PUT", body: JSON.stringify(payload) })
        : await api(`/api/suppliers`,
            { method: "POST", body: JSON.stringify(payload) });
      setMsg(editing ? "Fornecedor atualizado." : "Fornecedor criado.");
      setEditing(saved);
      await load();
    } catch (e2: any) { setErr(e2.message); }
    setBusy(false);
  }

  async function remove(item: any) {
    if (!confirm(`Excluir “${item.name}”? Ele sai das listas, mas o histórico é preservado. Fornecedor em uso não exclui — desative.`)) return;
    try {
      await api(`/api/suppliers/${item.id}`, { method: "DELETE" });
      setMsg("Fornecedor excluído.");
      if (editing?.id === item.id) startNew();
      await load();
    } catch (e: any) { setErr(e.message); }
  }

  async function submitSupplierItem(e: React.FormEvent) {
    e.preventDefault();
    if (!editing || busy) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      await api(`/api/suppliers/${editing.id}/items`, {
        method: "POST",
        body: JSON.stringify({
          stockItemId: itemForm.stockItemId,
          supplierSku: strOrNull(itemForm.supplierSku),
          purchaseQty: Number(itemForm.purchaseQty),
          purchaseUnitCode: itemForm.purchaseUnitCode,
          purchasePrice: Number(itemForm.purchasePrice),
          minPurchaseQty: numOrNull(itemForm.minPurchaseQty),
          leadTimeDays: numOrNull(itemForm.leadTimeDays),
          isPreferred: !!itemForm.isPreferred,
        }),
      });
      setMsg("Item fornecido salvo.");
      const d = await api(`/api/suppliers/${editing.id}`);
      setEditing(d);
      await load();
    } catch (e2: any) { setErr(e2.message); }
    setBusy(false);
  }

  async function removeSupplierItem(link: any) {
    if (!editing) return;
    if (!confirm(`Remover o vínculo com “${link.item_name}”?`)) return;
    try {
      await api(`/api/suppliers/${editing.id}/items/${link.id}`,
        { method: "DELETE" });
      setMsg("Vínculo removido.");
      const d = await api(`/api/suppliers/${editing.id}`);
      setEditing(d);
      await load();
    } catch (e: any) { setErr(e.message); }
  }

  const setContact = (index: number, k: string, v: any) =>
    setForm((f: any) => ({
      ...f,
      contacts: f.contacts.map((c: any, i: number) =>
        i === index
          ? { ...c, [k]: v, ...(k === "isPrimary" && v
              ? {} : {}) }
          : (k === "isPrimary" && v ? { ...c, isPrimary: false } : c)),
    }));

  return (
    <div className="mx-auto max-w-5xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">GESTCONFEITA · NÚCLEO OPERACIONAL</p>
        <h1 className="text-3xl font-bold">Fornecedores</h1>
        <p className="text-sm opacity-70">
          Ambiente privado de desenvolvimento — Fase 4, etapa 2: cadastro
          completo com documento, endereço, contatos, condições e itens
          fornecidos.
        </p>
      </header>
      <ModuleNav active="suppliers" />

      {msg && <p className="mb-3 rounded-xl bg-green-100 px-4 py-3 text-sm text-green-900" role="status">{msg}</p>}
      {err && <p className="mb-3 rounded-xl bg-red-100 px-4 py-3 text-sm text-red-900" role="alert">{err}</p>}

      <section className="mb-6 rounded-3xl bg-white p-4 shadow-sm sm:p-6">
        <h2 className="mb-4 text-lg font-bold">
          {editing ? `Editar: ${editing.name}` : "Novo fornecedor"}
        </h2>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
          <div><label className={labelCls}>Nome</label>
            <input required className={inputCls} value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="Ex.: Distribuidora Central" /></div>
          <div><label className={labelCls}>Razão social</label>
            <input className={inputCls} value={form.legalName}
              onChange={(e) => set("legalName", e.target.value)} /></div>
          <div><label className={labelCls}>Nome fantasia</label>
            <input className={inputCls} value={form.tradeName}
              onChange={(e) => set("tradeName", e.target.value)} /></div>
          <div className="grid grid-cols-2 gap-2">
            <div><label className={labelCls}>Tipo de pessoa</label>
              <select className={inputCls} value={form.personType}
                onChange={(e) => set("personType", e.target.value)}>
                <option value="">—</option>
                <option value="fisica">Física (CPF)</option>
                <option value="juridica">Jurídica (CNPJ)</option>
              </select></div>
            <div><label className={labelCls}>CPF/CNPJ</label>
              <input className={inputCls} value={form.document}
                onChange={(e) => set("document", e.target.value)}
                placeholder="Só números ou formatado" /></div>
          </div>
          <div><label className={labelCls}>Inscrição estadual</label>
            <input className={inputCls} value={form.stateRegistration}
              onChange={(e) => set("stateRegistration", e.target.value)} /></div>
          <div><label className={labelCls}>Telefone / WhatsApp</label>
            <input className={inputCls} value={form.phone}
              onChange={(e) => set("phone", e.target.value)} /></div>
          <div><label className={labelCls}>E-mail</label>
            <input type="email" className={inputCls} value={form.email}
              onChange={(e) => set("email", e.target.value)} /></div>
          <div className="grid grid-cols-[1fr_90px] gap-2">
            <div><label className={labelCls}>Logradouro</label>
              <input className={inputCls} value={form.addressStreet}
                onChange={(e) => set("addressStreet", e.target.value)} /></div>
            <div><label className={labelCls}>Número</label>
              <input className={inputCls} value={form.addressNumber}
                onChange={(e) => set("addressNumber", e.target.value)} /></div>
          </div>
          <div><label className={labelCls}>Complemento</label>
            <input className={inputCls} value={form.addressComplement}
              onChange={(e) => set("addressComplement", e.target.value)} /></div>
          <div><label className={labelCls}>Bairro</label>
            <input className={inputCls} value={form.addressDistrict}
              onChange={(e) => set("addressDistrict", e.target.value)} /></div>
          <div className="grid grid-cols-[1fr_70px_110px] gap-2">
            <div><label className={labelCls}>Cidade</label>
              <input className={inputCls} value={form.addressCity}
                onChange={(e) => set("addressCity", e.target.value)} /></div>
            <div><label className={labelCls}>UF</label>
              <input className={inputCls} maxLength={2} value={form.addressState}
                onChange={(e) => set("addressState", e.target.value.toUpperCase())} /></div>
            <div><label className={labelCls}>CEP</label>
              <input className={inputCls} value={form.addressZip}
                onChange={(e) => set("addressZip", e.target.value)} /></div>
          </div>
          <div><label className={labelCls}>Condições de pagamento</label>
            <input className={inputCls} value={form.paymentTerms}
              onChange={(e) => set("paymentTerms", e.target.value)}
              placeholder="Ex.: 30 dias no boleto" /></div>
          <div className="grid grid-cols-3 gap-2">
            <div><label className={labelCls}>Prazo entrega (dias)</label>
              <input type="number" min="0" className={inputCls}
                value={form.leadTimeDays}
                onChange={(e) => set("leadTimeDays", e.target.value)} /></div>
            <div><label className={labelCls}>Pedido mínimo (R$)</label>
              <input type="number" step="any" min="0" className={inputCls}
                value={form.minOrderValue}
                onChange={(e) => set("minOrderValue", e.target.value)} /></div>
            <div><label className={labelCls}>Frete (R$)</label>
              <input type="number" step="any" min="0" className={inputCls}
                value={form.deliveryFee}
                onChange={(e) => set("deliveryFee", e.target.value)} /></div>
          </div>
          <div><label className={labelCls}>Observações</label>
            <input className={inputCls} value={form.notes}
              onChange={(e) => set("notes", e.target.value)} /></div>
          <label className="flex items-center gap-2 pt-6">
            <input type="checkbox" checked={form.isActive ?? true}
              onChange={(e) => set("isActive", e.target.checked)} />
            Ativo
          </label>

          <div className="sm:col-span-2 rounded-2xl bg-[#fff8ef] p-3">
            <p className="mb-2 font-semibold">Contatos</p>
            {form.contacts.map((c: any, i: number) => (
              <div key={i} className="mb-3 grid gap-2 sm:grid-cols-2">
                <input aria-label="Nome do contato" className={inputCls}
                  placeholder="Nome" value={c.name}
                  onChange={(e) => setContact(i, "name", e.target.value)} />
                <input aria-label="Papel do contato" className={inputCls}
                  placeholder="Papel (ex.: vendas)" value={c.roleLabel}
                  onChange={(e) => setContact(i, "roleLabel", e.target.value)} />
                <input aria-label="Telefone do contato" className={inputCls}
                  placeholder="Telefone" value={c.phone}
                  onChange={(e) => setContact(i, "phone", e.target.value)} />
                <input aria-label="WhatsApp do contato" className={inputCls}
                  placeholder="WhatsApp" value={c.whatsapp}
                  onChange={(e) => setContact(i, "whatsapp", e.target.value)} />
                <input aria-label="E-mail do contato" type="email"
                  className={inputCls} placeholder="E-mail" value={c.email}
                  onChange={(e) => setContact(i, "email", e.target.value)} />
                <p className="flex items-center gap-3">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={!!c.isPrimary}
                      onChange={(e) => setContact(i, "isPrimary", e.target.checked)} />
                    Principal
                  </label>
                  <button type="button"
                    className="text-sm font-semibold text-red-800"
                    onClick={() => setForm((f: any) => ({
                      ...f,
                      contacts: f.contacts.filter(
                        (_: any, j: number) => j !== i),
                    }))}>
                    Remover
                  </button>
                </p>
              </div>
            ))}
            <button type="button"
              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2 text-sm font-semibold"
              onClick={() => setForm((f: any) => ({
                ...f,
                contacts: [...f.contacts, {
                  name: "", roleLabel: "", phone: "", whatsapp: "",
                  email: "", isPrimary: f.contacts.length === 0,
                }],
              }))}>
              Adicionar contato
            </button>
          </div>

          <div className="flex gap-2 sm:col-span-2">
            <button disabled={busy}
              className="rounded-full bg-[#c47b3a] px-6 py-3 font-bold text-white disabled:opacity-40"
              type="submit">
              {editing ? "Salvar alterações" : "Cadastrar"}
            </button>
            {editing && (
              <button type="button" onClick={startNew}
                className="rounded-full border border-[#e5d5c3] bg-white px-6 py-3 font-semibold">
                Novo fornecedor
              </button>
            )}
          </div>
        </form>

        {editing && (
          <section className="mt-6 border-t border-[#f0e2d0] pt-4" aria-label="Itens fornecidos">
            <h3 className="mb-2 font-bold">Itens fornecidos</h3>
            {(editing.items ?? []).length === 0 ? (
              <p className="mb-3 text-sm opacity-70">
                Nenhum item vinculado — vincule ingredientes ou variações
                de revenda com a embalagem de compra.
              </p>
            ) : (
              <ul className="mb-4 grid gap-2">
                {editing.items.map((link: any) => (
                  <li key={link.id} className="rounded-2xl bg-[#fff8ef] p-3 text-sm">
                    <p className="font-semibold">
                      {link.item_name}
                      {link.is_preferred ? " · preferido" : ""}
                      {link.supplier_sku ? ` · SKU fornecedor ${link.supplier_sku}` : ""}
                    </p>
                    <p className="opacity-75">
                      Embalagem {link.purchase_qty} {link.purchase_unit_code} por {fmtBrl(link.purchase_price)}
                      {link.min_purchase_qty
                        ? ` · compra mínima ${link.min_purchase_qty}` : ""}
                      {link.lead_time_days !== null && link.lead_time_days !== undefined
                        ? ` · prazo ${link.lead_time_days} dia(s)` : ""}
                      {link.last_purchase_at
                        ? ` · última compra ${new Date(link.last_purchase_at).toLocaleDateString("pt-BR")}` : ""}
                    </p>
                    {(role === "owner" || role === "admin") && (
                      <button onClick={() => removeSupplierItem(link)}
                        className="mt-2 rounded-full border border-red-200 bg-red-50 px-3 py-1 font-semibold text-red-800">
                        Remover vínculo
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <form onSubmit={submitSupplierItem} className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>Item de estoque</label>
                <select required className={inputCls}
                  value={itemForm.stockItemId}
                  onChange={(e) => setItemForm({ ...itemForm, stockItemId: e.target.value })}>
                  <option value="">Selecione…</option>
                  {stockItems.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name} ({i.baseUnitCode})
                    </option>
                  ))}
                </select>
              </div>
              <div><label className={labelCls}>SKU no fornecedor</label>
                <input className={inputCls} value={itemForm.supplierSku}
                  onChange={(e) => setItemForm({ ...itemForm, supplierSku: e.target.value })} /></div>
              <div className="grid grid-cols-3 gap-2">
                <div><label className={labelCls}>Qtd. embalagem</label>
                  <input required type="number" step="any" min="0"
                    className={inputCls} value={itemForm.purchaseQty}
                    onChange={(e) => setItemForm({ ...itemForm, purchaseQty: e.target.value })} /></div>
                <div><label className={labelCls}>Unid.</label>
                  <select className={inputCls} value={itemForm.purchaseUnitCode}
                    onChange={(e) => setItemForm({ ...itemForm, purchaseUnitCode: e.target.value })}>
                    {["g", "kg", "ml", "l", "un"].map((u) =>
                      <option key={u} value={u}>{u}</option>)}
                  </select></div>
                <div><label className={labelCls}>Preço ref. (R$)</label>
                  <input required type="number" step="any" min="0"
                    className={inputCls} value={itemForm.purchasePrice}
                    onChange={(e) => setItemForm({ ...itemForm, purchasePrice: e.target.value })} /></div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div><label className={labelCls}>Compra mínima (embalagens)</label>
                  <input type="number" step="any" min="0" className={inputCls}
                    value={itemForm.minPurchaseQty}
                    onChange={(e) => setItemForm({ ...itemForm, minPurchaseQty: e.target.value })} /></div>
                <div><label className={labelCls}>Prazo próprio (dias)</label>
                  <input type="number" min="0" className={inputCls}
                    value={itemForm.leadTimeDays}
                    onChange={(e) => setItemForm({ ...itemForm, leadTimeDays: e.target.value })} /></div>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={!!itemForm.isPreferred}
                  onChange={(e) => setItemForm({ ...itemForm, isPreferred: e.target.checked })} />
                Fornecedor preferido deste item
              </label>
              <div>
                <button disabled={busy} type="submit"
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 font-bold text-white disabled:opacity-40">
                  Vincular item
                </button>
              </div>
            </form>
          </section>
        )}
      </section>

      <div className="mb-4">
        <input aria-label="Buscar fornecedor" className={inputCls}
          placeholder="Buscar por nome, razão social ou CPF/CNPJ…"
          value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
      </div>
      {loading ? <p>Carregando…</p> : items.length === 0 ? (
        <div className="rounded-3xl bg-white p-6 text-center shadow-sm">
          <p className="font-semibold">Nenhum fornecedor ainda.</p>
          <p className="text-sm opacity-70">Use o formulário acima para o primeiro cadastro.</p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {items.map((item) => (
            <li key={item.id} className="rounded-3xl bg-white p-4 shadow-sm">
              <p className="font-bold">{item.name}</p>
              <p className="text-sm opacity-75">
                {[
                  item.document_formatted,
                  item.address_city
                    ? `${item.address_city}/${item.address_state ?? ""}` : null,
                  item.primary_contact_name
                    ? `contato ${item.primary_contact_name}` : null,
                  item.phone, item.email,
                  item.payment_terms,
                  item.lead_time_days !== null && item.lead_time_days !== undefined
                    ? `prazo ${item.lead_time_days} dia(s)` : null,
                  `${item.items_count ?? 0} item(ns) fornecido(s)`,
                  item.is_active ? "ativo" : "inativo",
                ].filter(Boolean).join(" · ")}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button onClick={() => startEdit(item)}
                  className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-white">
                  Editar
                </button>
                <button onClick={() => remove(item)}
                  className="rounded-full border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800">
                  Excluir
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-5 flex items-center justify-between text-sm">
        <span>{total} fornecedor(es) · página {page}</span>
        <span className="flex gap-2">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">Anterior</button>
          <button disabled={page * 20 >= total} onClick={() => setPage(page + 1)}
            className="rounded-full bg-white px-4 py-2 font-semibold disabled:opacity-40">Próxima</button>
        </span>
      </div>
    </div>
  );
}
