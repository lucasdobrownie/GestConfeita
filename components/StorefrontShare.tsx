"use client";
import { useState } from "react";

/**
 * Compartilhamento da loja/produto (Fase 9, etapa 3): link
 * copiável e mensagem pronta (nome/preço vigente/link) montados
 * no servidor. Quem envia é a pessoa — WhatsApp abre o
 * compartilhamento, Instagram é copiar e colar.
 */
export function StorefrontShare({ slug, productSlug, color }: {
  slug: string; productSlug?: string; color?: string;
}) {
  const [share, setShare] = useState<any>(null);
  const [notice, setNotice] = useState("");
  const load = async () => {
    if (share) return share;
    const q = productSlug
      ? `?produto=${encodeURIComponent(productSlug)}` : "";
    const r = await fetch(`/api/loja/${slug}/compartilhar${q}`);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || "Erro.");
    setShare(data);
    return data;
  };
  const copy = async (kind: "link" | "message") => {
    try {
      const data = await load();
      await navigator.clipboard?.writeText(
        kind === "link" ? data.url : data.message);
      setNotice(kind === "link"
        ? "Link copiado." : "Mensagem copiada.");
    } catch (e: any) { setNotice(e.message); }
  };
  return (
    <section aria-label="Compartilhar"
      className="mx-auto w-full max-w-xl px-4 pb-6">
      <div className="flex flex-wrap gap-2">
        <button type="button"
          className="rounded-full border bg-white px-4 py-2 text-sm font-semibold shadow-sm"
          style={color ? { borderColor: color, color } : undefined}
          onClick={() => copy("link")}>
          Copiar link {productSlug ? "do produto" : "da loja"}
        </button>
        <button type="button"
          className="rounded-full border bg-white px-4 py-2 text-sm font-semibold shadow-sm"
          style={color ? { borderColor: color, color } : undefined}
          onClick={() => copy("message")}>
          Copiar mensagem
        </button>
        <button type="button"
          className="rounded-full px-4 py-2 text-sm font-semibold text-white shadow-sm"
          style={{ backgroundColor: color ?? "#3b2416" }}
          onClick={async () => {
            try {
              const data = await load();
              window.open(data.whatsappUrl, "_blank",
                "noopener,noreferrer");
            } catch (e: any) { setNotice(e.message); }
          }}>
          Compartilhar no WhatsApp
        </button>
      </div>
      {share && (
        <p className="mt-2 whitespace-pre-line rounded-2xl bg-white p-3 text-sm shadow-sm">
          {share.message}
          <span className="mt-1 block text-xs opacity-70">
            No Instagram, copie a mensagem e cole onde quiser.
          </span>
        </p>)}
      {notice && <p role="status"
        className="mt-2 text-sm">{notice}</p>}
    </section>
  );
}
