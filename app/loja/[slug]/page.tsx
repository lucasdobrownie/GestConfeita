import { notFound, redirect } from "next/navigation";
import { getDb } from "@/lib/db/client";
import { getPublicCatalog } from "@/lib/repositories/storefront-public";
import { StorefrontCatalog } from "@/components/StorefrontPublic";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Vitrine pública somente leitura (Fase 9, etapa 1). Loja
// desligada/inexistente: 404 idêntico, sem navegação interna.
export default async function Page({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(sp))
    if (typeof v === "string") query[k] = v;
  let data: any;
  try {
    data = await getPublicCatalog(getDb(), slug, query);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) notFound();
    throw e;
  }
  if (data.redirectedFrom) redirect(`/loja/${data.canonicalSlug}`);
  return <StorefrontCatalog data={data} />;
}
