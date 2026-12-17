"use client";

export const NAV_ITEMS = [
  { id: "dashboard", label: "Painel", href: "/painel" },
  { id: "products", label: "Produtos", href: "/produtos" },
  { id: "recipes", label: "Receitas", href: "/receitas" },
  { id: "pricing", label: "Precificação", href: "/precificacao" },
  { id: "stock", label: "Estoque", href: "/estoque" },
  { id: "purchases", label: "Compras", href: "/compras" },
  { id: "inventory", label: "Inventário", href: "/inventario" },
  { id: "ingredients", label: "Ingredientes", href: "/ingredientes" },
  { id: "categories", label: "Categorias", href: "/categorias" },
  { id: "suppliers", label: "Fornecedores", href: "/fornecedores" },
  { id: "customers", label: "Clientes", href: "/clientes" },
  { id: "quotes", label: "Orçamentos", href: "/orcamentos" },
  { id: "orders", label: "Encomendas", href: "/encomendas" },
  { id: "production", label: "Produção", href: "/producao" },
  { id: "agenda", label: "Agenda", href: "/agenda" },
  { id: "finance", label: "Financeiro", href: "/financeiro" },
  { id: "reports", label: "Relatórios", href: "/relatorios" },
  { id: "storefront", label: "Loja", href: "/loja-configuracoes" },
  { id: "assistant", label: "Assistente", href: "/assistente" },
] as const;

export function ModuleNav({ active }: { active: string }) {
  return (
    <nav className="mb-5 flex gap-2 overflow-x-auto pb-1" aria-label="Módulos">
      {NAV_ITEMS.map((n) => (
        <a key={n.id} href={n.href}
          className={`whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold ${n.id === active ? "bg-[#3b2416] text-[#fff8ef]" : "bg-white border border-[#e5d5c3]"}`}>
          {n.label}
        </a>
      ))}
    </nav>
  );
}

export const inputCls =
  "w-full rounded-xl border border-[#e5d5c3] bg-white px-3 py-2.5 outline-none focus:border-[#c47b3a]";
export const labelCls = "block text-sm font-medium mb-1";

export async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, {
    headers: { "content-type": "application/json" }, ...init,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "Erro ao salvar.");
  return data;
}
