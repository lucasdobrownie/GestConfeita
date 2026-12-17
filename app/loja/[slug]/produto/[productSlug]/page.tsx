import { notFound, redirect } from "next/navigation";
import { getDb } from "@/lib/db/client";
import { getPublicProduct } from "@/lib/repositories/storefront-public";
import { StorefrontProductDetail } from "@/components/StorefrontPublic";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
export default async function Page({ params }: {
  params: Promise<{ slug: string; productSlug: string }>;
}) {
  const { slug, productSlug } = await params;
  let data: any;
  try {
    data = await getPublicProduct(getDb(), slug, productSlug);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) notFound();
    throw e;
  }
  if (data.redirectedFrom)
    redirect(`/loja/${data.canonicalSlug}/produto/${productSlug}`);
  return <StorefrontProductDetail data={data} />;
}
