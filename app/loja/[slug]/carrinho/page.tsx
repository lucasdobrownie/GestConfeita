import { notFound, redirect } from "next/navigation";
import { getDb } from "@/lib/db/client";
import { getPublicCatalog }
  from "@/lib/repositories/storefront-public";
import { StorefrontHeader } from "@/components/StorefrontPublic";
import { StorefrontCheckout }
  from "@/components/StorefrontCheckout";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Carrinho/checkout público (Fase 9, etapa 2), mobile-first.
// Loja desligada/inexistente: 404 idêntico ao da vitrine.
export default async function Page({ params }: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  let data: any;
  try {
    data = await getPublicCatalog(getDb(), slug, {});
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) notFound();
    throw e;
  }
  if (data.redirectedFrom)
    redirect(`/loja/${data.canonicalSlug}/carrinho`);
  const { store } = data;
  return (
    <div className="min-h-screen"
      style={{ backgroundColor: store.backgroundColor }}>
      <StorefrontHeader store={store} />
      <p className="px-4 pb-3 text-center">
        <a href={`/loja/${store.slug}`}
          className="text-sm font-semibold"
          style={{ color: store.primaryColor }}>
          ← Continuar comprando
        </a>
      </p>
      <StorefrontCheckout store={store} />
    </div>
  );
}
